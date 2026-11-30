/**
 * Tool call processing

 *
 * Tool call life cycle in Agent protocol (analysis from original packet capture):

 *
 * 1. LLM returns tool_use block:

 *    → partialToolCall (preview, parameters are not completed)

 *    → tokenDelta ×N (parameter tokens)

 *    → toolCallStarted (complete parameters)

 *
 * 2. Server sends execution instructions to Client:

 *    → execServerMessage (grepArgs/readArgs/writeArgs/shellStreamArgs/...)
 *
 * 3. Client executes locally and returns through BidiAppend:

 *    ← execClientMessage (grepResult/readResult/writeResult/...)
 *    ← execClientControlMessage (streamClose)
 *
 * 4. Server receives the result:

 *    → kvServerMessage (save tool result blob)

 *    → checkpoint (update token count)

 *    → toolCallCompleted (including complete args + result)

 *
 * 5. Feed the results back to LLM to continue generation (may trigger more tool calls)

 *
 * Tool type and exec channel mapping (from CURSOR_API_SPEC.md §9.4):

 *   shell → shellStreamArgs / shellStream (streaming: start/stdout/exit)

 *   glob → grepArgs / grepResult (reuse grep channels, outputMode=files_with_matches)

 *   grep       → grepArgs / grepResult
 *   read       → readArgs / readResult
 *   write/edit → writeArgs / writeResult
 *   delete     → deleteArgs / deleteResult
 *   readLints  → diagnosticsArgs / diagnosticsResult
 *   task       → subagentArgs / subagentResult
 *   await → shunt: shell goes readArgs/readResult (read {terminalsFolder}/{shellId}.txt),

 *                subagent goes subagentAwaitArgs/subagentAwaitResult.

 *                The basis for offloading is the kind of the session background job registry (see toolRuntime.ts awaitToolCall branch).

 *   mcp        → mcpArgs / mcpResult
 *   webSearch → No exec channel (Server side execution)

 *   webFetch → No exec channel (Server side execution)

 *   askQuestion → No exec channel (Client UI processing)

 *   updateTodos → no exec channel (Client local processing)

 */

import { logger } from '../../logger';
import type { EditPlan } from './toolkit/editPlans';
import { buildRegisteredEditPlan, buildRegisteredExecArgs, findToolByAlias, findToolByCursorType } from './toolRegistry';
import type { ToolExecBuildOptions } from './toolkit/types';

export interface AvailableMcpTool {
    name: string;
    providerIdentifier?: string;
    toolName?: string;
    /** Belonging server identifier — Returns McpArgs.server_identifier to limit the search scope of the client tool */

    serverIdentifier?: string;
}

export interface AvailableDynamicBuiltinTool {
    tool: string;
}

/**
 * Convert the string enumeration value returned by LLM to a proto int32 enumeration value

 *
 * The field value returned by LLM through tool_use may be a string (such as "TODO_STATUS_PENDING"),

 * But what is defined in proto is int32 enum. It needs to be converted before it can be serialized correctly.

 */
const TODO_STATUS_MAP: Record<string, number> = {
    'TODO_STATUS_UNSPECIFIED': 0,
    'TODO_STATUS_PENDING': 1,
    'TODO_STATUS_IN_PROGRESS': 2,
    'TODO_STATUS_COMPLETED': 3,
    'TODO_STATUS_CANCELLED': 4,
    // New lowercase enumeration (used by the official Cursor tool)

    'pending': 1,
    'in_progress': 2,
    'completed': 3,
    'cancelled': 4,
};

/**
 * Convert string enum in LLM tool_use input to proto compatible int32

 *
 * Currently processing:

 *   - TodoItem.status: "TODO_STATUS_PENDING" → 1
 */
export function sanitizeToolInput(toolName: string, input: Record<string, unknown>): Record<string, unknown> {
    if (toolName === 'TodoWrite' && Array.isArray(input.todos)) {
        return {
            ...input,
            todos: (input.todos as Array<Record<string, unknown>>).map(todo => ({
                ...todo,
                status: typeof todo.status === 'string'
                    ? (TODO_STATUS_MAP[todo.status] ?? 0)
                    : todo.status,
            })),
        };
    }
    return input;
}

// extractToolResult has been removed — completely replaced by a sub-module implementation of toolkit/results/*.

// The old code used switch-case hardcoded by cursorToolType,

// The new architecture is chain-dispatched to each toolkit/results/*.ts submodule through toolResults.ts.


/** LLM tool_use block → Cursor tool type mapping */

export interface ToolCallInfo {
    callId: string;
    name: string;
    input: Record<string, unknown>;
    parseError?: string;
}

/**
 * Map LLM tool name to toolCall type of Cursor

 *
 * The tool name format returned by LLM (Anthropic/OpenAI) is:

 *   read_file, write_file, shell, grep, glob, delete_file, ...
 *
 * toolCall oneof type of Cursor:

 *   shellToolCall, globToolCall, grepToolCall, readToolCall, editToolCall,
 *   deleteToolCall, readLintsToolCall, webSearchToolCall, webFetchToolCall,
 *   askQuestionToolCall, taskToolCall, mcpToolCall, updateTodosToolCall
 */
/** Parse the common flat name mcp__<server>__<tool> in the Claude/MCP ecosystem. */

export function parseFlatMcpToolName(name: string): { server: string; toolName: string } | null {
    if (!name.startsWith('mcp__')) return null;
    const parts = name.split('__');
    if (parts.length < 3) return null;
    const server = parts[1];
    const toolName = parts.slice(2).join('__');
    return server && toolName ? { server, toolName } : null;
}

function resolveFlatMcpTool(
    parsed: { server: string; toolName: string },
    availableMcpTools: AvailableMcpTool[],
): AvailableMcpTool | undefined {
    return availableMcpTools.find(tool =>
        tool.toolName === parsed.toolName
        && (tool.serverIdentifier === parsed.server || tool.providerIdentifier === parsed.server));
}

export function mapToolName(llmToolName: string): string {
    return findToolByAlias(llmToolName)?.cursorToolType
        ?? (parseFlatMcpToolName(llmToolName) ? 'mcpToolCall' : llmToolName);
}

/**
 * partialToolCall The type of preview frame - return null to indicate that no preview frame will be sent this round.

 *
 * When the trailer frame is sent, the tool_use parameter has not yet arrived, and only the LLM side tool name is available. Yes

 * For CallDynamicTool, the real identity is hidden in arguments.namespace/toolName. At this moment

 * There is no way to tell, you can only guess one - and the price of a wrong guess is irreversible:

 *
 * The client dispatches the handler according to toolCall.tool.case. editToolCall/updateTodosToolCall/

 * shellToolCall / createPlanToolCall / taskToolCall / askQuestionToolCall six types

 * Take specialToolHandlers, and the rest take the common path. upsertToolFormerBubbleData for universal path

 * The tool field will be written to allow subsequent frame modifications; and specialToolHandler will only

 * setBubbleData(status/params/toolCall),**do not write toolCallType** ——

 * The bubble is permanently locked by the type of the teaser frame (consistent behavior in 3.15.6 / 3.16.29 / 3.17.19).

 *
 * So after CallDynamicTool(cursor, Task) is guessed as mcpToolCall, even if toolCallStarted

 * What is sent is taskToolCall, and the UI is still rendered as an MCP diamond icon. Teaser frames are optional

 * (handlePartialToolCall only does markToolCallAsUnfinished + build preview bubble),

 * Omit it and let toolCallStarted give the exact type once.

 *
 * GetDynamicTools is not listed here - its cursorToolType is fixed to getMcpToolsToolCall,

 * There is no ambiguity and the trailer frame will be sent as it is.

 */
export function mapPartialToolName(llmToolName: string): string | null {
    if (isDynamicInvokeToolName(llmToolName)) return null;
    if (llmToolName.startsWith('user-')) return 'mcpToolCall';
    return mapToolName(llmToolName);
}

/**
 * A collection of aliases for CallDynamicTool.

 *
 * CallDynamicTool / call_dynamic_tool is the official name since 3.15.6;

 * CallMcpTool / call_mcp_tool is the parameter name of the early implementation of this project and the old version, which remains compatible.

 * Avoid in-progress call mismatches when upgrading mid-session.

 */
const DYNAMIC_INVOKE_ALIASES = new Set([
    'CallDynamicTool',
    'call_dynamic_tool',
    'CallMcpTool',
    'call_mcp_tool',
]);

export function isDynamicInvokeToolName(llmToolName: string): boolean {
    return DYNAMIC_INVOKE_ALIASES.has(llmToolName);
}

export interface DynamicInvokeTarget {
    /** Official serverIdentifier (such as user-ida-pro-mcp); cursor is reserved as a built-in reserved word */

    namespace: string;
    toolName: string;
    args: Record<string, unknown>;
    /** arguments exists but is not a JSON object - the official schema requires object and must be rejected */

    invalidArgs: boolean;
}

/**
 * Unpack the routing target of CallDynamicTool - pure function, no logging and no side effects.

 *
 * Parameter names are compatible with three sources: official namespace/toolName/arguments,

 * snake_case variants, and server/args from earlier in this project.

 */
export function parseDynamicInvoke(
    llmToolName: string,
    input: Record<string, unknown>,
): DynamicInvokeTarget | null {
    if (!isDynamicInvokeToolName(llmToolName)) return null;
    const rawArgs = input.arguments ?? input.args;
    const invalidArgs = rawArgs !== undefined
        && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs));
    const argsObj = !invalidArgs && rawArgs && typeof rawArgs === 'object'
        ? { ...(rawArgs as Record<string, unknown>) }
        : {};

    let namespace = typeof (input.namespace ?? input.server) === 'string'
        ? String(input.namespace ?? input.server).trim()
        : '';
    let toolName = typeof (input.toolName ?? input.tool_name) === 'string'
        ? String(input.toolName ?? input.tool_name).trim()
        : '';

    // Recover when LLMs accidentally place namespace/toolName inside arguments instead of top-level.
    if (!namespace && typeof (argsObj.namespace ?? argsObj.server) === 'string') {
        namespace = String(argsObj.namespace ?? argsObj.server).trim();
        delete argsObj.namespace;
        delete argsObj.server;
    }
    if (!toolName && typeof (argsObj.toolName ?? argsObj.tool_name) === 'string') {
        toolName = String(argsObj.toolName ?? argsObj.tool_name).trim();
        delete argsObj.toolName;
        delete argsObj.tool_name;
    }

    return {
        namespace,
        toolName,
        args: argsObj,
        invalidArgs,
    };
}

function matchesMcpServer(tool: AvailableMcpTool, server: string): boolean {
    if (!server) return false;
    if (tool.serverIdentifier === server || tool.providerIdentifier === server) return true;
    const lowerServer = server.toLowerCase();
    const serverId = tool.serverIdentifier?.toLowerCase() ?? '';
    const providerId = tool.providerIdentifier?.toLowerCase() ?? '';
    if (serverId === lowerServer || providerId === lowerServer) return true;
    // Allow short server names (e.g. "aws-mcp" matching "project-0-Samyoj-aws-mcp").
    return serverId.endsWith(`-${lowerServer}`) || serverId.endsWith(`_${lowerServer}`);
}

function stripToolServerPrefix(rawToolName: string): string {
    const triple = rawToolName.indexOf('___');
    if (triple >= 0) return rawToolName.slice(triple + 3);
    const double = rawToolName.indexOf('__');
    if (double >= 0) return rawToolName.slice(double + 2);
    return rawToolName;
}

function findMatchingMcpTool(
    server: string,
    toolName: string,
    availableMcpTools: AvailableMcpTool[],
): AvailableMcpTool | undefined {
    const exact = availableMcpTools.find(t =>
        t.toolName === toolName
        && (t.serverIdentifier === server || t.providerIdentifier === server));
    if (exact) return exact;

    const serverFlexible = availableMcpTools.find(t =>
        t.toolName === toolName && matchesMcpServer(t, server));
    if (serverFlexible) return serverFlexible;

    const strippedToolName = stripToolServerPrefix(toolName);
    if (strippedToolName !== toolName) {
        const strippedMatch = availableMcpTools.find(t =>
            t.toolName === strippedToolName && (!server || matchesMcpServer(t, server)));
        if (strippedMatch) return strippedMatch;
    }

    if (toolName) {
        const byFullName = availableMcpTools.find(t =>
            t.name === toolName && (!server || matchesMcpServer(t, server)));
        if (byFullName) return byFullName;
    }

    if (!server && toolName) {
        const candidates = availableMcpTools.filter(t => t.toolName === toolName || t.toolName === strippedToolName);
        if (candidates.length === 1) return candidates[0];
    }

    return undefined;
}

/**
 * Which tool is ultimately executed in a tool call.

 *
 * CallDynamicTool under the cursor namespace is just an envelope, what is actually executed is the built-in tool itself.

 * Offloading (Concurrent Start of Tasks in ConversationRuntime Phase 1) and Execution

 * (executionToolName of toolRuntime) must use the same set of criteria, otherwise it will appear

 * This is a self-contradictory state of "distribution as MCP, execution as Task".

 *
 * Unregistered toolName is not expanded - keep it consistent with resolveToolCall and let it go

 * resolutionError Feeds the error back to LLM instead of silently starting it as a native tool here.

 */
export function resolveExecutionToolName(
    llmToolName: string,
    input: Record<string, unknown>,
    availableDynamicBuiltinTools: AvailableDynamicBuiltinTool[] = [],
): string {
    const target = parseDynamicInvoke(llmToolName, input);
    if (!target || target.namespace !== 'cursor' || target.invalidArgs)
        return llmToolName;
    return availableDynamicBuiltinTools.some(tool => tool.tool === target.toolName)
        ? target.toolName
        : llmToolName;
}

/**
 * Map the Cursor toolCall type to the args type of execServerMessage

 *
 * Returning null indicates that the tool does not require an exec channel (server side or client local processing)

 */
export function mapToolToExecArgs(cursorToolType: string): string | null {
    return findToolByCursorType(cursorToolType)?.execArgsType ?? null;
}

/**
 * Construct the args object of execServerMessage

 *
 * Find the build function by the LLM tool name (alias) and generate the exec args of the Cursor protocol.

 */
export function buildExecArgs(
    llmToolName: string,
    input: Record<string, unknown>,
    callId: string,
    options: ToolExecBuildOptions = {},
): Record<string, unknown> {
    const registered = buildRegisteredExecArgs(llmToolName, input, callId, options);
    if (registered) return registered;
    logger.warn({ llmToolName }, '[TOOL] unknown tool name for exec args');
    return { toolCallId: callId };
}

export function buildEditPlan(
    llmToolName: string,
    input: Record<string, unknown>,
    callId: string,
    options: ToolExecBuildOptions = {},
): EditPlan {
    const plan = buildRegisteredEditPlan(llmToolName, input, callId, options);
    if (plan) return plan;
    throw new Error(`Tool ${llmToolName} does not support edit plans`);
}

export function resolveToolCall(
    llmToolName: string,
    input: Record<string, unknown>,
    availableMcpTools: AvailableMcpTool[] = [],
    availableDynamicBuiltinTools: AvailableDynamicBuiltinTool[] = [],
): {
    cursorToolType: string
    sanitizedInput: Record<string, unknown>
    effectiveToolName?: string
    resolutionError?: string
} {
    const sanitizedInput = sanitizeToolInput(llmToolName, input);

    // dynamic namespace mode: LLM directly calls CallDynamicTool, built-in

    // namespace + toolName + arguments (official LLM side parameter name, actual measurement 3.15.6).

    // Here it is mapped to the routing field required by McpArgs.

    //
    // The official value of namespace is serverIdentifier (such as user-ida-pro-mcp) ——

    // The name attribute in the <dynamic_tools> section is it. but also accepts serverName,

    // Because LLM may read the display name from mcp_instructions etc.

    //
    // Unpack and go parseDynamicInvoke - shared with resolveExecutionToolName,

    // Ensure that the "diversion criterion" and "execution criterion" are always consistent.

    const dynamicInvoke = parseDynamicInvoke(llmToolName, input);
    if (dynamicInvoke) {
        const { namespace: server, toolName, args, invalidArgs: hasInvalidArgs } = dynamicInvoke;

        if (server === 'cursor') {
            if (hasInvalidArgs) {
                return {
                    cursorToolType: 'mcpToolCall',
                    sanitizedInput: {
                        name: `cursor-${toolName}`,
                        args: {},
                        providerIdentifier: 'cursor',
                        toolName,
                        serverIdentifier: 'cursor',
                    },
                    resolutionError: 'CallDynamicTool.arguments must be a JSON object.',
                };
            }
            const matchedBuiltin = availableDynamicBuiltinTools.find(tool => tool.tool === toolName);
            if (!matchedBuiltin) {
                logger.warn({
                    llmToolName,
                    namespace: server,
                    toolName,
                    knownDynamicBuiltins: availableDynamicBuiltinTools.map(tool => tool.tool),
                }, '[DYNAMIC-TOOLS] cursor tool not in dynamic registry');
                return {
                    cursorToolType: 'mcpToolCall',
                    sanitizedInput: {
                        name: `cursor-${toolName}`,
                        args,
                        providerIdentifier: 'cursor',
                        toolName,
                        serverIdentifier: 'cursor',
                    },
                    resolutionError: `Tool "${toolName}" was not found in namespace "cursor". Discover it with GetDynamicTools before invoking it.`,
                };
            }
            const cursorToolType = mapToolName(toolName);
            logger.debug({ llmToolName, namespace: server, toolName, cursorToolType },
                '[DYNAMIC-TOOLS] cursor native tool routed');
            return {
                cursorToolType,
                sanitizedInput: sanitizeToolInput(toolName, args),
                effectiveToolName: toolName,
            };
        }

        const matched = findMatchingMcpTool(server, toolName, availableMcpTools);
        const resolvedToolName = matched?.toolName ?? toolName;
        // The routing result directly determines which server McpArgs is sent to. What happens when matched=false is

        // "Force sending according to the literal value given by LLM" is a hidden path - the client is likely to report tool not found,

        // Therefore, write down a separate entry to distinguish between "the name does not match" and "the MCP server itself is faulty".

        logger[matched ? 'debug' : 'warn']({
            llmToolName,
            namespace: server,
            toolName,
            resolvedToolName,
            argKeys: Object.keys(args),
            routed: matched
                ? { name: matched.name, serverIdentifier: matched.serverIdentifier }
                : null,
            knownMcpTools: matched ? undefined : availableMcpTools.length,
        }, matched
            ? '[DYNAMIC-TOOLS] CallDynamicTool routed'
            : '[DYNAMIC-TOOLS] CallDynamicTool not in routing table — forwarding as-is');
        // Even if there is no match, it will still be sent - the client callTool is based on toolName, and serverIdentifier is only used as a filter;

        // It would be better for the client to report "tool not found" than for us to swallow the call silently.

        return {
            cursorToolType: 'mcpToolCall',
            sanitizedInput: {
                name: matched?.name ?? (server ? `${server}-${resolvedToolName}` : resolvedToolName),
                args,
                providerIdentifier: matched?.providerIdentifier ?? server,
                toolName: resolvedToolName,
                serverIdentifier: matched?.serverIdentifier ?? server,
            },
        };
    }

    const descriptor = availableMcpTools.find(tool => tool.name === llmToolName);

    if (descriptor && (descriptor.providerIdentifier || descriptor.toolName)) {
        return {
            cursorToolType: 'mcpToolCall',
            sanitizedInput: {
                name: llmToolName,
                args: sanitizedInput,
                providerIdentifier: descriptor.providerIdentifier ?? '',
                toolName: descriptor.toolName ?? '',
                serverIdentifier: descriptor.serverIdentifier ?? '',
            },
        };
    }

    // Dynamic profile will not go here under normal circumstances; retain this defense path to process the model according to

    // The mcp__server__tool name emitted by the Claude Code training routine. Approval is still performed by the client.

    const flat = parseFlatMcpToolName(llmToolName);
    if (flat) {
        const matched = resolveFlatMcpTool(flat, availableMcpTools);
        logger[matched ? 'debug' : 'warn']({
            llmToolName,
            server: flat.server,
            toolName: flat.toolName,
            routed: matched?.name ?? null,
        }, matched
            ? '[DYNAMIC-TOOLS] flat MCP name routed'
            : '[DYNAMIC-TOOLS] flat MCP name not in routing table — forwarding parsed values');
        return {
            cursorToolType: 'mcpToolCall',
            sanitizedInput: {
                name: matched?.name ?? llmToolName,
                args: sanitizedInput,
                providerIdentifier: matched?.providerIdentifier ?? flat.server,
                toolName: matched?.toolName ?? flat.toolName,
                serverIdentifier: matched?.serverIdentifier ?? flat.server,
            },
        };
    }

    return {
        cursorToolType: mapToolName(llmToolName),
        sanitizedInput,
    };
}

import type { AgentServerMessage } from '../../gen/agent_v1_pb';
import { logger } from '../../logger';
import type { ProviderRoundContext } from '../llm/providerRuntime';
import type { LLMContentBlock, LLMMessage } from '../llm/types';
import {
    parseDynamicToolsQuery,
    renderDynamicToolsResult,
    renderSpilledDynamicToolsResult,
    serializeDynamicToolsResult,
    toCursorDynamicNamespace,
    toDynamicNamespace,
    validateDynamicToolsQuery,
    type CursorDynamicToolDefinition,
} from './dynamicTools';
import { finalizeEditToolCall, writeFileViaClient } from './editRuntime';
import { finalizeExecTool } from './execRuntime';
import { fetchMcpState, mergeMcpStateIntoRoutingTable, type McpRoutingEntry, type McpStateServerInfo } from './mcpState';
import { finalizeInteractionTool } from './interactionRuntime';
import { execMessage, toolCallCompleted, toolCallStarted } from './stream';
import { buildToolArgs } from './toolBuilders';
import {
    buildAskQuestionResultFromInteractionResponse,
    buildLocalToolResult,
    buildWebFetchApprovalResultFromInteractionResponse,
    buildWebSearchApprovalResultFromInteractionResponse,
} from './toolResults';
import { finalizeToolCall } from './toolLifecycle';
import { buildEditPlan, buildExecArgs, mapToolToExecArgs, resolveToolCall, type AvailableDynamicBuiltinTool, type AvailableMcpTool, type ToolCallInfo } from './tools';
import { getBackgroundJob, registerBackgroundJob, type AgentSession } from './session';
import { buildExecToolResult } from './toolResults';
import { str } from './toolkit/results/shared';
import { waitForInteractionResponseWithHeartbeat, waitForPromiseWithHeartbeat } from './wait';
import { performWebFetch, performWebSearch } from './web';
import { interactionQuery } from './stream';
import type { ToolResultEnvelope } from './toolResults';
import type { ParsedRunRequest } from './protocol/types';
import type { ReadContextState } from './contextCatalog';

type SubagentModelOverride = ParsedRunRequest['subagentModelOverrides'][number];

function resolveSubagentModel(
    subagentType: string,
    parentModelId: string,
    overrides?: SubagentModelOverride[],
): string {
    const override = overrides?.find(o => o.subagentType === subagentType);
    if (!override || override.selection.case === 'inherit') {
        logger.debug({ subagentType, parentModelId, overrideCount: overrides?.length ?? 0 }, '[TOOL] subagent model → inherit parent');
        return parentModelId;
    }
    if (override.selection.case === 'model' && override.selection.modelId) {
        logger.info({ subagentType, modelId: override.selection.modelId, parentModelId }, '[TOOL] subagent model → override');
        return override.selection.modelId;
    }
    return parentModelId;
}

export interface TaskLaunchContext {
    tc: ToolCallInfo;
    execMessageId: number;
    modelCallId: string;
    startedArgs: Record<string, unknown>;
    sanitizedInput: Record<string, unknown>;
    cursorToolType: string;
}

export async function* runToolCall(params: {
    toolCall: ToolCallInfo;
    availableMcpTools: AvailableMcpTool[];
    conversationId: string;
    currentModelId: string;
    subagentModelOverrides?: SubagentModelOverride[];
    round: number;
    session: AgentSession | null;
    roundContext: Pick<ProviderRoundContext, 'createToolResult' | 'recordToolResult'>;
    messages: LLMMessage[];
    allocateExecMessageId: () => number;
    allocateInteractionId: () => number;
    imageCollector?: LLMContentBlock[];
    readContext?: ReadContextState;
    /**Context required by GetDynamicTools in dynamic namespace mode */

    mcpMetaTool?: ParsedRunRequest['mcpMetaTool'];
    supportsMcpAuth?: boolean;
    cursorDynamicTools?: CursorDynamicToolDefinition[];
    /** Cursor agent projectDir; large discovery results are written to its agent-tools subdirectory. */

    projectDir?: string;
    /** requestContext env.osVersion (`${platform} ${release}`, the machine where the workspace is located); determines the overflow path style. */

    osVersion?: string;
}): AsyncGenerator<AgentServerMessage, void, void> {
    yield* runToolCallInner(params);
}

async function* runToolCallInner(params: Parameters<typeof runToolCall>[0]): AsyncGenerator<AgentServerMessage, void, void> {
    const tc = params.toolCall;
    const resolvedTool = resolveToolCall(
        tc.name,
        tc.input,
        params.availableMcpTools,
        params.cursorDynamicTools,
    );
    const cursorToolType = resolvedTool.cursorToolType;
    const executionToolName = resolvedTool.effectiveToolName ?? tc.name;
    const execArgsType = mapToolToExecArgs(cursorToolType);
    const modelCallId = `${params.conversationId}-${params.round}-${tc.callId.slice(-4)}`;

    if (resolvedTool.resolutionError) {
        // The call is rejected before entering the life cycle - the error will only be fed back to LLM, if not logged

        // Completely invisible on the server side. Here is the unified exit for all rejected paths (the parameter type is illegal,

        // cursor namespace (unregistered tools, etc.), just put this one to cover it, there is no need to make up for it branch by branch.

        logger.warn({
            round: params.round,
            callId: tc.callId,
            llmToolName: tc.name,
            cursorToolType,
            error: resolvedTool.resolutionError,
        }, '[DYNAMIC-TOOLS] tool call rejected before execution');
        const startedArgs = buildToolArgs(tc.name, resolvedTool.sanitizedInput, tc.callId, {
            conversationId: params.conversationId,
            currentModelId: params.currentModelId,
        });
        yield toolCallStarted(tc.callId, cursorToolType, startedArgs, modelCallId);
        const finalized = finalizeToolCall({
            roundContext: params.roundContext,
            messages: params.messages,
            cursorToolType,
            toolName: tc.name,
            callId: tc.callId,
            startedArgs,
            rawToolResult: { result: { case: 'error', value: { error: resolvedTool.resolutionError } } },
            input: resolvedTool.sanitizedInput,
            modelCallId,
        });
        yield finalized.frame;
        return;
    }

    // sanitizedInput full complement:

    //
    //   - taskToolCall: SubAgent in BYOK mode must inherit the main dialog model (Scenario A).

    //     Even though the model field has been removed from the schema of taskTool.ts, it is still unconditionally enforced here.

    //     Override model / modelId - to protect against "composer-2-fast" etc. remaining in LLM memory

    //     The official fallback route name slips in through means other than the schema (for example, LLM in

    //     arguments are stuffed with non-schema fields). The client-side SubAgent is determined by this field.

    //     Whichever model you choose, if you make a mistake, just hang up.

    let sanitizedInput = resolvedTool.sanitizedInput;
    if (cursorToolType === 'taskToolCall') {
        const subagentType = (sanitizedInput.subagent_type ?? sanitizedInput.subagentType ?? 'explore') as string;
        const resolvedModelId = resolveSubagentModel(subagentType, params.currentModelId, params.subagentModelOverrides);
        sanitizedInput = { ...sanitizedInput, model: resolvedModelId, modelId: resolvedModelId };
    }
    let startedArgs: Record<string, unknown>;
    try {
        startedArgs = buildToolArgs(executionToolName, sanitizedInput, tc.callId, {
            conversationId: params.conversationId,
            currentModelId: params.currentModelId,
        });
    } catch (e) {
        // Server-side buildArgs fails (such as file reading/parsing errors) → send proto error result instead of exec

        const errorMsg = e instanceof Error ? e.message : String(e);
        logger.warn({ tool: tc.name, callId: tc.callId, error: errorMsg }, '[TOOL] buildStartedArgs failed');
        const errorArgs = { path: String(sanitizedInput.path ?? sanitizedInput.target_notebook ?? '') };
        yield toolCallStarted(tc.callId, cursorToolType, errorArgs, modelCallId);
        const errorResult = { result: { case: 'error', value: { message: errorMsg } } };
        yield toolCallCompleted(tc.callId, cursorToolType, errorArgs, errorResult, modelCallId);
        params.roundContext.recordToolResult(params.messages, params.roundContext.createToolResult({
            toolCallId: tc.callId,
            toolName: tc.name,
            content: `Error: ${errorMsg}`,
            isError: true,
        }));
        return;
    }

    // editToolCall (Edit/Write/ApplyPatch/EditNotebook):
    // Official process: editToolCallDelta → toolCallStarted → readArgs exec → server apply plan → writeArgs exec → toolCallCompleted.

    // The file content is subject to Client readResult, and Server no longer uses local fs to precompute.

    if (cursorToolType === 'editToolCall' && params.session) {
        let plan;
        try {
            plan = buildEditPlan(executionToolName, sanitizedInput, tc.callId, {
                conversationId: params.conversationId,
                currentModelId: params.currentModelId,
            });
        } catch (e) {
            const errorMsg = e instanceof Error ? e.message : String(e);
            logger.warn({ tool: tc.name, callId: tc.callId, error: errorMsg }, '[TOOL] editToolCall buildEditPlan failed');
            yield toolCallStarted(tc.callId, cursorToolType, startedArgs, modelCallId);
            const errorResult = { result: { case: 'error', value: { message: errorMsg } } };
            yield toolCallCompleted(tc.callId, cursorToolType, startedArgs, errorResult, modelCallId);
            params.roundContext.recordToolResult(params.messages, params.roundContext.createToolResult({
                toolCallId: tc.callId,
                toolName: tc.name,
                content: `Error: ${errorMsg}`,
                isError: true,
            }));
            return;
        }

        yield* finalizeEditToolCall({
            session: params.session,
            toolName: tc.name,
            callId: tc.callId,
            modelCallId,
            startedArgs,
            input: sanitizedInput,
            plan,
            roundContext: params.roundContext,
            messages: params.messages,
            allocateExecMessageId: params.allocateExecMessageId,
        });
        return;
    }

    yield toolCallStarted(tc.callId, cursorToolType, startedArgs, modelCallId);

    // communicateUpdateToolCall: automatically completed on the server side (without exec)

    // The subagent reports progress and final summary through this tool, and the client extracts the finalSummary from the frame

    if (cursorToolType === 'communicateUpdateToolCall') {
        const currentStep = typeof startedArgs.currentStep === 'string' ? startedArgs.currentStep : '';
        const result = {
            result: {
                case: 'success',
                value: {
                    currentStep,
                    messageIndex: params.messages.length,
                },
            },
        };
        const finalized = finalizeToolCall({
            roundContext: params.roundContext,
            messages: params.messages,
            cursorToolType,
            toolName: tc.name,
            callId: tc.callId,
            startedArgs,
            rawToolResult: result,
            input: sanitizedInput,
            modelCallId,
        });
        yield finalized.frame;
        logger.info({ tool: tc.name, currentStep, hasFinalSummary: !!startedArgs.finalSummary }, '[TOOL] communicateUpdate auto-completed');
        return;
    }

    // awaitToolCall (AwaitShell): Offload shell/subagent according to background job registry.

    //   - shell job: readArgs reads {terminalsFolder}/{shellId}.txt terminal file (client default channel)

    //   - subagent job: subagentAwaitArgs (agentId + timeoutMs) → SubagentAwaitResult
    // Routing is based on the kind registered during launch, and does not rely on guessing the path prefix.

    // Verification: cursor-agent-exec (execution side) only consumes the exec channel issued by the server, and the routing decision is made on the server side

    //       (client forceServerSideSubagent / enableAwaitForSubagents, main.unminify.js:~834450).

    if (cursorToolType === 'awaitToolCall' && params.session) {
        const taskId = str(sanitizedInput.task_id ?? sanitizedInput.taskId);
        const job = taskId ? getBackgroundJob(params.session, taskId) : undefined;
        const blockUntilMs = typeof sanitizedInput.block_until_ms === 'number'
            ? sanitizedInput.block_until_ms
            : typeof sanitizedInput.blockUntilMs === 'number'
                ? sanitizedInput.blockUntilMs
                : 30000;

        if (job?.kind === 'subagent') {
            // subagent: Take the dedicated subagentAwaitArgs channel.

            const args = {
                agentId: job.agentId ?? taskId,
                timeoutMs: blockUntilMs,
            };
            const execId = `${tc.callId}-exec`;
            const execMessageId = params.allocateExecMessageId();
            yield execMessage(execMessageId, execId, 'subagentAwaitArgs', args);
            yield* finalizeExecTool({
                session: params.session,
                toolName: tc.name,
                callId: tc.callId,
                cursorToolType,
                execMessageId,
                modelCallId,
                startedArgs,
                input: sanitizedInput,
                roundContext: params.roundContext,
                messages: params.messages,
                imageCollector: params.imageCollector,
            });
            return;
        }

        // Shell job (or unregistered task_id, conservatively handled as shell terminal file): readArgs reads the terminal file.

        // Path: {terminalsFolder}/{shellId}.txt. terminalsFolder gets the registry registration value or session.

        const terminalsFolder = job?.terminalsFolder ?? params.session.terminalsFolder;
        const shellId = job?.shellId !== undefined ? String(job.shellId) : taskId;
        const path = terminalsFolder && shellId
            ? `${terminalsFolder}/${shellId}.txt`
            : str(sanitizedInput.path ?? taskId);
        const args: Record<string, unknown> = {
            path,
            toolCallId: tc.callId,
            ...(typeof sanitizedInput.offset === 'number' ? { offset: sanitizedInput.offset } : {}),
            ...(typeof sanitizedInput.limit === 'number' ? { limit: sanitizedInput.limit } : {}),
        };
        const execId = `${tc.callId}-exec`;
        const execMessageId = params.allocateExecMessageId();
        yield execMessage(execMessageId, execId, 'readArgs', args);
        yield* finalizeExecTool({
            session: params.session,
            toolName: tc.name,
            callId: tc.callId,
            cursorToolType,
            execMessageId,
            modelCallId,
            startedArgs,
            input: sanitizedInput,
            roundContext: params.roundContext,
            messages: params.messages,
            imageCollector: params.imageCollector,
        });
        return;
    }

    if (execArgsType && params.session) {
        let args: Record<string, unknown>;
        try {
            const execModelId = cursorToolType === 'taskToolCall' && typeof sanitizedInput.modelId === 'string'
                ? sanitizedInput.modelId
                : params.currentModelId;
            args = buildExecArgs(executionToolName, sanitizedInput, tc.callId, {
                conversationId: params.conversationId,
                currentModelId: execModelId,
            });
        } catch (e) {
            // Server-side buildExecArgs fails → send error result

            const errorMsg = e instanceof Error ? e.message : String(e);
            logger.warn({ tool: tc.name, callId: tc.callId, error: errorMsg }, '[TOOL] buildExecArgs failed');
            const errorResult = { result: { case: 'error', value: { message: errorMsg } } };
            yield toolCallCompleted(tc.callId, cursorToolType, startedArgs, errorResult, modelCallId);
            params.roundContext.recordToolResult(params.messages, params.roundContext.createToolResult({
                toolCallId: tc.callId,
                toolName: tc.name,
                content: `Error: ${errorMsg}`,
                isError: true,
            }));
            return;
        }
        const execId = `${tc.callId}-exec`;
        const execMessageId = params.allocateExecMessageId();
        yield execMessage(execMessageId, execId, execArgsType, args);
        yield* finalizeExecTool({
            session: params.session,
            toolName: tc.name,
            callId: tc.callId,
            cursorToolType,
            execMessageId,
            modelCallId,
            startedArgs,
            input: sanitizedInput,
            roundContext: params.roundContext,
            messages: params.messages,
            imageCollector: params.imageCollector,
            readContext: params.readContext,
        });
        return;
    }

    if (cursorToolType === 'askQuestionToolCall' && params.session) {
        yield* finalizeInteractionTool({
            session: params.session,
            interactionId: params.allocateInteractionId(),
            queryCase: 'askQuestionInteractionQuery',
            queryValue: {
                args: startedArgs,
                toolCallId: tc.callId,
            },
            expectedResponseCase: 'askQuestionInteractionResponse',
            buildRawToolResult: (interactionResponse) => buildAskQuestionResultFromInteractionResponse(interactionResponse),
            roundContext: params.roundContext,
            messages: params.messages,
                        cursorToolType,
            toolName: tc.name,
            callId: tc.callId,
            startedArgs,
            input: sanitizedInput,
            modelCallId,
        });
        return;
    }

    // ── GetDynamicTools: Server-side self-executed discovery meta tool ──

    //
    // Output results without going through the client exec channel - the server itself passes mcpStateExecArgs to the client

    // Retrieve the complete schema, render it into JSON and feed it directly back to LLM.

    //
    // 1:1 replica of official behavior (analysis/mcp-dynamic-tools.md §4.5):

    //   - server_identifiers: query with namespace passes the specific server;

    //     Pass empty array across namespace search/catalog (= want all)

    //   - No caching: According to the official test, mcpStateExecArgs was sent 4 times for 4 queries in the same round.

    if (cursorToolType === 'getMcpToolsToolCall') {
        const query = parseDynamicToolsQuery(sanitizedInput);

        const invalidQuery = validateDynamicToolsQuery(query);
        if (invalidQuery) {
            const finalized = finalizeToolCall({
                roundContext: params.roundContext,
                messages: params.messages,
                cursorToolType,
                toolName: tc.name,
                callId: tc.callId,
                startedArgs,
                rawToolResult: { result: { case: 'error', value: { error: invalidQuery } } },
                input: sanitizedInput,
                modelCallId,
            });
            yield finalized.frame;
            return;
        }

        const queryMode = query.pattern
            ? (query.namespace ? 'search_in_namespace' : 'search')
            : query.namespace
                ? (query.toolName ? 'single_tool' : 'namespace')
                : 'catalog';
        const cursorNamespace = toCursorDynamicNamespace(params.cursorDynamicTools ?? []);
        const cursorOnlyQuery = query.namespace === 'cursor';
        const shouldFetchMcp = !cursorOnlyQuery && params.mcpMetaTool?.enabled === true;
        const scoped = query.namespace && !cursorOnlyQuery ? [query.namespace] : [];
        logger.info({
            callId: tc.callId,
            queryMode,
            namespace: query.namespace,
            toolName: query.toolName,
            pattern: query.pattern,
            fetchScope: cursorOnlyQuery ? 'cursor-local' : shouldFetchMcp ? (scoped.length > 0 ? scoped : 'all') : 'none',
        }, '[DYNAMIC-TOOLS] GetDynamicTools query');

        let servers: McpStateServerInfo[] | null = [];
        if (shouldFetchMcp) {
            servers = yield* fetchMcpState({
                session: params.session,
                serverIdentifiers: scoped,
                allocateExecId: params.allocateExecMessageId,
            });
        }

        const namespaces = [] as ReturnType<typeof toDynamicNamespace>[];
        if (cursorNamespace && (!query.namespace || cursorOnlyQuery))
            namespaces.push(cursorNamespace);
        if (servers !== null) {
            const mcpServers = cursorNamespace
                ? servers.filter(server => server.serverIdentifier !== 'cursor')
                : servers;
            const routingMerge = mergeMcpStateIntoRoutingTable(
                params.availableMcpTools as McpRoutingEntry[],
                mcpServers,
            );
            if (routingMerge.added > 0 || routingMerge.updated > 0) {
                logger.info({
                    callId: tc.callId,
                    ...routingMerge,
                    routingTableSize: params.availableMcpTools.length,
                }, '[DYNAMIC-TOOLS] routing table synchronized from discovery');
            }
            namespaces.push(...mcpServers.map(server => toDynamicNamespace(server, params.supportsMcpAuth === true)));
        }

        let rawToolResult: ToolResultEnvelope;
        if (servers === null && namespaces.length === 0) {
            logger.warn({ callId: tc.callId, queryMode },
                '[DYNAMIC-TOOLS] discovery failed — client returned no MCP state');
            rawToolResult = {
                result: {
                    case: 'error',
                    value: { error: 'Failed to retrieve MCP tool definitions from the client.' },
                },
            };
        }
        else {
            if (servers === null) {
                logger.warn({ callId: tc.callId, queryMode },
                    '[DYNAMIC-TOOLS] MCP discovery failed — returning available cursor namespace');
            }
            const rendered = renderDynamicToolsResult(query, namespaces);
            const serialized = serializeDynamicToolsResult(rendered, {
                projectDir: params.projectDir,
                osVersion: params.osVersion,
            });
            // Large results are written to the machine where the workspace is located by client agent-exec (officially the same write executor); failure is downgraded to inline according to the official behavior

            let content = serialized.content;
            let outputFilePath: string | undefined;
            if (serialized.spill) {
                const written = yield* writeFileViaClient({
                    session: params.session,
                    allocateExecMessageId: params.allocateExecMessageId,
                    path: serialized.spill.path,
                    fileText: serialized.spill.fileText,
                    toolCallId: tc.callId,
                    execLabel: 'spill',
                });
                if ('path' in written) {
                    outputFilePath = written.path;
                    content = renderSpilledDynamicToolsResult({ ...serialized, spill: serialized.spill }, written.path);
                }
                else {
                    logger.warn({
                        callId: tc.callId,
                        path: serialized.spill.path,
                        error: written.error,
                    }, '[DYNAMIC-TOOLS] client spill write failed — falling back to inline content');
                }
            }
            logger.info({
                callId: tc.callId,
                queryMode,
                resultMode: rendered.mode,
                namespaces: namespaces.map(namespace => ({
                    name: namespace.name,
                    source: namespace.source,
                    status: namespace.status,
                    error: namespace.error,
                    tools: namespace.tools.length,
                })),
                matches: Array.isArray(rendered.matches) ? rendered.matches.length : undefined,
                payloadBytes: serialized.payloadBytes,
                contentBytes: Buffer.byteLength(content, 'utf8'),
                wroteToFile: outputFilePath !== undefined,
                outputFilePath,
                ...(rendered.error ? { error: rendered.error } : {}),
            }, '[DYNAMIC-TOOLS] GetDynamicTools result');
            rawToolResult = {
                result: {
                    case: 'success',
                    value: {
                        content,
                        ...(outputFilePath ? { outputFilePath } : {}),
                    },
                },
            };
        }

        const finalized = finalizeToolCall({
            roundContext: params.roundContext,
            messages: params.messages,
            cursorToolType,
            toolName: tc.name,
            callId: tc.callId,
            startedArgs,
            rawToolResult,
            input: sanitizedInput,
            modelCallId,
        });
        yield finalized.frame;
        return;
    }

    if (cursorToolType === 'webSearchToolCall') {
        let approved = true
        let rejectionResult: ToolResultEnvelope | undefined
        if (params.session) {
            const interactionId = params.allocateInteractionId()
            yield interactionQuery(interactionId, 'webSearchRequestQuery', { args: startedArgs })
            const response = yield* waitForInteractionResponseWithHeartbeat(params.session, interactionId, 'webSearchRequestResponse', null)
            const ir = response ? (response.interactionResponse as Record<string, unknown>) : null
            if (ir) {
                const approval = buildWebSearchApprovalResultFromInteractionResponse(ir)
                if (!approval.approved) {
                    approved = false
                    rejectionResult = approval.result ?? buildLocalToolResult(cursorToolType, sanitizedInput)
                }
            }
        }

        let rawToolResult: ToolResultEnvelope
        if (approved) {
            try {
                const refs = yield* waitForPromiseWithHeartbeat(performWebSearch(String(sanitizedInput.searchTerm || sanitizedInput.search_term || '')))
                rawToolResult = { result: { case: 'success', value: { references: refs } } }
            }
            catch (e) {
                rawToolResult = { result: { case: 'error', value: { error: e instanceof Error ? e.message : 'web search failed' } } }
            }
        }
        else {
            rawToolResult = rejectionResult!
        }

        const finalized = finalizeToolCall({
            roundContext: params.roundContext,
            messages: params.messages,
            cursorToolType,
            toolName: tc.name,
            callId: tc.callId,
            startedArgs,
            rawToolResult,
            input: sanitizedInput,
            modelCallId,
        })
        yield finalized.frame
        return
    }

    if (cursorToolType === 'webFetchToolCall') {
        // Phase 1: Approval (skipApproval=true means the client automatically approves, but an interactive handshake is still required)

        let approved = true
        let rejectionResult: ToolResultEnvelope | undefined
        if (params.session) {
            const interactionId = params.allocateInteractionId()
            yield interactionQuery(interactionId, 'webFetchRequestQuery', { args: startedArgs })
            const response = yield* waitForInteractionResponseWithHeartbeat(params.session, interactionId, 'webFetchRequestResponse', null)
            const ir = response ? (response.interactionResponse as Record<string, unknown>) : null
            if (ir) {
                const approval = buildWebFetchApprovalResultFromInteractionResponse(ir)
                if (!approval.approved) {
                    approved = false
                    rejectionResult = approval.result ?? buildLocalToolResult(cursorToolType, sanitizedInput)
                }
            }
        }

        // Phase 2: Asynchronous execution

        let rawToolResult: ToolResultEnvelope
        if (approved) {
            try {
                const fetchResult = yield* waitForPromiseWithHeartbeat(performWebFetch(String(sanitizedInput.url || '')))
                rawToolResult = { result: { case: 'success', value: { url: fetchResult.url, markdown: fetchResult.markdown } } }
            }
            catch (e) {
                rawToolResult = { result: { case: 'error', value: { url: String(sanitizedInput.url || ''), error: e instanceof Error ? e.message : 'web fetch failed' } } }
            }
        }
        else {
            rawToolResult = rejectionResult!
        }

        // Phase 3: Result encapsulation

        const finalized = finalizeToolCall({
            roundContext: params.roundContext,
            messages: params.messages,
            cursorToolType,
            toolName: tc.name,
            callId: tc.callId,
            startedArgs,
            rawToolResult,
            input: sanitizedInput,
            modelCallId,
        })
        yield finalized.frame
        return
    }

    // createPlanToolCall: interactive handshake (CreatePlanRequestQuery → CreatePlanRequestResponse)

    if (cursorToolType === 'createPlanToolCall' && params.session) {
        yield* finalizeInteractionTool({
            session: params.session,
            interactionId: params.allocateInteractionId(),
            queryCase: 'createPlanRequestQuery',
            queryValue: {
                args: startedArgs,
                toolCallId: tc.callId,
            },
            expectedResponseCase: 'createPlanRequestResponse',
            buildRawToolResult: (interactionResponse) => {
                const resp = interactionResponse as Record<string, unknown> | undefined;
                // interactionResponse structure: { id, createPlanRequestResponse: { result: { success:{}, planUri } } }

                const inner = resp?.createPlanRequestResponse as Record<string, unknown> | undefined;
                const result = inner?.result as Record<string, unknown> | undefined;
                if (result?.success !== undefined) {
                    return {
                        result: { case: 'success', value: {} },
                        ...(typeof result.planUri === 'string' ? { planUri: result.planUri } : {}),
                    };
                }
                return { result: { case: 'error', value: { error: 'CreatePlan failed' } } };
            },
            roundContext: params.roundContext,
            messages: params.messages,
            cursorToolType,
            toolName: tc.name,
            callId: tc.callId,
            startedArgs,
            input: sanitizedInput,
            modelCallId,
        });
        return;
    }

    // switchModeToolCall: interactive handshake (switchModeRequestQuery → switchModeRequestResponse)

    // Packet capture evidence (GPT.jsonl idx=27/6):

    //   Server → Client: interactionQuery { switchModeRequestQuery { args { targetModeId, explanation, toolCallId } } }
    //   Client → Server: interactionResponse { switchModeRequestResponse { approved {} } }
    // The mode is actually switched only after the user approves it.

    if (cursorToolType === 'switchModeToolCall' && params.session) {
        yield* finalizeInteractionTool({
            session: params.session,
            interactionId: params.allocateInteractionId(),
            queryCase: 'switchModeRequestQuery',
            queryValue: {
                args: startedArgs,
                toolCallId: tc.callId,
            },
            expectedResponseCase: 'switchModeRequestResponse',
            buildRawToolResult: (interactionResponse) => {
                const resp = interactionResponse as Record<string, unknown> | undefined;
                // interactionResponse structure: { id, switchModeRequestResponse: { approved:{} } }

                const inner = resp?.switchModeRequestResponse as Record<string, unknown> | undefined;
                if (inner?.approved) {
                    const targetModeId = typeof sanitizedInput.target_mode_id === 'string'
                        ? sanitizedInput.target_mode_id
                        : typeof sanitizedInput.targetModeId === 'string'
                            ? sanitizedInput.targetModeId
                            : 'agent';
                    return { result: { case: 'success', value: { toModeId: targetModeId } } };
                }
                return { result: { case: 'error', value: { error: 'Mode switch rejected by user' } } };
            },
            roundContext: params.roundContext,
            messages: params.messages,
            cursorToolType,
            toolName: tc.name,
            callId: tc.callId,
            startedArgs,
            input: sanitizedInput,
            modelCallId,
        });
        return;
    }

    const finalized = finalizeToolCall({
        roundContext: params.roundContext,
        messages: params.messages,
                cursorToolType,
        toolName: tc.name,
        callId: tc.callId,
        startedArgs,
        rawToolResult: buildLocalToolResult(cursorToolType, sanitizedInput),
        input: sanitizedInput,
        modelCallId,
    });
    yield finalized.frame;
}

// ──Task concurrency support──


/** Phase 1: Send toolCallStarted + execMessage without waiting for the result */

export async function* launchTaskTool(params: {
    toolCall: ToolCallInfo;
    availableMcpTools: AvailableMcpTool[];
    conversationId: string;
    currentModelId: string;
    subagentModelOverrides?: SubagentModelOverride[];
    round: number;
    allocateExecMessageId: () => number;
    /** cursor namespace Registered built-in tools - Task is unpacked accordingly when it comes in via CallDynamicTool */

    cursorDynamicTools?: AvailableDynamicBuiltinTool[];
}): AsyncGenerator<AgentServerMessage, TaskLaunchContext | null, void> {
    const tc = params.toolCall;
    const resolvedTool = resolveToolCall(
        tc.name,
        tc.input,
        params.availableMcpTools,
        params.cursorDynamicTools,
    );
    const cursorToolType = resolvedTool.cursorToolType;
    // tc.name is the LLM side name (CallDynamicTool in dynamic mode), which is only used for result feedback;

    // The args construction must use the unpacked execution side name, otherwise it will go to the builder of McpArgs.

    const executionToolName = resolvedTool.effectiveToolName ?? tc.name;
    const modelCallId = `${params.conversationId}-${params.round}-${tc.callId.slice(-4)}`;

    let sanitizedInput = resolvedTool.sanitizedInput;
    const subagentType = (sanitizedInput.subagent_type ?? sanitizedInput.subagentType ?? 'explore') as string;
    const resolvedModelId = resolveSubagentModel(subagentType, params.currentModelId, params.subagentModelOverrides);
    sanitizedInput = { ...sanitizedInput, model: resolvedModelId, modelId: resolvedModelId };

    logger.info({
        callId: tc.callId,
        llmToolName: tc.name,
        executionToolName,
        runInBackground: sanitizedInput.run_in_background ?? sanitizedInput.runInBackground ?? '(unset)',
        resume: sanitizedInput.resume ?? '(none)',
        subagentType,
        resolvedModelId,
    }, '[TOOL] taskToolCall dispatching');

    let startedArgs: Record<string, unknown>;
    try {
        startedArgs = buildToolArgs(executionToolName, sanitizedInput, tc.callId, {
            conversationId: params.conversationId,
            currentModelId: params.currentModelId,
        });
    }
    catch (e) {
        const errorMsg = e instanceof Error ? e.message : String(e);
        logger.warn({ tool: tc.name, callId: tc.callId, error: errorMsg }, '[TOOL] taskToolCall buildStartedArgs failed');
        return null;
    }

    yield toolCallStarted(tc.callId, cursorToolType, startedArgs, modelCallId);

    let args: Record<string, unknown>;
    try {
        const execModelId = typeof sanitizedInput.modelId === 'string'
            ? sanitizedInput.modelId
            : params.currentModelId;
        args = buildExecArgs(executionToolName, sanitizedInput, tc.callId, {
            conversationId: params.conversationId,
            currentModelId: execModelId,
        });
    }
    catch (e) {
        const errorMsg = e instanceof Error ? e.message : String(e);
        logger.warn({ tool: tc.name, callId: tc.callId, error: errorMsg }, '[TOOL] taskToolCall buildExecArgs failed');
        return null;
    }

    const execMessageId = params.allocateExecMessageId();
    yield execMessage(execMessageId, `${tc.callId}-exec`, 'subagentArgs', args);

    return { tc, execMessageId, modelCallId, startedArgs, sanitizedInput, cursorToolType };
}

/** Phase 3: Concurrently await all Task results and generate completedFrame */

export function finalizeTaskResult(
    ctx: TaskLaunchContext,
    execResult: Record<string, unknown> | null,
    roundContext: Pick<ProviderRoundContext, 'createToolResult' | 'recordToolResult'>,
    messages: LLMMessage[],
    session?: AgentSession | null,
): AgentServerMessage {
    if (execResult && 'execClientMessage' in execResult) {
        const ecm = execResult.execClientMessage as Record<string, unknown>;
        const sr = ecm.subagentResult as Record<string, unknown> | undefined;
        const success = sr?.success as Record<string, unknown> | undefined;
        logger.info({
            tool: ctx.tc.name,
            callId: ctx.tc.callId,
            agentId: success?.agentId,
            toolCallCount: success?.toolCallCount,
            finalMsgLen: typeof success?.finalMessage === 'string' ? success.finalMessage.length : 0,
        }, '[TOOL] task exec result received');

        // Subagent transfers to background (SubagentSuccess.background_reason != 0): Register background job,

        // For subsequent AwaitShell(task_id=agentId) polling through the subagentAwaitArgs channel.

        if (session && success && typeof success.agentId === 'string') {
            const reason = success.backgroundReason;
            const isBg = (typeof reason === 'number' && reason !== 0)
                || (typeof reason === 'string' && reason !== 'SUBAGENT_BACKGROUND_REASON_UNSPECIFIED' && reason !== 'UNSPECIFIED' && reason !== '0' && reason !== '');
            if (isBg) {
                registerBackgroundJob(session, success.agentId, {
                    kind: 'subagent',
                    agentId: success.agentId,
                    ...(typeof success.transcriptPath === 'string' ? { transcriptPath: success.transcriptPath } : {}),
                });
            }
        }

        const finalized = finalizeToolCall({
            roundContext,
            messages,
            cursorToolType: ctx.cursorToolType,
            toolName: ctx.tc.name,
            callId: ctx.tc.callId,
            startedArgs: ctx.startedArgs,
            rawToolResult: buildExecToolResult(ctx.cursorToolType, ecm, ctx.sanitizedInput),
            input: ctx.sanitizedInput,
            modelCallId: ctx.modelCallId,
        });
        return finalized.frame;
    }

    logger.warn({ tool: ctx.tc.name, callId: ctx.tc.callId }, '[TOOL] task exec ended without result');
    const finalized = finalizeToolCall({
        roundContext,
        messages,
        cursorToolType: ctx.cursorToolType,
        toolName: ctx.tc.name,
        callId: ctx.tc.callId,
        startedArgs: ctx.startedArgs,
        rawToolResult: { result: { case: 'error', value: { message: 'no result' } } },
        input: ctx.sanitizedInput,
        modelCallId: ctx.modelCallId,
    });
    return finalized.frame;
}

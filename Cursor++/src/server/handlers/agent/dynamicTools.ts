/**
 * Dynamic Tools — GetDynamicTools results rendering

 *
 * The basic shape comes from the actual measurement of Cursor 3.15.6, and follows the status/error and big results of 3.17.8

 * outputFilePath behavior:

 *
 *   {"namespace":"x","toolName":"y"} → {mode:"single_tool", namespace, namespaceStatus, tool}
 *   {"namespace":"x"}                → {mode:"namespace",   namespace, namespaceStatus, tools[]}
 *   {"pattern":"re"}                 → {mode:"search",      pattern, matches[]}
 *   {}                               → {mode:"catalog",     namespaces[]}
 *
 * Two key differences (copy, don't "optimize"):

 *   - inputSchema only appears in single_tool/namespace; search/catalog only appears in

 *     tool + description. Corresponds to "namespace and single-tool lookups in prompt

 *     always return the complete description"。
 *   - When the description of search/catalog exceeds 200 characters, it will be truncated to

 *     slice(0,185) + "... [truncated]", the total length is exactly 200.

 */
import { randomUUID } from 'node:crypto';
import { posix, win32 } from 'node:path';
import type { McpStateServerInfo, McpStateToolDefinition } from './mcpState';
import type { LLMTool } from '../llm/types';
import { findToolByAlias } from './toolRegistry';

/** Truncated suffix — measured original text, length 15 */

const TRUNCATION_SUFFIX = '... [truncated]';
/** 3.17.8: Truncate if it exceeds 200 characters; retain 185 + 15 character suffix. */

const DESCRIPTION_LIMIT = 200;
const TRUNCATION_BODY_LIMIT = DESCRIPTION_LIMIT - TRUNCATION_SUFFIX.length;
/** 3.17.8 Agent-exec's GetDynamicTools large result overflow threshold. */

export const DYNAMIC_TOOLS_SPILL_THRESHOLD_BYTES = 12_000;
export const CURSOR_DYNAMIC_NAMESPACE = 'cursor';
export const CURSOR_DYNAMIC_NAMESPACE_DESCRIPTION = "Native Cursor tools for this session. These are highly recommended and useful tools that you should use when the right situation arises. Don't be afraid to look at one if it seems relevant, even if you don't end up using it. You MUST read the tool schemas before calling them.";

/** Align the core static protection collection of dynamicToolProfile=final (mapped by this project's canonicalName). */

const FINAL_PROFILE_STATIC_TOOLS = new Set([
    'AskQuestion',
    'ApplyPatch',
    'CreatePlan',
    'Edit',
    'Glob',
    'Grep',
    'Read',
    'Shell',
    'Write',
    'updateCurrentStep',
    // Discovery/invocation meta tools are always static to prevent recursive discovery.

    'GetDynamicTools',
    'CallDynamicTool',
    // MCP resource discovery itself must remain directly callable. Official
    // final-profile captures keep ListMcpResources static while exposing
    // FetchMcpResource through the reserved cursor namespace.
    'ListMcpResources',
]);

export interface CursorDynamicToolDefinition {
    tool: string;
    description: string;
    inputSchema: Record<string, unknown>;
    conciseStaticContext?: string;
}

const DYNAMIC_TOOL_CONCISE_CONTEXT: Record<string, string> = {
    TodoWrite: 'Use this tool to manage complex multi-step tasks.',
    ReadLints: 'Check for linter errors after substantive edits.',
    SwitchMode: 'Switch between available modes. Proactively consider switching modes for relevant requests.',
};

export function buildCursorNamespaceDescription(tools: CursorDynamicToolDefinition[]): string {
    const instructions = tools.flatMap(tool => tool.conciseStaticContext
        ? [`- ${tool.tool}: ${tool.conciseStaticContext}`]
        : []);
    return instructions.length === 0
        ? CURSOR_DYNAMIC_NAMESPACE_DESCRIPTION
        : [CURSOR_DYNAMIC_NAMESPACE_DESCRIPTION, '', 'Here are some crucial instructions:', ...instructions].join('\n');
}

export function shouldEnableBuiltinDynamicProfile(params: {
    clientSupportsDynamicTools: boolean;
    mcpMetaToolEnabled: boolean;
    previousDynamicToolCount?: number;
    isSubagent: boolean;
}): boolean {
    if (params.isSubagent)
        return false;
    return params.clientSupportsDynamicTools
        || params.mcpMetaToolEnabled
        || (params.previousDynamicToolCount ?? 0) > 0;
}

function normalizeDynamicBuiltinSchema(value: unknown): unknown {
    if (Array.isArray(value))
        return value.map(normalizeDynamicBuiltinSchema);
    if (!value || typeof value !== 'object')
        return value;
    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, nested]) => {
            if (key === 'type' && typeof nested === 'string'
                && ['OBJECT', 'STRING', 'NUMBER', 'INTEGER', 'BOOLEAN', 'ARRAY', 'NULL'].includes(nested)) {
                return [key, nested.toLowerCase()];
            }
            return [key, normalizeDynamicBuiltinSchema(nested)];
        }),
    );
}

export function partitionCursorBuiltinTools(
    tools: LLMTool[],
    enabled: boolean,
): { staticTools: LLMTool[]; dynamicTools: CursorDynamicToolDefinition[] } {
    if (!enabled)
        return { staticTools: tools, dynamicTools: [] };
    const staticTools: LLMTool[] = [];
    const dynamicTools: CursorDynamicToolDefinition[] = [];
    for (const tool of tools) {
        const canonicalName = findToolByAlias(tool.name)?.canonicalName ?? tool.name;
        if (FINAL_PROFILE_STATIC_TOOLS.has(canonicalName)) {
            staticTools.push(tool);
            continue;
        }
        dynamicTools.push({
            tool: tool.name,
            description: tool.description,
            inputSchema: normalizeDynamicBuiltinSchema(tool.inputSchema) as Record<string, unknown>,
            ...(DYNAMIC_TOOL_CONCISE_CONTEXT[canonicalName]
                ? { conciseStaticContext: DYNAMIC_TOOL_CONCISE_CONTEXT[canonicalName] }
                : {}),
        });
    }
    dynamicTools.sort((left, right) => left.tool.localeCompare(right.tool));
    return { staticTools, dynamicTools };
}

export function contextualizeDynamicMetaTools(
    tools: LLMTool[],
    dynamicTools: CursorDynamicToolDefinition[],
): LLMTool[] {
    if (dynamicTools.length === 0)
        return tools;
    const names = dynamicTools.map(tool => tool.tool).join(', ');
    return tools.map((tool) => {
        if (tool.name === 'GetDynamicTools') {
            return {
                ...tool,
                description: `${tool.description}\n\nFirst-party Cursor tools: the reserved namespace "cursor" lists built-in Cursor tools available on demand (${names}). Discover their schemas here, then invoke them via CallDynamicTool; they run natively with their own approvals and rendering.`,
            };
        }
        if (tool.name === 'CallDynamicTool') {
            return {
                ...tool,
                description: `${tool.description}\n\nTools in the reserved "cursor" namespace run as native Cursor tools with their original approvals and result rendering.`,
            };
        }
        return tool;
    });
}

export function toCursorDynamicNamespace(tools: CursorDynamicToolDefinition[]): DynamicNamespace | null {
    if (tools.length === 0)
        return null;
    return {
        name: CURSOR_DYNAMIC_NAMESPACE,
        source: 'cursor',
        description: buildCursorNamespaceDescription(tools),
        tools: tools.map(tool => ({
            tool: tool.tool,
            description: tool.description,
            inputSchema: tool.inputSchema,
        })),
    };
}

/**
 * description clipping for search/catalog schema.

 * If the limit is not exceeded, it will be returned as is (no suffix added).

 */
export function shortenDescription(description: string): string {
    if (description.length <= DESCRIPTION_LIMIT)
        return description;
    return description.slice(0, TRUNCATION_BODY_LIMIT) + TRUNCATION_SUFFIX;
}

/**
 * Authentication tools automatically added to the server.

 *
 * Actual measurement: When requestContext.supports_mcp_auth = true, each MCP namespace

 * There will always be this extra item at the end of tools - it is not in the descriptor issued by the client.

 * It is filled in out of thin air by the server.

 */
export const MCP_AUTH_TOOL = {
    tool: 'mcp_auth',
    description: 'Authenticate this MCP server so its tools can be used.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
} as const;

export interface DynamicToolsQuery {
    /** LLM side parameter name is namespace, proto side field name is server */

    namespace?: string;
    toolName?: string;
    pattern?: string;
}

/** Accepts parameter names of both 3.17 dynamic profile and old meta-MCP profile. */

export function parseDynamicToolsQuery(input: Record<string, unknown>): DynamicToolsQuery {
    const namespace = typeof input.namespace === 'string' && input.namespace
        ? input.namespace
        : typeof input.server === 'string' && input.server
            ? input.server
            : undefined;
    const toolName = typeof input.toolName === 'string' && input.toolName
        ? input.toolName
        : typeof input.tool_name === 'string' && input.tool_name
            ? input.tool_name
            : undefined;
    return {
        namespace,
        toolName,
        pattern: typeof input.pattern === 'string' && input.pattern ? input.pattern : undefined,
    };
}

export function validateDynamicToolsQuery(query: DynamicToolsQuery): string | undefined {
    if (query.toolName && !query.namespace)
        return 'toolName requires namespace to be set.';
    if (!query.pattern)
        return undefined;
    if (query.pattern.length > 256)
        return 'pattern cannot exceed 256 characters.';
    try {
        new RegExp(query.pattern);
        return undefined;
    }
    catch (error) {
        return `Invalid regex pattern: ${error instanceof Error ? error.message : String(error)}`;
    }
}

/** A namespace that can be discovered */

export interface DynamicNamespace {
    name: string;
    source: 'mcp' | 'cursor';
    /** MCP namespace status; 3.17.8 The client always returns connected, and the model side should see ready. */

    status?: string;
    /** McpStateServer.error_message (3.17.8 field 8)。 */
    error?: string;
    /** namespace usage instructions/description; both MCP and cursor namespace can be carried. */

    description?: string;
    tools: Array<{ tool: string; description: string; inputSchema: Record<string, unknown> }>;
}

export function normalizeDynamicNamespaceStatus(status: string | undefined): string {
    const normalized = status?.trim();
    return !normalized || normalized === 'connected' ? 'ready' : normalized;
}

/** Convert the server pulled back by mcpState into namespace; and add mcp_auth when supportsMcpAuth */

export function toDynamicNamespace(
    server: McpStateServerInfo,
    supportsMcpAuth: boolean,
): DynamicNamespace {
    const tools = server.tools.map((t: McpStateToolDefinition) => ({
        tool: t.toolName,
        description: t.description,
        inputSchema: t.inputSchema,
    }));
    if (supportsMcpAuth && !tools.some(tool => tool.tool === MCP_AUTH_TOOL.tool)) {
        tools.push({
            ...MCP_AUTH_TOOL,
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        });
    }
    return {
        name: server.serverIdentifier,
        source: 'mcp',
        status: normalizeDynamicNamespaceStatus(server.status),
        ...(server.errorMessage ? { error: server.errorMessage } : {}),
        ...(server.instructions ? { description: server.instructions } : {}),
        tools,
    };
}

/** Full tool shape for use by namespace/single_tool */

function fullTool(t: DynamicNamespace['tools'][number]) {
    return { tool: t.tool, description: t.description, inputSchema: t.inputSchema };
}

/** Compact tool shape for search / catalog use - no inputSchema, description truncation */

function slimTool(t: DynamicNamespace['tools'][number]) {
    return { tool: t.tool, description: shortenDescription(t.description) };
}

/**
 * Namespace meta information - MCP comes with namespaceStatus/error, both types of namespaces can be brought with it

 * namespaceDescription (generated with server instructions in 3.17.8).

 */
function namespaceMeta(
    ns: DynamicNamespace,
    descriptionDetail: 'full' | 'short' = 'full',
): Record<string, unknown> {
    const description = ns.description
        ? (descriptionDetail === 'short' ? shortenDescription(ns.description) : ns.description)
        : undefined;
    return ns.source === 'cursor'
        ? (description ? { namespaceDescription: description } : {})
        : {
            namespaceStatus: normalizeDynamicNamespaceStatus(ns.status),
            ...(ns.error ? { namespaceError: ns.error } : {}),
            ...(description ? { namespaceDescription: description } : {}),
        };
}

/**
 * Render the return body of GetDynamicTools.

 *
 * @param namespaces The namespace within the scope of this query that has retrieved the complete schema

 */
export function renderDynamicToolsResult(
    query: DynamicToolsQuery,
    namespaces: DynamicNamespace[],
): Record<string, unknown> {
    const { namespace, toolName, pattern } = query;

    // Pattern 3/4: pattern search (without namespace limitation, spans all namespaces)

    if (pattern !== undefined && pattern !== '') {
        let regex: RegExp;
        try {
            regex = new RegExp(pattern, 'i');
        }
        catch {
            // Illegal regular rules degenerate into literal quantum string matching, preventing LLM from getting stuck due to wrongly written regular rules.

            const literal = pattern.toLowerCase();
            regex = { test: (s: string) => s.toLowerCase().includes(literal) } as RegExp;
        }
        const scope = (namespace ? namespaces.filter(n => n.name === namespace) : namespaces)
            .slice()
            .sort((a, b) => a.name.localeCompare(b.name));
        const matches: Array<Record<string, unknown>> = [];
        for (const ns of scope) {
            const namespaceMatches = regex.test(ns.name);
            const status = normalizeDynamicNamespaceStatus(ns.status);
            if (namespaceMatches) {
                // 3.17.8 will first return a match of the namespace itself, so there is no tool

                // needsAuth/error namespace can also be discovered.

                matches.push({
                    namespace: ns.name,
                    ...(ns.description ? { description: shortenDescription(ns.description) } : {}),
                    ...(ns.source === 'mcp'
                        ? {
                            namespaceStatus: status,
                            ...(ns.error ? { namespaceError: ns.error } : {}),
                        }
                        : {}),
                });
            }
            for (const t of [...ns.tools].sort((a, b) => a.tool.localeCompare(b.tool))) {
                // Normal ready tool match does not repeatedly attach the status; abnormal namespace only carries the status.

                // When the namespace name itself hits, the status is already in the namespace-only entry above.

                if (regex.test(t.tool) || namespaceMatches) {
                    matches.push({
                        namespace: ns.name,
                        ...slimTool(t),
                        ...(!namespaceMatches && ns.source === 'mcp' && status !== 'ready'
                            ? {
                                namespaceStatus: status,
                                ...(ns.error ? { namespaceError: ns.error } : {}),
                            }
                            : {}),
                    });
                }
            }
        }
        return { mode: 'search', pattern, matches };
    }

    if (namespace) {
        const ns = namespaces.find(n => n.name === namespace);
        if (!ns) {
            return {
                mode: toolName ? 'single_tool' : 'namespace',
                namespace,
                namespaceStatus: 'not_found',
                error: `Namespace "${namespace}" was not found.`,
            };
        }

        // Mode 2: Single Tool

        if (toolName) {
            const t = ns.tools.find(x => x.tool === toolName);
            if (!t) {
                return {
                    mode: 'single_tool',
                    namespace,
                    ...namespaceMeta(ns),
                    error: `Tool "${toolName}" was not found in namespace "${namespace}".`,
                };
            }
            return { mode: 'single_tool', namespace, ...namespaceMeta(ns), tool: fullTool(t) };
        }

        // Mode 1: Entire namespace

        return {
            mode: 'namespace',
            namespace,
            ...namespaceMeta(ns),
            tools: [...ns.tools].sort((a, b) => a.tool.localeCompare(b.tool)).map(fullTool),
        };
    }

    // Mode 5: No parameters → full catalog (simplified)

    return {
        mode: 'catalog',
        namespaces: [...namespaces]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(ns => ({
                namespace: ns.name,
                ...namespaceMeta(ns, 'short'),
                tools: [...ns.tools].sort((a, b) => a.tool.localeCompare(b.tool)).map(slimTool),
            })),
    };
}

/** Overflow plan: The client agent-exec executes writeArgs to write to the machine where the workspace is located */

export interface DynamicToolsSpill {
    path: string;
    fileText: string;
    lineCount: number;
}

export interface SerializedDynamicToolsResult {
    /** Inline results (no overflow, or degraded content when overflow fails) */

    content: string;
    payloadBytes: number;
    spill?: DynamicToolsSpill;
}

/**
 * Serialize discovery results and align with 3.17.8's large result overflow behavior.

 *
 * Official (agent-exec 3.27.22 qQ → bI): When the size exceeds 12000 bytes and there is a projectDir, the write executor is called in the agent-exec process

 * Write {projectDir}/agent-tools/{uuid}.txt, use agent-exec itself as the path process.platform and select win32/posix join;

 * Write failure (permissionDenied / noSpace / error / rejected) downgrades to inline.

 *
 * BYOK server only runs on the local machine and cannot write disks by itself - the path written by the local machine in the remote window (Remote-SSH / WSL) is very important for the model and

 * Agent-exec does not exist (it will also be spelled as Windows path under WSL, Issue #5 has the same symptom). Only the disk writing plan is given here.

 * It is handed over to the client (the same underlying write executor as the official one) via toolRuntime via exec writeArgs for execution.

 * After success, use renderSilledDynamicToolsResult to generate results pointing to the file; upon failure, keep the inline content.

 *
 * Keep inline when projectDir is missing (officially, it only overwrites when projectDir is present).

 * The path style takes the machine where the workspace is located: requestContext env.osVersion is generated by agent-exec as

 * `${os.platform()} ${os.release()}`, the first paragraph is the officially used process.platform; when missing, it is inferred according to the projectDir shape.

 */
export function serializeDynamicToolsResult(
    result: Record<string, unknown>,
    options: { projectDir?: string; osVersion?: string; spillThresholdBytes?: number } = {},
): SerializedDynamicToolsResult {
    const payload = JSON.stringify(result, null, 2);
    const payloadBytes = Buffer.byteLength(payload, 'utf8');
    const threshold = options.spillThresholdBytes ?? DYNAMIC_TOOLS_SPILL_THRESHOLD_BYTES;
    const projectDir = options.projectDir?.trim();
    if (!projectDir || payloadBytes <= threshold) {
        return { content: payload, payloadBytes };
    }

    const platform = options.osVersion?.trim().split(/\s+/)[0]
        || (/^[A-Za-z]:[\\/]|\\/.test(projectDir) ? 'win32' : 'posix');
    const join = platform === 'win32' ? win32.join : posix.join;
    return {
        content: payload,
        payloadBytes,
        spill: {
            path: join(projectDir, 'agent-tools', `${randomUUID()}.txt`),
            fileText: payload,
            lineCount: payload.split('\n').length,
        },
    };
}

/** Result content after successful overflow - filePath uses the actual writing path reported by the client */

export function renderSpilledDynamicToolsResult(
    serialized: Pick<SerializedDynamicToolsResult, 'payloadBytes'> & { spill: DynamicToolsSpill },
    filePath: string,
): string {
    const { payloadBytes, spill } = serialized;
    const size = payloadBytes >= 1024
        ? `${(payloadBytes / 1024).toFixed(1)} KB`
        : `${payloadBytes} bytes`;
    return JSON.stringify({
        note: `Large output has been written to: ${filePath} (${size}, ${spill.lineCount} lines)`,
        filePath,
    }, null, 2);
}

/**
 * Generate the <dynamic_tools> section in the preamble.

 *
 * The text comes verbatim from official actual measurements (analysis/mcp-dynamic-tools.md §3). namespace list

 * Generated by mcpDescriptors - name must use serverIdentifier instead of serverName.

 *
 * MCP shares the same directory as the reserved cursor namespace; cursor entries are represented by the final profile

 * The native tool hidden in is generated, and when called, it still returns to the original approval and execution link.

 */
export interface DynamicToolCatalogEntry {
    serverIdentifier: string;
    toolNames: string[];
    serverUseInstructions?: string;
    source?: 'mcp' | 'cursor';
}

export function buildDynamicToolCatalogEntries(parsed: {
    mcpMetaTool?: {
        enabled: boolean;
        descriptors: Array<{
            serverIdentifier: string;
            serverUseInstructions?: string;
            tools: Array<{ toolName: string }>;
        }>;
    };
    cursorDynamicTools: CursorDynamicToolDefinition[];
}): DynamicToolCatalogEntry[] {
    const entries: DynamicToolCatalogEntry[] = [];
    const hasCursorNamespace = parsed.cursorDynamicTools.length > 0;
    if (parsed.mcpMetaTool?.enabled) {
        for (const descriptor of parsed.mcpMetaTool.descriptors) {
            if (hasCursorNamespace && descriptor.serverIdentifier === CURSOR_DYNAMIC_NAMESPACE)
                continue;
            entries.push({
                serverIdentifier: descriptor.serverIdentifier,
                toolNames: descriptor.tools.map(tool => tool.toolName),
                ...(descriptor.serverUseInstructions
                    ? { serverUseInstructions: descriptor.serverUseInstructions }
                    : {}),
                source: 'mcp',
            });
        }
    }
    if (parsed.cursorDynamicTools.length > 0) {
        entries.push({
            serverIdentifier: CURSOR_DYNAMIC_NAMESPACE,
            toolNames: parsed.cursorDynamicTools.map(tool => tool.tool),
            serverUseInstructions: buildCursorNamespaceDescription(parsed.cursorDynamicTools),
            source: 'cursor',
        });
    }
    return entries;
}

export function buildDynamicToolsSection(
    servers: DynamicToolCatalogEntry[],
    supportsMcpAuth: boolean,
): string {
    const entries = servers.map((s) => {
        const source = s.source ?? 'mcp';
        const tools = source === 'mcp' && supportsMcpAuth && !s.toolNames.includes(MCP_AUTH_TOOL.tool)
            ? [...s.toolNames, MCP_AUTH_TOOL.tool]
            : s.toolNames;
        const attrs = [
            `name="${escapeXmlAttr(s.serverIdentifier)}"`,
            `tools="${escapeXmlAttr(tools.join(', '))}"`,
        ];
        if (s.serverUseInstructions)
            attrs.push(`namespaceUseInstructions="${escapeXmlAttr(s.serverUseInstructions)}"`);
        attrs.push(`source="${source}"`);
        return `<namespace ${attrs.join(' ')} />`;
    });

    const hasMcpNamespaces = servers.some(server => (server.source ?? 'mcp') === 'mcp');
    const authNote = supportsMcpAuth && hasMcpNamespaces
        ? `\n\nIf an MCP-backed namespace requires authentication, call \`mcp_auth\` through \`CallDynamicTool\` for that namespace, then inspect it again and retry if appropriate. Do not authenticate namespaces preemptively or repeatedly.`
        : '';

    return `
<dynamic_tools>
You have access to tools through dynamic namespaces, e.g. MCP servers, using \`GetDynamicTools\` and \`CallDynamicTool\`.

## Dynamic Tool Discovery and Invocation

Use \`GetDynamicTools\` to discover tool schemas, then \`CallDynamicTool\` to invoke one tool. Aim to minimize round-trips: ideally one discovery call followed by one invocation.

If the user mentions a product or service represented by an available namespace, and the request likely depends on it, proactively inspect that namespace before answering. If you are unsure which namespace matches, search with a relevant pattern.

\`GetDynamicTools\` supports these modes:

1. \`{"namespace":"<id>"}\`: returns schemas and full descriptions for every tool in that namespace.
2. \`{"namespace":"<id>","toolName":"<name>"}\`: returns one tool schema with its full description.
3. \`{"pattern":"<regex>"}\`: searches namespace and tool names.
4. \`{"namespace":"<id>","pattern":"<regex>"}\`: searches tools within one namespace.
5. No arguments: returns the full catalog.

Pattern-search and catalog results shorten long descriptions, marked by a trailing "${TRUNCATION_SUFFIX}"; namespace and single-tool lookups always return the complete description.

Always inspect a tool's schema before invoking it with \`CallDynamicTool\`.

If the available dynamic tools do not fully support what the user asked you to do, complete the work you can with the current tool set. In your work summary, include what you were unable to do and why. Do not use browser automation to work around missing tools unless the user explicitly asks you to use the browser.


Available dynamic tool namespaces:

<dynamic_tool_namespaces>
${entries.join('\n')}
</dynamic_tool_namespaces>${authNote}
</dynamic_tools>`;
}

function escapeXmlAttr(s: string): string {
    return s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

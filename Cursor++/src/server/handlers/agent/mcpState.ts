/**
 * mcpState exec channel — the only source of complete schema for MCP tools

 *
 * Background (measured on Cursor 3.15.6, see analysis/mcp-dynamic-tools.md):

 *   In meta-tool mode, the client uses requestContext.mcpMetaToolOptions.mcpDescriptors

 *   Only the slim list is sent here - each tool has only toolName and no description / inputSchema.

 *   According to actual testing, even if the description of the descriptor is filled in, there will be no prompt. The server only takes the toolName.

 *
 *   So there is only one way to complete the schema: ask the client via execServerMessage.mcpStateExecArgs,

 *   The client returns mcpStateExecResult → McpStateSuccess { servers: McpStateServer[] },

 *   Where McpStateServer.tools is McpToolDefinition[], with description +

 *   input_schema / input_schema_json。
 *
 * Official behavior (actual test, 1:1 replica):

 *   - server_identifiers changes with query mode:

 *       Query with namespace → ["user-ida-pro-mcp"] (includes namespace+pattern)

 *       Cross namespace search/catalog → [] (empty array = want all)

 *   - **No caching**: In the same round, 4 GetDynamicTools queries actually sent mcpStateExecArgs 4 times.

 *     This is reproduced here without adding session-level caching to avoid deviating from official behavior.

 */
import { logger } from '../../logger';
import type { AgentServerMessage } from '../../gen/agent_v1_pb';
import type { AgentSession } from './session';
import { execMessage } from './stream';
import { isExecToolClientError, waitForExecClientMessageWithHeartbeat } from './wait';

/** The upper limit of waiting time for retrieving MCP state - the client needs to query each MCP server, and it is relaxed for blob retrieval. */

const MCP_STATE_TIMEOUT_MS = 30_000;

/** Complete definition of a single MCP tool (from McpToolDefinition) */

export interface McpStateToolDefinition {
    /** Complete tool name on the client side, such as user-ida-pro-mcp-decompile */

    name: string;
    /** Display name of MCP server */

    providerIdentifier: string;
    /** MCP server internal tool name, such as decompile */

    toolName: string;
    description: string;
    inputSchema: Record<string, unknown>;
}

export interface McpStateServerInfo {
    serverName: string;
    serverIdentifier: string;
    /** 3.17.8 Common connected/error/needsAuth; the rendering layer normalizes connected to ready. */

    status: string;
    /**
     * McpStateServer.error_message (field 8) — New in 3.17.8.

     *
     * When the server cannot get up, the client will explain the reason here. 3.17.8 Rendered as namespaceError,

     * Let the model distinguish between "MCP server's own failure" and "schema not parsed".

     */
    errorMessage?: string;
    /** McpStateServer.instructions Merged namespace usage instructions. */

    instructions?: string;
    tools: McpStateToolDefinition[];
}

export interface McpRoutingEntry {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    providerIdentifier: string;
    toolName: string;
    serverIdentifier: string;
}

/** Incorporate the authoritative definition of discovery into the call routing table shared throughout the round. */

export function mergeMcpStateIntoRoutingTable(
    routingTable: McpRoutingEntry[],
    servers: McpStateServerInfo[],
): { added: number; updated: number } {
    const keyOf = (serverIdentifier: string, toolName: string) => JSON.stringify([serverIdentifier, toolName]);
    const byRoute = new Map(routingTable.map(entry => [keyOf(entry.serverIdentifier, entry.toolName), entry]));
    let added = 0;
    let updated = 0;

    for (const server of servers) {
        for (const tool of server.tools) {
            if (!tool.toolName)
                continue;
            const key = keyOf(server.serverIdentifier, tool.toolName);
            const existing = byRoute.get(key);
            if (existing) {
                existing.description = tool.description || existing.description;
                existing.inputSchema = tool.inputSchema;
                existing.providerIdentifier = tool.providerIdentifier || server.serverName || existing.providerIdentifier;
                updated++;
                continue;
            }

            const entry: McpRoutingEntry = {
                name: tool.name || (server.serverIdentifier
                    ? `${server.serverIdentifier}-${tool.toolName}`
                    : tool.toolName),
                description: tool.description,
                inputSchema: tool.inputSchema,
                providerIdentifier: tool.providerIdentifier || server.serverName,
                toolName: tool.toolName,
                serverIdentifier: server.serverIdentifier,
            };
            routingTable.push(entry);
            byRoute.set(key, entry);
            added++;
        }
    }
    return { added, updated };
}

/**
 * Normalize inputSchema.

 *
 * McpToolDefinition has both input_schema (google.protobuf.Value) and

 * input_schema_json (string) Two fields, the client may only fill in one of them——

 * Priority is given to using JSON strings (without protobuf Value packaging, the original JSON Schema will be obtained after parsing).

 */
function normalizeInputSchema(tool: Record<string, unknown>): Record<string, unknown> {
    const raw = tool.inputSchemaJson;
    if (typeof raw === 'string' && raw.trim() !== '') {
        try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
                return parsed as Record<string, unknown>;
        }
        catch {
            logger.warn({ toolName: tool.toolName }, '[MCP-STATE] inputSchemaJson is not valid JSON');
        }
    }
    const value = tool.inputSchema;
    if (value && typeof value === 'object' && !Array.isArray(value))
        return value as Record<string, unknown>;
    // Officially, object shells are also issued for tools without schema to maintain consistency and avoid LLM rejection.

    return { type: 'object', properties: {} };
}

/**
 * Ask the client for the complete tool definition of the MCP server.

 *
 * As an async generator: what yields is the frame and heartbeat to be sent to the client, and what is returned is the result.

 * Returns null if not available - the caller should render this as a namespaceStatus exception rather than interrupting the conversation.

 *
 * @param serverIdentifiers is an empty array indicating "want all" (search / catalog mode)

 */
export async function* fetchMcpState(params: {
    session: AgentSession | null;
    serverIdentifiers: string[];
    allocateExecId: () => number;
}): AsyncGenerator<AgentServerMessage, McpStateServerInfo[] | null, void> {
    if (!params.session) {
        logger.warn('[MCP-STATE] cannot fetch MCP state without a session');
        return null;
    }

    const execId = params.allocateExecId();
    // Emitting side - paired with "<- mcpStateExecResult" below with execId,

    // Empty serverIdentifiers means "want all" (search / catalog query)

    logger.info({
        execId,
        serverIdentifiers: params.serverIdentifiers,
        scope: params.serverIdentifiers.length > 0 ? 'scoped' : 'all',
    }, '[MCP-STATE] -> mcpStateExecArgs');
    const startedAt = Date.now();
    yield execMessage(execId, String(execId), 'mcpStateExecArgs', {
        serverIdentifiers: params.serverIdentifiers,
        kickOnly: false,
    });

    let msg: Record<string, unknown> | null;
    try {
        msg = yield* waitForExecClientMessageWithHeartbeat(
            params.session,
            execId,
            MCP_STATE_TIMEOUT_MS,
        );
    } catch (error) {
        if (!isExecToolClientError(error)) throw error;
        logger.warn({
            execId,
            serverIdentifiers: params.serverIdentifiers,
            elapsedMs: Date.now() - startedAt,
            error: error.message,
        }, '[MCP-STATE] <- client threw error while fetching MCP state');
        return null;
    }

    if (!msg) {
        logger.warn({ execId, serverIdentifiers: params.serverIdentifiers, elapsedMs: Date.now() - startedAt },
            '[MCP-STATE] <- timed out waiting for mcpStateExecResult');
        return null;
    }

    const exec = msg.execClientMessage as Record<string, unknown> | undefined;
    const result = exec?.mcpStateExecResult as Record<string, unknown> | undefined;
    if (!result) {
        logger.warn({ execId, elapsedMs: Date.now() - startedAt },
            '[MCP-STATE] <- reply carried no mcpStateExecResult');
        return null;
    }
    if (result.error) {
        logger.warn({ execId, elapsedMs: Date.now() - startedAt, error: result.error },
            '[MCP-STATE] <- client returned error');
        return null;
    }
    if (result.rejected) {
        logger.warn({ execId, elapsedMs: Date.now() - startedAt, rejected: result.rejected },
            '[MCP-STATE] <- client rejected the request');
        return null;
    }

    const success = result.success as Record<string, unknown> | undefined;
    const rawServers = (success?.servers as Array<Record<string, unknown>> | undefined) ?? [];

    const servers: McpStateServerInfo[] = rawServers.map((s) => {
        const rawTools = (s.tools as Array<Record<string, unknown>> | undefined) ?? [];
        const instructions = ((s.instructions as Array<Record<string, unknown>> | undefined) ?? [])
            .map(item => typeof item.instructions === 'string' ? item.instructions.trim() : '')
            .filter(Boolean)
            .join('\n');
        return {
            serverName: (s.serverName as string) ?? '',
            serverIdentifier: (s.serverIdentifier as string) ?? '',
            // 3.17.8 The client usually fills in connected; the rendering layer is uniformly converted to ready on the model side.

            status: (s.status as string) || 'ready',
            ...(typeof s.errorMessage === 'string' && s.errorMessage
                ? { errorMessage: s.errorMessage }
                : {}),
            ...(instructions ? { instructions } : {}),
            tools: rawTools.map(t => ({
                name: (t.name as string) ?? '',
                providerIdentifier: (t.providerIdentifier as string) ?? '',
                toolName: (t.toolName as string) ?? '',
                description: (t.description as string) ?? '',
                inputSchema: normalizeInputSchema(t),
            })),
        };
    });

    logger.info({
        execId,
        elapsedMs: Date.now() - startedAt,
        requested: params.serverIdentifiers,
        servers: servers.map(s => ({
            id: s.serverIdentifier,
            status: s.status,
            tools: s.tools.length,
            toolNames: s.tools.map(t => t.toolName),
            hasInstructions: !!s.instructions,
            // Missing schema is the culprit of "can be found but cannot be adjusted", mark it separately

            withoutSchema: s.tools.filter(t => Object.keys(t.inputSchema).length === 0).length,
            // 3.17.8 The client will explain the reason why the server cannot be started.

            ...(s.errorMessage ? { errorMessage: s.errorMessage } : {}),
        })),
    }, '[MCP-STATE] <- mcpStateExecResult');

    return servers;
}

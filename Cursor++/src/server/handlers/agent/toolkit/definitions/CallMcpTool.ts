import { toProtoValueMap } from '../../protoValue';
import { obj, str } from '../shared';
import type { ToolRegistryEntry } from '../types';

/**
 * CallDynamicTool — press namespace + toolName to call the tool in the dynamic namespace

 *
 * Two forms of use:

 *
 * 1. **Tool-by-tool registration (legacy)**: The client delivers each MCP tool as an independent LLM tool

 *    (requestContext.tools[]), LLM is called directly by the tool name, based on resolveToolCall

 *    availableMcpTools is routed to mcpToolCall. The tool does not need to be visible to LLM at this time.

 *
 * 2. **dynamic namespace mode (Cursor 3.15.6)**: Third-party MCP tools no longer flatten

 *    tools[], but included in namespace. LLM first uses GetDynamicTools to obtain the schema,

 *    Then use this tool to call. The measured official LLM side tool is called CallDynamicTool, and the parameters

 *    namespace / toolName / arguments (analysis/mcp-dynamic-tools.md)。
 *
 * Historical legacy: The old version (and early implementation of this project) used the name CallMcpTool and the parameter server;

 * Both are retained as aliases to avoid mismatching of ongoing calls if the session is upgraded midway.

 */

const DESCRIPTION = `Invoke a single tool from a dynamic namespace (e.g. an MCP server).

IMPORTANT: Always inspect the tool's schema with GetDynamicTools BEFORE calling it, so the arguments match.

Example:
{
  "namespace": "my-mcp-server",
  "toolName": "search",
  "arguments": { "query": "example", "limit": 10 }
}`;

const PROPERTIES = {
    namespace: {
        type: 'string',
        description: 'Identifier of the dynamic tool namespace hosting the tool.',
    },
    toolName: {
        type: 'string',
        description: 'Name of the tool to invoke.',
    },
    arguments: {
        type: 'object',
        description: 'Arguments to pass to the tool, matching the schema from GetDynamicTools.',
    },
};

const ANTHROPIC = {
    name: 'CallDynamicTool',
    description: DESCRIPTION,
    inputSchema: {
        type: 'object',
        properties: PROPERTIES,
        required: ['namespace', 'toolName'],
    },
};

const OPENAI = {
    name: 'CallDynamicTool',
    description: DESCRIPTION,
    inputSchema: {
        type: 'object',
        properties: PROPERTIES,
        required: ['namespace', 'toolName'],
    },
};

const GEMINI = {
    name: 'CallDynamicTool',
    description: DESCRIPTION,
    inputSchema: {
        type: 'OBJECT',
        properties: {
            namespace: { type: 'STRING', description: PROPERTIES.namespace.description },
            toolName: { type: 'STRING', description: PROPERTIES.toolName.description },
            arguments: { type: 'OBJECT', description: PROPERTIES.arguments.description },
        },
        required: ['namespace', 'toolName'],
    },
};

export const CallMcpToolTool: ToolRegistryEntry = {
    canonicalName: 'CallDynamicTool',
    aliases: ['CallDynamicTool', 'call_dynamic_tool', 'CallMcpTool', 'call_mcp_tool'],
    cursorToolType: 'mcpToolCall',
    execArgsType: 'mcpArgs',
    llmToolByProvider: {
        anthropic: ANTHROPIC,
        openai: OPENAI,
        gemini: GEMINI,
    },
    buildStartedArgs: (input, callId) => ({
        name: str(input.name),
        args: toProtoValueMap(obj(input.args)),
        toolCallId: callId,
        providerIdentifier: str(input.providerIdentifier ?? input.provider),
        toolName: str(input.toolName ?? input.tool_name),
        serverIdentifier: str(input.serverIdentifier ?? input.server_identifier),
    }),
    buildExecArgs: (input, callId) => ({
        name: input.name || '',
        args: toProtoValueMap((input.args as Record<string, unknown>) || {}),
        toolCallId: callId,
        providerIdentifier: input.providerIdentifier || input.provider || '',
        toolName: input.toolName || input.tool_name || '',
        serverIdentifier: input.serverIdentifier || input.server_identifier || '',
    }),
};

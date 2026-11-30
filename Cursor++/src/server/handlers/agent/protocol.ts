/**
 * Agent protocol - external entrance (barrel)

 *
 * Convert Cursor AgentClientMessage (runRequest) to an array of LLM messages.

 * Internally split in the protocol/ directory:

 *
 *   protocol/types.ts — ParsedRunRequest type

 *   protocol/shared.ts           — escapeXml / emptyParsed / workspaceUris
 *   protocol/parseRunRequest.ts — parseRunRequest (parse runRequest → ParsedRunRequest)

 *   protocol/messageBuilder.ts — buildMessages (assembly system + preamble + current turn)

 *   protocol/prompts/
 *     ├─ anthropicSystem.ts — Claude / Gemini family system prompt

 *     ├─ openaiSystem.ts — GPT family system prompt

 *     └─ composerFallback.ts     — Composer rollback system prompt

 *
 * Assembly logic of the official server (restored from packet capture):

 *   1. System prompt: hardcoded template + modelId + MCP/terminal path injection (~21KB)

 *   2. Preamble user: <user_info> + <agent_transcripts> + <rules> + <agent_skills>
 *   3. Current-turn user: <user_query>
 *
 * The client sends via runRequest:

 *   - action.userMessageAction.userMessage.text — user message

 *   - action.userMessageAction.requestContext.rules — rules (type: global/agentFetched/...)

 *   - action.userMessageAction.requestContext.env — environment information

 *   - action.userMessageAction.requestContext.agentSkills — Agent Skills
 *   - action.userMessageAction.requestContext.mcpFileSystemOptions — MCP configuration

 *   - action.userMessageAction.requestContext.mcpInstructions — MCP usage instructions

 *   - modelDetails.modelId — model ID

 *   - conversationState.turns — historical blob IDs

 *   - conversationId — conversation ID

 */

export type { ParsedRunRequest } from './protocol/types'
export { collectExtraContextBlobIds, resolveExtraContextBlobs } from './protocol/blobResolve'
export { buildMessages } from './protocol/messageBuilder'
export { parseRunRequest } from './protocol/parseRunRequest'
export { workspaceUris } from './protocol/shared'

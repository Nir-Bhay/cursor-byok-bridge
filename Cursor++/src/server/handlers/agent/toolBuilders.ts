import { buildRegisteredToolArgs } from './toolRegistry';
import type { ToolExecBuildOptions } from './toolkit/types';

export type CursorToolType =
    | 'readToolCall'
    | 'editToolCall'
    | 'shellToolCall'
    | 'grepToolCall'
    | 'globToolCall'
    | 'deleteToolCall'
    | 'readLintsToolCall'
    | 'webSearchToolCall'
    | 'webFetchToolCall'
    | 'askQuestionToolCall'
    | 'taskToolCall'
    | 'mcpToolCall'
    | 'listMcpResourcesToolCall'
    | 'readMcpResourceToolCall'
    | 'updateTodosToolCall'
    | 'readTodosToolCall'
    | 'awaitToolCall'
    | 'editNotebookToolCall'
    | 'generateImageToolCall'
    | 'switchModeToolCall'
    | 'createPlanToolCall'
    | 'semSearchToolCall';

/**
 * Find and build the args of the toolCallStarted frame by the LLM tool name.

 * The first parameter is the LLM tool name (alias), not the cursorToolType.

 */
export function buildToolArgs(
    llmToolName: string,
    input: Record<string, unknown>,
    callId: string,
    options: ToolExecBuildOptions = {},
): Record<string, unknown> {
    return buildRegisteredToolArgs(llmToolName, input, callId, options) ?? input;
}

export type { ToolResultEnvelope } from './toolResults';
export {
    buildAskQuestionResultFromInteractionResponse,
    buildExecToolResult,
    buildLocalToolResult,
    buildShellToolResult,
    buildToolResultText,
    buildWebFetchApprovalResultFromInteractionResponse,
    buildWebSearchApprovalResultFromInteractionResponse,
    isToolResultError,
    normalizeToolResult,
} from './toolResults';

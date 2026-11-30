import type { LLMTool } from '../../llm/types';
import type { ProviderType } from '../../../data/defaults';
import type { EditPlan } from './editPlans';
import type { ToolExecBuildOptions, ToolRegistryEntry } from './types';
import { toProviderFamily } from './types';

// ── Import tool by tool ──

import { ShellTool } from './definitions/Shell';
import { GlobTool } from './definitions/Glob';
import { GrepTool } from './definitions/Grep';
import { AwaitTool } from './definitions/Await';
import { ReadTool } from './definitions/Read';
import { DeleteTool } from './definitions/Delete';
import { EditTool } from './definitions/Edit';
import { WriteTool } from './definitions/Write';
import { EditNotebookTool } from './definitions/EditNotebook';
import { TodoWriteTool } from './definitions/TodoWrite';
import { ReadLintsTool } from './definitions/ReadLints';
import { WebSearchTool } from './definitions/WebSearch';
import { WebFetchTool } from './definitions/WebFetch';
import { GenerateImageTool } from './definitions/GenerateImage';
import { AskQuestionTool } from './definitions/AskQuestion';
import { TaskTool } from './definitions/Task';
import { ListMcpResourcesTool } from './definitions/ListMcpResources';
import { FetchMcpResourceTool } from './definitions/FetchMcpResource';
import { SwitchModeTool } from './definitions/SwitchMode';
import { CallMcpToolTool } from './definitions/CallMcpTool';
import { GetDynamicToolsTool } from './definitions/GetDynamicTools';
import { ApplyPatchTool } from './definitions/ApplyPatch';
import { CreatePlanTool } from './definitions/CreatePlan';
import { UpdateCurrentStepTool } from './definitions/UpdateCurrentStep';
// SemanticSearch is not registered yet — BYOK server has no retrieval backend,

// Sending it to LLM will only generate meaningless tool calls. It will be restored after the retrieval service is implemented.

// import { SemanticSearchTool } from './definitions/SemanticSearch';

// Sequential alignment official Server (Haiku + Gemini double extraction verification)

const TOOL_REGISTRY: ToolRegistryEntry[] = [
    UpdateCurrentStepTool,
    ShellTool,
    GlobTool,
    GrepTool,
    AwaitTool,
    ReadTool,
    DeleteTool,
    EditTool,
    ApplyPatchTool,
    WriteTool,
    EditNotebookTool,
    TodoWriteTool,
    ReadLintsTool,
    WebSearchTool,
    WebFetchTool,
    GenerateImageTool,
    AskQuestionTool,
    TaskTool,
    ListMcpResourcesTool,
    FetchMcpResourceTool,
    SwitchModeTool,
    CallMcpToolTool,
    GetDynamicToolsTool,
    CreatePlanTool,
    // SemanticSearchTool,
];

export function listRegisteredTools(): ToolRegistryEntry[] {
    return TOOL_REGISTRY;
}

/**
 * Returns by provider a list of tool definitions that this provider should expose to LLM.

 * Tools that do not contain this provider family in each ToolRegistryEntry.llmToolByProvider will be filtered.

 */
export function listBuiltinLlmTools(provider: ProviderType): LLMTool[] {
    const family = toProviderFamily(provider);
    return TOOL_REGISTRY.flatMap(entry => {
        const tool = entry.llmToolByProvider[family];
        return tool ? [tool] : [];
    });
}

export function findToolByAlias(name: string): ToolRegistryEntry | undefined {
    return TOOL_REGISTRY.find(entry => entry.aliases.includes(name));
}

export function findToolByCursorType(cursorToolType: string): ToolRegistryEntry | undefined {
    return TOOL_REGISTRY.find(entry => entry.cursorToolType === cursorToolType);
}

/**
 * Find buildStartedArgs by LLM tool name (alias).

 * Cannot lookup with cursorToolType because Edit and Write share editToolCall.

 *
 * MCP tools: tool names are dynamic (e.g. "cursor-ide-browser-browser_navigate"),

 * Not in any entry's aliases. resolveToolCall is recognized and marked in input

 * providerIdentifier, here it is routed to the builder of CallMcpTool.

 */
export function buildRegisteredToolArgs(
    llmToolName: string,
    input: Record<string, unknown>,
    callId: string,
    options: ToolExecBuildOptions = {},
): Record<string, unknown> | null {
    const entry = findToolByAlias(llmToolName);
    if (entry?.buildStartedArgs) return entry.buildStartedArgs(input, callId, options);

    if (typeof input.providerIdentifier === 'string' && input.providerIdentifier) {
        return findToolByCursorType('mcpToolCall')?.buildStartedArgs?.(input, callId, options) ?? null;
    }

    return null;
}

/**
 * Find buildExecArgs by LLM tool name (alias).

 * The MCP tool is the same as above, routing to CallMcpTool through providerIdentifier.

 */
export function buildRegisteredExecArgs(
    llmToolName: string,
    input: Record<string, unknown>,
    callId: string,
    options: ToolExecBuildOptions = {},
): Record<string, unknown> | null {
    const entry = findToolByAlias(llmToolName);
    if (entry?.buildExecArgs) return entry.buildExecArgs(input, callId, options);

    if (typeof input.providerIdentifier === 'string' && input.providerIdentifier) {
        return findToolByCursorType('mcpToolCall')?.buildExecArgs?.(input, callId, options) ?? null;
    }

    return null;
}

export function buildRegisteredEditPlan(
    llmToolName: string,
    input: Record<string, unknown>,
    callId: string,
    options: ToolExecBuildOptions = {},
): EditPlan | null {
    const entry = findToolByAlias(llmToolName);
    return entry?.buildEditPlan?.(input, callId, options) ?? null;
}

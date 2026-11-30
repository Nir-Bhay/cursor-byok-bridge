import type { LLMTool } from '../../llm/types';
import type { ProviderType } from '../../../data/defaults';
import type { EditPlan } from './editPlans';

export interface ToolExecBuildOptions {
    conversationId?: string;
    currentModelId?: string;
}

/**
 * Provider family - reduces 4 ProviderTypes into 3 tool catalogs.

 * openai-chat and openai-responses share the same set of tool definitions.

 */
export type ProviderFamily = 'anthropic' | 'openai' | 'gemini';

export function toProviderFamily(pt: ProviderType): ProviderFamily {
    switch (pt) {
        case 'anthropic': return 'anthropic';
        case 'openai-chat':
        case 'openai-responses': return 'openai';
        case 'gemini': return 'gemini';
        default: return 'anthropic';
    }
}

/**
 * Cursor Agent interaction mode — determines which tools are exposed to LLM.

 * The client passes it in through the AGENT_MODE_* enumeration, which is reduced to lowercase here.

 */
export type CursorAgentMode = 'agent' | 'ask' | 'plan' | 'debug';

/**
 * Pattern toolset difference rules:

 *
 *   Agent (baseline): Complete toolset

 *   Ask: Remove writing tool + SwitchMode (double protection: tool level + system_reminder)

 *   Plan:         Agent + CreatePlan
 *   Debug:        Agent - SwitchMode
 *
 * Cross check (cursor_prompt/ OAI + analysis/prompts/ Anthropic extraction):

 *   The official Ask retains the writing tool (relying only on system_reminder constraints), but the BYOK option

 *   Stricter design: The tool level is also removed to prevent LLM from ignoring instructions.

 */
const ASK_MODE_EXCLUDED_TOOLS = new Set([
    'Edit', 'Write', 'Delete', 'Task',
    'EditNotebook', 'GenerateImage', 'SwitchMode',
]);

// updateCurrentStep is only available in subagents - the master agent/Plan/Debug does not need to report progress to the parent

const SUBAGENT_ONLY_TOOLS = new Set([
    'updateCurrentStep',
]);

export function filterToolsForMode(tools: LLMTool[], mode: string, isSubagent = false): LLMTool[] {
    const normalized = mode.replace('AGENT_MODE_', '').toLowerCase() as CursorAgentMode;
    const filtered = isSubagent ? tools : tools.filter(t => !SUBAGENT_ONLY_TOOLS.has(t.name));
    switch (normalized) {
        case 'ask':
            return filtered.filter(t => !ASK_MODE_EXCLUDED_TOOLS.has(t.name) && t.name !== 'CreatePlan');
        case 'debug':
            return filtered.filter(t => t.name !== 'SwitchMode' && t.name !== 'CreatePlan');
        case 'plan':
            return filtered; // Complete toolset including CreatePlan + SwitchMode
        case 'agent':
        default:
            return filtered.filter(t => t.name !== 'CreatePlan');
    }
}

export interface ToolRegistryEntry {
    canonicalName: string;
    /** Tool names that may be used by all providers. Use findToolByAlias() for LLM callback matching. */

    aliases: string[];
    cursorToolType: string;
    execArgsType: string | null;
    /**
     * LLM tool definition differentiated by provider family.

     * Contains the tool's name / description / inputSchema for LLM.

     * Provider families that are not listed will not expose this tool.

     */
    llmToolByProvider: Partial<Record<ProviderFamily, LLMTool>>;
    buildStartedArgs?: (
        input: Record<string, unknown>,
        callId: string,
        options?: ToolExecBuildOptions,
    ) => Record<string, unknown>;
    buildExecArgs?: (
        input: Record<string, unknown>,
        callId: string,
        options?: ToolExecBuildOptions,
    ) => Record<string, unknown>;
    buildEditPlan?: (
        input: Record<string, unknown>,
        callId: string,
        options?: ToolExecBuildOptions,
    ) => EditPlan;
}

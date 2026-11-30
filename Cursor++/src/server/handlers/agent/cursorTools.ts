/**
 * Cursor Agent built-in tool definition

 *
 * Export from tool registry uniformly, and return different tool lists according to provider.

 * Avoid duplicate maintenance of LLM schema, name alias, and Cursor tool type in multiple files.

 */
import type { LLMTool } from '../llm/types';
import type { ProviderType } from '../../data/defaults';
import { listBuiltinLlmTools } from './toolRegistry';

export function getCursorAgentTools(provider: ProviderType): LLMTool[] {
    return listBuiltinLlmTools(provider);
}

import type { Provider } from '../../runtime-config';
import { resolveModel } from '../models/mapper';
import { getProviderToolCatalog, type ProviderToolCatalog } from './toolCatalog';

export interface ProviderPromptProfile {
    readonly provider: Provider;
    readonly variant: 'main' | 'fallback';
    readonly systemPromptStyle: 'anthropic-main' | 'openai-main' | 'gemini-main' | 'composer-fallback';
    readonly observedSystemPromptHashes: string[];
    readonly promptVocabulary: string[];
    readonly toolCatalog: ProviderToolCatalog;
    /** Actual API model name (such as gpt-5.4, claude-sonnet-4-5), used for system prompt injection */

    readonly apiModel: string;
    /** Whether it is a thinking model - explicit configuration from providers.json, no guessing based on model name */

    readonly thinking: boolean;
}

const OPENAI_HASHES = ['3d7cc5e99085', '777e9a50a600', 'b91ffbc687c5'];
const GEMINI_HASHES = ['c105cc31867c', 'b91ffbc687c5'];
const ANTHROPIC_HASHES = ['official-hook-sample'];

export function resolvePromptProfile(modelId: string): ProviderPromptProfile {
    // composer-* is the "fallback route name" internal to the Cursor client (composer-2-fast / composer-2-low, etc.),

    // It does not correspond to any specific provider model, nor does it require registration in providers.json.

    // Take the fallback path separately here to avoid resolveModel() throwing ModelNotFoundError for unregistered modelId.

    if (modelId.startsWith('composer-')) {
        const provider: Provider = 'anthropic';
        const toolCatalog = getProviderToolCatalog(provider, 'fallback');
        return {
            provider,
            variant: 'fallback',
            systemPromptStyle: 'composer-fallback',
            observedSystemPromptHashes: ['b91ffbc687c5'],
            promptVocabulary: toolCatalog.promptVocabulary,
            toolCatalog,
            apiModel: modelId,
            thinking: false,
        };
    }

    const resolved = resolveModel(modelId);
    switch (resolved.provider) {
        case 'openai-chat':
        case 'openai-responses': {
            const toolCatalog = getProviderToolCatalog('openai-chat', 'main');
            return {
                provider: resolved.provider,
                variant: 'main',
                systemPromptStyle: 'openai-main',
                observedSystemPromptHashes: OPENAI_HASHES,
                promptVocabulary: toolCatalog.promptVocabulary,
                toolCatalog,
                apiModel: resolved.apiModel,
                thinking: resolved.thinking,
            };
        }
        case 'gemini': {
            const toolCatalog = getProviderToolCatalog('gemini', 'main');
            return {
                provider: 'gemini',
                variant: 'main',
                systemPromptStyle: 'gemini-main',
                observedSystemPromptHashes: GEMINI_HASHES,
                promptVocabulary: toolCatalog.promptVocabulary,
                toolCatalog,
                apiModel: resolved.apiModel,
                thinking: resolved.thinking,
            };
        }
        case 'anthropic':
        default: {
            const toolCatalog = getProviderToolCatalog('anthropic', 'main');
            return {
                provider: 'anthropic',
                variant: 'main',
                systemPromptStyle: 'anthropic-main',
                observedSystemPromptHashes: ANTHROPIC_HASHES,
                promptVocabulary: toolCatalog.promptVocabulary,
                toolCatalog,
                apiModel: resolved.apiModel,
                thinking: resolved.thinking,
            };
        }
    }
}

import type { LLMContentBlock, LLMProvider, LLMMessage, LLMStreamRequest, LLMTool, LLMToolResultBlock } from './types';
import type { ProviderEntry, ProviderType } from '../../data/defaults';
import { AnthropicProvider } from './anthropic';
import { OpenAIChatProvider } from './openai-chat';
import { OpenAIResponsesProvider } from './openai-responses';
import { GeminiProvider } from './gemini';
import { resolveModel } from '../models/mapper';
import { makeByokConnectError } from '../errors';
import { ErrorDetails_Error } from '../../gen/aiserver_v1_shared_pb';
import type { ProviderStateStrategy } from './stateStrategy';
import { anthropicStateStrategy, geminiStateStrategy, openAIStateStrategy } from './stateStrategy';
import { resolvePromptProfile, type ProviderPromptProfile } from './promptProfile';
import type { ProviderToolCatalog } from './toolCatalog';
import {
    anthropicConversationCodec,
    geminiConversationCodec,
    openAIChatConversationCodec,
    openAIResponsesConversationCodec,
    type ProviderConversationCodec,
} from './conversationCodec';
import type { SemanticTurn } from './semanticConversation';
import { llmMessageToStoredMessage } from './storedTranscript';
import { filterToolsForMode } from '../agent/toolkit/types';
import { onProvidersChange } from '../../config/providersStore';

export interface PreparedProviderConversation {
    normalizedMessages: LLMMessage[];
    semanticTurns: SemanticTurn[];
}

export interface PreparedProviderRequest {
    conversation: PreparedProviderConversation;
    request: LLMStreamRequest;
}

export interface ProviderRoundTransition {
    assistantAdded: boolean;
    flushedToolResults: number;
    shouldContinue: boolean;
}

export interface ProviderRoundContext {
    pendingToolResults: LLMToolResultBlock[];
    createToolResult(params: {
        toolCallId: string;
        toolName: string;
        content: string;
        isError: boolean;
    }): LLMToolResultBlock;
    recordToolResult(messages: LLMMessage[], result: LLMToolResultBlock): void;
    transition(messages: LLMMessage[], assistantContent: LLMContentBlock[]): ProviderRoundTransition;
}

export interface ProviderRuntime {
    provider: LLMProvider;
    stateStrategy: ProviderStateStrategy;
    conversationCodec: ProviderConversationCodec;
    promptProfile: ProviderPromptProfile;
    toolCatalog: ProviderToolCatalog;
    model: string;
    thinking: boolean;
    contextTokenLimit: number;
    prepareConversation(messages: LLMMessage[]): PreparedProviderConversation;
    prepareStreamRequest(messages: LLMMessage[], extraTools?: LLMTool[], maxTokens?: number, mode?: string, thinkingOverride?: { thinking?: boolean, level?: string, budget?: number }, conversationId?: string, isSubagent?: boolean, fastOverride?: boolean, disabledTools?: Set<string>, contextTokenLimitOverride?: number, builtinToolsOverride?: LLMTool[]): PreparedProviderRequest;
    /** The maximum number of output tokens configured by the model */

    maxOutputTokens: number;
    listRuntimeTools(extraTools?: LLMTool[], mode?: string, isSubagent?: boolean, disabledTools?: Set<string>, builtinToolsOverride?: LLMTool[]): LLMTool[];
    createRoundContext(): ProviderRoundContext;
    transitionRound(messages: LLMMessage[], assistantContent: LLMContentBlock[], pendingToolResults?: LLMToolResultBlock[]): ProviderRoundTransition;
}

/**
 * Provider SDK instance cache - reuse clients by ProviderEntry.id dimension.

 * Multiple parsing of the same entry shares a client; edit providers.json and pass

 * resetProviderInstanceCache() reset (currently only used for testing, watch can be added to automatically reset during production).

 */
const providerInstances = new Map<string, { fingerprint: string; instance: LLMProvider }>();

onProvidersChange(() => {
    providerInstances.clear();
});

function fingerprintProviderEntry(entry: ProviderEntry): string {
    return JSON.stringify([
        entry.type,
        entry.baseUrl,
        entry.auth.kind,
        entry.auth.value,
        entry.proxyUrl ?? '',
        entry.headers ?? null,
    ]);
}

function instantiateProvider(entry: ProviderEntry): LLMProvider {
    switch (entry.type) {
        case 'anthropic': return new AnthropicProvider(entry);
        case 'openai-chat': return new OpenAIChatProvider(entry);
        case 'openai-responses': return new OpenAIResponsesProvider(entry);
        case 'gemini': return new GeminiProvider(entry);
    }
}

function getProviderForEntry(entry: ProviderEntry): LLMProvider {
    const fingerprint = fingerprintProviderEntry(entry);
    const cached = providerInstances.get(entry.id);
    if (!cached || cached.fingerprint !== fingerprint) {
        const instance = instantiateProvider(entry);
        providerInstances.set(entry.id, { fingerprint, instance });
        return instance;
    }
    return cached.instance;
}

export function resetProviderInstanceCache(): void {
    providerInstances.clear();
}

function getStateStrategy(name: ProviderType): ProviderStateStrategy {
    switch (name) {
        case 'anthropic': return anthropicStateStrategy;
        case 'openai-chat':
        case 'openai-responses': return openAIStateStrategy;
        case 'gemini': return geminiStateStrategy;
    }
}

function getConversationCodec(name: ProviderType): ProviderConversationCodec {
    switch (name) {
        case 'anthropic': return anthropicConversationCodec;
        case 'openai-chat': return openAIChatConversationCodec;
        case 'openai-responses': return openAIResponsesConversationCodec;
        case 'gemini': return geminiConversationCodec;
    }
}

function syntheticProviderEntry(type: ProviderType): ProviderEntry {
    return {
        id: `__synthetic__${type}`,
        name: `Synthetic ${type}`,
        type,
        baseUrl: '',
        auth: { kind: 'apiKey', value: '' },
        models: [],
    };
}

export function resolveProviderRuntime(modelId: string): ProviderRuntime {
    const resolved = resolveModel(modelId);
    const promptProfile = resolvePromptProfile(modelId);
    const conversationCodec = getConversationCodec(resolved.provider);
    const stateStrategy = getStateStrategy(resolved.provider);
    const providerEntry = resolved.providerEntry ?? syntheticProviderEntry(resolved.provider);
    const prepareConversation = (messages: LLMMessage[]): PreparedProviderConversation => {
        const normalizedMessages = conversationCodec.normalizeMessages(messages);
        return {
            normalizedMessages,
            semanticTurns: conversationCodec.normalizeStoredTranscript(normalizedMessages.map(llmMessageToStoredMessage)),
        };
    };
    const listRuntimeTools = (extraTools: LLMTool[] = [], mode?: string, isSubagent = false, disabledTools?: Set<string>, builtinToolsOverride?: LLMTool[]): LLMTool[] => {
        let builtins = builtinToolsOverride ?? promptProfile.toolCatalog.listBuiltins();
        // disabledTools represents the built-in function switch/dynamic hiding collection; external MCP tools with the same name cannot be deleted by mistake.

        if (disabledTools && disabledTools.size > 0)
            builtins = builtins.filter(tool => !disabledTools.has(tool.name));
        const all = [...builtins, ...extraTools];
        return mode ? filterToolsForMode(all, mode, isSubagent) : all;
    };
    return {
        provider: getProviderForEntry(providerEntry),
        stateStrategy,
        conversationCodec,
        promptProfile,
        toolCatalog: promptProfile.toolCatalog,
        model: resolved.apiModel,
        thinking: resolved.thinking,
        maxOutputTokens: resolved.maxOutputTokens,
        contextTokenLimit: resolved.contextTokenLimit,
        prepareConversation,
        prepareStreamRequest(messages: LLMMessage[], extraTools: LLMTool[] = [], maxTokens = resolved.noMaxTokens ? undefined : resolved.maxOutputTokens, mode?: string, thinkingOverride?: { thinking?: boolean, level?: string, budget?: number }, conversationId?: string, isSubagent = false, fastOverride?: boolean, disabledTools?: Set<string>, contextTokenLimitOverride?: number, builtinToolsOverride?: LLMTool[]): PreparedProviderRequest {
            const conversation = prepareConversation(messages);
            // Client runtime parameters override static configuration (undefined = not overridden, retain providers.json value)

            const thinking = thinkingOverride?.thinking ?? resolved.thinking;
            // Level and Budget are mutually exclusive: if the client specifies one, the other must be cleared

            let thinkingLevel = (thinkingOverride?.level as LLMStreamRequest['thinkingLevel']) ?? resolved.thinkingLevel;
            let thinkingBudgetTokens = thinkingOverride?.budget ?? resolved.thinkingBudgetTokens;
            if (thinkingLevel && thinkingBudgetTokens) {
                thinkingBudgetTokens = undefined;
            }
            // As long as thinking is enabled but level/budget is not configured, the default level will be automatically used (to avoid crashes and interruptions in conversations)

            if (thinking && !thinkingLevel && !thinkingBudgetTokens) {
                thinkingLevel = resolved.provider === 'anthropic' ? 'high' : 'medium';
            }
            // Backend validation: thinking configuration compliance

            if (thinking) {
                if (!thinkingLevel && thinkingBudgetTokens !== undefined) {
                    if (thinkingBudgetTokens < 1024) {
                        throw makeByokConnectError({
                            errorCode: ErrorDetails_Error.CUSTOM,
                            title: 'Invalid thinking budget',
                            detail: `Thinking budget must be ≥ 1024 tokens (got ${thinkingBudgetTokens}).`,
                            isRetryable: false,
                            additionalInfo: { model: resolved.apiModel, budget: String(thinkingBudgetTokens) },
                        });
                    }
                    if (maxTokens !== undefined && thinkingBudgetTokens >= maxTokens) {
                        throw makeByokConnectError({
                            errorCode: ErrorDetails_Error.CUSTOM,
                            title: 'Thinking budget exceeds output limit',
                            detail: `Thinking budget (${thinkingBudgetTokens}) must be less than Max Output Tokens (${maxTokens}).`,
                            isRetryable: false,
                            additionalInfo: { model: resolved.apiModel, budget: String(thinkingBudgetTokens), maxTokens: String(maxTokens) },
                        });
                    }
                }
            }
            // fast override: clientFast overrides static fastMode configuration

            // Non-Anthropic: fastOverride=false must clear the static serviceTier, otherwise the picker will still send priority after turning off Fast

            const effectiveFast = fastOverride ?? !!resolved.serviceTier
            const serviceTier = resolved.provider !== 'anthropic'
                ? (effectiveFast ? 'priority' as const : undefined)
                : resolved.serviceTier
            const effectiveContextLimit = contextTokenLimitOverride ?? resolved.contextTokenLimit
            const anthropicBetas = (() => {
              if (resolved.provider !== 'anthropic')
                return resolved.anthropicBetas ? [...resolved.anthropicBetas] : []
              let base = resolved.anthropicBetas ? [...resolved.anthropicBetas] : []
              if (fastOverride === true && !base.some(b => b.startsWith('fast-mode')))
                base.push('fast-mode-2026-02-01')
              if (fastOverride === false)
                base = base.filter(b => !b.startsWith('fast-mode'))
              // When the client context axis selection is ≥1M, 1M beta is dynamically added (static mapper only looks at the top-level contextTokenLimit).

              // Only complement and not delete: When the input is ≤200K, the beta has no side effects. Removing it will cause the input exceeding 200K to be rejected by the API.

              if (effectiveContextLimit >= 1_000_000 && !base.some(b => b.startsWith('context-1m')))
                base.push('context-1m-2025-08-07')
              return base
            })()

            return {
                conversation,
                request: {
                    model: resolved.apiModel,
                    messages: conversation.normalizedMessages,
                    tools: listRuntimeTools(extraTools, mode, isSubagent, disabledTools, builtinToolsOverride),
                    thinking,
                    thinkingLevel,
                    thinkingBudgetTokens,
                    maxTokens,
                    conversationId,
                    ...(serviceTier ? { serviceTier } : {}),
                    ...(anthropicBetas.length ? { anthropicBetas } : {}),
                },
            };
        },
        listRuntimeTools,
        createRoundContext(): ProviderRoundContext {
            const pendingToolResults: LLMToolResultBlock[] = [];
            return {
                pendingToolResults,
                createToolResult(params) {
                    return stateStrategy.createToolResult(params);
                },
                recordToolResult(messages: LLMMessage[], result: LLMToolResultBlock): void {
                    stateStrategy.addToolResult(messages, pendingToolResults, result);
                },
                transition(messages: LLMMessage[], assistantContent: LLMContentBlock[]): ProviderRoundTransition {
                    const assistantAdded = assistantContent.length > 0;
                    if (assistantAdded) {
                        messages.push({ role: 'assistant', content: assistantContent });
                    }
                    const flushedToolResults = pendingToolResults.length;
                    if (flushedToolResults > 0) {
                        stateStrategy.flushToolResults(messages, pendingToolResults);
                    }
                    return {
                        assistantAdded,
                        flushedToolResults,
                        shouldContinue: flushedToolResults > 0,
                    };
                },
            };
        },
        transitionRound(messages: LLMMessage[], assistantContent: LLMContentBlock[], pendingToolResults: LLMToolResultBlock[] = []): ProviderRoundTransition {
            const assistantAdded = assistantContent.length > 0;
            if (assistantAdded) {
                messages.push({ role: 'assistant', content: assistantContent });
            }
            const flushedToolResults = pendingToolResults.length;
            if (flushedToolResults > 0) {
                stateStrategy.flushToolResults(messages, pendingToolResults);
            }
            return {
                assistantAdded,
                flushedToolResults,
                shouldContinue: flushedToolResults > 0,
            };
        },
    };
}

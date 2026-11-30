/**
 * Anthropic Claude Provider
 *
 * Implement the LLMProvider interface and encapsulate @anthropic-ai/sdk.

 *
 * Thinking Pattern Branch (Claude 4.x / 4.5 / 4.6):

 *   1. The user is configured with thinkingLevel →

 *        thinking: { type: 'adaptive' } + output_config: { effort }
 *        Applicable to Claude Opus 4.5 / Opus 4.6 / Sonnet 4.6 (official "adaptive thinking + effort" posture)

 *   2. The user is equipped with thinkingBudgetTokens →

 *        thinking: { type: 'enabled', budget_tokens: N }
 *        Applicable to old 4.x (without effort parameter) or manual budget control scenarios

 *   3. Neither is worthy but thinking:true →

 *        fallback: thinking: { type: 'enabled', budget_tokens: min(maxTokens-1, 32768) }
 *        Retain the old behavior and be compatible with non-upgraded configurations

 *
 * Level → effort mapping:

 *   minimal → low (Anthropic does not have a minimal file)

 *   low / medium / high → same name

 *   xhigh → max (only available in 4.6)

 */
import Anthropic from '@anthropic-ai/sdk';
import type { ProviderEntry } from '../../data/defaults';
import type { LLMProvider, LLMStreamRequest, LLMStreamEvent } from './types';
import { assertValidAnthropicToolUseContract } from './anthropicContract';
import { applyAnthropicCacheBreakpoints, encodeAnthropicRequestMessages, encodeAnthropicTools } from './conversationCodec';
import { logger } from '../../logger';
import { createProxiedFetch } from './proxyFetch';
import { createTransformDiagnostics, hasTransformMutations, transformMessages } from './transformMessages';
import { buildDefaultHeaders } from './userAgent';

type AnthropicEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

function mapThinkingLevelToAnthropicEffort(level: NonNullable<LLMStreamRequest['thinkingLevel']>): AnthropicEffort {
    switch (level) {
        case 'minimal': return 'low';     // Anthropic no minimal, downgrade
        case 'low': return 'low';
        case 'medium': return 'medium';
        case 'high': return 'high';
        case 'xhigh': return 'xhigh';
        case 'max': return 'max';
    }
}

export class AnthropicProvider implements LLMProvider {
    readonly name = 'anthropic';
    private client: Anthropic;

    constructor(entry: ProviderEntry) {
        const opts: ConstructorParameters<typeof Anthropic>[0] = {};
        if (entry.baseUrl) {
            opts.baseURL = entry.baseUrl;
        }

        if (entry.auth.kind === 'token') {
            opts.authToken = entry.auth.value;
        } else {
            opts.apiKey = entry.auth.value;
        }

        opts.fetch = createProxiedFetch(entry.proxyUrl);

        const headers = buildDefaultHeaders('anthropic', entry.headers);
        if (headers) {
            opts.defaultHeaders = headers;
        }

        this.client = new Anthropic(opts);
    }

    async *stream(request: LLMStreamRequest): AsyncIterable<LLMStreamEvent> {
        const diagnostics = createTransformDiagnostics('anthropic', request.messages.length);
        const transformed = transformMessages(request.messages, 'anthropic', diagnostics, request.model);
        if (hasTransformMutations(diagnostics)) {
            logger.debug({
                provider: 'anthropic',
                model: request.model,
                ...diagnostics,
            }, '[HISTORY_REPAIR] provider conversation transformed');
        }
        const encoded = encodeAnthropicRequestMessages(transformed);
        const cached = applyAnthropicCacheBreakpoints(encoded.system, encoded.messages);
        assertValidAnthropicToolUseContract(cached.messages);

        const params: Anthropic.MessageCreateParamsStreaming = {
            model: request.model,
            max_tokens: request.maxTokens ?? 8192,
            messages: cached.messages,
            stream: true,
        };

        if (cached.system) {
            params.system = cached.system;
        }

        const tools = encodeAnthropicTools(request.tools);
        if (tools) {
            params.tools = tools;
        }

        // The effort parameter is officially allowed to be used independently of thinking (controlling overall token consumption + tool call details omitted),

        // Therefore, thinkingLevel is not restricted by the gate of request.thinking - it will be sent as long as it is configured.

        if (request.thinkingLevel) {
            params.output_config = {
                effort: mapThinkingLevelToAnthropicEffort(request.thinkingLevel),
            };
        }

        if (request.thinking) {
            const maxTok = request.maxTokens ?? 8192;
            if (request.thinkingLevel) {
                // 4.5-opus / 4.6+ adaptive thinking + effort combination (effort has been posted above)

                params.thinking = { type: 'adaptive' };
            }
            else if (request.thinkingBudgetTokens !== undefined) {
                // Old path: explicit budget_tokens (clamp to [1024, maxTokens-1])

                const clamped = Math.max(1024, Math.min(request.thinkingBudgetTokens, maxTok - 1));
                params.thinking = { type: 'enabled', budget_tokens: clamped };
            }
            else {
                // Default fallback - keep old behavior (legacy budget)

                params.thinking = {
                    type: 'enabled',
                    budget_tokens: Math.min(maxTok - 1, 32768),
                };
            }
        }

        // Build beta headers: thinking → interleaved-thinking, 1M context, etc. Add as needed

        const betas: string[] = [];
        if (request.thinking)
            betas.push('interleaved-thinking-2025-05-14');
        if (request.anthropicBetas)
            betas.push(...request.anthropicBetas.filter(b => !betas.includes(b)));

        const stream = betas.length > 0
            ? this.client.beta.messages.stream({ ...params, betas } as any)
            : this.client.messages.stream(params);
        const contentBlocks = new Map<number, { type: string; id?: string; name?: string; signature?: string }>();

        for await (const event of stream) {
            switch (event.type) {
                case 'content_block_start': {
                    const block = event.content_block;
                    if (block.type === 'tool_use') {
                        contentBlocks.set(event.index, { type: block.type, id: block.id, name: block.name });
                        yield { type: 'tool_use_start', id: block.id, name: block.name };
                    } else if (block.type === 'thinking') {
                        contentBlocks.set(event.index, { type: block.type, signature: '' });
                    } else {
                        contentBlocks.set(event.index, { type: block.type });
                    }
                    break;
                }
                case 'content_block_delta': {
                    const blockMeta = contentBlocks.get(event.index);
                    const delta = event.delta;
                    if (delta.type === 'text_delta') {
                        yield { type: 'text_delta', text: delta.text };
                    } else if (delta.type === 'thinking_delta') {
                        yield { type: 'thinking_delta', text: delta.thinking };
                    } else if ((delta as any).type === 'signature_delta' && blockMeta?.type === 'thinking') {
                        blockMeta.signature = (blockMeta.signature ?? '') + (delta as any).signature;
                    } else if (delta.type === 'input_json_delta') {
                        yield {
                            type: 'tool_use_delta',
                            id: blockMeta?.id ?? '',
                            input: delta.partial_json,
                        };
                    }
                    break;
                }
                case 'content_block_stop': {
                    const blockMeta = contentBlocks.get(event.index);
                    if (blockMeta?.type === 'thinking') {
                        yield { type: 'thinking_done', signature: blockMeta.signature };
                    } else if (blockMeta?.type === 'tool_use' && blockMeta.id) {
                        yield { type: 'tool_use_done', id: blockMeta.id };
                    }
                    contentBlocks.delete(event.index);
                    break;
                }
                default:
                    break;
            }
        }

        const finalMessage = await stream.finalMessage();
        const cacheRead = finalMessage.usage.cache_read_input_tokens ?? 0;
        const cacheWrite = finalMessage.usage.cache_creation_input_tokens ?? 0;
        if (cacheRead || cacheWrite) {
            logger.info({
                model: request.model,
                cacheRead,
                cacheWrite,
                input: finalMessage.usage.input_tokens,
            }, '[ANTHROPIC] prompt cache');
        }
        yield {
            type: 'done',
            stopReason: finalMessage.stop_reason ?? 'end_turn',
            usage: {
                // Anthropic's input_tokens does not include cached reading and writing, and the three are disjoint; the total size of the entire prompt is

                // Consistent with OpenAI/Gemini's caliber (total number of prompts, cache is a subset).

                inputTokens: finalMessage.usage.input_tokens + cacheRead + cacheWrite,
                outputTokens: finalMessage.usage.output_tokens,
                cacheReadTokens: cacheRead || undefined,
                cacheWriteTokens: cacheWrite || undefined,
            },
        };
    }
}

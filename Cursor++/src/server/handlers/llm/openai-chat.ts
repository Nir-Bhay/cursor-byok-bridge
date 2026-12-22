/**
 * OpenAI GPT Provider
 *
 * Implement the LLMProvider interface and encapsulate the openai SDK.

 * Supports tool_calls, streaming, and OpenAI compatible endpoints.

 */
import OpenAI from 'openai';
import type { ChatCompletionCreateParamsStreaming } from 'openai/resources/chat/completions';
import type { ProviderEntry } from '../../data/defaults';
import { logger } from '../../logger';
import type { LLMProvider, LLMStreamRequest, LLMStreamEvent } from './types';
import { encodeOpenAIRequestMessages, encodeOpenAITools } from './conversationCodec';
import { createProxiedFetch } from './proxyFetch';
import { createTransformDiagnostics, hasTransformMutations, transformMessages } from './transformMessages';
import { buildDefaultHeaders } from './userAgent';

type AccumulatedToolCall = { id: string; name: string; args: string; started: boolean };

function extractInlineThinkBlocks(raw: string): { thinking: string; text: string } {
    let thinking = '';
    let text = '';
    let cursor = 0;
    while (cursor < raw.length) {
        const openIdx = raw.indexOf('<think>', cursor);
        if (openIdx < 0) {
            text += raw.slice(cursor);
            break;
        }
        text += raw.slice(cursor, openIdx);
        const closeIdx = raw.indexOf('</think>', openIdx + 7);
        if (closeIdx < 0) {
            thinking += raw.slice(openIdx + 7);
            break;
        }
        thinking += raw.slice(openIdx + 7, closeIdx);
        cursor = closeIdx + 8;
    }
    return { thinking, text };
}

function isTransientStreamDrop(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) return false;
    const err = error as { message?: unknown; cause?: { message?: unknown } };
    const text = `${String(err.message ?? '')} ${String(err.cause?.message ?? '')}`;
    return /premature close|terminated|econnreset|econnrefused|etimedout|socket hang up|other side closed|body timeout|headers timeout|network/i.test(text);
}

export class OpenAIChatProvider implements LLMProvider {
    readonly name = 'openai-chat';
    private client: OpenAI;

    constructor(entry: ProviderEntry) {
        const opts: ConstructorParameters<typeof OpenAI>[0] = {
            apiKey: entry.auth.value,
        };
        if (entry.baseUrl) {
            opts.baseURL = entry.baseUrl;
        }
        opts.fetch = createProxiedFetch(entry.proxyUrl);
        const headers = buildDefaultHeaders('openai-chat', entry.headers);
        if (headers) {
            opts.defaultHeaders = headers;
        }
        this.client = new OpenAI(opts);
    }

    async *stream(request: LLMStreamRequest): AsyncIterable<LLMStreamEvent> {
        const diagnostics = createTransformDiagnostics('openai-chat', request.messages.length);
        const transformed = transformMessages(request.messages, 'openai-chat', diagnostics, request.model);
        if (hasTransformMutations(diagnostics)) {
            logger.debug({
                provider: 'openai-chat',
                model: request.model,
                ...diagnostics,
            }, '[HISTORY_REPAIR] provider conversation transformed');
        }
        const lowerModel = (request.model || '').toLowerCase();
        const isStealthReasoning = /tinsel-alpha|(?:^|\/)stealth\//.test(lowerModel) && !/glyph-cluster/.test(lowerModel);
        const safeMaxTokens = isStealthReasoning
            ? Math.max(request.maxTokens ?? 32768, 16384)
            : (request.maxTokens ?? 8192);
        const encodedMessages = encodeOpenAIRequestMessages(transformed);
        // reflection/beam-contributor:free rejects any assistant history message that
        // lacks a non-empty reasoning_content field (DeepSeek-style validation), even
        // when the assistant turn only contains text or tool_calls. Backfill a space
        // so multi-turn agent conversations don't fail with 400 invalid_request_error.
        if (/beam-contributor/i.test(lowerModel)) {
            for (const msg of encodedMessages) {
                if (msg.role !== 'assistant')
                    continue;
                const assistant = msg as unknown as { reasoning_content?: unknown };
                if (typeof assistant.reasoning_content !== 'string' || assistant.reasoning_content.length === 0) {
                    assistant.reasoning_content = ' ';
                }
            }
        }
        const params: ChatCompletionCreateParamsStreaming = {
            model: request.model,
            messages: encodedMessages,
            max_tokens: safeMaxTokens,
            stream: true,
            stream_options: { include_usage: true },
            ...(request.conversationId ? { prompt_cache_key: request.conversationId } : {}),
        };

        const tools = encodeOpenAITools(request.tools);
        if (tools) {
            params.tools = tools;
        }

        // OpenAI reasoning_effort: minimal | low | medium | high | xhigh | max
        // Normalize invalid levels ('minimal', or 'off' on mandatory-thinking stealth models)
        // so upstream endpoints do not reject the request with 400.
        if (request.thinking && request.thinkingLevel) {
            const strictNoMinimal = /tinsel-alpha|flint-v1|(?:^|\/)stealth\//.test(lowerModel);
            let effort: string = request.thinkingLevel;
            if (strictNoMinimal && effort === 'minimal') effort = 'low';
            if (isStealthReasoning && (effort === 'off' || effort === 'none')) effort = 'low';
            params.reasoning_effort = effort as typeof request.thinkingLevel;
        }

        const stream = await this.client.chat.completions.create(params);

        const toolCalls = new Map<number, AccumulatedToolCall>();
        const completedToolCallIds = new Set<string>();
        let usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number } | null = null;
        let sawToolCalls = false;
        let wasThinking = false;
        let inThinkTag = false;
        let thinkBuffer = '';
        let textChars = 0;
        let thinkingChars = 0;
        let finishReason: string | null = null;
        let lastToolIndex = 0;
        let streamErrorToRethrow: unknown = null;

        try {
            for await (const chunk of stream) {
                if (chunk.usage) {
                    const cachedTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
                    usage = {
                        inputTokens: chunk.usage.prompt_tokens,
                        outputTokens: chunk.usage.completion_tokens,
                        cacheReadTokens: cachedTokens || undefined,
                    };
                    if (cachedTokens) {
                        logger.info({
                            model: request.model,
                            cached: cachedTokens,
                            input: chunk.usage.prompt_tokens,
                        }, '[OAI_CHAT] prompt cache');
                    }
                }

                const choice = chunk.choices?.[0];
                if (choice?.finish_reason) {
                    finishReason = choice.finish_reason;
                }
                const delta = choice?.delta as Record<string, unknown> | undefined;
                if (delta) {
                    // Support reasoning_content (DeepSeek/CommandCode/vLLM/Ollama), reasoning (OpenRouter/OpenAI), thought/thinking
                    const reasoningChunk = delta.reasoning_content ?? delta.reasoning ?? delta.thought ?? delta.thinking;
                    if (typeof reasoningChunk === 'string' && reasoningChunk.length > 0) {
                        wasThinking = true;
                        thinkingChars += reasoningChunk.length;
                        yield { type: 'thinking_delta', text: reasoningChunk };
                    }

                    if (typeof delta.content === 'string' && delta.content.length > 0) {
                        let text = delta.content;

                        // Handle inline <think>...</think> tags when provider embeds reasoning in content
                        if (!wasThinking && !inThinkTag && text.includes('<think>')) {
                            const startIdx = text.indexOf('<think>');
                            const before = text.slice(0, startIdx);
                            if (before) {
                                textChars += before.length;
                                yield { type: 'text_delta', text: before };
                            }
                            inThinkTag = true;
                            wasThinking = true;
                            text = text.slice(startIdx + 7);
                        }

                        if (inThinkTag) {
                            thinkBuffer += text;
                            const endIdx = thinkBuffer.indexOf('</think>');
                            if (endIdx >= 0) {
                                const thinkingPart = thinkBuffer.slice(0, endIdx);
                                if (thinkingPart) {
                                    thinkingChars += thinkingPart.length;
                                    yield { type: 'thinking_delta', text: thinkingPart };
                                }
                                yield { type: 'thinking_done' };
                                wasThinking = false;
                                inThinkTag = false;
                                const after = thinkBuffer.slice(endIdx + 8);
                                thinkBuffer = '';
                                if (after) {
                                    textChars += after.length;
                                    yield { type: 'text_delta', text: after };
                                }
                            } else if (thinkBuffer.length > 8) {
                                // Flush safe prefix while keeping 8 chars in case </think> spans chunks
                                const safeLen = thinkBuffer.length - 8;
                                thinkingChars += safeLen;
                                yield { type: 'thinking_delta', text: thinkBuffer.slice(0, safeLen) };
                                thinkBuffer = thinkBuffer.slice(safeLen);
                            }
                        } else {
                            if (wasThinking) {
                                yield { type: 'thinking_done' };
                                wasThinking = false;
                            }
                            textChars += text.length;
                            yield { type: 'text_delta', text };
                        }
                    }

                    if (Array.isArray(delta.tool_calls)) {
                        if (wasThinking) {
                            if (thinkBuffer) {
                                thinkingChars += thinkBuffer.length;
                                yield { type: 'thinking_delta', text: thinkBuffer };
                                thinkBuffer = '';
                            }
                            yield { type: 'thinking_done' };
                            wasThinking = false;
                            inThinkTag = false;
                        }
                        sawToolCalls = true;
                        for (const tc of delta.tool_calls as Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>) {
                            const idx = typeof tc.index === 'number'
                                ? tc.index
                                : (tc.id ? toolCalls.size : lastToolIndex);
                            lastToolIndex = idx;
                            const existing = toolCalls.get(idx) ?? { id: '', name: '', args: '', started: false };
                            const argChunk = tc.function?.arguments ?? '';
                            const next: AccumulatedToolCall = {
                                id: tc.id || existing.id,
                                name: tc.function?.name || existing.name,
                                args: existing.args + argChunk,
                                started: existing.started,
                            };

                            const shouldStart = !next.started && !!next.id && !!next.name;
                            if (shouldStart) {
                                next.started = true;
                            }
                            toolCalls.set(idx, next);

                            if (shouldStart) {
                                yield { type: 'tool_use_start', id: next.id, name: next.name };
                                if (next.args) {
                                    yield {
                                        type: 'tool_use_delta',
                                        id: next.id,
                                        input: next.args,
                                    };
                                }
                            } else if (next.started && argChunk) {
                                yield {
                                    type: 'tool_use_delta',
                                    id: next.id,
                                    input: argChunk,
                                };
                            }
                        }
                    }
                }

                if (choice?.finish_reason === 'tool_calls' || (choice?.finish_reason === 'stop' && toolCalls.size > 0)) {
                    for (const [idx, toolCall] of toolCalls) {
                        const finalId = toolCall.id || `call_rec_${idx}`;
                        if (toolCall.name && !completedToolCallIds.has(finalId)) {
                            if (!toolCall.started) {
                                toolCall.started = true;
                                yield { type: 'tool_use_start', id: finalId, name: toolCall.name };
                                if (toolCall.args) {
                                    yield { type: 'tool_use_delta', id: finalId, input: toolCall.args };
                                }
                            }
                            completedToolCallIds.add(finalId);
                            yield { type: 'tool_use_done', id: finalId, arguments: toolCall.args || undefined };
                        }
                    }
                }
            }
        } catch (streamErr) {
            if (textChars > 0 || sawToolCalls || toolCalls.size > 0 || !isTransientStreamDrop(streamErr)) {
                throw streamErr;
            }
            logger.warn({
                model: request.model,
                thinkingChars,
                error: (streamErr as Error).message,
            }, '[OAI_CHAT] Transient pre-output stream drop; attempting non-streaming recovery');
            streamErrorToRethrow = streamErr;
        }

        if (wasThinking) {
            if (thinkBuffer) {
                thinkingChars += thinkBuffer.length;
                yield { type: 'thinking_delta', text: thinkBuffer };
                thinkBuffer = '';
            }
            yield { type: 'thinking_done' };
            wasThinking = false;
        }

        // Finalize any tool calls that were started or accumulated without finish_reason=tool_calls
        for (const [idx, toolCall] of toolCalls) {
            const finalId = toolCall.id || `call_rec_${idx}`;
            if ((toolCall.id || toolCall.name) && !completedToolCallIds.has(finalId)) {
                if (!toolCall.started && toolCall.name) {
                    toolCall.started = true;
                    yield { type: 'tool_use_start', id: finalId, name: toolCall.name };
                    if (toolCall.args) {
                        yield { type: 'tool_use_delta', id: finalId, input: toolCall.args };
                    }
                }
                completedToolCallIds.add(finalId);
                yield { type: 'tool_use_done', id: finalId, arguments: toolCall.args || undefined };
            }
        }

        // Upstream SSE truncation recovery:
        // Some upstream servers end or drop the SSE stream before emitting content tokens or tool calls.
        // Run a single non-streaming recovery call so Cursor never hits an empty turn or silent drop.
        if (!sawToolCalls && textChars === 0) {
            logger.warn({ model: request.model, thinkingChars }, '[OAI_CHAT] Stream finished with 0 text tokens and no tool calls; running non-streaming recovery');
            try {
                const fallbackParams: Record<string, unknown> = {
                    ...params,
                    stream: false,
                };
                delete fallbackParams.stream_options;
                const fallbackRes = await this.client.chat.completions.create(fallbackParams as any);
                const choice = (fallbackRes as any)?.choices?.[0];
                if (choice?.finish_reason) {
                    finishReason = choice.finish_reason;
                }
                const fbUsage = (fallbackRes as any)?.usage;
                if (fbUsage) {
                    usage = {
                        inputTokens: fbUsage.prompt_tokens ?? usage?.inputTokens ?? 0,
                        outputTokens: fbUsage.completion_tokens ?? usage?.outputTokens ?? 0,
                        cacheReadTokens: fbUsage.prompt_tokens_details?.cached_tokens ?? usage?.cacheReadTokens,
                    };
                }
                const msg = choice?.message;
                if (msg) {
                    const fallbackReasoning = msg.reasoning_content ?? msg.reasoning;
                    if (typeof fallbackReasoning === 'string' && fallbackReasoning.length > 0 && thinkingChars === 0) {
                        thinkingChars += fallbackReasoning.length;
                        yield { type: 'thinking_delta', text: fallbackReasoning };
                        yield { type: 'thinking_done' };
                    }
                    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
                        sawToolCalls = true;
                        for (let i = 0; i < msg.tool_calls.length; i++) {
                            const tc = msg.tool_calls[i];
                            const callId = tc.id || `call_rec_${i}`;
                            const fnName = tc.function?.name || '';
                            const fnArgs = tc.function?.arguments || '{}';
                            yield { type: 'tool_use_start', id: callId, name: fnName };
                            yield { type: 'tool_use_delta', id: callId, input: fnArgs };
                            yield { type: 'tool_use_done', id: callId, arguments: fnArgs };
                        }
                    } else if (typeof msg.content === 'string' && msg.content.length > 0) {
                        const extracted = extractInlineThinkBlocks(msg.content);
                        if (extracted.thinking && thinkingChars === 0) {
                            thinkingChars += extracted.thinking.length;
                            yield { type: 'thinking_delta', text: extracted.thinking };
                            yield { type: 'thinking_done' };
                        }
                        if (extracted.text.length > 0) {
                            yield { type: 'text_delta', text: extracted.text };
                            textChars += extracted.text.length;
                        }
                    }
                }
            } catch (fallbackErr) {
                logger.error({ err: fallbackErr, model: request.model }, '[OAI_CHAT] Non-streaming recovery failed');
            }

            if (streamErrorToRethrow && !sawToolCalls && textChars === 0) {
                throw streamErrorToRethrow;
            }

            // Guaranteed non-empty content: If both stream and fallback returned 0 text and no tools after thinking,
            // emit a clear response so the assistant doesn't collapse into an empty bubble.
            if (!sawToolCalls && textChars === 0 && thinkingChars > 0) {
                const hasPriorToolTurns = request.messages.some(m =>
                    m.role === 'tool'
                    || (Array.isArray(m.content) && m.content.some(b => b.type === 'tool_result')),
                );
                const fallbackNotice = hasPriorToolTurns
                    ? 'The model completed its reasoning step without emitting additional text or tool calls. Tell me how you would like to proceed.'
                    : 'I have finished thinking through your request. How can I help you proceed?';
                yield { type: 'text_delta', text: fallbackNotice };
                textChars += fallbackNotice.length;
            }
        }

        yield {
            type: 'done',
            stopReason: sawToolCalls
                ? 'tool_use'
                : finishReason === 'length'
                    ? 'max_tokens'
                    : 'end_turn',
            usage: usage ?? { inputTokens: 0, outputTokens: 0 },
        };
    }
}

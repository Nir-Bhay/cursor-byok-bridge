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
        const params: ChatCompletionCreateParamsStreaming = {
            model: request.model,
            messages: encodeOpenAIRequestMessages(transformed),
            max_tokens: request.maxTokens ?? 8192,
            stream: true,
            stream_options: { include_usage: true },
            ...(request.conversationId ? { prompt_cache_key: request.conversationId } : {}),
        };

        const tools = encodeOpenAITools(request.tools);
        if (tools) {
            params.tools = tools;
        }

        // OpenAI reasoning_effort: minimal | low | medium | high | xhigh | max
        // Only send reasoning_effort when thinking is explicitly enabled for the model.
        // Sending it to a model that doesn't support it triggers "Thinking configuration incomplete".
        if (request.thinking && request.thinkingLevel) {
            params.reasoning_effort = request.thinkingLevel;
        }

        const stream = await this.client.chat.completions.create(params);

        const toolCalls = new Map<number, { id: string; name: string; args: string }>();
        const completedToolCallIds = new Set<string>();
        let usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number } | null = null;
        let sawToolCalls = false;
        let wasThinking = false;
        let inThinkTag = false;
        let thinkBuffer = '';
        let textChars = 0;
        let thinkingChars = 0;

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
            const delta = choice?.delta as Record<string, unknown> | undefined;
            if (!delta) continue;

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
                for (const tc of delta.tool_calls as Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }>) {
                    const existing = toolCalls.get(tc.index) ?? { id: '', name: '', args: '' };
                    const next = {
                        id: tc.id ?? existing.id,
                        name: tc.function?.name ?? existing.name,
                        args: existing.args + (tc.function?.arguments ?? ''),
                    };

                    const shouldStart = !existing.id && !!next.id && !!next.name;
                    toolCalls.set(tc.index, next);

                    if (shouldStart) {
                        yield { type: 'tool_use_start', id: next.id, name: next.name };
                    }

                    if (tc.function?.arguments) {
                        yield {
                            type: 'tool_use_delta',
                            id: next.id,
                            input: tc.function.arguments,
                        };
                    }
                }
            }

            if (choice?.finish_reason === 'tool_calls') {
                for (const [, toolCall] of toolCalls) {
                    if (toolCall.id && !completedToolCallIds.has(toolCall.id)) {
                        completedToolCallIds.add(toolCall.id);
                        yield { type: 'tool_use_done', id: toolCall.id, arguments: toolCall.args || undefined };
                    }
                }
            }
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

        // Finalize any tool calls that were started but not yet marked done
        for (const [, toolCall] of toolCalls) {
            if (toolCall.id && !completedToolCallIds.has(toolCall.id)) {
                completedToolCallIds.add(toolCall.id);
                yield { type: 'tool_use_done', id: toolCall.id, arguments: toolCall.args || undefined };
            }
        }

        // Upstream SSE truncation recovery:
        // Some upstream servers (e.g. Packet.ai 1017 or proxy drops) end the SSE stream abruptly after thinking,
        // without emitting content tokens or tool calls. When this occurs, run a non-streaming recovery
        // so Cursor never receives an empty turn or collapses the thinking bubble.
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
                const msg = choice?.message;
                if (msg) {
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
                        yield { type: 'text_delta', text: msg.content };
                        textChars += msg.content.length;
                    }
                }
            } catch (fallbackErr) {
                logger.error({ err: fallbackErr, model: request.model }, '[OAI_CHAT] Non-streaming recovery failed');
            }

            // Guaranteed non-empty content: If both stream and fallback returned 0 text and no tools after thinking,
            // emit a helpful conversational response so the assistant doesn't collapse into an empty bubble.
            if (!sawToolCalls && textChars === 0 && thinkingChars > 0) {
                const safeGreeting = "I have finished thinking through your request. How can I help you proceed?";
                yield { type: 'text_delta', text: safeGreeting };
                textChars += safeGreeting.length;
            }
        }

        yield {
            type: 'done',
            stopReason: sawToolCalls ? 'tool_use' : 'end_turn',
            usage: usage ?? { inputTokens: 0, outputTokens: 0 },
        };
    }
}

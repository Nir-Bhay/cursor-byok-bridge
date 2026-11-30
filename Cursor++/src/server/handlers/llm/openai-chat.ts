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
        if (request.thinkingLevel) {
            params.reasoning_effort = request.thinkingLevel;
        }

        const stream = await this.client.chat.completions.create(params);

        const toolCalls = new Map<number, { id: string; name: string; args: string }>();
        let usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number } | null = null;
        let sawToolCalls = false;
        let wasThinking = false;
        let inThinkTag = false;
        let thinkBuffer = '';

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
                yield { type: 'thinking_delta', text: reasoningChunk };
            }

            if (typeof delta.content === 'string' && delta.content.length > 0) {
                let text = delta.content;

                // Handle inline <think>...</think> tags when provider embeds reasoning in content
                if (!wasThinking && !inThinkTag && text.includes('<think>')) {
                    const startIdx = text.indexOf('<think>');
                    const before = text.slice(0, startIdx);
                    if (before) {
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
                            yield { type: 'thinking_delta', text: thinkingPart };
                        }
                        yield { type: 'thinking_done' };
                        wasThinking = false;
                        inThinkTag = false;
                        const after = thinkBuffer.slice(endIdx + 8);
                        thinkBuffer = '';
                        if (after) {
                            yield { type: 'text_delta', text: after };
                        }
                    } else if (thinkBuffer.length > 8) {
                        // Flush safe prefix while keeping 8 chars in case </think> spans chunks
                        const safeLen = thinkBuffer.length - 8;
                        yield { type: 'thinking_delta', text: thinkBuffer.slice(0, safeLen) };
                        thinkBuffer = thinkBuffer.slice(safeLen);
                    }
                } else {
                    if (wasThinking) {
                        yield { type: 'thinking_done' };
                        wasThinking = false;
                    }
                    yield { type: 'text_delta', text };
                }
            }

            if (Array.isArray(delta.tool_calls)) {
                if (wasThinking) {
                    if (thinkBuffer) {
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
                    if (toolCall.id) {
                        yield { type: 'tool_use_done', id: toolCall.id, arguments: toolCall.args || undefined };
                    }
                }
            }
        }

        if (wasThinking) {
            if (thinkBuffer) {
                yield { type: 'thinking_delta', text: thinkBuffer };
                thinkBuffer = '';
            }
            yield { type: 'thinking_done' };
        }

        yield {
            type: 'done',
            stopReason: sawToolCalls ? 'tool_use' : 'end_turn',
            usage: usage ?? { inputTokens: 0, outputTokens: 0 },
        };
    }
}

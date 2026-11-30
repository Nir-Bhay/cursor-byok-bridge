/**
 * OpenAI Responses API Provider
 *
 * Take POST /v1/responses + SSE streaming, which is different from the Chat Completions API of openai.ts.

 *
 * Key differences:

 *   - Input: instructions (system) + input items[] (not messages[])

 *   - Output: ResponseStreamEvent union type (not choices[].delta)

 *   - Tool: function_call is an independent output item, not nested in message

 *   - reasoning: { effort, summary } object (not reasoning_effort top-level field)

 *   - Storage: store=false (BYOK is not stored in the OpenAI server)

 *   - Built-in tools: web_search / image_generation are executed by the OpenAI server

 *
 * Reference: HTTP/SSE path for Codex CLI (codex-rs/core/src/client.rs)

 */
import type { ResponseCreateParamsStreaming } from 'openai/resources/responses/responses'
import OpenAI from 'openai'
import type { ProviderEntry } from '../../data/defaults'
import { logger } from '../../logger'
import { encodeResponsesInput, encodeResponsesTools } from './conversationCodec'
import { createProxiedFetch } from './proxyFetch'
import { createTransformDiagnostics, hasTransformMutations, transformMessages } from './transformMessages'
import { buildDefaultHeaders } from './userAgent'
import type { LLMProvider, LLMStreamEvent, LLMStreamRequest } from './types'

export class OpenAIResponsesProvider implements LLMProvider {
  readonly name = 'openai-responses'
  private client: OpenAI

  constructor(entry: ProviderEntry) {
    const opts: ConstructorParameters<typeof OpenAI>[0] = {
      apiKey: entry.auth.value,
    }
    if (entry.baseUrl) {
      opts.baseURL = entry.baseUrl
    }
    opts.fetch = createProxiedFetch(entry.proxyUrl)
    const headers = buildDefaultHeaders('openai-responses', entry.headers)
    if (headers) {
      opts.defaultHeaders = headers
    }
    this.client = new OpenAI(opts)
  }

  async *stream(request: LLMStreamRequest): AsyncIterable<LLMStreamEvent> {
    const diagnostics = createTransformDiagnostics('openai-responses', request.messages.length)
    const transformed = transformMessages(request.messages, 'openai-responses', diagnostics, request.model)
    if (hasTransformMutations(diagnostics)) {
      logger.debug({
        provider: 'openai-responses',
        model: request.model,
        ...diagnostics,
      }, '[HISTORY_REPAIR] provider conversation transformed')
    }
    const encoded = encodeResponsesInput(transformed)
    const tools = encodeResponsesTools(request.tools)

    const params: ResponseCreateParamsStreaming = {
      model: request.model,
      stream: true,
      store: false,
      input: encoded.items,
      // When noMaxTokens is turned on, max_output_tokens will not be sent, and the output length will be determined by the model.

      ...(request.maxTokens != null ? { max_output_tokens: request.maxTokens } : {}),
      ...(request.conversationId ? { prompt_cache_key: request.conversationId } : {}),
      ...(request.serviceTier ? { service_tier: request.serviceTier } : {}),
    }

    if (encoded.instructions) {
      params.instructions = encoded.instructions
    }

    if (tools) {
      params.tools = tools
      params.tool_choice = 'auto'
    }

    // Reasoning — Responses API use reasoning Nested objects (non-top level reasoning_effort)

    if (request.thinkingLevel) {
      params.reasoning = {
        effort: request.thinkingLevel,
        summary: 'auto',
      }
      // encrypted_content is used to preserve inference context across multiple rounds (see Codex CLI)

      params.include = ['reasoning.encrypted_content']
    }

    const stream = await this.client.responses.create(params)

    // Track active function_call items (item_id → { callId, name, hadDeltas })

    const activeCalls = new Map<string, { callId: string, name: string, hadDeltas: boolean }>()
    let sawToolCalls = false

    for await (const event of stream) {
      switch (event.type) {
        // ──Text output──

        case 'response.output_text.delta': {
          yield { type: 'text_delta', text: event.delta }
          break
        }

        // ── reasoning (thinking) ──

        case 'response.reasoning_summary_text.delta': {
          yield { type: 'thinking_delta', text: event.delta }
          break
        }

        // ──Tool call──

        case 'response.output_item.added': {
          const item = event.item
          if (item.type === 'function_call') {
            const itemId = item.id ?? item.call_id
            activeCalls.set(itemId, { callId: item.call_id, name: item.name, hadDeltas: false })
            yield { type: 'tool_use_start', id: item.call_id, name: item.name }
            sawToolCalls = true
          }
          break
        }

        case 'response.function_call_arguments.delta': {
          const call = activeCalls.get(event.item_id)
          if (call) {
            call.hadDeltas = true
            yield { type: 'tool_use_delta', id: call.callId, input: event.delta }
          }
          break
        }

        case 'response.output_item.done': {
          const item = event.item
          if (item.type === 'function_call') {
            const itemId = item.id ?? item.call_id
            const call = activeCalls.get(itemId)
            if (call) {
              yield { type: 'tool_use_done', id: call.callId, arguments: item.arguments }
            }
          }
          else if (item.type === 'reasoning') {
            // Pi method: Save the entire ResponseReasoningItem JSON so that it can be restored completely when sending back

            yield { type: 'thinking_done', signature: JSON.stringify(item) }
          }
          break
        }

        // ── Completed ──

        case 'response.completed': {
          const r = event.response
          const cachedTokens = r.usage?.input_tokens_details?.cached_tokens ?? 0
          if (cachedTokens) {
            logger.info({
              model: request.model,
              cached: cachedTokens,
              input: r.usage?.input_tokens ?? 0,
            }, '[OAI_RESP] prompt cache')
          }
          yield {
            type: 'done',
            stopReason: sawToolCalls
              ? 'tool_use'
              : r.status === 'incomplete'
                ? 'max_tokens'
                : 'end_turn',
            usage: {
              inputTokens: r.usage?.input_tokens ?? 0,
              outputTokens: r.usage?.output_tokens ?? 0,
              cacheReadTokens: cachedTokens || undefined,
            },
          }
          break
        }

        // ── Failed / Incomplete ──

        case 'response.failed': {
          const err = event.response?.error
          throw new Error(`OpenAI Responses API failed: ${err?.message ?? 'unknown error'}`)
        }

        case 'response.incomplete': {
          yield {
            type: 'done',
            stopReason: 'max_tokens',
            usage: { inputTokens: 0, outputTokens: 0 },
          }
          break
        }

        // Other events (created, in_progress, content_part, web_search, image_gen, etc.) — not processed yet

        default:
          break
      }
    }
  }
}

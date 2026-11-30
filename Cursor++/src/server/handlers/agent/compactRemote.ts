/**
 * Remote Compact — OpenAI Responses API /responses/compact
 *
 * Benchmarking Codex (codex-rs/core/src/compact_remote.rs):

 *   1. Call the /responses/compact endpoint, and the server generates a semantic summary

 *   2. Filter out all tool related items from the returned results (target should_keep_compacted_history_item)

 *   3. Only keep user message / assistant message / compaction item

 *
 * Returns null on failure, fallback to local digest by caller.

 */
import OpenAI from 'openai'
import type { ResponseCompactParams, ResponseOutputItem, CompactedResponse } from 'openai/resources/responses/responses'
import type { ProviderEntry } from '../../data/defaults'
import type { LLMMessage } from '../llm/types'
import { encodeResponsesInput } from '../llm/conversationCodec'
import { createProxiedFetch } from '../llm/proxyFetch'
import { logger } from '../../logger'

export interface RemoteCompactResult {
    summaryText: string
    compactedMessages: LLMMessage[]
}

export async function tryRemoteCompact(params: {
    provider: ProviderEntry
    model: string
    messages: LLMMessage[]
}): Promise<RemoteCompactResult | null> {
    try {
        const opts: ConstructorParameters<typeof OpenAI>[0] = {
            apiKey: params.provider.auth.value,
        }
        if (params.provider.baseUrl) {
            opts.baseURL = params.provider.baseUrl
        }
        const proxiedFetch = createProxiedFetch(params.provider.proxyUrl)
        if (proxiedFetch) {
            opts.fetch = proxiedFetch
        }
        const client = new OpenAI(opts)
        const encoded = encodeResponsesInput(params.messages)

        const compactParams: ResponseCompactParams = {
            model: params.model,
            input: encoded.items,
        }
        if (encoded.instructions) {
            compactParams.instructions = encoded.instructions
        }

        logger.info({ model: params.model, inputItems: encoded.items.length }, '[COMPACT] calling /responses/compact')
        const response: CompactedResponse = await client.responses.compact(compactParams)

        const filtered = response.output.filter(shouldKeepCompactedItem)
        const compactedMessages = outputItemsToLLMMessages(filtered)
        const summaryText = extractSummaryText(response.output, compactedMessages)

        logger.info({
            outputItems: response.output.length,
            filteredItems: filtered.length,
            summaryLen: summaryText.length,
            usage: response.usage,
        }, '[COMPACT] /responses/compact succeeded')

        return { summaryText, compactedMessages }
    }
    catch (err) {
        logger.warn({ error: (err as Error).message }, '[COMPACT] /responses/compact failed, will fallback to local')
        return null
    }
}

/**
 * Benchmarking Codex should_keep_compacted_history_item (compact_remote.rs:205-230)

 */
function shouldKeepCompactedItem(item: ResponseOutputItem): boolean {
    // assistant message → reserved

    if (item.type === 'message') return true
    // compaction summary → reserved

    if (item.type === 'compaction') return true
    // Others (function_call, function_call_output, reasoning, tool_search, etc.) → discard

    return false
}

function outputItemsToLLMMessages(items: ResponseOutputItem[]): LLMMessage[] {
    const messages: LLMMessage[] = []
    for (const item of items) {
        if (item.type === 'message') {
            const text = item.content
                .filter(c => c.type === 'output_text')
                .map(c => c.type === 'output_text' ? c.text : '')
                .join('')
            if (text) {
                messages.push({
                    role: item.role === 'assistant' ? 'assistant' : 'user',
                    content: text,
                })
            }
        }
    }
    return messages
}

function extractSummaryText(output: ResponseOutputItem[], compactedMessages: LLMMessage[]): string {
    for (const item of output) {
        if (item.type === 'compaction' && item.encrypted_content) {
            return `[compacted: ${item.encrypted_content.slice(0, 100)}...]`
        }
    }
    const assistants = compactedMessages.filter(m => m.role === 'assistant')
    const last = assistants.length > 0 ? assistants[assistants.length - 1] : undefined
    return typeof last?.content === 'string' ? last.content : ''
}

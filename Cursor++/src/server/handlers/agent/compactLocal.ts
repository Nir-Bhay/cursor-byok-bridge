/**
 * Local Compact — generate summaries using the model itself

 *
 * Two strategies:

 *
 * 1. OpenAI style (compared to Codex compact.rs):

 *    - Use the model to generate summary text

 *    - Only user messages + summary are retained after compression

 *    - Discard all tool call/result entries

 *    - User messages are intercepted from the most recent forward according to the token limit (≤20K tokens)

 *
 * 2. Anthropic style (compared to Claude Code, future implementation):

 *    - Use the model to generate summary text

 *    - Keep the complete tool interaction turn in keepTail

 *    - Split boundaries to ensure tool pairing integrity

 */
import type { LLMMessage } from '../llm/types'
import type { HistoryEntry } from './historyManager'
import { isPreambleUserMessage } from './historyManager'
import { formatMessageForSummary, estimateTextTokens } from './compactionStrategy'
import { logger } from '../../logger'

// Benchmarking Codex COMPACT_USER_MESSAGE_MAX_TOKENS

const USER_MESSAGE_MAX_TOKENS = 20_000

export interface LocalCompactPlan {
    /** Keep the same leading message (system + preamble) */

    leading: LLMMessage[]
    /** The message text that needs to be replaced by the digest */

    summarizeText: string
    /** User messages retained after compression (taken from the most recent forward) */

    retainedUserMessages: string[]
}

/**
 * OpenAI style local compact plan (compared to Codex):

 * Extract all history as summary source text and collect user messages as retention items.

 * No tool calls/results are retained — all integrated into summary semantics.

 */
export function planLocalCompactOpenAI(entries: HistoryEntry[]): LocalCompactPlan {
    const leading: LLMMessage[] = []
    let index = 0

    if (entries[index]?.message.role === 'system') {
        leading.push(entries[index].message)
        index++
    }
    if (entries[index] && isPreambleUserMessage(entries[index].message)) {
        leading.push(entries[index].message)
        index++
    }

    const body = entries.slice(index)

    // Summary source: All body formatted as text

    const summarizeText = body
        .map(e => formatMessageForSummary(e.message))
        .filter(t => t.length > 0)
        .join('\n\n')

    // Retained user messages: intercepted from the most recent forward, limited to USER_MESSAGE_MAX_TOKENS

    const userTexts: string[] = []
    let remaining = USER_MESSAGE_MAX_TOKENS
    for (let i = body.length - 1; i >= 0 && remaining > 0; i--) {
        const msg = body[i].message
        if (msg.role !== 'user') continue
        const text = typeof msg.content === 'string'
            ? msg.content
            : msg.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('\n')
        if (!text.trim()) continue
        const tokens = estimateTextTokens(text)
        if (tokens <= remaining) {
            userTexts.unshift(text)
            remaining -= tokens
        } else {
            // Truncate the oldest to fit budget

            const ratio = remaining / tokens
            userTexts.unshift(text.slice(0, Math.floor(text.length * ratio)))
            break
        }
    }

    return { leading, summarizeText, retainedUserMessages: userTexts }
}

/**
 * Build compressed LLMMessage[] from OpenAI local compact plan + summary text.

 * Benchmarking Codex build_compacted_history:

 *   [...retained user messages, summary as user message]
 */
export function buildCompactedMessagesOpenAI(
    plan: LocalCompactPlan,
    summaryText: string,
): LLMMessage[] {
    const messages: LLMMessage[] = [...plan.leading]

    for (const text of plan.retainedUserMessages) {
        messages.push({ role: 'user', content: text })
    }

    // Summary injected as assistant message (consistent with existing compactionStrategy)

    const summary = summaryText.trim() || '(no summary available)'
    messages.push({
        role: 'assistant',
        content: `Previous conversation summary:\n${summary}`,
    })

    logger.info({
        leadingCount: plan.leading.length,
        retainedUserCount: plan.retainedUserMessages.length,
        summaryLen: summary.length,
    }, '[COMPACT] OpenAI local compact built')

    return messages
}

/**
 * Anthropic style local compact plan (compared to Claude Code).

 * TODO: Implemented from ClaudeCodeRev/rebuild source code.

 * Temporarily reuse existing planCompaction + tool pair-safe sharding.

 */
export function planLocalCompactAnthropic(_entries: HistoryEntry[]): LocalCompactPlan {
    // Placeholder — Subsequent benchmarking implementation from Claude Code source code

    throw new Error('Anthropic local compact not yet implemented')
}

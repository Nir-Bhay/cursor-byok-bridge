import type { LLMStreamEvent, LLMStreamRequest } from '../handlers/llm/types'
import { onTestFinished, vi } from 'vitest'
import { SUMMARY_SYSTEM_PROMPT } from '../handlers/agent/summaryPrompt'
import { resolveProviderRuntime } from '../handlers/llm'

/** One response from the model: a paragraph of text, then ends normally */

export async function* reply(text: string): AsyncGenerator<LLMStreamEvent> {
  yield { type: 'text_delta', text }
  yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1_000, outputTokens: 20 } }
}

/** How to respond to the dialogue request; the parameters are the number of dialogue requests and the request itself */

export type ModelAnswer = (attempt: number, request: LLMStreamRequest) => AsyncIterable<LLMStreamEvent>

/**
 * In the current use case, replace the model corresponding to modelId with a substitute: dialogue requests are given to answer responses, and summary requests always provide a brief summary.

 * Returns the conversation requests received, and the number of conversation requests after each summary request.

 */
export function stubModel(modelId: string, answer: ModelAnswer) {
  const conversationRequests: LLMStreamRequest[] = []
  const compactedAfter: number[] = []
  const stream = vi.spyOn(resolveProviderRuntime(modelId).provider, 'stream').mockImplementation((request) => {
    if (request.messages[0]?.content === SUMMARY_SYSTEM_PROMPT) {
      compactedAfter.push(conversationRequests.length)
      return reply('- summary')
    }
    conversationRequests.push(request)
    return answer(conversationRequests.length, request)
  })
  onTestFinished(() => stream.mockRestore())
  return { conversationRequests, compactedAfter }
}

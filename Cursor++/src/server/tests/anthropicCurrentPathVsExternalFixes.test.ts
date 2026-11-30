import type { LLMMessage, LLMToolResultBlock } from '../handlers/llm/types'
import { expect, it } from 'vitest'
import { anthropicStateStrategy } from '../handlers/llm/stateStrategy'

/**
 * The purpose of this test file:

 * Distinguish the current Cursor++ Anthropic path from the Roo/Vercel repair points.

 *
 * - Vercel #8474 Attention: When tool_result and user text are mixed in the same user message,

 *   tool_result must come first.

 * - Roo #11806 Concern: Multiple tool_results may enter the same user message in "completion order" instead of "tool_use order".

 *
 * The current Cursor++ path has been switched to the canonical transcript: flush stage. First write role=tool.

 * Anthropic-specific user.tool_result[] aggregation is deferred to transformMessages(..., 'anthropic') at compile time.

 */

function makeToolResult(toolUseId: string, toolName: string, content: string): LLMToolResultBlock {
  return anthropicStateStrategy.createToolResult({
    toolCallId: toolUseId,
    toolName,
    content,
    isError: false,
  })
}

it('current anthropic flush path emits canonical tool-role messages rather than mixed user blocks', () => {
  const messages: LLMMessage[] = [
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'tool-1', name: 'Read', input: { path: 'a.md' } },
      ],
    },
  ]
  const pending: LLMToolResultBlock[] = [
    makeToolResult('tool-1', 'Read', 'file body'),
  ]

  anthropicStateStrategy.flushToolResults(messages, pending)

  expect(messages).toHaveLength(2)
  expect(messages[1]).toEqual({
    role: 'tool',
    toolCallId: 'tool-1',
    toolName: 'Read',
    content: 'file body',
  })
})

it('current anthropic flush path preserves insertion order of canonical tool-role messages', () => {
  const messages: LLMMessage[] = [
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'tool-1', name: 'Read', input: { path: 'a.md' } },
        { type: 'tool_use', id: 'tool-2', name: 'Grep', input: { pattern: 'x', path: '.' } },
      ],
    },
  ]
  const pending: LLMToolResultBlock[] = [
    makeToolResult('tool-1', 'Read', 'read result'),
    makeToolResult('tool-2', 'Grep', 'grep result'),
  ]

  anthropicStateStrategy.flushToolResults(messages, pending)

  expect(messages.slice(1).map(message => message.toolCallId)).toEqual(['tool-1', 'tool-2'])
})

it('current flush strategy itself does not reproduce Vercel-style mixed user text + tool_result ordering issue', () => {
  const messages: LLMMessage[] = []
  const pending: LLMToolResultBlock[] = [
    makeToolResult('tool-1', 'Read', 'read result'),
    makeToolResult('tool-2', 'Grep', 'grep result'),
  ]

  anthropicStateStrategy.flushToolResults(messages, pending)

  expect(messages).toEqual([
    { role: 'tool', toolCallId: 'tool-1', toolName: 'Read', content: 'read result' },
    { role: 'tool', toolCallId: 'tool-2', toolName: 'Grep', content: 'grep result' },
  ])
})

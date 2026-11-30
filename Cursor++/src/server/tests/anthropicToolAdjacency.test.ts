import type { LLMContentBlock, LLMMessage } from '../handlers/llm/types'
import { expect, it } from 'vitest'

/**
 * Test first draft: define an Anthropic tool adjacency asserter locally,

 * It is only used to solidify "protocol rules that we think should be checked" into tests and does not change the production source code.

 *
 * Draft rules:

 * 1. Once the assistant starts outputting tool_use, the subsequent block of the current assistant message can only continue to be tool_use.

 *    - Allow text/thinking to appear before tool_use

 *    - text/thinking/tool_result is not allowed to appear after tool_use

 * 2. Assistant message containing tool_use, the next message must exist and role === 'user'

 * 3. The next user message must only contain tool_result blocks

 * 4. The tool_result.toolUseId of the next user message must correspond to the tool_use.id of the previous assistant message.

 */
function assertAnthropicToolAdjacency(messages: LLMMessage[]): void {
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (message?.role !== 'assistant' || typeof message.content === 'string')
      continue

    const blocks = message.content
    const firstToolUseIndex = blocks.findIndex(block => block.type === 'tool_use')
    if (firstToolUseIndex < 0)
      continue

    const trailingBlocks = blocks.slice(firstToolUseIndex)
    const nonToolUseTrailingBlock = trailingBlocks.find(block => block.type !== 'tool_use')
    if (nonToolUseTrailingBlock) {
      throw new Error(
        `assistant message ${index} contains non-tool block ${nonToolUseTrailingBlock.type} after tool_use; `
        + 'for Anthropic, once tool_use starts, remaining blocks in that assistant message should stay tool_use-only',
      )
    }

    const expectedToolUseIds = trailingBlocks
      .filter((block): block is Extract<LLMContentBlock, { type: 'tool_use' }> => block.type === 'tool_use')
      .map(block => block.id)

    const nextMessage = messages[index + 1]
    if (!nextMessage) {
      throw new Error(`assistant message ${index} ends with tool_use but has no following user tool_result message`)
    }

    if (nextMessage.role !== 'user') {
      throw new Error(`assistant message ${index} with tool_use must be followed by a user message, got ${nextMessage.role}`)
    }

    if (typeof nextMessage.content === 'string') {
      throw new TypeError(`user message ${index + 1} following tool_use must contain structured tool_result blocks, got plain string`)
    }

    if (nextMessage.content.length === 0) {
      throw new Error(`user message ${index + 1} following tool_use is empty; expected tool_result blocks`)
    }

    const nonToolResultBlock = nextMessage.content.find(block => block.type !== 'tool_result')
    if (nonToolResultBlock) {
      throw new Error(
        `user message ${index + 1} following tool_use contains non-tool_result block ${nonToolResultBlock.type}`,
      )
    }

    const actualToolResultIds = nextMessage.content
      .filter((block): block is Extract<LLMContentBlock, { type: 'tool_result' }> => block.type === 'tool_result')
      .map(block => block.toolUseId)

    if (actualToolResultIds.length !== expectedToolUseIds.length) {
      throw new Error(
        `tool_result count mismatch after assistant message ${index}: expected ${expectedToolUseIds.length}, got ${actualToolResultIds.length}`,
      )
    }

    expect(actualToolResultIds).toEqual(expectedToolUseIds)
  }
}

function toolUse(id: string, name: string, input: Record<string, unknown>): Extract<LLMContentBlock, { type: 'tool_use' }> {
  return { type: 'tool_use', id, name, input }
}

function toolResult(toolUseId: string, toolName: string, content: string): Extract<LLMContentBlock, { type: 'tool_result' }> {
  return { type: 'tool_result', toolUseId, toolName, content }
}

it('accepts assistant text before tool_use when next user message is pure matching tool_results', () => {
  const messages: LLMMessage[] = [
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Let me check first.' },
        toolUse('toolu_grep', 'Grep', { pattern: 'gpu3|GPU.?3', path: 'd:\\NIPS2026' }),
        toolUse('toolu_read', 'Read', { path: 'd:\\NIPS2026\\architecture-upgrade\\ARCHITECTURE_UPGRADE_PLAN.md' }),
      ],
    },
    {
      role: 'user',
      content: [
        toolResult('toolu_grep', 'Grep', 'grep output'),
        toolResult('toolu_read', 'Read', 'read output'),
      ],
    },
  ]

  expect(() => assertAnthropicToolAdjacency(messages)).not.toThrow()
})

it('flags the currently observed problematic ordering: text moved behind tool_use blocks', () => {
  const messages: LLMMessage[] = [
    {
      role: 'assistant',
      content: [
        toolUse('toolu_grep', 'Grep', { pattern: 'gpu3|GPU.?3', path: 'd:\\NIPS2026' }),
        toolUse('toolu_read', 'Read', { path: 'd:\\NIPS2026\\architecture-upgrade\\ARCHITECTURE_UPGRADE_PLAN.md' }),
        { type: 'text', text: 'Let me check if there is a documentation like program.md or see the context you mentioned.' },
      ],
    },
    {
      role: 'user',
      content: [
        toolResult('toolu_grep', 'Grep', 'grep output'),
        toolResult('toolu_read', 'Read', 'read output'),
      ],
    },
  ]

  expect(() => assertAnthropicToolAdjacency(messages)).toThrow(/non-tool block text after tool_use/)
})

it('flags missing next user tool_result message after assistant tool_use', () => {
  const messages: LLMMessage[] = [
    {
      role: 'assistant',
      content: [
        toolUse('toolu_grep', 'Grep', { pattern: 'gpu3|GPU.?3', path: 'd:\\NIPS2026' }),
      ],
    },
  ]

  expect(() => assertAnthropicToolAdjacency(messages)).toThrow(/has no following user tool_result message/)
})

it('flags next message that is not a pure tool_result user message', () => {
  const messages: LLMMessage[] = [
    {
      role: 'assistant',
      content: [
        toolUse('toolu_grep', 'Grep', { pattern: 'gpu3|GPU.?3', path: 'd:\\NIPS2026' }),
      ],
    },
    {
      role: 'user',
      content: [
        toolResult('toolu_grep', 'Grep', 'grep output'),
        { type: 'text', text: 'Additional instructions' },
      ],
    },
  ]

  expect(() => assertAnthropicToolAdjacency(messages)).toThrow(/contains non-tool_result block text/)
})

it('flags tool_result id mismatch against preceding tool_use ids', () => {
  const messages: LLMMessage[] = [
    {
      role: 'assistant',
      content: [
        toolUse('toolu_grep', 'Grep', { pattern: 'gpu3|GPU.?3', path: 'd:\\NIPS2026' }),
        toolUse('toolu_read', 'Read', { path: 'd:\\NIPS2026\\architecture-upgrade\\ARCHITECTURE_UPGRADE_PLAN.md' }),
      ],
    },
    {
      role: 'user',
      content: [
        toolResult('toolu_grep', 'Grep', 'grep output'),
        toolResult('toolu_other', 'Read', 'read output'),
      ],
    },
  ]

  expect(() => assertAnthropicToolAdjacency(messages)).toThrow()
})

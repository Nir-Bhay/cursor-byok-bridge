import type Anthropic from '@anthropic-ai/sdk'
import type { LLMMessage, LLMToolResultBlock } from '../handlers/llm/types'
import { expect, it } from 'vitest'
import { assertValidAnthropicToolUseContract } from '../handlers/llm/anthropicContract'
import { encodeAnthropicRequestMessages } from '../handlers/llm/conversationCodec'
import { anthropicStateStrategy } from '../handlers/llm/stateStrategy'
import { transformMessages } from '../handlers/llm/transformMessages'

it('accepts tool_result-first combined user message after tool_use', () => {
  const messages: Anthropic.MessageParam[] = [
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Let me check first.' },
        { type: 'tool_use', id: 'tool-1', name: 'Read', input: { path: 'a.md' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' },
        { type: 'text', text: 'continue' },
      ],
    },
  ]

  expect(() => assertValidAnthropicToolUseContract(messages)).not.toThrow()
})

it('rejects assistant text after tool_use', () => {
  const messages: Anthropic.MessageParam[] = [
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'tool-1', name: 'Read', input: { path: 'a.md' } },
        { type: 'text', text: 'This text should not appear after tool_use' },
      ],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }],
    },
  ]

  expect(() => assertValidAnthropicToolUseContract(messages)).toThrow(/contains text after tool_use/)
})

it('rejects non-tool_result content appearing before a required tool_result prefix', () => {
  const messages: Anthropic.MessageParam[] = [
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'tool-1', name: 'Read', input: { path: 'a.md' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Let me say something first' },
        { type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' },
      ],
    },
  ]

  expect(() => assertValidAnthropicToolUseContract(messages)).toThrow(/contains tool_result after non-tool_result content/)
})

it('rejects out-of-order tool_result prefix in next user message', () => {
  const messages: Anthropic.MessageParam[] = [
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'tool-A', name: 'Read', input: { path: 'a.md' } },
        { type: 'tool_use', id: 'tool-B', name: 'Grep', input: { path: '.' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tool-B', content: 'grep ok' },
        { type: 'tool_result', tool_use_id: 'tool-A', content: 'read ok' },
      ],
    },
  ]

  expect(() => assertValidAnthropicToolUseContract(messages)).toThrow(/tool_result order mismatch/)
})

it('accepts multiple tool_results followed by user text when the tool_result prefix matches tool_use order', () => {
  const messages: Anthropic.MessageParam[] = [
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Run two tools first.' },
        { type: 'tool_use', id: 'tool-A', name: 'Read', input: { path: 'a.md' } },
        { type: 'tool_use', id: 'tool-B', name: 'Grep', input: { path: '.' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tool-A', content: 'read ok' },
        { type: 'tool_result', tool_use_id: 'tool-B', content: 'grep ok' },
        { type: 'text', text: 'Continue analyzing these results' },
      ],
    },
  ]

  expect(() => assertValidAnthropicToolUseContract(messages)).not.toThrow()
})

it('anthropic state strategy keeps canonical tool messages in tool_use order, and anthropic compilation still satisfies contract', () => {
  const messages: LLMMessage[] = [
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Run two tools first.' },
        { type: 'tool_use', id: 'tool-A', name: 'Read', input: { path: 'a.md' } },
        { type: 'tool_use', id: 'tool-B', name: 'Grep', input: { path: '.' } },
      ],
    },
  ]
  const pending: LLMToolResultBlock[] = [
    anthropicStateStrategy.createToolResult({
      toolCallId: 'tool-B',
      toolName: 'Grep',
      content: 'grep ok',
      isError: false,
    }),
    anthropicStateStrategy.createToolResult({
      toolCallId: 'tool-A',
      toolName: 'Read',
      content: 'read ok',
      isError: false,
    }),
  ]

  anthropicStateStrategy.flushToolResults(messages, pending)

  expect(pending).toEqual([])
  expect(messages.slice(1)).toEqual([
    { role: 'tool', toolCallId: 'tool-A', toolName: 'Read', content: 'read ok' },
    { role: 'tool', toolCallId: 'tool-B', toolName: 'Grep', content: 'grep ok' },
  ])

  const compiled = transformMessages(messages, 'anthropic')
  const encoded = encodeAnthropicRequestMessages(compiled)
  expect(() => assertValidAnthropicToolUseContract(encoded.messages)).not.toThrow()
})

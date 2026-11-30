import type { LLMMessage } from '../handlers/llm/types'
import { describe, expect, it } from 'vitest'
import {
  normalizeToolCallIdForAnthropic,
  normalizeToolCallIdForOpenAIChat,
  normalizeToolCallIdForOpenAIResponses,
  repairConversationHistory,
  shortHash,
  transformMessages,
} from '../handlers/llm/transformMessages'

describe('shortHash', () => {
  it('produce deterministic results', () => {
    expect(shortHash('hello')).toBe(shortHash('hello'))
  })

  it('Different inputs produce different hashes', () => {
    expect(shortHash('hello')).not.toBe(shortHash('world'))
  })

  it('Output as short string', () => {
    const h = shortHash('a very long string that would be problematic as an ID')
    expect(h.length).toBeLessThan(20)
  })
})

describe('normalizeToolCallId', () => {
  it('anthropic: keep legal characters, truncate to 64', () => {
    expect(normalizeToolCallIdForAnthropic('toolu_abc123')).toBe('toolu_abc123')
    expect(normalizeToolCallIdForAnthropic('call|special+chars/here=now')).toBe('call_special_chars_here_now')
    const long = 'a'.repeat(100)
    expect(normalizeToolCallIdForAnthropic(long).length).toBe(64)
  })

  it('openAI Chat: Same as Anthropic rules', () => {
    expect(normalizeToolCallIdForOpenAIChat('toolu_abc')).toBe('toolu_abc')
    expect(normalizeToolCallIdForOpenAIChat('id|with|pipes')).toBe('id_with_pipes')
  })

  it('openAI Responses: normalized without pipe', () => {
    expect(normalizeToolCallIdForOpenAIResponses('toolu_abc')).toBe('toolu_abc')
  })

  it('openAI Responses: separate callId|itemId when pipe is included, itemId is hashed with fc_', () => {
    const result = normalizeToolCallIdForOpenAIResponses('call_123|item_very_long_id')
    expect(result).toContain('|')
    expect(result.split('|')[0]).toBe('call_123')
    expect(result.split('|')[1]).toMatch(/^fc_/)
  })
})

describe('transformMessages — ID normalization', () => {
  it('anthropic→OpenAI: tool_use ID is normalized', () => {
    const messages: LLMMessage[] = [
      { role: 'assistant', content: [
        { type: 'text', text: 'Let me read the file.' },
        { type: 'tool_use', id: 'toolu_abc123', name: 'Read', input: { path: '/foo' } },
      ] },
      { role: 'tool', toolCallId: 'toolu_abc123', content: 'file contents' },
    ]
    const result = transformMessages(messages, 'openai-responses')
    const assistant = result[0]
    const tool = result[1]
    const toolUse = (assistant.content as any[]).find((b: any) => b.type === 'tool_use')
    expect(toolUse.id).toBe('toolu_abc123') // Legal characters remain unchanged
    expect(tool.toolCallId).toBe('toolu_abc123')
  })

  it('openAI→Anthropic: Special character IDs are normalized', () => {
    const messages: LLMMessage[] = [
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'call_abc|fc_item+special=chars', name: 'Read', input: {} },
      ] },
      { role: 'tool', toolCallId: 'call_abc|fc_item+special=chars', content: 'ok' },
    ]
    const result = transformMessages(messages, 'anthropic')
    const toolUse = (result[0].content as any[]).find((b: any) => b.type === 'tool_use')
    const toolResultMessage = result[1]
    // Anthropic does not allow | + = characters

    expect(toolUse.id).not.toContain('|')
    expect(toolUse.id).not.toContain('+')
    expect(toolUse.id).not.toContain('=')
    // After Anthropic is compiled, the tool result is aggregated into a single user message.

    expect(toolResultMessage.role).toBe('user')
    expect((toolResultMessage.content as any[])[0].toolUseId).toBe(toolUse.id)
  })

  it('iD mapping is consistent between assistant and tool result', () => {
    const messages: LLMMessage[] = [
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'weird|id|with|pipes', name: 'Glob', input: {} },
        { type: 'tool_use', id: 'normal_id', name: 'Read', input: {} },
      ] },
      { role: 'tool', toolCallId: 'weird|id|with|pipes', content: 'result1' },
      { role: 'tool', toolCallId: 'normal_id', content: 'result2' },
    ]
    const result = transformMessages(messages, 'anthropic')
    const blocks = result[0].content as any[]
    const tu1 = blocks.find((b: any) => b.name === 'Glob')
    const tu2 = blocks.find((b: any) => b.name === 'Read')
    expect((result[1].content as any[])[0].toolUseId).toBe(tu1.id)
    expect((result[1].content as any[])[1].toolUseId).toBe(tu2.id)
  })
})

describe('transformMessages — Isolated tool call completion', () => {
  it('Isolated tool_use gets synthetic break result', () => {
    const messages: LLMMessage[] = [
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'call_1', name: 'Shell', input: { command: 'ls' } },
      ] },
      // There is no corresponding tool result — the conversation was interrupted

      { role: 'user', content: 'continue' },
    ]
    const result = transformMessages(messages, 'openai-responses')
    // The synthesized tool result should be inserted before user

    expect(result.length).toBe(3) // assistant + synthetic tool + user
    expect(result[1].role).toBe('tool')
    expect(result[1].toolCallId).toBe('call_1')
    // isError:false + boot text "do not retry" - prevent LLM from treating interruption as failure and retrying repeatedly

    expect(result[1].isError).toBe(false)
    expect(result[1].content).toMatch(/interrupted/i)
  })

  it('tool_use with result will not be completed repeatedly', () => {
    const messages: LLMMessage[] = [
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'call_1', name: 'Read', input: {} },
        { type: 'tool_use', id: 'call_2', name: 'Glob', input: {} },
      ] },
      { role: 'tool', toolCallId: 'call_1', content: 'file content' },
      { role: 'tool', toolCallId: 'call_2', content: 'glob result' },
    ]
    const result = transformMessages(messages, 'openai-chat')
    expect(result.length).toBe(3) // unchanged
    expect(result.filter(m => m.role === 'tool').length).toBe(2)
  })

  it('Partial missing: only complete the missing parts', () => {
    const messages: LLMMessage[] = [
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'call_1', name: 'Read', input: {} },
        { type: 'tool_use', id: 'call_2', name: 'Glob', input: {} },
      ] },
      { role: 'tool', toolCallId: 'call_1', content: 'ok' },
      // call_2 is missing

      { role: 'user', content: 'continue' },
    ]
    const result = transformMessages(messages, 'openai-responses')
    const toolResults = result.filter(m => m.role === 'tool')
    expect(toolResults.length).toBe(2) // call_1 real + call_2 synthetic
    const synthetic = toolResults.find(m => m.toolCallId === 'call_2')
    expect(synthetic).toBeDefined()
    // Synthetic interrupt result uses isError:false (see createSyntheticToolResult)

    expect(synthetic!.isError).toBe(false)
    expect(synthetic!.content).toMatch(/interrupted/i)
  })

  it('Multiple assistants in a row have orphan tool calls', () => {
    const messages: LLMMessage[] = [
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'call_a', name: 'Read', input: {} },
      ] },
      // call_a missing result

      { role: 'assistant', content: [
        { type: 'tool_use', id: 'call_b', name: 'Glob', input: {} },
      ] },
      // call_b is also missing

      { role: 'user', content: '?' },
    ]
    const result = transformMessages(messages, 'openai-chat')
    const toolResults = result.filter(m => m.role === 'tool')
    expect(toolResults.length).toBe(2) // Two synthesis
    expect(toolResults[0].toolCallId).toBe('call_a')
    expect(toolResults[1].toolCallId).toBe('call_b')
  })
})

describe('transformMessages — thinking downgrade', () => {
  it('openai-chat downgrades thinking to text', () => {
    const messages: LLMMessage[] = [
      { role: 'assistant', content: [
        { type: 'thinking', text: 'I should read the file.', signature: 'encrypted_sig_data' },
        { type: 'text', text: 'Let me check.' },
      ] },
    ]
    const result = transformMessages(messages, 'openai-chat')
    const blocks = result[0].content as any[]
    expect(blocks.every((b: any) => b.type === 'text')).toBe(true)
    expect(blocks[0].text).toBe('I should read the file.')
    expect(blocks[1].text).toBe('Let me check.')
  })

  it('openai-responses retains the thinking block with the same model', () => {
    const messages: LLMMessage[] = [
      { role: 'assistant', content: [
        { type: 'thinking', text: 'I should read the file.', signature: 'encrypted_sig_data', sourceModel: 'openai-responses:gpt-5.4' },
        { type: 'text', text: 'Let me check.' },
      ] },
    ]
    const result = transformMessages(messages, 'openai-responses', undefined, 'gpt-5.4')
    const blocks = result[0].content as any[]
    expect(blocks[0].type).toBe('thinking')
    expect(blocks[0].signature).toBe('encrypted_sig_data')
  })

  it('openai-responses Cross-model downgrade thinking', () => {
    const messages: LLMMessage[] = [
      { role: 'assistant', content: [
        { type: 'thinking', text: 'I should read the file.', signature: 'sig', sourceModel: 'anthropic:claude-4.6-sonnet' },
        { type: 'text', text: 'Let me check.' },
      ] },
    ]
    const result = transformMessages(messages, 'openai-responses', undefined, 'gpt-5.4')
    const blocks = result[0].content as any[]
    expect(blocks[0].type).toBe('text')
  })

  it('Empty thinking is reserved with model (DeepSeek requires empty reasoning_content to be returned)', () => {
    const messages: LLMMessage[] = [
      { role: 'assistant', content: [
        { type: 'thinking', text: '', sourceModel: 'anthropic:deepseek-v4-pro' },
        { type: 'text', text: 'Hello' },
      ] },
    ]
    const result = transformMessages(messages, 'anthropic', undefined, 'deepseek-v4-pro')
    const blocks = result[0].content as any[]
    expect(blocks.length).toBe(2)
    expect(blocks[0].type).toBe('thinking')
    expect(blocks[1].text).toBe('Hello')
  })

  it('Empty thinking cross-model downgrade to text', () => {
    const messages: LLMMessage[] = [
      { role: 'assistant', content: [
        { type: 'thinking', text: '', sourceModel: 'anthropic:deepseek-v4-pro' },
        { type: 'text', text: 'Hello' },
      ] },
    ]
    const result = transformMessages(messages, 'openai-chat', undefined, 'gpt-5.4')
    const blocks = result[0].content as any[]
    expect(blocks.length).toBe(1)
    expect(blocks[0].text).toBe('Hello')
  })

  it('anthropopic/gemini reserved thinking (with or without signature)', () => {
    const messages: LLMMessage[] = [
      { role: 'assistant', content: [
        { type: 'thinking', text: 'Reasoning here' },
        { type: 'text', text: 'Answer' },
      ] },
    ]
    const result = transformMessages(messages, 'anthropic')
    const blocks = result[0].content as any[]
    expect(blocks[0].type).toBe('thinking')
    expect(blocks[0].text).toBe('Reasoning here')
  })
})

describe('repairConversationHistory — legacy anthropic tool_result canonicalization', () => {
  it('Split user.tool_result[] into canonical tool messages and retain trailing user text', () => {
    const repaired = repairConversationHistory([
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call_a', name: 'Read', input: { path: 'a.ts' } },
          { type: 'tool_use', id: 'call_b', name: 'Grep', input: { path: '.', pattern: 'x' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', toolUseId: 'call_a', toolName: 'Read', content: 'read result' },
          { type: 'tool_result', toolUseId: 'call_b', toolName: 'Grep', content: 'grep result' },
          { type: 'text', text: 'continue' },
        ],
      },
    ])

    expect(repaired).toEqual([
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call_a', name: 'Read', input: { path: 'a.ts' } },
          { type: 'tool_use', id: 'call_b', name: 'Grep', input: { path: '.', pattern: 'x' } },
        ],
      },
      { role: 'tool', toolCallId: 'call_a', toolName: 'Read', content: 'read result' },
      { role: 'tool', toolCallId: 'call_b', toolName: 'Grep', content: 'grep result' },
      { role: 'user', content: [{ type: 'text', text: 'continue' }] },
    ])
  })
})

describe('transformMessages — Anthropic tool_result aggregate', () => {
  it.each(['openai-chat', 'openai-responses', 'gemini'] as const)(
    'When switching from %s / canonical tool role history to anthropic, it is aggregated into a single user tool_result message in tool_use order.',
    (_sourceProvider) => {
      const transformed = transformMessages([
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'call_A', name: 'Read', input: { path: 'a.ts' } },
            { type: 'tool_use', id: 'call_B', name: 'Grep', input: { path: '.', pattern: 'x' } },
          ],
        },
        { role: 'tool', toolCallId: 'call_B', toolName: 'Grep', content: 'grep result' },
        { role: 'tool', toolCallId: 'call_A', toolName: 'Read', content: 'read result' },
        { role: 'user', content: 'continue' },
      ], 'anthropic')

      expect(transformed).toEqual([
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'call_A', name: 'Read', input: { path: 'a.ts' } },
            { type: 'tool_use', id: 'call_B', name: 'Grep', input: { path: '.', pattern: 'x' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', toolUseId: 'call_A', toolName: 'Read', content: 'read result' },
            { type: 'tool_result', toolUseId: 'call_B', toolName: 'Grep', content: 'grep result' },
          ],
        },
        { role: 'user', content: 'continue' },
      ])
    },
  )
})

describe('transformMessages — complete scenario across providers', () => {
  it('anthropic conversation continuation OpenAI Responses', () => {
    const messages: LLMMessage[] = [
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: 'Read /tmp/test.txt' },
      // Anthropic model round 0

      { role: 'assistant', content: [
        { type: 'thinking', text: 'User wants to read a file.', signature: 'anthropic_sig', sourceModel: 'anthropic:claude-4.6-sonnet' },
        { type: 'tool_use', id: 'toolu_abc123def456', name: 'ReadFile', input: { path: '/tmp/test.txt' } },
      ] },
      { role: 'tool', toolCallId: 'toolu_abc123def456', content: 'Hello World' },
      // Anthropic Model Reply

      { role: 'assistant', content: [
        { type: 'text', text: 'The file contains: Hello World' },
      ] },
      // User switches to OpenAI to continue

      { role: 'user', content: 'Now write to it' },
    ]

    const result = transformMessages(messages, 'openai-responses', undefined, 'gpt-5.4')

    // system and user remain unchanged

    expect(result[0]).toEqual(messages[0])
    expect(result[1]).toEqual(messages[1])

    // Cross-provider (anthropic → openai-responses): thinking downgraded to text

    const assistantBlocks = result[2].content as any[]
    expect(assistantBlocks[0].type).toBe('text')
    expect(assistantBlocks[0].text).toBe('User wants to read a file.')

    // tool_use ID reserved (legal characters)

    const toolUse = assistantBlocks.find((b: any) => b.type === 'tool_use')
    expect(toolUse.id).toBe('toolu_abc123def456')

    // tool result ID synchronization

    expect(result[3].toolCallId).toBe('toolu_abc123def456')

    // Finally the user message is in the correct location

    expect(result[result.length - 1].role).toBe('user')
    expect(result[result.length - 1].content).toBe('Now write to it')

    // No isolated tool calls

    expect(result.filter(m => m.role === 'tool').length).toBe(1)
  })

  it('openAI conversation continuation Anthropic, with pipe separated IDs', () => {
    const messages: LLMMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'call_xyz|fc_item_long_id_here', name: 'Shell', input: { command: 'echo hi' } },
      ] },
      { role: 'tool', toolCallId: 'call_xyz|fc_item_long_id_here', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'Done!' }] },
      { role: 'user', content: 'thanks' },
    ]

    const result = transformMessages(messages, 'anthropic')

    // Anthropic does not allow pipe → ID to be normalized

    const toolUse = (result[1].content as any[]).find((b: any) => b.type === 'tool_use')
    expect(toolUse.id).not.toContain('|')
    expect((result[2].content as any[])[0].toolUseId).toBe(toolUse.id)
  })

  it('Historical tools that are not anthropic (such as ApplyPatch) will be downgraded when switching to anthropic.', () => {
    const result = transformMessages([
      { role: 'user', content: 'edit this file' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call_patch', name: 'ApplyPatch', input: { patch: '*** Update File: foo.ts\\n@@' } },
        ],
      },
      { role: 'tool', toolCallId: 'call_patch', toolName: 'ApplyPatch', content: 'patched ok' },
      { role: 'user', content: 'continue' },
    ], 'anthropic')

    expect(result).toEqual([
      { role: 'user', content: 'edit this file' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '[previous unsupported tool call: ApplyPatch] {"patch":"*** Update File: foo.ts\\\\n@@"}' },
        ],
      },
      { role: 'user', content: '[Prior tool result: ApplyPatch]\npatched ok' },
      { role: 'user', content: 'continue' },
    ])
  })

  it.each(['openai-chat', 'openai-responses', 'gemini'] as const)(
    'anthropic legacy user.tool_result should be expanded to canonical tool role messages when switching to %s instead of being lost.',
    (targetProvider) => {
      const result = transformMessages([
        { role: 'user', content: 'hello' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'call_1', name: 'Read', input: { path: 'a.ts' } },
            { type: 'tool_use', id: 'call_2', name: 'Grep', input: { path: '.', pattern: 'x' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', toolUseId: 'call_1', toolName: 'Read', content: 'read result' },
            { type: 'tool_result', toolUseId: 'call_2', toolName: 'Grep', content: 'grep result' },
            { type: 'text', text: 'continue' },
          ],
        },
      ], targetProvider)

      expect(result).toEqual([
        { role: 'user', content: 'hello' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'call_1', name: 'Read', input: { path: 'a.ts' } },
            { type: 'tool_use', id: 'call_2', name: 'Grep', input: { path: '.', pattern: 'x' } },
          ],
        },
        { role: 'tool', toolCallId: 'call_1', toolName: 'Read', content: 'read result' },
        { role: 'tool', toolCallId: 'call_2', toolName: 'Grep', content: 'grep result' },
        { role: 'user', content: [{ type: 'text', text: 'continue' }] },
      ])
    },
  )
})

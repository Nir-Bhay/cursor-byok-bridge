import type { LLMMessage } from '../handlers/llm/types'
import { describe, expect, it } from 'vitest'
import { formatMessageForSummary } from '../handlers/agent/compactionStrategy'
import { buildMcpToolResultText } from '../handlers/agent/toolkit/results/mcpToolResults'

/**
 * Two things related to the large output of MCP:

 *
 * 1. Overwrite rendering - the client (cursor-agent-exec) responds when the MCP tool exceeds 40000 bytes

 *    Write to {projectDir}/agent-tools/{uuid}.txt, leave text blank and change it

 *    output_location return. If the server only reads text, it will get an empty string, and LLM will only see

 *    "MCP tool completed successfully."。
 *
 * 2. Summary protection - GetDynamicTools returns the tool schema, and the accuracy is lost after being compressed into natural language.

 *    LLM will "remember" checking these tools and adjust them with the fabricated parameters.

 */

function textItem(text: string, outputLocation?: Record<string, unknown>) {
  return { content: { case: 'text', value: { text, ...(outputLocation ? { outputLocation } : {}) } } }
}

describe('Overflow output rendering', () => {
  it('When text is empty but outputLocation is present, the path and size of the rendering file are', () => {
    const out = buildMcpToolResultText('mcpToolCall', 'success', {
      content: [textItem('', { filePath: '/proj/agent-tools/abc.txt', sizeBytes: 51200, lineCount: 1200 })],
    })
    expect(out).toContain('Content written to file: /proj/agent-tools/abc.txt')
    expect(out).toContain('50.0 KB')
    expect(out).toContain('1200 lines')
    // It must not degenerate into "success but no output"

    expect(out).not.toContain('MCP tool completed successfully.')
  })

  it('Less than 1024 bytes are displayed in bytes (aligned client formatting)', () => {
    const out = buildMcpToolResultText('mcpToolCall', 'success', {
      content: [textItem('', { filePath: '/p/a.txt', sizeBytes: 512, lineCount: 3 })],
    })
    expect(out).toContain('Size: 512 bytes, 3 lines')
  })

  it('Text is used first when there is content and is not affected by outputLocation.', () => {
    const out = buildMcpToolResultText('mcpToolCall', 'success', {
      content: [textItem('actual inline output', { filePath: '/p/a.txt', sizeBytes: 10, lineCount: 1 })],
    })
    expect(out).toBe('actual inline output')
  })

  it('Mixed content: both inline and overflow items are preserved', () => {
    const out = buildMcpToolResultText('mcpToolCall', 'success', {
      content: [
        textItem('first part'),
        textItem('', { filePath: '/p/b.txt', sizeBytes: 2048, lineCount: 40 }),
      ],
    })
    expect(out).toContain('first part')
    expect(out).toContain('/p/b.txt')
    expect(out).toContain('2.0 KB')
  })

  it('Half copy will not be output when outputLocation is missing filePath', () => {
    const out = buildMcpToolResultText('mcpToolCall', 'success', {
      content: [textItem('', { sizeBytes: 100, lineCount: 2 })],
    })
    expect(out).toBe('MCP tool completed successfully.')
  })
})

describe('Protect MCP schema when summarizing', () => {
  const SCHEMA_JSON = JSON.stringify({ mode: 'namespace', tools: [{ tool: 'decompile', inputSchema: {} }] })

  it('anthropic form: GetDynamicTools results replaced with placeholders', () => {
    const msg: LLMMessage = {
      role: 'user',
      content: [{ type: 'tool_result', toolUseId: 't1', toolName: 'GetDynamicTools', content: SCHEMA_JSON }],
    }
    const out = formatMessageForSummary(msg)
    expect(out).toContain('omitted from summary')
    expect(out).toContain('call GetDynamicTools again')
    expect(out).not.toContain('inputSchema')
  })

  it('openai mode: role=tool message is also replaced', () => {
    const msg: LLMMessage = {
      role: 'tool',
      content: SCHEMA_JSON,
      toolCallId: 't1',
      toolName: 'GetDynamicTools',
    }
    const out = formatMessageForSummary(msg)
    expect(out).toContain('omitted from summary')
    expect(out).not.toContain('inputSchema')
  })

  it('The results of other tools are entered into the summary as is', () => {
    const msg: LLMMessage = {
      role: 'user',
      content: [{ type: 'tool_result', toolUseId: 't1', toolName: 'Shell', content: 'build succeeded' }],
    }
    expect(formatMessageForSummary(msg)).toContain('build succeeded')
  })

  it('The output format of non-GetDynamicTools in openai mode remains unchanged', () => {
    const msg: LLMMessage = { role: 'tool', content: 'shell output', toolCallId: 't1', toolName: 'Shell' }
    const out = formatMessageForSummary(msg)
    expect(out).toContain('shell output')
    // Not prefixed with [tool result] - maintain existing behavior and avoid affecting the summary of all historical sessions

    expect(out).not.toContain('[tool result]')
  })
})

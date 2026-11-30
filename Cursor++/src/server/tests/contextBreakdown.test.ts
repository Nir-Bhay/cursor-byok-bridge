import type { LLMMessage, LLMTool } from '../handlers/llm/types'
import { describe, expect, it } from 'vitest'
import { buildContextBreakdown } from '../handlers/agent/conversationRuntime'
import { ContextTokenTracker } from '../handlers/agent/tokenCounter'

/**
 * Tools/mcp classification boundaries for Context breakdown.

 *
 * Classification is based on **source** rather than nature:

 *   tools — built-in tools (including GetDynamicTools / CallDynamicTool two meta tools)

 *   mcp — Everything from MCP (dynamic_tools section, mcp_instructions section,

 *           Discovery results of MCP schema and GetDynamicTools in legacy flat table)

 *
 * In this way, the caliber of "how many contexts MCP has eaten" will be the same in both legacy and dynamic modes.

 */

function tokensOf(categories: Array<{ id: string, estimatedTokens: number }>, id: string): number {
  return categories.find(c => c.id === id)?.estimatedTokens ?? 0
}

const BUILTIN: LLMTool = {
  name: 'Shell',
  description: 'Run a shell command.',
  inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
}
const MCP_TOOL: LLMTool = {
  name: 'user-ida-pro-mcp-decompile',
  description: 'Decompile a function. '.repeat(20),
  inputSchema: { type: 'object', properties: { address: { type: 'string' } } },
}
const LIST_MCP_RESOURCES: LLMTool = {
  name: 'ListMcpResources',
  description: 'List resources exposed by configured MCP servers.',
  inputSchema: { type: 'object', properties: { server: { type: 'string' } } },
}

it('uses the official label for the mcp breakdown category', () => {
  const tracker = new ContextTokenTracker()
  tracker.add('mcp', 1)

  expect(tracker.toBreakdownCategories()).toMatchObject([{
    id: 'mcp',
    label: 'MCP & dynamic tools',
  }])
})

describe('legacy mode (MCP tools into flat requestTools)', () => {
  it('MCP tools schema in flat table counts as mcp instead of tools', () => {
    const withMcp = buildContextBreakdown({
      systemContent: 'You are an assistant.',
      preambleUserContent: '',
      requestMessages: [],
      requestTools: [BUILTIN, MCP_TOOL],
      mcpToolNames: new Set([MCP_TOOL.name]),
    })
    const withoutMcp = buildContextBreakdown({
      systemContent: 'You are an assistant.',
      preambleUserContent: '',
      requestMessages: [],
      requestTools: [BUILTIN],
      mcpToolNames: new Set<string>(),
    })

    // After adding an MCP tool, the tools category should not change, and all increments fall within mcp

    expect(tokensOf(withMcp, 'tools')).toBe(tokensOf(withoutMcp, 'tools'))
    expect(tokensOf(withMcp, 'mcp')).toBeGreaterThan(0)
    expect(tokensOf(withoutMcp, 'mcp')).toBe(0)
  })

  it('Include ListMcpResources as a built-in resource discovery tool in Tool definitions', () => {
    const categories = buildContextBreakdown({
      systemContent: 'x',
      preambleUserContent: '',
      requestMessages: [],
      requestTools: [LIST_MCP_RESOURCES],
      mcpToolNames: new Set<string>(),
    })
    expect(tokensOf(categories, 'tools')).toBeGreaterThan(0)
    expect(tokensOf(categories, 'mcp')).toBe(0)
  })

  it('An empty MCP set will not generate "[]" tokens out of thin air.', () => {
    const c = buildContextBreakdown({
      systemContent: 'x',
      preambleUserContent: '',
      requestMessages: [],
      requestTools: [BUILTIN],
      mcpToolNames: new Set<string>(),
    })
    expect(tokensOf(c, 'mcp')).toBe(0)
  })
})

describe('dynamic mode (discovery results enter conversation history)', () => {
  const DISCOVERY = JSON.stringify({
    mode: 'namespace',
    namespace: 'user-ida-pro-mcp',
    namespaceStatus: 'ready',
    tools: Array.from({ length: 20 }, (_, i) => ({
      tool: `tool_${i}`,
      description: 'Some description here.',
      inputSchema: { type: 'object', properties: { a: { type: 'string' } } },
    })),
  })

  const base = {
    systemContent: 'You are an assistant.',
    preambleUserContent: '',
    requestTools: [BUILTIN],
    mcpToolNames: new Set<string>(),
  }

  it('anthropic form: tool_result block is included (the whole block was missed)', () => {
    const c = buildContextBreakdown({
      ...base,
      requestMessages: [{
        role: 'user',
        content: [{ type: 'tool_result', toolUseId: 't1', toolName: 'GetDynamicTools', content: DISCOVERY }],
      }] as LLMMessage[],
    })
    expect(tokensOf(c, 'mcp')).toBeGreaterThan(100)
  })

  it('openai form: role=tool messages are included in the same category, consistent with the anthropopic caliber', () => {
    const anthropic = buildContextBreakdown({
      ...base,
      requestMessages: [{
        role: 'user',
        content: [{ type: 'tool_result', toolUseId: 't1', toolName: 'GetDynamicTools', content: DISCOVERY }],
      }] as LLMMessage[],
    })
    const openai = buildContextBreakdown({
      ...base,
      requestMessages: [{
        role: 'tool',
        content: DISCOVERY,
        toolCallId: 't1',
        toolName: 'GetDynamicTools',
      }] as LLMMessage[],
    })
    expect(tokensOf(openai, 'mcp')).toBe(tokensOf(anthropic, 'mcp'))
  })

  it('Non-MCP tool results belong to conversation and do not pollute mcp', () => {
    const c = buildContextBreakdown({
      ...base,
      requestMessages: [{
        role: 'tool',
        content: 'shell output here',
        toolCallId: 't1',
        toolName: 'Shell',
      }] as LLMMessage[],
    })
    expect(tokensOf(c, 'mcp')).toBe(0)
    expect(tokensOf(c, 'conversation')).toBeGreaterThan(0)
  })

  it('openai form tool results are not counted twice', () => {
    const c = buildContextBreakdown({
      ...base,
      requestMessages: [{
        role: 'tool',
        content: 'A'.repeat(400),
        toolCallId: 't1',
        toolName: 'Shell',
      }] as LLMMessage[],
    })
    const once = buildContextBreakdown({ ...base, requestMessages: [] })
    // 400 'A's are about 50 tokens; if repeated counting will be doubled

    const delta = tokensOf(c, 'conversation') - tokensOf(once, 'conversation')
    expect(delta).toBeGreaterThan(20)
    expect(delta).toBeLessThan(120)
  })
})

describe('<dynamic_tools> section', () => {
  it('Included in mcp and not left in system_prompt', () => {
    const section = '\n<dynamic_tools>\nYou have access to tools through dynamic namespaces.\n</dynamic_tools>'
    const withSection = buildContextBreakdown({
      systemContent: `You are an assistant.${section}`,
      preambleUserContent: '',
      requestMessages: [],
      requestTools: [],
      mcpToolNames: new Set<string>(),
    })
    const withoutSection = buildContextBreakdown({
      systemContent: 'You are an assistant.',
      preambleUserContent: '',
      requestMessages: [],
      requestTools: [],
      mcpToolNames: new Set<string>(),
    })
    expect(tokensOf(withSection, 'mcp')).toBeGreaterThan(0)
    // Paragraphs are stripped, system_prompt should not grow as a result

    expect(tokensOf(withSection, 'system_prompt')).toBe(tokensOf(withoutSection, 'system_prompt'))
  })
})

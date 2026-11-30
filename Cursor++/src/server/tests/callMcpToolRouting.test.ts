import type { AgentServerMessage } from '../gen/agent_v1_pb'
import { describe, expect, it } from 'vitest'
import { mergeMcpStateIntoRoutingTable } from '../handlers/agent/mcpState'
import { buildToolArgs } from '../handlers/agent/toolBuilders'
import { launchTaskTool } from '../handlers/agent/toolRuntime'
import { mapPartialToolName, mapToolName, parseFlatMcpToolName, resolveExecutionToolName, resolveToolCall } from '../handlers/agent/tools'
import { getProviderToolCatalog } from '../handlers/llm/toolCatalog'

/**
 * CallDynamicTool routing in dynamic namespace mode.

 *
 * Starting from Cursor 3.15.6, third-party MCP tools are no longer registered as LLM tools one by one, but are included in the namespace.

 * LLM first uses GetDynamicTools to get the schema, and then uses CallDynamicTool{namespace,toolName,arguments}

 * call. See analysis/mcp-dynamic-tools.md.

 */

const AVAILABLE = [
  {
    name: 'user-ida-pro-mcp-decompile',
    providerIdentifier: 'ida-pro-mcp',
    toolName: 'decompile',
    serverIdentifier: 'user-ida-pro-mcp',
  },
]

it('routes CallDynamicTool to mcpToolCall, mapping official arg names', () => {
  const { cursorToolType, sanitizedInput } = resolveToolCall(
    'CallDynamicTool',
    { namespace: 'user-ida-pro-mcp', toolName: 'decompile', arguments: { addr: '0x401000' } },
    AVAILABLE,
  )

  expect(cursorToolType).toBe('mcpToolCall')
  expect(sanitizedInput.toolName).toBe('decompile')
  expect(sanitizedInput.serverIdentifier).toBe('user-ida-pro-mcp')
  expect(sanitizedInput.providerIdentifier).toBe('ida-pro-mcp')
  expect(sanitizedInput.args).toEqual({ addr: '0x401000' })
  expect(sanitizedInput.name).toBe('user-ida-pro-mcp-decompile')
})

it('routes reserved cursor namespace back to the native tool identity', () => {
  const resolved = resolveToolCall(
    'CallDynamicTool',
    { namespace: 'cursor', toolName: 'TodoWrite', arguments: { todos: [] } },
    AVAILABLE,
    [{ tool: 'TodoWrite' }],
  )
  expect(resolved.cursorToolType).toBe('updateTodosToolCall')
  expect(resolved.effectiveToolName).toBe('TodoWrite')
  expect(resolved.sanitizedInput).toEqual({ todos: [] })
  expect(resolved.resolutionError).toBeUndefined()
})

it('rejects non-object arguments before entering a native cursor lifecycle', () => {
  const resolved = resolveToolCall(
    'CallDynamicTool',
    { namespace: 'cursor', toolName: 'TodoWrite', arguments: [] },
    AVAILABLE,
    [{ tool: 'TodoWrite' }],
  )
  expect(resolved.resolutionError).toContain('JSON object')
})

it('rejects cursor tools that were not advertised by the dynamic registry', () => {
  const resolved = resolveToolCall(
    'CallDynamicTool',
    { namespace: 'cursor', toolName: 'UnknownNative', arguments: {} },
    AVAILABLE,
    [{ tool: 'TodoWrite' }],
  )
  expect(resolved.resolutionError).toContain('UnknownNative')
  expect(resolved.cursorToolType).toBe('mcpToolCall')
})

it('accepts the server display name as well as the identifier', () => {
  const { sanitizedInput } = resolveToolCall(
    'CallDynamicTool',
    { namespace: 'ida-pro-mcp', toolName: 'decompile', arguments: {} },
    AVAILABLE,
  )
  expect(sanitizedInput.serverIdentifier).toBe('user-ida-pro-mcp')
  expect(sanitizedInput.providerIdentifier).toBe('ida-pro-mcp')
})

it('still accepts the legacy CallMcpTool name and server param', () => {
  // When upgrading mid-session, LLM may still make calls based on the old vocabulary - no mismatch

  const { cursorToolType, sanitizedInput } = resolveToolCall(
    'CallMcpTool',
    { server: 'user-ida-pro-mcp', toolName: 'decompile', arguments: { addr: '0x1' } },
    AVAILABLE,
  )
  expect(cursorToolType).toBe('mcpToolCall')
  expect(sanitizedInput.serverIdentifier).toBe('user-ida-pro-mcp')
  expect(sanitizedInput.args).toEqual({ addr: '0x1' })
})

it('still forwards the call when the tool is absent from the routing table', () => {
  // The client callTool is based on toolName, and serverIdentifier is just a filter - it would rather be

  // The client reports tool-not-found, and do not swallow the call silently here.

  const { cursorToolType, sanitizedInput } = resolveToolCall(
    'CallDynamicTool',
    { namespace: 'other-server', toolName: 'unknown_tool', arguments: { a: 1 } },
    AVAILABLE,
  )
  expect(cursorToolType).toBe('mcpToolCall')
  expect(sanitizedInput.toolName).toBe('unknown_tool')
  expect(sanitizedInput.serverIdentifier).toBe('other-server')
  expect(sanitizedInput.args).toEqual({ a: 1 })
})

it('keeps per-tool routing working when tools are registered individually (legacy)', () => {
  const { cursorToolType, sanitizedInput } = resolveToolCall(
    'user-ida-pro-mcp-decompile',
    { addr: '0x401000' },
    AVAILABLE,
  )
  expect(cursorToolType).toBe('mcpToolCall')
  expect(sanitizedInput.toolName).toBe('decompile')
  expect(sanitizedInput.serverIdentifier).toBe('user-ida-pro-mcp')
})

it('maps GetDynamicTools onto the discovery tool call', () => {
  const { cursorToolType, sanitizedInput } = resolveToolCall(
    'GetDynamicTools',
    { namespace: 'user-ida-pro-mcp', toolName: 'decompile' },
    AVAILABLE,
  )
  expect(cursorToolType).toBe('getMcpToolsToolCall')
  // This tool is self-executed on the server side, and the input is transparently passed to the rendering layer as it is.

  expect(sanitizedInput.namespace).toBe('user-ida-pro-mcp')
})

it('exposes both dynamic-tool metas in every provider prompt vocabulary', () => {
  // In the past, only the openai vocabulary included the MCP calling tool, which resulted in the anthropopic/gemini session being able to read the descriptor but not being able to call it.

  for (const provider of ['anthropic', 'openai-chat', 'openai-responses', 'gemini'] as const) {
    const vocab = getProviderToolCatalog(provider).promptVocabulary
    expect(vocab, `${provider} vocabulary`).toContain('CallDynamicTool')
    expect(vocab, `${provider} vocabulary`).toContain('GetDynamicTools')
  }
})

describe('defensive flat MCP routing', () => {
  it('maps mcp__server__tool onto a typed MCP call and preserves __ inside tool names', () => {
    expect(parseFlatMcpToolName('mcp__srv__tool__part')).toEqual({
      server: 'srv',
      toolName: 'tool__part',
    })
    expect(mapToolName('mcp__srv__tool')).toBe('mcpToolCall')

    const { cursorToolType, sanitizedInput } = resolveToolCall(
      'mcp__ida-pro-mcp__decompile',
      { address: '0x401000' },
      AVAILABLE,
    )
    expect(cursorToolType).toBe('mcpToolCall')
    expect(sanitizedInput.serverIdentifier).toBe('user-ida-pro-mcp')
    expect(sanitizedInput.toolName).toBe('decompile')
    expect(sanitizedInput.args).toEqual({ address: '0x401000' })

    const args = buildToolArgs('mcp__ida-pro-mcp__decompile', sanitizedInput, 'call-flat')
    expect(args.serverIdentifier).toBe('user-ida-pro-mcp')
    expect(args.toolCallId).toBe('call-flat')
  })

  it('keeps malformed or differently-cased names untouched', () => {
    expect(parseFlatMcpToolName('mcp__only-server')).toBeNull()
    expect(mapToolName('MCP__srv__tool')).toBe('MCP__srv__tool')
  })
})

/**
 * The identity of the native tool under the cursor namespace must run through the three stages of "announcement → distribution → execution".

 *
 * Clients are dispatched to independent handlers according to toolCall.tool.case. where editToolCall /

 * updateTodosToolCall / shellToolCall / createPlanToolCall / taskToolCall /
 * askQuestionToolCall has six specialToolHandlers, only when hitting a bubble

 * setBubbleData(status/params/toolCall) without writing toolCallType ——

 * The type is permanently determined by the frame in which the bubble is created (consistent with 3.15.6 / 3.16.29 / 3.17.19).

 *
 * Therefore, if you use the wrong name in any paragraph, you cannot change it back later:

 *   The trailer frame is guessed as mcpToolCall → Task is always rendered as MCP diamond icon

 *   Diversion is judged according to tc.name → Task falls into the serial path, and concurrent startup and subagent model analysis are lost.

 */
describe('The native tool identity of the cursor namespace', () => {
  it('No preview frame is sent to CallDynamicTool - the parameters have not arrived at this moment and the type cannot be determined', () => {
    for (const alias of ['CallDynamicTool', 'call_dynamic_tool', 'CallMcpTool', 'call_mcp_tool'])
      expect(mapPartialToolName(alias), alias).toBeNull()
  })

  it('Type-determined tools send teaser frames', () => {
    // The cursorToolType of GetDynamicTools is fixed and there is no ambiguity

    expect(mapPartialToolName('GetDynamicTools')).toBe('getMcpToolsToolCall')
    expect(mapPartialToolName('Task')).toBe('taskToolCall')
    expect(mapPartialToolName('user-ida-pro-mcp-decompile')).toBe('mcpToolCall')
  })

  it('Unpack the real tool name on the execution side', () => {
    expect(resolveExecutionToolName(
      'CallDynamicTool',
      { namespace: 'cursor', toolName: 'Task', arguments: { prompt: 'go' } },
      [{ tool: 'Task' }],
    )).toBe('Task')
  })

  it('Unregistered/Illegal parameter/Non-cursor namespace will not be unpacked', () => {
    // Do not unpack = hand it to resolveToolCall and send resolutionError back to LLM,

    // Instead of silently starting it as a native tool at the branch point

    expect(resolveExecutionToolName(
      'CallDynamicTool',
      { namespace: 'cursor', toolName: 'Task', arguments: {} },
      [{ tool: 'TodoWrite' }],
    )).toBe('CallDynamicTool')
    expect(resolveExecutionToolName(
      'CallDynamicTool',
      { namespace: 'cursor', toolName: 'Task', arguments: [] },
      [{ tool: 'Task' }],
    )).toBe('CallDynamicTool')
    expect(resolveExecutionToolName(
      'CallDynamicTool',
      { namespace: 'user-ida-pro-mcp', toolName: 'decompile', arguments: {} },
      [{ tool: 'Task' }],
    )).toBe('CallDynamicTool')
    expect(resolveExecutionToolName('Shell', { command: 'ls' }, [{ tool: 'Task' }])).toBe('Shell')
  })

  it('The diversion criterion and execution criterion must not drift', () => {
    // If resolveExecutionToolName (diversion) and resolveToolCall (execution) give different answers,

    // There will be a contradictory state such as "distribution as MCP and execution as Task".

    const cases: Array<[Record<string, unknown>, Array<{ tool: string }>]> = [
      [{ namespace: 'cursor', toolName: 'Task', arguments: {} }, [{ tool: 'Task' }]],
      [{ namespace: 'cursor', toolName: 'Task', arguments: {} }, []],
      [{ namespace: 'cursor', toolName: 'TodoWrite', arguments: { todos: [] } }, [{ tool: 'TodoWrite' }]],
      [{ namespace: 'cursor', toolName: 'Task', arguments: 'oops' }, [{ tool: 'Task' }]],
      [{ namespace: 'user-ida-pro-mcp', toolName: 'decompile', arguments: {} }, [{ tool: 'Task' }]],
    ]
    for (const [input, registry] of cases) {
      const resolved = resolveToolCall('CallDynamicTool', input, AVAILABLE, registry)
      expect(resolveExecutionToolName('CallDynamicTool', input, registry), JSON.stringify(input))
        .toBe(resolved.effectiveToolName ?? 'CallDynamicTool')
    }
  })

  it('Tasks started by CallDynamicTool use the subagent channel instead of mcpArgs.', async () => {
    const frames: AgentServerMessage[] = []
    const iterator = launchTaskTool({
      toolCall: {
        callId: 'call-task-1',
        name: 'CallDynamicTool',
        input: {
          namespace: 'cursor',
          toolName: 'Task',
          arguments: { description: 'probe', prompt: 'look around', subagent_type: 'explore' },
        },
      },
      availableMcpTools: AVAILABLE,
      conversationId: 'conv-1',
      currentModelId: 'test-model',
      round: 0,
      allocateExecMessageId: () => 1,
      cursorDynamicTools: [{ tool: 'Task' }],
    })
    let result = await iterator.next()
    while (!result.done) {
      frames.push(result.value)
      result = await iterator.next()
    }

    expect(result.value?.cursorToolType).toBe('taskToolCall')

    // The frame's case is determined by cursorToolType / hard-coded kind and is not affected by the tool name -

    // What tc.name really determines is which builder args is filled with. Was built with tc.name,

    // So I went to the builder of McpArgs, and all the proto fields did not match:

    // taskToolCall cannot get description/prompt, subagentArgs cannot get prompt/subagentType.

    const started = frames.find(frame => frame.message.case === 'interactionUpdate')
    if (started?.message.case !== 'interactionUpdate')
      throw new Error('expected toolCallStarted frame')
    if (started.message.value.message.case !== 'toolCallStarted')
      throw new Error('expected toolCallStarted frame')
    const startedTool = started.message.value.message.value.toolCall?.tool
    expect(startedTool?.case).toBe('taskToolCall')
    expect((startedTool?.value as any)?.args).toMatchObject({
      description: 'probe',
      prompt: 'look around',
    })

    const execFrame = frames.find(frame => frame.message.case === 'execServerMessage')
    if (execFrame?.message.case !== 'execServerMessage')
      throw new Error('expected exec frame')
    expect(execFrame.message.value.message.case).toBe('subagentArgs')
    expect(execFrame.message.value.message.value).toMatchObject({
      prompt: 'look around',
      subagentType: 'explore',
    })
  })
})

it('discovery synchronizes and upgrades the authoritative routing table', () => {
  const routingTable = [{
    name: 'user-ida-pro-mcp-decompile',
    description: '',
    inputSchema: { type: 'object' },
    providerIdentifier: 'ida-pro-mcp',
    toolName: 'decompile',
    serverIdentifier: 'user-ida-pro-mcp',
  }]
  const merged = mergeMcpStateIntoRoutingTable(routingTable, [{
    serverName: 'ida-pro-mcp',
    serverIdentifier: 'user-ida-pro-mcp',
    status: 'connected',
    tools: [
      {
        name: 'user-ida-pro-mcp-decompile',
        providerIdentifier: 'ida-pro-mcp',
        toolName: 'decompile',
        description: 'Full decompile description.',
        inputSchema: { type: 'object', required: ['address'] },
      },
      {
        name: 'user-ida-pro-mcp-xrefs',
        providerIdentifier: 'ida-pro-mcp',
        toolName: 'xrefs',
        description: 'Find references.',
        inputSchema: { type: 'object' },
      },
    ],
  }])

  expect(merged).toEqual({ added: 1, updated: 1 })
  expect(routingTable).toHaveLength(2)
  expect(routingTable[0].description).toBe('Full decompile description.')
  expect(routingTable[0].inputSchema).toEqual({ type: 'object', required: ['address'] })
  expect(routingTable[1].toolName).toBe('xrefs')
})

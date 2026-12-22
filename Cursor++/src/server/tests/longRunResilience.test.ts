import type { ProvidersConfig } from '../data/defaults'
import type { LLMMessage, LLMStreamEvent, LLMToolResultBlock } from '../handlers/llm/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setProvidersForTests } from '../config/providersStore'
import { handleConversationRun } from '../handlers/agent/conversationRuntime'
import { finalizeExecTool } from '../handlers/agent/execRuntime'
import { parseRunRequest } from '../handlers/agent/protocol'
import {
  ackKvSetBlobFromClientMessage,
  createEphemeralSession,
  pushSessionMessage,
  trackPendingKvSetBlob,
  waitForPendingKvAcks,
} from '../handlers/agent/session'
import {
  mapPartialToolName,
  parseDynamicInvoke,
  resolveToolCall,
} from '../handlers/agent/tools'
import {
  AgentRunAbortedError,
  ExecToolClientError,
  iterateWithHeartbeat,
  waitForExecClientMessageWithHeartbeat,
} from '../handlers/agent/wait'
import { makeProviderError } from '../handlers/errors'
import { resolveProviderRuntime } from '../handlers/llm'
import { OpenAIChatProvider } from '../handlers/llm/openai-chat'
import { anthropicStateStrategy } from '../handlers/llm/stateStrategy'
import { stubModel } from './doubles'
import { frameKind, useTempAgentDatabase } from './helpers'

const TEST_PROVIDERS: ProvidersConfig = {
  $schemaVersion: 1,
  providers: [{
    id: 'resilience-provider',
    name: 'Resilience Anthropic',
    type: 'anthropic',
    baseUrl: '',
    auth: { kind: 'apiKey', value: 'test-key' },
    models: [
      { id: 'res-capped', apiModel: 'res-capped', displayName: 'Capped 131K', thinking: false, contextTokenLimit: 131_072 },
      { id: 'res-unset', apiModel: 'res-unset', displayName: 'Unset 0', thinking: false, contextTokenLimit: 0 },
    ],
  }],
}

useTempAgentDatabase()

beforeEach(() => {
  setProvidersForTests(TEST_PROVIDERS)
})

function createRoundContext() {
  const pendingToolResults: LLMToolResultBlock[] = []
  return {
    pendingToolResults,
    createToolResult: anthropicStateStrategy.createToolResult.bind(anthropicStateStrategy),
    recordToolResult(messages: LLMMessage[], result: LLMToolResultBlock) {
      anthropicStateStrategy.addToolResult(messages, pendingToolResults, result)
    },
  }
}

describe('execClientControlMessage.throw error classification & tool recovery', () => {
  it('throws ExecToolClientError (not AgentRunAbortedError) for MCP Unauthorized and deadline_exceeded errors', async () => {
    for (const errText of [
      'Unauthorized',
      '[deadline_exceeded] Agent Execution Timed Out',
      '[deadline_exceeded] Workspace Disconnected',
    ]) {
      const session = createEphemeralSession(`exec-non-abort-${Math.random()}`)
      pushSessionMessage(session, {
        execClientControlMessage: {
          throw: {
            id: 41,
            error: errText,
            stackTrace: `Error: ${errText}\n  at callTool`,
          },
        },
      })

      const it = waitForExecClientMessageWithHeartbeat(session, 41, null, 5)
      let caught: unknown
      try {
        let step = await it.next()
        while (!step.done)
          step = await it.next()
      }
      catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(ExecToolClientError)
      expect(caught).not.toBeInstanceOf(AgentRunAbortedError)
      expect((caught as Error).message).toBe(errText)
    }
  })

  it('finalizeExecTool converts MCP Unauthorized throw into toolCallCompleted error with re-auth guidance', async () => {
    const session = createEphemeralSession('exec-mcp-unauth')
    pushSessionMessage(session, {
      execClientControlMessage: {
        throw: {
          id: 55,
          error: 'Unauthorized',
          stackTrace: 'Error: Unauthorized',
        },
      },
    })

    const messages: LLMMessage[] = []
    const roundContext = createRoundContext()
    const frames: any[] = []
    for await (const frame of finalizeExecTool({
      session,
      toolName: 'CallDynamicTool',
      callId: 'call-mcp-unauth',
      cursorToolType: 'mcpToolCall',
      execMessageId: 55,
      modelCallId: 'model-mcp-unauth',
      startedArgs: {
        name: 'project-0-Samyoj-aws-mcp-run_script',
        args: { code: 'print(1)' },
        providerIdentifier: 'project-0-Samyoj-aws-mcp',
        toolName: 'run_script',
        serverIdentifier: 'project-0-Samyoj-aws-mcp',
      },
      input: {
        name: 'project-0-Samyoj-aws-mcp-run_script',
        args: { code: 'print(1)' },
        providerIdentifier: 'project-0-Samyoj-aws-mcp',
        toolName: 'run_script',
        serverIdentifier: 'project-0-Samyoj-aws-mcp',
      },
      roundContext,
      messages,
    })) {
      frames.push(frame)
    }

    expect(frames.some(f => frameKind(f) === 'toolCallCompleted')).toBe(true)
    expect(roundContext.pendingToolResults).toHaveLength(1)
    expect(roundContext.pendingToolResults[0]!.isError).toBe(true)
    expect(roundContext.pendingToolResults[0]!.content).toMatch(/Unauthorized/i)
    expect(roundContext.pendingToolResults[0]!.content).toMatch(/Cursor Settings -> Tools & MCP/i)
  })

  it('finalizeExecTool converts mid-stream shell timeout throw into shell failure while keeping partial stdout', async () => {
    const session = createEphemeralSession('exec-shell-timeout')
    pushSessionMessage(session, {
      execClientMessage: {
        id: 61,
        shellStream: { stdout: { data: 'partial output\n' } },
      },
    })
    pushSessionMessage(session, {
      execClientControlMessage: {
        throw: {
          id: 61,
          error: '[deadline_exceeded] Agent Execution Timed Out',
        },
      },
    })

    const messages: LLMMessage[] = []
    const roundContext = createRoundContext()
    const frames: any[] = []
    for await (const frame of finalizeExecTool({
      session,
      toolName: 'Shell',
      callId: 'call-shell-timeout',
      cursorToolType: 'shellToolCall',
      execMessageId: 61,
      modelCallId: 'model-shell-timeout',
      startedArgs: { command: 'sleep 200', workingDirectory: '/repo' },
      input: { command: 'sleep 200', working_directory: '/repo' },
      roundContext,
      messages,
    })) {
      frames.push(frame)
    }

    expect(frames.some(f => frameKind(f) === 'toolCallCompleted')).toBe(true)
    expect(roundContext.pendingToolResults).toHaveLength(1)
    expect(roundContext.pendingToolResults[0]!.isError).toBe(true)
    expect(roundContext.pendingToolResults[0]!.content).toContain('partial output')
    expect(roundContext.pendingToolResults[0]!.content).toContain('Agent Execution Timed Out')
  })
})

describe('iterateWithHeartbeat keeps stream alive across TTFB pauses and thinking-only bursts', () => {
  it('emits heartbeat frames before slow first chunk and during silent intervals', async () => {
    let returned = false
    const slowIterable: AsyncIterable<{ type: string }> = {
      [Symbol.asyncIterator]() {
        let idx = 0
        return {
          async next() {
            idx++
            if (idx === 1) {
              await new Promise(r => setTimeout(r, 70))
              return { done: false, value: { type: 'thinking_delta' } }
            }
            if (idx === 2) {
              await new Promise(r => setTimeout(r, 45))
              return { done: false, value: { type: 'text_delta' } }
            }
            return { done: true, value: undefined }
          },
          async return() {
            returned = true
            return { done: true, value: undefined }
          },
        }
      },
    }

    const items: Array<{ kind: string }> = []
    for await (const item of iterateWithHeartbeat(slowIterable, 20)) {
      items.push({ kind: item.kind })
    }

    expect(items.filter(i => i.kind === 'heartbeat').length).toBeGreaterThanOrEqual(3)
    expect(items.filter(i => i.kind === 'value')).toHaveLength(2)
    expect(returned).toBe(true)
  })
})

describe('tool routing & shell alias resilience', () => {
  it('unwraps namespace/toolName from inside arguments and resolves short namespace or prefixed toolName', () => {
    const parsed = parseDynamicInvoke('CallDynamicTool', {
      arguments: {
        namespace: 'aws-mcp',
        toolName: 'aws___run_script',
        code: 'return 1',
      },
    })
    expect(parsed).toEqual({
      namespace: 'aws-mcp',
      toolName: 'aws___run_script',
      args: { code: 'return 1' },
      invalidArgs: false,
    })

    const resolved = resolveToolCall(
      'CallDynamicTool',
      {
        namespace: 'aws-mcp',
        toolName: 'aws___run_script',
        arguments: { code: 'return 1' },
      },
      [{
        name: 'project-0-Samyoj-aws-mcp-run_script',
        serverIdentifier: 'project-0-Samyoj-aws-mcp',
        providerIdentifier: 'project-0-Samyoj-aws-mcp',
        toolName: 'run_script',
      }],
    )

    expect(resolved.cursorToolType).toBe('mcpToolCall')
    expect(resolved.sanitizedInput.serverIdentifier).toBe('project-0-Samyoj-aws-mcp')
    expect(resolved.sanitizedInput.toolName).toBe('run_script')
    expect(resolved.sanitizedInput.args).toEqual({ code: 'return 1' })
  })

  it('maps Bash alias to shellToolCall for both partial previews and execution', () => {
    expect(mapPartialToolName('Bash')).toBe('shellToolCall')
    expect(resolveToolCall('Bash', { command: 'pwd' }, []).cursorToolType).toBe('shellToolCall')
    expect(resolveToolCall('bash', { command: 'pwd' }, []).cursorToolType).toBe('shellToolCall')
  })
})

describe('session KV ACK tracking & conversationRuntime resilience', () => {
  it('waitForPendingKvAcks unblocks immediately when setBlobResult ACK arrives', async () => {
    const session = createEphemeralSession('kv-ack-fast')
    trackPendingKvSetBlob(session, 3)

    const start = Date.now()
    setTimeout(() => {
      ackKvSetBlobFromClientMessage(session, {
        kvClientMessage: { id: 3, setBlobResult: {} },
      })
    }, 15)

    await waitForPendingKvAcks(session, 1000)
    expect(session.pendingKvSetBlobIds.size).toBe(0)
    expect(Date.now() - start).toBeLessThan(300)
  })

  it('clamps inflated context limit when route limit > 0, and preserves requested limit when route limit is 0', async () => {
    stubModel('res-capped', () => (async function* (): AsyncGenerator<LLMStreamEvent> {
      yield { type: 'text_delta', text: 'ok' }
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } }
    })())
    const parsedCapped = parseRunRequest({
      runRequest: {
        conversationId: 'conv-cap-check',
        action: { userMessageAction: { userMessage: { text: 'hi' }, requestContext: {} } },
        modelDetails: { modelId: 'res-capped' },
        requestedModel: { modelId: 'res-capped', parameters: [{ id: 'context', value: '1000000' }] },
      },
    })
    const cappedFrames: string[] = []
    for await (const f of handleConversationRun(parsedCapped, createEphemeralSession('cap-1')))
      cappedFrames.push(frameKind(f))
    expect(cappedFrames).toContain('turnEnded')
    expect(parsedCapped.contextTokenLimit).toBe(131_072)

    stubModel('res-unset', () => (async function* (): AsyncGenerator<LLMStreamEvent> {
      yield { type: 'text_delta', text: 'ok' }
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } }
    })())
    const parsedUnset = parseRunRequest({
      runRequest: {
        conversationId: 'conv-unset-check',
        action: { userMessageAction: { userMessage: { text: 'hi' }, requestContext: {} } },
        modelDetails: { modelId: 'res-unset' },
        requestedModel: { modelId: 'res-unset', parameters: [{ id: 'context', value: '200000' }] },
      },
    })
    const unsetFrames: string[] = []
    for await (const f of handleConversationRun(parsedUnset, createEphemeralSession('cap-2')))
      unsetFrames.push(frameKind(f))
    expect(unsetFrames).toContain('turnEnded')
    expect(parsedUnset.contextTokenLimit).toBe(200_000)
  })

  it('rejects malformed tool JSON arguments back to the model instead of running empty {}', async () => {
    let secondAttemptMessages: LLMMessage[] = []
    stubModel('res-capped', (attempt, req) => (async function* (): AsyncGenerator<LLMStreamEvent> {
      if (attempt === 1) {
        yield { type: 'tool_use_start', id: 'call_bad_json', name: 'Shell' }
        yield { type: 'tool_use_done', id: 'call_bad_json', arguments: '{"command": "unterminated' }
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 100, outputTokens: 20 } }
      }
      else {
        secondAttemptMessages = req.messages
        yield { type: 'text_delta', text: 'recovered' }
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 10 } }
      }
    })())

    const parsed = parseRunRequest({
      runRequest: {
        conversationId: 'conv-malformed-json',
        action: { userMessageAction: { userMessage: { text: 'run ls' }, requestContext: {} } },
        modelDetails: { modelId: 'res-capped' },
      },
    })

    const kinds: string[] = []
    for await (const frame of handleConversationRun(parsed, createEphemeralSession('malformed-1'))) {
      kinds.push(frameKind(frame))
    }

    expect(kinds).toContain('toolCallCompleted')
    expect(kinds).toContain('turnEnded')
    const serialized = JSON.stringify(secondAttemptMessages)
    expect(serialized).toMatch(/Malformed or truncated JSON arguments/)
  })

  it('completes inline auto-summarize via iterateWithHeartbeat on large multi-round runs', async () => {
    const provider = resolveProviderRuntime('res-capped').provider
    let summaryInvoked = false
    const streamSpy = vi.spyOn(provider, 'stream').mockImplementation((request) => {
      if (request.messages[0]?.content?.toString().includes('summarizing')) {
        summaryInvoked = true
        return (async function* (): AsyncGenerator<LLMStreamEvent> {
          yield { type: 'thinking_delta', text: 'thinking about summary' }
          yield { type: 'text_delta', text: '- compacted summary' }
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10 } }
        })()
      }
      if (summaryInvoked) {
        return (async function* (): AsyncGenerator<LLMStreamEvent> {
          yield { type: 'text_delta', text: 'all done' }
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1000, outputTokens: 10 } }
        })()
      }
      const roundIdx = request.messages.length
      const id = `call_sum_${roundIdx}`
      return (async function* (): AsyncGenerator<LLMStreamEvent> {
        yield { type: 'tool_use_start', id, name: 'TodoWrite' }
        yield { type: 'tool_use_done', id, arguments: JSON.stringify({ merge: false, todos: [{ id, content: 'x'.repeat(36_000), status: 'pending' }] }) }
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: roundIdx * 12_000, outputTokens: 9_000 } }
      })()
    })

    try {
      const parsed = parseRunRequest({
        runRequest: {
          conversationId: 'conv-inline-sum',
          action: { userMessageAction: { userMessage: { text: 'continue' }, requestContext: {} } },
          modelDetails: { modelId: 'res-capped' },
        },
      })

      const kinds: string[] = []
      for await (const frame of handleConversationRun(parsed, createEphemeralSession('inline-sum-1'))) {
        kinds.push(frameKind(frame))
      }

      expect(summaryInvoked).toBe(true)
      expect(kinds).toContain('summaryStarted')
      expect(kinds).toContain('summaryCompleted')
      expect(kinds).toContain('turnEnded')
    }
    finally {
      streamSpy.mockRestore()
    }
  })
})

describe('openAIChatProvider stream resilience & error classification', () => {
  it('handles split tool call id/name chunks, length stopReason, and pre-output stream drop recovery', async () => {
    const provider = new OpenAIChatProvider({
      id: 'oai-test',
      name: 'OAI Test',
      type: 'openai-chat',
      baseUrl: 'https://example.invalid/v1',
      auth: { kind: 'apiKey', value: 'test-key' },
      models: [],
    })

    // Case 1: chunk 1 carries id without name; chunk 2 carries name + args; length finish_reason when no tools
    ;(provider as unknown as { client: unknown }).client = {
      chat: {
        completions: {
          create: vi.fn(async (params: { stream?: boolean }) => {
            expect(params.stream).toBe(true)
            return (async function* () {
              yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_split_1', function: { name: '' } }] } }] }
              yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'Shell', arguments: '{"command":' } }] } }] }
              yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"pwd"}' } }] }, finish_reason: 'tool_calls' }] }
            })()
          }),
        },
      },
    }

    const splitEvents: LLMStreamEvent[] = []
    for await (const ev of provider.stream({
      model: 'test-model',
      messages: [{ role: 'user', content: 'pwd' }],
    })) {
      splitEvents.push(ev)
    }

    expect(splitEvents.find(e => e.type === 'tool_use_start')).toEqual({
      type: 'tool_use_start',
      id: 'call_split_1',
      name: 'Shell',
    })
    expect(splitEvents.find(e => e.type === 'tool_use_done')).toEqual({
      type: 'tool_use_done',
      id: 'call_split_1',
      arguments: '{"command":"pwd"}',
    })

    // Case 2: pre-output premature close recovers cleanly via non-streaming fallback & strips <think> tags
    ;(provider as unknown as { client: unknown }).client = {
      chat: {
        completions: {
          create: vi.fn(async (params: { stream?: boolean }) => {
            if (params.stream) {
              return (async function* () {
                throw new Error('Premature close')
              })()
            }
            return {
              choices: [{
                finish_reason: 'length',
                message: { content: '<think>deep thought</think>Final answer' },
              }],
              usage: { prompt_tokens: 12, completion_tokens: 8 },
            }
          }),
        },
      },
    }

    const recoveredEvents: LLMStreamEvent[] = []
    for await (const ev of provider.stream({
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      recoveredEvents.push(ev)
    }

    expect(recoveredEvents).toContainEqual({ type: 'thinking_delta', text: 'deep thought' })
    expect(recoveredEvents).toContainEqual({ type: 'text_delta', text: 'Final answer' })
    expect(recoveredEvents[recoveredEvents.length - 1]).toEqual({
      type: 'done',
      stopReason: 'max_tokens',
      usage: { inputTokens: 12, outputTokens: 8, cacheReadTokens: undefined },
    })
  })

  it('backfills non-empty reasoning_content on assistant history for beam-contributor', async () => {
    const provider = new OpenAIChatProvider({
      id: 'oai-test',
      name: 'OAI Test',
      type: 'openai-chat',
      baseUrl: 'https://example.invalid/v1',
      auth: { kind: 'apiKey', value: 'test-key' },
      models: [],
    })

    let captured: { messages?: Array<Record<string, unknown>> } | undefined
    ;(provider as unknown as { client: unknown }).client = {
      chat: {
        completions: {
          create: vi.fn(async (params: { messages?: Array<Record<string, unknown>> }) => {
            captured = params
            return (async function* () {
              yield { choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] }
            })()
          }),
        },
      },
    }

    const events: LLMStreamEvent[] = []
    for await (const ev of provider.stream({
      model: 'reflection/beam-contributor:free',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
        { role: 'user', content: 'again' },
      ],
    })) {
      events.push(ev)
    }

    const assistant = captured?.messages?.find(m => m.role === 'assistant')
    expect(typeof assistant?.reasoning_content).toBe('string')
    expect((assistant?.reasoning_content as string).length).toBeGreaterThan(0)
    expect(events.some(e => e.type === 'text_delta' && e.text === 'OK')).toBe(true)
  })

  it('marks non-recoverable errors non-retryable and keeps transient network/rate errors retryable', () => {
    expect(makeProviderError(new Error('400 Thinking configuration incomplete')).metadata).toBeDefined()
    const nonRetryMsgs = [
      '400 Thinking configuration incomplete',
      'maximum context length is 198000 tokens',
      '401 Unauthorized',
      'invalid_api_key provided',
    ]
    for (const m of nonRetryMsgs) {
      const err = makeProviderError(new Error(m))
      expect(err.code).toBe(9) // Code.FailedPrecondition => non-retryable
    }
    for (const m of ['Premature close', '429 Too Many Requests', '503 Service Unavailable']) {
      const err = makeProviderError(new Error(m))
      expect(err.code).toBe(14) // Code.Unavailable => retryable
    }
  })
})

import type { ProvidersConfig } from '../data/defaults'
import type { LLMStreamEvent, LLMStreamRequest } from '../handlers/llm/types'
import type { ModelAnswer } from './doubles'
import { beforeEach, expect, it } from 'vitest'
import { setProvidersForTests } from '../config/providersStore'
import { estimateMessagesTokens } from '../handlers/agent/compactionStrategy'
import { handleConversationRun } from '../handlers/agent/conversationRuntime'
import { parseRunRequest } from '../handlers/agent/protocol'
import { createEphemeralSession } from '../handlers/agent/session'
import { reply, stubModel } from './doubles'
import { frameKind, useTempAgentDatabase } from './helpers'

/** Two models with 200K windows, only different from the output upper limit (default 8192 / equipped with 64000); another one with 128K windows */

const PROVIDERS: ProvidersConfig = {
  $schemaVersion: 1,
  providers: [{
    id: 'loop-anthropic',
    name: 'Loop Anthropic',
    type: 'anthropic',
    baseUrl: '',
    auth: { kind: 'apiKey', value: 'test-key' },
    models: [
      { id: 'default-output', apiModel: 'default-output', displayName: 'Default output', thinking: false, contextTokenLimit: 200_000 },
      { id: 'large-output', apiModel: 'large-output', displayName: 'Large output', thinking: false, contextTokenLimit: 200_000, maxOutputTokens: 64_000 },
      { id: 'small-window', apiModel: 'small-window', displayName: 'Small window', thinking: false, contextTokenLimit: 128_000 },
    ],
  }],
}

useTempAgentDatabase()

beforeEach(() => {
  setProvidersForTests(PROVIDERS)
})

interface ToolCall {
  id: string
  name: string
  input: Record<string, unknown>
}

function todoWrite(id: string): ToolCall {
  return {
    id,
    name: 'TodoWrite',
    input: { merge: false, todos: [{ id: '1', content: 'do the work', status: 'in_progress' }] },
  }
}

async function* callTools(inputTokens: number, ...calls: ToolCall[]): AsyncGenerator<LLMStreamEvent> {
  for (const call of calls) {
    yield { type: 'tool_use_start', id: call.id, name: call.name }
    yield { type: 'tool_use_done', id: call.id, arguments: JSON.stringify(call.input) }
  }
  yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens, outputTokens: 50 } }
}

/** Send a message in a new session and run the entire loop, the model is acted by answer (see stubModel) */

async function run(modelId: string, answer: ModelAnswer) {
  const model = stubModel(modelId, answer)
  const session = createEphemeralSession(`run-loop-${Math.random()}`)
  const parsed = parseRunRequest({
    runRequest: {
      conversationId: 'conv-run-loop',
      action: { userMessageAction: { userMessage: { text: 'do the work' }, requestContext: {} } },
      modelDetails: { modelId },
    },
  })

  const frames: string[] = []
  for await (const frame of handleConversationRun(parsed, session))
    frames.push(frameKind(frame))
  return { frames, ...model }
}

it('reserves the model\'s real output limit when deciding to compact', async () => {
  // 200K window: According to the default 8192 output reservation, the trigger line is 171,808; according to the configured 64000 (reservation capped at 20K) is 160,000.

  // The second round of model reporting occupies 165K - only the latter should be triggered. (The first round is foreshadowing: there must first be a round of history that can be replaced by the abstract)

  const answer = (attempt: number) => attempt <= 2 ? callTools(attempt === 1 ? 1_000 : 165_000, todoWrite(`call_${attempt}`)) : reply('done')

  const withDefaultOutput = await run('default-output', answer)
  const withLargeOutput = await run('large-output', answer)

  expect(withDefaultOutput.compactedAfter).toEqual([])
  expect(withLargeOutput.compactedAfter).toEqual([2])
})

it('counts the tool results of the current round on top of the usage the model reported', async () => {
  // The second round of model reporting occupied 150K, which is still more than 20,000 short of the trigger line of 171,808. The results of this round of 30 tools are about 1K tokens each——

  // The estimate of all messages is far less than 150K. If you only take the larger value of the two, the occupancy will not change and will not be triggered.

  const calls = Array.from({ length: 30 }, (_, i): ToolCall => ({
    id: `call_${i}`,
    name: 'TodoWrite',
    input: { merge: false, todos: [{ id: String(i), content: 'x'.repeat(5_000), status: 'pending' }] },
  }))

  const { compactedAfter } = await run('default-output', (attempt) => {
    if (attempt === 1)
      return callTools(1_000, todoWrite('call_first'))
    return attempt === 2 ? callTools(150_000, ...calls) : reply('done')
  })

  expect(compactedAfter).toEqual([2])
})

it('lets the usage the model reports bring an inflated estimate back down', async () => {
  // The first round of reporting was 100K, and each of the 60 tool results was stacked with about 1K tokens, and the total was estimated to be 160K. Second round of model submission 110K ——

  // Based on this, the result of stacking 15 more times is 125K, without touching the line; if it only increases but does not decrease, it is 160K, and then stacks 15K, crossing 171,808.

  const calls = (count: number) => Array.from({ length: count }, (_, i): ToolCall => ({
    id: `call_${count}_${i}`,
    name: 'TodoWrite',
    input: { merge: false, todos: [{ id: String(i), content: 'x'.repeat(4_100), status: 'pending' }] },
  }))

  const { compactedAfter } = await run('default-output', (attempt) => {
    if (attempt === 1)
      return callTools(100_000, ...calls(60))
    return attempt === 2 ? callTools(110_000, ...calls(15)) : reply('done')
  })

  expect(compactedAfter).toEqual([])
})

/** Fixed overhead such as tool definition: included in the usage reported by the model, not included in the message estimate */

const SCAFFOLD_TOKENS = 25_000

function promptTokens(request: LLMStreamRequest): number {
  return estimateMessagesTokens(request.messages) + SCAFFOLD_TOKENS
}

/**
 * A model that reports usage truthfully: the tool callsPerRound times in parallel during each of the first rounds.

 * Each call itself is about tokensPerCall tokens, and then ends.

 */
function longToolChain(rounds: number, tokensPerCall: number, callsPerRound = 1) {
  return async function* (attempt: number, request: LLMStreamRequest): AsyncGenerator<LLMStreamEvent> {
    if (attempt > rounds) {
      yield { type: 'text_delta', text: 'all done' }
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: promptTokens(request), outputTokens: 20 } }
      return
    }
    for (let call = 0; call < callsPerRound; call++) {
      const id = `call_${attempt}_${call}`
      const input = { merge: false, todos: [{ id, content: 'x'.repeat(tokensPerCall * 4), status: 'pending' }] }
      yield { type: 'tool_use_start', id, name: 'TodoWrite' }
      yield { type: 'tool_use_done', id, arguments: JSON.stringify(input) }
    }
    yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: promptTokens(request), outputTokens: tokensPerCall * callsPerRound } }
  }
}

/** There are several rounds of dialogue between two adjacent compressions. */

function gapsBetween(compactedAfter: number[]): number[] {
  return compactedAfter.slice(1).map((after, i) => after - compactedAfter[i]!)
}

it('gets through a 40-round tool chain in a 128K window without overflowing or compacting every round', async () => {
  // Each round is about 9K tokens, 40 rounds totaling 360,000 - nearly three times the window, which will definitely exceed the window without compression.

  const { frames, conversationRequests, compactedAfter } = await run('small-window', longToolChain(40, 8_000))

  expect(frames).toContain('textDelta')
  expect(conversationRequests).toHaveLength(41)
  expect(Math.max(...conversationRequests.map(promptTokens))).toBeLessThan(128_000)
  expect(compactedAfter.length).toBeGreaterThanOrEqual(2)
  expect(compactedAfter.length).toBeLessThan(40 / 3)
  expect(Math.min(...gapsBetween(compactedAfter))).toBeGreaterThanOrEqual(3)
  // After compressing several times, each request still contains the user's original words, not just the paraphrase in the summary.

  expect(conversationRequests.every(request => JSON.stringify(request.messages).includes('do the work'))).toBe(true)
})

it('does not compact after every round when rounds of parallel tool calls are large', async () => {
  // Each round of tool adjustments is performed three times in parallel, with a total of approximately 27K tokens and 4 histories. When compressing, if the most recent 6 items are left according to the number of items (after completing the matching, it is two full rounds,

  // 54,000), plus fixed expenses of nearly 80,000, the line will definitely be touched again in the next round - once every round.

  const { frames, conversationRequests, compactedAfter } = await run('small-window', longToolChain(12, 8_000, 3))

  expect(frames).toContain('textDelta')
  expect(Math.max(...conversationRequests.map(promptTokens))).toBeLessThan(128_000)
  expect(Math.min(...gapsBetween(compactedAfter))).toBeGreaterThanOrEqual(2)
})

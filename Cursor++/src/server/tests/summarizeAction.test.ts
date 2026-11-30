import type { AgentServerMessage } from '../gen/agent_v1_pb'
import type { ParsedRunRequest } from '../handlers/agent/protocol'
import { beforeEach, expect, it, vi } from 'vitest'
import { handleSummarizeAction } from '../handlers/agent/summarizeRuntime'
import { reply } from './doubles'
import { longHistory, useTempAgentDatabase } from './helpers'

/** Summary model stand-in: each use case sets its window size and response mode */

const summaryModel = vi.hoisted(() => ({
  contextTokenLimit: 128_000,
  respond: (): AsyncIterable<unknown> => {
    throw new Error('summary model not stubbed')
  },
}))

vi.mock('../handlers/llm', async importOriginal => ({
  ...await importOriginal<typeof import('../handlers/llm')>(),
  resolveProviderRuntime: () => ({
    model: 'test-model',
    contextTokenLimit: summaryModel.contextTokenLimit,
    provider: { name: 'test', stream: () => summaryModel.respond() },
  }),
}))

useTempAgentDatabase()

beforeEach(() => {
  summaryModel.contextTokenLimit = 128_000
})

async function summarize(historyBlobIds: string[]) {
  const parsed = {
    conversationId: 'conv-summarize',
    modelId: 'claude-sonnet-4',
    mode: 'agent',
    historyBlobIds,
    historyTurnBlobIds: [],
    historySummaryArchiveIds: [],
    readPaths: [],
    env: {},
  } as unknown as ParsedRunRequest

  const frames: AgentServerMessage[] = []
  for await (const frame of handleSummarizeAction(parsed, null))
    frames.push(frame)
  return frames
}

/** List of historical blobIds written back to the client in the checkpoint frame */

function checkpointRoot(frames: AgentServerMessage[]): string[] {
  const checkpoint = frames.find(frame => frame.message.case === 'conversationCheckpointUpdate')
  if (checkpoint?.message.case !== 'conversationCheckpointUpdate')
    throw new Error('no checkpoint frame')
  return checkpoint.message.value.rootPromptMessagesJson.map(id => new TextDecoder().decode(id))
}

it('keeps the usual tail when the model has no configured context window', async () => {
  summaryModel.contextTokenLimit = 0
  summaryModel.respond = () => reply('- did the work')

  const frames = await summarize(longHistory())

  // Of the 10 articles, 6 are left according to the number of articles, plus system prompts and abstracts, a total of 8 articles; when the window is unknown, it should not be reduced according to the size.

  expect(checkpointRoot(frames)).toHaveLength(8)
})

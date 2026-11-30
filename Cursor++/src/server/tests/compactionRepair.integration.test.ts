import type { HistoryEntry } from '../handlers/agent/historyManager'
import type { LLMContentBlock, LLMMessage } from '../handlers/llm/types'
import { fromBinary } from '@bufbuild/protobuf'
import { expect, it } from 'vitest'
import { ConversationSummaryArchiveSchema } from '../gen/agent_v1_pb'
import { createCompactionArtifacts, planCompaction } from '../handlers/agent/compactionStrategy'
import { repairHistoryEntries } from '../handlers/agent/historyManager'
import { repairConversationHistory } from '../handlers/llm/transformMessages'

function makeEntry(index: number, message: LLMMessage): HistoryEntry {
  return {
    blobId: `blob-${index}`,
    raw: { role: message.role, content: message.content as unknown },
    message,
  }
}

function hasToolUse(message: LLMMessage): boolean {
  return message.role === 'assistant'
    && typeof message.content !== 'string'
    && message.content.some((block: LLMContentBlock) => block.type === 'tool_use')
}

function buildLegacyCompactionEntries(): HistoryEntry[] {
  return [
    makeEntry(0, { role: 'system', content: 'sys prompt' }),
    makeEntry(1, { role: 'user', content: '<user_info>env</user_info>' }),
    makeEntry(2, { role: 'user', content: 'user-1' }),
    makeEntry(3, { role: 'assistant', content: 'assistant-1' }),
    makeEntry(4, { role: 'user', content: 'user-2' }),
    makeEntry(5, {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Check it out first.' },
        { type: 'tool_use', id: 'call_A', name: 'Read', input: { path: 'a.ts' } },
      ],
    }),
    makeEntry(6, {
      role: 'user',
      content: [
        { type: 'tool_result', toolUseId: 'call_A', toolName: 'Read', content: 'read result' },
      ],
    }),
    makeEntry(7, { role: 'assistant', content: 'assistant-tail' }),
  ]
}

function toEntries(messages: LLMMessage[]): HistoryEntry[] {
  return messages.map((message, index) => makeEntry(index, message))
}

it('diagnostic: summarize-path planCompaction can still split legacy anthropic assistant/tool_result boundary before repair', () => {
  const entries = buildLegacyCompactionEntries()
  const plan = planCompaction(entries)

  expect(plan.leading.map(entry => entry.message.role)).toEqual(['system', 'user'])
  expect(plan.summarizeEntries.at(-1)?.message.role).toBe('assistant')
  expect(hasToolUse(plan.summarizeEntries.at(-1)!.message)).toBe(true)
  // The beginning of tail is the user's command (the carrier of tool_result is not counted), followed by the carrier that is separated from tool_use

  expect(plan.keepTail[0]?.message.content).toBe('user-2')
  expect(plan.keepTail[1]?.message.role).toBe('user')
  expect(Array.isArray(plan.keepTail[1]?.message.content)).toBe(true)
  expect(((plan.keepTail[1]?.message.content as LLMContentBlock[])[0] as Extract<LLMContentBlock, { type: 'tool_result' }>).type).toBe('tool_result')
})

it('after repairConversationHistory canonicalizes legacy anthropic tool results, planCompaction no longer splits the assistant/tool boundary', () => {
  const repairedMessages = repairConversationHistory(buildLegacyCompactionEntries().map(entry => entry.message))
  const repairedEntries = toEntries(repairedMessages)
  const plan = planCompaction(repairedEntries)

  expect(plan.leading.map(entry => entry.message.role)).toEqual(['system', 'user'])
  expect(plan.summarizeEntries.some(entry => hasToolUse(entry.message))).toBe(false)
  expect(plan.keepTail[0]?.message.role).toBe('user')
  expect(plan.keepTail[1]?.message.role).toBe('assistant')
  expect(hasToolUse(plan.keepTail[1]!.message)).toBe(true)
  expect(plan.keepTail[2]?.message.role).toBe('tool')
  expect(plan.keepTail[2]?.message.toolCallId).toBe('call_A')
})

it('runtime helper repairHistoryEntries materializes canonicalized entries before compaction planning', () => {
  const plan = planCompaction(repairHistoryEntries(buildLegacyCompactionEntries()))

  expect(plan.keepTail[1]?.message.role).toBe('assistant')
  expect(hasToolUse(plan.keepTail[1]!.message)).toBe(true)
  expect(plan.keepTail[2]?.message.role).toBe('tool')
  expect(plan.keepTail[2]?.message.toolCallId).toBe('call_A')
})

function buildToolChainEntries(rounds: number, resultChars: number, instruction = 'user-1'): HistoryEntry[] {
  const messages: LLMMessage[] = [
    { role: 'system', content: 'sys prompt' },
    { role: 'user', content: instruction },
  ]
  for (let round = 0; round < rounds; round++) {
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool_use', id: `call_${round}`, name: 'Read', input: { path: `${round}.ts` } }],
    })
    messages.push({ role: 'tool', content: 'x'.repeat(resultChars), toolCallId: `call_${round}`, toolName: 'Read' })
  }
  return toEntries(messages)
}

it('planCompaction summarizes the older rounds of a long tool chain instead of keeping the whole chain', () => {
  const plan = planCompaction(buildToolChainEntries(20, 100))

  expect(plan.summarizeEntries).toHaveLength(35)
  // User's instructions + last 3 rounds

  expect(plan.keepTail.map(entry => entry.message.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant', 'tool'])
})

it('planCompaction keeps the user\'s instruction verbatim in the tail when it would otherwise survive only inside the summary', () => {
  const plan = planCompaction(buildToolChainEntries(20, 100, 'refactor the billing module'))
  const instruction = plan.keepTail[0]!

  expect(instruction.message).toEqual({ role: 'user', content: 'refactor the billing module' })
  // There is also this on the side of the abstract: The abstract should be written facing the task.

  expect(plan.summarizeEntries).toContain(instruction)

  // It has not been replaced by digest, so it is not counted in "Digested Messages"

  const artifacts = createCompactionArtifacts({ plan, summaryText: '- did things', previousSummaryArchiveIds: [] })
  const archive = fromBinary(ConversationSummaryArchiveSchema, artifacts.archiveBlobs[0]!.blobDataRaw!)
  const archived = archive.summarizedMessages.map(blobId => new TextDecoder().decode(blobId))
  expect(archived).toHaveLength(34)
  expect(archived).not.toContain(instruction.blobId)
  expect(artifacts.nextRootBlobIds.filter(blobId => blobId === instruction.blobId)).toHaveLength(1)
})

it('planCompaction does not mistake tool results or images carried by user messages for the instruction', () => {
  const chain = buildToolChainEntries(20, 100, 'the real request').map(entry => entry.message)
  // After round 10: the old form of tool_result vector, and the image message attached when Read reads the image

  chain.splice(22, 0, { role: 'user', content: [{ type: 'tool_result', toolUseId: 'call_x', content: 'legacy result' }] }, { role: 'user', content: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }] })

  const plan = planCompaction(toEntries(chain))

  expect(plan.keepTail[0]?.message.content).toBe('the real request')
})

it('planCompaction has nothing to summarize when the instruction it would keep verbatim is all that precedes the tail', () => {
  const plan = planCompaction(toEntries([
    { role: 'system', content: 'sys prompt' },
    { role: 'user', content: 'user-1' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call_0', name: 'Read', input: { path: '0.ts' } }] },
    { role: 'tool', content: 'file body', toolCallId: 'call_0', toolName: 'Read' },
  ]))

  // The original text of the command remains in tail, and the summary is replaced by nothing.

  expect(plan.summarizeEntries).toEqual([])
  expect(plan.keepTail).toHaveLength(3)
})

it('planCompaction does not keep an already answered question when nothing follows it', () => {
  const plan = planCompaction(toEntries([
    { role: 'system', content: 'sys prompt' },
    { role: 'user', content: 'user-1' },
    { role: 'assistant', content: 'assistant-1' },
  ]))

  // If pinned back, the compressed history will end with an old question, but the answer is only in the summary.

  expect(plan.summarizeEntries.map(entry => entry.message.content)).toEqual(['user-1', 'assistant-1'])
  expect(plan.keepTail).toEqual([])
})

it('planCompaction trims an oversized tail to the token budget but always keeps the last round', () => {
  // Each result is about 40K tokens, and the tail budget of the 128K window is only 32K: it cannot be loaded in one round, and the last round is kept.

  const plan = planCompaction(buildToolChainEntries(12, 160_000), 128_000)

  expect(plan.keepTail.map(entry => entry.message.role)).toEqual(['user', 'assistant', 'tool'])
  expect(plan.keepTail[2]?.message.toolCallId).toBe('call_11')
})

it('planCompaction counts the instruction it keeps verbatim against the tail budget', () => {
  // Each round is about 8K tokens, and the budget of 32,000 tokens can originally be reserved for 3 rounds; instructions of about 10,000 tokens occupy one of the round positions.

  const plan = planCompaction(buildToolChainEntries(20, 32_000, 'x'.repeat(40_000)), 128_000)

  expect(plan.keepTail.map(entry => entry.message.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool'])
})

it('planCompaction leaves an instruction that alone exceeds the tail budget to the summary', () => {
  // There are about 50,000 token instructions, and the tail window budget of the 128K window is 32,000: If the original text is retained, it will never be suppressed.

  const plan = planCompaction(buildToolChainEntries(20, 100, 'x'.repeat(200_000)), 128_000)

  expect(plan.keepTail.some(entry => entry.message.role === 'user')).toBe(false)
  expect(plan.summarizeEntries[0]?.message.role).toBe('user')
})

it('planCompaction has nothing to summarize when only the previous summary precedes the tail', () => {
  const plan = planCompaction(toEntries([
    { role: 'system', content: 'sys prompt' },
    { role: 'assistant', content: 'Previous conversation summary:\n- earlier work' },
    { role: 'user', content: 'user-2' },
    { role: 'assistant', content: 'assistant-2' },
  ]))

  expect(plan.summarizeEntries).toEqual([])
  expect(plan.keepTail).toHaveLength(3)
})

it('planCompaction has nothing to summarize when the summary would replace nothing but the previous summary', () => {
  const plan = planCompaction(toEntries([
    { role: 'system', content: 'sys prompt' },
    { role: 'assistant', content: 'Previous conversation summary:\n- earlier work' },
    { role: 'user', content: 'user-2' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call_0', name: 'Read', input: { path: '0.ts' } }] },
    { role: 'tool', content: 'file body', toolCallId: 'call_0', toolName: 'Read' },
  ]))

  // The original text of the command remains in tail, and only the old summary is replaced: the pressed one is the summary of the summary

  expect(plan.summarizeEntries).toEqual([])
  expect(plan.keepTail).toHaveLength(4)
})

it('createCompactionArtifacts archives the messages a second summary replaces, but not the first summary', () => {
  const entries = toEntries([
    { role: 'system', content: 'sys prompt' },
    { role: 'assistant', content: 'Previous conversation summary:\n- earlier work' },
    { role: 'user', content: 'user-2' },
    { role: 'assistant', content: 'assistant-2' },
    { role: 'user', content: 'user-3' },
    { role: 'assistant', content: 'assistant-3' },
  ])

  const artifacts = createCompactionArtifacts({ plan: planCompaction(entries), summaryText: '- all of it', previousSummaryArchiveIds: [] })

  const archive = fromBinary(ConversationSummaryArchiveSchema, artifacts.archiveBlobs[0]!.blobDataRaw!)
  expect(archive.summarizedMessages.map(blobId => new TextDecoder().decode(blobId))).toEqual([entries[2]!.blobId, entries[3]!.blobId])
})

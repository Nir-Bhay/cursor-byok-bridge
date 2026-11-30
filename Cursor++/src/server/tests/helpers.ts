import type { AgentServerMessage } from '../gen/agent_v1_pb'
import { unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach } from 'vitest'
import { resetAgentDatabaseForTests } from '../database/sqlite'
import { encodeBlob } from '../handlers/agent/blob'
import { cacheBlob, resetBlobCacheForTests } from '../handlers/agent/blobStore'

/** Each use case uses a new temporary library and empty blob cache, without touching the real data under ~/.ccursor */

export function useTempAgentDatabase(): void {
  let dbPath = ''

  beforeEach(async () => {
    dbPath = join(tmpdir(), `.tmp-agent-db-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
    process.env.BYOK_AGENT_DB_PATH = dbPath
    await resetAgentDatabaseForTests()
    resetBlobCacheForTests()
  })

  afterEach(async () => {
    await resetAgentDatabaseForTests()
    resetBlobCacheForTests()
    delete process.env.BYOK_AGENT_DB_PATH
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        unlinkSync(`${dbPath}${suffix}`)
      }
      catch {}
    }
  })
}

/** Put a message into the blob cache and return its blobId */

export function cacheMessage(role: 'system' | 'user' | 'assistant', content: string): string {
  const blob = encodeBlob({ role, content })
  cacheBlob(blob.blobId, blob.blobData)
  return blob.blobId
}

/** A long history in the cache: system prompt + 10 transactions of about 500 tokens each, returning their respective blobIds */

export function longHistory(): string[] {
  return [
    cacheMessage('system', 'sys prompt'),
    ...Array.from({ length: 10 }, (_, i) => cacheMessage(i % 2 ? 'assistant' : 'user', `message ${i}: ${'x'.repeat(2_000)}`)),
  ]
}

/** The type of frame; interactionUpdate takes the layer inside it */

export function frameKind(frame: AgentServerMessage): string {
  const { message } = frame
  return (message.case === 'interactionUpdate' ? message.value.message.case : message.case) ?? ''
}

/**
 * Atomic file reading and writing tool

 *
 * Write uses tmp + rename, which guarantees atomicity under POSIX under the same file system.

 * In-process concurrent calls are serialized through a simple Promise chain to avoid read-modify-write competition.

 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function readJsonOrNull<T>(path: string): T | null {
  try {
    const raw = readFileSync(path, 'utf-8')
    return JSON.parse(raw) as T
  }
  catch (err) {
    // No longer silent - File read failure could cause ensureProvidersFile to overwrite the user configuration with an empty seed.

    // It has been observed on macOS 26+ that readFileSync failed due to permission issues but the file actually existed.

    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      // ENOENT (does not exist) is normal - the file has not been released on the first run. Other errors need to be logged.

      console.warn(`[CFG] readJsonOrNull failed: ${path} (${code ?? (err as Error).message})`)
    }
    return null
  }
}

export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
  renameSync(tmp, path)
}

/**
 * In-process serialization mutator: concurrent updates to the same file will not lose writes.

 * Cross-process concurrency is not protected - the BYOK server in our scenario is a single instance.

 */
const queues = new Map<string, Promise<unknown>>()

export async function withSerial<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve()
  const next = prev.then(() => fn(), () => fn())
  queues.set(key, next.catch(() => undefined))
  try {
    return await next
  }
  finally {
    if (queues.get(key) === next) {
      queues.delete(key)
    }
  }
}

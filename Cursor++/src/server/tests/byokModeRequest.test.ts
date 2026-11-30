import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * BYOK switch request (routesStore.requestByokMode) — idempotent and anti-shake.

 *
 * Regression point: The flip semantic "read current → negate" will "turn off and on" when a click is processed twice (twice within 9ms in actual measurement).

 * After the UI changes to sending the target value, the results of repeated/concurrent requests remain unchanged; repeated requests within 500ms of the old flip entry are discarded.

 *
 * routesStore reads and writes ~/.ccursor/routes.json - test to point HOME to the temporary directory and assert in the first use case

 * The path is indeed located within the temporary directory and never touches the real configuration.

 */
const tmp = mkdtempSync(join(tmpdir(), 'ccursor-byok-mode-'))
const realHome = process.env.HOME
let store: typeof import('../config/routesStore')
let paths: typeof import('../config/paths')

beforeAll(async () => {
  process.env.HOME = tmp
  paths = await import('../config/paths')
  store = await import('../config/routesStore')
  await store.ensureRoutesFile()
})

afterAll(() => {
  process.env.HOME = realHome
  vi.restoreAllMocks()
  rmSync(tmp, { recursive: true, force: true })
})

describe('requestByokMode', () => {
  it('writes only inside the temporary HOME', () => {
    expect(paths.getRoutesFilePath().startsWith(tmp)).toBe(true)
  })

  it('sets a target mode idempotently', async () => {
    await store.setByokMode(0)
    const first = await store.requestByokMode(1, 'test')
    expect(first.changed).toBe(true)
    expect(store.getByokMode()).toBe(1)
    const again = await store.requestByokMode(1, 'test')
    expect(again.changed).toBe(false)
    expect(store.getByokMode()).toBe(1)
  })

  it('does not flip back when the same click is processed twice concurrently', async () => {
    await store.setByokMode(1)
    await Promise.all([store.requestByokMode(0, 'click#1'), store.requestByokMode(0, 'click#2')])
    expect(store.getByokMode()).toBe(0)
  })

  it('drops a repeated legacy toggle within the debounce window', async () => {
    const now = vi.spyOn(Date, 'now')
    now.mockReturnValue(1_000_000)
    await store.setByokMode(0)
    const first = await store.requestByokMode('toggle', 'legacy')
    now.mockReturnValue(1_000_009) // Actual measurement interval 9ms
    const second = await store.requestByokMode('toggle', 'legacy')
    expect(first.changed).toBe(true)
    expect(second.changed).toBe(false)
    expect(store.getByokMode()).toBe(1)

    now.mockReturnValue(1_000_600) // Over 500ms anti-shake window
    const third = await store.requestByokMode('toggle', 'legacy')
    expect(third.changed).toBe(true)
    expect(store.getByokMode()).toBe(0)
    now.mockRestore()
  })
})

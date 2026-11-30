/**
 * Probe test: Verify the function of Cursor's built-in @vscode/sqlite3 native binding.

 *
 * Cursor (Electron) comes with @vscode/sqlite3 module, and the native binding matches Electron ABI.

 * Load from the Cursor app path via createRequire without bundling or recompiling.

 *
 * Verification items:

 * 1. createRequire load path

 * 2. Basic reading and writing (asynchronous callback API)

 * 3. WAL mode support

 * 4. Multiple connections concurrently

 * 5. Resource cleanup

 */
import type { existsSync as ExistsSync } from 'node:fs'
import { unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const CURSOR_APP_PATH = '/Applications/Cursor.app/Contents/Resources/app/'

const fs = require('node:fs') as { existsSync: typeof ExistsSync }

const cursorAppExists = fs.existsSync(CURSOR_APP_PATH)

describe.skipIf(!cursorAppExists)('@vscode/sqlite3 internal module probe', () => {
  let sqlite3: any
  let tmpDbPath = ''

  beforeEach(() => {
    tmpDbPath = join(tmpdir(), `vscode-sqlite3-probe-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
  })

  afterEach(() => {
    try {
      unlinkSync(tmpDbPath)
    }
    catch {}
    try {
      unlinkSync(`${tmpDbPath}-wal`)
    }
    catch {}
    try {
      unlinkSync(`${tmpDbPath}-shm`)
    }
    catch {}
  })

  // ─── 1. Loading verification ───


  it('loads via createRequire from Cursor app path', () => {
    const cursorRequire = createRequire(`${CURSOR_APP_PATH}package.json`)
    sqlite3 = cursorRequire('@vscode/sqlite3')

    expect(sqlite3).toBeTruthy()
    expect(sqlite3.Database).toBeTypeOf('function')
    expect(sqlite3.Statement).toBeTypeOf('function')
    expect(sqlite3.VERSION).toBeTypeOf('string')
  })

  it('exposes SQLite version constants', () => {
    const cursorRequire = createRequire(`${CURSOR_APP_PATH}package.json`)
    sqlite3 = cursorRequire('@vscode/sqlite3')

    expect(sqlite3.VERSION).toMatch(/^\d+\.\d+\.\d+/)
    expect(sqlite3.OK).toBe(0)
    expect(sqlite3.OPEN_READWRITE).toBeTypeOf('number')
    expect(sqlite3.OPEN_CREATE).toBeTypeOf('number')
  })

  // ─── 2. Basic reading and writing ───


  it('opens, writes, reads via async API', async () => {
    const cursorRequire = createRequire(`${CURSOR_APP_PATH}package.json`)
    sqlite3 = cursorRequire('@vscode/sqlite3')

    const result = await new Promise<any[]>((resolve, reject) => {
      const db = new sqlite3.Database(tmpDbPath, (err: Error | null) => {
        if (err)
          return reject(err)

        db.serialize(() => {
          db.run('CREATE TABLE test (id INTEGER PRIMARY KEY, val TEXT)')
          db.run('INSERT INTO test VALUES (?, ?)', [1, 'hello'])
          db.run('INSERT INTO test VALUES (?, ?)', [2, 'world'])
          db.all('SELECT * FROM test ORDER BY id', (queryErr: Error | null, rows: any[]) => {
            if (queryErr)
              return reject(queryErr)
            db.close()
            resolve(rows)
          })
        })
      })
    })

    expect(result).toHaveLength(2)
    expect(result[0]).toEqual({ id: 1, val: 'hello' })
    expect(result[1]).toEqual({ id: 2, val: 'world' })
  })

  it('supports prepared statements with parameter binding', async () => {
    const cursorRequire = createRequire(`${CURSOR_APP_PATH}package.json`)
    sqlite3 = cursorRequire('@vscode/sqlite3')

    const result = await new Promise<any>((resolve, reject) => {
      const db = new sqlite3.Database(tmpDbPath)
      db.serialize(() => {
        db.run('CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)')
        const stmt = db.prepare('INSERT INTO t VALUES (?, ?)')
        stmt.run('foo', 'bar')
        stmt.run('baz', 'qux')
        stmt.finalize()

        db.get('SELECT v FROM t WHERE k = ?', ['foo'], (err: Error | null, row: any) => {
          if (err)
            return reject(err)
          db.close()
          resolve(row)
        })
      })
    })

    expect(result).toEqual({ v: 'bar' })
  })

  // ─── 3. WAL mode verification ───


  it('supports WAL journal mode', async () => {
    const cursorRequire = createRequire(`${CURSOR_APP_PATH}package.json`)
    sqlite3 = cursorRequire('@vscode/sqlite3')

    const result = await new Promise<any>((resolve, reject) => {
      const db = new sqlite3.Database(tmpDbPath, (err: Error | null) => {
        if (err)
          return reject(err)
        db.serialize(() => {
          db.run('PRAGMA journal_mode = WAL')
          db.get('PRAGMA journal_mode', (queryErr: Error | null, row: any) => {
            if (queryErr)
              return reject(queryErr)
            db.close()
            resolve(row)
          })
        })
      })
    })

    expect(result.journal_mode).toBe('wal')
  })

  it('supports busy_timeout pragma', async () => {
    const cursorRequire = createRequire(`${CURSOR_APP_PATH}package.json`)
    sqlite3 = cursorRequire('@vscode/sqlite3')

    const result = await new Promise<any>((resolve, reject) => {
      const db = new sqlite3.Database(tmpDbPath, (err: Error | null) => {
        if (err)
          return reject(err)
        db.serialize(() => {
          db.run('PRAGMA busy_timeout = 5000')
          db.get('PRAGMA busy_timeout', (queryErr: Error | null, row: any) => {
            if (queryErr)
              return reject(queryErr)
            db.close()
            resolve(row)
          })
        })
      })
    })

    expect(result.timeout).toBe(5000)
  })

  // ─── 4. Cross-process concurrency ───


  it('handles concurrent connections to same DB (WAL mode)', async () => {
    const cursorRequire = createRequire(`${CURSOR_APP_PATH}package.json`)
    sqlite3 = cursorRequire('@vscode/sqlite3')

    // 1. First connection initialization + WAL

    await new Promise<void>((resolve, reject) => {
      const db = new sqlite3.Database(tmpDbPath, (err: Error | null) => {
        if (err)
          return reject(err)
        db.serialize(() => {
          db.run('PRAGMA journal_mode = WAL')
          db.run('CREATE TABLE t (id INTEGER, val TEXT)')
          db.run('INSERT INTO t VALUES (1, \'first\')', () => {
            db.close((closeErr: Error | null) => closeErr ? reject(closeErr) : resolve())
          })
        })
      })
    })

    // 2. Open two connections for reading and writing at the same time

    const writeResult = new Promise<void>((resolve, reject) => {
      const db = new sqlite3.Database(tmpDbPath)
      db.serialize(() => {
        db.run('INSERT INTO t VALUES (2, \'second\')', (err: Error | null) => {
          if (err)
            return reject(err)
          db.close((closeErr: Error | null) => closeErr ? reject(closeErr) : resolve())
        })
      })
    })

    const readResult = new Promise<any[]>((resolve, reject) => {
      const db = new sqlite3.Database(tmpDbPath)
      db.all('SELECT * FROM t ORDER BY id', (err: Error | null, rows: any[]) => {
        if (err)
          return reject(err)
        db.close((closeErr: Error | null) => closeErr ? reject(closeErr) : resolve(rows))
      })
    })

    await Promise.all([writeResult, readResult])

    // 3. Verify that both writes are successful

    const finalRows = await new Promise<any[]>((resolve, reject) => {
      const db = new sqlite3.Database(tmpDbPath)
      db.all('SELECT * FROM t ORDER BY id', (err: Error | null, rows: any[]) => {
        if (err)
          return reject(err)
        db.close()
        resolve(rows)
      })
    })

    expect(finalRows.length).toBeGreaterThanOrEqual(2)
    expect(finalRows.find(r => r.id === 1)?.val).toBe('first')
    expect(finalRows.find(r => r.id === 2)?.val).toBe('second')
  })

  // ─── 5. Resource cleanup ───


  it('properly closes and releases file handles', async () => {
    const cursorRequire = createRequire(`${CURSOR_APP_PATH}package.json`)
    sqlite3 = cursorRequire('@vscode/sqlite3')

    // Create → Close → Open again → Verify available

    await new Promise<void>((resolve, reject) => {
      const db = new sqlite3.Database(tmpDbPath, (err: Error | null) => {
        if (err)
          return reject(err)
        db.run('CREATE TABLE t (x INTEGER)', (runErr: Error | null) => {
          if (runErr)
            return reject(runErr)
          db.close((closeErr: Error | null) => closeErr ? reject(closeErr) : resolve())
        })
      })
    })

    // reopen

    const reopened = await new Promise<boolean>((resolve, reject) => {
      const db = new sqlite3.Database(tmpDbPath, (err: Error | null) => {
        if (err)
          return reject(err)
        db.get('SELECT name FROM sqlite_master WHERE type=\'table\' AND name=\'t\'', (queryErr: Error | null, row: any) => {
          if (queryErr)
            return reject(queryErr)
          db.close()
          resolve(!!row)
        })
      })
    })

    expect(reopened).toBe(true)
  })

  // ─── 6. Error handling ───


  it('handles errors via callbacks (not exceptions)', async () => {
    const cursorRequire = createRequire(`${CURSOR_APP_PATH}package.json`)
    sqlite3 = cursorRequire('@vscode/sqlite3')

    const error = await new Promise<Error | null>((resolve) => {
      const db = new sqlite3.Database(tmpDbPath, (err: Error | null) => {
        if (err)
          return resolve(err)
        db.run('INVALID SQL', (runErr: Error | null) => {
          db.close()
          resolve(runErr)
        })
      })
    })

    expect(error).toBeTruthy()
    expect(error?.message).toMatch(/syntax error|near/i)
  })
})

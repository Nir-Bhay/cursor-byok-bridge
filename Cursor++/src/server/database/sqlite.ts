/**
 * SQLite persistence layer — @vscode/sqlite3 (Cursor built-in)

 *
 * Dynamically load @vscode/sqlite3 from the Cursor app path via createRequire,

 * Avoid bundling native modules. The module's native binding already matches Cursor's Electron ABI.

 *
 * API Description:

 * - @vscode/sqlite3 is based on node-sqlite3 and is an asynchronous callback API

 * - This wrapper provides Promise interface (AsyncDatabase / AsyncStatement)

 * - getAgentDatabase() keeps synchronization and returns the opened instance

 * - initDatabase() is asynchronous and must be called first when startServer()

 */
import { existsSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, platform } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { getDatabaseFilePath } from '../config/paths'
import { logger } from '../logger'

// ---------- dynamic require of @vscode/sqlite3 ----------

type Sqlite3Module = any

let sqlite3Module: Sqlite3Module | null = null

/**
 * Candidate Cursor resources/app directory

 *
 * Strategies (by priority):

 *   1. Test env override: CURSOR_APP_ROOT

 *   2. Relative positioning: 3 levels up from the __dirname that extends itself

 *      We install it in <cursorRoot>/resources/app/extensions/cursor2plus/dist/extension.js

 *      __dirname = .../extensions/cursor2plus/dist
 *      ../../.. = .../app  ← target
 *      This is a naturally cross-platform (nothing to do with mac/linux/win), automatic path with the highest priority

 *   3. Platform hard-coded fallback: defensive fallback when 1/2 fail

 *      Includes common installation paths for Windows (per-user / system-wide / scoop)

 */
function getCursorAppCandidates(): string[] {
  const candidates: string[] = []

  const envPath = process.env.CURSOR_APP_ROOT
  if (envPath && existsSync(join(envPath, 'package.json')))
    candidates.push(envPath)

  // Relative expansion of own position inference - a true cross-platform solution

  try {
    const relFromSelf = resolve(__dirname, '..', '..', '..')
    candidates.push(relFromSelf)
  }
  catch {}

  const home = homedir()
  switch (platform()) {
    case 'darwin':
      candidates.push(
        '/Applications/Cursor.app/Contents/Resources/app',
        join(home, 'Applications/Cursor.app/Contents/Resources/app'),
      )
      break
    case 'linux':
      candidates.push(
        '/opt/Cursor/resources/app',
        '/opt/cursor/resources/app',
        '/usr/share/cursor/resources/app',
        '/usr/lib/cursor/resources/app',
        join(home, '.local/share/cursor/resources/app'),
      )
      break
    case 'win32': {
      const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
      const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
      const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
      candidates.push(
        join(localAppData, 'Programs', 'cursor', 'resources', 'app'),
        join(localAppData, 'Programs', 'Cursor', 'resources', 'app'),
        join(programFiles, 'Cursor', 'resources', 'app'),
        join(programFilesX86, 'Cursor', 'resources', 'app'),
        join(home, 'scoop', 'apps', 'cursor', 'current', 'resources', 'app'),
      )
      break
    }
  }

  return candidates
}

function loadSqlite3(): Sqlite3Module {
  if (sqlite3Module)
    return sqlite3Module

  const candidates = getCursorAppCandidates()
  const tried: Array<{ path: string, error: string }> = []

  for (const candidate of candidates) {
    const pkgJson = join(candidate, 'package.json')
    if (!existsSync(pkgJson)) {
      tried.push({ path: candidate, error: 'no package.json' })
      continue
    }
    try {
      const req = createRequire(pkgJson)
      const mod = req('@vscode/sqlite3')
      logger.info({ source: candidate }, '[DB] loaded @vscode/sqlite3 from Cursor app')
      sqlite3Module = mod
      return mod
    }
    catch (e) {
      tried.push({ path: candidate, error: (e as Error).message })
    }
  }

  logger.error({ tried }, '[DB] failed to load @vscode/sqlite3 from any candidate')
  throw new Error(
    `Failed to load @vscode/sqlite3. Tried ${candidates.length} paths — see logs.`
    + ' Set CURSOR_APP_ROOT env var to override.',
  )
}

// ---------- wrapper types ----------

export interface RunResult {
  lastID: number
  changes: number
}

export interface AsyncStatement {
  run: (params?: unknown) => Promise<RunResult>
  get: <T = unknown>(params?: unknown) => Promise<T | undefined>
  all: <T = unknown>(params?: unknown) => Promise<T[]>
  finalize: () => Promise<void>
}

export interface AsyncDatabase {
  prepare: (sql: string) => AsyncStatement
  exec: (sql: string) => Promise<void>
  run: (sql: string, params?: unknown) => Promise<RunResult>
  get: <T = unknown>(sql: string, params?: unknown) => Promise<T | undefined>
  all: <T = unknown>(sql: string, params?: unknown) => Promise<T[]>
  transaction: <T>(fn: () => Promise<T>) => Promise<T>
  close: () => Promise<void>
}

// ---------- wrapper implementation ----------

function wrapStatement(stmt: any): AsyncStatement {
  return {
    run(params?: unknown): Promise<RunResult> {
      return new Promise((resolve, reject) => {
        const cb = function (this: any, err: Error | null) {
          if (err)
            reject(err)
          else resolve({ lastID: this.lastID as number, changes: this.changes as number })
        }
        if (params === undefined)
          stmt.run(cb)
        else
          stmt.run(params, cb)
      })
    },
    get<T = unknown>(params?: unknown): Promise<T | undefined> {
      return new Promise((resolve, reject) => {
        const cb = (err: Error | null, row: T | undefined) => {
          if (err)
            reject(err)
          else resolve(row)
        }
        if (params === undefined)
          stmt.get(cb)
        else
          stmt.get(params, cb)
      })
    },
    all<T = unknown>(params?: unknown): Promise<T[]> {
      return new Promise((resolve, reject) => {
        const cb = (err: Error | null, rows: T[] | undefined) => {
          if (err)
            reject(err)
          else resolve(rows || [])
        }
        if (params === undefined)
          stmt.all(cb)
        else
          stmt.all(params, cb)
      })
    },
    finalize(): Promise<void> {
      return new Promise((resolve, reject) => {
        stmt.finalize((err: Error | null) => err ? reject(err) : resolve())
      })
    },
  }
}

function wrapDatabase(rawDb: any): AsyncDatabase {
  const db: AsyncDatabase = {
    prepare(sql: string): AsyncStatement {
      return wrapStatement(rawDb.prepare(sql))
    },
    exec(sql: string): Promise<void> {
      return new Promise((resolve, reject) => {
        rawDb.exec(sql, (err: Error | null) => err ? reject(err) : resolve())
      })
    },
    run(sql: string, params?: unknown): Promise<RunResult> {
      return new Promise((resolve, reject) => {
        const cb = function (this: any, err: Error | null) {
          if (err)
            reject(err)
          else resolve({ lastID: this.lastID as number, changes: this.changes as number })
        }
        if (params === undefined)
          rawDb.run(sql, cb)
        else
          rawDb.run(sql, params, cb)
      })
    },
    get<T = unknown>(sql: string, params?: unknown): Promise<T | undefined> {
      return new Promise((resolve, reject) => {
        const cb = (err: Error | null, row: T | undefined) => {
          if (err)
            reject(err)
          else resolve(row)
        }
        if (params === undefined)
          rawDb.get(sql, cb)
        else
          rawDb.get(sql, params, cb)
      })
    },
    all<T = unknown>(sql: string, params?: unknown): Promise<T[]> {
      return new Promise((resolve, reject) => {
        const cb = (err: Error | null, rows: T[] | undefined) => {
          if (err)
            reject(err)
          else resolve(rows || [])
        }
        if (params === undefined)
          rawDb.all(sql, cb)
        else
          rawDb.all(sql, params, cb)
      })
    },
    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      // Manual BEGIN/COMMIT/ROLLBACK, note that the db operation within fn must strictly await

      await db.exec('BEGIN')
      try {
        const result = await fn()
        await db.exec('COMMIT')
        return result
      }
      catch (e) {
        try {
          await db.exec('ROLLBACK')
        }
        catch {}
        throw e
      }
    },
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        rawDb.close((err: Error | null) => err ? reject(err) : resolve())
      })
    },
  }
  return db
}

// ---------- module state ----------

let db: AsyncDatabase | null = null
let dbPath: string | null = null

export function resolveAgentDatabasePath(): string {
  return process.env.BYOK_AGENT_DB_PATH || getDatabaseFilePath()
}

async function initializeSchema(database: AsyncDatabase): Promise<void> {
  // WAL mode + performance pragmas

  await database.exec('PRAGMA journal_mode = WAL')
  await database.exec('PRAGMA synchronous = NORMAL')
  await database.exec('PRAGMA foreign_keys = ON')
  await database.exec('PRAGMA busy_timeout = 5000')

  await database.exec(`
    CREATE TABLE IF NOT EXISTS agent_blobs (
      blob_id TEXT PRIMARY KEY,
      blob_data TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_accessed_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversation_checkpoints (
      conversation_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'committed',
      root_blob_ids_json TEXT NOT NULL,
      turn_blob_ids_json TEXT NOT NULL DEFAULT '[]',
      summary_archive_ids_json TEXT NOT NULL,
      used_tokens INTEGER NOT NULL,
      max_tokens INTEGER NOT NULL,
      mode TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, kind)
    );

    CREATE INDEX IF NOT EXISTS idx_agent_blobs_last_accessed_at
      ON agent_blobs(last_accessed_at);

    CREATE INDEX IF NOT EXISTS idx_conversation_checkpoints_updated_at
      ON conversation_checkpoints(updated_at);

    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      truncation_bubble_id_inclusive TEXT NOT NULL,
      resume_bubble_id_inclusive TEXT NOT NULL,
      previous_summary_bubble_id TEXT NOT NULL,
      summary_text TEXT NOT NULL,
      includes_tool_results INTEGER NOT NULL,
      strategy TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, kind, truncation_bubble_id_inclusive)
    );

    CREATE INDEX IF NOT EXISTS idx_conversation_summaries_lookup
      ON conversation_summaries(conversation_id, kind, updated_at DESC);
  `)

  // ── Schema migration: conversation_checkpoints adds kind column ──

  // The old table's PRIMARY KEY is conversation_id (single column), the new table requires (conversation_id, kind) composite key.

  // SQLite does not support ALTER PRIMARY KEY and can only rebuild the table.

  try {
    await database.get(`SELECT kind FROM conversation_checkpoints LIMIT 1`)
  }
  catch {
    // kind column does not exist → old schema, needs to be migrated

    await database.exec(`
      ALTER TABLE conversation_checkpoints RENAME TO conversation_checkpoints_old;
      CREATE TABLE conversation_checkpoints (
        conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'committed',
        root_blob_ids_json TEXT NOT NULL,
        turn_blob_ids_json TEXT NOT NULL DEFAULT '[]',
        summary_archive_ids_json TEXT NOT NULL,
        used_tokens INTEGER NOT NULL,
        max_tokens INTEGER NOT NULL,
        mode TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (conversation_id, kind)
      );
      INSERT INTO conversation_checkpoints
        SELECT conversation_id, 'committed', root_blob_ids_json, '[]', summary_archive_ids_json,
               used_tokens, max_tokens, mode, updated_at
        FROM conversation_checkpoints_old;
      DROP TABLE conversation_checkpoints_old;
    `)
  }

  // ── Schema migration: conversation_checkpoints added turn_blob_ids_json column ──

  try {
    await database.get(`SELECT turn_blob_ids_json FROM conversation_checkpoints LIMIT 1`)
  }
  catch {
    await database.exec(`
      ALTER TABLE conversation_checkpoints
      ADD COLUMN turn_blob_ids_json TEXT NOT NULL DEFAULT '[]';
    `)
  }
}

/**
 * Initialize DB asynchronously. Must be called before getAgentDatabase() is used for the first time.

 * Called in startServer().

 */
export async function initDatabase(): Promise<void> {
  const nextPath = resolveAgentDatabasePath()
  if (db && dbPath === nextPath)
    return

  if (db) {
    await db.close()
    db = null
  }

  mkdirSync(dirname(nextPath), { recursive: true })

  const sqlite3 = loadSqlite3()
  const rawDb = await new Promise<unknown>((resolve, reject) => {
    const instance = new (sqlite3 as any).Database(nextPath, (err: Error | null) => {
      if (err)
        reject(err)
      else resolve(instance)
    })
  })

  db = wrapDatabase(rawDb)
  dbPath = nextPath
  await initializeSchema(db)
  logger.info({ agentDbPath: nextPath }, '[DB] agent sqlite persistence ready')
}

/**
 * Synchronously obtain the initialized DB instance.

 * You must ensure that initDatabase() has completed before calling.

 */
export function getAgentDatabase(): AsyncDatabase {
  if (!db) {
    throw new Error('Database not initialized. Call initDatabase() first.')
  }
  return db
}

export async function closeAgentDatabase(): Promise<void> {
  if (!db)
    return
  await db.close()
  db = null
  dbPath = null
}

/**
 * For testing: Shut down and rebuild the DB instance.

 *
 * Semantics equivalent to close + init - test after each setUp call,

 * getAgentDatabase() is available immediately, no need to explicitly await initDatabase().

 *
 * This is the test code of "directly accessing DB after resetForTests" in the old server warehouse

 * You can import it as is, just wrap the call point into async/await.

 */
export async function resetAgentDatabaseForTests(): Promise<void> {
  await closeAgentDatabase()
  await initDatabase()
}

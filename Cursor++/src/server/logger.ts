/**
 * Extension-embedded logger
 *
 * pino output bridged to VS Code LogOutputChannel (native color + level filtering).

 * Call initLogger(sink) initialization in extension activate().

 *
 * Log flow direction (distributed by AsyncLocalStorage context):

 *   Within the request processing chain (als has windowId):

 *     pino.info(...) → channelStream → pushFn(windowId, entry)
 *     → Only send SSE connections to this windowId (per-window)

 *
 *   Outside the request processing chain (als no context, system logs such as startup/configuration changes):

 *     pino.info(...) → channelStream
 *     → sink[level](msg)    (server owner LogOutputChannel)
 *     → broadcastFn(entry) (SSE broadcasts to all windows)

 */
import type { Writable as WritableType } from 'node:stream'

import { AsyncLocalStorage } from 'node:async_hooks'
import { createWriteStream, existsSync, mkdirSync } from 'node:fs'
import { Writable } from 'node:stream'
import pino from 'pino'
import { getLogsDir } from './config/paths'

export const LOG_FILE = '(embedded)'
export const STREAM_LOG_FILE = '(embedded)'

/** Log level string — aligned with LogOutputChannel method name */

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error'

export interface LogEntry {
  level: LogLevel
  msg: string
}

/** server owner writes locally (LogOutputChannel.trace/debug/info/warn/error) */

type LogSink = (level: LogLevel, msg: string) => void
let sinkFn: LogSink | null = null

/** SSE broadcast callback — push structured entries to all connected windows */

let broadcastFn: ((entry: LogEntry) => void) | null = null

/** SSE per-window push — only sent to connections with specified windowId */

let pushFn: ((windowId: number, entry: LogEntry) => void) | null = null

/** Query whether windowId has SSE subscribers */

let hasSubscriberFn: ((windowId: number) => boolean) | null = null

// ── Agent Window orphan log (directly placed without SSE subscriber's windowId) ──

const orphanStreams = new Map<number, WritableType>()

function getOrphanStream(windowId: number): WritableType {
  let s = orphanStreams.get(windowId)
  if (s)
    return s
  const dir = getLogsDir()
  if (!existsSync(dir))
    mkdirSync(dir, { recursive: true })
  s = createWriteStream(`${dir}/agent-${windowId}.log`, { flags: 'a' })
  orphanStreams.set(windowId, s)
  return s
}

function writeOrphanLog(windowId: number, entry: LogEntry): void {
  const ts = new Date().toISOString()
  const line = `${ts} [${entry.level.toUpperCase()}] ${entry.msg}\n`
  try {
    getOrphanStream(windowId).write(line)
  }
  catch {}
}

/** Request context—through AsyncLocalStorage throughout the entire processing chain */

interface LogContext {
  windowId: number
}
const als = new AsyncLocalStorage<LogContext>()

/** Bind the windowId context of the request (wrapped mode), all internal logger calls will be associated with this window */

export function withWindowId<T>(windowId: number, fn: () => T): T {
  return als.run({ windowId }, fn)
}

/**
 * Synchronously enter the windowId context (applies to Fastify onRequest hook).

 * enterWith will replace the current async context with the new store, which can be read in the same async chain subsequently.

 */
export function enterWindowContext(windowId: number): void {
  als.enterWith({ windowId })
}

function numericLevelToLabel(level: number): LogLevel {
  if (level <= 10)
    return 'trace'
  if (level <= 20)
    return 'debug'
  if (level <= 30)
    return 'info'
  if (level <= 40)
    return 'warn'
  return 'error'
}

// Custom writable stream — parse pino JSON and distribute by AsyncLocalStorage context

const channelStream = new Writable({
  write(chunk, _encoding, callback) {
    const line = chunk.toString().trim()
    if (!line) {
      callback()
      return
    }

    let level: LogLevel = 'info'
    let msg = line
    try {
      const obj = JSON.parse(line)
      level = numericLevelToLabel(obj.level)
      const baseMsg = obj.msg || ''
      const extra = Object.keys(obj)
        .filter(k => !['level', 'time', 'pid', 'hostname', 'msg'].includes(k))
        .reduce((o, k) => {
          o[k] = obj[k]
          return o
        }, {} as Record<string, unknown>)
      const extraStr = Object.keys(extra).length > 0 ? ` ${JSON.stringify(extra)}` : ''
      msg = `${baseMsg}${extraStr}`
    }
    catch {
      // Not JSON, as is as info

    }

    const ctx = als.getStore()
    if (ctx && pushFn) {
      // within request context → per-window push

      pushFn(ctx.windowId, { level, msg })
      // No SSE subscriber (Agent Window) → direct placement

      if (hasSubscriberFn && !hasSubscriberFn(ctx.windowId))
        writeOrphanLog(ctx.windowId, { level, msg })
    }
    else {
      // Out of request (start/config change/unmapped request) → sink + broadcast

      if (sinkFn)
        sinkFn(level, msg)
      if (broadcastFn)
        broadcastFn({ level, msg })
    }

    callback()
  },
})

// pino level set to trace (emit all) — filtering is handed over to LogOutputChannel (independent per window)

// Users switch through the VS Code command "Developer: Set Log Level..." or the Output panel UI

export const logger = pino({ level: 'trace' }, channelStream)
export const streamLogger = pino({ level: 'trace' }, channelStream)

/**
 * Connect LogOutputChannel. Called in extension.activate().

 * sink signature: (level, msg) => channel[level](msg)

 */
export function initLogger(sink: LogSink): void {
  sinkFn = sink
}

/** Set SSE broadcast callback — called after the server starts */

export function setLogBroadcast(fn: (entry: LogEntry) => void): void {
  broadcastFn = fn
}

/** Set per-window SSE push callback - called after server starts */

export function setLogPush(fn: (windowId: number, entry: LogEntry) => void): void {
  pushFn = fn
}

/** Set subscriber query callback — used to distinguish Editor (with SSE) vs Agent Window (without SSE, disk placement) */

export function setLogSubscriberCheck(fn: (windowId: number) => boolean): void {
  hasSubscriberFn = fn
}

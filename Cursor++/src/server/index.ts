import type { LogEntry, LogLevel } from './logger'
import type { RuntimeConfigInit } from './runtime-config'
import { fastifyConnectPlugin } from '@connectrpc/connect-fastify'
import cors from '@fastify/cors'
/**
 * Embedded BYOK Server — Fastify + ConnectRPC
 *
 * Runs within the extension host process and manages the life cycle through startServer/stopServer.

 */
import Fastify from 'fastify'
import { ensureProvidersFile } from './config/providersStore'
import { ensureRoutesFile, loadRoutes, requestByokMode } from './config/routesStore'
import { closeAgentDatabase, initDatabase } from './database/sqlite'
import { enterWindowContext, logger, setLogBroadcast, setLogPush, setLogSubscriberCheck } from './logger'
import { initRuntimeConfig } from './runtime-config'
import routes from './services'

const RE_CONNECT_RPC_PATH = /\/([^/]+)\/(\w+)$/

/**
 * High frequency polling endpoint - fixed trace level (not visible by default).

 *
 * - /auth/full_stripe_profile, /auth/stripe_profile: Cursor subscription status polling

 *
 * The throttling mechanism has been removed: trace levels are filtered out by LogOutputChannel by default,

 * When turning on trace, users need to face all the details themselves and no longer aggregate them.

 */
const TRACE_PATHS = new Set([
  '/auth/full_stripe_profile',
  '/auth/stripe_profile',
])

let app: any = null

// ── SSE log distribution (per-windowId) ──

//
// windowId is read directly from the request header x-client-wid — injected by renderer inject-patch,

// Value comes from window.vscodeWindowId. Extension host side resolves VSCODE_PROCESS_TITLE

// [N-M] in gets the same N, naturally aligned on both sides, without any mapping table.


/** windowId → SSE response set (extension host subscription) */

const logStreams = new Map<number, Set<any>>()

/** Query whether the windowId has an SSE subscriber (Editor window has it, Agent Window does not) */

export function hasLogSubscriber(windowId: number): boolean {
  const s = logStreams.get(windowId)
  return !!s && s.size > 0
}

/** Push structured logs to all SSE connections with the specified windowId */

export function pushLog(windowId: number, entry: LogEntry): void {
  const streams = logStreams.get(windowId)
  if (!streams || streams.size === 0)
    return
  const data = `data: ${JSON.stringify(entry)}\n\n`
  for (const reply of streams) {
    try {
      reply.raw.write(data)
    }
    catch {
      streams.delete(reply)
    }
  }
}

/** Broadcast structured logs (system-level logs, no specific windowId) to all SSE connections */

export function broadcastLog(entry: LogEntry): void {
  const data = `data: ${JSON.stringify(entry)}\n\n`
  for (const [, streams] of logStreams) {
    for (const reply of streams) {
      try {
        reply.raw.write(data)
      }
      catch {
        streams.delete(reply)
      }
    }
  }
}

/** Read windowId from request header x-client-wid (injected by inject-patch) */

function resolveWindowId(req: any): number | null {
  const v = req.headers['x-client-wid']
  if (typeof v !== 'string')
    return null
  const n = Number.parseInt(v, 10)
  return Number.isNaN(n) ? null : n
}

/**
 * Refresh signal — pushed to all renderers via the /byok/events SSE endpoint.

 *
 * Trigger link:

 *   extension toggleByok command / providers.json / routes.json changes

 *     → bumpRefreshSignal()
 *     → Push "event: refresh" to all connected renderers SSE

 *     → renderer EventSource listens for refresh event

 *     → globalThis.__byokRefreshModels()
 *     → globalThis.__byokAiSvc.refreshDefaultModels() (reference leaked when rewritten by patch-inject string)

 *     → Client model selector automatically refreshes

 *
 * Replaced earlier polling scheme (renderer GET /byok/refresh-signal + counter every 3s vs.).

 * Push mode has zero heartbeat, which eliminates trace-level polling noise and provides more timely response.

 */
const refreshEventStreams = new Set<any>()

let refreshDebounceTimer: ReturnType<typeof setTimeout> | null = null

export function bumpRefreshSignal(): void {
  if (refreshDebounceTimer)
    clearTimeout(refreshDebounceTimer)
  refreshDebounceTimer = setTimeout(() => {
    refreshDebounceTimer = null
    let sent = 0
    for (const reply of refreshEventStreams) {
      try {
        reply.raw.write(`event: refresh\ndata: {}\n\n`)
        sent++
      }
      catch {
        refreshEventStreams.delete(reply)
      }
    }
    logger.info({ connections: sent }, '[SRV] refresh signal pushed')
  }, 500)
}

/**
 * Model list refresh after BYOK switch/routing change: immediately (after 500ms anti-shake) once + once after stabilization.

 *
 * Why reissue: Cursor's aiService._availableModelsFetch merges "in progress" requests by coalesceKey.

 * The key (authId / teamId / subscription / request body) does not contain BYOK status.Sent to official before switching、Requests that have not yet been returned

 * (Official response measured 0.7–1s) will be refreshed, merged and reused after switching, and the old list is obtained - the measured Agent Window is misaligned in about 1s.

 * Both completion logs share the same catalogRequestId. The reissued refresh is initiated after the old request returns, ensuring eventual consistency.

 *
 * Continuous calls will postpone the reissue time (REST / command / onRoutesChange may be triggered successively), and each round of changes will be pushed up to twice.

 */
const SETTLE_REFRESH_MS = 1500
let settleRefreshTimer: ReturnType<typeof setTimeout> | null = null

export function bumpRefreshSignalForModeChange(): void {
  bumpRefreshSignal()
  if (settleRefreshTimer)
    clearTimeout(settleRefreshTimer)
  settleRefreshTimer = setTimeout(() => {
    settleRefreshTimer = null
    bumpRefreshSignal()
  }, SETTLE_REFRESH_MS)
}

/**
 * Push redirect list changes to all renderer SSEs.

 *
 * _restPaths / _restSet in the globalThis.fetch wrapper of inject-patch are hard-coded during installation.

 * Does not change with routes.json runtime. After toggle BYOK, you need to push the new list through SSE to the renderer

 * Hot update, otherwise /auth/poll will still be intercepted locally in OFF mode, blocking the real login process.

 *
 * Two events:

 *   - `event: routes` REST paths (without "REST:" prefix) - inject-patch replaces _restPaths + _restSet

 *   - `event: rpc-routes` ConnectRPC rules (service or service/method) - hook glass window since rev2

 *     Based on this, the hit RPC is directly sent to the local in the renderer layer (Agent Window bypasses the extended host routing, Issue #34).

 *     The old version of hook ignores unknown events, and the old and new versions are compatible with each other. The rule is empty when BYOK OFF → renderer does not do any routing.

 */
export function splitRedirect(redirect: string[]): { restPaths: string[], rpcRules: string[] } {
  const restPaths: string[] = []
  const rpcRules: string[] = []
  for (const r of redirect) {
    if (r.startsWith('REST:'))
      restPaths.push(r.slice(5))
    else
      rpcRules.push(r)
  }
  return { restPaths, rpcRules }
}

function writeRoutesEvents(reply: any, redirect: string[]): void {
  const { restPaths, rpcRules } = splitRedirect(redirect)
  reply.raw.write(`event: routes\ndata: ${JSON.stringify(restPaths)}\n\n`)
  reply.raw.write(`event: rpc-routes\ndata: ${JSON.stringify(rpcRules)}\n\n`)
}

export function pushRoutesUpdate(redirect: string[]): void {
  let sent = 0
  for (const reply of refreshEventStreams) {
    try {
      writeRoutesEvents(reply, redirect)
      sent++
    }
    catch {
      refreshEventStreams.delete(reply)
    }
  }
  const { restPaths, rpcRules } = splitRedirect(redirect)
  logger.info({ connections: sent, restPaths: restPaths.length, rpcRules: rpcRules.length }, '[SRV] routes update pushed')
}

export interface StartServerOptions extends RuntimeConfigInit {}

export async function startServer(opts: StartServerOptions): Promise<{ host: string, port: number }> {
  if (app) {
    throw new Error('Server already running')
  }

  await initRuntimeConfig(opts)
  await ensureRoutesFile()
  await ensureProvidersFile()
  await initDatabase()

  const host = opts.host || '127.0.0.1'
  const port = opts.port || 39831

  const server = Fastify({
    loggerInstance: logger,
    disableRequestLogging: true,
    bodyLimit: 10 * 1024 * 1024,
  })

  // onRequest: bind windowId to AsyncLocalStorage, and follow the entire processing chain

  // Logger calls are automatically routed to the correct window (per-window SSE push)

  server.addHook('onRequest', (req, _reply, done) => {
    const wid = resolveWindowId(req)
    if (wid !== null)
      enterWindowContext(wid)
    done()
  })

  // Request logging — Output via logger.xxx(), by AsyncLocalStorage context

  // (Set in onRequest hook) Automatically route to correct windowId SSE connection.

  //
  // The format is unified as "[CATEGORY] subject → status (time-consuming)":

  //   - [GRPC]  aiserver.v1.AiService/AvailableModels → 200 (5ms)
  //   - [GET]   /byok/refresh-signal → 200 (0ms)
  //   - [POST]  /auth/logout → 200 (1ms)
  //
  // Judgment order (order is important):

  //   0. OPTIONS (CORS preflight) → trace, not based on RPC statistics (otherwise there will be a lot of misleading "→ 204" in the log)

  //   1. TRACE_PATHS takes precedence - high-frequency polling endpoints will be mismatched by RE_CONNECT_RPC_PATH

  //      (e.g. /auth/full_stripe_profile → capture auth/full_stripe_profile), must be intercepted first.

  //   2. ConnectRPC service name matching - the service segment must contain dots (aiserver.v1.AiService),

  //      Differentiate from flat REST paths.

  //   3. Other REST endpoints → debug

  server.addHook('onResponse', (req, reply, done) => {
    const url = req.url
    const status = reply.statusCode
    const rt = reply.elapsedTime?.toFixed(0) ?? '?'

    // CORS preflight (triggered when the renderer layer directly sends a local Connect request) - not RPC, not counted in [GRPC]

    if (req.method === 'OPTIONS') {
      logger.trace(`[OPTIONS] ${url} → ${status} (${rt}ms)`)
      done()
      return
    }

    if (TRACE_PATHS.has(url)) {
      logger.trace(`[${req.method}] ${url} → ${status} (${rt}ms)`)
      done()
      return
    }

    const match = url.match(RE_CONNECT_RPC_PATH)
    if (match && match[1].includes('.')) {
      const [, svc, method] = match
      const shortSvc = svc.split('.').pop()
      const level: LogLevel = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info'
      logger[level](`[GRPC] ${shortSvc}/${method} → ${status} (${rt}ms)`)
      done()
      return
    }

    logger.debug(`[${req.method}] ${url} → ${status} (${rt}ms)`)
    done()
  })

  // maxAge: Preflight results are cached for 10 minutes (by default, Chromium only caches 5s, and the local Connect request of the glass window will frequently require an additional OPTIONS round trip)

  await server.register(cors, { origin: true, maxAge: 600 })
  await server.register(fastifyConnectPlugin, { routes })

  // ── SSE log streaming + window registration ──


  // Diagnostic endpoint - View SSE connection status (log-stream per-window + events broadcast)

  server.get('/byok/debug', async () => ({
    logStreams: Array.from(logStreams.entries()).map(([wid, set]) => ({
      windowId: wid,
      connections: set.size,
    })),
    refreshEventConnections: refreshEventStreams.size,
  }))

  // SSE public header — reply.raw.writeHead bypasses Fastify pipeline,

  // CORS header must be included manually (renderer EventSource is subject to browser CORS policy)

  const sseHeaders = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
    'X-Accel-Buffering': 'no',
  }

  // Extension host SSE subscription — per-windowId log stream

  server.get('/byok/log-stream', async (req, reply) => {
    const wid = Number((req.query as any).windowId)
    if (Number.isNaN(wid)) {
      reply.code(400).send({ error: 'windowId required' })
      return
    }
    if (!logStreams.has(wid))
      logStreams.set(wid, new Set())
    logStreams.get(wid)!.add(reply)

    reply.raw.writeHead(200, sseHeaders)
    reply.raw.write(`data: ${JSON.stringify(`[INFO] log stream connected (windowId=${wid})`)}\n\n`)
    // hijack: Don't let Fastify close response

    reply.hijack()

    req.raw.on('close', () => {
      logStreams.get(wid)?.delete(reply)
    })
  })

  // Renderer SSE subscription — refresh event push (triggers model list refresh when BYOK mode / providers change)

  // Broadcast: All renderers subscribe to the same stream, without filtering by window.

  // Because providers / routes changes are global events, each window needs to be refreshed.

  server.get('/byok/events', async (req, reply) => {
    refreshEventStreams.add(reply)
    reply.raw.writeHead(200, sseHeaders)
    reply.raw.write(`: connected\n\n`)
    // Immediately push the current redirect list (REST + ConnectRPC) — inject-patch initially only contains BASE,

    // It is necessary to push the complete list after the server is ready to intercept the BYOK path.

    writeRoutesEvents(reply, loadRoutes().redirect)
    reply.hijack()

    req.raw.on('close', () => {
      refreshEventStreams.delete(reply)
    })
  })

  // BYOK switch — renderer (glass sidebar) called via fetch

  // POST /byok/mode {byokMode: 0|1, source?}: idempotent set to target value (hook glass button since rev2)

  // POST /byok/toggle: Toggle entry for the old version of hook, 500ms anti-shake (see routesStore.requestByokMode)

  const applyRestByokRequest = async (target: 0 | 1 | 'toggle', source: string) => {
    const { routes: next, changed } = await requestByokMode(target, source)
    if (changed) {
      pushRoutesUpdate(next.redirect)
      bumpRefreshSignalForModeChange()
    }
    logger.info({ byokMode: next.byokMode, changed, source }, '[SRV] BYOK mode request via REST')
    return { byokMode: next.byokMode, changed }
  }
  server.post('/byok/mode', async (req, reply) => {
    const body = (req.body ?? {}) as { byokMode?: unknown, source?: unknown }
    if (body.byokMode !== 0 && body.byokMode !== 1) {
      reply.code(400)
      return { error: 'byokMode must be 0 or 1' }
    }
    return applyRestByokRequest(body.byokMode, `rest:${typeof body.source === 'string' ? body.source : 'mode'}`)
  })
  server.post('/byok/toggle', async () => applyRestByokRequest('toggle', 'rest:toggle'))

  // Fake auth endpoints
  server.get('/health', async () => ({ ok: true, mode: 'byok' }))

  server.get('/auth/full_stripe_profile', async () => ({
    membershipType: 'ultra',
    paymentId: 'byok_local',
    subscriptionStatus: 'active',
    verifiedStudent: false,
    trialEligible: false,
    trialLengthDays: 0,
    isOnStudentPlan: false,
    isOnBillableAuto: false,
    customerBalance: null,
    trialWasCancelled: false,
    isTeamMember: false,
    teamMembershipType: null,
    individualMembershipType: 'ultra',
    lastPaymentFailed: false,
    pendingCancellationDate: null,
    isYearlyPlan: false,
  }))

  server.get('/auth/stripe_profile', async (_req, reply) => {
    reply.type('text/plain').send('byok_local')
  })

  server.get('/auth/has_valid_payment_method', async () => ({ hasValidPaymentMethod: true }))
  server.post('/auth/logout', async () => ({ ok: true }))
  server.get('/auth/poll', async () => ({ accessToken: 'byok-token', authId: 'byok-user' }))

  // Log distribution callback: within request → pushLog (per-window), outside request → broadcastLog (all windows)

  setLogBroadcast(broadcastLog)
  setLogPush(pushLog)
  setLogSubscriberCheck(hasLogSubscriber)

  try {
    await server.listen({ port, host })
  }
  catch (err) {
    app = null
    try {
      await server.close()
    }
    catch { /* noop */ }
    try {
      await closeAgentDatabase()
    }
    catch { /* noop */ }
    throw err
  }
  app = server
  logger.info(`[SRV] listening at http://${host}:${port}`)

  return { host, port }
}

export function broadcastShutdown(): void {
  const msg = `event: shutdown\ndata: {}\n\n`
  for (const [, streams] of logStreams) {
    for (const reply of streams) {
      try {
        reply.raw.write(msg)
      }
      catch { /* noop */ }
    }
  }
  for (const reply of refreshEventStreams) {
    try {
      reply.raw.write(msg)
    }
    catch { /* noop */ }
  }
  logger.info('[SRV] shutdown broadcast sent')
}

export async function stopServer(): Promise<void> {
  if (!app)
    return
  const server = app
  app = null
  if (settleRefreshTimer) {
    clearTimeout(settleRefreshTimer)
    settleRefreshTimer = null
  }
  broadcastShutdown()
  try {
    await server.close()
  }
  finally {
    await closeAgentDatabase()
  }
}

export function isServerRunning(): boolean {
  return app !== null
}

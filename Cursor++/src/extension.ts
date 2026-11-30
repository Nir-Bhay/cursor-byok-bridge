import type { ByokMode } from './server/data/defaults'
import { createWriteStream, existsSync, mkdirSync } from 'node:fs'
import * as http from 'node:http'
import * as vscode from 'vscode'
import { bumpRefreshSignal, bumpRefreshSignalForModeChange, pushRoutesUpdate, startServer, stopServer } from './server'
import { getServerConfig } from './server/config'
import { getLogsDir, getProvidersFilePath, getSessionLogFilePath } from './server/config/paths'
import { ensureProvidersFile, onProvidersChange, startProvidersWatcher, stopProvidersWatcher } from './server/config/providersStore'
import { ensureRoutesFile, loadRoutes, onRoutesChange, requestByokMode, startRoutesWatcher, stopRoutesWatcher } from './server/config/routesStore'
import { isLikelyWindowsMsvcMissing, preflightSupermarkdown, setSupermarkdownNativeErrorNotifier } from './server/handlers/agent/supermarkdown'
import { resetProviderInstanceCache } from './server/handlers/llm/providerRuntime'
import { initLogger } from './server/logger'
import { getRoutesFilePath } from './server/routes'
import { PanelProvider } from './ui/panel-provider'
import { getState, onStateChange, probeByokServer, refreshState, setFileLogState } from './ui/state'
import { startUpdateCheck, stopUpdateCheck } from './update-check'

let outputChannel: vscode.LogOutputChannel
let statusBarItem: vscode.StatusBarItem

// Window ID — extracted from [N-M] of VSCODE_PROCESS_TITLE, declared ahead of time for initLogFilePath to read

let myWindowId: number | null = null

type SseLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error'
interface SseLogEntry { level: SseLogLevel, msg: string }

// ── File Logger ──────────────────────────────────────────────────
//
// Per-window log file: Each Cursor window instance writes its own independent file,

// Avoid concurrent write conflicts among multiple instances. Switch state is stored in globalState (per-instance debug preference,

// should not be synchronized across instances).

//
// File path: ~/.ccursor/logs/${windowId}-${workspace}.log

// Lazy initialization: writeStream and logs directories are only created on first write

//
const GLOBAL_STATE_FILE_LOG_KEY = 'cursor2plus.fileLogEnabled'

let fileLogEnabled = false
let logFilePath = ''
let logFileStream: NodeJS.WritableStream | null = null

function initLogFilePath(context: vscode.ExtensionContext): void {
  const wid = myWindowId ?? 0
  const workspace = vscode.workspace.name || 'no-workspace'
  logFilePath = getSessionLogFilePath(wid, workspace)
  fileLogEnabled = context.globalState.get<boolean>(GLOBAL_STATE_FILE_LOG_KEY, false)
}

function ensureLogFileStream(): NodeJS.WritableStream | null {
  if (logFileStream)
    return logFileStream
  try {
    const dir = getLogsDir()
    if (!existsSync(dir))
      mkdirSync(dir, { recursive: true })
    logFileStream = createWriteStream(logFilePath, { flags: 'a' })
    return logFileStream
  }
  catch (err) {
    outputChannel.error(`[SRV] file log init failed: ${(err as Error).message}`)
    return null
  }
}

function closeLogFileStream(): void {
  if (logFileStream) {
    try {
      logFileStream.end()
    }
    catch {}
    logFileStream = null
  }
}

function formatFileLogLine(entry: SseLogEntry): string {
  const ts = new Date().toISOString()
  return `${ts} [${entry.level}] ${entry.msg}\n`
}

/** Single writing entry - all logs go here to ensure synchronization between Output Channel and files */

function writeToChannel(entry: SseLogEntry) {
  switch (entry.level) {
    case 'trace':
      outputChannel.trace(entry.msg)
      break
    case 'debug':
      outputChannel.debug(entry.msg)
      break
    case 'info':
      outputChannel.info(entry.msg)
      break
    case 'warn':
      outputChannel.warn(entry.msg)
      break
    case 'error':
      outputChannel.error(entry.msg)
      break
  }

  if (fileLogEnabled) {
    const stream = ensureLogFileStream()
    if (stream) {
      try {
        stream.write(formatFileLogLine(entry))
      }
      catch {}
    }
  }
}

/** Semantic packaging: instead of directly calling outputChannel.info/warn/error, use unified file writing */

function log(level: SseLogLevel, msg: string): void {
  writeToChannel({ level, msg })
}

function showPortOccupiedMessage(port: number): void {
  const text = `Cursor++ Server cannot start because port ${port} is already used by another process. Close the process using this port, then restart Cursor.`
  log('error', `[SRV] ${text}`)
  vscode.window.showErrorMessage(text)
}

let supermarkdownTipShown = false

function setupSupermarkdownNativeTip(): void {
  setSupermarkdownNativeErrorNotifier((error) => {
    if (supermarkdownTipShown || !isLikelyWindowsMsvcMissing(error))
      return
    supermarkdownTipShown = true
    log('warn', `[WEB] supermarkdown native module failed to load: ${error.message}`)
    vscode.window.showWarningMessage(
      'Cursor++ Web Fetch requires Microsoft Visual C++ Redistributable 2015-2022 x64. Install it, then restart Cursor.',
      'Download MSVC Runtime',
    ).then((choice) => {
      if (choice === 'Download MSVC Runtime')
        vscode.env.openExternal(vscode.Uri.parse('https://aka.ms/vs/17/release/vc_redist.x64.exe'))
    })
  })
}

/** Switch the file log switch, move to globalState, and synchronize to state (UI display) */

async function toggleFileLog(context: vscode.ExtensionContext): Promise<void> {
  fileLogEnabled = !fileLogEnabled
  await context.globalState.update(GLOBAL_STATE_FILE_LOG_KEY, fileLogEnabled)

  if (fileLogEnabled) {
    const stream = ensureLogFileStream()
    if (stream) {
      log('info', `[SRV] file logging ENABLED → ${logFilePath}`)
      vscode.window.showInformationMessage(`Cursor++ file logging enabled → ${logFilePath}`)
    }
  }
  else {
    log('info', '[SRV] file logging DISABLED')
    closeLogFileStream()
  }

  setFileLogState(fileLogEnabled, logFilePath)
}

/** Open the log file of the current instance in VS Code */

async function openLogFile(): Promise<void> {
  if (!logFilePath || !existsSync(logFilePath)) {
    vscode.window.showWarningMessage('Cursor++ log file does not exist yet. Enable file logging first.')
    return
  }
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(logFilePath))
  await vscode.window.showTextDocument(doc)
}

// ── Window ID (parsed from VSCODE_PROCESS_TITLE) ─ myWindowId is declared in the file header ──

const RE_WINDOW_ID = /\[(\d+)-\d+\]/

function parseWindowId(): number | null {
  const title = process.env.VSCODE_PROCESS_TITLE || ''
  const m = title.match(RE_WINDOW_ID)
  return m ? Number.parseInt(m[1], 10) : null
}

// ── SSE log subscription + Server Takeover ──

let sseRequest: http.ClientRequest | null = null
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let takeoverInProgress = false

function connectLogStream(port: number, windowId: number) {
  disconnectLogStream()

  const req = http.get(`http://127.0.0.1:${port}/byok/log-stream?windowId=${windowId}`, (res) => {
    let buf = ''
    res.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      const parts = buf.split('\n\n')
      buf = parts.pop() || ''
      for (const part of parts) {
        const lines = part.split('\n')
        let eventType = ''
        let dataLine = ''
        for (const l of lines) {
          if (l.startsWith('event: '))
            eventType = l.slice(7).trim()
          else if (l.startsWith('data: '))
            dataLine = l.slice(6)
          else if (l.startsWith(':'))
            continue // SSE comment
        }
        if (eventType === 'shutdown') {
          log('info', '[TAKEOVER] shutdown signal received')
          attemptTakeover()
          return
        }
        if (!dataLine)
          continue
        try {
          const entry = JSON.parse(dataLine) as SseLogEntry
          writeToChannel(entry)
        }
        catch {
          log('info', dataLine)
        }
      }
    })
    res.on('end', () => {
      sseRequest = null
      onSseDisconnect()
    })
  })

  req.on('error', () => {
    sseRequest = null
    onSseDisconnect()
  })

  sseRequest = req
}

function disconnectLogStream() {
  if (sseRequest) {
    sseRequest.destroy()
    sseRequest = null
  }
}

async function onSseDisconnect() {
  if (getState().server === 'local')
    return // The owner closes itself and does not need to take over
  const cfg = getServerConfig()
  const probe = await probeByokServer(cfg.host, cfg.port)
  if (probe.kind === 'byok') {
    setTimeout(() => {
      if (myWindowId !== null) {
        const c = getServerConfig()
        connectLogStream(c.port, myWindowId)
      }
    }, 3000)
  }
  else if (probe.kind === 'offline') {
    attemptTakeover()
  }
  else {
    log('warn', `[SRV] port ${cfg.port} is occupied by another process (${probe.reason})`)
    await refreshState()
    renderStatusBar()
    stopHeartbeat()
  }
}

async function attemptTakeover() {
  if (takeoverInProgress)
    return
  if (getState().server === 'local')
    return
  takeoverInProgress = true
  try {
    await new Promise(r => setTimeout(r, 200 + Math.random() * 600))
    if (getState().server === 'local')
      return // Has been taken over while waiting
    await refreshState() // Refresh cache status: remote → offline
    await doStartServer()
    await refreshState()
    renderStatusBar()
    stopHeartbeat()
    if (myWindowId !== null) {
      const cfg = getServerConfig()
      connectLogStream(cfg.port, myWindowId)
    }
    log('info', '[TAKEOVER] this window is now the server owner')
  }
  catch {
    await refreshState()
    renderStatusBar()
    startHeartbeat()
    if (myWindowId !== null) {
      const cfg = getServerConfig()
      connectLogStream(cfg.port, myWindowId)
    }
  }
  finally {
    takeoverInProgress = false
  }
}

function startHeartbeat() {
  if (heartbeatTimer)
    return
  heartbeatTimer = setInterval(async () => {
    if (getState().server === 'local') {
      stopHeartbeat()
      return
    }
    const cfg = getServerConfig()
    const probe = await probeByokServer(cfg.host, cfg.port)
    if (probe.kind === 'offline') {
      log('info', '[HEARTBEAT] server unreachable, attempting takeover...')
      attemptTakeover()
    }
    else if (probe.kind === 'occupied') {
      log('warn', `[SRV] port ${cfg.port} is occupied by another process (${probe.reason})`)
      await refreshState()
      renderStatusBar()
      stopHeartbeat()
    }
  }, 3000)
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
}

// ── Status bar rendering ──

//
// Composite status: Display server process status + BYOK Mode switch at the same time

//   - prefix codicon (✓ / ○) → server process status (reuse old semantics)

//   - Suffix ◉ / ○ → BYOK Mode on/off

//   - Overall color: Warning color prompt when BYOK off

//
// Click → toggle BYOK Mode (non-server). Server start/stop command panel/sidebar.


function renderStatusBar() {
  const s = getState()

  // server status prefix codicon: ✓ on / ✗ offline (close is × not the letter x)

  const serverIcon = s.server === 'offline' ? '$(close)' : '$(check)'

  // Main tooltip row - retains old Server description form

  const src = s.server === 'local' ? 'this instance' : 'another instance'
  const serverTip = s.serverIssue === 'port_occupied'
    ? `Cursor++ — port ${s.port} is occupied by another process`
    : s.server === 'offline'
      ? 'Cursor++ — Server offline'
      : `Cursor++ — Server :${s.port} (${src})`

  // BYOK mode suffix + tooltip line

  const byokGlyph = s.byokMode ? '◉' : '○'
  const byokTip = s.byokMode
    ? 'BYOK ON — using local providers.json'
    : 'BYOK OFF — passing through to official Cursor'

  statusBarItem.text = `${serverIcon} BYOK ${byokGlyph}`
  statusBarItem.tooltip = `${serverTip}\n${byokTip}\n\nClick: toggle BYOK Mode`
  statusBarItem.backgroundColor = s.byokMode
    ? undefined
    : new vscode.ThemeColor('statusBarItem.warningBackground')
  // Carry the target value (inverted according to the current display state) instead of flipping: the result remains unchanged when the same click is processed repeatedly

  statusBarItem.command = {
    title: 'Toggle BYOK Mode',
    command: 'cursor2plus.setByokMode',
    arguments: [s.byokMode ? 0 : 1, 'statusbar'],
  }
}

/**
 * Unified execution entrance for BYOK switch (status bar/sidebar/command panel).

 * Only when the status actually changes will the route be pushed, the model list refreshed, and the prompt popped up; repeated requests are empty operations.

 */
async function applyByokRequest(target: ByokMode | 'toggle', source: string): Promise<void> {
  const { routes: next, changed } = await requestByokMode(target, source)
  await refreshState()
  renderStatusBar()
  if (!changed)
    return
  // 1. Push redirect list changes to renderer — fetch wrapper of inject-patch

  //    _restPaths is programmed hard during installation. After turning OFF, /auth/poll is still intercepted, causing login interruption.

  //    New lists must be pushed via SSE for renderer hot updates (REST + ConnectRPC rules).

  pushRoutesUpdate(next.redirect)
  // 2. Trigger the renderer hook to actively refresh the model list (with the help of the captured aiService reference), and reissue it once it is stable.

  //    (Overrides the refresh merged into the "official request issued before switching", see bumpRefreshSignalForModeChange)

  bumpRefreshSignalForModeChange()
  const label = next.byokMode ? 'BYOK enabled' : 'BYOK disabled (using official Cursor)'
  vscode.window.showInformationMessage(`${label}. Model list will refresh automatically.`)
  promptRemoteReloadIfNeeded(next.byokMode)
}

/**
 * The actual agent topology in this window: true = extension-host (cursor-agent-host extension), false = legacy.

 *
 * Source vscode.cursor.cursorAgentHostEnabled (Cursor 3.13+), value taken from renderer

 * CursorAgentHostEnablementService - the final rewrite of the installer topology guard (agent-host-topology.js).

 *
 * Two proposal gates (extensionHostProcess.js, 3.27.22 actual test):

 *   - Outer layer: Each member on vscode.cursor is wrapped as CA("cursor", …) → proposal "cursor" is required

 *   - Inner layer: getter itself X(P, "cursorAgentHost") → requires proposal "cursorAgentHost"

 *   Cursor series proposal additional requirements isBuiltin; installer releases Cursor++ as a built-in extension

 *   (Cursor.app/extensions/cursor2plus), meets the conditions.

 * If it cannot be read, the first line of the error (such as "CANNOT use API proposal: cursor") is brought back for log diagnosis.

 */
function readAgentHostTopology(): { enabled?: boolean, error?: string } {
  try {
    const value = (vscode as unknown as { cursor?: { cursorAgentHostEnabled?: unknown } }).cursor?.cursorAgentHostEnabled
    return typeof value === 'boolean' ? { enabled: value } : { error: `vscode.cursor.cursorAgentHostEnabled is ${typeof value}` }
  }
  catch (error) {
    return { error: (error instanceof Error ? error.message : String(error)).split('\n')[0] }
  }
}

/**
 * Remote window (Remote-SSH / WSL / Dev Container) + BYOK on + When the topology is extension-host, cursor-agent-host runs on the remote end.

 * The local BYOK server cannot be reached, and the BYOK model name is sent directly to the official website (ERROR_BAD_MODEL_NAME, PR #33). The topology is only determined when the window is started,

 * Reload Window is required to allow the installer topology guard to make a new decision (BYOK is on → legacy).

 *
 * Check timing: when activated (mismatch when overwriting is started, such as routes.json is changed during Cursor shutdown) + every time the BYOK mode changes.

 * When the topology is legacy (decided by the guard or Cursor itself), the BYOK switch is available in both directions without prompting.

 */
let remoteReloadPrompted = false

function promptRemoteReloadIfNeeded(mode: ByokMode): void {
  if (!vscode.env.remoteName)
    return
  if (!mode) {
    remoteReloadPrompted = false
    return
  }
  // In the same window, applyByokRequest and onRoutesChange will be triggered successively, and will only be prompted once.

  if (remoteReloadPrompted || readAgentHostTopology().enabled !== true)
    return
  remoteReloadPrompted = true
  log('warn', `[TOPOLOGY] remote window (${vscode.env.remoteName}) runs the remote agent host while BYOK is on — reload required`)
  void vscode.window.showWarningMessage(
    `BYOK is on, but this remote window (${vscode.env.remoteName}) started with Cursor's remote agent host, which cannot reach the local BYOK server. Reload the window to route Agent requests through BYOK.`,
    'Reload Window',
  ).then((choice) => {
    if (choice)
      void vscode.commands.executeCommand('workbench.action.reloadWindow')
  })
}

// ── Server operation ──


async function toggleServer() {
  const s = getState()

  if (s.server === 'local') {
    await stopServer()
    log('info', '[SRV] stopped')
    vscode.window.showInformationMessage('Cursor++ BYOK Server stopped')
  }
  else if (s.server === 'remote') {
    vscode.window.showInformationMessage('Server is running in another Cursor instance')
    return
  }
  else {
    await doStartServer()
  }
  await refreshState()
}

/**
 * After listening reports EADDRINUSE, wait for the port holder to be recognized as Cursor++.

 *
 * EADDRINUSE has proven that the port is bound: the detection of 'offline' at this time means "the other party is not ready yet"

 * (The server in another window is starting, the extended host event loop is busy, /health did not respond within 500ms),

 * Don't give up based on this - otherwise another Cursor++ instance will be mistakenly reported as "occupied by another process" (actually measured when multiple windows are started at the same time).

 * Continuous detection within approximately 5s window; returns observed detection results for diagnosis.

 */
async function waitForRemoteByokServer(host: string, port: number, attempts = 20): Promise<{ byok: boolean, observed: string[] }> {
  const observed: string[] = []
  for (let i = 0; i < attempts; i++) {
    const probe = await probeByokServer(host, port)
    observed.push(probe.kind)
    if (probe.kind === 'byok')
      return { byok: true, observed }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  return { byok: false, observed }
}

async function doStartServer() {
  const cfg = getServerConfig()

  await refreshState()
  const s = getState()
  if (s.server === 'local') {
    log('warn', '[SRV] server already running in this instance')
    return
  }
  if (s.server === 'remote') {
    log('info', `[SRV] port ${cfg.port} claimed by another Cursor++ instance, running as remote`)
    startHeartbeat()
    return
  }
  if (s.serverIssue === 'port_occupied') {
    showPortOccupiedMessage(cfg.port)
    return
  }

  try {
    const { host, port } = await startServer({
      host: cfg.host,
      port: cfg.port,
    })
    log('info', `[SRV] listening at http://${host}:${port}`)
    stopHeartbeat()
  }
  catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : ''
    if (code === 'EADDRINUSE' || msg.includes('EADDRINUSE')) {
      const waited = await waitForRemoteByokServer(cfg.host, cfg.port)
      const probeTrail = [...new Set(waited.observed)].map(k => `${k}×${waited.observed.filter(x => x === k).length}`).join(', ')
      if (waited.byok) {
        log('info', `[SRV] port ${cfg.port} claimed by another Cursor++ instance, running as remote (probes: ${probeTrail})`)
        await refreshState()
        renderStatusBar()
        startHeartbeat()
      }
      else {
        await refreshState()
        if (getState().server === 'remote') {
          log('info', `[SRV] port ${cfg.port} claimed by another Cursor++ instance, running as remote`)
          startHeartbeat()
          return
        }
        log('warn', `[SRV] port ${cfg.port} owner never identified as Cursor++ (probes: ${probeTrail})`)
        showPortOccupiedMessage(cfg.port)
      }
    }
    else {
      log('error', `[SRV] failed to start: ${msg}`)
      vscode.window.showErrorMessage(`Cursor++ Server failed: ${msg}`)
    }
  }
}

// ── Activate ──


export async function activate(context: vscode.ExtensionContext) {
  outputChannel = vscode.window.createOutputChannel('Cursor++', { log: true })
  initLogger((level, msg) => writeToChannel({ level, msg }))
  setupSupermarkdownNativeTip()
  preflightSupermarkdown()
  log('info', 'Cursor++ activating...')

  // Status bar (BYOK Mode toggle button)

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
  statusBarItem.command = 'cursor2plus.toggleByok'
  statusBarItem.show()
  context.subscriptions.push(statusBarItem)

  // Status change → Refresh status bar

  context.subscriptions.push(onStateChange(() => renderStatusBar()))

  // sidebar panel

  const panelProvider = new PanelProvider(context)
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(PanelProvider.viewType, panelProvider),
  )

  // ──Normal command registration──

  context.subscriptions.push(
    vscode.commands.registerCommand('cursor2plus.serverToggle', () => toggleServer()),
    // Old entrance (command panel / shortcut keys): flip semantics, 500ms anti-shake

    vscode.commands.registerCommand('cursor2plus.toggleByok', () => applyByokRequest('toggle', 'command:toggle')),
    // Idempotent entrance: set as target value (status bar/sidebar calculates target based on current display state)

    vscode.commands.registerCommand('cursor2plus.setByokMode', (mode: unknown, source?: unknown) => {
      if (mode !== 0 && mode !== 1)
        return applyByokRequest('toggle', `command:set(invalid ${String(mode)})`)
      return applyByokRequest(mode, typeof source === 'string' ? source : 'command:set')
    }),
    vscode.commands.registerCommand('cursor2plus.editRoutes', () => {
      vscode.window.showTextDocument(vscode.Uri.file(getRoutesFilePath()))
    }),
    vscode.commands.registerCommand('cursor2plus.editProviders', () => {
      vscode.window.showTextDocument(vscode.Uri.file(getProvidersFilePath()))
    }),
    vscode.commands.registerCommand('cursor2plus.openSettings', () => {
      vscode.commands.executeCommand('cursor2plus.panel.focus')
    }),
    vscode.commands.registerCommand('cursor2plus.toggleFileLog', () => toggleFileLog(context)),
    vscode.commands.registerCommand('cursor2plus.openLogFile', () => openLogFile()),
  )

  // Make sure the configuration file exists - even if the server is not started, the panel can read and write

  await ensureRoutesFile()
  await ensureProvidersFile()
  // Each window records the actual topology: the local window can verify that the proposal has been released (unknown = getter is not available)

  const topology = readAgentHostTopology()
  log('info', `[TOPOLOGY] ${vscode.env.remoteName ? `remote window (${vscode.env.remoteName})` : 'local window'}, agent host topology: ${topology.enabled === undefined ? `unknown (${topology.error})` : topology.enabled ? 'extension-host' : 'legacy'}`)
  promptRemoteReloadIfNeeded(loadRoutes().byokMode)

  // File monitoring: Automatically synchronize status + UI when other instances modify configurations

  startRoutesWatcher()
  startProvidersWatcher()
  const disposeRoutesWatch = onRoutesChange(async () => {
    await refreshState()
    renderStatusBar()
    // Other instances toggle / When editing routes.json externally, the process where the server is located pushes the new list to the renderer;

    // When this process is not the server owner, the SSE connection set is empty and the push operation is empty.

    const routes = loadRoutes()
    pushRoutesUpdate(routes.redirect)
    bumpRefreshSignalForModeChange()
    promptRemoteReloadIfNeeded(routes.byokMode)
  })
  const disposeProvidersWatch = onProvidersChange(async () => {
    resetProviderInstanceCache() // Clear cached SDK client and use new baseUrl/apiKey for next request
    await refreshState()
    bumpRefreshSignal()
  })
  context.subscriptions.push({ dispose: disposeRoutesWatch }, { dispose: disposeProvidersWatch })

  // initialization state

  await refreshState()
  renderStatusBar()

  // Auto-start server
  const { autoStart } = getServerConfig()
  if (autoStart) {
    await doStartServer()
    await refreshState()
  }

  if (getState().server === 'remote')
    startHeartbeat()

  // Parse window ID and connect SSE log stream

  myWindowId = parseWindowId()
  // initialization file log path (rely myWindowId and vscode.workspace.name)

  initLogFilePath(context)
  setFileLogState(fileLogEnabled, logFilePath)
  if (myWindowId !== null) {
    const cfg = getServerConfig()
    log('info', `[SRV] windowId=${myWindowId}, connecting to :${cfg.port}`)
    connectLogStream(cfg.port, myWindowId)
  }
  else {
    log('warn', '[SRV] could not parse windowId from VSCODE_PROCESS_TITLE')
  }

  if (fileLogEnabled)
    log('info', `[SRV] file logging restored from globalState → ${logFilePath}`)

  log('info', 'Cursor++ activated')

  // Version update check

  startUpdateCheck(context.globalState, msg => log('info', msg))
}

export async function deactivate() {
  stopUpdateCheck()
  stopHeartbeat()
  disconnectLogStream()
  closeLogFileStream()
  stopRoutesWatcher()
  stopProvidersWatcher()
  await stopServer()
  if (outputChannel)
    outputChannel.dispose()
}

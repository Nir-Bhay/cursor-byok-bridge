/**
 * Alpine.js store — all logic of webview client

 *
 * Replaced 640 lines of inline JS in the original panel-provider.ts.

 * Alpine reactive proxy automatically tracks mutation → DOM updates, eliminating the need for manual render() / rebind.

 */
import type { Alpine as AlpineType } from 'alpinejs'

declare function acquireVsCodeApi(): { postMessage: (msg: any) => void, getState: () => any, setState: (s: any) => void }

// acquireVsCodeApi can only be called once

const vscode = acquireVsCodeApi()

// debounce timer for catalog search
let acTimer: ReturnType<typeof setTimeout> | null = null

function uid(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`
}

function formatModelDisplayName(apiModel: string): string {
  const raw = (apiModel || '').trim()
  if (!raw)
    return ''
  const withoutOrg = raw.includes('/') ? raw.split('/').slice(1).join('/') : raw
  return withoutOrg
    .replace(/:free$/i, ' (Free)')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase())
}

function isLikelyReasoningModel(apiModel: string): boolean {
  const lower = (apiModel || '').toLowerCase()
  return /(?:^|[-/])(?:r1|o1|o3|o4|qwq|reason|thinking|think|deepseek-v4|opus-4|opus-5|sonnet-4|sonnet-5|fable-5|gemini-2\.5|gemini-3|gemini-4|tinsel-alpha|flint-v1|coding-router|glm-5)/.test(lower)
}

function inferRemoteModelDefaults(apiModel: string, remote?: any, providerType?: string): {
  contextTokenLimit: number
  maxOutputTokens: number
  thinking: boolean
  thinkingLevel?: string
  parameters?: Record<string, unknown>
  fastMode?: boolean
} {
  const lower = (apiModel || '').toLowerCase()
  const upstreamCtx = typeof remote?.contextTokenLimit === 'number' && remote.contextTokenLimit > 0 ? remote.contextTokenLimit : undefined
  const upstreamOut = typeof remote?.maxOutputTokens === 'number' && remote.maxOutputTokens > 0 ? remote.maxOutputTokens : undefined

  if (/tinsel-alpha|(?:^|\/)stealth\//.test(lower) && !/glyph-cluster/.test(lower)) {
    return {
      contextTokenLimit: upstreamCtx ?? 256000,
      maxOutputTokens: upstreamOut ?? 32768,
      thinking: true,
      thinkingLevel: 'low',
      parameters: { reasoning: ['low', 'medium', 'high', 'xhigh', 'max'] },
    }
  }
  if (/flint-v1/.test(lower)) {
    return {
      contextTokenLimit: upstreamCtx ?? 256000,
      maxOutputTokens: upstreamOut ?? 16384,
      thinking: true,
      thinkingLevel: 'low',
      parameters: { reasoning: ['low', 'medium', 'high', 'xhigh', 'max'] },
    }
  }
  if (/glyph-cluster|beam-contributor/.test(lower)) {
    return {
      contextTokenLimit: upstreamCtx ?? 256000,
      maxOutputTokens: upstreamOut ?? 16384,
      thinking: false,
    }
  }
  if (/nvfp4/.test(lower)) {
    return {
      contextTokenLimit: upstreamCtx ?? 131072,
      maxOutputTokens: upstreamOut ?? 16384,
      thinking: true,
      thinkingLevel: 'medium',
      fastMode: true,
    }
  }
  if (/minimax-m3/.test(lower)) {
    return {
      contextTokenLimit: upstreamCtx ?? 131072,
      maxOutputTokens: upstreamOut ?? 16384,
      thinking: false,
      fastMode: true,
    }
  }
  if (/coding-router/.test(lower)) {
    return {
      contextTokenLimit: upstreamCtx ?? 200000,
      maxOutputTokens: upstreamOut ?? 16384,
      thinking: !/claude-coding-router/.test(lower),
      ...(/claude-coding-router/.test(lower) ? {} : { thinkingLevel: 'medium' }),
      fastMode: true,
    }
  }
  if (/deepseek-v4\.1|glm-5\.3|tencent\/hy4|hy4-flash/.test(lower)) {
    return {
      contextTokenLimit: upstreamCtx ?? 1048576,
      maxOutputTokens: upstreamOut ?? 16384,
      thinking: true,
      thinkingLevel: 'medium',
    }
  }
  const thinking = remote?.thinking ?? isLikelyReasoningModel(apiModel)
  return {
    contextTokenLimit: upstreamCtx ?? (/claude|opus|sonnet|fable/.test(lower) ? 200000 : 128000),
    maxOutputTokens: upstreamOut ?? (thinking ? 16384 : 8192),
    thinking,
    ...(thinking && (providerType === 'openai-chat' || providerType === 'openai-responses' || providerType === 'anthropic' || providerType === 'gemini')
      ? { thinkingLevel: 'medium' }
      : {}),
  }
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v))
}

function sortedRecord(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    const v = value[key]
    if (v !== undefined)
      out[key] = canonicalValue(v)
  }
  return out
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map(canonicalValue)
  if (value && typeof value === 'object')
    return sortedRecord(value as Record<string, unknown>)
  return value
}

function canonicalProvider(provider: any): any {
  if (!provider)
    return {}
  const headers = provider.headers && typeof provider.headers === 'object' && !Array.isArray(provider.headers)
    ? sortedRecord(provider.headers)
    : undefined
  return {
    id: provider.id,
    name: provider.name ?? provider.id,
    type: provider.type,
    baseUrl: provider.baseUrl ?? '',
    auth: canonicalValue(provider.auth ?? { kind: 'apiKey', value: '' }),
    models: canonicalValue(Array.isArray(provider.models) ? provider.models : []),
    ...(provider.proxyUrl ? { proxyUrl: provider.proxyUrl } : {}),
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
  }
}

function stableStringify(value: unknown): string {
  return JSON.stringify(canonicalValue(value))
}

function providersEqual(a: any, b: any): boolean {
  return stableStringify(canonicalProvider(a)) === stableStringify(canonicalProvider(b))
}

export function initApp(Alpine: AlpineType) {
  // This in Alpine store points to the proxy object, TS cannot infer it - use any to bypass

  const store: any = {
    // ── Pushed from extension ──

    state: null as any,

    // ── Local UI state ──

    drafts: {} as Record<string, any>,
    expanded: {} as Record<string, boolean>,
    modelExpanded: {} as Record<string, Record<string, boolean>>,
    headersInvalid: {} as Record<string, boolean>,
    remoteModels: {} as Record<string, { loading: boolean, models?: any[], error?: string }>,
    remoteFilter: {} as Record<string, string>,
    testingProvider: {} as Record<string, boolean>,
    saveSnapshots: {} as Record<string, { targetIds: string[], snapshots: Record<string, any> }>,
    savingProviders: {} as Record<string, boolean>,

    // ── Web Tools Config ──
    webToolsOpen: false,
    webToolsTab: 'search' as 'search' | 'fetch',
    webTools: null as any,

    isSearchProviderEnabled(type: string): boolean {
      return this.webTools?.search?.providers?.find((p: any) => p.type === type)?.enabled ?? false
    },
    getSearchProviderKey(type: string): string {
      return this.webTools?.search?.providers?.find((p: any) => p.type === type)?.apiKey ?? ''
    },
    toggleSearchProvider(type: string, enabled: boolean) {
      if (!this.webTools?.search)
        return
      const p = this.webTools.search.providers.find((x: any) => x.type === type)
      if (p)
        p.enabled = enabled
    },
    setSearchProviderKey(type: string, key: string) {
      if (!this.webTools?.search)
        return
      const p = this.webTools.search.providers.find((x: any) => x.type === type)
      if (p)
        p.apiKey = key
    },
    setSearchOption(key: string, value: any) {
      if (this.webTools?.search)
        (this.webTools.search as any)[key] = value
    },
    setFetchProvider(provider: string) {
      if (this.webTools)
        this.webTools.fetch.provider = provider
    },
    setFetchKey(provider: string, key: string, value: string) {
      if (!this.webTools)
        return
      if (!this.webTools.fetch[provider])
        this.webTools.fetch[provider] = {}
      this.webTools.fetch[provider][key] = value
    },
    saveWebTools() {
      if (!this.webTools)
        return
      this.post('saveWebTools', { config: JSON.parse(JSON.stringify(this.webTools)) })
      this.webToolsOpen = false
      this.toast('Web tools config saved', 'info')
    },

    // ── Toast ──
    toasts: [] as Array<{ id: number, text: string, level: string }>,
    _toastId: 0,

    toast(text: string, level: 'error' | 'warn' | 'info' = 'info', durationMs = 4000) {
      const id = ++this._toastId
      this.toasts = [...this.toasts, { id, text, level }]
      if (durationMs > 0)
        setTimeout(() => this.dismissToast(id), durationMs)
    },

    dismissToast(id: number) {
      this.toasts = this.toasts.filter((t: any) => t.id !== id)
    },

    // ── Autocomplete ──
    ac: null as { pid: string, mid: string, results: any[], selected: number, reqId: number } | null,
    acReqId: 0,

    // ── Derive ──

    get providers(): any[] {
      if (!this.state)
        return []
      const base: any[] = this.state.providers || []
      const seen = new Set<string>()
      const out: any[] = []
      for (const p of base) {
        seen.add(p.id)
        out.push(this.drafts[p.id] ?? p)
      }
      // New but not yet saved

      for (const [id, draft] of Object.entries(this.drafts)) {
        if (!seen.has(id))
          out.push(draft)
      }
      return out
    },

    get serverLabel(): string {
      const s = this.state
      if (!s)
        return ''
      if (s.server === 'local')
        return `Running on :${s.port} (this instance)`
      if (s.server === 'remote')
        return `Running on :${s.port} (another instance)`
      if (s.serverIssue === 'port_occupied')
        return `Port :${s.port} occupied by another process`
      return 'Offline'
    },

    // ── Draft management ──

    baseProvider(pid: string): any {
      return (this.state?.providers || []).find((p: any) => p.id === pid)
    },

    getProviderView(pid: string): any {
      return this.drafts[pid] || this.baseProvider(pid) || {}
    },

    getModel(pid: string, mid: string): any {
      const d = this.getProviderView(pid)
      return (d.models || []).find((x: any) => x.id === mid)
    },

    /** Compatible with the old naming of templates: read-only, no draft is created. Write operations must call ensureDraft. */

    getDraft(pid: string): any {
      return this.getProviderView(pid)
    },

    ensureDraft(pid: string): any {
      if (!this.drafts[pid]) {
        const base = this.baseProvider(pid)
        if (base)
          this.drafts[pid] = clone(base)
        else
          return {}
      }
      return this.drafts[pid]
    },

    getDraftOrOriginal(pid: string): any {
      return this.getProviderView(pid)
    },

    isDirty(pid: string): boolean {
      const draft = this.drafts[pid]
      if (!draft)
        return false
      const base = this.baseProvider(pid)
      if (!base)
        return true // new, not saved
      return !providersEqual(base, draft)
    },

    // ── Verification ──

    validate(pid: string) {
      const p = this.getDraft(pid)
      const all = this.providers
      const errors: Record<string, string> = {}

      if (!p.name?.trim())
        errors.name = 'Name is required'
      if (!['anthropic', 'openai-chat', 'openai-responses', 'gemini'].includes(p.type))
        errors.type = 'Invalid type'
      if (p.baseUrl?.trim()) {
        try {
          void new URL(p.baseUrl.trim())
        }
        catch {
          errors.baseUrl = 'Invalid URL'
        }
      }
      if (!p.auth?.value?.trim())
        errors.authValue = 'Auth value is required'
      // Anthropic allows both apiKey / token; other providers only allow apiKey

      if (p.type === 'anthropic') {
        if (!['apiKey', 'token'].includes(p.auth?.kind))
          errors.authKind = 'Invalid auth kind'
      }
      else if (p.auth?.kind !== 'apiKey') {
        errors.authKind = `${p.type} only supports apiKey`
      }

      // name unique

      const dupName = all.filter((x: any) => (x.name || '').trim().toLowerCase() === (p.name || '').trim().toLowerCase()).length > 1
      if (dupName)
        errors.name = 'Duplicate provider name'

      // model verification

      const modelErrors: Record<string, Record<string, string>> = {}
      const modelIds = new Set<string>()
      const OPTIONAL_NUM_FIELDS = ['thinkingBudgetTokens']
      for (const m of p.models || []) {
        const me: Record<string, string> = {}
        if (!m.apiModel?.trim())
          me.apiModel = 'API model is required'
        if (!m.displayName?.trim())
          me.displayName = 'Display name is required'
        if (modelIds.has(m.id))
          me.id = 'Duplicate model id'
        modelIds.add(m.id)
        // contextTokenLimit required — affects the Cursor UI context progress bar

        if (m.contextTokenLimit === undefined || m.contextTokenLimit === null || m.contextTokenLimit === '') {
          me.contextTokenLimit = 'Context token limit is required'
        }
        else if (!Number.isFinite(Number(m.contextTokenLimit)) || Number(m.contextTokenLimit) <= 0 || !Number.isInteger(Number(m.contextTokenLimit))) {
          me.contextTokenLimit = 'Must be a positive integer'
        }
        // maxOutputTokens — skip required validation when noMaxTokens is enabled

        if (!m.noMaxTokens) {
          if (m.maxOutputTokens === undefined || m.maxOutputTokens === null || m.maxOutputTokens === '') {
            me.maxOutputTokens = 'Max output tokens is required'
          }
          else if (!Number.isFinite(Number(m.maxOutputTokens)) || Number(m.maxOutputTokens) <= 0 || !Number.isInteger(Number(m.maxOutputTokens))) {
            me.maxOutputTokens = 'Must be a positive integer'
          }
        }
        for (const f of OPTIONAL_NUM_FIELDS) {
          const v = m[f]
          if (v === undefined || v === null || v === '')
            continue
          if (!Number.isFinite(Number(v)) || Number(v) < 0 || !Number.isInteger(Number(v))) {
            me[f] = 'Must be a non-negative integer'
          }
        }
        // Budget mode check: thinking=true + no level → budget required, ≥1024, < maxOutputTokens

        if (m.thinking && !m.thinkingLevel) {
          const b = m.thinkingBudgetTokens
          const maxOut = Number(m.maxOutputTokens) || 0
          if (b === undefined || b === null || b === '')
            me.thinkingBudgetTokens = 'Required — enter budget tokens'
          else if (Number(b) < 1024)
            me.thinkingBudgetTokens = 'Min 1024'
          else if (maxOut > 0 && Number(b) >= maxOut)
            me.thinkingBudgetTokens = `Must be < Max Output Tokens (${maxOut})`
          else if (maxOut === 0)
            me.thinkingBudgetTokens = 'Set Max Output Tokens first'
        }
        if (Object.keys(me).length > 0)
          modelErrors[m.id] = me
      }

      return { errors, modelErrors, ok: Object.keys(errors).length === 0 && Object.keys(modelErrors).length === 0 }
    },

    // ── UI operation ──

    toggleExpand(pid: string) {
      this.expanded[pid] = !this.expanded[pid]
    },

    toggleModelExpand(pid: string, mid: string) {
      if (!this.modelExpanded[pid])
        this.modelExpanded[pid] = {}
      this.modelExpanded[pid][mid] = !this.modelExpanded[pid][mid]
    },

    // ──Field update──

    updateField(pid: string, field: string, value: any) {
      const d = this.ensureDraft(pid)
      if (field === 'auth.kind') {
        d.auth = { ...(d.auth || {}), kind: value }
      }
      else if (field === 'auth.value') {
        d.auth = { ...(d.auth || {}), value }
      }
      else if (field === 'headers') {
        // JSON textarea → parse to object, ignore invalid
        if (typeof value === 'string') {
          const trimmed = value.trim()
          if (!trimmed) {
            delete d.headers
          }
          else {
            try {
              const parsed = JSON.parse(trimmed)
              if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
                d.headers = parsed
            }
            catch { /* The input is illegal — Not updated */ }
          }
        }
      }
      else {
        d[field] = value
      }
    },

    formatHeaders(pid: string): string {
      const h = this.getDraft(pid).headers
      if (!h || typeof h !== 'object' || Object.keys(h).length === 0)
        return ''
      return JSON.stringify(h, null, 2)
    },

    updateHeaders(pid: string, raw: string) {
      const trimmed = raw.trim()
      if (!trimmed) {
        this.headersInvalid[pid] = false
        this.updateField(pid, 'headers', '')
        return
      }
      try {
        JSON.parse(trimmed)
        this.headersInvalid[pid] = false
      }
      catch {
        this.headersInvalid[pid] = true
      }
      this.updateField(pid, 'headers', raw)
    },

    /**
     * Normalize auth.kind after switching provider type:

     *   - anthropic supports both apiKey / bearer token, retaining user choice

     *   - Other providers (openai-chat / openai-responses / gemini) only support apiKey,

     *     Force reset to apiKey to avoid residual contamination of old "token"

     */
    normalizeAuthKind(pid: string) {
      const d = this.ensureDraft(pid)
      if (d.type !== 'anthropic') {
        d.auth = { ...(d.auth || { value: '' }), kind: 'apiKey' }
      }
    },

    updateModelField(pid: string, mid: string, field: string, value: any) {
      const d = this.ensureDraft(pid)
      const m = (d.models || []).find((x: any) => x.id === mid)
      if (!m)
        return

      if (field === 'thinkingLevel') {
        if (!value)
          delete m.thinkingLevel
        else m.thinkingLevel = value
      }
      else if (field === 'thinking') {
        m.thinking = !!value
        if (!value) {
          delete m.thinkingLevel
          delete m.thinkingBudgetTokens
        }
        else {
          const pType = d.type
          if (!m.thinkingLevel && !m.thinkingBudgetTokens) {
            if (pType === 'anthropic')
              m.thinkingLevel = 'high'
            else
              m.thinkingLevel = 'medium'
          }
        }
      }
      else {
        m[field] = value
      }

      // QS linkage: automatically turn on the corresponding QS switch when thinking/thinkingLevel changes

      if (field === 'thinking' || field === 'thinkingLevel') {
        this._syncQsFromDefaults(pid, mid)
      }
    },

    setThinkingMode(pid: string, mid: string, mode: 'level' | 'budget') {
      const d = this.ensureDraft(pid)
      const m = (d.models || []).find((x: any) => x.id === mid)
      if (!m)
        return
      if (mode === 'level') {
        delete m.thinkingBudgetTokens
        if (!m.thinkingLevel)
          m.thinkingLevel = 'high'
      }
      else {
        delete m.thinkingLevel
      }
    },

    updateModelNumber(pid: string, mid: string, field: string, raw: string) {
      const d = this.ensureDraft(pid)
      const m = (d.models || []).find((x: any) => x.id === mid)
      if (!m)
        return

      if (raw.trim() === '') {
        delete m[field]
        if (field === 'contextTokenLimit')
          delete m.contextTokenLimitForMaxMode
      }
      else {
        const n = Number(raw)
        m[field] = n
        if (field === 'contextTokenLimit')
          m.contextTokenLimitForMaxMode = n
      }

      // QS linkage: QS switch is also automatically turned on when budget mode (thinkingBudgetTokens) changes

      if (field === 'thinkingBudgetTokens')
        this._syncQsFromDefaults(pid, mid)
    },

    // ── Provider / Model addition and deletion ──

    addProvider() {
      const p = {
        id: uid('provider'),
        name: 'New Provider',
        type: 'anthropic',
        baseUrl: '',
        auth: { kind: 'apiKey', value: '' },
        models: [],
      }
      this.drafts[p.id] = p
      this.expanded[p.id] = true
    },

    addModel(pid: string) {
      const d = this.ensureDraft(pid)
      const m = {
        id: uid('model'),
        apiModel: '',
        displayName: '',
        contextTokenLimit: 128000,
        maxOutputTokens: 8192,
        thinking: false,
        defaultOn: true, // New models are enabled by default to avoid users forgetting to check the box and causing the client not to see it.
      }
      if (!d.models)
        d.models = []
      d.models.push(m)
      if (!this.modelExpanded[pid])
        this.modelExpanded[pid] = {}
      this.modelExpanded[pid][m.id] = true
    },

    deleteModel(pid: string, mid: string) {
      const d = this.ensureDraft(pid)
      d.models = (d.models || []).filter((x: any) => x.id !== mid)
      if (this.modelExpanded[pid])
        delete this.modelExpanded[pid][mid]
    },

    // ── QuickSwitch auto-link ──

    _syncQsFromDefaults(pid: string, mid: string) {
      const d = this.ensureDraft(pid)
      const m = (d.models || []).find((x: any) => x.id === mid)
      if (!m)
        return
      const pType = d.type as string
      const isOpenAI = pType === 'openai-chat' || pType === 'openai-responses'

      if (m.thinking && m.thinkingLevel) {
        if (!m.parameters)
          m.parameters = {}
        if (isOpenAI) {
          if (!Array.isArray(m.parameters.reasoning))
            m.parameters.reasoning = this._qsLevelsForType(pType)
        }
        else {
          if (m.parameters.thinking !== true)
            m.parameters.thinking = true
          if (!Array.isArray(m.parameters.effort))
            m.parameters.effort = this._qsLevelsForType(pType)
        }
      }
      // budget mode (Anthropic/Gemini): QS does not have a budget axis, only the Thinking Toggle is linked,

      // The runtime is handled by resolved.thinkingBudgetTokens

      else if (m.thinking && m.thinkingBudgetTokens && !isOpenAI) {
        if (!m.parameters)
          m.parameters = {}
        if (m.parameters.thinking !== true)
          m.parameters.thinking = true
      }
    },

    _qsLevelsForType(pType: string): string[] {
      if (pType === 'anthropic')
        return ['low', 'medium', 'high', 'xhigh', 'max']
      if (pType === 'gemini')
        return ['minimal', 'low', 'medium', 'high']
      return ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    },

    // ── Edit Panel parameters helpers ──

    setEditParam(pid: string, mid: string, key: string, value: any) {
      const d = this.ensureDraft(pid)
      const m = (d.models || []).find((x: any) => x.id === mid)
      if (!m)
        return
      if (!m.parameters)
        m.parameters = {}
      if (value === undefined || value === false)
        delete (m.parameters as any)[key]
      else
        (m.parameters as any)[key] = value
      if (Object.keys(m.parameters).length === 0)
        delete m.parameters
    },

    toggleEditParamArrayItem(pid: string, mid: string, key: string, item: string, checked: boolean) {
      const d = this.ensureDraft(pid)
      const m = (d.models || []).find((x: any) => x.id === mid)
      if (!m?.parameters)
        return
      const arr: string[] = (m.parameters as any)[key]
      if (!Array.isArray(arr))
        return
      if (checked && !arr.includes(item))
        arr.push(item)
      else if (!checked)
        (m.parameters as any)[key] = arr.filter((v: string) => v !== item)
    },

    removeEditParamArrayIndex(pid: string, mid: string, key: string, index: number) {
      const d = this.ensureDraft(pid)
      const m = (d.models || []).find((x: any) => x.id === mid)
      if (!m?.parameters)
        return
      const arr: any[] = (m.parameters as any)[key]
      if (!Array.isArray(arr))
        return
      arr.splice(index, 1)
    },

    addEditParamContextValue(pid: string, mid: string, value: number) {
      const d = this.ensureDraft(pid)
      const m = (d.models || []).find((x: any) => x.id === mid)
      if (!m?.parameters || !Array.isArray(m.parameters.context))
        return
      if (!value || value <= 0 || !Number.isFinite(value))
        return
      if (!m.parameters.context.includes(value)) {
        m.parameters.context.push(value)
        m.parameters.context.sort((a: number, b: number) => a - b)
      }
    },

    resetProvider(pid: string) {
      delete this.drafts[pid]
      const base = (this.state?.providers || []).find((p: any) => p.id === pid)
      if (!base) {
        delete this.expanded[pid]
        delete this.modelExpanded[pid]
      }
    },

    moveProvider(pid: string, direction: number) {
      const list = [...(this.state?.providers || [])]
      const idx = list.findIndex((p: any) => p.id === pid)
      if (idx < 0)
        return
      const target = idx + direction
      if (target < 0 || target >= list.length)
        return
      const tmp = list[idx]
      list[idx] = list[target]
      list[target] = tmp
      const merged = list.map((p: any) => this.drafts[p.id] ?? p)
      this.post('saveProviders', { providers: JSON.parse(JSON.stringify(merged)) })
    },

    deleteProvider(pid: string) {
      const remaining = (this.state?.providers || []).filter((p: any) => p.id !== pid)
      const merged = remaining.map((p: any) => this.drafts[p.id] ?? p)
      delete this.drafts[pid]
      delete this.expanded[pid]
      delete this.modelExpanded[pid]
      this.post('saveProviders', { providers: JSON.parse(JSON.stringify(merged)) })
    },

    saveProvider(pid: string) {
      try {
        const d = this.ensureDraft(pid)
        for (const m of d.models || []) {
          if (m.apiModel?.trim()) {
            if (!m.displayName?.trim())
              m.displayName = formatModelDisplayName(m.apiModel)
            if (m.contextTokenLimit === undefined || m.contextTokenLimit === null || m.contextTokenLimit === '')
              m.contextTokenLimit = 128000
            if (!m.noMaxTokens && (m.maxOutputTokens === undefined || m.maxOutputTokens === null || m.maxOutputTokens === ''))
              m.maxOutputTokens = 8192
          }
        }
        const p = this.getProviderView(pid)
        const v = this.validate(pid)
        if (!v.ok) {
          const providerName = p.name || 'Provider'
          for (const [, msg] of Object.entries(v.errors))
            this.toast(`${providerName}: ${msg}`, 'error', 6000)
          for (const [mid, errs] of Object.entries(v.modelErrors) as [string, Record<string, string>][]) {
            const m = (p.models || []).find((x: any) => x.id === mid)
            const modelLabel = m?.displayName || m?.apiModel || mid
            for (const [, msg] of Object.entries(errs))
              this.toast(`${providerName}: ${modelLabel} — ${msg}`, 'error', 6000)
            this.expanded[p.id] = true
            if (!this.modelExpanded[p.id])
              this.modelExpanded[p.id] = {}
            this.modelExpanded[p.id][mid] = true
          }
          return
        }

        const snapshot = clone(p)
        const baseProviders = [...(this.state?.providers || [])]
        const idx = baseProviders.findIndex((x: any) => x.id === pid)
        const nextProviders = idx >= 0
          ? baseProviders.map((x: any) => x.id === pid ? snapshot : x)
          : [...baseProviders, snapshot]
        const requestId = uid('save')
        this.saveSnapshots[requestId] = { targetIds: [pid], snapshots: { [pid]: snapshot } }
        this.savingProviders[pid] = true
        this.post('saveProviders', {
          requestId,
          targetIds: [pid],
          providers: JSON.parse(JSON.stringify(nextProviders)),
        })
      }
      catch (e) {
        this.toast(`Save error: ${e instanceof Error ? e.message : String(e)}`, 'error')
      }
    },

    // ── Autocomplete ──
    searchCatalog(pid: string, mid: string, query: string) {
      if (acTimer)
        clearTimeout(acTimer)
      const q = query.trim()
      if (q.length < 2 && !this.ac) {
        return
      }
      acTimer = setTimeout(() => {
        const reqId = ++this.acReqId
        this.ac = { pid, mid, results: [], selected: 0, reqId }
        vscode.postMessage({ type: 'searchCatalog', query: q.length >= 2 ? q : '', requestId: reqId })
      }, 120)
    },

    toggleCatalog(pid: string, mid: string, inputEl: HTMLInputElement | null) {
      if (this.ac?.pid === pid && this.ac?.mid === mid) {
        this.ac = null
        return
      }
      const q = (inputEl?.value ?? '').trim()
      const reqId = ++this.acReqId
      this.ac = { pid, mid, results: [], selected: 0, reqId }
      vscode.postMessage({ type: 'searchCatalog', query: q, requestId: reqId })
      inputEl?.focus()
    },

    applyCatalogEntry(pid: string, mid: string, entry: any) {
      const d = this.ensureDraft(pid)
      const m = (d.models || []).find((x: any) => x.id === mid)
      if (!m)
        return

      // id keeps the random value generated by addModel unchanged — as a globally unique key across providers

      m.apiModel = entry.id
      if (!m.displayName?.trim())
        m.displayName = entry.name
      if (m.contextTokenLimit === undefined || m.contextTokenLimit === null || m.contextTokenLimit === 128000) {
        m.contextTokenLimit = entry.contextLimit
        m.contextTokenLimitForMaxMode = entry.contextLimit
      }
      if (!m.thinking && entry.reasoning) {
        m.thinking = true
        if (!m.thinkingLevel && !m.thinkingBudgetTokens) {
          const pType = d.type
          m.thinkingLevel = pType === 'anthropic' ? 'high' : 'medium'
        }
      }
      if ((m.maxOutputTokens === undefined || m.maxOutputTokens === null || m.maxOutputTokens === 8192) && entry.outputLimit)
        m.maxOutputTokens = entry.outputLimit
      if (m.supportsAgent === undefined)
        m.supportsAgent = entry.toolCall
      if (m.supportsImages === undefined)
        m.supportsImages = entry.hasImages

      this.ac = null
      // x-effect does not write back the DOM when the input is focused, and does not rerun after blur (m.apiModel has no secondary changes).

      // Therefore, manually write the selected entry.id into the DOM and then blur it to ensure that the complete model ID is displayed on the screen.

      queueMicrotask(() => {
        if (document.activeElement instanceof HTMLInputElement) {
          document.activeElement.value = m.apiModel || ''
          document.activeElement.blur()
        }
      })
    },

    acNavigate(dir: number) {
      if (!this.ac || !this.ac.results.length)
        return
      this.ac.selected = Math.max(0, Math.min(this.ac.selected + dir, this.ac.results.length - 1))
    },

    acSelect(pid: string, mid: string) {
      if (!this.ac || !this.ac.results.length)
        return
      const entry = this.ac.results[this.ac.selected]
      if (entry)
        this.applyCatalogEntry(pid, mid, entry)
    },

    acClose() {
      this.ac = null
    },

    // ── Remote Models (GET /v1/models) ──
    fetchRemoteModels(pid: string) {
      if (this.remoteModels[pid]?.loading)
        return
      const draft = this.getDraft(pid)
      if (!draft.baseUrl?.trim()) {
        this.toast('Please set Base URL first', 'warn')
        return
      }
      if (!draft.auth?.value?.trim()) {
        this.toast('Please set Auth value first', 'warn')
        return
      }
      this.remoteModels = { ...this.remoteModels, [pid]: { loading: true } }
      this.post('fetchRemoteModels', { pid, draft: JSON.parse(JSON.stringify(draft)) })
    },

    testProvider(pid: string) {
      this.testingProvider[pid] = true
      this.fetchRemoteModels(pid)
    },

    getFilteredRemoteModels(pid: string): any[] {
      const list = this.remoteModels[pid]?.models || []
      const q = (this.remoteFilter[pid] || '').trim().toLowerCase()
      if (!q)
        return list
      return list.filter((rm: any) => (rm.id || '').toLowerCase().includes(q))
    },

    isModelAdded(pid: string, modelId: string): boolean {
      const d = this.getDraftOrOriginal(pid)
      return (d?.models || []).some((m: any) => m.apiModel === modelId)
    },

    dismissRemoteModels(pid: string) {
      const { [pid]: _, ...rest } = this.remoteModels
      this.remoteModels = rest
      delete this.remoteFilter[pid]
    },

    applyRemoteModel(pid: string, modelId: string) {
      const d = this.ensureDraft(pid)
      const existing = (d.models || []).find((x: any) => x.apiModel === modelId)
      if (existing) {
        if (!this.modelExpanded[pid])
          this.modelExpanded[pid] = {}
        this.modelExpanded[pid][existing.id] = true
        this.toast(`"${modelId}" is already added`, 'info', 2500)
        return
      }

      this.addModel(pid)
      const models = d.models || []
      const lastModel = models[models.length - 1]
      if (lastModel) {
        const remoteEntry = (this.remoteModels[pid]?.models || []).find((rm: any) => rm.id === modelId)
        const defaults = inferRemoteModelDefaults(modelId, remoteEntry, d.type)
        lastModel.apiModel = modelId
        lastModel.displayName = remoteEntry?.displayName || formatModelDisplayName(modelId)
        lastModel.contextTokenLimit = defaults.contextTokenLimit
        lastModel.maxOutputTokens = defaults.maxOutputTokens
        lastModel.thinking = defaults.thinking
        if (defaults.thinkingLevel)
          lastModel.thinkingLevel = defaults.thinkingLevel
        if (defaults.parameters)
          lastModel.parameters = defaults.parameters
        if (defaults.fastMode !== undefined)
          lastModel.fastMode = defaults.fastMode
        // Expand the new model panel

        if (!this.modelExpanded[pid])
          this.modelExpanded[pid] = {}
        this.modelExpanded[pid][lastModel.id] = true
        // Trigger catalog fuzzy search auto-completion

        queueMicrotask(() => this.searchCatalog(pid, lastModel.id, modelId))
      }
    },

    /** apiModel blur — id remains unchanged and will no longer be overwritten synchronously */

    syncModelId(_pid: string, _mid: string) {
      // id is a random value generated by addModel. It is a globally unique key and does not change with apiModel.

    },

    /** Get the validation error of a single model (for template use, avoid long expressions) */

    getModelErrors(pid: string, mid: string): Record<string, string> {
      return this.validate(pid).modelErrors[mid] || {}
    },

    fmtCtx(n: number): string {
      if (n >= 1_000_000) {
        const v = n / 1_000_000
        return `${Number.isInteger(v) ? v : v.toFixed(1)}M`
      }
      if (n >= 1_000)
        return `${Math.round(n / 1_000)}k`
      return String(n)
    },

    // ── Communication ──

    post(type: string, payload?: any) {
      vscode.postMessage({ type, ...payload })
    },
  }

  Alpine.store('app', store)

  // ── Message reception ──

  window.addEventListener('message', (ev: MessageEvent) => {
    const msg = ev.data
    const s = Alpine.store('app') as any

    if (msg?.type === 'state') {
      s.state = msg.state
      if (msg.state?.webTools)
        s.webTools = clone(msg.state.webTools)
      for (const pid of Object.keys(s.drafts)) {
        const base = (s.state?.providers || []).find((p: any) => p.id === pid)
        if (base && providersEqual(base, s.drafts[pid]))
          delete s.drafts[pid]
      }
    }
    else if (msg?.type === 'saveProvidersResult') {
      if (msg.state) {
        s.state = msg.state
        if (msg.state?.webTools)
          s.webTools = clone(msg.state.webTools)
      }
      const requestId = msg.requestId as string
      const pending = requestId ? s.saveSnapshots[requestId] : null
      const targetIds = pending?.targetIds || msg.targetIds || []
      for (const pid of targetIds)
        delete s.savingProviders[pid]
      if (!msg.ok) {
        s.toast(`Save failed: ${msg.error || 'unknown error'}`, 'error', 6000)
      }
      else {
        for (const pid of targetIds) {
          const sent = pending?.snapshots?.[pid]
          const current = s.drafts[pid]
          const base = (s.state?.providers || []).find((p: any) => p.id === pid)
          if (sent && current && providersEqual(current, sent))
            delete s.drafts[pid]
          else if (sent && !current && base && providersEqual(base, sent))
            delete s.drafts[pid]
          else if (!sent && base && current && providersEqual(base, current))
            delete s.drafts[pid]
        }
        s.toast('Providers saved.', 'info')
      }
      if (requestId)
        delete s.saveSnapshots[requestId]
    }
    else if (msg?.type === 'remoteModelsResult') {
      const pid = msg.pid as string
      const wasTesting = !!s.testingProvider[pid]
      delete s.testingProvider[pid]
      if (msg.error) {
        s.remoteModels = { ...s.remoteModels, [pid]: { loading: false, error: msg.error } }
        s.toast(`${wasTesting ? 'Connection failed' : 'Fetch models failed'}: ${msg.error}`, 'error', 6000)
      }
      else {
        const models = msg.models || []
        s.remoteModels = { ...s.remoteModels, [pid]: { loading: false, models } }
        if (wasTesting)
          s.toast(`Connected! Found ${models.length} model${models.length === 1 ? '' : 's'}.`, 'info', 4000)
      }
    }
    else if (msg?.type === 'catalogResults') {
      if (!s.ac || msg.requestId !== s.ac.reqId)
        return
      s.ac.results = msg.results || []
      s.ac.selected = 0
    }
    else if (msg?.type === 'toast') {
      s.toast(msg.text, msg.level || 'info', msg.duration ?? 4000)
    }
  })

  // Notify extension is ready

  vscode.postMessage({ type: 'ready' })
}

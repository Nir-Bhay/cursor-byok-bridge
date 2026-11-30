/**
 * Cursor++ shared defaults (TS version)

 *
 * Must be consistent with installer/src/defaults.js.

 * For usage, see the header comment of the installer/src/defaults.js file.

 */

export const CCURSOR_DIR_NAME = '.ccursor'
export const ROUTES_FILE_NAME = 'routes.json'
export const PROVIDERS_FILE_NAME = 'providers.json'
export const DB_FILE_NAME = 'cursor.db'
export const KNOWLEDGE_BASE_FILE_NAME = 'knowledge-base.json'

export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = 39831
export const DEFAULT_COLLECTOR_PORT = 14800

/**
 * BASE_REDIRECT - A hijacking whitelist that is **always** effective regardless of the BYOK switch.

 *
 * Currently only 2 Stripe profile stubs are included that "pretend to be subscribed".

 * These are the minimum set of stubs that users without Cursor paid accounts still need after switching to OFF mode.

 * (Let the Cursor renderer think the account is ultra and not enter the paid boot).

 */
export const BASE_REDIRECT: readonly string[] = [
  'REST:/auth/full_stripe_profile',
  'REST:/auth/stripe_profile',
]

/**
 * BYOK_REDIRECT - only added to the effective whitelist when byokMode === 'on'.

 *
 * These items **must** be removed when BYOK is turned off, allowing corresponding requests to go directly to the official:

 *   - Model list/Agent flow/Bidi queue: After BYOK is turned off, the client becomes a real Cursor

 *   - ChatService Summary: Local sqlite persistence for BYOK Agent streams

 *   - A set of complete service stub: supports account/dashboard/serverConfig fake data under BYOK process

 *     (The whole service is hooked up for subsequent method-by-method installation, and methods that are not currently installed return unimplemented)

 *
 * Note that BidiAppend is located under the aiserver.v1 package, not agent.v1 - remember not to write it wrong again.

 */
export const BYOK_REDIRECT: readonly string[] = [
  // ── BYOK Core ──

  'aiserver.v1.AiService/AvailableModels',
  'agent.v1.AgentService/RunSSE',
  'agent.v1.AgentService/UploadConversationBlobs',
  'aiserver.v1.BidiService/BidiAppend',

  // ── Local digest persistence (BYOK Agent package) ──

  'aiserver.v1.ChatService/GetConversationSummary',
  'aiserver.v1.ChatService/StreamSpeculativeSummaries',

  // ── Rules / Knowledge Base (local persistence) ──

  'aiserver.v1.AiService/KnowledgeBaseList',
  'aiserver.v1.AiService/KnowledgeBaseAdd',
  'aiserver.v1.AiService/KnowledgeBaseUpdate',
  'aiserver.v1.AiService/KnowledgeBaseRemove',
  // AiService: model/configuration endpoint - BYOK interception returns local configuration, no official version

  'aiserver.v1.AiService/ServerTime',
  'aiserver.v1.AiService/GetDefaultModel',
  'aiserver.v1.AiService/GetDefaultModelNudgeData',

  // ── stub services required under BYOK process ──

  'aiserver.v1.AuthService',
  // AnalyticsService: Telemetry report returns empty; BootstrapStatsig does not intercept (directly to the official to get the real feature gate configuration)

  'aiserver.v1.AnalyticsService/Batch',
  // DashboardService: Hook in method by method - unlisted methods (such as ListMarketplacePlugins) directly pass through the official API

  'aiserver.v1.DashboardService/GetPlanInfo',
  'aiserver.v1.DashboardService/GetCurrentPeriodUsage',
  'aiserver.v1.DashboardService/GetTeams',
  'aiserver.v1.DashboardService/GetUserPrivacyMode',
  'aiserver.v1.DashboardService/GetUsageLimitStatusAndActiveGrants',
  'aiserver.v1.DashboardService/GetEffectiveUserPlugins',
  'aiserver.v1.DashboardService/IsOnNewPricing',
  'aiserver.v1.DashboardService/GetManagedSkills',
  'aiserver.v1.DashboardService/GetTeamAdminSettingsOrEmptyIfNotInTeam',
  'aiserver.v1.DashboardService/GetTeamReposOrEmptyIfNotInTeam',
  // 3.6 New: Team endpoint without OrEmpty suffix (non-team users return unauthenticated retry storm when calling the official website)

  'aiserver.v1.DashboardService/GetTeamAdminSettings',
  'aiserver.v1.DashboardService/GetTeamBackgroundAgentSettings',
  'aiserver.v1.DashboardService/GetTeamRepos',
  // 'aiserver.v1.DashboardService/GetMe',
  'aiserver.v1.DashboardService/GetGlobalCommands',
  'aiserver.v1.DashboardService/GetTeamCommands',
  'aiserver.v1.DashboardService/GetSlackInstallUrl',
  'aiserver.v1.DashboardService/ShareCanvas',
  'aiserver.v1.DashboardService/LookupSharedCanvasByKey',
  'aiserver.v1.ServerConfigService',
  'aiserver.v1.NetworkService',
  'aiserver.v1.HealthService',
  'aiserver.v1.InAppAdService',

  // ── BackgroundComposerService (method-by-method stub — start polling + UI initialization) ──

  'aiserver.v1.BackgroundComposerService/ListBackgroundComposers',
  'aiserver.v1.BackgroundComposerService/GetBackgroundComposerUserSettings',
  'aiserver.v1.BackgroundComposerService/ListTeamEnvironments',
  'aiserver.v1.BackgroundComposerService/ListPersonalEnvironments',

  // ── REST endpoints (fake account stub required under BYOK process) ──

  'REST:/auth/has_valid_payment_method',
  'REST:/auth/poll',
  'REST:/auth/logout',
]

/** Compatible with old calls: full whitelist = BASE + BYOK */

export const DEFAULT_REDIRECT: readonly string[] = [...BASE_REDIRECT, ...BYOK_REDIRECT]

/** BYOK switch: 1 = on (BYOK enabled), 0 = off (official) */

export type ByokMode = 0 | 1

export interface RoutesConfig {
  $schemaVersion: number
  byokMode: ByokMode
  server: { host: string, port: number }
  collector: { host: string, port: number }
  redirect: string[]
}

export const DEFAULT_ROUTES: RoutesConfig = {
  $schemaVersion: 1,
  byokMode: 1,
  server: { host: DEFAULT_HOST, port: DEFAULT_PORT },
  collector: { host: DEFAULT_HOST, port: DEFAULT_COLLECTOR_PORT },
  redirect: [...BASE_REDIRECT, ...BYOK_REDIRECT],
}

/** Calculate the final redirect array based on byokMode */

export function buildRedirectForMode(mode: ByokMode): string[] {
  return mode
    ? [...BASE_REDIRECT, ...BYOK_REDIRECT]
    : [...BASE_REDIRECT]
}

// ── Provider / Model ──

export type ProviderType = 'anthropic' | 'openai-chat' | 'openai-responses' | 'gemini'

export interface ProviderAuth {
  kind: 'apiKey' | 'token'
  value: string
}

/**
 * Think gears. Mapping of three SDKs:

 *   - OpenAI reasoning_effort: Transparent enumeration as is (completely aligned)

 *   - Anthropic output_config.effort: minimal→low, xhigh→max (4.5-opus / 4.6 + dedicated)

 *   - Gemini thinkingConfig.thinkingLevel: xhigh→HIGH (saturated)

 * Users should check whether the model supports optional fields; if not filled in, the handler will fall back to the default behavior.

 */
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface ProviderModel {
  id: string
  apiModel: string
  displayName: string
  thinking: boolean
  /** Unified thinking gear - priority for OpenAI/Gemini/Anthropic 4.5-opus+/4.6+ */

  thinkingLevel?: ThinkingLevel
  /** Accurate thinking budget (number of tokens) - applies to legacy Claude 4.x (legacy thinking.enabled) and Gemini accurate coverage */

  thinkingBudgetTokens?: number
  supportsAgent?: boolean
  /** Control the visibility of the image upload button - client-side paste is not restricted, but the upload button will be hidden */

  supportsImages?: boolean
  supportsCmdK?: boolean
  supportsMaxMode?: boolean
  supportsNonMaxMode?: boolean
  contextTokenLimit?: number
  /** Maximum number of tokens output at a time — default 8192 if left blank */

  maxOutputTokens?: number
  /**
   * Do not send max_output_tokens parameter to LLM (openai-responses only) —

   * Some self-built gateways/agents do not accept this parameter. After turning it on, the model determines the output length.

   */
  noMaxTokens?: boolean
  supportsSandboxing?: boolean
  /**
   * Whether the model is enabled by default in the Cursor selector. Default (undefined) is treated as **off** —

   * Use isModelDefaultOn() for determination, and do not write ?? / !== false at the call point.

   */
  defaultOn?: boolean
  /** Fast mode — OpenAI: service_tier=priority / Anthropic: fast-mode beta */

  fastMode?: boolean
  /** markdown tooltip displayed on hover in model selector (non max mode) */

  tooltipMarkdown?: string
  /** markdown tooltip displayed on hover in model selector (when max mode is on) */

  tooltipMarkdownForMaxMode?: string

  /**
   * Edit panel parameter options - if left blank, there will be no Edit button (fully backwards compatible).

   *
   * Automatically select build mode by provider.type:

   *   - anthropic / gemini: thinking (bool toggle) + effort (enum)
   *   - openai-*: reasoning (enum, None=off)

   *
   * effort / reasoning / budget are mutually exclusive.

   */
  parameters?: {
    /** Anthropic/Gemini: Explicit thinking switch */

    thinking?: boolean
    /** Anthropic/Gemini: effort gear option (mutually exclusive with reasoning/budget) */

    effort?: ThinkingLevel[]
    /** OpenAI: Single reasoning enum — None=off (mutually exclusive with effort/budget) */

    reasoning?: ThinkingLevel[]
    /** Old model budget default (mutually exclusive with effort/reasoning) */

    budget?: number[]
    /** Context capacity options */

    context?: number[]
    /** Fast mode switch */

    fast?: boolean
    /** User-defined parameters */

    custom?: Array<{
      id: string
      name: string
      type: 'boolean' | 'enum'
      values?: string[]
      displayNames?: string[]
      default?: string
      tooltip?: string
    }>
  }
}

/**
 * Whether the model is enabled by default in the Cursor selector.

 *
 * The only judgment caliber: only explicit true is considered enabled, and the default field is considered closed - with

 * AvailableModel.defaultOn issued by byokModelBuilder to the client remains consistent.

 * Used to use `?? false` for AvailableModels and `!== false` for GetDefaultModel,

 * As a result, models without defaultOn are turned off in the selector, but are pushed to the default model.

 */
export function isModelDefaultOn(model: ProviderModel): boolean {
  return model.defaultOn === true
}

export interface ProviderEntry {
  id: string
  name: string
  type: ProviderType
  baseUrl: string
  auth: ProviderAuth
  models: ProviderModel[]
  /**
   * HTTP proxy URL — Valid for Anthropic / OpenAI provider.

   *
   * Purpose:

   *   1. Packet capture and debugging: mitmproxy / Charles and other tools to observe the final LLM request/response

   *   2. Proxy access: Model providers that require proxy to connect

   *
   * Format: "http://host:port" (undici ProxyAgent only supports HTTP proxy)

   * Leave it blank to disable the agent.

   *
   * Gemini does not support: GoogleGenAIOptions / of @google/genai SDK (verified to include the latest 2.7.0)

   * HttpOptions has no fetch/dispatcher injection point and cannot be passed like Anthropic/OpenAI.

   * createProxiedFetch. The frontend hides this field from gemini (provider-fields.tsx).

   */
  proxyUrl?: string
  /**
   * Custom request header - appended on every LLM request.

   *
   * Purpose:

   *   - Anthropic: anthropic-beta (interleaved-thinking, prompt-caching-scope, etc.)

   *   - OpenAI: Custom header (such as the key required by proxy gateways such as Helicone)

   *   - Third-party compatible API: specific authentication or function headers

   *
   * Example: { "anthropic-beta": "interleaved-thinking-2025-05-14,prompt-caching-scope-2026-01-05" }

   */
  headers?: Record<string, string>
}

export interface ProvidersConfig {
  $schemaVersion: number
  providers: ProviderEntry[]
}

/**
 * BYOK Provider covert constant - fallback when the server cannot read the file/the file is damaged.

 * Do not put any provider to avoid ambiguity caused by "pretending to have configuration".

 * When installing for the first time, the installer will release a richer copy of INITIAL_PROVIDERS to the disk.

 * That part of the data is defined in installer/src/defaults.js.

 */
export const DEFAULT_PROVIDERS: ProvidersConfig = {
  $schemaVersion: 1,
  providers: [],
}

export const MODELS_CATALOG_FILE_NAME = 'models-catalog.json'
export const WEB_TOOLS_FILE_NAME = 'web-tools.json'
export const MANAGED_SKILLS_FILE_NAME = 'managed-skills.json'

// ── Web Tools (Search + Fetch) ──

export type SearchProviderType = 'duckduckgo' | 'exa' | 'tavily' | 'brave' | 'jina' | 'firecrawl'

export interface SearchProviderEntry {
  id: string
  type: SearchProviderType
  enabled: boolean
  apiKey?: string
}

export type FetchProviderType = 'builtin' | 'jina' | 'firecrawl'

export interface FetchProviderConfig {
  provider: FetchProviderType
  jina?: { apiKey: string }
  firecrawl?: { apiKey: string, baseUrl?: string }
}

export interface WebToolsConfig {
  $schemaVersion: number
  search: {
    providers: SearchProviderEntry[]
    parallel: boolean
    maxResults: number
  }
  fetch: FetchProviderConfig
}

export const DEFAULT_WEB_TOOLS: WebToolsConfig = {
  $schemaVersion: 1,
  search: {
    providers: [
      { id: 'default-ddg', type: 'duckduckgo', enabled: true },
      { id: 'default-exa', type: 'exa', enabled: false },
      { id: 'default-tavily', type: 'tavily', enabled: false },
      { id: 'default-brave', type: 'brave', enabled: false },
      { id: 'default-jina', type: 'jina', enabled: false },
      { id: 'default-firecrawl', type: 'firecrawl', enabled: false },
    ],
    parallel: false,
    maxResults: 10,
  },
  fetch: {
    provider: 'builtin',
  },
}

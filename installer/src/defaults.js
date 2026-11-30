/**
 * Cursor++ shared default values

 *
 * These constants are shared data between installer and extension server:

 *   - If ~/.ccursor/{routes,providers}.json does not exist during install, the installer will use the value here to release it.

 *   - When the code injected into the Cursor process by patcher fails to read routes.json, you can also use this guide.

 *   - If there are missing fields in routes.json when the extension server is started, fill them in according to the default here.

 *
 * Cursor++/src/server/data/defaults.ts must be consistent with this file.

 */

export const CCURSOR_DIR_NAME = '.ccursor';
export const ROUTES_FILE_NAME = 'routes.json';
export const PROVIDERS_FILE_NAME = 'providers.json';
export const DB_FILE_NAME = 'cursor.db';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 39831;
export const DEFAULT_COLLECTOR_PORT = 14800;

/**
 * BASE_REDIRECT - A hijacking whitelist that is **always** effective regardless of the BYOK switch.

 *
 * Currently only 2 Stripe profile stubs are included that "pretend to be subscribed".

 * These are the minimum set of stubs that users without Cursor paid accounts still need after switching to OFF mode.

 * (Let the Cursor renderer think the account is ultra and not enter the paid boot).

 */
export const BASE_REDIRECT = [
  'REST:/auth/full_stripe_profile',
  'REST:/auth/stripe_profile',
];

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
export const BYOK_REDIRECT = [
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
];

/** Compatible with old calls: full whitelist = BASE + BYOK */

export const DEFAULT_REDIRECT = [...BASE_REDIRECT, ...BYOK_REDIRECT];

// BYOK switch: 1 = on (BYOK enabled), 0 = off (official)

export const DEFAULT_ROUTES = {
  $schemaVersion: 1,
  byokMode: 1,
  server: { host: DEFAULT_HOST, port: DEFAULT_PORT },
  collector: { host: DEFAULT_HOST, port: DEFAULT_COLLECTOR_PORT },
  redirect: [...BASE_REDIRECT, ...BYOK_REDIRECT],
};

/**
 * BYOK Provider covert constant - fallback when the server cannot read the file/the file is damaged.

 * Do not put any provider to avoid ambiguity caused by "pretending to have configuration".

 * Users add it through the Cursor++ settings panel or directly edit ~/.ccursor/providers.json.

 */
export const DEFAULT_PROVIDERS = {
  $schemaVersion: 1,
  providers: [],
};

export const MODELS_CATALOG_FILE_NAME = 'models-catalog.json';
export const WEB_TOOLS_FILE_NAME = 'web-tools.json';

export const DEFAULT_WEB_TOOLS = {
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
};

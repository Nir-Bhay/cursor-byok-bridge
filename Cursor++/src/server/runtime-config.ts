/**
 * Runtime config compatible shim

 *
 * History: This file once hosted the baseUrl + apiKey + host/port of all LLM providers,

 * After BYOK redesign, Provider credentials are moved to ~/.ccursor/providers.json,

 * server host/port is handed over to ~/.ccursor/routes.json.

 *
 * This document retains:

 *   - `Provider` type alias (mapped to ProviderType, still referenced by some historical codes)

 *   - `config.server.{host,port}` read-only view (read routesStore)

 *   - `initRuntimeConfig()` compatible signature (now only persists host/port to routes.json)

 *
 * No longer holds any LLM provider credentials.

 */
import type { ProviderType } from './data/defaults'
import { loadRoutes, setServerHost, setServerPort } from './config/routesStore'

export type Provider = ProviderType

/** Read-only view: When the caller reads config.server.host/port, it is taken from routes.json in real time */

export const config = {
  server: {
    get host() {
      return loadRoutes().server.host
    },
    get port() {
      return loadRoutes().server.port
    },
  },
}

export interface RuntimeConfigInit {
  host?: string
  port?: number
}

export async function initRuntimeConfig(init: RuntimeConfigInit): Promise<void> {
  if (init.host !== undefined)
    await setServerHost(init.host)
  if (init.port !== undefined)
    await setServerPort(init.port)
}

/** Historical interface: The current implementation is returned by the provider type collection of providers.json */

export function getAvailableProviders(): Provider[] {
  // Just a placeholder; the real "model availability" is determined by the merger of providersStore + availableModels

  return ['anthropic', 'openai-chat', 'openai-responses', 'gemini']
}

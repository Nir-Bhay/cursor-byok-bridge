/**
 * providers.json single item atomic read and write + reverse index

 *
 * Single Source of Truth:

 *   - In-memory maintenance ProvidersConfig + Map<modelId, {provider, model}>

 *   - Create a reverse index when loading, modelId has the same name across providers → first-wins + warn

 *   - Rebuild the index immediately on writes

 *
 * Read: file does not exist → default seed; corrupt → default seed and warn

 * Write: tmp + rename, withSerial serialization

 */
import type { ProviderEntry, ProviderModel, ProvidersConfig } from '../data/defaults'
import { existsSync, unwatchFile, watchFile } from 'node:fs'
import { DEFAULT_PROVIDERS } from '../data/defaults'
import { logger } from '../logger'
import { readJsonOrNull, withSerial, writeJsonAtomic } from './atomic'
import { getProvidersFilePath } from './paths'

export interface ResolvedProviderModel {
  provider: ProviderEntry
  model: ProviderModel
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

let cache: ProvidersConfig | null = null
let reverseIndex: Map<string, ResolvedProviderModel> = new Map()

function rebuildIndex(config: ProvidersConfig): Map<string, ResolvedProviderModel> {
  const idx = new Map<string, ResolvedProviderModel>()
  for (const provider of config.providers) {
    if (!Array.isArray(provider.models))
      continue
    for (const model of provider.models) {
      const existing = idx.get(model.id)
      if (existing) {
        logger.warn(
          {
            modelId: model.id,
            winner: existing.provider.id,
            loser: provider.id,
          },
          '[CFG] duplicate model id across providers, keeping first',
        )
        continue
      }
      idx.set(model.id, { provider, model })
    }
  }
  return idx
}

function withFallback(loaded: Partial<ProvidersConfig> | null): ProvidersConfig {
  if (!loaded || !Array.isArray(loaded.providers))
    return clone(DEFAULT_PROVIDERS)
  return {
    $schemaVersion: loaded.$schemaVersion ?? DEFAULT_PROVIDERS.$schemaVersion,
    providers: loaded.providers.map(p => ({
      id: p.id,
      name: p.name ?? p.id,
      type: p.type,
      baseUrl: p.baseUrl ?? '',
      auth: p.auth ?? { kind: 'apiKey', value: '' },
      models: Array.isArray(p.models) ? p.models : [],
      ...(p.proxyUrl ? { proxyUrl: p.proxyUrl } : {}),
      ...(p.headers && typeof p.headers === 'object' && Object.keys(p.headers).length > 0 ? { headers: p.headers } : {}),
    })),
  }
}

export function loadProviders(): ProvidersConfig {
  if (cache)
    return cache
  const loaded = readJsonOrNull<Partial<ProvidersConfig>>(getProvidersFilePath())
  cache = withFallback(loaded)
  reverseIndex = rebuildIndex(cache)
  return cache
}

/**
 * On first startup make sure providers.json exists (does not exist → writes default seed).

 *
 * Key: Only write the seed if the file does not physically exist. If the file exists but readJsonOrNull returns

 * null (wrong permissions/corrupted JSON), **not overwritten** — to prevent users’ manual configuration from being washed away by empty seeds.

 * On macOS 26+, it has been observed that the extension host fails to read files due to security policies.

 */
export async function ensureProvidersFile(): Promise<ProvidersConfig> {
  const path = getProvidersFilePath()
  return withSerial(path, () => {
    const existing = readJsonOrNull<Partial<ProvidersConfig>>(path)
    if (existing && Array.isArray(existing.providers)) {
      cache = withFallback(existing)
      reverseIndex = rebuildIndex(cache)
      return cache
    }
    // File physically exists but parsing failed → do not overwrite, run with empty default value (let user repair file)

    if (existsSync(path)) {
      logger.warn({ path }, '[CFG] providers.json exists but failed to parse — not overwriting, using empty defaults')
      cache = clone(DEFAULT_PROVIDERS)
      reverseIndex = rebuildIndex(cache)
      return cache
    }
    // The file really does not exist → write to seed

    const seed = clone(DEFAULT_PROVIDERS)
    writeJsonAtomic(path, seed)
    cache = seed
    reverseIndex = rebuildIndex(cache)
    logger.info({ path }, '[CFG] providers.json seeded with defaults')
    return cache
  })
}

type ProvidersChangeListener = () => void
const changeListeners: ProvidersChangeListener[] = []

/** Register providers.json change callback (for cross-instance state synchronization) */

export function onProvidersChange(fn: ProvidersChangeListener): () => void {
  changeListeners.push(fn)
  return () => {
    const idx = changeListeners.indexOf(fn)
    if (idx >= 0)
      changeListeners.splice(idx, 1)
  }
}

export async function updateProviders(updater: (draft: ProvidersConfig) => void): Promise<ProvidersConfig> {
  const path = getProvidersFilePath()
  const nextConfig = await withSerial(path, () => {
    const current = withFallback(readJsonOrNull<Partial<ProvidersConfig>>(path))
    updater(current)
    writeJsonAtomic(path, current)
    cache = current
    reverseIndex = rebuildIndex(cache)
    return cache
  })
  for (const fn of changeListeners)
    fn()
  return nextConfig
}

/** Reverse search: modelId → {provider, model} */

export function lookupModel(modelId: string): ResolvedProviderModel | null {
  if (!cache)
    loadProviders()
  return reverseIndex.get(modelId) ?? null
}

/** Flatten all providers × models and return a list for display */

export function flattenModels(): ResolvedProviderModel[] {
  const config = cache ?? loadProviders()
  const out: ResolvedProviderModel[] = []
  for (const provider of config.providers) {
    for (const model of provider.models) {
      // Consistent with reverseIndex: only the first one with the same name across providers is retained

      if (out.some(x => x.model.id === model.id))
        continue
      out.push({ provider, model })
    }
  }
  return out
}

export function getProvider(providerId: string): ProviderEntry | null {
  const config = cache ?? loadProviders()
  return config.providers.find(p => p.id === providerId) ?? null
}

/** For testing: reset cache */

export function resetProvidersCacheForTests(): void {
  cache = null
  reverseIndex = new Map()
}

/** For testing: directly inject in-memory providers, skip disk reading and writing */

export function setProvidersForTests(config: ProvidersConfig): void {
  cache = clone(config)
  reverseIndex = rebuildIndex(cache)
}

// ── File monitoring: external changes (other instances / manual editing) automatic reload ──

function reloadFromDisk() {
  const loaded = readJsonOrNull<Partial<ProvidersConfig>>(getProvidersFilePath())
  cache = withFallback(loaded)
  reverseIndex = rebuildIndex(cache)
}

let watcherActive = false

/** Start providers.json file monitoring */

export function startProvidersWatcher(): void {
  if (watcherActive)
    return
  const path = getProvidersFilePath()
  watchFile(path, { interval: 2000, persistent: false }, () => {
    logger.info('[CFG] providers.json changed externally, reloading')
    reloadFromDisk()
    for (const fn of changeListeners)
      fn()
  })
  watcherActive = true
}

/** Stop file monitoring */

export function stopProvidersWatcher(): void {
  if (!watcherActive)
    return
  unwatchFile(getProvidersFilePath())
  watcherActive = false
}

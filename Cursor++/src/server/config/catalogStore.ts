/**
 * models-catalog.json - a read-only snapshot of the upstream model catalog (the installer grabs it from models.dev)

 *
 * Purpose: Provide fuzzy search completion + default value prefill when panel "Add Model",

 *       Especially contextTokenLimit, a number that can only be found out by checking the official documentation.

 *
 * Format (some fields):

 *   {
 *     [providerKey]: {
 *       id, name, npm, doc, env,
 *       models: {
 *         [modelId]: { id, name, reasoning, tool_call, modalities, limit: { context, output }, ... }
 *       }
 *     }
 *   }
 *
 * Design:

 *   - Lazy loading + in-process caching, zero overhead when the panel is not in use

 *   - Flattening + deduplication by id (first-wins, same model parameters across providers)

 *   - Fuzzy search uses fuse.js, and only indexes id + name - in line with the user's intuition of "searching by model name"

 *   - File size 1.7MB / 4000+ models, pushing the full amount to webview is too heavy → only pushing search results

 */
import { readFileSync } from 'node:fs'
import Fuse from 'fuse.js'
import { logger } from '../logger'
import { getModelsCatalogFilePath } from './paths'

export interface CatalogEntry {
  /** Upstream provider key, e.g. "anthropic", "openai", "moark" */

  providerKey: string
  /** Upstream provider display name, e.g. "Anthropic" */

  providerName: string
  /** Model id, e.g. "claude-opus-4-5" */

  id: string
  /** Display name, e.g. "Claude Opus 4.5 (latest)" */

  name: string
  /** Context token limit (catalog.limit.context) */

  contextLimit: number
  /** Output token limit (catalog.limit.output) — not used yet, reserved for future expansion */

  outputLimit?: number
  /** Native reasoning/thinking support */

  reasoning: boolean
  /** Native tool_call support */

  toolCall: boolean
  /** The input modal contains image → can be mapped to supportsImages */

  hasImages: boolean
  /** Release date (YYYY-MM-DD) — used to sort search results in descending order */

  releaseDate?: string
}

interface CatalogRaw {
  [providerKey: string]: {
    id?: string
    name?: string
    models?: {
      [modelId: string]: {
        id?: string
        name?: string
        reasoning?: boolean
        tool_call?: boolean
        release_date?: string
        modalities?: { input?: string[], output?: string[] }
        limit?: { context?: number, output?: number }
      }
    }
  }
}

let cache: CatalogEntry[] | null = null
let fuse: Fuse<CatalogEntry> | null = null
let loadAttempted = false

function buildFuse(entries: CatalogEntry[]): Fuse<CatalogEntry> {
  return new Fuse(entries, {
    keys: [
      { name: 'id', weight: 2 },
      { name: 'name', weight: 1 },
    ],
    threshold: 0.4, // 0 = exact, 1 = match anything
    ignoreLocation: true, // Hit position doesn't matter (no preference for beginning)
    minMatchCharLength: 2,
    includeScore: false,
  })
}

function flatten(raw: CatalogRaw): CatalogEntry[] {
  // No id deduplication - different aggregators may have inconsistent contextLimit for the same model (the catalog is not cleaned),

  // All are reserved to allow users to pick the correct source.

  const out: CatalogEntry[] = []
  for (const [providerKey, prov] of Object.entries(raw)) {
    if (!prov || typeof prov !== 'object')
      continue
    const providerName = prov.name || providerKey
    const models = prov.models
    if (!models)
      continue
    for (const [modelId, m] of Object.entries(models)) {
      if (!m || typeof m !== 'object')
        continue
      const ctx = m.limit?.context
      if (typeof ctx !== 'number')
        continue // Only keep entries with context, otherwise prefilling is of little significance
      out.push({
        providerKey,
        providerName,
        id: m.id || modelId,
        name: m.name || m.id || modelId,
        contextLimit: ctx,
        outputLimit: typeof m.limit?.output === 'number' ? m.limit.output : undefined,
        reasoning: m.reasoning === true,
        toolCall: m.tool_call === true,
        hasImages: Array.isArray(m.modalities?.input) && m.modalities!.input!.includes('image'),
        releaseDate: typeof m.release_date === 'string' ? m.release_date : undefined,
      })
    }
  }
  return out
}

function loadCatalog(): CatalogEntry[] {
  if (cache)
    return cache
  if (loadAttempted)
    return []
  loadAttempted = true
  try {
    const path = getModelsCatalogFilePath()
    const raw = readFileSync(path, 'utf-8')
    const parsed = JSON.parse(raw) as CatalogRaw
    cache = flatten(parsed)
    fuse = buildFuse(cache)
    logger.info({ count: cache.length }, '[CFG] models catalog loaded')
    return cache
  }
  catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn({ err: msg }, '[CFG] models catalog unavailable (autocomplete disabled)')
    cache = []
    fuse = buildFuse(cache)
    return cache
  }
}

/**
 * Fuse.js fuzzy search id + name, returns the top N items.

 * Returns the latest entries in descending order by releaseDate when query is empty (browse mode).

 */
export function searchCatalog(query: string, limit = 20): CatalogEntry[] {
  const entries = loadCatalog()
  if (!query.trim()) {
    return [...entries]
      .sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? ''))
      .slice(0, limit)
  }
  if (!fuse)
    return []
  return fuse.search(query, { limit })
    .map(r => r.item)
    .sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? ''))
}

/** for testing */

export function resetCatalogCacheForTests(): void {
  cache = null
  fuse = null
  loadAttempted = false
}

export function setCatalogForTests(entries: CatalogEntry[]): void {
  cache = entries
  fuse = buildFuse(entries)
  loadAttempted = true
}

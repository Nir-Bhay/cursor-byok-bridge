/**
 * managed-skills.json — Local cache of official GetManagedSkills

 *
 * Process:

 *   1. Transparently transmit the client request to the official website (the URL is determined by the client’s original request header)

 *   2. Success → cache response to memory (10min) + persist to ~/.ccursor/managed-skills.json

 *   3. Failure → Read from ~/.ccursor/managed-skills.json

 *
 * Purpose: Skills (such as canvas/review, etc.) can still be injected when offline to keep functions available.

 */
import { logger } from '../logger'
import { readJsonOrNull, writeJsonAtomic } from './atomic'
import { getManagedSkillsFilePath } from './paths'

const OFFICIAL_BASE = 'https://api2.cursor.sh'
const ENDPOINT = '/aiserver.v1.DashboardService/GetManagedSkills'
const CACHE_TTL_MS = 10 * 60 * 1000

interface CacheEntry {
  expiresAt: number
  data: Record<string, unknown>
}

let cache: CacheEntry | null = null

function buildForwardHeaders(clientHeaders: Headers): Record<string, string> {
  const out: Record<string, string> = {
    'content-type': 'application/json',
    'connect-protocol-version': '1',
  }
  for (const key of ['authorization', 'user-agent', 'accept-language']) {
    const v = clientHeaders.get(key)
    if (v)
      out[key] = v
  }
  clientHeaders.forEach((value, key) => {
    if (key.toLowerCase().startsWith('x-cursor-'))
      out[key] = value
  })
  return out
}

function loadLocal(): Record<string, unknown> | null {
  return readJsonOrNull(getManagedSkillsFilePath())
}

function persistLocal(data: Record<string, unknown>): void {
  try {
    writeJsonAtomic(getManagedSkillsFilePath(), data)
  }
  catch (err) {
    logger.debug({ err: (err as Error).message }, '[SKILLS] persist to local failed (non-critical)')
  }
}

export async function fetchManagedSkills(
  clientHeaders: Headers,
): Promise<Record<string, unknown>> {
  const now = Date.now()
  if (cache && cache.expiresAt > now)
    return cache.data

  try {
    const res = await fetch(`${OFFICIAL_BASE}${ENDPOINT}`, {
      method: 'POST',
      headers: buildForwardHeaders(clientHeaders),
      body: '{}',
    })

    if (!res.ok) {
      logger.warn({ status: res.status }, '[SKILLS] upstream GetManagedSkills failed')
      return fallback()
    }

    const data = await res.json() as Record<string, unknown>
    cache = { expiresAt: now + CACHE_TTL_MS, data }
    const count = Array.isArray(data.skills) ? data.skills.length : 0
    logger.info({ count }, '[SKILLS] upstream GetManagedSkills fetched')
    persistLocal(data)
    return data
  }
  catch (err) {
    logger.warn({ err: (err as Error).message }, '[SKILLS] upstream GetManagedSkills error')
    return fallback()
  }
}

function fallback(): Record<string, unknown> {
  if (cache)
    return cache.data
  const local = loadLocal()
  if (local) {
    const count = Array.isArray((local as any).skills) ? (local as any).skills.length : 0
    cache = { expiresAt: Date.now() + CACHE_TTL_MS, data: local }
    logger.info({ count }, '[SKILLS] loaded managed skills from local cache')
    return local
  }
  return {}
}

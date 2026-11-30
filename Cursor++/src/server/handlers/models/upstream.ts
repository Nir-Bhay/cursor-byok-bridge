/**
 * Transparently transmit to the official Cursor backend to pull the real subscription model list.

 *
 * - Endpoint: https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels

 * - Authentication: directly reuse the client's original Authorization + x-cursor-* header, the server does not hold the token

 * - Cache: Global 5-minute TTL, shared across multiple calls (no need to break down by token dimension)

 *
 * Parsing method: ConnectRPC defaults to application/json (Connect Protocol),

 * We use fetch + Connect-style POST + fromJson decoding to avoid introducing Connect client.

 */
import type { AvailableModelsRequest, AvailableModelsResponse } from '../../gen/aiserver_v1_pb'
import { fromJson, toJson } from '@bufbuild/protobuf'
import { AvailableModelsRequestSchema, AvailableModelsResponseSchema } from '../../gen/aiserver_v1_pb'
import { logger } from '../../logger'

const UPSTREAM_URL = 'https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels'
const CACHE_TTL_MS = 5 * 60 * 1000

interface CacheEntry {
  key: string
  expiresAt: number
  response: AvailableModelsResponse
}

let cache: CacheEntry | null = null

/** Filter items from client request headers that need to be transparently transmitted to the official */

function buildForwardHeaders(clientHeaders: Headers): Record<string, string> {
  const out: Record<string, string> = {
    'content-type': 'application/json',
    'connect-protocol-version': '1',
  }
  const passlist = [
    'authorization',
    'user-agent',
    'accept-language',
  ]
  for (const key of passlist) {
    const v = clientHeaders.get(key)
    if (v)
      out[key] = v
  }
  // Transparent all x-cursor-* headers

  clientHeaders.forEach((value, key) => {
    if (key.toLowerCase().startsWith('x-cursor-'))
      out[key] = value
  })
  return out
}

export async function fetchUpstreamAvailableModels(
  clientHeaders: Headers,
  request: AvailableModelsRequest,
): Promise<AvailableModelsResponse | null> {
  // The cache key does not differentiate between tokens, but does differentiate between request forms (additionalModelNames, etc. will affect the response)

  const cacheKey = JSON.stringify({
    isNightly: request.isNightly,
    includeLongContextModels: request.includeLongContextModels,
    excludeMaxNamedModels: request.excludeMaxNamedModels,
    additionalModelNames: request.additionalModelNames,
    useModelParameters: request.useModelParameters,
    includeHiddenModels: request.includeHiddenModels,
  })

  const now = Date.now()
  if (cache && cache.key === cacheKey && cache.expiresAt > now) {
    return cache.response
  }

  try {
    const requestJson = toJson(AvailableModelsRequestSchema, request)
    const res = await fetch(UPSTREAM_URL, {
      method: 'POST',
      headers: buildForwardHeaders(clientHeaders),
      body: JSON.stringify(requestJson),
    })

    if (!res.ok) {
      logger.warn({ status: res.status, statusText: res.statusText }, '[MODEL] upstream availableModels failed')
      return cache?.response ?? null
    }

    const json = await res.json()
    // ignoreUnknownFields: The upstream proto may be newer than ours (such as displayConfiguration, etc.)

    // Strict decoding will throw an error and the entire BYOK list cannot be returned, while loose decoding ensures forward compatibility.

    const response = fromJson(
      AvailableModelsResponseSchema,
      json as Parameters<typeof fromJson>[1],
      { ignoreUnknownFields: true },
    )
    cache = { key: cacheKey, expiresAt: now + CACHE_TTL_MS, response }
    logger.info({ count: response.models.length }, '[MODEL] upstream availableModels fetched')
    return response
  }
  catch (err) {
    logger.warn({ err: (err as Error).message }, '[MODEL] upstream availableModels error')
    return cache?.response ?? null
  }
}

/** For testing/debugging: clear cache */

export function resetUpstreamCacheForTests(): void {
  cache = null
}

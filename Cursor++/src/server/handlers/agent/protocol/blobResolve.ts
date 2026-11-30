/**
 * Secondary unpacking of Blob morphological fields

 *
 * parseRunRequest is a synchronous function and only records blob references. Actual retrieval of data from blobStore

 * It relies on warmup + synchronous get, so it is placed after parseRunRequest and before entering the hot path.

 * A dedicated resolve phase.

 */
import type { ParsedRunRequest } from './types'
import { getCachedBlob } from '../blobStore'
import { logger } from '../../../logger'

/** Collect all blobIds in parsed that need to be retrieved from blobStore (currently only extraContextEntries) */

export function collectExtraContextBlobIds(parsed: ParsedRunRequest): string[] {
  return parsed.extraContextEntries
    .filter(e => !e.data && !!e.blobId)
    .map(e => e.blobId!)
}

/**
 * Retrieve the blob content of extraContextEntries from blobStore and replace blobId → data in place.

 * It must be called after the caller has warmupBlobsAsync, otherwise it will miss.

 *
 * The data in blobStore is stored in base64, which is decoded here as UTF-8 text (extra context is essentially

 * For long text fragments, do not do JSON.parse to avoid failure when encountering plain text).

 * Missed entries retain the blobId, allowing downstream templates to display a pending placeholder.

 */
export function resolveExtraContextBlobs(parsed: ParsedRunRequest): { resolved: number, missed: number } {
  let resolved = 0
  let missed = 0
  for (const entry of parsed.extraContextEntries) {
    if (entry.data || !entry.blobId)
      continue
    const cached = getCachedBlob(entry.blobId)
    if (!cached) {
      missed++
      continue
    }
    try {
      entry.data = Buffer.from(cached, 'base64').toString('utf-8')
      delete entry.blobId
      resolved++
    }
    catch (err) {
      logger.warn(
        { blobId: entry.blobId, error: (err as Error).message },
        '[PROTOCOL] failed to decode extra_context blob as utf-8',
      )
      missed++
    }
  }
  if (resolved > 0 || missed > 0) {
    logger.debug({ resolved, missed }, '[PROTOCOL] resolveExtraContextBlobs')
  }
  return { resolved, missed }
}

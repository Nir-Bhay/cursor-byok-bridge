/**
 * Blob Store — Server end blob cache

 *
 * Double layer storage:

 *   1. Memory Map (main path) - synchronous reading and writing to ensure non-blocking of generator/hot path

 *   2. SQLite (persistence) — asynchronous writing, warm-up at startup

 *
 * Server caches the blob contents each time it issues setBlobArgs.

 * When the next round of Client brings back blob IDs, the Server reads directly from the memory cache.

 * There is no need to get it back from the Client through the getBlobArgs handshake.

 *
 * The getBlobArgs handshake is unreliable in SSE degraded mode (Server cannot wait for Client to return in the middle of yield),

 * Therefore server-side caching is necessary.

 */
import { logger } from '../../logger';
import { loadPersistedBlob, persistBlob } from '../../database/blobs';

/** blobId → blobData (base64) */
const blobCache = new Map<string, string>();

/**
 * Synchronous write in-memory cache + fire-and-forget persistence to DB.

 * The caller does not need to wait. If DB fails, it will only be logged and the process will not be interrupted.

 */
export function cacheBlob(blobId: string, blobData: string): void {
    blobCache.set(blobId, blobData);
    persistBlob(blobId, blobData).catch(err => {
        logger.warn({ blobId, error: (err as Error).message }, '[SESSION] persistBlob failed (continuing)');
    });
}

/**
 * Read from memory cache synchronously.

 * If missed, undefined is returned - the caller should call warmupBlobsAsync to warm up before entering the hot path.

 */
export function getCachedBlob(blobId: string): string | undefined {
    return blobCache.get(blobId);
}

/**
 * Asynchronous warmup: Load specified blobs from DB to memory cache.

 * It should be called once before entering the generator/hot path to ensure that subsequent getCachedBlob hits synchronously.

 */
export async function warmupBlobsAsync(blobIds: string[]): Promise<void> {
    const missing = blobIds.filter(id => !blobCache.has(id));
    if (missing.length === 0) return;

    await Promise.all(missing.map(async id => {
        try {
            const data = await loadPersistedBlob(id);
            if (data !== undefined) {
                blobCache.set(id, data);
            }
        } catch (err) {
            logger.warn({ blobId: id, error: (err as Error).message }, '[SESSION] warmupBlob failed');
        }
    }));
}

/** Get multiple blobs from the cache and return an array of decoded JSON objects */

export function getCachedBlobsAsMessages(blobIds: string[]): Array<Record<string, unknown>> {
    const messages: Array<Record<string, unknown>> = [];
    if (blobIds.length > 0) {
        const cacheKeys = [...blobCache.keys()].slice(0, 3);
        logger.debug({ requestedFirst: blobIds[0], cacheKeySamples: cacheKeys, cacheSize: blobCache.size }, '[SESSION] blob cache lookup');
    }
    for (const id of blobIds) {
        const data = blobCache.get(id);
        if (data) {
            try {
                const json = JSON.parse(Buffer.from(data, 'base64').toString('utf-8'));
                messages.push(json);
            } catch (e) {
                logger.warn({ blobId: id, error: (e as Error).message }, '[SESSION] failed to decode cached blob');
            }
        } else {
            logger.debug({ blobId: id }, '[SESSION] blob not in cache');
        }
    }
    return messages;
}

/** Clean up expired cache (simple LRU to prevent memory leaks) */

export function cleanupBlobCache(maxSize = 10000): void {
    if (blobCache.size > maxSize) {
        const keysToDelete = [...blobCache.keys()].slice(0, blobCache.size - maxSize);
        for (const key of keysToDelete) {
            blobCache.delete(key);
        }
        logger.debug({ removed: keysToDelete.length, remaining: blobCache.size }, '[SESSION] blob cache cleanup');
    }
}

export function resetBlobCacheForTests(): void {
    blobCache.clear();
}

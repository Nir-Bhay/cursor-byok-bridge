/**
 * Clone Bloodline Registry — Record Fork Chat of source → new Conversation mapping

 *
 * Background:

 *   When the user "Fork Chat" in the Cursor client, deepCloneComposer converts the entire

 *   The conversation is copied to a new composer (remaps all bubbleIds/blobIds). After copying is complete, the client

 *   Agent.v1.AgentService/NotifyConversationClone will be called to register this clone with the backend.

 *   blood relationship(new conversationId ← source conversationId + source requestId).

 *
 *   The cloned blob itself is uploaded by UploadConversationBlobs and cached by blobStore, so fork

 *   When the outgoing dialog is run for the first time, the history blob is already in the cache and can be reconstructed normally. NotifyConversationClone

 *   Only carries lineage metadata and does not contain blob content.

 *
 * Purpose:

 *   1. ACK client call to avoid unimplemented error + client retry noise 3 times.

 *   2. Lineage observability - when logging/diagnosing, you can see where a certain conversation came from.

 *   3. Leave interfaces for future expansion (such as transcript aggregation, return to source via getBlobArgs in Privacy Mode).

 *
 * The design is consistent with blobStore: pure memory map, simple LRU to prevent leakage. Lineage is auxiliary metadata,

 * It doesn't matter if the process is restarted (the history of the fork conversation relies on cached/uploaded blobs, not this registry).

 */
import { logger } from '../../logger'

export interface CloneLineage {
  /** Source conversation id (the one that was forked) */

  sourceConversationId: string
  /** The requestId of the last bubble with requestId in the source conversation (fork bifurcation point positioning) */

  sourceRequestId: string
}

/** newConversationId → bloodline */

const cloneLineage = new Map<string, CloneLineage>()

const MAX_LINEAGE_ENTRIES = 5000

export function registerCloneLineage(newConversationId: string, lineage: CloneLineage): void {
  if (!newConversationId)
    return
  cloneLineage.set(newConversationId, lineage)
  if (cloneLineage.size > MAX_LINEAGE_ENTRIES) {
    // Simple LRU: delete the earliest inserted items (Map maintains the insertion order)

    const overflow = cloneLineage.size - MAX_LINEAGE_ENTRIES
    let removed = 0
    for (const key of cloneLineage.keys()) {
      cloneLineage.delete(key)
      if (++removed >= overflow)
        break
    }
  }
  logger.debug(
    { newConversationId, ...lineage, total: cloneLineage.size },
    '[CLONE] registered fork lineage',
  )
}

/** Check whether a conversation fork from other conversations,Returns bloodline or undefined */

export function getCloneLineage(conversationId: string): CloneLineage | undefined {
  return cloneLineage.get(conversationId)
}

export function resetCloneRegistryForTests(): void {
  cloneLineage.clear()
}

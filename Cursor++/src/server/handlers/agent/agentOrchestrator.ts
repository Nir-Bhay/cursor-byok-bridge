import type { AgentServerMessage } from '../../gen/agent_v1_pb';
import { collectExtraContextBlobIds, parseRunRequest, resolveExtraContextBlobs } from './protocol';
import type { AgentSession } from './session';
import { handleSummarizeAction } from './summarizeRuntime';
import { handleConversationRun } from './conversationRuntime';
import { clearPersistedConversationCheckpoint, getPersistedConversationCheckpoint } from '../../database/checkpoints';
import { warmupBlobsAsync } from './blobStore';
import { logger } from '../../logger';
import { isAgentRunAbortedError } from './wait';
import {
    applyMcpsPart,
    applyRulesPart,
    applySkillsPart,
    applySubagentsPart,
    fetchMcpsPart,
    fetchRulesPart,
    fetchSkillsPart,
    fetchSubagentsPart,
} from './requestContextParts';

export async function* handleRunRequest(
    msg: Record<string, unknown>,
    session: AgentSession | null = null,
): AsyncIterable<AgentServerMessage> {
    const parsed = parseRunRequest(msg);
    // kvGetBlob request id — independent of conversationRuntime's blobCounter.

    // Use the high starting value to avoid the latter (increasing from 0) value range to prevent ID collisions.

    let nextBlobRequestId = 900_000;

    try {
        const persistedCheckpoint = await getPersistedConversationCheckpoint(parsed.conversationId);
        if (persistedCheckpoint) {
            // The client is the source of truth. sqlite checkpoint is only used for auto-summarize persistence,

            // Not used to override the client's conversationState.

            const clientSentHistory = parsed.historyBlobIds.length > 0;

            if (!clientSentHistory) {
                // The client is the source of truth - use empty when it is sent, and do not restore from sqlite.

                // Empty CS scenario: revert / new session. The client always carries history (log evidence) when switching between models.

                // SQLite checkpoint is retained and is only used for auto-summarize and disaster recovery backup.

                logger.info({
                    conversationId: parsed.conversationId,
                    persistedBlobIds: persistedCheckpoint.rootBlobIds.length,
                }, '[AGENT] empty conversationState with existing checkpoint — trusting client, skipping restore');
            } else {
                // The client actively returned the historical blob → using the client as the source of truth.

                // Only add the value cached in SQLite when the client does not carry tokenDetails to avoid context usage display jumps.

                // Note: summaryArchiveIds does not perform fallback, because the client has already decided which summary to bring in this round.

                if (!parsed.historyTokenDetails) {
                    parsed.historyTokenDetails = persistedCheckpoint.tokenDetails;
                    logger.debug({
                        conversationId: parsed.conversationId,
                        tokenDetails: parsed.historyTokenDetails,
                    }, '[AGENT] merged tokenDetails from sqlite (client did not provide)');
                }
            }
        }

        // Warm-up: Load historical blobs from DB to the memory cache to ensure that getCachedBlob in the subsequent generator is hit synchronously.

        // Merge the blob references of historyBlobIds + extraContextEntries to avoid multiple rounds of disk IO in one warmup.

        const extraContextBlobIds = collectExtraContextBlobIds(parsed);
        const blobsToWarmup = parsed.historyBlobIds.length > 0 || parsed.historyTurnBlobIds.length > 0 || extraContextBlobIds.length > 0
            ? [...parsed.historyBlobIds, ...parsed.historyTurnBlobIds, ...extraContextBlobIds]
            : [];
        if (blobsToWarmup.length > 0) {
            await warmupBlobsAsync(blobsToWarmup);
        }

        // After Warmup, do a synchronization resolve and replace the blobId → data of extraContextEntries in place.

        // Missing entries will retain the blobId, and the subsequent preamble will be exposed using the <extra_context_pending> placeholder.

        if (extraContextBlobIds.length > 0) {
            resolveExtraContextBlobs(parsed);
        }

        // Cursor 3.13+ ref_only: Four types of stable contexts are located in client-side transient blobs.

        // Strict serial retrieval is compatible with the old client's behavior of not returning getBlobResult.id; dual mode is

        // These references are not exposed in parseRunRequest, so the fetch is not repeated.

        if (parsed.rulesBlobId) {
            const rulesPart = yield* fetchRulesPart({
                session,
                blobId: parsed.rulesBlobId,
                allocateBlobId: () => nextBlobRequestId++,
            });
            if (rulesPart)
                applyRulesPart(parsed, rulesPart);
        }
        if (parsed.skillsBlobId) {
            const skillsPart = yield* fetchSkillsPart({
                session,
                blobId: parsed.skillsBlobId,
                allocateBlobId: () => nextBlobRequestId++,
            });
            if (skillsPart)
                applySkillsPart(parsed, skillsPart);
        }
        if (parsed.subagentsBlobId) {
            const subagentsPart = yield* fetchSubagentsPart({
                session,
                blobId: parsed.subagentsBlobId,
                allocateBlobId: () => nextBlobRequestId++,
            });
            if (subagentsPart)
                applySubagentsPart(parsed, subagentsPart);
        }
        if (parsed.mcpsBlobId) {
            const mcpsPart = yield* fetchMcpsPart({
                session,
                blobId: parsed.mcpsBlobId,
                allocateBlobId: () => nextBlobRequestId++,
            });
            if (mcpsPart)
                applyMcpsPart(parsed, mcpsPart);
        }

        if (parsed.isSummarize) {
            yield* handleSummarizeAction(parsed, session);
            return;
        }

        const hasUserContent = parsed.userText || parsed.selectedImages.length > 0
        if (!hasUserContent && !parsed.isResume && !parsed.isExecutePlan && !parsed.isBackgroundTaskCompletion) {
            logger.warn({ keys: Object.keys(msg) }, '[AGENT] runRequest without userText/images, resume, executePlan, summarizeAction, or backgroundTaskCompletionAction');
            return;
        }

        yield* handleConversationRun(parsed, session);
    } catch (error) {
        if (isAgentRunAbortedError(error)) {
            logger.info({
                conversationId: parsed.conversationId,
                execMessageId: error.execMessageId,
                error: error.message,
            }, '[AGENT] run aborted by client exec control message');
            return;
        }
        throw error;
    }
}

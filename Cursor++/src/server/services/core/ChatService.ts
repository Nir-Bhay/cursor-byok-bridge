/**
 * aiserver.v1.ChatService — unified conversation service

 *
 * 14 methods, Cursor’s new version of unified dialogue entrance:

 *   - StreamUnifiedChatWithTools (bidi) — main conversation stream, supports tool calling

 *   - StreamUnifiedChatWithToolsSSE/Poll — SSE/polling downgrade variant

 *   - StreamUnifiedChatWithToolsIdempotent — idempotent version

 *   - StreamUnifiedChat — legacy streaming chat

 *   - GetConversationSummary, StreamSpeculativeSummaries — Conversation summaries

 *   - StreamFullFileCmdK — full file CmdK

 *   - GetPromptDryRun, ConvertOALToNAL — Debug/Convert

 *
 * Transport: backendUrl (api2.cursor.sh)
 *   Some methods are covered by transport:

 *     - StreamUnifiedChatWithTools, Idempotent, Warm → agenticComposerTransport (bidi)
 *
 * TODO: Implement LLM translation layer to convert Cursor conversation protocol into Anthropic/OpenAI/Gemini API calls

 */
import type { ConnectRouter } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import { ChatService, StreamUnifiedChatRequestSchema, type StreamUnifiedChatRequest } from '../../gen/aiserver_v1_pb';
import { buildConversationSummary, buildSpeculativeConversationSummaries } from '../../handlers/chat/summary';
import { getLatestConversationSummary, persistConversationSummaries } from '../../database/chatSummaries';
import { logger } from '../../logger';

async function withPersistedPreviousSummary(req: StreamUnifiedChatRequest): Promise<StreamUnifiedChatRequest> {
    if (req.conversationSummary || !req.conversationId) {
        return req;
    }

    const persistedSummary = await getLatestConversationSummary(req.conversationId);
    if (!persistedSummary) {
        return req;
    }

    return create(StreamUnifiedChatRequestSchema, {
        ...req,
        conversationSummary: persistedSummary,
    });
}

export default (router: ConnectRouter) => {
    router.service(ChatService, {
        getConversationSummary: async (req) => {
            const hydratedReq = await withPersistedPreviousSummary(req);
            const summary = buildConversationSummary(hydratedReq);
            await persistConversationSummaries(hydratedReq.conversationId, 'latest', [summary]);
            logger.info({
                conversationId: hydratedReq.conversationId,
                messageCount: hydratedReq.conversation.length,
                truncationLastBubbleIdInclusive: summary.truncationLastBubbleIdInclusive,
                resumeBubbleId: summary.clientShouldStartSendingFromInclusiveBubbleId,
                includesToolResults: summary.includesToolResults,
                strategy: summary.strategy,
                usedPersistedPreviousSummary: !req.conversationSummary && hydratedReq.conversationSummary !== undefined,
            }, '[SVC] chat conversation summary generated');
            return summary;
        },

        streamSpeculativeSummaries: async function* (req) {
            const hydratedReq = await withPersistedPreviousSummary(req);
            const summaries = buildSpeculativeConversationSummaries(hydratedReq);
            await persistConversationSummaries(hydratedReq.conversationId, 'speculative', summaries);
            logger.info({
                conversationId: hydratedReq.conversationId,
                messageCount: hydratedReq.conversation.length,
                candidateCount: summaries.length,
                truncationLastBubbleIdsInclusive: summaries.map(summary => summary.truncationLastBubbleIdInclusive),
                usedPersistedPreviousSummary: !req.conversationSummary && hydratedReq.conversationSummary !== undefined,
            }, '[SVC] chat speculative summaries generated');
            for (const summary of summaries) {
                yield summary;
            }
        },
    });
};

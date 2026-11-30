import type { AgentServerMessage } from '../../gen/agent_v1_pb';
import { checkpoint } from './stream';
import { clampTokenDetails, computeContextUsagePercent, type UsageTotals } from './usage';
import { summarizeAssistantContent } from './transcript';
import { persistConversationCheckpoint } from '../../database/checkpoints';
import type { LLMContentBlock } from '../llm/types';
import { logger } from '../../logger';

export function emitRollingCheckpoint(params: {
    conversationId: string;
    round: number;
    nextBlobbedMessageIndex: number;
    allBlobIds: string[];
    turnBlobIds: string[];
    summaryArchiveIds: string[];
    usedTokensEstimate: number;
    contextTokenLimit: number;
    mode: string;
    lastAssistantContent: LLMContentBlock[] | undefined;
    usageTotals: UsageTotals;
    workspaceUris?: string[];
    /** The model name of the current provider runtime, providerOptions.cursor.modelName used for reasoning block */

    modelName?: string;
    /** The file path that has been read in this session (Read tool target) will be extracted from the tool registry when connecting to P5 in the future. */

    readPaths?: string[];
    /** The git repo list of the current workspace, used for ConversationStateStructure.trackedGitRepoBranches / activeBranchName */

    gitRepos?: Array<{ path: string, branchName: string }>;
    /** Context Window breakdown classification token details */

    breakdownCategories?: Array<{ id: string, label: string, estimatedTokens: number }>;
}): AgentServerMessage {
    const rollingAssistantSummary = summarizeAssistantContent(params.lastAssistantContent);
    const rollingTokenDetails = clampTokenDetails(params.usedTokensEstimate, params.contextTokenLimit);
    const rollingContextUsagePercent = computeContextUsagePercent(
        rollingTokenDetails.usedTokens,
        rollingTokenDetails.maxTokens,
    );

    logger.info({
        conversationId: params.conversationId,
        round: params.round,
        nextBlobbedMessageIndex: params.nextBlobbedMessageIndex,
        rollingTokenDetails,
        rollingContextUsagePercent,
        usageTotals: params.usageTotals,
    }, '[SESSION] round checkpoint update');

    persistConversationCheckpoint({
        conversationId: params.conversationId,
        kind: 'draft',
        rootBlobIds: params.allBlobIds,
        turnBlobIds: params.turnBlobIds,
        summaryArchiveIds: params.summaryArchiveIds,
        tokenDetails: rollingTokenDetails,
        mode: params.mode,
        updatedAt: Date.now(),
    });

    return checkpoint(
        params.allBlobIds,
        rollingTokenDetails.usedTokens,
        rollingTokenDetails.maxTokens,
        params.mode,
        rollingAssistantSummary,
        {
            turnBlobIds: params.turnBlobIds,
            summaryArchiveIds: params.summaryArchiveIds,
            workspaceUris: params.workspaceUris,
            readPaths: params.readPaths,
            modelName: params.modelName,
            gitRepos: params.gitRepos,
            breakdownCategories: params.breakdownCategories,
        },
    );
}

export function emitFinalCheckpoint(params: {
    conversationId: string;
    allBlobIds: string[];
    turnBlobIds: string[];
    summaryArchiveIds: string[];
    usedTokensEstimate: number;
    contextTokenLimit: number;
    mode: string;
    lastAssistantContent: LLMContentBlock[] | undefined;
    usageTotals: UsageTotals;
    workspaceUris?: string[];
    /** The model name of the current provider runtime, providerOptions.cursor.modelName used for reasoning block */

    modelName?: string;
    /** The file path that has been read in this session (Read tool target) will be extracted from the tool registry when connecting to P5 in the future. */

    readPaths?: string[];
    /** The git repo list of the current workspace, used for ConversationStateStructure.trackedGitRepoBranches / activeBranchName */

    gitRepos?: Array<{ path: string, branchName: string }>;
    /** Context Window breakdown classification token details */

    breakdownCategories?: Array<{ id: string, label: string, estimatedTokens: number }>;
}): AgentServerMessage {
    const assistantSummary = summarizeAssistantContent(params.lastAssistantContent);
    const tokenDetails = clampTokenDetails(params.usedTokensEstimate, params.contextTokenLimit);
    const contextUsagePercent = computeContextUsagePercent(tokenDetails.usedTokens, tokenDetails.maxTokens);

    logger.info({
        conversationId: params.conversationId,
        blocks: params.lastAssistantContent?.length ?? 0,
        types: params.lastAssistantContent?.map(b => b.type) ?? [],
        thinkingLen: assistantSummary.thinking?.length ?? 0,
        textLen: assistantSummary.text?.length ?? 0,
        tokenDetails,
        contextUsagePercent,
        usageTotals: params.usageTotals,
    }, '[SESSION] checkpoint assistant content');

    persistConversationCheckpoint({
        conversationId: params.conversationId,
        kind: 'committed',
        rootBlobIds: params.allBlobIds,
        turnBlobIds: params.turnBlobIds,
        summaryArchiveIds: params.summaryArchiveIds,
        tokenDetails,
        mode: params.mode,
        updatedAt: Date.now(),
    });

    return checkpoint(
        params.allBlobIds,
        tokenDetails.usedTokens,
        tokenDetails.maxTokens,
        params.mode,
        assistantSummary,
        {
            turnBlobIds: params.turnBlobIds,
            summaryArchiveIds: params.summaryArchiveIds,
            workspaceUris: params.workspaceUris,
            readPaths: params.readPaths,
            modelName: params.modelName,
            gitRepos: params.gitRepos,
            breakdownCategories: params.breakdownCategories,
        },
    );
}

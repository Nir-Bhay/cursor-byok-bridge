import { createHash } from 'crypto';
import { create, toBinary } from '@bufbuild/protobuf';
import { ConversationSummaryArchiveSchema } from '../../gen/agent_v1_pb';
import { cacheBlob } from './blobStore';
import { encodeBlob } from './blob';
import {
    COMPACTION_LONG_BODY_KEEP_TAIL,
    COMPACTION_LONG_BODY_THRESHOLD,
    COMPACTION_MEDIUM_BODY_KEEP_TAIL,
    COMPACTION_MEDIUM_BODY_THRESHOLD,
    COMPACTION_TAIL_BUDGET_RATIO,
} from './constants';
import type { LLMMessage } from '../llm/types';
import type { HistoryEntry } from './historyManager';
import { isPreambleUserMessage } from './historyManager';

export interface CompactionPlan {
    leading: HistoryEntry[];
    /** Give it to the model to write the summary */

    summarizeEntries: HistoryEntry[];
    /** those which are superseded by abstracts. User instructions pinned at the beginning of tail are present on both sides, not counted (see planCompaction) */

    replacedEntries: HistoryEntry[];
    /** The part left as is after the abstract */

    keepTail: HistoryEntry[];
}

export interface CompactionArtifacts {
    summaryText: string;
    summaryBlobId: string;
    summaryBlobData: string;
    archiveBlobs: Array<{ blobId: string; blobData: string; blobDataRaw?: Uint8Array }>;
    nextRootBlobIds: string[];
    nextSummaryArchiveIds: string[];
}

/**
 * MCP schema placeholder swallowed by digest.

 *
 * GetDynamicTools returns the tool schema - factual data, not conversation history.

 * Feeding it as-is to the summarizer has two harmful effects:

 *   1. A single namespace query requires about 6k tokens, which is a waste of time summary prompt

 *   2. After the summary is converted into natural language, the schema accuracy is lost, and LLM will "remember" that it has checked these tools.

 *      So I took the fabricated parameters and adjusted CallDynamicTool.

 *
 * Fortunately, the <dynamic_tools> section is in the system prompt, and the leading of compaction will be completely retained——

 * The namespace list is not lost, only the schema. So here you can explicitly tell subsequent rounds to "check again".

 */
const DYNAMIC_TOOLS_SCHEMA_PLACEHOLDER
    = '<tool schemas omitted from summary — call GetDynamicTools again before using these tools>';

function formatToolResultForSummary(toolName: string | undefined, content: string): string {
    if (toolName === 'GetDynamicTools')
        return `[tool result] GetDynamicTools: ${DYNAMIC_TOOLS_SCHEMA_PLACEHOLDER}`;
    return `[tool result] ${toolName ?? ''}: ${content.trim()}`;
}

export function formatMessageForSummary(message: LLMMessage): string {
    const lines: string[] = [];

    if (typeof message.content === 'string') {
        const text = message.content.trim();
        // OpenAI/Gemini form: tool result is a string message with role='tool'.

        // Only block GetDynamicTools, and keep the original output format unchanged.

        if (message.role === 'tool' && message.toolName === 'GetDynamicTools')
            lines.push(formatToolResultForSummary(message.toolName, text));
        else if (text)
            lines.push(text);
    } else {
        for (const block of message.content) {
            switch (block.type) {
                case 'text':
                    if (block.text.trim()) lines.push(block.text.trim());
                    break;
                case 'thinking':
                    if (block.text.trim()) lines.push(`[thinking] ${block.text.trim()}`);
                    break;
                case 'tool_use':
                    lines.push(`[tool call] ${block.name} ${JSON.stringify(block.input)}`);
                    break;
                case 'tool_result':
                    // Anthropic form: The tool result is the content block in the user message

                    lines.push(formatToolResultForSummary(block.toolName ?? block.toolUseId, block.content));
                    break;
            }
        }
    }

    const text = lines.join('\n').trim();
    return text ? `${message.role}:\n${text}` : '';
}

/** Starting from U+2E80 is the section where Chinese, Japanese, and Korean characters (and subsequent full-width symbols, proverbs, etc.) are located */

const CJK_START = 0x2E80;

/**
 * Latin characters and codes require approximately 4 characters per token; Chinese, Japanese and Korean characters require approximately 1 character per token,

 * Pressing ÷4 consistently will underestimate Chinese to one-third of its actual value.

 */
export function estimateTextTokens(text: string): number {
    let wideChars = 0;
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) >= CJK_START) wideChars++;
    }
    return Math.max(1, Math.ceil(wideChars + (text.length - wideChars) / 4));
}

export function estimateMessagesTokens(messages: Array<LLMMessage | { role: string; content: string }>): number {
    return messages.reduce((sum, message) => sum + estimateTextTokens(typeof message.content === 'string' ? message.content : formatMessageForSummary(message as LLMMessage)), 0);
}

function estimateEntriesTokens(entries: HistoryEntry[]): number {
    return estimateMessagesTokens(entries.map(entry => entry.message));
}

/**
 * When the tail (the part of the body from start) exceeds the budget, the oldest round - a non-tool message together with the following

 * tool Result - give the entire round to the abstract until it can fit. The last round is always retained and is needed for model continuation. Return tail to a new starting point.

 */
function fitTailToBudget(body: HistoryEntry[], start: number, budget: number): number {
    while (estimateEntriesTokens(body.slice(start)) > budget) {
        const nextRound = body.findIndex((entry, i) => i > start && entry.message.role !== 'tool');
        if (nextRound < 0) break;
        start = nextRound;
    }
    return start;
}

export function planCompaction(entries: HistoryEntry[], contextTokenLimit = 0): CompactionPlan {
    const leading: HistoryEntry[] = [];
    let index = 0;

    if (entries[index]?.message.role === 'system') {
        leading.push(entries[index]);
        index += 1;
    }
    if (entries[index] && isPreambleUserMessage(entries[index].message)) {
        leading.push(entries[index]);
        index += 1;
    }

    const body = entries.slice(index);
    let keepTailCount = body.length > COMPACTION_LONG_BODY_THRESHOLD
        ? COMPACTION_LONG_BODY_KEEP_TAIL
        : body.length > COMPACTION_MEDIUM_BODY_THRESHOLD
            ? COMPACTION_MEDIUM_BODY_KEEP_TAIL
            : 0;
    let summarizeCount = Math.max(0, body.length - keepTailCount);

    if (summarizeCount === 0 && body.length > COMPACTION_MEDIUM_BODY_THRESHOLD) {
        keepTailCount = COMPACTION_MEDIUM_BODY_KEEP_TAIL;
        summarizeCount = Math.max(0, body.length - keepTailCount);
    }

    // tool pairing integrity: ensure that the split point is not between tool call/result.

    //
    // Message sequence: assistant(tool_use:A) → tool(result:A) → assistant(tool_use:B) → tool(result:B)

    //
    // If keepTail starts with tool role, its paired assistant(tool_use) is on the summarize side,

    // Send "No tool call found for function call output" to OpenAI.

    //
    // Just exit to the assistant to which it belongs: its tool results are all listed behind it and are already in tail.

    // Going further forward will pull the earlier tool rounds back to the tail one by one, and no one in the long tool chain can be removed.

    while (body[summarizeCount]?.message.role === 'tool' && summarizeCount > 0)
        summarizeCount--;

    // The number of tools cannot stop the size: a few giant tools can make the tail close to the trigger line, and the next round will be triggered again.

    const tailBudget = contextTokenLimit > 0 ? contextTokenLimit * COMPACTION_TAIL_BUDGET_RATIO : Infinity;
    summarizeCount = fitTailToBudget(body, summarizeCount, tailBudget);

    // The original text of the user's instructions must be retained in the compressed history: the summary is a paraphrase and may be out of shape (the official client's segmentation will also preserve it retroactively).

    // In the long tool chain, the current round of instructions has already fallen on the summary side - when there is content in tail but no user messages, the original text of the last instruction is pinned to

    // It starts with tail, and the volume it occupies comes from the budget of tail. There is still this on the abstract side: The abstract should be written facing the task.

    // The instruction itself will exceed the budget only by summarizing it, otherwise it will never be suppressed. If tail is empty, it will not be nailed: that instruction has been answered.

    const tail = body.slice(summarizeCount);
    const lastInstruction = tail.length === 0 || tail.some(isUserInstruction)
        ? undefined
        : body.slice(0, summarizeCount).filter(isUserInstruction).at(-1);
    const pinned = lastInstruction && estimateEntriesTokens([lastInstruction]) <= tailBudget ? [lastInstruction] : [];
    summarizeCount = fitTailToBudget(body, summarizeCount, tailBudget - estimateEntriesTokens(pinned));

    const summarizeEntries = body.slice(0, summarizeCount);
    const replacedEntries = summarizeEntries.filter(entry => !pinned.includes(entry));

    // What is replaced is only the digest left over from the previous compression (or nothing) when there is nothing to compress: tuning the model again will only get the digest of the digest.

    if (replacedEntries.every(isSummaryEntry))
        return { leading, summarizeEntries: [], replacedEntries: [], keepTail: body };

    return { leading, summarizeEntries, replacedEntries, keepTail: [...pinned, ...body.slice(summarizeCount)] };
}

/** Messages written by users themselves - not counting tool_result carriers, nor attachment messages with only pictures. Only look at the form: historical repairs that rewrite the tool results of placing orders into user text are also included. */

function isUserInstruction(entry: HistoryEntry): boolean {
    const { role, content } = entry.message;
    return role === 'user'
        && (typeof content === 'string' ? content.trim().length > 0 : content.some(block => block.type === 'text'));
}

/** Fixed beginning of summary message. After the history is re-encoded, the isSummary tag on providerOptions will be lost, and only the content will still be recognized. */

const SUMMARY_MESSAGE_PREFIX = 'Previous conversation summary:\n';

function isSummaryEntry(entry: HistoryEntry): boolean {
    const { role, content } = entry.message;
    return role === 'assistant' && typeof content === 'string' && content.startsWith(SUMMARY_MESSAGE_PREFIX);
}

function encodeBinaryBlob(bytes: Uint8Array): { blobId: string; blobData: string; blobDataRaw: Uint8Array } {
    const blobData = Buffer.from(bytes).toString('base64');
    const blobId = createHash('sha256').update(blobData).digest('base64');
    return { blobId, blobData, blobDataRaw: bytes };
}

export function createCompactionArtifacts(params: {
    plan: CompactionPlan;
    summaryText: string;
    previousSummaryArchiveIds: string[];
}): CompactionArtifacts {
    const summaryBlob = encodeBlob({
        role: 'assistant',
        content: `${SUMMARY_MESSAGE_PREFIX}${params.summaryText}`,
        providerOptions: { cursor: { isSummary: true } },
    });
    cacheBlob(summaryBlob.blobId, summaryBlob.blobData);

    // The archive records the messages replaced by digests, and the digests left by the last compression are not counted.

    const archiveSourceBlobIds = params.plan.replacedEntries
        .filter(entry => !isSummaryEntry(entry))
        .map(entry => entry.blobId);

    const archiveBlobs: Array<{ blobId: string; blobData: string; blobDataRaw?: Uint8Array }> = [];
    let nextSummaryArchiveIds = [...params.previousSummaryArchiveIds];
    if (archiveSourceBlobIds.length > 0) {
        const encoder = new TextEncoder();
        const archiveMessage = create(ConversationSummaryArchiveSchema, {
            summarizedMessages: archiveSourceBlobIds.map(blobId => encoder.encode(blobId)),
            summary: params.summaryText,
            windowTail: params.plan.keepTail.length,
            summaryMessage: encoder.encode(summaryBlob.blobId),
        });
        const archiveBlob = encodeBinaryBlob(toBinary(ConversationSummaryArchiveSchema, archiveMessage));
        cacheBlob(archiveBlob.blobId, archiveBlob.blobData);
        archiveBlobs.push(archiveBlob);
        nextSummaryArchiveIds = [...nextSummaryArchiveIds, archiveBlob.blobId];
    }

    return {
        summaryText: params.summaryText,
        summaryBlobId: summaryBlob.blobId,
        summaryBlobData: summaryBlob.blobData,
        archiveBlobs,
        nextRootBlobIds: [
            ...params.plan.leading.map(entry => entry.blobId),
            summaryBlob.blobId,
            ...params.plan.keepTail.map(entry => entry.blobId),
        ],
        nextSummaryArchiveIds,
    };
}

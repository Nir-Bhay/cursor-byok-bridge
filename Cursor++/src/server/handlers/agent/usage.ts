import type { LLMUsage } from '../llm/types';

export interface UsageTotals {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
}

export function emptyUsageTotals(): UsageTotals {
    return {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
    };
}

export function addUsage(totals: UsageTotals, usage: LLMUsage): UsageTotals {
    return {
        inputTokens: totals.inputTokens + usage.inputTokens,
        outputTokens: totals.outputTokens + usage.outputTokens,
        cacheReadTokens: totals.cacheReadTokens + (usage.cacheReadTokens ?? 0),
        cacheWriteTokens: totals.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
    };
}

/**
 * Approximate current session context occupancy.

 *
 * inputTokens represents the complete prompt size of this round (including all historical messages), and is the most accurate context size signal.

 * outputTokens represents the new assistant content in this round, and prompt will be added in the next round.

 * The two are added together ≈ the expected inputTokens for the next round, as an approximation of "next round context pressure".

 */
export function estimateContextTokens(usage: LLMUsage): number {
    return Math.max(0, usage.inputTokens + usage.outputTokens);
}

export function clampTokenDetails(usedTokens: number, maxTokens: number): { usedTokens: number; maxTokens: number } {
    const safeMax = Math.max(1, maxTokens);
    return {
        usedTokens: Math.max(0, Math.min(usedTokens, safeMax)),
        maxTokens: safeMax,
    };
}

export function computeContextUsagePercent(usedTokens: number, maxTokens: number): number {
    const { usedTokens: safeUsed, maxTokens: safeMax } = clampTokenDetails(usedTokens, maxTokens);
    return Number(((safeUsed / safeMax) * 100).toFixed(2));
}

/**
 * Automatic compression trigger determination—absolute buffer mode

 *
 * Refer to Claude Code (buffer=13K, outputReserve=20K) but increase the reserve for Cursor IDE scenarios:

 *
 * Cursor Agent has IDE-specific fixed overhead per round - system prompt + preamble (~15K),

 * Registration tool schema (~10K), rules/skills/MCP instructions (~5K),

 * exec channel packaging + blob metadata overhead. ~20-30K more than the CLI environment.

 *
 *   effectiveWindow = maxTokens - outputReserve(20K)
 *   threshold = effectiveWindow - bufferTokens(20K)
 *
 * Calculated based on 80% triggering of 200K model:

 *   128K model: threshold=88K → ~69%, leaving 40K margin

 *   200K model: threshold=160K → ~80%, leaving 40K margin ← baseline

 *   1M model: threshold=960K → 96%, leaving 40K margin

 * 40K ≈ 2 rounds of Agent tool call margin (system 15K + tool result 15K + output 8K)

 */
const AUTOCOMPACT_BUFFER_TOKENS = 20_000
const MAX_OUTPUT_RESERVE = 20_000

export function getAutoCompactThreshold(maxTokens: number, maxOutputTokens = 8192): number {
    // When the model is not configured with contextTokenLimit, the window size is 0: there is no way to judge the occupancy, and the threshold cannot be calculated as a negative number and must be pressed every round.

    if (!(maxTokens > 0)) return Infinity
    const outputReserve = Math.min(maxOutputTokens, MAX_OUTPUT_RESERVE)
    const effective = maxTokens - outputReserve
    return effective - AUTOCOMPACT_BUFFER_TOKENS
}

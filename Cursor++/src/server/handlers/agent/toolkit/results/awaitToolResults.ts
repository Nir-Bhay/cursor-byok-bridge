/**
 * AwaitShell (awaitToolCall) result construction

 *
 * AwaitShell uses two exec channels according to the background job type and returns two results:

 *   - shell job: readArgs → readResult (read {terminalsFolder}/{shellId}.txt terminal file)

 *   - subagent job: subagentAwaitArgs → subagentAwaitResult
 *       oneof: complete{agentId, transcriptPath, toolCallCount, finalMessage}
 *            / still_running{agentId, transcriptPath}
 *            / not_found{agentId}
 *            / error{agentId, error}
 *   (gen: agent.v1.SubagentAwaitResult, main.unminify.js:30043)
 *
 * The result of terminal file reading is consistent with readToolCall (readResult),

 * Therefore, the shell branch reuses the file result link; this module only adds subagentAwaitResult processing.

 */
import {
    bool,
    num,
    obj,
    resultCase,
    str,
    truncate,
    type ToolResultEnvelope,
} from './shared';

/**
 * Convert the exec result of awaitToolCall into ToolResultEnvelope.

 *
 * Returning null indicates that this is not a result that await can handle (passed to the lower part of the call chain).

 */
export function buildAwaitExecToolResult(
    cursorToolType: string,
    execClientMsg: Record<string, unknown>,
    input: Record<string, unknown>,
): ToolResultEnvelope | null {
    if (cursorToolType !== 'awaitToolCall') return null;

    // subagent await channel

    if (execClientMsg.subagentAwaitResult !== undefined) {
        const sar = obj(execClientMsg.subagentAwaitResult);
        const rc = resultCase(sar); // { case: 'complete'|'stillRunning'|'notFound'|'error', value }
        if (rc) {
            return { result: { case: rc.case, value: rc.value } };
        }
        return { result: { case: 'error', value: { error: 'empty subagent await result' } } };
    }

    // shell await channel: terminal file reading (readResult)

    if (execClientMsg.readResult !== undefined) {
        const rr = obj(execClientMsg.readResult);
        if (rr.success) {
            const success = obj(rr.success);
            const output = success.data !== undefined
                ? { case: 'data', value: success.data }
                : { case: 'content', value: str(success.content) };
            return {
                result: {
                    case: 'success',
                    value: {
                        path: str(success.path, str(input.path)),
                        totalLines: num(success.totalLines),
                        fileSize: success.fileSize ?? 0,
                        truncated: bool(success.truncated),
                        rangeApplied: bool(success.rangeApplied),
                        ...(success.outputBlobId ? { outputBlobId: success.outputBlobId } : {}),
                        ...(success.readRange ? { readRange: obj(success.readRange) } : {}),
                        output,
                    },
                },
            };
        }
        const rc = resultCase(rr);
        return rc ? { result: rc } : { result: { case: 'error', value: { path: str(input.path), error: 'no result' } } };
    }

    return null;
}

export function normalizeAwaitToolResult(
    cursorToolType: string,
    resultCaseName: string,
    value: Record<string, unknown>,
): ToolResultEnvelope | null {
    if (cursorToolType !== 'awaitToolCall') return null;
    // The await result is retained as is (the case shape has been regularized).

    return { result: { case: resultCaseName || 'error', value } };
}

export function buildAwaitToolResultText(
    cursorToolType: string,
    resultCaseName: string,
    value: Record<string, unknown>,
): string | null {
    if (cursorToolType !== 'awaitToolCall') return null;

    switch (resultCaseName) {
        // ── subagent await ──
        case 'complete': {
            const finalMessage = str(value.finalMessage).trim();
            const transcriptPath = str(value.transcriptPath).trim();
            const parts: string[] = [];
            if (finalMessage) parts.push(finalMessage);
            if (transcriptPath) parts.push(`[Subagent transcript: ${transcriptPath}]`);
            const body = parts.join('\n\n').trim();
            return body || `Subagent completed${str(value.agentId) ? `: ${str(value.agentId)}` : ''}`;
        }
        case 'stillRunning': {
            const transcriptPath = str(value.transcriptPath).trim();
            return `Subagent ${str(value.agentId)} is still running.`
                + (transcriptPath ? ` [transcript: ${transcriptPath}]` : '')
                + ' Poll again with AwaitShell to keep monitoring.';
        }
        case 'notFound':
            return `No background job found for id ${str(value.agentId)}.`;
        case 'error':
            return `Await error${str(value.agentId) ? ` for ${str(value.agentId)}` : ''}: ${str(value.error, 'unknown error')}`;
        // ── shell await: terminal file content (success = readResult) ──

        case 'success': {
            const output = obj(value.output);
            if (output.case === 'content' && typeof output.value === 'string') return truncate(output.value, 12000);
            if (typeof output.content === 'string') return truncate(output.content, 12000);
            return truncate(JSON.stringify(value));
        }
        default:
            return `Await ${resultCaseName || 'error'}: ${JSON.stringify(value)}`;
    }
}

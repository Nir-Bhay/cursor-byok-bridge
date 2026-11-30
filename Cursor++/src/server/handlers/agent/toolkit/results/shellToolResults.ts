import { shellWorkingDirectoryArg } from '../pathUtils';
import { envelope, num, obj, str, truncate, type ToolResultEnvelope } from './shared';

/**
 * Shell output truncation threshold — align cursor-agent-exec's `co` accumulator (main.unminify.js:192898).

 *
 * Official strategy (ao = 1e4):

 *   Merged output <= 10000 characters → interleaved_output for full text, no truncation fields filled in

 *   Combined output > 10000 characters → interleaved_output Leave blank and change to fill in

 *       output_head first 5000 characters

 *       output_tail last 5000 characters

 *       elided_chars  totalChars - 10000
 *   stdout / stderr are always filled each, up to an upper limit of 1 MB (Cn = 1048576).

 *
 * We accumulate stdout/stderr on the shell stream path by ourselves, so we need to copy the same set of policies.

 * Otherwise, long output will feed 1 MB of original text into the context, and simple header truncation will discard the tail and report an error.

 */
const SHELL_OUTPUT_FULL_MAX = 10000;
const SHELL_OUTPUT_SIDE = 5000;

/** Calculate the truncated triplet according to the official threshold; return undefined if it does not exceed the threshold (the full text should be given at this time). */

function buildOutputTruncation(combined: string): { outputHead: string; outputTail: string; elidedChars: number } | undefined {
    if (combined.length <= SHELL_OUTPUT_FULL_MAX) return undefined;
    return {
        outputHead: combined.slice(0, SHELL_OUTPUT_SIDE),
        outputTail: combined.slice(-SHELL_OUTPUT_SIDE),
        elidedChars: combined.length - SHELL_OUTPUT_FULL_MAX,
    };
}

export function buildShellToolResult(
    input: Record<string, unknown>,
    state: {
        stdout: string;
        stderr: string;
        exitCode: number;
        cwd?: string;
        localExecutionTimeMs?: number;
        rejected?: { reason?: string };
        permissionDenied?: { command?: string; workingDirectory?: string; error?: string };
        /**
         * Command goes to background (ShellStreamBackgrounded). Execution side (cursor-agent-exec) upon timeout/user request

         * Transfer the shell to the background and report shellId/pid/msToWait/reason; the server constructs the "transferred to the background" result based on this,

         * Instead of mistaking the fragment output + exitCode=0 as success.

         */
        backgrounded?: {
            shellId: number;
            pid?: number;
            msToWait?: number;
            /** ShellBackgroundReason: 0=UNSPECIFIED, 1=TIMEOUT, 2=USER_REQUEST */
            reason?: number;
            terminalsFolder?: string;
        };
    },
): ToolResultEnvelope {
    if (state.rejected) {
        return { result: { case: 'rejected', value: { reason: state.rejected.reason ?? 'rejected' } } };
    }
    if (state.backgrounded) {
        const command = str(input.command);
        const workingDirectory = str(state.cwd, shellWorkingDirectoryArg(input));
        const combined = `${state.stdout}${state.stderr}`;
        // ShellSuccess carries shell_id(9) / pid(13) / ms_to_wait(15?) / background_reason(14).

        // Here, press the success case to download the disk. The text side (buildShellToolResultText) identifies the background state according to the shellId and reproduces it.

        // Client kZ's "moved to background" wording.

        return {
            result: {
                case: 'success',
                value: {
                    command,
                    workingDirectory,
                    output: combined,
                    stdout: state.stdout || undefined,
                    stderr: state.stderr || undefined,
                    exitCode: state.exitCode | 0,
                    localExecutionTimeMs: num(state.localExecutionTimeMs),
                    shellId: state.backgrounded.shellId,
                    ...(state.backgrounded.pid !== undefined ? { pid: state.backgrounded.pid } : {}),
                    ...(state.backgrounded.msToWait !== undefined ? { msToWait: state.backgrounded.msToWait } : {}),
                    ...(state.backgrounded.reason !== undefined ? { backgroundReason: state.backgrounded.reason } : {}),
                    ...(state.backgrounded.terminalsFolder ? { terminalsFolder: state.backgrounded.terminalsFolder } : {}),
                },
            },
        };
    }
    if (state.permissionDenied) {
        return {
            result: {
                case: 'permissionDenied',
                value: {
                    command: state.permissionDenied.command ?? str(input.command),
                    workingDirectory: state.permissionDenied.workingDirectory ?? shellWorkingDirectoryArg(input),
                    error: state.permissionDenied.error ?? 'permission denied',
                },
            },
        };
    }

    const command = str(input.command);
    const workingDirectory = str(state.cwd, shellWorkingDirectoryArg(input));
    const combined = `${state.stdout}${state.stderr}`;

    // When the threshold is exceeded, output(interleaved) is left blank and filled with head/tail/elided, which is consistent with the official co accumulator.

    const truncation = buildOutputTruncation(combined);

    if (state.exitCode === 0) {
        return {
            result: {
                case: 'success',
                value: {
                    command,
                    workingDirectory,
                    output: truncation ? '' : combined,
                    stdout: state.stdout || undefined,
                    stderr: state.stderr || undefined,
                    exitCode: state.exitCode | 0,
                    localExecutionTimeMs: num(state.localExecutionTimeMs),
                    ...(truncation ?? {}),
                },
            },
        };
    }

    return {
        result: {
            case: 'failure',
            value: {
                command,
                workingDirectory,
                stdout: state.stdout,
                stderr: state.stderr,
                output: truncation ? '' : combined,
                exitCode: state.exitCode | 0,
                localExecutionTimeMs: num(state.localExecutionTimeMs),
                ...(truncation ?? {}),
            },
        },
    };
}

export function normalizeShellToolResult(
    resultCaseName: string,
    value: Record<string, unknown>,
    input: Record<string, unknown>,
): ToolResultEnvelope {
    if (resultCaseName === 'success' || resultCaseName === 'failure') {
        return envelope(resultCaseName, {
            command: str(value.command, str(input.command)),
            workingDirectory: str(value.workingDirectory, shellWorkingDirectoryArg(input)),
            output: str(value.output),
            ...(typeof value.stdout === 'string' ? { stdout: value.stdout } : {}),
            ...(typeof value.stderr === 'string' ? { stderr: value.stderr } : {}),
            exitCode: num(value.exitCode) | 0,
            ...(value.localExecutionTimeMs !== undefined ? { localExecutionTimeMs: num(value.localExecutionTimeMs) } : {}),
            ...(typeof value.interleavedOutput === 'string' ? { interleavedOutput: value.interleavedOutput } : {}),
            // Output the truncated triplet (issued when the client > 10000 characters), and the text side will reproduce the head/tail rendering accordingly.

            ...(typeof value.outputHead === 'string' ? { outputHead: value.outputHead } : {}),
            ...(typeof value.outputTail === 'string' ? { outputTail: value.outputTail } : {}),
            ...(value.elidedChars !== undefined ? { elidedChars: num(value.elidedChars) } : {}),
            // The background status field is transparently transmitted (filled in by buildShellToolResult when the command is transferred to the background) for the text side to recognize and copy the kZ prompt.

            ...(value.shellId !== undefined ? { shellId: num(value.shellId) } : {}),
            ...(value.pid !== undefined ? { pid: num(value.pid) } : {}),
            ...(value.msToWait !== undefined ? { msToWait: num(value.msToWait) } : {}),
            ...(value.backgroundReason !== undefined ? { backgroundReason: num(value.backgroundReason) } : {}),
            ...(typeof value.terminalsFolder === 'string' ? { terminalsFolder: value.terminalsFolder } : {}),
        });
    }
    if (resultCaseName === 'permissionDenied' || resultCaseName === 'spawnError') {
        return envelope(resultCaseName, {
            command: str(value.command, str(input.command)),
            workingDirectory: str(value.workingDirectory, shellWorkingDirectoryArg(input)),
            error: str(value.error, resultCaseName),
        });
    }
    if (resultCaseName === 'rejected') {
        return envelope('rejected', { reason: str(value.reason, 'rejected') });
    }
    return envelope(resultCaseName || 'error', value);
}

/**
 * Replicate the "Transferred to background" prompt text of client kZ (main.unminify.js:123910).

 *
 * Original client text (3.5.38):

 *   USER_REQUEST: "The user manually backgrounded the command after {msToWait}ms."
 *   There is msToWait: "The command did not complete in {msToWait}ms and was sent to the background.\n"

 *   Bottom line: "Command exceeded block_until_ms and was moved to background.\n\n"

 *   Followed by "Output before backgrounding" + "Shell ID: {id}\n" + optional "PID: {pid}\n"

 *   + "Output will continue to be written to {path}. Don't mention Shell ID to the user."
 *   Where path = {terminalsFolder}/{shellId}.txt (terminalsFolder is the terminal file directory).

 */
function buildBackgroundedText(value: Record<string, unknown>): string {
    const shellId = num(value.shellId);
    const pid = typeof value.pid === 'number' ? value.pid : undefined;
    const msToWait = typeof value.msToWait === 'number' ? value.msToWait : undefined;
    const reason = num(value.backgroundReason); // 1=TIMEOUT, 2=USER_REQUEST
    const terminalsFolder = str(value.terminalsFolder);
    const outputPath = terminalsFolder ? `${terminalsFolder}/${shellId}.txt` : `<terminals_folder>/${shellId}.txt`;
    const collectedOutput = str(value.output) || `${str(value.stdout)}${str(value.stderr)}`;

    let head: string;
    if (reason === 2) {
        head = `The user manually backgrounded the command${msToWait !== undefined ? ` after ${msToWait}ms` : ''}.\n`;
    } else if (msToWait !== undefined) {
        head = `The command did not complete in ${msToWait}ms and was sent to the background.\n`;
    } else {
        head = 'Command exceeded block_until_ms and was moved to background.\n\n';
    }

    let text = head;
    if (collectedOutput.trim().length > 0) {
        text += `Output before backgrounding:\n\n\`\`\`\n${collectedOutput}\n\`\`\`\n\n`;
    }
    text += `Shell ID: ${shellId}\n`;
    if (pid !== undefined && pid !== 0) text += `PID: ${pid}\n`;
    text += `Output will continue to be written to ${outputPath}. Don't mention Shell ID to the user. Use AwaitShell with this Shell ID to poll for completion.`;
    return text;
}

export function buildShellToolResultText(
    resultCaseName: string,
    value: Record<string, unknown>,
    input: Record<string, unknown>,
): string {
    // Background status: success case but carries shellId (the command has been transferred to the background, not actually completed).

    if (resultCaseName === 'success' && value.shellId !== undefined) {
        return buildBackgroundedText(value);
    }
    if (resultCaseName === 'success' || resultCaseName === 'failure') {
        const head = str(value.outputHead);
        const tail = str(value.outputTail);
        const elided = num(value.elidedChars);

        // Truncated state: priority is given to the official head/tail representation. Simple head truncation will lose the tail,

        // The error reported for compilation/testing commands is usually at the end.

        if (head || tail) {
            return [
                `command: ${str(value.command, str(input.command))}`,
                `exit_code: ${num(value.exitCode)}`,
                head ? `output (first ${head.length} chars):\n${head}` : '',
                elided > 0 ? `... [${elided} chars elided] ...` : '',
                tail ? `output (last ${tail.length} chars):\n${tail}` : '',
            ].filter(Boolean).join('\n\n');
        }

        const stdout = str(value.stdout);
        const stderr = str(value.stderr);
        const output = str(value.output);
        return truncate([
            `command: ${str(value.command, str(input.command))}`,
            `exit_code: ${num(value.exitCode)}`,
            stdout ? `stdout:\n${stdout}` : '',
            stderr ? `stderr:\n${stderr}` : '',
            !stdout && !stderr && output ? `output:\n${output}` : '',
        ].filter(Boolean).join('\n\n'));
    }
    if (resultCaseName === 'permissionDenied') {
        return `Shell permission denied: ${str(value.error, 'permission denied')}`;
    }
    if (resultCaseName === 'rejected') {
        return `Shell rejected: ${str(value.reason, 'rejected')}`;
    }
    return `Shell ${resultCaseName || 'error'}: ${JSON.stringify(value)}`;
}

import type { AgentServerMessage } from '../../gen/agent_v1_pb';
import { AGENT_HEARTBEAT_INTERVAL_MS } from './constants';
import { waitForInteractionResponse, waitForMessageMatching, type AgentSession } from './session';
import { heartbeat } from './stream';

export class AgentRunAbortedError extends Error {
    readonly execMessageId?: number;
    readonly clientStackTrace?: string;

    constructor(message: string, opts?: { execMessageId?: number; clientStackTrace?: string }) {
        super(message);
        this.name = 'AgentRunAbortedError';
        this.execMessageId = opts?.execMessageId;
        this.clientStackTrace = opts?.clientStackTrace;
    }
}

export class ExecToolClientError extends Error {
    readonly execMessageId: number;
    readonly errorCode?: string;
    readonly clientStackTrace?: string;

    constructor(
        message: string,
        opts: { execMessageId: number; errorCode?: string; clientStackTrace?: string },
    ) {
        super(message);
        this.name = 'ExecToolClientError';
        this.execMessageId = opts.execMessageId;
        this.errorCode = opts.errorCode;
        this.clientStackTrace = opts.clientStackTrace;
    }
}

export function isExecToolClientError(error: unknown): error is ExecToolClientError {
    return error instanceof ExecToolClientError;
}

export function isAgentRunAbortedError(error: unknown): error is AgentRunAbortedError {
    return error instanceof AgentRunAbortedError;
}

/**
 * If the client has sent cancelAction, an interrupt will be thrown and control will be returned to conversationRuntime/

 * The isAgentRunAbortedError branch of agentOrchestrator ends cleanly.

 *
 * Called at every location where it may stay for a long time: after the tool waits for return, LLM streams each event,

 * round border. Interruption granularity thus converges to single events rather than entire rounds.

 */
export function throwIfSessionCancelled(session: AgentSession): void {
    if (session.cancelledReason === undefined)
        return;
    throw new AgentRunAbortedError(`client cancelled the run: ${session.cancelledReason}`);
}

export function isExecClientMessageForId(msg: Record<string, unknown>, execMessageId: number): boolean {
    return 'execClientMessage' in msg
        && Number((msg.execClientMessage as Record<string, unknown>).id) === execMessageId;
}

export function isExecStreamCloseForId(msg: Record<string, unknown>, execMessageId: number): boolean {
    if (!('execClientControlMessage' in msg)) return false;
    const ctrl = msg.execClientControlMessage as Record<string, unknown>;
    const streamClose = ctrl.streamClose as Record<string, unknown> | undefined;
    return Number(streamClose?.id) === execMessageId;
}

function getExecThrowForId(msg: Record<string, unknown>, execMessageId: number): Record<string, unknown> | null {
    if (!('execClientControlMessage' in msg)) return null;
    const ctrl = msg.execClientControlMessage as Record<string, unknown>;
    const thrown = ctrl.throw as Record<string, unknown> | undefined;
    if (!thrown) return null;
    return Number(thrown.id) === execMessageId ? thrown : null;
}

const EXEC_ABORT_THROW_RE = /\b(AbortError|signal is aborted|exec client aborted|client cancelled|run aborted|user stopped)\b/i;

function isExecAbortThrow(error: string, errorCode?: string, stackTrace?: string): boolean {
    if (!error.trim()) return true;
    if (errorCode === 'ABORTED' || errorCode === 'CANCELLED' || errorCode === 'CANCELED') return true;
    return EXEC_ABORT_THROW_RE.test(error) || (typeof stackTrace === 'string' && EXEC_ABORT_THROW_RE.test(stackTrace));
}

function buildExecThrowError(execThrow: Record<string, unknown>, execMessageId: number): Error {
    const rawError = typeof execThrow.error === 'string' && execThrow.error.trim().length > 0
        ? execThrow.error.trim()
        : '';
    const clientStackTrace = typeof execThrow.stackTrace === 'string' ? execThrow.stackTrace : undefined;
    const errorCode = typeof execThrow.errorCode === 'string' && execThrow.errorCode.trim().length > 0
        ? execThrow.errorCode.trim()
        : undefined;

    if (isExecAbortThrow(rawError, errorCode, clientStackTrace)) {
        return new AgentRunAbortedError(
            rawError || 'exec client aborted the current run',
            { execMessageId, clientStackTrace },
        );
    }

    return new ExecToolClientError(rawError, {
        execMessageId,
        errorCode,
        clientStackTrace,
    });
}

export async function waitForExecMessageMatching(
    session: AgentSession,
    execMessageId: number,
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs: number | null,
): Promise<Record<string, unknown> | null> {
    const msg = await waitForMessageMatching(
        session,
        (candidate) => predicate(candidate) || !!getExecThrowForId(candidate, execMessageId),
        timeoutMs,
    );
    // A client interrupt (cancelAction) will cause waitForMessageMatching to return null immediately.
    // Convert to AgentRunAbortedError and take the same clean ending path as explicit abort throws.
    throwIfSessionCancelled(session);
    if (!msg) return null;

    const execThrow = getExecThrowForId(msg, execMessageId);
    if (execThrow) {
        throw buildExecThrowError(execThrow, execMessageId);
    }
    return msg;
}

async function* raceHeartbeats<T>(
    promise: Promise<T>,
    getIntervalMs: number | (() => number),
): AsyncGenerator<'tick', T, void> {
    let settled = false;
    let result: T;
    let failure: unknown;

    const wrapped = promise.then(
        (value) => {
            settled = true;
            result = value;
        },
        (error) => {
            settled = true;
            failure = error;
        },
    );

    while (!settled) {
        const waitMs = Math.max(1, typeof getIntervalMs === 'function' ? getIntervalMs() : getIntervalMs);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const raced = await Promise.race([
            wrapped.then(() => 'done' as const),
            new Promise<'tick'>((resolve) => {
                timer = setTimeout(() => resolve('tick'), waitMs);
            }),
        ]).finally(() => {
            if (timer !== undefined) clearTimeout(timer);
        });
        if (raced === 'tick' && !settled) {
            yield 'tick';
        }
    }

    if (failure !== undefined) throw failure;
    return result!;
}

/**
 * Continuously yield heartbeat while waiting for Promise to prevent the Cursor stall detector from misjudging that the connection is disconnected.
 *
 * The return value is passed through the return value of the async generator, allowing the caller to use `yield*` to obtain the result:
 *   const response = yield* waitForPromiseWithHeartbeat(promise)
 */
export async function* waitForPromiseWithHeartbeat<T>(
    promise: Promise<T>,
    intervalMs = AGENT_HEARTBEAT_INTERVAL_MS,
): AsyncGenerator<AgentServerMessage, T, void> {
    const gen = raceHeartbeats(promise, intervalMs);
    while (true) {
        const step = await gen.next();
        if (step.done) return step.value;
        yield heartbeat();
    }
}

export type HeartbeatStreamEvent<T> =
    | { kind: 'heartbeat'; frame: AgentServerMessage }
    | { kind: 'value'; value: T };

/**
 * Iterate an AsyncIterable while guaranteeing periodic heartbeat frames even during slow TTFB or
 * long silent reasoning stretches where no user-visible deltas are emitted.
 */
export async function* iterateWithHeartbeat<T>(
    iterable: AsyncIterable<T>,
    intervalMs = AGENT_HEARTBEAT_INTERVAL_MS,
): AsyncGenerator<HeartbeatStreamEvent<T>, void, void> {
    const iterator = iterable[Symbol.asyncIterator]();
    let lastHeartbeatAt = Date.now();
    try {
        while (true) {
            const gen = raceHeartbeats(
                Promise.resolve().then(() => iterator.next()),
                () => Math.max(1, intervalMs - (Date.now() - lastHeartbeatAt)),
            );
            let nextResult: IteratorResult<T>;
            while (true) {
                const step = await gen.next();
                if (step.done) {
                    nextResult = step.value;
                    break;
                }
                lastHeartbeatAt = Date.now();
                yield { kind: 'heartbeat', frame: heartbeat() };
            }
            if (nextResult.done) return;
            if (Date.now() - lastHeartbeatAt >= intervalMs) {
                lastHeartbeatAt = Date.now();
                yield { kind: 'heartbeat', frame: heartbeat() };
            }
            yield { kind: 'value', value: nextResult.value };
        }
    } finally {
        if (typeof iterator.return === 'function') {
            await iterator.return().catch(() => {});
        }
    }
}

export async function* waitForMessageMatchingWithHeartbeat(
    session: AgentSession,
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs: number | null = null,
    intervalMs = AGENT_HEARTBEAT_INTERVAL_MS,
): AsyncGenerator<AgentServerMessage, Record<string, unknown> | null, void> {
    return yield* waitForPromiseWithHeartbeat(
        waitForMessageMatching(session, predicate, timeoutMs),
        intervalMs,
    );
}

export async function* waitForInteractionResponseWithHeartbeat(
    session: AgentSession,
    id: number,
    expectedCase: string,
    timeoutMs: number | null = null,
    intervalMs = AGENT_HEARTBEAT_INTERVAL_MS,
): AsyncGenerator<AgentServerMessage, Record<string, unknown> | null, void> {
    return yield* waitForPromiseWithHeartbeat(
        waitForInteractionResponse(session, id, expectedCase, timeoutMs),
        intervalMs,
    );
}

export async function* waitForExecClientMessageWithHeartbeat(
    session: AgentSession,
    execMessageId: number,
    timeoutMs: number | null = null,
    intervalMs = AGENT_HEARTBEAT_INTERVAL_MS,
): AsyncGenerator<AgentServerMessage, Record<string, unknown> | null, void> {
    return yield* waitForPromiseWithHeartbeat(
        waitForExecMessageMatching(
            session,
            execMessageId,
            (msg) => isExecClientMessageForId(msg, execMessageId),
            timeoutMs,
        ),
        intervalMs,
    );
}

export async function* waitForExecStreamCloseWithHeartbeat(
    session: AgentSession,
    execMessageId: number,
    timeoutMs: number | null = null,
    intervalMs = AGENT_HEARTBEAT_INTERVAL_MS,
): AsyncGenerator<AgentServerMessage, Record<string, unknown> | null, void> {
    return yield* waitForPromiseWithHeartbeat(
        waitForExecMessageMatching(
            session,
            execMessageId,
            (msg) => isExecStreamCloseForId(msg, execMessageId),
            timeoutMs,
        ),
        intervalMs,
    );
}

export async function* drainExecStreamCloseWithHeartbeat(
    session: AgentSession,
    execMessageId: number,
    timeoutMs: number | null = null,
    intervalMs = AGENT_HEARTBEAT_INTERVAL_MS,
): AsyncGenerator<AgentServerMessage, Record<string, unknown> | null, void> {
    try {
        return yield* waitForExecStreamCloseWithHeartbeat(session, execMessageId, timeoutMs, intervalMs);
    } catch (error) {
        if (isExecToolClientError(error)) return null;
        throw error;
    }
}

/** Wait for exec result + stream close (Promise form, used for Promise.all concurrency) */

export async function awaitExecResultAndClose(
    session: AgentSession,
    execMessageId: number,
    timeoutMs: number | null = null,
): Promise<Record<string, unknown> | null> {
    const execResult = await waitForExecMessageMatching(
        session,
        execMessageId,
        msg => isExecClientMessageForId(msg, execMessageId),
        timeoutMs,
    );
    await waitForExecMessageMatching(
        session,
        execMessageId,
        msg => isExecStreamCloseForId(msg, execMessageId),
        5_000,
    ).catch((err) => {
        if (isAgentRunAbortedError(err)) throw err;
    });
    return execResult;
}

export async function* waitForShellExecEventWithHeartbeat(
    session: AgentSession,
    execMessageId: number,
    timeoutMs: number | null = null,
    intervalMs = AGENT_HEARTBEAT_INTERVAL_MS,
): AsyncGenerator<AgentServerMessage, Record<string, unknown> | null, void> {
    return yield* waitForPromiseWithHeartbeat(
        waitForExecMessageMatching(
            session,
            execMessageId,
            (msg) => isExecClientMessageForId(msg, execMessageId) || isExecStreamCloseForId(msg, execMessageId),
            timeoutMs,
        ),
        intervalMs,
    );
}

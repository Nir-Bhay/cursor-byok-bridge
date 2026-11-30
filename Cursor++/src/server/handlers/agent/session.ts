/**
 * Agent session management

 *
 * In SSE degraded mode, Client communicates through two independent channels:

 *   - BidiAppend (unary) — Send AgentClientMessage (data=base64 proto)

 *   - RunSSE (server_streaming) — receives AgentServerMessage stream

 *
 * The two are related through requestId. Session maintains a per-requestId message queue,

 * BidiAppend writes the message and RunSSE consumes the message and drives the LLM call.

 */
import { fromBinary, toJson } from '@bufbuild/protobuf';
import { AgentClientMessageSchema } from '../../gen/agent_v1_pb';
import { logger } from '../../logger';

/**
 * Background job registration item.

 *
 * After Shell transfers to the background (ShellStreamBackgrounded) and Subagent transfers to the background (SubagentSuccess.backgroundReason),

 * LLM will call AwaitShell(task_id=...) on subsequent rounds to poll its status. AwaitShell needs to be distinguished according to task_id:

 *   - shell: use the readArgs channel to read the {terminalsFolder}/{shellId}.txt terminal file

 *   - subagent: go to subagentAwaitArgs channel (agentId)

 * Therefore, the information required for kind + routing must be registered according to task_id when transferring to the background.

 *
 * Scope selection: AwaitShell polling of the background shell occurs in subsequent tool calls of the same agent run,

 * Shares the same requestId/session (handleConversationRun single call throughout the entire round) with the transfer background event.

 * Therefore, the registry is hung on the session, not the global Map.

 */
export interface BackgroundJob {
    kind: 'shell' | 'subagent';
    /** shell job: shell_id reported by the execution side (task_id of AwaitShell) */

    shellId?: number;
    /** subagent job: SubagentSuccess.agentId (AwaitShell's task_id) */

    agentId?: string;
    /** shell job: The directory where the terminal output file is located (env.terminalsFolder), the file is {terminalsFolder}/{shellId}.txt */

    terminalsFolder?: string;
    /** subagent job: transcript file path (SubagentSuccess.transcriptPath), for logging/downgrade use */

    transcriptPath?: string;
    command?: string;
}

export interface AgentSession {
    requestId: string;
    messages: Array<Record<string, unknown>>;
    /** @deprecated retains backward compatibility, new code uses listeners */

    notify: (() => void) | null;
    listeners: Set<() => void>;
    closed: boolean;
    /**
     * Background job registry (key = task_id string format: shell uses shellId, subagent uses agentId).

     * Registered when transferring to the background, AwaitShell will divert readArgs / subagentAwaitArgs accordingly.

     */
    backgroundJobs: Map<string, BackgroundJob>;
    /** Pending kvServerMessage.setBlobArgs IDs waiting for client setBlobResult ACKs. */
    pendingKvSetBlobIds: Set<number>;
    /** env.terminalsFolder — Terminal file path {terminalsFolder}/{shellId}.txt used to construct the background shell */

    terminalsFolder?: string;
    /**
     * The reason carried by the client's cancelAction; once set, it means that this run has been interrupted by the client.

     *
     * The client interrupts the current generation (click to stop, submit new message to preempt, upgrade to interrupt after the steward is downgraded)

     * When, ControlledConversationActionManager.abort() will flow to the same BiDi client

     * Send ConversationAction{cancelAction}, and then abort locally. This is the only way the server can

     * Sense the signal "it's time to stop" - if you don't consume it, the old run will run until the LLM flow ends naturally.

     * The performance is "when sending a new message, the previous one has not been terminated".

     *
     * The difference with closed: closed means the transport layer is disconnected, canceled means the application layer is interrupted.

     * The latter arrives while the connection is still alive (the client still needs it to receive subsequent frames).

     */
    cancelledReason?: string;
}

export function createEphemeralSession(requestId: string): AgentSession {
    return {
        requestId,
        messages: [],
        notify: null,
        listeners: new Set(),
        closed: false,
        backgroundJobs: new Map(),
        pendingKvSetBlobIds: new Set(),
    };
}

export function trackPendingKvSetBlob(session: AgentSession | null | undefined, id: number): void {
    if (!session || !Number.isFinite(id)) return;
    session.pendingKvSetBlobIds.add(id);
}

export function ackKvSetBlobFromClientMessage(session: AgentSession, json: Record<string, unknown>): boolean {
    if (!('kvClientMessage' in json)) return false;
    const kv = json.kvClientMessage as Record<string, unknown> | undefined;
    if (!kv || !('setBlobResult' in kv)) return false;
    const id = Number(kv.id ?? 0);
    if (Number.isFinite(id)) {
        session.pendingKvSetBlobIds.delete(id);
    }
    notifyAll(session);
    return true;
}

export async function waitForPendingKvAcks(
    session: AgentSession,
    maxWaitMs = 350,
): Promise<void> {
    if (
        session.pendingKvSetBlobIds.size === 0
        || session.closed
        || session.cancelledReason !== undefined
        || maxWaitMs <= 0
    ) {
        return;
    }

    await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            session.listeners.delete(onNotify);
            resolve();
        };
        const onNotify = () => {
            if (
                session.pendingKvSetBlobIds.size === 0
                || session.closed
                || session.cancelledReason !== undefined
            ) {
                finish();
            }
        };
        const timer = setTimeout(finish, maxWaitMs);
        session.listeners.add(onNotify);
        onNotify();
    });
}

/**
 * Determine whether an AgentClientMessage is injected into steer's running context.

 *
 * injectContextAction is hung at the same level as userMessageAction / cancelAction

 * On ConversationAction, send it via the same BiDi client stream.

 */
function isContextInjection(json: Record<string, unknown>): boolean {
    const action = json.conversationAction as Record<string, unknown> | undefined;
    return action !== undefined && 'injectContextAction' in action;
}

/**
 * Determine whether an AgentClientMessage is a client interrupt signal and take out the reason.

 *
 * The criterion is whether cancelAction exists, not whether reason has a value - the empty string in proto3

 * It is indistinguishable from the default, and the client may indeed send an interrupt without reason.

 *
 * Measured reason (3.17.19):

 *   "new_message_submitted" submitChatMaybeAbortCurrent, submit a new message to preempt the current generation

 *   "user_stopped_generation" The user clicks the stop button

 */
function extractCancelReason(json: Record<string, unknown>): string | undefined {
    const action = json.conversationAction as Record<string, unknown> | undefined;
    if (!action || !('cancelAction' in action))
        return undefined;
    const cancel = action.cancelAction as Record<string, unknown> | undefined;
    const reason = cancel?.reason;
    return typeof reason === 'string' && reason ? reason : 'cancelled';
}

/**
 * A unified entrance for message enqueue. Two upstream channels (bidi's pushSessionMessage, SSE degraded

 * appendMessage) all go through here, ensuring that no matter which way the client takes, it will be processed in the same way.

 *
 * Three types of destinations:

 *   injectContextAction — discard (see below)

 *   cancelAction — marked as an interrupt signal

 *   The rest — into messages for consumption by waitForMessageMatching

 *
 * Reason for discarding injection: We do not support running injection, and the client is already aware of "no response from the server"——

 * At the end of the run, reconcileSteerItemsWhenIdle will remove the optimistic bubble and return the message to the queue.

 * Then tryDispatchNextQueueItem is automatically issued and the message will not be lost. but it doesn't have any

 * The predicate of waitForMessageMatching will match, leaving messages will only accumulate infinitely.

 */
function ingestSessionMessage(session: AgentSession, json: Record<string, unknown>): void {
    if (isContextInjection(json)) {
        logger.debug({ requestId: session.requestId }, '[SESSION] dropping context injection (run-time injection unsupported)');
        return;
    }
    const cancelReason = extractCancelReason(json);
    if (cancelReason !== undefined) {
        // Only recognize the first time - the client may send it repeatedly, the reason is the one that arrives first.

        if (session.cancelledReason === undefined) {
            session.cancelledReason = cancelReason;
            logger.info({ requestId: session.requestId, reason: cancelReason }, '[CANCEL] client cancelled the run');
        }
    }
    else if (ackKvSetBlobFromClientMessage(session, json)) {
        return;
    }
    else {
        session.messages.push(json);
    }
    notifyAll(session);
}

/** Whether the client has interrupted this run. */

export function isSessionCancelled(session: AgentSession): boolean {
    return session.cancelledReason !== undefined;
}

/** Register a background job for subsequent AwaitShell offloading. key = task_id string form. */

export function registerBackgroundJob(session: AgentSession, taskId: string, job: BackgroundJob): void {
    session.backgroundJobs.set(taskId, job);
    logger.info({ requestId: session.requestId, taskId, kind: job.kind }, '[SESSION] background job registered');
}

/** Search registered background jobs by task_id. */

export function getBackgroundJob(session: AgentSession, taskId: string): BackgroundJob | undefined {
    return session.backgroundJobs.get(taskId);
}

function notifyAll(session: AgentSession): void {
    session.notify?.();
    for (const fn of session.listeners) fn();
}

export function pushSessionMessage(session: AgentSession, json: Record<string, unknown>): void {
    ingestSessionMessage(session, json);
}

export function markSessionClosed(session: AgentSession): void {
    session.closed = true;
    notifyAll(session);
}

const sessions = new Map<string, AgentSession>();

export function getOrCreateSession(requestId: string): AgentSession {
    let session = sessions.get(requestId);
    if (!session) {
        // Reuse createEphemeralSession - when writing literals in two places, it is easy to add new fields in only one place

        session = createEphemeralSession(requestId);
        sessions.set(requestId, session);
        logger.debug({ requestId }, '[SESSION] created');
    }
    return session;
}

/** When BidiAppend is called, push the message into the session queue (supports hex string and binary Uint8Array) */

export function appendMessage(requestId: string, data: string | Uint8Array): void {
    const session = getOrCreateSession(requestId);

    // data can be hex string (old Cursor) or Uint8Array (Cursor 3.30.8+ dataBinary)

    try {
        const bytes = typeof data === 'string'
            ? Buffer.from(data, 'hex')
            : data instanceof Uint8Array
                ? data
                : Buffer.from(data);
        const clientMsg = fromBinary(AgentClientMessageSchema, bytes);
        const json = toJson(AgentClientMessageSchema, clientMsg) as Record<string, unknown>;
        const keys = Object.keys(json);
        logger.info({ requestId, keys, protoBytes: bytes.length }, '[SESSION] appendMessage');
        ingestSessionMessage(session, json);
    } catch (e) {
        logger.warn({ requestId, dataLen: data.length, error: (e as Error).message }, '[SESSION] proto decode failed');
    }
}

/** Wait for the next message (any type) */

export async function waitForMessage(
    session: AgentSession,
    timeoutMs: number | null = 30_000,
): Promise<Record<string, unknown> | null> {
    return waitForMessageMatching(session, () => true, timeoutMs);
}

/**
 * Wait for messages matching specific criteria

 *
 * Unmatched messages are skipped (remained in the queue for subsequent consumption).

 * Used to wait for execClientMessage in tool call scenario,

 * without being interfered by kvClientMessage/clientHeartbeat.

 */
export async function waitForMessageMatching(
    session: AgentSession,
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs: number | null = 30_000,
): Promise<Record<string, unknown> | null> {
    // First check if there is a matching message in the queue

    const idx = session.messages.findIndex(predicate);
    if (idx >= 0) {
        return session.messages.splice(idx, 1)[0];
    }
    // canceled and closed also end waiting immediately - the caller (wait.ts) data

    // session.cancelledReason distinguishes between the two and converts the former into AgentRunAbortedError

    if (session.closed || session.cancelledReason !== undefined) return null;

    return new Promise<Record<string, unknown> | null>((resolve) => {
        let resolved = false;

        const cleanup = () => {
            resolved = true;
            if (timer != null)
                clearTimeout(timer);
            session.listeners.delete(listener);
        };

        const timer = timeoutMs == null ? null : setTimeout(() => {
            if (resolved)
                return;
            cleanup();
            logger.warn({ requestId: session.requestId, timeoutMs }, '[SESSION] waitForMessage timeout');
            resolve(null);
        }, timeoutMs);

        const listener = () => {
            if (resolved)
                return;
            const i = session.messages.findIndex(predicate);
            if (i >= 0) {
                cleanup();
                resolve(session.messages.splice(i, 1)[0]);
                return;
            }
            if (session.closed || session.cancelledReason !== undefined) {
                cleanup();
                resolve(null);
            }
        };

        session.listeners.add(listener);
    });
}

export async function waitForInteractionResponse(
    session: AgentSession,
    id: number,
    expectedCase: string,
    timeoutMs: number | null = 60_000,
): Promise<Record<string, unknown> | null> {
    return waitForMessageMatching(
        session,
        (msg) => {
            if (!('interactionResponse' in msg)) return false;
            const response = msg.interactionResponse as Record<string, unknown> | undefined;
            if (!response) return false;
            const responseId = typeof response.id === 'number' ? response.id : Number(response.id);
            return responseId === id && expectedCase in response;
        },
        timeoutMs,
    );
}

export function closeSession(requestId: string): void {
    const session = sessions.get(requestId);
    if (session) {
        session.closed = true;
        notifyAll(session);
        sessions.delete(requestId);
        logger.debug({ requestId }, '[SESSION] closed');
    }
}

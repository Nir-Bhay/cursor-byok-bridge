/**
 * agent.v1.AgentService — Agent mode service

 *
 * Transport/Session entrance adaptation layer:

 * - Maintain bidi/SSE lifecycle

 * - Create session queue

 * - Hand the first runRequest to the agent orchestrator

 *
 * ## Error handling contract

 *
 * The errors thrown by the downstream handler (handleRunRequest / conversationRuntime / ...) are divided into two categories:

 *
 *   1. **ConnectError with ErrorDetails** —— Constructed client-friendly errors (pass

 *      makeProviderError/makeToolError/makeModelNotFoundError and other factories), directly rethrow

 *      Let @connectrpc/connect-fastify serialize to SSE trailer. Client Composer

 *      retry banner relies on this path.

 *
 *   2. **Other Error** - Naked Error / ModelNotFoundError / coding bug, etc., catch at the top level

 *      Use makeProviderError to wrap it up and rethrow.

 *
 * The previous implementation (silent log.error + no rethrow) made all errors disappear - the client only saw SSE

 * Ended suddenly, no banner. The fix here is a necessary prerequisite for this feature.

 */
import type { ConnectRouter } from '@connectrpc/connect'
import { toJson } from '@bufbuild/protobuf'
import { ConnectError } from '@connectrpc/connect'
import { AgentClientMessageSchema, AgentService } from '../../gen/agent_v1_pb'
import { handleRunRequest } from '../../handlers/agent/agentOrchestrator'
import { cacheBlob } from '../../handlers/agent/blobStore'
import { registerCloneLineage } from '../../handlers/agent/cloneRegistry'
import { ModelNotFoundError } from '../../handlers/models/mapper'
import { makeByokConnectError, makeModelNotFoundError, makeProviderError } from '../../handlers/errors'
import { ErrorDetails_Error } from '../../gen/aiserver_v1_shared_pb'
import { ackKvSetBlobFromClientMessage, closeSession, createEphemeralSession, getOrCreateSession, markSessionClosed, pushSessionMessage, waitForMessage } from '../../handlers/agent/session'
import { logger } from '../../logger'

/**
 * Unified error normalization: Any errors coming from downstream must be converted into ConnectError with ErrorDetails.

 * Otherwise, the client retry banner will not be displayed.

 *
 * Priority:

 *   1. Already a ConnectError → return directly (the downstream factory has been constructed)

 *   2. ModelNotFoundError → Special factory (is_retryable=false, title with modelId)

 *   3. Other Error → makeProviderError (using inferRetryable heuristic)

 */
function normalizeToConnectError(error: unknown, context: Record<string, string>): ConnectError {
  if (error instanceof ConnectError)
    return error
  if (error instanceof ModelNotFoundError)
    return makeModelNotFoundError(error.modelId)
  return makeProviderError(error, context)
}

function isStreamDestroyedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.message.includes('stream was destroyed')
    || error.message.includes('write after end')
    || error.message.includes('ERR_STREAM_DESTROYED')
}

export default (router: ConnectRouter) => {
  router.service(AgentService, {
    /** Bidi streaming (HTTP/2) */
    async* run(requests) {
      logger.info('[SVC] AgentService/Run bidi started')

      const iterator = requests[Symbol.asyncIterator]()
      let firstMsg: Record<string, unknown> | null = null
      let bidiQueuedUserText: string | undefined

      while (true) {
        const next = await iterator.next()
        if (next.done)
          return
        const msg = toJson(AgentClientMessageSchema, next.value) as Record<string, unknown>
        if ('clientHeartbeat' in msg || 'kvClientMessage' in msg)
          continue
        if ('conversationAction' in msg && !bidiQueuedUserText) {
          const ca = msg.conversationAction as Record<string, unknown> | undefined
          const ua = ca?.userMessageAction as Record<string, unknown> | undefined
          const um = ua?.userMessage as Record<string, unknown> | undefined
          bidiQueuedUserText = typeof um?.text === 'string' && um.text ? um.text : undefined
          logger.info({ queuedUserText: bidiQueuedUserText?.slice(0, 80) }, '[SVC] Run bidi got conversationAction before runRequest')
          continue
        }
        if ('runRequest' in msg) {
          if (bidiQueuedUserText) {
            const rr = msg.runRequest as Record<string, unknown>
            const action = rr?.action as Record<string, unknown> | undefined
            if (action && !action.userMessageAction && action.resumeAction) {
              action.userMessageAction = {
                userMessage: { text: bidiQueuedUserText },
                requestContext: (action.resumeAction as Record<string, unknown>)?.requestContext,
              }
              delete action.resumeAction
              logger.info({ textLen: bidiQueuedUserText.length }, '[SVC] bidi: injected queued userText into resumeAction → userMessageAction')
            }
          }
          firstMsg = msg
          break
        }
      }

      const session = createEphemeralSession(`bidi-${Date.now()}`)
      const pump = (async () => {
        try {
          while (true) {
            const next = await iterator.next()
            if (next.done)
              break
            const msg = toJson(AgentClientMessageSchema, next.value) as Record<string, unknown>
            if ('clientHeartbeat' in msg)
              continue
            if ('kvClientMessage' in msg) {
              if (ackKvSetBlobFromClientMessage(session, msg))
                continue
              continue
            }
            pushSessionMessage(session, msg)
          }
        }
        finally {
          markSessionClosed(session)
        }
      })()

      try {
        for await (const frame of handleRunRequest(firstMsg, session)) {
          yield frame
        }
      }
      catch (error) {
        // The user interrupts the conversation → stream is destroyed, yield write fails - exit normally, retry banner is not triggered

        if (isStreamDestroyedError(error)) {
          logger.info({ sessionId: session?.requestId }, '[SVC] Run bidi stream destroyed (client abort)')
          return
        }
        // Bidi (HTTP/2) path - same as runSSE, normalizes errors coming from downstream into ConnectError

        // + ErrorDetails, so that the client retry banner can be recognized.

        const sessionIdStr = session?.requestId ?? 'bidi'
        const connErr = normalizeToConnectError(error, { transport: 'bidi', sessionId: sessionIdStr })
        logger.error(
          { sessionId: sessionIdStr, error: (error as Error).message, stack: (error as Error).stack },
          '[SVC] AgentService/Run bidi handler error, rethrowing as ConnectError with ErrorDetails',
        )
        throw connErr
      }
      finally {
        markSessionClosed(session)
        await pump.catch((e) => {
          logger.warn({ error: (e as Error).message }, '[SVC] Run bidi pump error')
        })
      }
    },

    /** Server streaming SSE (HTTP/1.1 downgrade) */

    async* runSSE(req) {
      const requestId = req.requestId
      if (!requestId) {
        // The missing requestId cannot be associated with bidi session, so make a silent return and let SSE end normally.

        // This is a protocol layer problem rather than a business error, and the retry banner is not triggered.

        logger.warn('[SVC] RunSSE called without requestId')
        return
      }

      logger.info({ requestId }, '[SVC] AgentService/RunSSE started')
      const session = getOrCreateSession(requestId)

      try {
        const firstMsg = await waitForMessage(session)
        if (!firstMsg) {
          // Didn't wait for the first message after the session was established - usually due to slow coordination of BidiAppend or client issues.

          // Also construct an ErrorDetails to prompt the client banner, which can be retryed.

          logger.warn({ requestId }, '[SVC] RunSSE no message received (timeout)')
          throw makeByokConnectError({
            errorCode: ErrorDetails_Error.EXTENSION_HOST_TIMEOUT,
            title: 'Agent session timeout',
            detail: 'RunSSE waited for the first BidiAppend message but none arrived. This is usually a client-side routing issue — please retry.',
            isRetryable: true,
            additionalInfo: { requestId },
          })
        }

        logger.info({ requestId, keys: Object.keys(firstMsg) }, '[SVC] RunSSE first message')

        // Queue message scenario: The client first sends conversationAction (including user text), and then sends runRequest.

        // If the first one is not runRequest, extract the userText in conversationAction and continue to wait for runRequest.

        let queuedUserText: string | undefined
        let actualFirstMsg = firstMsg

        if (!('runRequest' in firstMsg) && 'conversationAction' in firstMsg) {
          const ca = firstMsg.conversationAction as Record<string, unknown> | undefined
          const ua = ca?.userMessageAction as Record<string, unknown> | undefined
          const um = ua?.userMessage as Record<string, unknown> | undefined
          queuedUserText = typeof um?.text === 'string' && um.text ? um.text : undefined
          logger.info({ requestId, queuedUserText: queuedUserText?.slice(0, 80) }, '[SVC] RunSSE got conversationAction before runRequest — waiting for runRequest')
          const nextMsg = await waitForMessage(session)
          if (!nextMsg || !('runRequest' in nextMsg)) {
            logger.warn({ requestId, nextMsgKeys: nextMsg ? Object.keys(nextMsg) : null }, '[SVC] RunSSE never received runRequest after conversationAction')
            return
          }
          actualFirstMsg = nextMsg
        }

        if ('runRequest' in actualFirstMsg) {
          // If runRequest is resumeAction and there is user text from conversationAction, inject

          if (queuedUserText) {
            const rr = actualFirstMsg.runRequest as Record<string, unknown>
            const action = rr?.action as Record<string, unknown> | undefined
            if (action && !action.userMessageAction && action.resumeAction) {
              action.userMessageAction = {
                userMessage: { text: queuedUserText },
                requestContext: (action.resumeAction as Record<string, unknown>)?.requestContext,
              }
              delete action.resumeAction
              logger.info({ requestId, textLen: queuedUserText.length }, '[SVC] injected queued userText into resumeAction → userMessageAction')
            }
          }
          for await (const frame of handleRunRequest(actualFirstMsg, session)) {
            yield frame
          }
        }
      }
      catch (error) {
        // User interrupts conversation → stream destroyed, yield write failed — exit normally

        if (isStreamDestroyedError(error)) {
          logger.info({ requestId }, '[SVC] RunSSE stream destroyed (client abort)')
          return
        }
        // Key fix - before, logger.error(...) was silently swallowed here, causing a downstream throw.

        // Any errors will not reach the client, SSE ends abruptly, and Composer will not display a banner.

        //
        // Now unified and normalized to ConnectError + aiserver.v1.ErrorDetails outgoing

        // detail, let @connectrpc/connect-fastify serialize to SSE trailer, client

        // @connectrpc triggers maybeThrowErrorAndRetry of Glass Composer after unpacking,

        // Finally render the retry banner above the input.

        const connErr = normalizeToConnectError(error, { transport: 'sse', requestId })
        logger.error(
          { requestId, error: (error as Error).message, stack: (error as Error).stack },
          '[SVC] RunSSE handler error, rethrowing as ConnectError with ErrorDetails',
        )
        throw connErr
      }
      finally {
        closeSession(requestId)
      }
    },

    /**
     * Client → Server blob upload (single unary RPC, supports fragmentation)

     *
     * Trigger scenario:

     *   - There is a blob_id branch (large section of @ content) in selectedContext.extra_context_entries

     *   - selectedContext.selected_documents / selected_videos / selected_images and so on take the blob fields

     *   - selectedContext.external_links.blob_id (PDF blob)
     *   - selectedContext.selected_pull_requests.blob_id / git_pr_diff_selections.blob_id
     *
     * The client will upload blobs in chunks (≤100 items/batch) before sending RunRequest.

     * Server stores each item into blobCache, and the key is the blob id string after utf-8 decoding.

     * value is base64 encoded bytes. Downstream parseRunRequest + resolveExtraContextBlobs

     * Hit directly from blobCache.

     *
     * Encoding alignment (consistent with extraContextEntries.blob_id decoding in parseRunRequest.ts):

     *   - blob.id (bytes) → TextDecoder.decode → utf-8 string as cache key

     *   - blob.value (bytes) → base64 string as cache value

     *
     * Sharding semantics:

     *   - chunk_index / total_chunks is only used for client progress, and the server can cacheBlob one by one.

     *   - Response empty body only means ACK.

     */
    async uploadConversationBlobs(req) {
      const { conversationId, blobs, chunkIndex, totalChunks } = req
      let cached = 0
      for (const blob of blobs) {
        if (!blob.id || blob.id.length === 0)
          continue
        const blobId = Buffer.from(blob.id).toString('utf-8')
        const blobData = Buffer.from(blob.value ?? new Uint8Array()).toString('base64')
        cacheBlob(blobId, blobData)
        cached++
      }
      logger.debug(
        { conversationId, chunkIndex, totalChunks, cached, received: blobs.length },
        '[SVC] UploadConversationBlobs chunk received',
      )
      return {}
    },

    /**
     * NotifyConversationClone — Fork Chat Bloodline Registration

     *
     * When client "Fork Chat" deepCloneComposer copies the entire conversation locally (remaps all

     * bubbleId/blobId), call this RPC after completion to notify the backend that this is a clone. Request contains only lineage metadata

     * (new conversation id ← source conversation id + source requestId), **excluding blob content** —— cloned blob

     * Uploaded and cached separately by UploadConversationBlobs, the fork conversation can be rebuilt when it is run for the first time.

     *
     * Previously not implemented, resulting in the client receiving unimplemented, retrying 3 times, and hitting a metric. Register bloodline now

     * and ACK, removing noise while preserving mapping for diagnostic/transcript associations.

     */
    async notifyConversationClone(req) {
      const { conversationId, sourceConversationId, sourceRequestId } = req
      if (conversationId && sourceConversationId) {
        registerCloneLineage(conversationId, { sourceConversationId, sourceRequestId })
      }
      logger.info(
        { conversationId, sourceConversationId, sourceRequestId },
        '[SVC] NotifyConversationClone (fork chat lineage)',
      )
      return {}
    },
  })
}

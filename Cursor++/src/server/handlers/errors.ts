/**
 * ByokError → ConnectError unified packaging (stage 1, minimum available)

 *
 * ## Design goals

 *
 * The "retry banner" above the Cursor client's Composer input will only appear in the SSE stream with ConnectError

 * It will be triggered only when the error.details contains `aiserver.v1.ErrorDetails` Any at the end.

 *
 * Reverse summary (workbench.desktop.main.js):

 *   - Client `P7(ConnectError)` unpacked via `findDetails(ErrorDetailsSchema).at(0)`

 *   - `composer.maybeThrowErrorAndRetry` writes the unpacking result to ComposerData.submitErrorDetails

 *   - Glass Composer's `Lzv` React component subscribes to this field to render the banner

 *   - `is_retryable = true` determines whether the "Try again" button appears (defaults to true if not set)

 *   - Clicking retry will resend the last human bubble without any resumeToken

 *
 * So the BYOK server has only one thing to do: throw a ConnectError when encountering an error, and include it in details

 * Correctly constructed ErrorDetails message. Phase 1 does not perform root cause segmentation for the time being (AuthError/

 * ConfigError / UpstreamError / ProtocolError / ToolError, etc.), first use 3 coarse-grained

 * Factory covers existing 3 indivual catch point。 Breakdown will be in stage 2 (Error class hierarchy + provider adapter)

 * Expand.

 *
 * ## Use

 *
 *   throw makeProviderError(e) // LLM stream crashed (usually retryable)

 *   throw makeToolError(e) // tool call crashed (usually retryable)

 *   throw makeModelNotFoundError(modelId) // The model is not registered (cannot be retryed)

 *
 * ## Simplification of Phase 1

 *
 * - Only 3 factories + 1 internal make() — not a full class hierarchy

 * - Use `Code.Internal` for all errors — the client does not look at Connect code, only ErrorDetails

 * - title/detail are extracted directly from the original error without secondary translation.

 * - additional_info is stuffed with errorClass / stack preview to facilitate debugging

 */
import { create } from '@bufbuild/protobuf'
import { Code, ConnectError } from '@connectrpc/connect'
// ErrorDetails / CustomErrorDetails is unpacked by emitter into shared package since 3.17.8 -

// They are referenced by agent_v1 and aiserver_v1 at the same time, triggering cross-package extraction. The type itself remains unchanged.

import {
  CustomErrorDetailsSchema,
  ErrorDetails_Error,
  ErrorDetailsSchema,
} from '../gen/aiserver_v1_shared_pb'

export interface MakeByokErrorOptions {
  /** aiserver.v1.ErrorDetails.Error enum — determines which gating branch the client should take */

  errorCode: ErrorDetails_Error
  /** Banner bold title */

  title: string
  /** Banner Markdown text */

  detail: string
  /** When true, the "Try again" button appears on the banner (default true, refer to workbench.desktop.main.js:44074) */

  isRetryable?: boolean
  /** k/v appended to additional_info (tool name / model ID / request id, etc.) */

  additionalInfo?: Record<string, string>
  /** The original error will be tied to ConnectError.cause to facilitate upstream logging. */

  cause?: unknown
}

/**
 * Constructs a ConnectError with aiserver.v1.ErrorDetails outgoing detail.

 *
 * ## Connect Code selection (very important)

 *
 * Client in **non-Glass Composer path** (EOi component, inline error in dialog bubble),

 * The detail copy rendering has a hard-coded gating:

 *
 *   switch (connectCode) {
 *     case Code.Internal:
 *     case Code.Unknown:
 *       return "An unexpected error occurred on our servers. Please try again..."
 *     default:
 *       return details.detail ?? errorMessage ?? "Connection failed..."
 *   }
 *
 * Meaning: As long as ConnectError.code is `Internal` or `Unknown`, the client will

 * **Completely ignore the details.detail we passed** and directly replace it with hard-coded details.

 *
 * So we must use other Connect Code to ensure that detail can be rendered as is:

 *
 *   - `Code.Unavailable` (14) — Retryable upstream temporary errors (429 / 5xx / stream break)

 *   - `Code.FailedPrecondition` (9) — Permanent error that requires configuration changes to recover (unregistered model/authentication error)

 *
 * Glass Composer's banner component (Lzv/D40/P40) does not look at the connect code and directly transmits it transparently

 * details.title / details.detail, so it doesn’t matter what code you use for it - here

 * was chosen purely for compatibility with non-Glass paths.

 */
export function makeByokConnectError(opts: MakeByokErrorOptions): ConnectError {
  const isRetryable = opts.isRetryable ?? true
  const errorDetails = create(ErrorDetailsSchema, {
    error: opts.errorCode,
    details: create(CustomErrorDetailsSchema, {
      title: opts.title,
      detail: opts.detail,
      isRetryable,
      additionalInfo: opts.additionalInfo ?? {},
    }),
    isExpected: false,
  })

  // Divide Connect Code according to retryable semantics to avoid Internal/Unknown triggering the client

  // Hardcoded copywriting replacement for EOi branches.

  const connectCode = isRetryable ? Code.Unavailable : Code.FailedPrecondition

  return new ConnectError(
    opts.title,
    connectCode,
    undefined,
    [{ desc: ErrorDetailsSchema, value: errorDetails }],
    opts.cause,
  )
}

// ──Coarse-grained factory─────────────────────────────────────────────


/**
 * LLM provider call layer error (stream interruption/429/5xx/protocol error/authentication error).

 *
 * Phase 1 does not have a ByokError class hierarchy, nor does it perform HTTP status judgment at the provider layer.

 * Here we can only rely on **heuristic matching of error message prefix** to correct the observed "retry must be invalid" class

 * (Figure 31/33/34/35/36/37/38/39) Single out, enforce isRetryable=false.

 *
 * Other unrecognized errors can be retry by default, such as Figure 30 (stream interruption) and 429/5xx.

 * True transient errors can be recovered with one click.

 *
 * This heuristic is a temporary solution, and phase 2 will be replaced by the HTTP status judgment of the provider layer.

 */
export function makeProviderError(cause: unknown, extra?: Record<string, string>): ConnectError {
  const message = extractErrorMessage(cause)
  const retryable = inferRetryable(message)
  const errorCode = retryable
    ? ErrorDetails_Error.PROVIDER_ERROR
    : ErrorDetails_Error.CUSTOM
  return makeByokConnectError({
    errorCode,
    title: retryable ? 'LLM provider error' : 'BYOK request rejected',
    detail: message,
    isRetryable: retryable,
    additionalInfo: {
      errorClass: getErrorClass(cause),
      retryableHint: retryable ? 'true' : 'false',
      ...extra,
    },
    cause,
  })
}

/**
 * Heuristic: Identify error types for which retry must be invalid.

 *
 * Observation classes covered (actual screenshot numbers 30-39):

 *   - 401/403 auth error → Figure 38 (api key error)

 *   - 404 routing error → Figure 31, 34 (baseUrl error)

 *   - SDK auth parameter is missing → Figure 35 (Anthropic SDK reports "Could not resolve authentication method")

 *   - Anthropic 400 protocol error → Figure 33 (tool_use no matching tool_result)

 *   - Anthropic 400 verification error → Figure 39 (tool name regularity does not match)

 *   - OpenAI 400 protocol error → Figure 36 (no tool output for function call)

 *   - Gemini 400 verification error → Figure 37 (function_response.name empty)

 *
 * Unmatched errors can be retry by default (Figure 30 stream break / Figure 32 JSON parsing / 429 / 5xx).

 */
function inferRetryable(rawMessage: string): boolean {
  const msg = rawMessage.toLowerCase()

  // Authentication class — retry is invalid

  if (/\b401\b/.test(msg) || msg.includes('unauthorized') || msg.includes('auth_error'))
    return false
  if (/\b403\b/.test(msg) || msg.includes('forbidden'))
    return false
  if (msg.includes('could not resolve authentication'))
    return false

  // Route/endpoint error - retry is invalid

  if (/\b404\b/.test(msg) || msg.includes('page not found') || msg.includes('not found'))
    return false

  // upstream 400 request body verification error - retry is invalid (our own codec / builder bug)

  if (msg.includes('invalid_request_error'))
    return false
  if (msg.includes('tool_use ids were found without tool_result'))
    return false
  if (msg.includes('no tool output found for function call'))
    return false
  if (msg.includes('function_response.name'))
    return false
  if (msg.includes('does not match pattern'))
    return false

  // Context window exceeded — retrying with the same messages would always fail.
  // Stop the "Reconnecting" loop immediately and show a clear non-retryable error.
  if (/maximum context length|context length is \d+ token|context_length_exceeded|reduce the length/i.test(msg))
    return false
  if (msg.includes('your messages are about') && msg.includes('tokens'))
    return false

  // Thinking / reasoning config errors — model doesn't support the parameter sent.
  // Retrying with the same params achieves nothing.
  if (msg.includes('thinking configuration incomplete') || msg.includes('thinking_config'))
    return false
  if (/reasoning_effort.*not supported|does not support.*reasoning/i.test(msg))
    return false

  // Invalid credentials / unknown model / unsupported param — must fix config instead of looping
  if (/invalid_api_key|incorrect api key|invalid api key|model_not_found|unsupported parameter|unknown parameter/i.test(msg))
    return false
  if (/model .* does not exist/i.test(msg))
    return false

  // Other — can be retryed

  return true
}

/** Tool execution layer error (non-user abort, non-error envelope returned by the tool itself) */

export function makeToolError(cause: unknown, toolName?: string): ConnectError {
  const message = extractErrorMessage(cause)
  return makeByokConnectError({
    errorCode: ErrorDetails_Error.CUSTOM,
    title: toolName ? `Tool "${toolName}" failed` : 'Tool execution failed',
    detail: message,
    isRetryable: true,
    additionalInfo: {
      errorClass: getErrorClass(cause),
      ...(toolName ? { toolName } : {}),
    },
    cause,
  })
}

/** ModelId not registered in providers.json - configuration must be changed first, retry cannot be done */

export function makeModelNotFoundError(modelId: string): ConnectError {
  return makeByokConnectError({
    errorCode: ErrorDetails_Error.BAD_MODEL_NAME,
    title: 'Model not registered',
    detail:
      `Model \`${modelId}\` was not found in \`~/.ccursor/providers.json\`.\n\n`
      + 'Open the Cursor++ side panel → Providers, add the model, then try again.',
    isRetryable: false,
    additionalInfo: { modelId },
  })
}

// ── Internal helper ────────────────────────────────────────────


function extractErrorMessage(e: unknown): string {
  if (e instanceof Error)
    return e.message || e.name || 'Unknown error'
  if (typeof e === 'string')
    return e
  try {
    return JSON.stringify(e)
  }
  catch {
    return 'Unknown error'
  }
}

function getErrorClass(e: unknown): string {
  if (e instanceof Error)
    return e.constructor?.name || 'Error'
  return typeof e
}

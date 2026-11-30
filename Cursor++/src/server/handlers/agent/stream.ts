import type { AgentServerMessage } from '../../gen/agent_v1_pb'
import type { LLMStreamEvent } from '../llm/types'
/**
 * Agent streaming translator

 *
 * Translates LLM streaming events into a sequence of Cursor AgentServerMessage protobuf frames.

 *
 * LLM event               → Cursor frame
 * ─────────────────────────────────────────
 * thinking_delta           → interactionUpdate.thinkingDelta
 * thinking_done            → interactionUpdate.thinkingCompleted
 * text_delta               → interactionUpdate.textDelta
 * tool_use_start           → interactionUpdate.partialToolCall
 * tool_use_delta           → interactionUpdate.tokenDelta
 * tool_use_done            → interactionUpdate.toolCallStarted
 * done                     → interactionUpdate.stepCompleted + turnEnded
 */
import { create } from '@bufbuild/protobuf'
import type { GenMessage } from '@bufbuild/protobuf/codegenv2'
import {
  AgentMode,
  AgentServerMessageSchema,
  AskQuestionToolCallSchema,
  AwaitToolCallSchema,
  ConversationStateStructureSchema,
  CreatePlanToolCallSchema,
  DeleteToolCallSchema,
  EditToolCallDeltaSchema,
  EditToolCallSchema,
  ExecServerMessageSchema,
  FetchToolCallSchema,
  GenerateImageToolCallSchema,
  GetMcpToolsToolCallSchema,
  GlobToolCallSchema,
  GrepToolCallSchema,
  InteractionQuerySchema,
  InteractionUpdateSchema,
  KvServerMessageSchema,
  ListMcpResourcesToolCallSchema,
  LsToolCallSchema,
  McpToolCallSchema,
  PartialToolCallUpdateSchema,
  ReadLintsToolCallSchema,
  ReadMcpResourceToolCallSchema,
  ReadToolCallSchema,
  ReadTodosToolCallSchema,
  SemSearchToolCallSchema,
  ShellToolCallDeltaSchema,
  ShellToolCallSchema,
  SwitchModeToolCallSchema,
  TaskToolCallDeltaSchema,
  TaskToolCallSchema,
  ToolCallCompletedUpdateSchema,
  ToolCallDeltaSchema,
  ToolCallDeltaUpdateSchema,
  ToolCallSchema,
  ToolCallStartedUpdateSchema,
  TrackedGitRepoSchema,
  UserMessageAppendedUpdateSchema,
  UserMessageSchema,
  SimulatedMsgReason,
  UpdateTodosToolCallSchema,
  WebFetchToolCallSchema,
  WebSearchToolCallSchema,
  CommunicateUpdateToolCallSchema,
} from '../../gen/agent_v1_pb'
import { logger, streamLogger } from '../../logger'
import { AGENT_HEARTBEAT_INTERVAL_MS, IDLE_HINT_AFTER_MS } from './constants'
import { mapPartialToolName } from './tools'

type BreakdownCategoryInit = { id: string, label: string, estimatedTokens: number }

function normalizeContextWindowMaxTokens(maxTokens: number): number {
  const safe = Math.max(1, Math.round(maxTokens))
  if (safe >= 1_000_000)
    return Math.max(1_000_000, Math.round(safe / 100_000) * 100_000)
  if (safe >= 1_000)
    return Math.max(1_000, Math.round(safe / 1_000) * 1_000)
  return safe
}

function normalizeBreakdownCategories(
  categories: BreakdownCategoryInit[] | undefined,
  usedTokens: number,
): BreakdownCategoryInit[] | undefined {
  if (!categories?.length)
    return undefined

  const normalized = categories
    .map(category => ({
      ...category,
      estimatedTokens: Math.max(0, Math.round(category.estimatedTokens)),
    }))
    .filter(category => category.estimatedTokens > 0)

  if (normalized.length === 0)
    return undefined

  const categorizedTotal = normalized.reduce((sum, category) => sum + category.estimatedTokens, 0)
  const residual = Math.max(0, Math.round(usedTokens) - categorizedTotal)
  if (residual === 0)
    return normalized

  const conversation = normalized.find(category => category.id === 'conversation')
  if (conversation) {
    conversation.estimatedTokens += residual
  }
  else {
    normalized.push({
      id: 'conversation',
      label: 'Conversation',
      estimatedTokens: residual,
    })
  }
  return normalized
}

/**
 * Tool type → proto Schema registry

 *
 * buildToolCall uses this table to promote bare JS objects to formal protobuf message instances.

 * create(Schema, init) will recursively initialize the nested message field (such as EditToolCall.args → EditArgs),

 * Ensure that the client can correctly deserialize submessages at each layer after serialization.

 */
const TOOL_CALL_SCHEMAS: Record<string, GenMessage<any>> = {
  readToolCall: ReadToolCallSchema,
  editToolCall: EditToolCallSchema,
  shellToolCall: ShellToolCallSchema,
  grepToolCall: GrepToolCallSchema,
  globToolCall: GlobToolCallSchema,
  deleteToolCall: DeleteToolCallSchema,
  readLintsToolCall: ReadLintsToolCallSchema,
  webSearchToolCall: WebSearchToolCallSchema,
  webFetchToolCall: WebFetchToolCallSchema,
  askQuestionToolCall: AskQuestionToolCallSchema,
  taskToolCall: TaskToolCallSchema,
  mcpToolCall: McpToolCallSchema,
  getMcpToolsToolCall: GetMcpToolsToolCallSchema,
  listMcpResourcesToolCall: ListMcpResourcesToolCallSchema,
  readMcpResourceToolCall: ReadMcpResourceToolCallSchema,
  updateTodosToolCall: UpdateTodosToolCallSchema,
  readTodosToolCall: ReadTodosToolCallSchema,
  awaitToolCall: AwaitToolCallSchema,
  generateImageToolCall: GenerateImageToolCallSchema,
  switchModeToolCall: SwitchModeToolCallSchema,
  createPlanToolCall: CreatePlanToolCallSchema,
  semSearchToolCall: SemSearchToolCallSchema,
  fetchToolCall: FetchToolCallSchema,
  lsToolCall: LsToolCallSchema,
  communicateUpdateToolCall: CommunicateUpdateToolCallSchema,
}

const TOOL_CALL_DELTA_SCHEMAS: Record<string, GenMessage<any>> = {
  editToolCallDelta: EditToolCallDeltaSchema,
  shellToolCallDelta: ShellToolCallDeltaSchema,
  taskToolCallDelta: TaskToolCallDeltaSchema,
}

/** Construct AgentServerMessage with interactionUpdate */

function iu(msg: Record<string, unknown>): AgentServerMessage {
  return create(AgentServerMessageSchema, {
    message: {
      case: 'interactionUpdate',
      value: create(InteractionUpdateSchema, {
        message: msg as any,
      }),
    },
  })
}

/** Construct heartbeat frame */

export function heartbeat(): AgentServerMessage {
  return iu({ case: 'heartbeat', value: {} })
}

/** Construct thinkingDelta frame */

export function thinkingDelta(text: string): AgentServerMessage {
  return iu({ case: 'thinkingDelta', value: { text, thinkingStyle: 1 } }) // 1 = THINKING_STYLE_DEFAULT
}

/** Construct thinkingCompleted frame */

export function thinkingCompleted(durationMs: number): AgentServerMessage {
  return iu({ case: 'thinkingCompleted', value: { thinkingDurationMs: durationMs } })
}

/** Construct textDelta frame */

export function textDelta(text: string): AgentServerMessage {
  return iu({ case: 'textDelta', value: { text } })
}

/** Construct tokenDelta frame */

export function tokenDelta(tokens: number): AgentServerMessage {
  return iu({ case: 'tokenDelta', value: { tokens } })
}

/** Construct userMessageAppended frame (used for client simulation messages such as background task completion) */

export function userMessageAppended(params: {
  text: string
  messageId: string
  mode: string
  simulatedMsgReason?: SimulatedMsgReason
  simulatedMessageMetadata?: { title?: string, taskId?: string }
}): AgentServerMessage {
  return create(AgentServerMessageSchema, {
    message: {
      case: 'interactionUpdate',
      value: create(InteractionUpdateSchema, {
        message: {
          case: 'userMessageAppended',
          value: create(UserMessageAppendedUpdateSchema, {
            userMessage: create(UserMessageSchema, {
              text: params.text,
              // richText is Lexical editor state JSON (optional).

              // The simulated message does not pass through the input box and richText is not set to avoid parseEditorState crash due to format mismatch.

              messageId: params.messageId,
              mode: resolveAgentMode(params.mode),
              isSimulatedMsg: params.simulatedMsgReason !== undefined,
              simulatedMsgReason: params.simulatedMsgReason,
              simulatedMessageMetadata: params.simulatedMessageMetadata,
              conversationStateBlobId: new Uint8Array(0),
            }),
          }),
        } as any,
      }),
    },
  })
}

/** Construct summaryStarted frame */

export function summaryStarted(): AgentServerMessage {
  return iu({ case: 'summaryStarted', value: {} })
}

/** Construct summary frame */

export function summary(text: string): AgentServerMessage {
  return iu({ case: 'summary', value: { summary: text } })
}

/** Construct summaryCompleted frame */

export function summaryCompleted(hookMessage?: string): AgentServerMessage {
  return iu({ case: 'summaryCompleted', value: hookMessage ? { hookMessage } : {} })
}

/** Construct stepCompleted frame */

export function stepCompleted(stepId: string, durationMs: number): AgentServerMessage {
  return iu({ case: 'stepCompleted', value: { stepId, stepDurationMs: BigInt(durationMs) } })
}

/** Construct turnEnded frame */

export function turnEnded(inputTokens: number, outputTokens: number, cacheRead?: number, cacheWrite?: number): AgentServerMessage {
  return iu({
    case: 'turnEnded',
    value: {
      inputTokens: BigInt(inputTokens),
      outputTokens: BigInt(outputTokens),
      cacheReadTokens: BigInt(cacheRead ?? 0),
      cacheWriteTokens: BigInt(cacheWrite ?? 0),
    },
  })
}

/**
 * Construct the ToolCall protobuf object

 *
 * ToolCall is one of "tool", cases include:

 *   shellToolCall, globToolCall, grepToolCall, readToolCall, editToolCall,
 *   deleteToolCall, readLintsToolCall, mcpToolCall, webSearchToolCall,
 *   webFetchToolCall, taskToolCall, askQuestionToolCall, updateTodosToolCall, ...
 */
function buildToolCall(toolType: string, data: Record<string, unknown> = {}) {
  const schema = TOOL_CALL_SCHEMAS[toolType]
  if (!schema) {
    logger.warn({ toolType }, '[STREAM] unknown tool type — no proto Schema, falling back to bare object')
    return create(ToolCallSchema, {
      tool: { case: toolType, value: data } as any,
    })
  }
  return create(ToolCallSchema, {
    tool: { case: toolType, value: create(schema, data as any) } as any,
  })
}

/**
 * Extract the fields that need to be promoted to the *ToolCall message top-level from tool args.

 *
 * In addition to `args` nesting, part of the *ToolCall message in 3.0.16 proto also has several top-level fields.

 * Currently known:

 *  - ShellToolCall.description (field 3, optional string)
 *    — Exists at the same time as ShellArgs.description (field 15), the UI layer of the official client will take priority

 *      Read top-level description as "workingVerb / loadingVerb argument" rendering,

 *      If top-level is empty, fallback displays "Command failed to generate".

 *      See the Round D record in analysis/checkpoint-revert-protocol.md for details.

 *
 * Here we focus on processing this "args.X → top-level.X" mapping to avoid polluting the buildStartedArgs of each tool.

 */
function buildToolCallValue(toolType: string, args: Record<string, unknown> | undefined, result?: unknown): Record<string, unknown> {
  const value: Record<string, unknown> = args !== undefined ? { args } : {}
  if (result !== undefined)
    value.result = result
  if (toolType === 'shellToolCall' && typeof args?.description === 'string')
    value.description = args.description
  return value
}

/** Construct partialToolCall frame (tool call preview, parameters are not completed) */

export function partialToolCall(callId: string, toolType: string, modelCallId: string, args?: Record<string, unknown>): AgentServerMessage {
  const frame = create(AgentServerMessageSchema, {
    message: {
      case: 'interactionUpdate',
      value: create(InteractionUpdateSchema, {
        message: {
          case: 'partialToolCall',
          value: create(PartialToolCallUpdateSchema, {
            callId,
            toolCall: args ? buildToolCall(toolType, { args }) : buildToolCall(toolType),
            modelCallId,
          }),
        } as any,
      }),
    },
  })
  if (args)
    logger.debug({ callId, toolType, args }, '[STREAM] partialToolCall with args')
  return frame
}

/** Construct toolCallStarted frame (complete parameters, officially started) */

export function toolCallStarted(callId: string, toolType: string, args: Record<string, unknown>, modelCallId: string): AgentServerMessage {
  return create(AgentServerMessageSchema, {
    message: {
      case: 'interactionUpdate',
      value: create(InteractionUpdateSchema, {
        message: {
          case: 'toolCallStarted',
          value: create(ToolCallStartedUpdateSchema, {
            callId,
            toolCall: buildToolCall(toolType, buildToolCallValue(toolType, args)),
            modelCallId,
          }),
        } as any,
      }),
    },
  })
}

/** Construct toolCallCompleted frame */

export function toolCallCompleted(callId: string, toolType: string, args: Record<string, unknown>, result: unknown, modelCallId: string): AgentServerMessage {
  return create(AgentServerMessageSchema, {
    message: {
      case: 'interactionUpdate',
      value: create(InteractionUpdateSchema, {
        message: {
          case: 'toolCallCompleted',
          value: create(ToolCallCompletedUpdateSchema, {
            callId,
            toolCall: buildToolCall(toolType, buildToolCallValue(toolType, args, result)),
            modelCallId,
          }),
        } as any,
      }),
    },
  })
}

/** Construct toolCallDelta frame */

export function toolCallDelta(callId: string, deltaCase: string, deltaValue: Record<string, unknown>, modelCallId: string): AgentServerMessage {
  const deltaSchema = TOOL_CALL_DELTA_SCHEMAS[deltaCase]
  const resolvedValue = deltaSchema ? create(deltaSchema, deltaValue as any) : deltaValue
  return create(AgentServerMessageSchema, {
    message: {
      case: 'interactionUpdate',
      value: create(InteractionUpdateSchema, {
        message: {
          case: 'toolCallDelta',
          value: create(ToolCallDeltaUpdateSchema, {
            callId,
            toolCallDelta: create(ToolCallDeltaSchema, {
              delta: {
                case: deltaCase,
                value: resolvedValue,
              } as any,
            }),
            modelCallId,
          }),
        } as any,
      }),
    },
  })
}

export function editToolCallStreamDelta(callId: string, streamContentDelta: string, modelCallId: string): AgentServerMessage {
  return toolCallDelta(callId, 'editToolCallDelta', {
    streamContentDelta,
  }, modelCallId)
}

export function shellToolCallStdoutDelta(callId: string, content: string, modelCallId: string): AgentServerMessage {
  return toolCallDelta(callId, 'shellToolCallDelta', {
    delta: {
      case: 'stdout',
      value: { content },
    },
  }, modelCallId)
}

export function shellToolCallStderrDelta(callId: string, content: string, modelCallId: string): AgentServerMessage {
  return toolCallDelta(callId, 'shellToolCallDelta', {
    delta: {
      case: 'stderr',
      value: { content },
    },
  }, modelCallId)
}

/** Construct interactionQuery frame */

export function interactionQuery(id: number, queryCase: string, queryValue: Record<string, unknown>): AgentServerMessage {
  return create(AgentServerMessageSchema, {
    message: {
      case: 'interactionQuery',
      value: create(InteractionQuerySchema, {
        id,
        query: {
          case: queryCase as any,
          value: queryValue,
        } as any,
      }),
    },
  })
}

/** Construct execServerMessage frame - send execution instructions to Client */

export function execMessage(id: number, execId: string, argsType: string, args: Record<string, unknown>): AgentServerMessage {
  return create(AgentServerMessageSchema, {
    message: {
      case: 'execServerMessage',
      value: create(ExecServerMessageSchema, {
        id,
        execId,
        message: {
          case: argsType as any,
          value: args,
        } as any,
      }),
    },
  })
}

/** Construct the kvServerMessage.getBlobArgs frame — request the Client to retrieve the blob */

export function kvGetBlob(id: number, blobId: Uint8Array): AgentServerMessage {
  return create(AgentServerMessageSchema, {
    message: {
      case: 'kvServerMessage',
      value: create(KvServerMessageSchema, {
        id,
        message: {
          case: 'getBlobArgs',
          value: { blobId },
        } as any,
      }),
    },
  })
}

/**
 * Constructs the kvServerMessage.setBlobArgs frame — sends blob storage to the Client.

 *
 * Alignment official:

 * - system scaffold blob uses id=0 (proto scalar default, usually omitted in JSON)

 * - The first ordered blob starts with id=1

 *
 * blobData is divided into two scenarios:

 *   - JSON blob (encodeBlob): base64 text → TextEncoder.encode → client stores as-is

 *   - Protobuf blob (encodeBinaryBlob): blobDataRaw directly passes raw protobuf bytes,

 *     The client stores raw bytes, which can be directly parsed by fromBinary during fork.

 *
 * blobId always stores UTF-8 bytes of base64 text (base64 representation of sha256 hash),

 * Consistent with checkpoint.turns / turn internal references.

 */
export function kvMessage(id: number | undefined, blobId: string, blobData: string, blobDataRaw?: Uint8Array): AgentServerMessage {
  return create(AgentServerMessageSchema, {
    message: {
      case: 'kvServerMessage',
      value: create(KvServerMessageSchema, {
        id: id ?? 0,
        message: {
          case: 'setBlobArgs',
          value: {
            blobId: new TextEncoder().encode(blobId),
            blobData: blobDataRaw ?? new TextEncoder().encode(blobData),
          },
        } as any,
      }),
    },
  })
}

/**
 * Construct conversationCheckpointUpdate frame

 *
 * pendingToolCalls stores the current round of assistant complete messages (including reasoning + text),

 * The Client uses the "type":"reasoning" block to render expandable thinking content.

 * Format: [JSON.stringify({ id, role: "assistant", content: [{type:"reasoning",text:...},{type:"text",text:...}] })]

 *
 * Field alignment (see analysis/checkpoint-revert-protocol.md for details):

 *  - turns : ConversationTurnStructure blob IDs (client hydrate / restore main path)

 *  - readPaths: empty placeholder [], file access by Read tool is not tracked (P5)

 *  - mode                   : AGENT_MODE_* enum
 *  - previousWorkspaceUris: file://-prefixed compatible string synthesized from env.workspacePaths, not a real workspace URI

 *  - agentType: fixed "ide" (based on official measured samples, the Cursor client is always an IDE agent)

 *  - trackedGitRepoBranches: mapped from parsed.gitRepos to {repoPath, branchName}[]

 *  - activeBranchName: the branch of the first git repo (the official sample shows that only the main branch is taken)

 *  - plans: map, empty placeholder, Plan Mode is not implemented

 *  - pendingToolCalls[i].providerOptions.cursor.modelName: Align official,

 *    Client determines signature format based on modelName (OpenAI JSON vs Anthropic base64)

 */
export function checkpoint(
  blobIds: string[],
  usedTokens: number,
  maxTokens: number,
  mode: string,
  assistantMessage?: { thinking?: string, text?: string },
  extras?: {
    turnBlobIds?: string[]
    summaryArchiveIds?: string[]
    workspaceUris?: string[]
    readPaths?: string[]
    /** providerOptions.cursor.modelName on reasoning/text block — leave blank to not output providerOptions */

    modelName?: string
    /** The git repository list extracted from parsed.gitRepos, corresponding to trackedGitRepoBranches of Cursor Client */

    gitRepos?: Array<{ path: string, branchName: string }>
    /** Fixed "ide", benchmarking official behavior. Overriding is allowed but generally not required. */

    agentType?: string
    /** Context Window breakdown classification token details */

    breakdownCategories?: Array<{ id: string, label: string, estimatedTokens: number }>
  },
): AgentServerMessage {
  const encoder = new TextEncoder()

  const pendingToolCalls: string[] = []
  if (assistantMessage) {
    const content: Array<Record<string, unknown>> = []
    const providerOptions = extras?.modelName
      ? { cursor: { modelName: extras.modelName } }
      : undefined

    if (assistantMessage.thinking) {
      const reasoningBlock: Record<string, unknown> = {
        type: 'reasoning',
        text: assistantMessage.thinking,
      }
      if (providerOptions)
        reasoningBlock.providerOptions = providerOptions
      content.push(reasoningBlock)
    }
    if (assistantMessage.text) {
      const textBlock: Record<string, unknown> = {
        type: 'text',
        text: assistantMessage.text,
      }
      if (providerOptions)
        textBlock.providerOptions = providerOptions
      content.push(textBlock)
    }
    if (content.length > 0) {
      pendingToolCalls.push(JSON.stringify({
        id: '1',
        role: 'assistant',
        content,
      }))
    }
  }

  // mode string → AgentMode enum

  const agentMode = resolveAgentMode(mode)

  // Construct trackedGitRepoBranches (proto: repeated TrackedGitRepo)

  const trackedGitRepoBranches = (extras?.gitRepos ?? []).map(r => create(TrackedGitRepoSchema, {
    repoPath: r.path,
    branchName: r.branchName,
  }))
  // activeBranchName: Take the branch of the first git repo. The official behavior is that there is only one main branch.

  const activeBranchName = extras?.gitRepos?.[0]?.branchName

  const displayMaxTokens = normalizeContextWindowMaxTokens(maxTokens)
  const breakdownCategories = normalizeBreakdownCategories(extras?.breakdownCategories, usedTokens)

  logger.debug({
    rpmCount: blobIds.length,
    turnsCount: extras?.turnBlobIds?.length ?? 0,
    mode,
    agentMode,
    usedTokens,
    maxTokens,
    displayMaxTokens,
    breakdownCategoryCount: breakdownCategories?.length ?? 0,
    hasWorkspaceUris: (extras?.workspaceUris?.length ?? 0) > 0,
    hasReadPaths: (extras?.readPaths?.length ?? 0) > 0,
    gitRepoCount: trackedGitRepoBranches.length,
    activeBranchName,
    agentType: extras?.agentType ?? 'ide',
    modelName: extras?.modelName,
  }, '[AGENT] >>> CHECKPOINT EMIT (verify client roundtrip)')

  return create(AgentServerMessageSchema, {
    message: {
      case: 'conversationCheckpointUpdate',
      value: create(ConversationStateStructureSchema, {
        rootPromptMessagesJson: blobIds.map(id => encoder.encode(id)),
        turns: (extras?.turnBlobIds ?? []).map(id => encoder.encode(id)),
        pendingToolCalls,
        tokenDetails: {
          usedTokens,
          maxTokens: displayMaxTokens,
          ...(breakdownCategories?.length
            ? {
                breakdown: {
                  totalUsedTokens: usedTokens,
                  maxTokens: displayMaxTokens,
                  categories: breakdownCategories,
                },
              }
            : {}),
        } as any,
        summaryArchives: (extras?.summaryArchiveIds ?? []).map(id => encoder.encode(id)),
        // The official checkpoint of the following fields must be carried, otherwise the Cursor client will not return conversationState

        mode: agentMode,
        previousWorkspaceUris: extras?.workspaceUris ?? [],
        // readPaths: The client performs "no duplicate read of the same file" optimization based on this field, currently empty.

        readPaths: extras?.readPaths ?? [],
        // Round B+ (new field in proto 3.0.16)

        // The agentType is fixed to "ide" to align with the official actual measurement. Cursor Client itself is an IDE agent.

        agentType: extras?.agentType ?? 'ide',
        // Mapping from parsed.gitRepos, an empty array represents non-git workspace

        trackedGitRepoBranches,
        // The branch of the first repo (official behavior). If there is no git, it is undefined and will not be output.

        activeBranchName,
        // plans: map, Plan Mode is not currently implemented, empty placeholder

        plans: {},
      }),
    },
  })
}

function resolveAgentMode(mode: string): AgentMode {
  // The client passes the "AGENT_MODE_AGENT" format, which is also compatible with the internally used lowercase "agent"

  const normalized = mode.replace('AGENT_MODE_', '').toLowerCase()
  switch (normalized) {
    case 'agent': return AgentMode.AGENT
    case 'ask': return AgentMode.ASK
    case 'plan': return AgentMode.PLAN
    case 'debug': return AgentMode.DEBUG
    case 'triage': return AgentMode.TRIAGE
    default: return AgentMode.AGENT
  }
}

/**
 * Translate LLM streaming events into a sequence of Cursor AgentServerMessage frames

 */
export async function* translateStream(
  events: AsyncIterable<LLMStreamEvent>,
  stepId: string = '1',
  onEvent?: (event: LLMStreamEvent) => AgentServerMessage | AgentServerMessage[] | void,
  keepAliveMs = AGENT_HEARTBEAT_INTERVAL_MS,
  resolveToolModelCallId?: (event: LLMStreamEvent, defaultModelCallId: string) => string | undefined,
): AsyncIterable<AgentServerMessage> {
  const startTime = Date.now()
  let thinkingStartTime = startTime
  let isThinking = false
  let tokenCount = 0
  let eventCount = 0
  let thinkingChars = 0
  let textChars = 0

  const iterator = events[Symbol.asyncIterator]()
  let lastContentTime = startTime
  let idleHintSent = false

  try {
    while (true) {
      const nextPromise = iterator.next()
      let nextResult: IteratorResult<LLMStreamEvent>

      while (true) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const raced = await Promise.race([
          nextPromise.then(value => ({ kind: 'next' as const, value })),
          new Promise<{ kind: 'heartbeat' }>((resolve) => {
            timer = setTimeout(() => resolve({ kind: 'heartbeat' as const }), keepAliveMs)
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer)
        })

        if (raced.kind === 'heartbeat') {
          // Idle window period idle hint: There is no new event for a long time after the content is generated → Inject a signal to let the client go to "Generating response"

          // Client state machine: streaming_text → (thinkingCompleted) → waiting_server_next → (heartbeat) → inference

          if (!idleHintSent && textChars > 0 && Date.now() - lastContentTime >= IDLE_HINT_AFTER_MS) {
            idleHintSent = true
            yield thinkingCompleted(0)
            streamLogger.debug('[LLM] idle hint: thinkingCompleted(0) injected')
          }
          yield heartbeat()
          continue
        }

        nextResult = raced.value
        break
      }

      if (nextResult.done) {
        break
      }

    const event = nextResult.value
    eventCount++

    // LLM event frame-by-frame details, using debug level (users can switch to Debug in the Output panel to view details)

    streamLogger.debug({
      type: event.type,
      n: eventCount,
      ...('text' in event ? { text: (event as { text: string }).text } : {}),
      ...('name' in event ? { name: (event as { name: string }).name } : {}),
      ...('id' in event ? { id: (event as { id: string }).id } : {}),
    }, '[LLM] event')

    const sideFrames = onEvent?.(event)
    if (sideFrames) {
      if (Array.isArray(sideFrames)) { for (const f of sideFrames) yield f }
      else yield sideFrames
    }

    switch (event.type) {
      case 'thinking_delta':
        if (!isThinking) {
          isThinking = true
          thinkingStartTime = Date.now()
        }
        thinkingChars += event.text.length
        lastContentTime = Date.now()
        idleHintSent = false
        yield thinkingDelta(event.text)
        tokenCount++
        if (tokenCount % 3 === 0)
          yield tokenDelta(3)
        break

      case 'thinking_done':
        if (isThinking) {
          // Cursor UI: durationMs < 500 displays "Thought briefly", >= 500 displays "Thought for Xs"

          yield thinkingCompleted(Date.now() - thinkingStartTime)
          isThinking = false
        }
        break

      case 'text_delta':
        textChars += event.text.length
        lastContentTime = Date.now()
        yield textDelta(event.text)
        tokenCount++
        if (tokenCount % 5 === 0)
          yield tokenDelta(5)
        break

      case 'tool_use_start': {
        lastContentTime = Date.now()
        idleHintSent = false
        const defaultModelCallId = `model-${stepId}`
        const modelCallId = resolveToolModelCallId?.(event, defaultModelCallId) ?? defaultModelCallId
        // null = type is currently undecidable (CallDynamicTool), skip preview frame,

        // The exact type is given once by toolCallStarted - see the mapPartialToolName annotation.

        const partialType = mapPartialToolName(event.name)
        if (partialType) {
          streamLogger.debug({ callId: event.id, toolType: partialType, mcid: modelCallId }, '[EDIT_T] 0.partialToolCall{empty}')
          yield partialToolCall(event.id, partialType, modelCallId)
        }
        else {
          streamLogger.debug({ callId: event.id, llmToolName: event.name, mcid: modelCallId }, '[EDIT_T] 0.partialToolCall{skipped: type undecidable}')
        }
        tokenCount++
        yield tokenDelta(1)
        break
      }

      case 'tool_use_delta':
        // Parameter token streaming

        tokenCount++
        if (tokenCount % 3 === 0)
          yield tokenDelta(3)
        break

      case 'tool_use_done':
        // tool_use block completed, parameters are complete

        // Actual toolCallStarted + exec is handled by AgentService

        break

      case 'done': {
        yield stepCompleted(stepId, Date.now() - startTime)

        // TurnEnded is not issued when tool_use — there will be a tool call loop later

        // TurnEnded is sent only when end_turn is used to indicate the completion of this round.

        if (event.stopReason !== 'tool_use') {
          yield turnEnded(
            event.usage.inputTokens,
            event.usage.outputTokens,
            event.usage.cacheReadTokens,
            event.usage.cacheWriteTokens,
          )
        }

        // Terminal summary

        const dur = Date.now() - startTime
        logger.info({
          events: eventCount,
          thinkingChars,
          textChars,
          stopReason: event.stopReason,
          inputTokens: event.usage.inputTokens,
          outputTokens: event.usage.outputTokens,
          durationMs: dur,
        }, `[LLM] stream done (${thinkingChars}t/${textChars}c in ${dur}ms, stop=${event.stopReason})`)
        break
      }
    }
    }
  }
  finally {
    if (typeof iterator.return === 'function') {
      await iterator.return().catch(() => {})
    }
  }
}

import { SimulatedMsgReason, type AgentServerMessage } from '../../gen/agent_v1_pb'
import type { LLMContentBlock, LLMMessage, LLMTool, LLMToolResultBlock } from '../llm/types'
import type { ParsedRunRequest } from './protocol'
import type { AgentSession } from './session'
import type { ToolCallInfo } from './tools'
import { resolveExecutionToolName } from './tools'
import { clearDraftCheckpoint, persistConversationCheckpoint } from '../../database/checkpoints'
import { logger } from '../../logger'
import { resolveProviderRuntime } from '../llm'
import { decodeBlob } from './blob'
import { cacheBlob, getCachedBlob } from './blobStore'
import { emitFinalCheckpoint, emitRollingCheckpoint } from './checkpointManager'
import { ContextTokenTracker } from './tokenCounter'
import { createCompactionArtifacts, estimateMessagesTokens, formatMessageForSummary, planCompaction } from './compactionStrategy'
import { extractPlainTextContent, flushMessageBlobs, hydrateHistoryEntries, rebuildConversationHistory, repairHistoryEntries, sendAndCacheBlob } from './historyManager'
import { buildMessages, workspaceUris } from './protocol'
import { checkpoint, editToolCallStreamDelta, heartbeat, kvMessage, partialToolCall, summary, summaryCompleted, summaryStarted, translateStream, userMessageAppended } from './stream'
import { buildSummaryUserMessage, SUMMARY_SYSTEM_PROMPT } from './summaryPrompt'
import { finalizeTaskResult, launchTaskTool, runToolCall, type TaskLaunchContext } from './toolRuntime'
import { awaitExecResultAndClose, isAgentRunAbortedError, isExecToolClientError, iterateWithHeartbeat, throwIfSessionCancelled, waitForPromiseWithHeartbeat } from './wait'
import { restoreBlobMessageToLLMMessage } from './transcript'
import { ActiveTurnTracker, createCurrentTurnUserMessageBlob, readTurnBaseline } from './turnTracker'
import { contextualizeDynamicMetaTools, partitionCursorBuiltinTools, shouldEnableBuiltinDynamicProfile } from './dynamicTools'
import { contextualizeSubagentTools } from './subagentCatalog'
import { addUsage, clampTokenDetails, emptyUsageTotals, estimateContextTokens, getAutoCompactThreshold } from './usage'
import { isSessionCancelled, trackPendingKvSetBlob, waitForPendingKvAcks } from './session'
import { makeProviderError, makeToolError } from '../errors'
import { createRepairDiagnostics, hasRepairMutations, repairConversationHistory } from '../llm/transformMessages'

const LEADING_DASH_RE = /^-\s*/

const EDIT_TOOL_NAMES = new Set(['ApplyPatch', 'Edit', 'Write', 'EditNotebook'])

const EDIT_TARGET_FIELD: Record<string, string> = {
  ApplyPatch: 'patch',
  Write: 'contents',
  Edit: 'new_string',
  EditNotebook: 'new_string',
}

type BreakdownCategory = { id: string, label: string, estimatedTokens: number }

function extractXmlSection(text: string, tag: string): string {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = text.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${escaped}>`))
  return match?.[0] ?? ''
}

function splitSubagentDefinitionsFromDescription(description: string): { description: string, subagentDefinitions: string } {
  const marker = 'Available subagent_types and a quick description of what they do:'
  const start = description.indexOf(marker)
  if (start < 0)
    return { description, subagentDefinitions: '' }

  const availableModelsStart = description.indexOf('\n\nAvailable models:', start)
  const nextInstructionsStart = description.indexOf('\n\nWhen speaking to the USER', start)
  const endCandidates = [availableModelsStart, nextInstructionsStart].filter(index => index > start)
  const end = endCandidates.length > 0 ? Math.min(...endCandidates) : description.length
  const subagentDefinitions = description.slice(start, end).trim()
  const cleanedDescription = `${description.slice(0, start).trimEnd()}\n\n${description.slice(end).trimStart()}`.trim()
  return { description: cleanedDescription, subagentDefinitions }
}

function splitSubagentDefinitionsFromTools(tools: LLMTool[]): { sanitizedTools: LLMTool[], subagentDefinitionsText: string } {
  const subagentDefinitions: string[] = []
  const sanitizedTools = tools.map(tool => {
    if (tool.name !== 'Task' && tool.name !== 'Subagent' && !tool.description.includes('Available subagent_types'))
      return tool

    const split = splitSubagentDefinitionsFromDescription(tool.description)
    if (!split.subagentDefinitions)
      return tool

    subagentDefinitions.push(split.subagentDefinitions)
    return { ...tool, description: split.description }
  })

  return {
    sanitizedTools,
    subagentDefinitionsText: subagentDefinitions.join('\n\n'),
  }
}

/** The counting text of the tool schema - an empty set does not produce "[]" to avoid over-counting tokens out of thin air */

function toolSchemaText(tools: LLMTool[]): string {
  return tools.length > 0 ? JSON.stringify(tools) : ''
}

/**
 * Splice the classified text and discard the empty segments.

 *
 * Directly using `${a}\n${b}` will get "\n" when all is empty, and countTokens will be recorded as 1 - and

 * toBreakdownCategories() only outputs categories with tokens > 0, so the UI will appear out of thin air

 * There is an extra line "MCP: 1 token".

 */
function joinSections(...parts: string[]): string {
  return parts.filter(p => p && p.trim() !== '').join('\n')
}

export function buildContextBreakdown(params: {
  systemContent: string
  preambleUserContent: string
  requestMessages: LLMMessage[]
  requestTools: LLMTool[]
  /**
   * MCP tool name collection — used to separate MCP schema from built-in tools.

   *
   * The two categories of tools and mcp are divided by **source**, not by nature:

   *   tools — built-in tools (including the two meta tools GetDynamicTools/CallDynamicTool)

   *   mcp — Everything from MCP

   *
   * It must be divided like this, otherwise the two mode calibers, legacy and dynamic, will fight:

   * The MCP tools under legacy are flattened in requestTools, and the dynamic one is under the same schema.

   * The results of GetDynamicTools are entered into the conversation history - if divided by nature, the numbers will jump inexplicably when switching modes.

   * Therefore, there is no way to answer the question "how much context did the MCP I installed eat", which is really valuable for decision-making.

   */
  mcpToolNames: Set<string>
}): BreakdownCategory[] {
  const tracker = new ContextTokenTracker()

  const toolsText = extractXmlSection(params.systemContent, 'tools')
  // <dynamic_tools> replaces the old <mcp_file_system> section (Cursor 3.15.6).

  // Catch both tags: Although the old segment is no longer generated, there may still be one in the system prompt of the historical session.

  // Omission will cause that part of the token to be incorrectly recorded in system_prompt.

  const dynamicToolsText = extractXmlSection(params.systemContent, 'dynamic_tools')
  const mcpFileSystemText = extractXmlSection(params.systemContent, 'mcp_file_system')
  const systemPromptText = params.systemContent
    .replace(toolsText, '')
    .replace(dynamicToolsText, '')
    .replace(mcpFileSystemText, '')
  const { sanitizedTools, subagentDefinitionsText } = splitSubagentDefinitionsFromTools(params.requestTools)
  // In legacy mode, MCP tools are mixed in flat requestTools, and are picked out by name and returned to mcp.

  // The same caliber as the discovery results of dynamic mode

  const builtinToolSchemas = sanitizedTools.filter(t => !params.mcpToolNames.has(t.name))
  const mcpToolSchemas = sanitizedTools.filter(t => params.mcpToolNames.has(t.name))
  tracker.addText('system_prompt', systemPromptText)
  tracker.addText('tools', joinSections(toolsText, toolSchemaText(builtinToolSchemas)))

  const rulesText = extractXmlSection(params.preambleUserContent, 'rules')
  const manuallyAttachedRulesText = extractXmlSection(params.preambleUserContent, 'cursor_rules_context')
  const cloudInstructionsText = extractXmlSection(params.preambleUserContent, 'cloud_instructions')
  const availableSkillsText = extractXmlSection(params.preambleUserContent, 'agent_skills')
  const attachedSkillsText = extractXmlSection(params.preambleUserContent, 'manually_attached_skills')
  const mcpInstructionsText = extractXmlSection(params.preambleUserContent, 'mcp_instructions')
  const attachedSubagentsText = extractXmlSection(params.preambleUserContent, 'attached_subagents')

  tracker.addText('rules', joinSections(rulesText, manuallyAttachedRulesText, cloudInstructionsText))
  tracker.addText('skills', joinSections(availableSkillsText, attachedSkillsText))
  // dynamic_tools section/mcp_instructions section/legacy MCP schema in flat table

  // (The part of the discovery result in dynamic mode is classified into the same category as tool_result below)

  tracker.addText('mcp', joinSections(dynamicToolsText, mcpFileSystemText, mcpInstructionsText, toolSchemaText(mcpToolSchemas)))
  tracker.addText('subagents', joinSections(subagentDefinitionsText, attachedSubagentsText))

  const knownPreambleSections = [
    rulesText,
    manuallyAttachedRulesText,
    cloudInstructionsText,
    availableSkillsText,
    attachedSkillsText,
    mcpInstructionsText,
    attachedSubagentsText,
  ].filter(Boolean)
  let conversationText = params.preambleUserContent
  for (const section of knownPreambleSections)
    conversationText = conversationText.replace(section, '')

  // Tool messages are classified separately by tool name below and are excluded here to avoid repeated counting.

  // (OpenAI/Gemini form content is string, which will be returned directly by extractPlainTextContent)

  const requestConversationText = params.requestMessages
    .filter(message => message.role !== 'tool')
    .map(message => extractPlainTextContent(message))
    .filter(text => text && text !== params.systemContent && text !== params.preambleUserContent)
    .join('\n')

  // ── Tool results ──

  //
  // extractPlainTextContent only retains text/thinking block, in Anthropic form

  // tool_result is the content block, and the entire block is filtered out - the actual measured result is 6000 characters

  // It counts as 0. OpenAI form (role:'tool' + string content) is included normally.

  // The two calibers are inconsistent. Here, they are extracted in two forms: block/string.

  //
  // The result of GetDynamicTools is essentially the MCP tool schema (namespace of a single 40 tool

  // Query about 6k tokens), which is classified into the mcp category and is comparable to the caliber of "tool definition" in legacy mode;

  // Staying in conversation can give the illusion that the conversation is expanding.

  const toolResultTexts: string[] = []
  const mcpDiscoveryTexts: string[] = []
  const cursorDiscoveryTexts: string[] = []
  for (const message of params.requestMessages) {
    for (const { toolName, text } of extractToolResultTexts(message)) {
      if (!text)
        continue
      if (toolName === 'GetDynamicTools') {
        if (isCursorOnlyDynamicDiscovery(text))
          cursorDiscoveryTexts.push(text)
        else
          mcpDiscoveryTexts.push(text)
      }
      else
        toolResultTexts.push(text)
    }
  }

  tracker.addText('tools', joinSections(...cursorDiscoveryTexts))
  tracker.addText('mcp', joinSections(...mcpDiscoveryTexts))
  tracker.addText('conversation', joinSections(conversationText, requestConversationText, ...toolResultTexts))
  return tracker.toBreakdownCategories()
}

/**
 * Extract the tool result text in the message, along with the tool name.

 *
 * Two provider forms:

 *   Anthropic — tool_result as content block of user message

 *   OpenAI/Gemini — role:'tool' message, content is directly a string

 */
function isCursorOnlyDynamicDiscovery(text: string): boolean {
  try {
    const result = JSON.parse(text) as Record<string, unknown>
    if (result.namespace === 'cursor')
      return true
    const namespaces = Array.isArray(result.namespaces) ? result.namespaces as Array<Record<string, unknown>> : []
    if (namespaces.length > 0)
      return namespaces.every(namespace => namespace.namespace === 'cursor')
    const matches = Array.isArray(result.matches) ? result.matches as Array<Record<string, unknown>> : []
    return matches.length > 0 && matches.every(match => match.namespace === 'cursor')
  }
  catch {
    return false
  }
}

function extractToolResultTexts(message: LLMMessage): Array<{ toolName: string, text: string }> {
  if (typeof message.content === 'string') {
    return message.role === 'tool'
      ? [{ toolName: message.toolName ?? '', text: message.content }]
      : []
  }
  return message.content
    .filter((block): block is LLMToolResultBlock => block.type === 'tool_result')
    .map(block => ({ toolName: block.toolName ?? '', text: block.content }))
}

export function detectEditPathFromToolInput(toolName: string, rawInput: string): string {
  const pathKey = toolName === 'EditNotebook' ? 'target_notebook' : 'path'
  const m = rawInput.match(new RegExp(`"${pathKey}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`))
  if (m?.[1]) return decodeJsonStringFragment(m[1])
  if (toolName === 'ApplyPatch') {
    const p = rawInput.match(/\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)(?:\\n|\n)/)
    if (p?.[1]) return p[1].trim()
  }
  return ''
}

export function normalizeDetectedEditPath(rawPath: string): string {
  return rawPath || ''
}

/**
 * Incremental JSON value extractor — flat scanner.

 *
 * Extracted from LLM streaming tool_use parameter (JSON chunks):

 * 1. path (match on accumulated text via regex)

 * 2. Target field value (scan key/value string pairs through state machine)

 *
 * Not doing full JSON parse. Ignore {/[/]/} structure characters and only focus on "key":"value".

 * Also works naturally with nested structures (like newText inside old edits[]).

 */
export class EditDeltaExtractor {
  private state: 'SCAN' | 'IN_KEY' | 'COLON' | 'IN_VAL' | 'SKIP_VAL' | 'DONE' = 'SCAN'
  private key = ''
  private esc = false
  private buf = ''
  private readonly target: string
  private pendingOutputCR = false
  detectedPath = ''

  constructor(private readonly toolName: string) {
    this.target = EDIT_TARGET_FIELD[toolName] ?? 'patch'
  }

  feed(delta: string): string | null {
    this.buf += delta
    if (!this.detectedPath) this.detectedPath = detectEditPathFromToolInput(this.toolName, this.buf)
    if (this.state === 'DONE') return null
    let out = ''
    for (let i = 0; i < delta.length; i++) {
      const c = delta[i]
      if (this.esc) { this.esc = false; if (this.state === 'IN_VAL') out += decodeEscape(c); else if (this.state === 'IN_KEY') this.key += c; continue }
      switch (this.state) {
        case 'SCAN': if (c === '"') { this.state = 'IN_KEY'; this.key = '' } break
        case 'IN_KEY': if (c === '\\') { this.esc = true } else if (c === '"') this.state = 'COLON'; else this.key += c; break
        case 'COLON': if (c === ':' || c === ' ' || c === '\t') break; if (c === '"') this.state = this.key === this.target ? 'IN_VAL' : 'SKIP_VAL'; else this.state = 'SCAN'; break
        case 'IN_VAL': if (c === '\\') { if (i + 1 < delta.length) { out += decodeEscape(delta[++i]) } else this.esc = true } else if (c === '"') this.state = 'DONE'; else out += c; break
        case 'SKIP_VAL': if (c === '\\') { if (i + 1 < delta.length) i++; else this.esc = true } else if (c === '"') this.state = 'SCAN'; break
      }
      if (this.state === 'DONE') break
    }
    const normalizedOut = this.normalizeOutputDelta(out, this.state === 'DONE')
    return normalizedOut || null
  }

  private normalizeOutputDelta(text: string, flushPendingCR: boolean): string {
    if (!text) {
      if (flushPendingCR && this.pendingOutputCR) {
        this.pendingOutputCR = false
        return '\n'
      }
      return ''
    }

    let value = text
    let prefix = ''
    if (this.pendingOutputCR) {
      this.pendingOutputCR = false
      if (value.startsWith('\n'))
        value = value.slice(1)
      prefix = '\n'
    }

    if (!flushPendingCR && value.endsWith('\r')) {
      this.pendingOutputCR = true
      value = value.slice(0, -1)
    }

    return prefix + value.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  }
}

function decodeJsonStringFragment(value: string): string {
  return value.replace(/\\(["\\/bfnrt]|u[0-9a-fA-F]{4})/g, (_match, esc: string) => {
    if (esc === 'b') return '\b'
    if (esc === 'f') return '\f'
    if (esc === 'n') return '\n'
    if (esc === 'r') return '\r'
    if (esc === 't') return '\t'
    if (esc.startsWith('u')) return String.fromCharCode(Number.parseInt(esc.slice(1), 16))
    return esc
  })
}

function decodeEscape(ch: string): string {
  switch (ch) {
    case 'n': return '\n'
    case 't': return '\t'
    case '\\': return '\\'
    case '"': return '"'
    case '/': return '/'
    case 'r': return '\r'
    default: return '\\' + ch
  }
}

type EditNewlineStats = {
  chars: number
  crlf: number
  lfOnly: number
  crOnly: number
  crcrlf: number
  mixed: boolean
  trailingNewline: boolean
  maxConsecutiveBlankLines: number
}

function editNewlineStats(text: string): EditNewlineStats {
  let crlf = 0
  let lfOnly = 0
  let crOnly = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\r') {
      if (text[i + 1] === '\n') {
        crlf++
        i++
      } else {
        crOnly++
      }
    } else if (ch === '\n') {
      lfOnly++
    }
  }

  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  let currentBlankRun = 0
  let maxConsecutiveBlankLines = 0
  for (const line of normalized.split('\n')) {
    if (line.trim().length === 0) {
      currentBlankRun++
      maxConsecutiveBlankLines = Math.max(maxConsecutiveBlankLines, currentBlankRun)
    } else {
      currentBlankRun = 0
    }
  }

  return {
    chars: text.length,
    crlf,
    lfOnly,
    crOnly,
    crcrlf: (text.match(/\r\r\n/g) ?? []).length,
    mixed: crlf > 0 && (lfOnly > 0 || crOnly > 0),
    trailingNewline: text.endsWith('\n') || text.endsWith('\r'),
    maxConsecutiveBlankLines,
  }
}

function editToolTargetStats(toolName: string, input: Record<string, unknown>): Record<string, EditNewlineStats> {
  const stats: Record<string, EditNewlineStats> = {}
  const add = (key: string) => {
    const value = input[key]
    if (typeof value === 'string') stats[key] = editNewlineStats(value)
  }
  if (toolName === 'Write') add('contents')
  else if (toolName === 'ApplyPatch') add('patch')
  else {
    add('old_string')
    add('new_string')
  }
  return stats
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function cacheAndBuildKvBlob(
  id: number,
  blob: { blobId: string; blobData: string; blobDataRaw?: Uint8Array },
  session?: AgentSession | null,
): AgentServerMessage {
  cacheBlob(blob.blobId, blob.blobData)
  trackPendingKvSetBlob(session, id)
  return kvMessage(id, blob.blobId, blob.blobData, blob.blobDataRaw)
}

interface CachedConversationMcpState {
  mcpTools: ParsedRunRequest['mcpTools']
  mcpMetaTool?: ParsedRunRequest['mcpMetaTool']
  supportsMcpAuth?: boolean
}

const MAX_CONVERSATION_MCP_CACHE = 200
const conversationMcpCache = new Map<string, CachedConversationMcpState>()

function syncConversationMcpContext(parsed: ParsedRunRequest): void {
  const convId = parsed.conversationId
  if (!convId)
    return

  const isFreshConversation = parsed.historyBlobIds.length === 0
    && !parsed.isResume
    && !parsed.isBackgroundTaskCompletion
  const hasMcpPayload = parsed.mcpTools.length > 0
    || (parsed.mcpMetaTool?.enabled === true && parsed.mcpMetaTool.descriptors.length > 0)

  if (isFreshConversation && !hasMcpPayload) {
    conversationMcpCache.delete(convId)
    return
  }

  if (hasMcpPayload) {
    conversationMcpCache.delete(convId)
    conversationMcpCache.set(convId, {
      mcpTools: [...parsed.mcpTools],
      ...(parsed.mcpMetaTool ? { mcpMetaTool: parsed.mcpMetaTool } : {}),
      ...(parsed.supportsMcpAuth !== undefined ? { supportsMcpAuth: parsed.supportsMcpAuth } : {}),
    })
    if (conversationMcpCache.size > MAX_CONVERSATION_MCP_CACHE) {
      const oldestKey = conversationMcpCache.keys().next().value
      if (oldestKey)
        conversationMcpCache.delete(oldestKey)
    }
    return
  }

  const cached = conversationMcpCache.get(convId)
  if (cached && (parsed.isBackgroundTaskCompletion || parsed.isResume || parsed.historyBlobIds.length > 0)) {
    parsed.mcpTools = [...cached.mcpTools]
    if (!parsed.mcpMetaTool && cached.mcpMetaTool) {
      parsed.mcpMetaTool = cached.mcpMetaTool
    }
    if (parsed.supportsMcpAuth === undefined && cached.supportsMcpAuth !== undefined) {
      parsed.supportsMcpAuth = cached.supportsMcpAuth
    }
    logger.info({
      conversationId: convId,
      isBackgroundTaskCompletion: parsed.isBackgroundTaskCompletion,
      isResume: parsed.isResume,
      restoredMcpTools: parsed.mcpTools.length,
      restoredNamespaces: parsed.mcpMetaTool?.descriptors.length ?? 0,
    }, '[DYNAMIC-TOOLS] restored cached MCP descriptors for continuation')
  }
}

function recordAssistantBlocksIntoTurn(turn: ActiveTurnTracker | null, blocks: LLMContentBlock[]): Array<{ blobId: string, blobData: string }> {
  if (!turn)
    return []
  const emitted: Array<{ blobId: string, blobData: string }> = []
  for (const block of blocks) {
    if (block.type === 'thinking') {
      const blob = turn.addThinking(block.text)
      if (blob)
        emitted.push(blob)
      continue
    }
    if (block.type === 'text') {
      const blob = turn.addAssistantText(block.text)
      if (blob)
        emitted.push(blob)
    }
  }
  return emitted
}

function extractCompletedToolCall(frame: AgentServerMessage) {
  if (frame.message.case !== 'interactionUpdate')
    return undefined
  const msg = frame.message.value.message
  if (msg.case !== 'toolCallCompleted')
    return undefined
  return msg.value.toolCall
}

type EditStreamDiagnostics = {
  deltaCount: number
  streamContent: string
}

const editExtractors = new Map<string, EditDeltaExtractor>()
const editPathSent = new Set<string>()
const editStreamDiagnostics = new Map<string, EditStreamDiagnostics>()

// Auto-summarize threshold: no longer use percentage, change to absolute buffer mode (aligned with Claude Code):

//   threshold = (contextTokenLimit - 20K outputReserve) - 13K buffer
// Effect: 200K model ~83.5% proc, 1M model ~96.7% proc


function flushPendingAssistantPrefix(params: {
  roundAssistantBlocks: LLMContentBlock[]
  currentThinking: string
  currentText: string
}): {
  currentThinking: string
  currentText: string
} {
  const { roundAssistantBlocks } = params
  let { currentThinking, currentText } = params

  if (currentThinking) {
    roundAssistantBlocks.push({ type: 'thinking', text: currentThinking })
    currentThinking = ''
  }

  if (currentText) {
    roundAssistantBlocks.push({ type: 'text', text: currentText })
    currentText = ''
  }

  return { currentThinking, currentText }
}

/**
 * Execute inline auto-summarize within the Agent Run flow.

 *
 * Corresponding to link ① in client analysis: The server decides independently to summarize in the BiDi stream.

 * The client responds passively with summaryStarted/summaryCompleted messages.

 *
 * Process:

 * 1. yield summaryStarted — Notify the client to start summarizing

 * 2. Plan compaction (planCompaction) based on the current allBlobIds

 * 3. Call LLM to generate summary text

 * 4. Generate compaction artifacts (summary blob + archive)

 * 5. Send new blob to client via kv message

 * 6. yield checkpoint — write back compacted ConversationState

 * 7. yield summaryCompleted — Notify the client that summary is completed

 * 8. Return to the compacted state for subsequent rounds to continue using.

 */
async function* performInlineAutoSummarize(params: {
  parsed: ParsedRunRequest
  allBlobIds: string[]
  summaryArchiveIds: string[]
  usedTokensEstimate: number
  contextTokenLimit: number
  messages: LLMMessage[]
  route: ReturnType<typeof resolveProviderRuntime>
  readPaths: string[]
  session?: AgentSession | null
}): AsyncGenerator<AgentServerMessage, {
  newBlobIds: string[]
  newSummaryArchiveIds: string[]
  newUsedTokens: number
  newMessages: LLMMessage[]
} | null> {
  const { parsed, allBlobIds, summaryArchiveIds, usedTokensEstimate, contextTokenLimit, route } = params

  const historyEntries = repairHistoryEntries(hydrateHistoryEntries(allBlobIds))
  if (historyEntries.length === 0)
    return null

  const compactionPlan = planCompaction(historyEntries, contextTokenLimit)
  if (compactionPlan.summarizeEntries.length === 0) {
    logger.info({ conversationId: parsed.conversationId }, '[AGENT] auto-summarize: nothing to compact')
    return null
  }

  logger.info({
    conversationId: parsed.conversationId,
    totalEntries: historyEntries.length,
    summarizeCount: compactionPlan.summarizeEntries.length,
    keepTailCount: compactionPlan.keepTail.length,
    leadingCount: compactionPlan.leading.length,
    usedTokensEstimate,
    contextTokenLimit,
  }, '[AGENT] auto-summarize: starting inline compaction')

  yield summaryStarted()

  const summarySourceText = compactionPlan.summarizeEntries
    .map(entry => formatMessageForSummary(entry.message))
    .filter(text => text.length > 0)
    .join('\n\n')

  let summaryText = ''
  try {
    const llmStream = route.provider.stream({
      model: route.model,
      thinking: false,
      messages: [
        { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
        { role: 'user', content: buildSummaryUserMessage(summarySourceText) },
      ],
    })

    for await (const item of iterateWithHeartbeat(llmStream)) {
      if (params.session)
        throwIfSessionCancelled(params.session)
      if (item.kind === 'heartbeat') {
        yield item.frame
        continue
      }
      if (item.value.type === 'text_delta') {
        summaryText += item.value.text
        yield summary(item.value.text)
      }
    }
  }
  catch (error) {
    logger.warn({ error: (error as Error).message }, '[AGENT] auto-summarize: LLM failed, using local fallback')
  }

  summaryText = summaryText.trim()
  if (!summaryText) {
    summaryText = summarySourceText
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .slice(0, 12)
      .map(line => `- ${line.replace(LEADING_DASH_RE, '')}`)
      .join('\n')
      .slice(0, 4000)
  }
  if (!summaryText) {
    summaryText = '- Prior conversation compacted.'
  }

  const artifacts = createCompactionArtifacts({
    plan: compactionPlan,
    summaryText,
    previousSummaryArchiveIds: summaryArchiveIds,
  })

  trackPendingKvSetBlob(params.session, 1)
  yield kvMessage(1, artifacts.summaryBlobId, artifacts.summaryBlobData)
  for (const [index, archiveBlob] of artifacts.archiveBlobs.entries()) {
    const id = 2 + index
    trackPendingKvSetBlob(params.session, id)
    yield kvMessage(id, archiveBlob.blobId, archiveBlob.blobData, archiveBlob.blobDataRaw)
  }

  const compactedTokenDetails = clampTokenDetails(
    estimateMessagesTokens([
      ...compactionPlan.leading.map(entry => entry.message),
      { role: 'assistant', content: `Previous conversation summary:\n${artifacts.summaryText}` },
      ...compactionPlan.keepTail.map(entry => entry.message),
    ]),
    contextTokenLimit,
  )

  persistConversationCheckpoint({ kind: 'committed',
    conversationId: parsed.conversationId,
    rootBlobIds: artifacts.nextRootBlobIds,
    turnBlobIds: parsed.historyTurnBlobIds,
    summaryArchiveIds: artifacts.nextSummaryArchiveIds,
    tokenDetails: compactedTokenDetails,
    mode: parsed.mode,
    updatedAt: Date.now(),
  })

  yield checkpoint(
    artifacts.nextRootBlobIds,
    compactedTokenDetails.usedTokens,
    compactedTokenDetails.maxTokens,
    parsed.mode,
    undefined,
    {
      turnBlobIds: parsed.historyTurnBlobIds,
      summaryArchiveIds: artifacts.nextSummaryArchiveIds,
      workspaceUris: workspaceUris(parsed),
      readPaths: params.readPaths,
      modelName: route.model,
      gitRepos: parsed.gitRepos?.map(r => ({ path: r.path, branchName: r.branchName })),
    },
  )

  yield summaryCompleted('Chat context summarized.')

  // Rebuild the compacted messages array for subsequent round use

  const newMessages: LLMMessage[] = []
  for (const blobId of artifacts.nextRootBlobIds) {
    const blobData = getCachedBlob(blobId)
    if (!blobData)
      continue
    try {
      const decoded = decodeBlob(blobData)
      if (decoded && typeof decoded === 'object') {
        const restored = restoreBlobMessageToLLMMessage(decoded as Record<string, unknown>)
        if (restored)
          newMessages.push(restored)
      }
    }
    catch {}
  }
  const repairDiagnostics = createRepairDiagnostics(newMessages.length)
  const repairedNewMessages = repairConversationHistory(newMessages, repairDiagnostics)
  if (hasRepairMutations(repairDiagnostics)) {
    logger.debug({
      stage: 'performInlineAutoSummarize:newMessages',
      conversationId: parsed.conversationId,
      ...repairDiagnostics,
    }, '[HISTORY_REPAIR] canonicalized conversation history')
  }

  logger.info({
    conversationId: parsed.conversationId,
    previousBlobCount: allBlobIds.length,
    newBlobCount: artifacts.nextRootBlobIds.length,
    previousUsedTokens: usedTokensEstimate,
    newUsedTokens: compactedTokenDetails.usedTokens,
    newMessageCount: repairedNewMessages.length,
  }, '[AGENT] auto-summarize: compaction complete')

  return {
    newBlobIds: artifacts.nextRootBlobIds,
    newSummaryArchiveIds: artifacts.nextSummaryArchiveIds,
    newUsedTokens: compactedTokenDetails.usedTokens,
    newMessages: repairedNewMessages,
  }
}

export async function* handleConversationRun(
  parsed: ParsedRunRequest,
  session: AgentSession | null,
): AsyncIterable<AgentServerMessage> {
  const route = resolveProviderRuntime(parsed.modelId)
  const requestedContextTokenLimit = parsed.contextTokenLimit
  // Always hard-cap the context window at the route's configured limit.
  // This prevents the client's "1M" context picker from blowing past a
  // provider's real maximum (e.g. 100milionseek supports 198K, not 1M)
  // which would cause infinite "Reconnecting" loops due to 400 context-too-long.
  if (parsed.contextTokenLimit === undefined) {
    parsed.contextTokenLimit = route.contextTokenLimit
  }
  else if (route.contextTokenLimit > 0 && parsed.contextTokenLimit > route.contextTokenLimit) {
    parsed.contextTokenLimit = route.contextTokenLimit
  }
  const contextTokenLimit = parsed.contextTokenLimit ?? route.contextTokenLimit
  syncConversationMcpContext(parsed)
  logger.debug({
    conversationId: parsed.conversationId,
    modelId: parsed.modelId,
    routeContextTokenLimit: route.contextTokenLimit,
    requestedContextTokenLimit,
    effectiveContextTokenLimit: contextTokenLimit,
    source: requestedContextTokenLimit !== undefined ? 'requestedModel.parameters.context' : 'route.contextTokenLimit',
  }, '[AGENT] context token limit resolved')

  const disabledToolsForRun = new Set<string>()
  if (!parsed.webFetchEnabled)
    disabledToolsForRun.add('WebFetch')
  if (!parsed.webSearchEnabled)
    disabledToolsForRun.add('WebSearch')
  if (!parsed.readLintsEnabled)
    disabledToolsForRun.add('ReadLints')

  const previousDynamicToolCount = [...parsed.historyTurnBlobIds]
    .reverse()
    .map(turnBlobId => readTurnBaseline(turnBlobId)?.dynamicToolCount)
    .find(count => count !== undefined)
  // Official dynamicToolProfile defaults to all-static; explicit capability, meta-MCP or the same

  // Continue final if the session already has dynamic profile enabled. The latter two cover those without context

  // background-completion/resume request to avoid toolset jittering back and forth between adjacent rounds.

  const clientSupportsDynamicProfile = shouldEnableBuiltinDynamicProfile({
    clientSupportsDynamicTools: parsed.clientSupportsDynamicTools,
    mcpMetaToolEnabled: parsed.mcpMetaTool?.enabled === true,
    previousDynamicToolCount,
    isSubagent: parsed.isSubagent,
  })
  const contextualizedBuiltinTools = contextualizeSubagentTools(
    route.toolCatalog.listBuiltins(),
    parsed.customSubagents,
  )
  const modeFilteredBuiltins = route.listRuntimeTools(
    [],
    parsed.mode,
    parsed.isSubagent,
    disabledToolsForRun,
    contextualizedBuiltinTools,
  )
  const cursorPartition = partitionCursorBuiltinTools(
    modeFilteredBuiltins,
    clientSupportsDynamicProfile,
  )
  parsed.cursorDynamicTools = cursorPartition.dynamicTools
  parsed.dynamicToolCount = cursorPartition.dynamicTools.length
  const runtimeBuiltinTools = contextualizeDynamicMetaTools(
    contextualizedBuiltinTools,
    parsed.cursorDynamicTools,
  )
  for (const tool of cursorPartition.dynamicTools)
    disabledToolsForRun.add(tool.tool)

  const hasMcpDynamicNamespaces = parsed.mcpMetaTool?.enabled === true
    && parsed.mcpMetaTool.descriptors.length > 0
  const hasAnyDynamicNamespaces = hasMcpDynamicNamespaces || parsed.cursorDynamicTools.length > 0
  if (!hasAnyDynamicNamespaces) {
    disabledToolsForRun.add('GetDynamicTools')
    disabledToolsForRun.add('CallDynamicTool')
  }

  // The old Cursor++ turn did not write field 5; when it has history, undefined is regarded as 0 before rollout.

  // It is only reminded once in the first dynamic turn, and subsequent checkpoints will persist the real count.

  const effectivePreviousDynamicToolCount = previousDynamicToolCount
    ?? (parsed.historyTurnBlobIds.length > 0 ? 0 : undefined)
  parsed.dynamicToolTransitionReminder = !parsed.isBackgroundTaskCompletion
    && parsed.dynamicToolCount > 0
    && effectivePreviousDynamicToolCount === 0

  logger.info({
    conversationId: parsed.conversationId,
    transport: parsed.requestContextTransport,
    clientSupportsDynamicProfile,
    profile: parsed.cursorDynamicTools.length > 0 ? 'final' : 'all-static',
    cursorDynamicToolCount: parsed.cursorDynamicTools.length,
    cursorDynamicToolNames: parsed.cursorDynamicTools.map(tool => tool.tool),
    previousDynamicToolCount,
    effectivePreviousDynamicToolCount,
    transitionReminder: parsed.dynamicToolTransitionReminder,
  }, '[DYNAMIC-TOOLS] builtin profile resolved')

  const [systemMessage, preambleUserMessage, currentUserMessage] = buildMessages(parsed, route.promptProfile)
  const systemContent = typeof systemMessage.content === 'string' ? systemMessage.content : ''
  const preambleUserContent = typeof preambleUserMessage.content === 'string' ? preambleUserMessage.content : ''
  // currentUserMessage.content may be string or LLMContentBlock[] (when containing images)

  const currentUserContentRaw = currentUserMessage.content
  const currentUserText = typeof currentUserContentRaw === 'string'
    ? currentUserContentRaw
    : currentUserContentRaw
        .filter((b): b is Extract<LLMContentBlock, { type: 'text' }> => b.type === 'text')
        .map(b => b.text)
        .join('')
  const currentUserImageCount = typeof currentUserContentRaw === 'string'
    ? 0
    : currentUserContentRaw.filter(b => b.type === 'image').length

  logger.info({
    promptProvider: route.promptProfile.provider,
    promptVariant: route.promptProfile.variant,
    promptStyle: route.promptProfile.systemPromptStyle,
    observedSystemPromptHashes: route.promptProfile.observedSystemPromptHashes,
    promptVocabulary: route.promptProfile.promptVocabulary,
    systemPromptLength: systemContent.length,
    preambleUserMessageLength: preambleUserContent.length,
    currentUserMessageLength: currentUserText.length,
    currentUserImageCount,
    hasRulesSection: preambleUserContent.includes('<rules>'),
    hasAgentSkillsSection: preambleUserContent.includes('<agent_skills>'),
    hasAgentTranscriptsSection: preambleUserContent.includes('<agent_transcripts>'),
    hasUserQuerySection: currentUserText.includes('<user_query>'),
    hasMcpSection: systemContent.includes('<mcp_file_system>'),
    hasLinterSection: systemContent.includes('<linter_errors>'),
    hasTerminalSection: systemContent.includes('<terminal_files_information>'),
  }, '[AGENT] built prompt')

  // The background job registry requires env.terminalsFolder to construct the terminal file path of the background shell.

  // ({terminalsFolder}/{shellId}.txt). At the beginning of the run, hang it in the session for use by AwaitShell when offloading.

  if (session && parsed.env.terminalsFolder)
    session.terminalsFolder = parsed.env.terminalsFolder

  const readContext = {
    cursorRules: parsed.cursorRules,
    agentSkills: parsed.agentSkills,
    workspacePaths: parsed.env.workspacePaths ?? [],
    readPaths: new Set(parsed.readPaths),
  }

  // MCP mode determination - one per round, used to answer "Which path did this session take?"

  // Without it, "The client doesn't have meta mode enabled" and "We lost the tool" would look the same in the logs.

  //
  // The same goes for the built-in tools: as soon as the profile is opened, the batch of tools are moved from the LLM visible table into the cursor namespace.

  // The phenomenon is exactly the same as "the tool is lost". Therefore, the partition result and the trigger source are printed together——

  // profileTrigger three paths behave differently (capability comes from 3.17 client field,

  // mcp_meta follows the MCP switch, previous_turn is cross-wheel anti-shake), if there is a problem, you must first identify which one it is.

  logger.info({
    conversationId: parsed.conversationId,
    mcpMode: parsed.mcpMetaTool?.enabled ? 'dynamic_namespace' : 'legacy_flat',
    namespaces: parsed.mcpMetaTool?.descriptors.map(d => ({
      name: d.serverIdentifier,
      tools: d.tools.length,
    })) ?? [],
    routingTableSize: parsed.mcpTools.length,
    supportsMcpAuth: parsed.supportsMcpAuth === true,
    // ── Built-in tool dynamic profile (cursor namespace) ──

    builtinDynamicProfile: clientSupportsDynamicProfile,
    profileTrigger: !clientSupportsDynamicProfile
      ? 'off'
      : parsed.clientSupportsDynamicTools
          ? 'capability'
          : parsed.mcpMetaTool?.enabled
            ? 'mcp_meta'
            : 'previous_turn',
    // staticToolCount is the number of built-in tools that are directly visible to the model; the sudden drop indicates that the partition has allocated tools that should not be moved

    // (Shell / Read / Edit, etc.) is entered as dynamic, and there are no other traces of that type of failure.

    staticToolCount: cursorPartition.staticTools.length,
    dynamicToolCount: parsed.dynamicToolCount,
    cursorDynamicTools: parsed.cursorDynamicTools.map(t => t.tool),
  }, '[DYNAMIC-TOOLS] MCP mode resolved')

  let breakdownCategories: BreakdownCategory[] | undefined

  let blobCounter = 0
  let interactionIdCounter = 1
  let blobIds: string[] = []
  let turnBlobIds = [...parsed.historyTurnBlobIds]
  let messages: LLMMessage[] = []
  let currentSummaryArchiveIds = [...parsed.historySummaryArchiveIds]
  // Continuous failure circuit breaker (aligned with Claude Code MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES=3)

  // The one-time limit of autoSummarizePerformed is no longer used - it can be triggered repeatedly every round until it fails 3 times in a row.

  let autoCompactConsecutiveFailures = 0
  const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3
  const syntheticUserMessageId = parsed.isBackgroundTaskCompletion
    ? `background-completion-${Date.now()}`
    : parsed.rawUserMessage?.messageId && typeof parsed.rawUserMessage.messageId === 'string'
      ? parsed.rawUserMessage.messageId
      : `turn-${Date.now()}`
  let activeTurn: ActiveTurnTracker | null = null

  const trackedKvMessage = (id: number, blobId: string, blobData: string, blobDataRaw?: Uint8Array): AgentServerMessage => {
    trackPendingKvSetBlob(session, id)
    return kvMessage(id, blobId, blobData, blobDataRaw)
  }

  const sendSystemScaffoldBlob = function* (
    data: { role: string, content: unknown, toolCallId?: string, toolName?: string, isError?: boolean },
  ): Generator<AgentServerMessage, void, void> {
    yield* sendAndCacheBlob(trackedKvMessage, 0, data, blobIds)
  }

  const sendOrderedBlob = function* (
    data: { role: string, content: unknown, toolCallId?: string, toolName?: string, isError?: boolean },
  ): Generator<AgentServerMessage, void, void> {
    yield* sendAndCacheBlob(trackedKvMessage, ++blobCounter, data, blobIds)
  }

  yield heartbeat()

  if (parsed.isBackgroundTaskCompletion) {
    const completion = parsed.backgroundTaskCompletions[0]
    logger.info({
      conversationId: parsed.conversationId,
      completionCount: parsed.backgroundTaskCompletions.length,
      completions: parsed.backgroundTaskCompletions.map(c => ({
        taskId: c.taskId,
        kind: c.kind,
        status: c.status,
        title: c.title,
        hasDetail: !!c.detail,
        detailLen: c.detail?.length ?? 0,
        hasOutputPath: !!c.outputPath,
        hasThreadId: !!c.threadId,
      })),
      simulatedUserTextLen: parsed.userText.length,
    }, '[AGENT] background task completion: appending simulated user message')
    yield userMessageAppended({
      text: parsed.userText,
      messageId: syntheticUserMessageId,
      mode: parsed.mode,
      simulatedMsgReason: SimulatedMsgReason.BACKGROUND_TASK_COMPLETION,
      simulatedMessageMetadata: completion
        ? {
            ...(completion.title ? { title: completion.title } : {}),
            ...(completion.taskId ? { taskId: completion.taskId } : {}),
          }
        : undefined,
    })
  }

  if (parsed.isResume) {
    if (turnBlobIds.length > 0) {
      const resumed = ActiveTurnTracker.fromTurnBlobId(turnBlobIds[turnBlobIds.length - 1]!)
      if (resumed) {
        resumed.setDynamicToolCount(parsed.dynamicToolCount)
        activeTurn = resumed
        turnBlobIds = turnBlobIds.slice(0, -1)
      }
      else {
        logger.warn({ conversationId: parsed.conversationId, lastTurnBlobId: turnBlobIds[turnBlobIds.length - 1] }, '[TURN] failed to resume last turn baseline; future checkpoints will omit turns for this resume')
      }
    }
  }
  else {
    const { blob, messageId } = createCurrentTurnUserMessageBlob({
      parsed,
      fallbackMessageId: syntheticUserMessageId,
    })
    activeTurn = new ActiveTurnTracker(blob.blobId, [], messageId, parsed.dynamicToolCount)
    yield cacheAndBuildKvBlob(++blobCounter, blob, session)
  }

  const rebuiltHistory = yield* rebuildConversationHistory({
    historyBlobIds: parsed.historyBlobIds,
    prependUserMessages: parsed.prependUserMessages,
    systemMessage,
    preambleUserMessage,
    currentUserMessage,
    systemContent,
    preambleUserContent,
    sendSystemScaffoldBlob,
    sendOrderedBlob,
  })
  messages = rebuiltHistory.messages

  for (const text of rebuiltHistory.insertedPrependUserTexts) {
    yield* sendOrderedBlob({ role: 'user', content: text })
  }

  yield* sendOrderedBlob({ role: 'user', content: currentUserContentRaw })
  let nextBlobbedMessageIndex = messages.length

  const userPreview = parsed.isExecutePlan && parsed.executePlanContent
    ? `[ExecutePlan] ${parsed.executePlanContent.match(/^---\s*\nname:\s*(.+)/m)?.[1]?.trim() ?? parsed.executePlanFileUri ?? 'plan'}`
    : parsed.userText.length > 80 ? `${parsed.userText.slice(0, 80)}...` : parsed.userText
  logger.info(`[AGENT] → [${route.provider.name}/${route.model}] "${userPreview}" (${messages.length} msgs)`)

  const usageTotals = emptyUsageTotals()
  let usedTokensEstimate = Math.max(
    parsed.historyTokenDetails?.usedTokens ?? 0,
    estimateMessagesTokens(messages),
  )
  let lastAssistantContent: LLMContentBlock[] | undefined
  let stepCounter = 0

  for (let round = 0; ; round++) {
    // Interruption check at round boundaries - the client may have been interrupted just after the last round of tool running.

    // Blocking here can avoid wasting an LLM request.

    if (session && isSessionCancelled(session)) {
      logger.info({
        conversationId: parsed.conversationId,
        round,
        reason: session.cancelledReason,
      }, '[CANCEL] run cancelled at round boundary')
      return
    }

    const pendingToolCalls: ToolCallInfo[] = []
    const inflightToolCalls = new Map<string, { name: string, input: string }>()
    const roundAssistantBlocks: LLMContentBlock[] = []
    let currentThinking = ''
    let currentText = ''

    try {
      // dynamic namespace mode (Cursor 3.15.6): MCP tools **not entered** LLM visible tool list,

      // Discovered on demand by GetDynamicTools instead. parsed.mcpTools remains full - it is the routing table,

      // CallDynamicTool relies on it to map namespace + toolName to McpArgs.

      //
      // These two tables were the same before. They happened to overlap in legacy mode so no problem was exposed; in meta mode

      // The client only sends the slim list (only toolName, no inputSchema), and the flat distribution is equal to LLM

      // A bunch of tools without parameter descriptions. See analysis/mcp-dynamic-tools.md.

      const llmVisibleMcpTools = parsed.mcpMetaTool?.enabled ? [] : parsed.mcpTools
      const preparedRequest = route.prepareStreamRequest(messages, llmVisibleMcpTools, undefined, parsed.mode, {
        thinking: parsed.clientThinking,
        level: parsed.clientThinkingLevel,
        budget: parsed.clientThinkingBudget,
      }, parsed.conversationId, parsed.isSubagent, parsed.clientFast,
      disabledToolsForRun.size > 0 ? disabledToolsForRun : undefined,
      contextTokenLimit,
      runtimeBuiltinTools)

      if (!breakdownCategories) {
        breakdownCategories = buildContextBreakdown({
          systemContent,
          preambleUserContent,
          requestMessages: preparedRequest.request.messages,
          requestTools: preparedRequest.request.tools ?? [],
          // Routing table (full amount) instead of LLM visible table - it is relied on to flatten in legacy mode

          // The MCP tool in requestTools is recognized

          mcpToolNames: new Set(parsed.mcpTools.map(t => t.name)),
        })
      }

      logger.info({
        round,
        codec: route.conversationCodec.name,
        semanticTurns: preparedRequest.conversation.semanticTurns.map(turn => turn.kind),
        toolCatalogProvider: route.toolCatalog.provider,
        toolCatalogVariant: route.toolCatalog.variant,
        builtinsCount: route.toolCatalog.listBuiltins().length,
        runtimeToolsCount: preparedRequest.request.tools?.length ?? 0,
        // Routing table size vs. the actual size delivered to LLM—the latter is always 0 in meta mode

        mcpToolsCount: parsed.mcpTools.length,
        mcpToolNames: parsed.mcpTools.map(t => t.name),
        mcpMetaToolEnabled: parsed.mcpMetaTool?.enabled === true,
        llmVisibleMcpToolsCount: llmVisibleMcpTools.length,
      }, '[AGENT] prepared provider conversation')

      const llmStream = route.provider.stream(preparedRequest.request)

      const translatedFrames = translateStream(llmStream, String(++stepCounter), (event) => {
        switch (event.type) {
          case 'thinking_delta':
            currentThinking += event.text
            break
          case 'thinking_done':
            // Save currentThinking even if it is empty — DeepSeek requires empty reasoning_content to be returned as is

            roundAssistantBlocks.push({ type: 'thinking', text: currentThinking, signature: event.signature, sourceModel: `${route.promptProfile.provider}:${route.model}` })
            currentThinking = ''
            break
          case 'text_delta':
            currentText += event.text
            break
          case 'tool_use_start': {
            ({ currentThinking, currentText } = flushPendingAssistantPrefix({
              roundAssistantBlocks,
              currentThinking,
              currentText,
            }))
            inflightToolCalls.set(event.id, { name: event.name, input: '' })
            if (EDIT_TOOL_NAMES.has(event.name)) {
              editExtractors.set(event.id, new EditDeltaExtractor(event.name))
              editStreamDiagnostics.set(event.id, { deltaCount: 0, streamContent: '' })
              logger.debug({ callId: event.id, tool: event.name }, '[EDIT_T] 1.tool_use_start → extractor created')
            }
            break
          }
          case 'tool_use_delta': {
            const current = inflightToolCalls.get(event.id) ?? { name: '', input: '' }
            const accumulatedInput = current.input + event.input
            inflightToolCalls.set(event.id, { ...current, input: accumulatedInput })
            const extractor = editExtractors.get(event.id)
            if (extractor) {
              const content = extractor.feed(event.input)
              const mcid = `${parsed.conversationId}-${round}-${event.id.slice(-4)}`
              const frames: AgentServerMessage[] = []
              if (extractor.detectedPath && !editPathSent.has(event.id)) {
                editPathSent.add(event.id)
                const normalizedPath = normalizeDetectedEditPath(extractor.detectedPath)
                frames.push(partialToolCall(event.id, 'editToolCall', mcid, { path: normalizedPath }))
                logger.debug({ callId: event.id, path: normalizedPath, rawPath: extractor.detectedPath, mcid }, '[EDIT_T] 2.partialToolCall{path}')
                const streamDiag = editStreamDiagnostics.get(event.id)
                logger.debug({
                  callId: event.id,
                  tool: current.name,
                  path: normalizedPath,
                  rawPath: extractor.detectedPath,
                  streamedBeforePath: streamDiag ? {
                    deltaCount: streamDiag.deltaCount,
                    streamContent: editNewlineStats(streamDiag.streamContent),
                  } : undefined,
                  currentDelta: editNewlineStats(event.input),
                  accumulatedInput: editNewlineStats(accumulatedInput),
                  mcid,
                }, '[EDIT_NL] edit path detected during stream')
              }
              if (content) {
                const streamDiag = editStreamDiagnostics.get(event.id)
                if (streamDiag) {
                  streamDiag.deltaCount++
                  streamDiag.streamContent += content
                }
                frames.push(editToolCallStreamDelta(event.id, content, mcid))
                logger.debug({ callId: event.id, contentLen: content.length, hasPath: editPathSent.has(event.id), mcid }, '[EDIT_T] 3.editToolCallDelta')
              }
              if (frames.length > 0) return frames.length === 1 ? frames[0] : frames
            }
            break
          }
          case 'tool_use_done': {
            editExtractors.delete(event.id)
            const pathWasSent = editPathSent.has(event.id)
            const streamDiag = editStreamDiagnostics.get(event.id)
            const current = inflightToolCalls.get(event.id)
            if (current) {
              // Authoritative parameters: complete arguments carried by done event > delta accumulation

              const rawArgs = event.arguments ?? current.input ?? ''
              let input: Record<string, unknown> = {}
              let parseError: string | undefined
              if (rawArgs.trim().length > 0) {
                try {
                  const parsedArgs = JSON.parse(rawArgs)
                  if (parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)) {
                    input = parsedArgs as Record<string, unknown>
                  }
                  else {
                    parseError = `Tool "${current.name}" arguments must be a JSON object.`
                  }
                }
                catch (err) {
                  parseError = `Malformed or truncated JSON arguments for tool "${current.name}": ${(err as Error).message}. Re-issue the tool call with valid complete JSON.`
                  logger.warn({
                    conversationId: parsed.conversationId,
                    round,
                    callId: event.id,
                    tool: current.name,
                    rawArgsLen: rawArgs.length,
                    rawArgsTail: rawArgs.slice(-120),
                    error: (err as Error).message,
                  }, '[TOOL] failed to parse tool_use JSON arguments')
                }
              }
              if (EDIT_TOOL_NAMES.has(current.name)) {
                logger.debug({
                  callId: event.id,
                  tool: current.name,
                  pathWasSentDuringStream: pathWasSent,
                  rawArgs: editNewlineStats(rawArgs),
                  targetFields: editToolTargetStats(current.name, input),
                  streamedContent: streamDiag ? {
                    deltaCount: streamDiag.deltaCount,
                    stats: editNewlineStats(streamDiag.streamContent),
                    suspicious: {
                      hasCrCrLf: /\r\r\n/.test(streamDiag.streamContent),
                      mixedLineEndings: editNewlineStats(streamDiag.streamContent).mixed,
                      hasLargeBlankRun: editNewlineStats(streamDiag.streamContent).maxConsecutiveBlankLines >= 3,
                    },
                  } : undefined,
                }, '[EDIT_NL] final edit tool arguments newline diagnostics')
              }
              pendingToolCalls.push({
                callId: event.id,
                name: current.name,
                input,
                ...(parseError ? { parseError } : {}),
              })
              roundAssistantBlocks.push({ type: 'tool_use', id: event.id, name: current.name, input })
              inflightToolCalls.delete(event.id)
              editPathSent.delete(event.id)
              editStreamDiagnostics.delete(event.id)
            }
            else {
              editPathSent.delete(event.id)
              editStreamDiagnostics.delete(event.id)
            }
            break
          }
          case 'done':
            ({ currentThinking, currentText } = flushPendingAssistantPrefix({
              roundAssistantBlocks,
              currentThinking,
              currentText,
            }))
            Object.assign(usageTotals, addUsage(usageTotals, event.usage))
            // What the model reports is the actual occupancy in this round, and it should be used as the standard - it will also be used to pull back the previous estimate when it is too high.

            // Some transfers do not return usage (all 0), so keep the existing estimate.

            if (event.usage.inputTokens > 0)
              usedTokensEstimate = estimateContextTokens(event.usage)
            break
        }
      }, undefined, (event) => {
        if (event.type === 'tool_use_start')
          return `${parsed.conversationId}-${round}-${event.id.slice(-4)}`
      })

      for await (const frame of translatedFrames) {
        // The LLM flow is the longest stop in a round, and most interruptions occur here. Check frame by frame for interrupts

        // The granularity converges to a single event (thinking_delta level, millisecond level). thrown from below

        // The isAgentRunAbortedError branch of catch is cleanly ended and half-cut

        // roundAssistantBlocks are discarded together without polluting the history.

        if (session)
          throwIfSessionCancelled(session)
        yield frame
      }
    }
    catch (e) {
      // The client's active interruption is not an error - it must be stopped before makeProviderError,

      // Otherwise, it will be wrapped into ErrorDetails and a retry banner will be rendered on the client:

      // The user just sent a new message to preempt the current generation, but saw "the previous message failed".

      if (isAgentRunAbortedError(e)) {
        logger.info({
          conversationId: parsed.conversationId,
          round,
          reason: session?.cancelledReason,
        }, '[CANCEL] LLM stream aborted by client')
        return
      }

      // Key: no longer yield textDelta('[BYOK Error] ...') into the conversation flow - that will make the error text

      // Disguised as the assistant's "normal reply", it is also written into the roundAssistantBlocks pollution history.

      // In the next round, LLM will see that it has just replied [BYOK Error], resulting in a state of confusion.

      //
      // Now throw ConnectError directly and let the top-level catch of AgentService.runSSE handle the error

      // serialized to SSE trailer。 Client @connectrpc unpacking aiserver.v1.ErrorDetails

      // Afterwards, composer.maybeThrowErrorAndRetry will write ComposerData.submitErrorDetails,

      // Glass Composer's Lzv component renders into a retry banner directly above the input.

      logger.error({ error: (e as Error).message, stack: (e as Error).stack }, '[LLM] stream error')
      clearDraftCheckpoint(parsed.conversationId).catch(() => {})
      throw makeProviderError(e, {
        conversationId: parsed.conversationId,
        modelId: parsed.modelId,
        round: String(round),
      })
    }

    if (pendingToolCalls.length === 0) {
      const transition = route.transitionRound(messages, roundAssistantBlocks)
      if (transition.assistantAdded) {
        lastAssistantContent = roundAssistantBlocks
        const turnBlobs = recordAssistantBlocksIntoTurn(activeTurn, roundAssistantBlocks)
        for (const blob of turnBlobs)
          yield cacheAndBuildKvBlob(++blobCounter, blob, session)
      }
      break
    }

    logger.info({ round, toolCalls: pendingToolCalls.map(t => t.name) }, '[AGENT] processing tool calls')
    let flushedToolResults = 0
    try {
      const assistantContent = roundAssistantBlocks
      lastAssistantContent = assistantContent
      const turnBlobs = recordAssistantBlocksIntoTurn(activeTurn, assistantContent)
      for (const blob of turnBlobs)
        yield cacheAndBuildKvBlob(++blobCounter, blob, session)

      const roundContext = route.createRoundContext()
      const roundImageBlocks: LLMContentBlock[] = []
      const messageCountBeforeTools = messages.length

      // ── Phase 1: Send started + exec of Task tool in batches (without waiting for the result) ──

      const taskLaunches: TaskLaunchContext[] = []
      const nonTaskCalls: typeof pendingToolCalls = []
      for (const tc of pendingToolCalls) {
        // Task under dynamic profile falls in the cursor namespace, and the LLM side name is

        // CallDynamicTool, the real identity is hidden in arguments. Offloading by tc.name will make

        // Task falls into the Phase 2 serial path, losing concurrent startup and subagent model parsing.

        const executionToolName = resolveExecutionToolName(tc.name, tc.input, parsed.cursorDynamicTools)
        if (!tc.parseError && (executionToolName === 'Task' || executionToolName === 'Subagent') && session) {
          const ctx = yield* launchTaskTool({
            toolCall: tc,
            availableMcpTools: parsed.mcpTools,
            conversationId: parsed.conversationId,
            currentModelId: parsed.modelId,
            subagentModelOverrides: parsed.subagentModelOverrides,
            round,
            allocateExecMessageId: () => ++blobCounter,
            cursorDynamicTools: parsed.cursorDynamicTools,
          })
          if (ctx)
            taskLaunches.push(ctx)
        }
        else {
          nonTaskCalls.push(tc)
        }
      }

      if (taskLaunches.length > 1)
        logger.info({ count: taskLaunches.length, callIds: taskLaunches.map(t => t.tc.callId) }, '[AGENT] task tools launched concurrently')

      // ── Phase 2: Serial execution of non-Task tools (edit, shell, glob, etc.) ──

      for (const tc of nonTaskCalls) {
        const toolFrames = runToolCall({
          toolCall: tc,
          availableMcpTools: parsed.mcpTools,
          conversationId: parsed.conversationId,
          currentModelId: parsed.modelId,
          subagentModelOverrides: parsed.subagentModelOverrides,
          round,
          session,
          roundContext,
          messages,
          allocateExecMessageId: () => ++blobCounter,
          allocateInteractionId: () => interactionIdCounter++,
          imageCollector: roundImageBlocks,
          readContext,
          // GetDynamicTools needs to decide which server to retrieve and whether to add mcp_auth accordingly.

          mcpMetaTool: parsed.mcpMetaTool,
          supportsMcpAuth: parsed.supportsMcpAuth,
          cursorDynamicTools: parsed.cursorDynamicTools,
          // The projectDir of the official agent-exec is env.projectFolder (~/.cursor/projects/<slug>); it will not overwrite when missing.

          // Do not fall back to workspacePaths[0] (agent-tools/ will be created in the user repository)

          projectDir: parsed.env.projectFolder,
          osVersion: parsed.env.osVersion,
        })
        for await (const frame of toolFrames) {
          const completedToolCall = extractCompletedToolCall(frame)
          if (activeTurn && completedToolCall) {
            const toolBlob = activeTurn.addCompletedToolCall(completedToolCall)
            yield cacheAndBuildKvBlob(++blobCounter, toolBlob, session)
          }
          yield frame
        }
      }

      // ── Phase 3: Wait for all Task results concurrently ──

      if (taskLaunches.length > 0 && session) {
        const resultPromises = taskLaunches.map(ctx =>
          awaitExecResultAndClose(session, ctx.execMessageId).catch((error): Record<string, unknown> => {
            if (!isExecToolClientError(error)) throw error
            logger.warn({
              conversationId: parsed.conversationId,
              callId: ctx.tc.callId,
              execMessageId: error.execMessageId,
              error: error.message,
            }, '[TOOL] subagent exec threw non-abort error; returning subagent error')
            return {
              execClientMessage: {
                subagentResult: {
                  error: { error: error.message || 'subagent client execution error' },
                },
              },
            }
          }),
        )
        const results = yield* waitForPromiseWithHeartbeat(Promise.all(resultPromises))
        for (let i = 0; i < taskLaunches.length; i++) {
          const frame = finalizeTaskResult(taskLaunches[i], results[i], roundContext, messages, session)
          const completedToolCall = extractCompletedToolCall(frame)
          if (activeTurn && completedToolCall) {
            const toolBlob = activeTurn.addCompletedToolCall(completedToolCall)
            yield cacheAndBuildKvBlob(++blobCounter, toolBlob, session)
          }
          yield frame
        }
      }

      // SwitchMode immediately switches mode after success, allowing the next round of LLM to use the new tool set

      // (For example, the CreatePlan tool will appear in the list only after Agent→Plan is switched)

      for (const tr of roundContext.pendingToolResults) {
        if (!tr.isError && tr.content.includes('toModeId')) {
          try {
            const parsed_result = JSON.parse(tr.content)
            const toMode = parsed_result?.toModeId as string | undefined
            if (toMode) {
              const newMode = `AGENT_MODE_${toMode.toUpperCase()}`
              logger.info({ from: parsed.mode, to: newMode }, '[AGENT] mode switched mid-session')
              parsed.mode = newMode
            }
          }
          catch {}
        }
      }

      if (roundContext.pendingToolResults.length > 0) {
        logger.info({
          round,
          stateStrategy: route.stateStrategy.name,
          toolResults: roundContext.pendingToolResults.map(block => ({
            toolUseId: block.toolUseId,
            isError: !!block.isError,
            contentLen: block.content.length,
          })),
        }, '[AGENT] tool results pending provider-state flush')
      }
      const transition = roundContext.transition(messages, assistantContent)
      flushedToolResults = transition.flushedToolResults;

      if (roundImageBlocks.length > 0) {
        messages.push({ role: 'user', content: roundImageBlocks })
        logger.info({ count: roundImageBlocks.length }, '[AGENT] injected image blocks from Read tool results')
      }

      ({ nextIndex: nextBlobbedMessageIndex, blobCounter } = yield* flushMessageBlobs(
        trackedKvMessage,
        messages,
        nextBlobbedMessageIndex,
        blobCounter,
        blobIds,
      ))

      // The usage reported by the model does not include the new tool results in this round and is superimposed (the assistant one is already included in the reported output).

      // It is not enough to take the larger estimate of all messages: the latter does not contain tool definitions and is often smaller, which is equal to no addition.

      const toolResults = messages.slice(messageCountBeforeTools).filter(message => message.role !== 'assistant')
      usedTokensEstimate = Math.max(usedTokensEstimate + estimateMessagesTokens(toolResults), estimateMessagesTokens(messages))

      const allBlobIdsForCheckpoint = [...parsed.historyBlobIds, ...blobIds]
      const materializedTurnBlob = activeTurn?.materializeTurnBlob()
      if (materializedTurnBlob)
        yield cacheAndBuildKvBlob(++blobCounter, materializedTurnBlob, session)
      yield emitRollingCheckpoint({
        conversationId: parsed.conversationId,
        round,
        nextBlobbedMessageIndex,
        allBlobIds: allBlobIdsForCheckpoint,
        turnBlobIds: materializedTurnBlob ? [...turnBlobIds, materializedTurnBlob.blobId] : turnBlobIds,
        summaryArchiveIds: currentSummaryArchiveIds,
        usedTokensEstimate,
        contextTokenLimit,
        mode: parsed.mode,
        lastAssistantContent,
        usageTotals,
        workspaceUris: workspaceUris(parsed),
        modelName: route.model,
        readPaths: [...readContext.readPaths],
        gitRepos: parsed.gitRepos?.map(r => ({ path: r.path, branchName: r.branchName })),
        breakdownCategories,
      })

      // Link ①: Automatic summary in server Agent Run

      // Check every round - compaction will be triggered if the threshold is exceeded, it can be triggered repeatedly, and it will be blown after 3 consecutive failures.

      // (Align Claude Code autoCompactIfNeeded's consecutiveFailures circuit breaker mechanism)

      // The output reservation is calculated based on the actual maxOutputTokens of the model: it will be sent to the provider as max_tokens as is

      const autoCompactThreshold = getAutoCompactThreshold(contextTokenLimit, route.maxOutputTokens)
      if (autoCompactConsecutiveFailures < MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES
        && usedTokensEstimate >= autoCompactThreshold) {
        logger.info({
          conversationId: parsed.conversationId,
          round,
          usedTokensEstimate,
          contextTokenLimit,
          threshold: autoCompactThreshold,
          consecutiveFailures: autoCompactConsecutiveFailures,
        }, '[AGENT] auto-summarize: threshold exceeded, triggering inline compaction')

        const compactionResult = yield* performInlineAutoSummarize({
          parsed,
          allBlobIds: allBlobIdsForCheckpoint,
          summaryArchiveIds: currentSummaryArchiveIds,
          usedTokensEstimate,
          contextTokenLimit,
          messages,
          route,
          readPaths: [...readContext.readPaths],
          session,
        })

        if (compactionResult) {
          // Replace the current state with the compacted state and continue the subsequent round

          messages = compactionResult.newMessages
          parsed.historyBlobIds = compactionResult.newBlobIds
          currentSummaryArchiveIds = compactionResult.newSummaryArchiveIds
          usedTokensEstimate = compactionResult.newUsedTokens
          // Reset blob tracking: blobIds are merged into parsed.historyBlobIds after compaction

          blobIds = []
          blobCounter = 0
          nextBlobbedMessageIndex = messages.length
          autoCompactConsecutiveFailures = 0 // Reset after success

          logger.info({
            conversationId: parsed.conversationId,
            newMessageCount: messages.length,
            newUsedTokens: usedTokensEstimate,
          }, '[AGENT] auto-summarize: state replaced, continuing agent loop')
        } else {
          autoCompactConsecutiveFailures++
          logger.warn({
            conversationId: parsed.conversationId,
            consecutiveFailures: autoCompactConsecutiveFailures,
            maxFailures: MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES,
          }, '[AGENT] auto-summarize: compaction failed, incrementing failure counter')
        }
      }
    }
    catch (e) {
      if (isAgentRunAbortedError(e)) {
        logger.info({
          conversationId: parsed.conversationId,
          round,
          execMessageId: e.execMessageId,
          error: e.message,
        }, '[AGENT] tool call wait aborted by client; ending current run')
        return
      }

      // Tool call throws an error (non-user abort) - also changed to throw ConnectError, no longer disguised

      // Write a normal message into the conversation flow. The roundAssistantBlocks of the current round may contain

      // Semi-constructed tool_use block, we let it be discarded together with the error to ensure that the client endpoint retry

      // Then resend the last human bubble from a clean state.

      logger.error({ error: (e as Error).message, stack: (e as Error).stack }, '[AGENT] tool call processing error')
      clearDraftCheckpoint(parsed.conversationId).catch(() => {})
      throw makeToolError(e)
    }

    logger.info({ round: round + 1, messages: messages.length, flushedToolResults }, '[AGENT] continuing LLM with tool results')
  }

  ({ nextIndex: nextBlobbedMessageIndex, blobCounter } = yield* flushMessageBlobs(
    trackedKvMessage,
    messages,
    nextBlobbedMessageIndex,
    blobCounter,
    blobIds,
  ))

  usedTokensEstimate = Math.max(usedTokensEstimate, estimateMessagesTokens(messages))

  const finalTurnBlob = activeTurn?.materializeTurnBlob()
  if (finalTurnBlob)
    yield cacheAndBuildKvBlob(++blobCounter, finalTurnBlob, session)

  yield emitFinalCheckpoint({
    conversationId: parsed.conversationId,
    allBlobIds: [...parsed.historyBlobIds, ...blobIds],
    turnBlobIds: finalTurnBlob ? [...turnBlobIds, finalTurnBlob.blobId] : turnBlobIds,
    summaryArchiveIds: currentSummaryArchiveIds,
    usedTokensEstimate,
    contextTokenLimit,
    mode: parsed.mode,
    lastAssistantContent,
    usageTotals,
    workspaceUris: workspaceUris(parsed),
    modelName: route.model,
    readPaths: [...readContext.readPaths],
    gitRepos: parsed.gitRepos?.map(r => ({ path: r.path, branchName: r.branchName })),
    breakdownCategories,
  })

  // The SSE transport closes the underlying WritableIterable immediately after the response stream ends,
  // while the client ControlledKvManager processes setBlobArgs (setBlob + write setBlobResult) asynchronously.
  // Awaiting pending setBlobResult ACKs briefly prevents "Error writing setBlobResult: WritableIterable already closed".
  if (session)
    await waitForPendingKvAcks(session, 350)

  yield heartbeat()
}

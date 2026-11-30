/**
 * requestContextParts blob retrieval — Cursor 3.13+ ref_only transport mode compensation

 *
 * Background (agent-client/request-context-blob.ts):

 *   Starting from 3.13, requestContext supports fragmented delivery, and the mode is determined by Statsig

 *   `nal_request_context_blob_transport_config` is issued, and the built-in fallback is legacy:

 *
 *     legacy → requestContext inline, no parts

 *     dual → requestContext inline + parts (doublewrite)

 *     ref_only → requestContext = undefined, only parts are sent

 *
 *   The client split function (workbench GM_) cuts the requestContext into 5 parts, among which

 *   rules/skills/subagents/mcps Four groups are serialized and stored according to content hash.

 *   **Client local** transient blob map (seedAll), only blobId is included in the request;

 *   The remaining fields are left in parts.dynamic_context and delivered inline.

 *
 *   Note that ref_only has a first round downgrade: session first round (turns.length === 0 and

 *   userMessageAction) is forced to dual, and it is true ref_only from the second round onwards. this explains

 *   The phenomenon of "the MCP of the first message is normal, but the MCP of subsequent messages disappears".

 *
 * Actual measurement (2-Cometixy.log, 2026-08-07):

 *   ref_only under requestContext and top-level mcp_tools **absent at the same time**,

 *   parseRunRequest Both data sources failed → mcpToolsCount: 0,

 *   LLM only has built-in ListMcpResources / FetchMcpResource / CallMcpTool,

 *   Dynamic MCP tools (decompile / list_funcs ...) are all gone.

 *
 * This module is responsible for: Retrieving four references strictly serially and decoding them into Rules/Skills/

 * Subagents / Mcps Part, and then return to the same ParsedRunRequest. dual/legacy mode

 * No references are exposed, so no duplication of pulls or impact on legacy clients.

 */
import { fromBinary } from '@bufbuild/protobuf'
import type { AgentServerMessage } from '../../gen/agent_v1_pb'
import {
  RequestContextMcpsPartSchema,
  RequestContextRulesPartSchema,
  RequestContextSkillsPartSchema,
  RequestContextSubagentsPartSchema,
} from '../../gen/agent_v1_pb'
import { logger } from '../../logger'
import type { ParsedRunRequest } from './protocol/types'
import {
  normalizeMcpInputSchema,
  normalizeMcpToolName,
  parseMcpMetaToolOptions,
  resolveMcpServerIdentifier,
} from './protocol/parseRunRequest'
import { toBytes } from './protocol/shared'
import type { AgentSession } from './session'
import {
  applyRuleContext,
  mergeAgentSkills,
  normalizeAgentSkill,
  normalizeCustomSubagent,
} from './contextCatalog'
import { kvGetBlob } from './stream'
import { waitForMessageMatchingWithHeartbeat } from './wait'

/** Get the upper limit of waiting for blob - client local memory hit, normally millisecond level */

const BLOB_FETCH_TIMEOUT_MS = 10_000

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length)
    return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i])
      return false
  }
  return true
}

/**
 * Get the blob content from kvClientMessage.getBlobResult.

 *
 * proto: GetBlobResult { bytes blob_data = 1; Error error = 2 }
 * A new error field has been added since 3.13. This field has a value and blob_data is empty when it fails.

 */
function extractBlobData(msg: Record<string, unknown>): Uint8Array | null {
  const kv = msg.kvClientMessage as Record<string, unknown> | undefined
  const result = kv?.getBlobResult as Record<string, unknown> | undefined
  if (!result)
    return null
  if (result.error) {
    logger.warn({ error: result.error }, '[PROTOCOL] getBlobResult returned error')
    return null
  }
  // JSON transport will compile proto bytes into base64 string; unify them and then decode protobuf.

  return toBytes(result.blobData) ?? null
}

export interface FetchedRulesPart {
  rules: Array<Record<string, unknown>>
  nonFileRules: Array<Record<string, unknown>>
  cloudRule?: string
}

export interface FetchedSkillsPart {
  agentSkills: Array<Record<string, unknown>>
  skillOptions?: Record<string, unknown>
}

export interface FetchedSubagentsPart {
  customSubagents: Array<Record<string, unknown>>
}

export interface FetchedMcpsPart {
  tools: Array<Record<string, unknown>>
  mcpInstructions: Array<Record<string, unknown>>
  mcpFileSystemOptions?: Record<string, unknown>
  mcpMetaToolOptions?: Record<string, unknown>
}

type FetchPartParams = {
  session: AgentSession | null
  blobId: Uint8Array
  allocateBlobId: () => number
}

/** The four types of Parts share the same strict serial KV fetch to avoid old client packets without response id. */

async function* fetchPartBytes(
  params: FetchPartParams,
  partName: 'rules' | 'skills' | 'subagents' | 'mcps',
): AsyncGenerator<AgentServerMessage, Uint8Array | null, void> {
  if (!params.session) {
    logger.warn({ partName }, '[PROTOCOL] cannot fetch request-context blob without a session')
    return null
  }

  const requestId = params.allocateBlobId()
  yield kvGetBlob(requestId, params.blobId)
  const msg = yield* waitForMessageMatchingWithHeartbeat(
    params.session,
    (message) => {
      const kv = message.kvClientMessage as Record<string, unknown> | undefined
      if (!kv?.getBlobResult)
        return false
      const id = kv.id
      return id === undefined || id === requestId
    },
    BLOB_FETCH_TIMEOUT_MS,
  )
  if (!msg) {
    logger.warn({ requestId, partName }, '[PROTOCOL] request-context blob fetch timed out')
    return null
  }
  const blobData = extractBlobData(msg)
  if (!blobData) {
    logger.warn({ requestId, partName }, '[PROTOCOL] request-context blob fetch returned no data')
    return null
  }
  return blobData
}

export async function* fetchRulesPart(params: FetchPartParams): AsyncGenerator<AgentServerMessage, FetchedRulesPart | null, void> {
  const blobData = yield* fetchPartBytes(params, 'rules')
  if (!blobData) return null
  try {
    const part = fromBinary(RequestContextRulesPartSchema, blobData)
    const result = {
      rules: part.rules as unknown as Array<Record<string, unknown>>,
      nonFileRules: part.nonFileRules as unknown as Array<Record<string, unknown>>,
      ...(part.cloudRule !== undefined ? { cloudRule: part.cloudRule } : {}),
    }
    logger.info({ bytes: blobData.length, rules: result.rules.length, nonFileRules: result.nonFileRules.length, hasCloudRule: result.cloudRule !== undefined },
      '[PROTOCOL] rules blob decoded')
    return result
  }
  catch (error) {
    logger.warn({ error: (error as Error).message, bytes: blobData.length }, '[PROTOCOL] failed to decode RequestContextRulesPart')
    return null
  }
}

export async function* fetchSkillsPart(params: FetchPartParams): AsyncGenerator<AgentServerMessage, FetchedSkillsPart | null, void> {
  const blobData = yield* fetchPartBytes(params, 'skills')
  if (!blobData) return null
  try {
    const part = fromBinary(RequestContextSkillsPartSchema, blobData)
    const result = {
      agentSkills: part.agentSkills as unknown as Array<Record<string, unknown>>,
      ...(part.skillOptions ? { skillOptions: part.skillOptions as unknown as Record<string, unknown> } : {}),
    }
    logger.info({ bytes: blobData.length, skills: result.agentSkills.length, hasSkillOptions: !!result.skillOptions },
      '[PROTOCOL] skills blob decoded')
    return result
  }
  catch (error) {
    logger.warn({ error: (error as Error).message, bytes: blobData.length }, '[PROTOCOL] failed to decode RequestContextSkillsPart')
    return null
  }
}

export async function* fetchSubagentsPart(params: FetchPartParams): AsyncGenerator<AgentServerMessage, FetchedSubagentsPart | null, void> {
  const blobData = yield* fetchPartBytes(params, 'subagents')
  if (!blobData) return null
  try {
    const part = fromBinary(RequestContextSubagentsPartSchema, blobData)
    const result = { customSubagents: part.customSubagents as unknown as Array<Record<string, unknown>> }
    logger.info({ bytes: blobData.length, subagents: result.customSubagents.length }, '[PROTOCOL] subagents blob decoded')
    return result
  }
  catch (error) {
    logger.warn({ error: (error as Error).message, bytes: blobData.length }, '[PROTOCOL] failed to decode RequestContextSubagentsPart')
    return null
  }
}

export async function* fetchMcpsPart(params: FetchPartParams): AsyncGenerator<AgentServerMessage, FetchedMcpsPart | null, void> {
  const blobData = yield* fetchPartBytes(params, 'mcps')
  if (!blobData) return null
  try {
    const part = fromBinary(RequestContextMcpsPartSchema, blobData)
    const tools = part.tools as unknown as Array<Record<string, unknown>>
    logger.info({
      bytes: blobData.length,
      toolCount: tools.length,
      instructionCount: part.mcpInstructions.length,
      hasFsOptions: !!part.mcpFileSystemOptions,
      hasMetaToolOptions: !!part.mcpMetaToolOptions,
    }, '[PROTOCOL] mcps blob decoded')
    return {
      tools,
      mcpInstructions: part.mcpInstructions as unknown as Array<Record<string, unknown>>,
      mcpFileSystemOptions: part.mcpFileSystemOptions as unknown as Record<string, unknown> | undefined,
      mcpMetaToolOptions: part.mcpMetaToolOptions as unknown as Record<string, unknown> | undefined,
    }
  }
  catch (error) {
    logger.warn({ error: (error as Error).message, bytes: blobData.length }, '[PROTOCOL] failed to decode RequestContextMcpsPart')
    return null
  }
}

export function applyRulesPart(parsed: ParsedRunRequest, part: FetchedRulesPart): void {
  applyRuleContext({
    parsed,
    rules: part.rules,
    nonFileRules: part.nonFileRules,
    cloudRule: part.cloudRule,
    preserveExistingUserRules: true,
  })
  logger.info({ alwaysRules: parsed.alwaysRules.length, requestableRules: parsed.projectRules.length, userRules: parsed.userRules.length },
    '[PROTOCOL] Rule context restored from rules blob')
}

export function applySkillsPart(parsed: ParsedRunRequest, part: FetchedSkillsPart): void {
  parsed.agentSkills = mergeAgentSkills(parsed.agentSkills, part.agentSkills.map(normalizeAgentSkill))
  if (part.skillOptions)
    parsed.skillOptions = part.skillOptions
  logger.info({ agentSkills: parsed.agentSkills.length, hasSkillOptions: !!parsed.skillOptions },
    '[PROTOCOL] Skill context restored from skills blob')
}

export function applySubagentsPart(parsed: ParsedRunRequest, part: FetchedSubagentsPart): void {
  const byName = new Map(parsed.customSubagents.map(subagent => [subagent.name, subagent]))
  for (const raw of part.customSubagents) {
    const subagent = normalizeCustomSubagent(raw)
    if (subagent.name)
      byName.set(subagent.name, subagent)
  }
  parsed.customSubagents = [...byName.values()]
  logger.info({ customSubagents: parsed.customSubagents.length }, '[PROTOCOL] Subagent context restored from subagents blob')
}

/**
 * Integrate the retrieved mcps Part into ParsedRunRequest.

 *
 * Reuse the same set of normalization logic of parseRunRequest (tool name cleaning / inputSchema normalization /

 * serverIdentifier parsing) to avoid inconsistent tool tables produced by the two paths.

 */
export function applyMcpsPart(parsed: ParsedRunRequest, part: FetchedMcpsPart): void {
  // mcpServers/mcpBasePath — from mcp_file_system_options

  const fsOpts = part.mcpFileSystemOptions
  const descriptors = (fsOpts?.mcpDescriptors as Array<Record<string, unknown>> | undefined) ?? []
  if (descriptors.length > 0) {
    parsed.mcpServers = descriptors.map(d => ({
      serverName: (d.serverName as string) ?? '',
      serverIdentifier: (d.serverIdentifier as string) ?? '',
      folderPath: (d.folderPath as string) ?? '',
      serverUseInstructions: (d.serverUseInstructions as string) ?? '',
    }))
    const basePath = (fsOpts?.workspaceProjectDir as string) ?? ''
    if (basePath)
      parsed.mcpBasePath = `${basePath}/mcps`
  }

  // mcpInstructions
  if (part.mcpInstructions.length > 0) {
    parsed.mcpInstructions = part.mcpInstructions.map(m => ({
      serverName: (m.serverName as string) ?? '',
      instructions: (m.instructions as string) ?? '',
      serverIdentifier: (m.serverIdentifier as string) ?? '',
    }))
  }

  // mcp_meta_tool_options under ref_only only exist in mcps blob, not in dynamic_context.

  // Missing it will misjudge this round as legacy_flat, thus neither injecting the namespace directory nor exposing meta tools.

  const recoveredMetaTool = parseMcpMetaToolOptions(part.mcpMetaToolOptions)
  if (recoveredMetaTool)
    parsed.mcpMetaTool = recoveredMetaTool

  // serverName → serverIdentifier inverse lookup table (isomorphic to parseRunRequest). meta descriptor

  // Also an authoritative source, especially when mcpFileSystemOptions is not enabled and you cannot rely solely on fs descriptors.

  const serverIdentifierByName = new Map<string, string>()
  for (const src of [...parsed.mcpServers, ...parsed.mcpInstructions, ...(parsed.mcpMetaTool?.descriptors ?? [])]) {
    if (src.serverName && src.serverIdentifier && !serverIdentifierByName.has(src.serverName))
      serverIdentifierByName.set(src.serverName, src.serverIdentifier)
  }

  // mcpTools: First restore the complete/whitelist tools, and then complete the routing entries from the slim meta descriptor.

  // Even if the latter does not have a schema, it still has the serverIdentifier + toolName required by CallDynamicTool.

  const seenNames = new Set<string>()
  parsed.mcpTools = part.tools.map((t) => {
    const rawName = (t.name as string) ?? ''
    const normalizedName = normalizeMcpToolName(rawName, seenNames)
    seenNames.add(normalizedName)
    const providerIdentifier = (t.providerIdentifier as string) ?? ''
    const toolName = (t.toolName as string) ?? ''
    return {
      name: normalizedName,
      description: (t.description as string) ?? '',
      inputSchema: normalizeMcpInputSchema(t.inputSchema, t.inputSchemaJson),
      providerIdentifier,
      toolName,
      serverIdentifier: resolveMcpServerIdentifier(rawName, toolName, providerIdentifier, serverIdentifierByName),
    }
  })

  const routed = new Set(parsed.mcpTools.map(t => `${t.serverIdentifier}\u0000${t.toolName}`))
  for (const descriptor of parsed.mcpMetaTool?.descriptors ?? []) {
    for (const tool of descriptor.tools) {
      const routeKey = `${descriptor.serverIdentifier}\u0000${tool.toolName}`
      if (routed.has(routeKey))
        continue
      routed.add(routeKey)
      const rawName = descriptor.serverIdentifier
        ? `${descriptor.serverIdentifier}-${tool.toolName}`
        : tool.toolName
      const name = normalizeMcpToolName(rawName, seenNames)
      seenNames.add(name)
      parsed.mcpTools.push({
        name,
        description: tool.description ?? '',
        inputSchema: normalizeMcpInputSchema(tool.inputSchema, tool.inputSchemaJson),
        providerIdentifier: descriptor.serverName,
        toolName: tool.toolName,
        serverIdentifier: descriptor.serverIdentifier,
      })
    }
  }

  logger.info({
    mcpTools: parsed.mcpTools.length,
    mcpServers: parsed.mcpServers.length,
    mcpInstructions: parsed.mcpInstructions.length,
    mcpMetaToolEnabled: parsed.mcpMetaTool?.enabled === true,
    namespaces: parsed.mcpMetaTool?.descriptors.map(d => ({
      name: d.serverIdentifier,
      tools: d.tools.length,
    })) ?? [],
  }, '[PROTOCOL] MCP context restored from mcps blob')
}

export { bytesEqual }

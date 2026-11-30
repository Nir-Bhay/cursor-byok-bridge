import type { IdeFile, ParsedCursorRule, ParsedRunRequest } from './types'
import { listKnowledgeItems } from '../../../config/knowledgeBaseStore'
import { resolveRequestedModelId } from '../../models/requestedModelId'
import { logger } from '../../../logger'
import { emptyParsed, toBytes } from './shared'
import {
  categorizeCursorRules,
  isSkillPath,
  mergeAgentSkills,
  normalizeAgentSkill,
  normalizeCursorRule,
  normalizeCustomSubagent,
} from '../contextCatalog'

type ParsedBackgroundTaskCompletion = {
  taskId: string
  kind: string
  status: string
  title: string
  detail?: string
  outputPath?: string
  threadId?: string
}

function normalizeBackgroundTaskKind(value: unknown): string {
  if (typeof value === 'number') {
    if (value === 1) return 'shell'
    if (value === 2) return 'subagent'
  }
  const text = String(value ?? '').toLowerCase()
  if (text.includes('shell')) return 'shell'
  if (text.includes('subagent')) return 'subagent'
  return 'unspecified'
}

function normalizeBackgroundTaskStatus(value: unknown): string {
  if (typeof value === 'number') {
    if (value === 1) return 'success'
    if (value === 2) return 'error'
    if (value === 3) return 'aborted'
  }
  const text = String(value ?? '').toLowerCase()
  if (text.includes('success')) return 'success'
  if (text.includes('error')) return 'error'
  if (text.includes('abort')) return 'aborted'
  return text || 'unspecified'
}

function parseBackgroundTaskCompletions(action: Record<string, unknown> | undefined): ParsedBackgroundTaskCompletion[] {
  const backgroundAction = action?.backgroundTaskCompletionAction as Record<string, unknown> | undefined
  const completions = (backgroundAction?.completions as Array<Record<string, unknown>> | undefined) ?? []
  return completions.map(c => ({
    taskId: String(c.taskId ?? ''),
    kind: normalizeBackgroundTaskKind(c.kind),
    status: normalizeBackgroundTaskStatus(c.status),
    title: String(c.title ?? ''),
    ...(typeof c.detail === 'string' ? { detail: c.detail } : {}),
    ...(typeof c.outputPath === 'string' ? { outputPath: c.outputPath } : {}),
    ...(typeof c.threadId === 'string' ? { threadId: c.threadId } : {}),
  }))
}

function formatBackgroundTaskCompletionMessage(completions: ParsedBackgroundTaskCompletion[]): string {
  const blocks = completions.map((c, index) => {
    const lines = [
      `kind: ${c.kind}`,
      c.taskId ? `task_id: ${c.taskId}` : undefined,
      `status: ${c.status}`,
      c.title ? `title: ${c.title}` : undefined,
      c.outputPath ? `output_path: ${c.outputPath}` : undefined,
      c.threadId ? `thread_id: ${c.threadId}` : undefined,
      'response:',
      '<response>',
      c.detail?.trim() || 'No output',
      '</response>',
    ].filter((line): line is string => line !== undefined)
    return completions.length > 1 ? `task_completion_${index + 1}:\n${lines.join('\n')}` : lines.join('\n')
  })

  return `<system_reminder>
Do not reiterate or repeat the contents of this agent notification to the user unless asked to do so.

Follow your instructions for Handling subagent notifications.
</system_reminder>

<agent_notification>
${blocks.join('\n\n')}
</agent_notification>`
}

/** Parse runRequest protobuf → ParsedRunRequest */

export function parseRunRequest(msg: Record<string, unknown>): ParsedRunRequest {
  const runRequest = msg.runRequest as Record<string, unknown> | undefined
  if (!runRequest) {
    return emptyParsed()
  }

  const action = runRequest.action as Record<string, unknown> | undefined

  const resumeAction = action?.resumeAction as Record<string, unknown> | undefined
  const isResume = !!resumeAction
  const isSummarize = !!action?.summarizeAction
  const backgroundTaskCompletions = parseBackgroundTaskCompletions(action)
  const isBackgroundTaskCompletion = backgroundTaskCompletions.length > 0
  // Subagent determination: subagentTypeName is set by the client when creating subagent RunSSE

  // conversationGroupId is discarded by proto after toJson() (non-schema field)

  const subagentTypeName = runRequest.subagentTypeName as string | undefined
  const isSubagent = typeof subagentTypeName === 'string' && subagentTypeName.length > 0

  if (isBackgroundTaskCompletion) {
    logger.info({
      count: backgroundTaskCompletions.length,
      completions: backgroundTaskCompletions.map(c => ({
        taskId: c.taskId, kind: c.kind, status: c.status, detailLen: c.detail?.length ?? 0,
      })),
    }, '[AGENT] backgroundTaskCompletion parsed');
  }

  logger.debug({
    actionKeys: action ? Object.keys(action) : [],
    isSummarize, isResume, isSubagent, isBackgroundTaskCompletion,
    backgroundTaskCompletionCount: backgroundTaskCompletions.length,
    runRequestTopKeys: Object.keys(runRequest).filter(k => !['conversationState', 'action', 'modelDetails', 'mcpTools'].includes(k)),
  }, '[AGENT] action diagnosis')

  // executePlanAction: Triggered by the Build button (executed after Plan confirmation)

  // Proto: ExecutePlanAction { request_context, plan, plan_file_uri, plan_file_content, execution_mode }
  const executePlanAction = action?.executePlanAction as Record<string, unknown> | undefined
  const isExecutePlan = !!executePlanAction

  const userAction = action?.userMessageAction as Record<string, unknown> | undefined
  const cancelAction = action?.cancelAction as Record<string, unknown> | undefined
  const userMessage = userAction?.userMessage as Record<string, unknown> | undefined

  // InterruptedPendingToolCallResolutions — shell/task results that were completed when the user interrupted

  // From userMessageAction (resend after resume) or cancelAction (included when interrupting)

  const interruptedResolutionsRaw = (
    userAction?.interruptedPendingToolCallResolutions
    ?? cancelAction?.interruptedPendingToolCallResolutions
  ) as Record<string, unknown> | undefined
  const interruptedResolutions: Array<{ toolCallId: string, shellResult?: Record<string, unknown>, taskResult?: Record<string, unknown> }> = (() => {
    const raw = interruptedResolutionsRaw?.resolutions
    if (!Array.isArray(raw))
      return []
    return raw.map((r: any) => ({
      toolCallId: typeof r.toolCallId === 'string' ? r.toolCallId : '',
      shellResult: r.resolution?.case === 'shellResult' ? r.resolution.value : r.shellResult,
      taskResult: r.resolution?.case === 'taskResult' ? r.resolution.value : r.taskResult,
    })).filter(r => r.toolCallId.length > 0)
  })()
  if (interruptedResolutions.length > 0) {
    logger.info({ count: interruptedResolutions.length, ids: interruptedResolutions.map(r => r.toolCallId) },
      '[AGENT] interrupted pending tool call resolutions received')
  }
  // requestContext: userMessageAction / resumeAction / executePlanAction may all have one copy.

  // Each round of multiple rounds of dialogue will be re-pushed, and it cannot be assumed that loading once in the first round is enough.

  //
  // Cursor 3.13+ introduces requestContextParts shard delivery (agent-client/request-context-blob.ts).

  // The three modes are issued by Statsig `nal_request_context_blob_transport_config`:

  //   legacy → requestContext inline, no parts

  //   dual → requestContext inline + parts (doublewrite)

  //   ref_only → set requestContext to undefined and only send parts

  //
  // The client splitting function (workbench GM_) under ref_only cuts the requestContext into 5 parts:

  //   rules / skills / subagents / mcps four groups of blobs (only blobId is left),

  //   The remaining fields (env, various switches, fileContents, projectLayouts...) remain in parts.dynamic_context as they are.

  // Therefore, dynamic_context is used here to save all the context except those 9 fields.

  // Note: The MCP tool table is in the mcps blob and needs to be retrieved separately, see the mcpTools section.

  // Hierarchy points: request_context_parts hangs on **ConversationAction** (field 17),

  // Parallel to user_message_action and other oneof branches - request_context is only in

  // UserMessageAction internal (field 2). The two levels are different and can easily be confused.

  //
  //   message ConversationAction {
  //     oneof action { user_message_action = 1; resume_action = 2; ... }
  //     optional RequestContextPartReferences request_context_parts = 17;
  //   }
  //
  // Previously taken from userAction/resumeAction, it is always undefined, ref_only compensation

  // Never took effect: actionKeys in the actual test log are clearly ["userMessageAction", "requestContextParts"]

  // The two are parallel, and the mcpMode in the same round degenerates to legacy_flat, routingTableSize=0.

  // Keep the old path as a backup in case some action variant actually puts it inside.

  const requestContextParts = (action?.requestContextParts
    ?? userAction?.requestContextParts
    ?? resumeAction?.requestContextParts
    ?? executePlanAction?.requestContextParts) as Record<string, unknown> | undefined
  const inlineRequestContext = (userAction?.requestContext
    ?? resumeAction?.requestContext
    ?? executePlanAction?.requestContext) as Record<string, unknown> | undefined
  const requestContext = inlineRequestContext
    ?? (requestContextParts?.dynamicContext as Record<string, unknown> | undefined)

  if (requestContextParts) {
    logger.debug({
      transportMode: inlineRequestContext ? 'dual' : 'ref_only',
      hasDynamicContext: !!requestContextParts.dynamicContext,
      mcpsByteLength: requestContextParts.mcpsByteLength ?? 0,
      rulesByteLength: requestContextParts.rulesByteLength ?? 0,
      skillsByteLength: requestContextParts.skillsByteLength ?? 0,
      subagentsByteLength: requestContextParts.subagentsByteLength ?? 0,
    }, '[PROTOCOL] requestContext delivered via blob parts')
  }
  const modelDetails = runRequest.modelDetails as Record<string, unknown> | undefined
  const requestedModel = runRequest.requestedModel as Record<string, unknown> | undefined

  // Management: Record the model-related fields sent by the client, and locate the root cause of the empty modelId

  logger.debug({
    'modelDetails.modelId': modelDetails?.modelId,
    'modelDetails.displayModelId': modelDetails?.displayModelId,
    'requestedModel.modelId': requestedModel?.modelId,
    hasModelDetails: !!modelDetails,
    hasRequestedModel: !!requestedModel,
    modelDetailsKeys: modelDetails ? Object.keys(modelDetails) : [],
    requestedModelKeys: requestedModel ? Object.keys(requestedModel) : [],
  }, '[AGENT] model field diagnosis')
  const conversationState = runRequest.conversationState as Record<string, unknown> | undefined
  const prependUserMessagesRaw = (
    (userAction?.prependUserMessages as Array<Record<string, unknown>> | undefined)
    ?? (runRequest.prependUserMessages as Array<Record<string, unknown>> | undefined)
    ?? []
  )

  // Debug: log conversationState — Determine whether the client has returned the complete state

  //
  // Two common forms:

  //  1. rpmLen > 0: The client brings back the history in the checkpoint roundtrip, and the server uses it directly

  //  2. csKeys=[]: The client sends an empty signal → resets the signal after a new session or revert,

  //                  Later, agentOrchestrator will detect whether sqlite checkpoint exists:

  //                    - exists → clear (revert signal)

  //                    - Does not exist → first new session, maintain empty state and rebuild

  //  See analysis/checkpoint-revert-protocol.md for details

  const csKeys = conversationState ? Object.keys(conversationState) : []
  const rpmLen = (conversationState?.rootPromptMessagesJson as unknown[])?.length ?? 0
  const csMode = conversationState?.mode as string | undefined
  logger.debug({
    csKeys,
    rpmLen,
    csMode,
    turnsLen: (conversationState?.turns as unknown[])?.length ?? 0,
    csEmpty: csKeys.length === 0,
  }, rpmLen > 0
    ? '[SESSION] <<< CS RECV: client sent history (checkpoint roundtrip OK)'
    : '[SESSION] <<< CS RECV: empty (new session or revert; sqlite will be cleared if stale)',
  )

  // Extract images attached to user messages

  // Cursor client toJson() followed by oneof flattened to top-level fields:

  //   { blobIdWithData: { blobId: "base64", data: "base64" } } — The most common, with inline data

  //   { data: "base64" } — Pure inline data

  //   { blobId: "base64" } — Pure reference (no data, not supported yet)

  // protobuf-es native oneof form: { dataOrBlobId: { case, value } } — also compatible

  const selectedContext = userMessage?.selectedContext as Record<string, unknown> | undefined
  const selectedImagesRaw = (selectedContext?.selectedImages as Array<Record<string, unknown>> | undefined) ?? []
  const selectedImages: Array<{ mimeType: string, data: string }> = []
  for (const img of selectedImagesRaw) {
    const mimeType = (img.mimeType as string) ?? 'image/png'
    let imageBase64 = ''

    // Form 1: JSON flattening — blobIdWithData top-level field (Cursor actual sending format)

    const blobIdWithData = img.blobIdWithData as Record<string, unknown> | undefined
    if (blobIdWithData?.data) {
      const raw = blobIdWithData.data
      imageBase64 = raw instanceof Uint8Array ? Buffer.from(raw).toString('base64') : String(raw)
    }

    // Form 2: JSON flattening — data top-level field

    if (!imageBase64 && img.data && img.data !== img.blobIdWithData) {
      const raw = img.data
      imageBase64 = raw instanceof Uint8Array ? Buffer.from(raw).toString('base64') : String(raw)
    }

    // Form 3: protobuf-es oneof — dataOrBlobId = { case, value }

    if (!imageBase64) {
      const dataOrBlobId = img.dataOrBlobId as { case?: string, value?: unknown } | undefined
      if (dataOrBlobId?.case === 'data' && dataOrBlobId.value) {
        imageBase64 = Buffer.from(dataOrBlobId.value as Uint8Array).toString('base64')
      }
      else if (dataOrBlobId?.case === 'blobIdWithData') {
        const nested = dataOrBlobId.value as Record<string, unknown>
        if (nested.data) {
          imageBase64 = Buffer.from(nested.data as Uint8Array).toString('base64')
        }
      }
    }

    if (imageBase64) {
      selectedImages.push({ mimeType, data: imageBase64 })
    }
    else {
      logger.warn({ uuid: img.uuid, keys: Object.keys(img) }, '[SESSION] skipping image: no inline data available')
    }
  }
  if (selectedImages.length > 0) {
    logger.info({ count: selectedImages.length, mimeTypes: selectedImages.map(i => i.mimeType) }, '[SESSION] extracted user images')
  }

  const env = requestContext?.env as Record<string, unknown> | undefined
  const rules = (requestContext?.rules as Array<Record<string, unknown>> | undefined) ?? []
  const nonFileRules = (requestContext?.nonFileRules as Array<Record<string, unknown>> | undefined) ?? []
  const disabledTeamRules = (requestContext?.disabledTeamRules as string[] | undefined) ?? []
  const tools = (requestContext?.tools as Array<Record<string, unknown>> | undefined) ?? []
  const categorizedRules = categorizeCursorRules({
    rules,
    nonFileRules,
    disabledTeamRules,
    workspacePaths: (env?.workspacePaths as string[] | undefined) ?? [],
  })
  const userRules = [...categorizedRules.userRules]
  const alwaysRules = categorizedRules.alwaysRules
  const projectRules = categorizedRules.requestableRules
  const cursorRules = categorizedRules.cursorRules

  if (cursorRules.length > 0) {
    logger.debug({
      count: cursorRules.length,
      always: alwaysRules.length,
      requestable: projectRules.length,
      user: categorizedRules.userRules.length,
      skillsFromRules: categorizedRules.skills.length,
      samples: cursorRules.slice(0, 5).map(rule => ({
        kind: rule.kind,
        source: rule.source,
        fullPath: rule.fullPath,
        globs: rule.globs,
        contentPreview: rule.content.slice(0, 60),
      })),
    }, '[AGENT] rules classified')
  }

  // Incorporate local KnowledgeBase items (Cursor settings page "User Rules").

  // The official client does not stuff these into requestContext.rules, but relies on the official server

  // Read the knowledgeBase from the user account side and inject the system prompt by yourself. BYOK in

  // The same behavior is replicated here - reading the local knowledge-base.json and merging it into userRules.

  //
  // Deduplication strategy: Determine duplication based on content to prevent users from filling in the settings page and writing rules with the same name under .cursor/rules, resulting in duplicates.

  try {
    const kbItems = listKnowledgeItems()
    if (kbItems.length > 0) {
      const existing = new Set([
        ...userRules.map(rule => rule.trim()),
        ...alwaysRules.map(rule => rule.content.trim()),
      ])
      let injected = 0
      for (const it of kbItems) {
        const body = (it.knowledge ?? '').trim()
        if (!body || existing.has(body))
          continue
        userRules.push(it.knowledge)
        existing.add(body)
        injected++
      }
      if (injected > 0) {
        logger.debug({ injected, total: kbItems.length }, '[AGENT] knowledge-base items injected into userRules')
      }
    }
  }
  catch (err) {
    logger.warn({ error: (err as Error).message }, '[AGENT] knowledge-base injection failed (continuing)')
  }

  const agentSkillsField = (requestContext?.agentSkills as Array<Record<string, unknown>> | undefined) ?? []
  const agentSkills = mergeAgentSkills(
    categorizedRules.skills,
    agentSkillsField.map(normalizeAgentSkill),
  )
  const customSubagents = ((requestContext?.customSubagents as Array<Record<string, unknown>> | undefined) ?? [])
    .map(normalizeCustomSubagent)
    .filter(subagent => subagent.name.length > 0)

  logger.debug({
    userRulesCount: userRules.length,
    alwaysRulesCount: alwaysRules.length,
    requestableRulesCount: projectRules.length,
    agentSkillsCount: agentSkills.length,
    customSubagentsCount: customSubagents.length,
  }, '[AGENT] request context catalogs parsed')

  // MCP server configuration

  // Official client double-write: AgentRunRequest.mcp_file_system_options (proto field 6) and

  // requestContext.mcp_file_system_options (field 23) The contents are equivalent, the latter takes precedence, and the former takes full advantage.

  const mcpFsOpts = (requestContext?.mcpFileSystemOptions
    ?? runRequest.mcpFileSystemOptions) as Record<string, unknown> | undefined
  const mcpDescriptors = (mcpFsOpts?.mcpDescriptors as Array<Record<string, unknown>> | undefined) ?? []
  const mcpBasePath = (mcpFsOpts?.workspaceProjectDir as string) ?? ''

  const mcpServers = mcpDescriptors.map(d => ({
    serverName: (d.serverName as string) ?? '',
    serverIdentifier: (d.serverIdentifier as string) ?? '',
    folderPath: (d.folderPath as string) ?? '',
    serverUseInstructions: (d.serverUseInstructions as string) ?? '',
  }))

  // MCP Tools - Official duplication: AgentRunRequest.mcp_tools.mcp_tools[] (field 4) and

  // requestContext.tools[] (field 7) has consistent content; merge and remove duplicates (by name).

  const topLevelMcpToolsBag = runRequest.mcpTools as Record<string, unknown> | undefined
  const topLevelMcpTools = (topLevelMcpToolsBag?.mcpTools as Array<Record<string, unknown>> | undefined) ?? []
  const mergedToolsByName = new Map<string, Record<string, unknown>>()
  for (const t of tools) {
    const name = (t.name as string) ?? ''
    if (name)
      mergedToolsByName.set(name, t)
  }
  // MCP meta-tool mode (requestContext.mcp_meta_tool_options, proto field 26)

  //
  // Cursor 3.9+ was introduced and controlled by feature gate. After turning it on, the client will no longer use third-party MCP tools.

  // Insert flat tools[], instead only issue a "directory" (descriptor), and let LLM use GetMcpTools

  // Pull complete definitions on demand - contextual economics: install a few servers and get hundreds of tools, all preloaded

  // Tens of thousands of tokens will be consumed, and only a few of them are usually used in a session.

  //
  // Client construction logic (workbench ZOg, line 597380):

  //   n = mcpMetaToolEnabled && mcpMetaToolSlimDescriptorsEnabled
  //   if (!n || DRu.has(serverIdentifier)) → Flatten tools[]

  //   DRu = {"cursor-dev-control", "cursor-ide-browser"} ← Only two servers of our own

  //
  //   Tools in descriptor are trimmed in slim mode (YOg, line 597370):

  //     Reserved toolName + annotations(title/readOnlyHint/destructiveHint/

  //          idempotentHint/openWorldHint)
  //     Cut off description + inputSchema

  //   The annotations are retained because the approval decision (read-only or automatic release) must be made before the call.

  //
  // Key: Although slim descriptor lacks schema, **the fields required for routing are complete**

  //   serverIdentifier + serverName + toolName → sufficient to construct McpArgs,

  // Therefore, the tool table (for routing) can be directly constructed by the descriptor, and only the schema for LLM needs to be pulled on demand.

  const mcpMetaTool = parseMcpMetaToolOptions(requestContext?.mcpMetaToolOptions)

  // When meta-tool is turned on, the tools in the descriptor are added to the merge table to ensure that CallMcpTool can be routed.

  // Those already in the flat table (whitelist server) are not overwritten to avoid losing their complete description/inputSchema.

  if (mcpMetaTool) {
    for (const d of mcpMetaTool.descriptors) {
      for (const dt of d.tools) {
        // Naming of the flat table on the replica client: `${serverIdentifier}-${toolName}` (ZOg)

        const flatName = d.serverIdentifier ? `${d.serverIdentifier}-${dt.toolName}` : dt.toolName
        if (mergedToolsByName.has(flatName))
          continue
        mergedToolsByName.set(flatName, {
          name: flatName,
          providerIdentifier: d.serverName,
          toolName: dt.toolName,
          description: dt.description ?? '',
          inputSchema: dt.inputSchema,
          inputSchemaJson: dt.inputSchemaJson,
          annotationsJson: dt.annotationsJson,
        })
      }
    }
  }

  for (const t of topLevelMcpTools) {
    const name = (t.name as string) ?? ''
    if (name && !mergedToolsByName.has(name))
      mergedToolsByName.set(name, t)
  }
  const mergedMcpTools = Array.from(mergedToolsByName.values())

  // MCP usage instructions (requestContext.mcp_instructions, proto field 14)

  const mcpInstructionsRaw = (requestContext?.mcpInstructions as Array<Record<string, unknown>> | undefined) ?? []
  const mcpInstructions = mcpInstructionsRaw.map(m => ({
    serverName: (m.serverName as string) ?? '',
    instructions: (m.instructions as string) ?? '',
    serverIdentifier: (m.serverIdentifier as string) ?? '',
  }))

  // serverName → serverIdentifier reverse lookup table.

  // McpToolDefinition only has provider_identifier(= serverName), no server_identifier;

  // The latter comes from McpDescriptor / McpInstructions and is used as the source of resolveMcpServerIdentifier.

  const serverIdentifierByName = new Map<string, string>()
  for (const src of [...mcpServers, ...mcpInstructions]) {
    if (src.serverName && src.serverIdentifier && !serverIdentifierByName.has(src.serverName))
      serverIdentifierByName.set(src.serverName, src.serverIdentifier)
  }

  // IDE state (selectedContext.invocation_context.ide_state)

  const invocationContext = selectedContext?.invocationContext as Record<string, unknown> | undefined
  const ideStateRaw = invocationContext?.ideState as Record<string, unknown> | undefined
  const mapIdeFiles = (raw: Array<Record<string, unknown>> | undefined): IdeFile[] => {
    if (!raw)
      return []
    return raw.map((f) => {
      const cursor = f.cursorPosition as Record<string, unknown> | undefined
      return {
        path: (f.path as string) ?? '',
        relativePath: f.relativePath as string | undefined,
        totalLines: Number(f.totalLines) || 0,
        activeCommand: f.activeCommand as string | undefined,
        cursorLine: cursor?.line !== undefined ? Number(cursor.line) : undefined,
        cursorText: cursor?.text as string | undefined,
      }
    })
  }
  const ideState = ideStateRaw
    ? {
        visibleFiles: mapIdeFiles(ideStateRaw.visibleFiles as Array<Record<string, unknown>> | undefined),
        recentlyViewedFiles: mapIdeFiles(ideStateRaw.recentlyViewedFiles as Array<Record<string, unknown>> | undefined),
      }
    : undefined

  // Documentations (selectedContext.documentations) — only contains docId + name, the text needs to be filled in by the client later

  const documentationsRaw = (selectedContext?.documentations as Array<Record<string, unknown>> | undefined) ?? []
  const documentations = documentationsRaw.map(d => ({
    docId: (d.docId as string) ?? '',
    name: (d.name as string) ?? '',
  }))

  // Cursor Commands (selectedContext.cursor_commands) — User-triggered /commands

  const cursorCommandsRaw = (selectedContext?.cursorCommands as Array<Record<string, unknown>> | undefined) ?? []
  const cursorCommands = cursorCommandsRaw.map(c => ({
    name: (c.name as string) ?? '',
    content: (c.content as string) ?? '',
  }))

  // Skill/Rule manually @ by the user. Skill must retain the complete content, and the official will directly inline it;

  // The outer layer of SelectedCursorRule is { rule: CursorRule }.

  const selectedSkillsRaw = (selectedContext?.selectedSkills as Array<Record<string, unknown>> | undefined) ?? []
  const selectedRuleRecords = ((selectedContext?.cursorRules as Array<Record<string, unknown>> | undefined) ?? [])
    .map(item => item.rule && typeof item.rule === 'object'
      ? normalizeCursorRule(item.rule as Record<string, unknown>)
      : null)
    .filter((rule): rule is ParsedCursorRule => rule !== null && rule.content.length > 0)
  const selectedSkills = selectedSkillsRaw
    .map(normalizeAgentSkill)
    .filter(skill => skill.fullPath.length > 0 || skill.content.length > 0)
  // The old client puts the manual Skill in selectedContext.cursor_rules; when the new field has a value,

  // selected_skills is authoritative to prevent the same Skill from being injected as Rule and Skill at the same time.

  if (selectedSkillsRaw.length === 0) {
    selectedSkills.push(...selectedRuleRecords
      .filter(rule => isSkillPath(rule.fullPath))
      .map(rule => normalizeAgentSkill({
        ...rule.raw,
        fullPath: rule.fullPath,
        content: rule.content,
      })))
  }
  const selectedCursorRules = selectedSkillsRaw.length > 0
    ? selectedRuleRecords
    : selectedRuleRecords.filter(rule => !isSkillPath(rule.fullPath))

  // ── SelectedContext extension field (client has gathered, server injected LLM) ──

  //
  // Note: 5 git fields (gitDiff / gitDiffFromBranchToMain / gitCommits /

  //   gitPrDiffSelections / selectedPullRequests) has been deliberately skipped — official

  //   StreamDiffReview / SummarizeWithReferences Dedicated backend pipeline,

  //   BYOK directly injecting raw data will explode the context or be invalid. Let LLM actively use Shell instead

  //   tool check git (consistent with Claude Code's tool-first philosophy).


  // codeSelections (field 5) — User selects code, Range uses agent.v1.Range (start/end

  // Both are Position{line,column}). After JSON is flattened, the range.start.line / start.column paths are consistent.

  const codeSelectionsRaw = (selectedContext?.codeSelections as Array<Record<string, unknown>> | undefined) ?? []
  const codeSelections = codeSelectionsRaw.map((cs) => {
    const range = cs.range as Record<string, unknown> | undefined
    const start = range?.start as Record<string, unknown> | undefined
    const end = range?.end as Record<string, unknown> | undefined
    return {
      content: (cs.content as string) ?? '',
      path: (cs.path as string) ?? '',
      relativePath: cs.relativePath as string | undefined,
      range: range
        ? {
            startLine: Number(start?.line ?? 0),
            startCol: Number(start?.column ?? 0),
            endLine: Number(end?.line ?? 0),
            endCol: Number(end?.column ?? 0),
          }
        : undefined,
    }
  }).filter(cs => cs.content.length > 0)

  // terminalSelections (field 7) — User box selection terminal output, the structure is the same as codeSelections + title

  const terminalSelectionsRaw = (selectedContext?.terminalSelections as Array<Record<string, unknown>> | undefined) ?? []
  const terminalSelections = terminalSelectionsRaw.map((ts) => {
    const range = ts.range as Record<string, unknown> | undefined
    const start = range?.start as Record<string, unknown> | undefined
    const end = range?.end as Record<string, unknown> | undefined
    return {
      content: (ts.content as string) ?? '',
      title: ts.title as string | undefined,
      path: ts.path as string | undefined,
      range: range
        ? {
            startLine: Number(start?.line ?? 0),
            startCol: Number(start?.column ?? 0),
            endLine: Number(end?.line ?? 0),
            endCol: Number(end?.column ?? 0),
          }
        : undefined,
    }
  }).filter(ts => ts.content.length > 0)

  // requestContext.file_contents (proto field 20) — @ The real channel of the entire file

  // map<string, string> is a normal object after protobuf-es toJson { path: content }

  // Note: This field is under requestContext, not selectedContext.

  const fileContentsRaw = requestContext?.fileContents as Record<string, unknown> | undefined
  const fileContents: Record<string, string> = {}
  if (fileContentsRaw && typeof fileContentsRaw === 'object') {
    for (const [k, v] of Object.entries(fileContentsRaw)) {
      if (typeof v === 'string' && v.length > 0)
        fileContents[k] = v
    }
  }

  // requestContext.project_layouts (proto field 13) — Directory tree of @ Folder

  // repeated LsDirectoryTreeNode, recursive structure { path, files, subfolders }

  // Leave it as is for messageBuilder to decide how to render, and do not expand it on the server side to avoid losing control of the token.

  const projectLayoutsRaw = (requestContext?.projectLayouts as Array<Record<string, unknown>> | undefined) ?? []
  const projectLayouts = projectLayoutsRaw.filter(n => n && typeof n === 'object')

  // externalLinks (field 9) — Normal links + PDF. pdfContent is the parsed text;

  // The blob_id branch is not supported yet (same as extraContext blob, waiting for Step 4 blob store)

  const externalLinksRaw = (selectedContext?.externalLinks as Array<Record<string, unknown>> | undefined) ?? []
  const externalLinks = externalLinksRaw.map(el => ({
    url: (el.url as string) ?? '',
    uuid: (el.uuid as string) ?? '',
    filename: el.filename as string | undefined,
    isPdf: (el.isPdf as boolean) ?? false,
    pdfContent: el.pdfContent as string | undefined,
  })).filter(el => el.url.length > 0)

  // selectedSubagents (field 22) — subagent of user @, only name

  const selectedSubagentsRaw = (selectedContext?.selectedSubagents as Array<Record<string, unknown>> | undefined) ?? []
  const selectedSubagents = selectedSubagentsRaw.map(s => ({
    name: (s.name as string) ?? '',
  })).filter(s => s.name.length > 0)

  // subagentModelOverrides (AgentRunRequest field 20) — Model overrides by the user in Settings > Subagents

  // subagentModelOverrides oneof in protobuf JSON: { subagentType, model?: {modelId,...}, inherit?: bool, disabled?: bool }

  const subagentModelOverridesRaw = (runRequest?.subagentModelOverrides as Array<Record<string, unknown>> | undefined) ?? []
  const subagentModelOverrides = subagentModelOverridesRaw.map(o => {
    const subagentType = (o.subagentType as string) ?? ''
    if (o.model) {
      const model = o.model as Record<string, unknown>
      return { subagentType, selection: { case: 'model' as const, modelId: (model.modelId as string) ?? '' } }
    }
    if (o.disabled)
      return { subagentType, selection: { case: 'disabled' as const } }
    return { subagentType, selection: { case: 'inherit' as const } }
  }).filter(o => o.subagentType.length > 0)

  // selectedBrowsers (field 24) — Cursor browser integration, @'s page

  const selectedBrowsersRaw = (selectedContext?.selectedBrowsers as Array<Record<string, unknown>> | undefined) ?? []
  const selectedBrowsers = selectedBrowsersRaw.map(b => ({
    browserId: (b.browserId as string) ?? '',
    url: (b.url as string) ?? '',
    pageTitle: b.pageTitle as string | undefined,
  })).filter(b => b.url.length > 0)

  // recentAgentsContext (field 27) — Summary of the most recent N conversations. The Proto layer is oneof wrapper:

  // { recent_agents_context: { recent_agents: [...] } }
  const recentAgentsContextRaw = selectedContext?.recentAgentsContext as Record<string, unknown> | undefined
  const recentAgentsRaw = (recentAgentsContextRaw?.recentAgents as Array<Record<string, unknown>> | undefined) ?? []
  const recentAgentsContext = recentAgentsRaw.map(a => ({
    name: (a.name as string) ?? '',
    path: (a.path as string) ?? '',
    overview: a.overview as string | undefined,
  })).filter(a => a.name.length > 0)

  // Diagnosis management: What keys are sent to each field in the two contexts + how many keys are actually parsed for each field

  // Used to continuously observe the real field distribution of the client and locate the real mapping of "@ menu → proto field".

  logger.debug({
    // ── Fields under userMessage.selectedContext ──

    selectedContextKeys: selectedContext ? Object.keys(selectedContext) : [],
    codeSelections: codeSelections.length,
    terminalSelections: terminalSelections.length,
    externalLinks: externalLinks.length,
    selectedSubagents: selectedSubagents.length,
    selectedBrowsers: selectedBrowsers.length,
    recentAgentsContext: recentAgentsContext.length,
    pastChatsInCodeSelections: codeSelections.filter(cs => cs.path.includes('agent-transcripts')).length,
    gitDiff: !!selectedContext?.gitDiff,
    gitDiffFromBranchToMain: !!selectedContext?.gitDiffFromBranchToMain,
    gitCommits: ((selectedContext?.gitCommits as unknown[]) ?? []).length,
    // ── Fields under userMessageAction.requestContext (newly discovered: @ File / @ Folder go here) ──

    requestContextKeys: requestContext ? Object.keys(requestContext) : [],
    fileContentsCount: Object.keys(fileContents).length,
    fileContentsTotalBytes: Object.values(fileContents).reduce((a, b) => a + b.length, 0),
    projectLayoutsCount: projectLayouts.length,
  }, '[AGENT] selectedContext diagnosis')

  // Extra Context Entries — oneof { data, blob_id }. This step only records the original form,

  // Retrieval of the blobId form is left to Step 4 (unpacking via blob store).

  const extraContextEntriesRaw = (selectedContext?.extraContextEntries as Array<Record<string, unknown>> | undefined) ?? []
  const extraContextEntries = extraContextEntriesRaw.map((e) => {
    // JSON flattened form: { data: "..." } or { blobId: "base64-bytes" }

    if (typeof e.data === 'string') {
      return { data: e.data }
    }
    if (e.blobId) {
      const raw = e.blobId
      const blobId = raw instanceof Uint8Array
        ? Buffer.from(raw).toString('utf-8')
        : typeof raw === 'string'
          ? (() => { try { return Buffer.from(raw, 'base64').toString('utf-8') } catch { return raw } })()
          : ''
      return { blobId }
    }
    // protobuf-es oneof form:{ dataOrBlobId: { case, value } }

    const dob = e.dataOrBlobId as { case?: string, value?: unknown } | undefined
    if (dob?.case === 'data' && typeof dob.value === 'string') {
      return { data: dob.value }
    }
    if (dob?.case === 'blobId' && dob.value) {
      const blobId = dob.value instanceof Uint8Array
        ? Buffer.from(dob.value).toString('utf-8')
        : String(dob.value)
      return { blobId }
    }
    return {}
  }).filter(e => e.data || e.blobId)

  // Git warehouse information — requestContext.git_repos (proto field 11), not under env

  const gitReposRaw = (requestContext?.gitRepos as Array<Record<string, unknown>> | undefined) ?? []
  const gitRepos = gitReposRaw.map(g => ({
    path: (g.path as string) ?? '',
    status: (g.status as string) ?? '',
    branchName: (g.branchName as string) ?? '',
  }))

  // executePlanAction: After clicking the Build button, the client sends planFileContent (full text of plan)

  // Injected as userText, let LLM execute according to plan in Agent mode

  const planContent = (executePlanAction?.planFileContent as string) ?? ''
  const planFileUri = (executePlanAction?.planFileUri as string) ?? ''
  const baseUserText = (userMessage?.text as string) ?? ''
  const backgroundTaskCompletionText = isBackgroundTaskCompletion
    ? formatBackgroundTaskCompletionMessage(backgroundTaskCompletions)
    : ''

  // Parse RequestedModel.parameters[] — Parameter values selected in the client Edit panel

  const requestedParams = (requestedModel?.parameters as Array<{ id: string, value: string }>) ?? []
  const paramMap = new Map(requestedParams.map(p => [p.id, p.value]))

  // reasoning (OpenAI composite: none=off, other=thinking+level) / effort (Anthropic: →level alias)

  let clientThinking = paramMap.has('thinking') ? paramMap.get('thinking') === 'true' : undefined
  let clientThinkingLevel: string | undefined = paramMap.get('level') || paramMap.get('effort') || undefined
  const clientReasoning = paramMap.get('reasoning')
  if (clientReasoning !== undefined) {
    clientThinking = clientReasoning !== 'none'
    clientThinkingLevel = clientReasoning !== 'none' ? clientReasoning : undefined
  }
  const clientThinkingBudgetRaw = paramMap.get('budget')
  const clientThinkingBudget = clientThinkingBudgetRaw ? Number(clientThinkingBudgetRaw) : undefined
  // When the effort/budget axis exists but there is no thinking axis, thinking is implicitly turned on (QS only turns on Effort Levels),

  // Align the display semantics of buildVariantSuffix - picker display :icon-brain: You have to really think about the gear.

  // The legacy 'level' parameter does not trigger implicitness: the thinking parameter is always returned explicitly when the legacy path thinking=true

  if (clientThinking === undefined && (paramMap.has('effort') || paramMap.has('budget')))
    clientThinking = true
  const clientContextTokenLimitRaw = paramMap.get('context')
  const clientContextTokenLimit = clientContextTokenLimitRaw ? Number(clientContextTokenLimitRaw) : undefined
  const clientFast = paramMap.has('fast') ? paramMap.get('fast') === 'true' : undefined

  if (requestedParams.length > 0) {
    logger.debug({ parameters: Object.fromEntries(paramMap) }, '[AGENT] client parameters')
  }

  // The client may only give placeholder names ("default" / "auto" / empty) - for example, old sessions in Auto view,

  // Or the new session of Agent Window has not yet completed the specific ID. BYOK does not have a server-side routing layer,

  // It must be replaced here with the model actually registered in providers.json, otherwise RunSSE will directly report that the model is not found.

  const requestedModelId = (requestedModel?.modelId as string) || (modelDetails?.modelId as string) || ''
  const effectiveModelId = resolveRequestedModelId(requestedModelId)
  if (effectiveModelId !== requestedModelId) {
    logger.info({ requestedModelId, effectiveModelId }, '[AGENT] default model alias mapped to configured BYOK model')
  }

  return {
    userText: isExecutePlan && planContent
      ? `Execute the following plan:\n\n${planContent}`
      : isBackgroundTaskCompletion
        ? backgroundTaskCompletionText
        : baseUserText,
    modelId: effectiveModelId,
    conversationId: (runRequest.conversationId as string) ?? '',
    requestContextTransport: requestContextParts
      ? (inlineRequestContext ? 'dual' : 'ref_only')
      : 'legacy',
    // These explicit capability fields appeared in the same batch as Dynamic Tools in 3.17 AgentRunRequest;

    // The old client has no fields at all and cannot be misjudged solely by requestContextParts(3.13+).

    clientSupportsDynamicTools: runRequest.clientSupportsPromptContextUsageRpc === true
      || runRequest.clientSupportsRoutedModelUpdate === true
      || runRequest.clientSupportsPreviewCard === true,
    cursorDynamicTools: [],
    dynamicToolCount: 0,
    dynamicToolTransitionReminder: false,
    contextTokenLimit: clientContextTokenLimit && Number.isFinite(clientContextTokenLimit) && clientContextTokenLimit > 0
      ? Math.floor(clientContextTokenLimit)
      : undefined,
    mode: (userMessage?.mode as string) ?? 'AGENT_MODE_AGENT',
    isSummarize,
    isSubagent,
    isBackgroundTaskCompletion,
    backgroundTaskCompletions,
    clientThinking,
    clientThinkingLevel,
    clientThinkingBudget: clientThinkingBudget && Number.isFinite(clientThinkingBudget) ? clientThinkingBudget : undefined,
    clientFast,
    userRules,
    alwaysRules,
    projectRules,
    cursorRules,
    agentSkills,
    skillOptions: (requestContext?.skillOptions ?? runRequest.skillOptions) as Record<string, unknown> | undefined,
    customSubagents,
    cloudRule: typeof requestContext?.cloudRule === 'string' ? requestContext.cloudRule : undefined,
    disabledTeamRules,
    env: {
      osVersion: env?.osVersion as string | undefined,
      workspacePaths: env?.workspacePaths as string[] | undefined,
      shell: env?.shell as string | undefined,
      sandboxEnabled: env?.sandboxEnabled as boolean | undefined,
      terminalsFolder: env?.terminalsFolder as string | undefined,
      agentSharedNotesFolder: env?.agentSharedNotesFolder as string | undefined,
      agentConversationNotesFolder: env?.agentConversationNotesFolder as string | undefined,
      timeZone: env?.timeZone as string | undefined,
      projectFolder: env?.projectFolder as string | undefined,
      agentTranscriptsFolder: env?.agentTranscriptsFolder as string | undefined,
      artifactsFolder: env?.artifactsFolder as string | undefined,
      sandboxSupported: env?.sandboxSupported as boolean | undefined,
      sandboxNetworkHasDefaults: env?.sandboxNetworkHasDefaults as boolean | undefined,
      sandboxNetworkExplicitAllowlist: env?.sandboxNetworkExplicitAllowlist as string[] | undefined,
      secretRedactionEnabled: env?.secretRedactionEnabled as boolean | undefined,
      computerUseSupported: env?.computerUseSupported as boolean | undefined,
      isWorkingDirHomeDir: env?.isWorkingDirHomeDir as boolean | undefined,
      processWorkingDirectory: env?.processWorkingDirectory as string | undefined,
      smartModeClassifierAutoModeEnabled: env?.smartModeClassifierAutoModeEnabled as boolean | undefined,
      devForceNextSmartModeClassifierBlockToken: env?.devForceNextSmartModeClassifierBlockToken as string | undefined,
    },
    gitRepos: gitRepos.length > 0 ? gitRepos : undefined,
    isGitRepo: gitRepos.length > 0,
    mcpServers,
    mcpBasePath: mcpBasePath ? `${mcpBasePath}/mcps` : '',
    // Only ref_only needs to retrieve the blob. dual already has a complete inline requestContext,

    // Not exposing references avoids duplication of fetch in double-write mode.

    rulesBlobId: inlineRequestContext ? undefined : toBytes(requestContextParts?.rulesBlobId),
    skillsBlobId: inlineRequestContext ? undefined : toBytes(requestContextParts?.skillsBlobId),
    subagentsBlobId: inlineRequestContext ? undefined : toBytes(requestContextParts?.subagentsBlobId),
    mcpsBlobId: inlineRequestContext ? undefined : toBytes(requestContextParts?.mcpsBlobId),
    supportsMcpAuth: requestContext?.supportsMcpAuth === true,
    mcpMetaTool,
    mcpTools: (() => {
      const seenNames = new Set<string>()
      return mergedMcpTools.map((t) => {
        const rawName = (t.name as string) ?? ''
        const normalizedName = normalizeMcpToolName(rawName, seenNames)
        seenNames.add(normalizedName)
        if (normalizedName !== rawName) {
          logger.debug(
            { raw: rawName, normalized: normalizedName },
            '[PROTOCOL] MCP tool name sanitized to match Anthropic pattern',
          )
        }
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
    })(),
    mcpInstructions,
    ideState,
    documentations,
    cursorCommands,
    selectedSkills,
    selectedCursorRules,
    extraContextEntries,
    codeSelections,
    terminalSelections,
    fileContents,
    projectLayouts,
    externalLinks,
    selectedSubagents,
    subagentModelOverrides,
    selectedBrowsers,
    recentAgentsContext,
    webSearchEnabled: (requestContext?.webSearchEnabled as boolean) ?? false,
    webFetchEnabled: (requestContext?.webFetchEnabled as boolean) ?? false,
    readLintsEnabled: (requestContext?.readLintsEnabled as boolean) ?? false,
    readPaths: Array.isArray(conversationState?.readPaths)
      ? conversationState.readPaths.filter((path): path is string => typeof path === 'string')
      : [],
    // rootPromptMessagesJson Contains all blob IDs of the conversation history.

    // ConversationStateStructure (checkpoint) is bytes[] (T:12),

    // ConversationState (runRequest) is string[] (T:9).

    // protobuf-es does base64 encode when bytes → string,

    // So the received string needs to be base64 decoded back to the original blobId.

    historyBlobIds: (() => {
      const raw = conversationState?.rootPromptMessagesJson
      if (!raw || !Array.isArray(raw))
        return []
      const ids = raw.map((v: unknown) => {
        if (typeof v !== 'string')
          return String(v)
        // base64 decode: Server stores TextEncoder.encode(blobId) → bytes,

        // When Client returns, protobuf-es performs base64 on bytes → decode restore here

        try {
          return Buffer.from(v, 'base64').toString('utf-8')
        }
        catch {
          return v
        }
      })
      if (ids.length > 0) {
        logger.debug({ first: ids[0], count: ids.length }, '[SESSION] historyBlobIds extracted')
      }
      return ids
    })(),
    historyTurnBlobIds: (() => {
      const raw = conversationState?.turns
      if (!raw || !Array.isArray(raw))
        return []
      return raw.map((v: unknown) => {
        if (typeof v !== 'string')
          return String(v)
        try {
          return Buffer.from(v, 'base64').toString('utf-8')
        }
        catch {
          return v
        }
      })
    })(),
    historyTurns: (() => {
      const raw = conversationState?.turns
      if (!raw || !Array.isArray(raw))
        return []
      return raw.map((v: unknown) => {
        if (typeof v !== 'string')
          return String(v)
        try {
          return Buffer.from(v, 'base64').toString('utf-8')
        }
        catch {
          return v
        }
      })
    })(),
    historySummaryArchiveIds: (() => {
      const raw = conversationState?.summaryArchives
      if (!raw || !Array.isArray(raw))
        return []
      return raw.map((v: unknown) => {
        if (typeof v !== 'string')
          return String(v)
        try {
          return Buffer.from(v, 'base64').toString('utf-8')
        }
        catch {
          return v
        }
      })
    })(),
    historyTokenDetails: (() => {
      const tokenDetails = conversationState?.tokenDetails as Record<string, unknown> | undefined
      if (!tokenDetails)
        return undefined
      const usedTokens = Number(tokenDetails.usedTokens)
      const maxTokens = Number(tokenDetails.maxTokens)
      if (!Number.isFinite(usedTokens) || !Number.isFinite(maxTokens))
        return undefined
      return { usedTokens, maxTokens }
    })(),
    rawUserMessage: userMessage ? { ...userMessage } : undefined,
    selectedImages,
    prependUserMessages: prependUserMessagesRaw
      .map(entry => ({
        text: typeof entry.text === 'string' ? entry.text : '',
        messageId: typeof entry.messageId === 'string' ? entry.messageId : undefined,
      }))
      .filter(entry => entry.text.length > 0),
    isResume,
    interruptedResolutions,
    isExecutePlan,
    executePlanContent: planContent || undefined,
    executePlanFileUri: planFileUri || undefined,
    debugModeConfig: (() => {
      const dmc = requestContext?.debugModeConfig as Record<string, unknown> | undefined
      if (!dmc) return undefined
      return {
        logPath: (dmc.logPath as string) ?? '',
        serverEndpoint: (dmc.serverEndpoint as string) ?? '',
        sessionId: (dmc.sessionId as string) ?? '',
      }
    })(),
    conversationNotesListing: (requestContext?.conversationNotesListing as string) ?? '',
    sharedNotesListing: (requestContext?.sharedNotesListing as string) ?? '',
  }
}

/** Unify the meta-tool directories in requestContext/RequestContextMcpsPart into the same form. */

export function parseMcpMetaToolOptions(raw: unknown): ParsedRunRequest['mcpMetaTool'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return undefined
  const options = raw as Record<string, unknown>
  if (options.enabled !== true)
    return undefined

  const descriptors = (options.mcpDescriptors as Array<Record<string, unknown>> | undefined) ?? []
  return {
    enabled: true,
    descriptors: descriptors.map(d => ({
      serverName: typeof d.serverName === 'string' ? d.serverName : '',
      serverIdentifier: typeof d.serverIdentifier === 'string' ? d.serverIdentifier : '',
      ...(typeof d.serverUseInstructions === 'string' && d.serverUseInstructions
        ? { serverUseInstructions: d.serverUseInstructions }
        : {}),
      tools: ((d.tools as Array<Record<string, unknown>> | undefined) ?? [])
        .map(t => ({
          toolName: typeof t.toolName === 'string' ? t.toolName : '',
          ...(typeof t.description === 'string' && t.description ? { description: t.description } : {}),
          ...(t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema)
            ? { inputSchema: t.inputSchema as Record<string, unknown> }
            : {}),
          ...(typeof t.inputSchemaJson === 'string' && t.inputSchemaJson
            ? { inputSchemaJson: t.inputSchemaJson }
            : {}),
          ...(typeof t.annotationsJson === 'string' ? { annotationsJson: t.annotationsJson } : {}),
        }))
        .filter(t => t.toolName.length > 0),
    })),
  }
}

/**
 * Normalize MCP tool names to match the name pattern of Anthropic tools: ^[a-zA-Z0-9_-]+$

 *
 * The tool names issued by the MCP server often contain `.` / `:` / `/` / spaces / non-ASCII, which will trigger

 * provider 400 "tools[N].name: string does not match pattern"。
 *
 * Here, all illegal characters are replaced with `_`, continuous underscores are merged, and leading and trailing underscores are trimmed; empty or first characters are

 * The unfixed ones will fall back to `mcp_tool`; in case of conflict, _2 / _3 / ... will be appended to ensure uniqueness within a batch of tools.

 *
 * NOTE: Only normalize is used as the name of the LLM tools schema;providerIdentifier and

 * toolName remains as is, because those two fields are used to loop tool_call back to the client mcpService

 * Do real routing.

 */
/**
 * Parse the identifier of the server where the MCP tool belongs, and use it to backfill McpArgs.server_identifier.

 *
 * When the client construction tool is defined (workbench q1f):

 *   name               = `${serverIdentifier}-${toolName}`
 *   providerIdentifier = serverName ← Note that it is the display name, not the identifier

 *
 * Therefore, it is preferable to strip the `-${toolName}` suffix from rawName to get the precise identifier; this path does not depend on

 * mcpFileSystemOptions is still available when requestContext uses blob fragmentation (ref_only).

 * If stripping fails, return to serverName → serverIdentifier lookup table.

 */
export function resolveMcpServerIdentifier(
  rawName: string,
  toolName: string,
  providerIdentifier: string,
  byName: Map<string, string>,
): string {
  if (rawName && toolName) {
    const suffix = `-${toolName}`
    if (rawName.endsWith(suffix) && rawName.length > suffix.length)
      return rawName.slice(0, -suffix.length)
  }
  return byName.get(providerIdentifier) ?? ''
}

export function normalizeMcpToolName(raw: string, seen: Set<string>): string {
  let base = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '')
  if (!base)
    base = 'mcp_tool'
  if (!seen.has(base))
    return base
  let i = 2
  while (seen.has(`${base}_${i}`))
    i++
  return `${base}_${i}`
}

/**
 * Normalize McpToolDefinition.inputSchema into a standard JSON Schema object.

 *
 * Client (@bufbuild/protobuf) after toJson google.protobuf.Value is common as plain JSON,

 * But occasionally it is still issued in Value-wrapped form (such as { structValue: { fields: {...} } }),

 * At this time, LLM's tools schema will report an invalid JSON Schema.

 *
 * Defensively unwrap a layer and make sure the output is at least in object form to pass provider-side validation.

 */
export function normalizeMcpInputSchema(raw: unknown, rawJson?: unknown): Record<string, unknown> {
  if (typeof rawJson === 'string' && rawJson.trim()) {
    try {
      const parsed = JSON.parse(rawJson)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        return parsed as Record<string, unknown>
    }
    catch {
      // Fallback to the protobuf Value field; callers still get a diagnostic schema.

    }
  }
  if (raw == null || typeof raw !== 'object')
    return { type: 'object' }
  const obj = raw as Record<string, unknown>

  // Already a standard JSON Schema: { type, properties?, ... }

  if (typeof obj.type === 'string' || obj.properties || obj.$schema)
    return obj

  // google.protobuf.Value form: { structValue: { fields: { ... } } }

  const structValue = obj.structValue as Record<string, unknown> | undefined
  if (structValue) {
    const fields = (structValue.fields as Record<string, unknown> | undefined) ?? structValue
    return { type: 'object', properties: unwrapProtoValueFields(fields) }
  }

  // google.protobuf.Struct form: { fields: { ... } }

  if (obj.fields && typeof obj.fields === 'object')
    return { type: 'object', properties: unwrapProtoValueFields(obj.fields as Record<string, unknown>) }

  // Other unknown forms are returned directly, allowing the provider to report an error (more diagnosable than forging a schema)

  return obj
}

/** Recursively unwrap each Value in google.protobuf.Struct.fields into a bare value */

function unwrapProtoValueFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(fields))
    out[k] = unwrapProtoValue(v)
  return out
}

function unwrapProtoValue(v: unknown): unknown {
  if (v == null || typeof v !== 'object')
    return v
  const obj = v as Record<string, unknown>
  if ('stringValue' in obj) return obj.stringValue
  if ('numberValue' in obj) return obj.numberValue
  if ('boolValue' in obj) return obj.boolValue
  if ('nullValue' in obj) return null
  if (obj.listValue && typeof obj.listValue === 'object') {
    const values = (obj.listValue as Record<string, unknown>).values as unknown[] | undefined
    return Array.isArray(values) ? values.map(unwrapProtoValue) : []
  }
  if (obj.structValue && typeof obj.structValue === 'object') {
    const fields = (obj.structValue as Record<string, unknown>).fields as Record<string, unknown> | undefined
    return fields ? unwrapProtoValueFields(fields) : {}
  }
  return v
}

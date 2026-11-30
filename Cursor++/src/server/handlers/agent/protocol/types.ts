/**
 * Agent protocol type definition

 *
 * ParsedRunRequest is a regular structure extracted from Cursor AgentClientMessage (runRequest).

 * Downstream translators (LLM message structure, preamble structure, tool registry) consume this structure uniformly.

 */

/** Single file record in IDE state (agent.v1.InvocationContext.IdeState.File) */

export interface IdeFile {
  path: string
  relativePath?: string
  totalLines: number
  activeCommand?: string
  cursorLine?: number
  cursorText?: string
}

export type ParsedCursorRuleKind = 'global' | 'fileGlobbed' | 'agentFetched' | 'manuallyAttached' | 'unknown'

/** No protobuf wrapper normalization for CursorRule. raw is reserved for typed ReadToolSuccess return. */

export interface ParsedCursorRule {
  fullPath: string
  content: string
  kind: ParsedCursorRuleKind
  /** CursorRuleSource enum: 0 unspecified / 1 team / 2 user */
  source: number
  globs: string[]
  /** Old call site compatibility fields; equivalent to globs.join(', '). */

  glob?: string
  description?: string
  gitRemoteOrigin?: string
  parseError?: string
  environments: string[]
  disabledEnvironments: string[]
  plugin?: string
  marketplace?: string
  pluginId?: string
  marketplaceId?: string
  scopedTo: string[]
  frontmatter: string
  isRequired?: boolean
  raw: Record<string, unknown>
}

export interface ParsedAgentSkill {
  fullPath: string
  content: string
  description: string
  parseError?: string
  environments: string[]
  disabledEnvironments: string[]
  gitRemoteOrigin?: string
  disableModelInvocation: boolean
  plugin?: string
  marketplace?: string
  pluginId?: string
  marketplaceId?: string
  globs: string[]
  scopedTo: string[]
  raw: Record<string, unknown>
}

export interface ParsedCustomSubagent {
  fullPath: string
  name: string
  description: string
  tools: string[]
  model: string
  prompt: string
  permissionMode: 'default' | 'readonly' | 'agentOnly'
  isBackground: boolean
  forceDefaultModel: boolean
  plugin?: string
  marketplace?: string
  pluginId?: string
  marketplaceId?: string
  source?: string
  raw: Record<string, unknown>
}

/** Key information extracted from runRequest */

export interface ParsedRunRequest {
  userText: string
  modelId: string
  conversationId: string
  /** The client's RequestContext transmission form in this round is used for capability-driven compatibility switching. */

  requestContextTransport: 'legacy' | 'dual' | 'ref_only'
  /** Derived from 3.17+ RunRequest capability fields; defaults to false for old clients. */

  clientSupportsDynamicTools: boolean
  /** Native tools that are hidden in the current round but discoverable/executable via preserved cursor namespace. */

  cursorDynamicTools: Array<{
    tool: string
    description: string
    inputSchema: Record<string, unknown>
    conciseStaticContext?: string
  }>
  dynamicToolCount: number
  dynamicToolTransitionReminder: boolean
  /** The context window size (tokens) of the current model, used for skill catalog budget calculations */

  contextTokenLimit?: number
  mode: string
  isSummarize: boolean
  isSubagent: boolean
  isBackgroundTaskCompletion: boolean
  backgroundTaskCompletions: Array<{
    taskId: string
    kind: string
    status: string
    title: string
    detail?: string
    outputPath?: string
    threadId?: string
  }>
  /** User-set rules (CursorRuleSource.USER + local knowledge base) */

  userRules: string[]
  /** Always inject the complete body of workspace/team/global rules. */

  alwaysRules: ParsedCursorRule[]
  /** Workspace rules that can be requested or appended automatically with Read. */

  projectRules: ParsedCursorRule[]
  /** Complete rule table after deduplication and disabling policy processing for Read association matching. */

  cursorRules: ParsedCursorRule[]
  /** Agent Skills; the full text only enters the model context after manual attachment or Read SKILL.md. */

  agentSkills: ParsedAgentSkill[]
  /** RequestContextSkillsPart.skill_options, reserved for compatibility with old Skill UI/descriptor. */

  skillOptions?: Record<string, unknown>
  /** Client custom Subagent definition. */

  customSubagents: ParsedCustomSubagent[]
  /** RequestContext.cloud_rule / RequestContextRulesPart.cloud_rule。 */
  cloudRule?: string
  /** Reserved in dynamic_context, used to restore rules blob post-filtering to disable Team Rules. */

  disabledTeamRules: string[]
  env: {
    osVersion?: string
    workspacePaths?: string[]
    shell?: string
    sandboxEnabled?: boolean
    terminalsFolder?: string
    agentSharedNotesFolder?: string
    agentConversationNotesFolder?: string
    timeZone?: string
    projectFolder?: string
    agentTranscriptsFolder?: string
    artifactsFolder?: string
    sandboxSupported?: boolean
    sandboxNetworkHasDefaults?: boolean
    sandboxNetworkExplicitAllowlist?: string[]
    secretRedactionEnabled?: boolean
    computerUseSupported?: boolean
    isWorkingDirHomeDir?: boolean
    processWorkingDirectory?: string
    smartModeClassifierAutoModeEnabled?: boolean
    devForceNextSmartModeClassifierBlockToken?: string
  }
  /** Git warehouse information */

  gitRepos?: Array<{ path: string, status: string, branchName: string }>
  isGitRepo: boolean
  /** MCP server configuration */

  mcpServers: Array<{
    serverName: string
    /** McpDescriptor.server_identifier — The client mcpService uniquely locates the server by this field */

    serverIdentifier: string
    folderPath: string
    serverUseInstructions: string
  }>
  /** MCP tool directory root path */

  mcpBasePath: string
  /** Cursor 3.13+ ref_only four types of RequestContext blob references; all are empty under dual/legacy. */

  rulesBlobId?: Uint8Array
  skillsBlobId?: Uint8Array
  subagentsBlobId?: Uint8Array
  mcpsBlobId?: Uint8Array
  /**
   * MCP meta-tool mode (requestContext.mcp_meta_tool_options).

   *
   * When enabled, the client only delivers the tool "catalog" rather than the complete definition. LLM needs to adjust GetMcpTools first.

   * Pull the signature and call CallMcpTool. descriptors in slim mode only toolName +

   * annotations,description/inputSchema is empty - complete definition requires

   * The mcp_state_exec_args channel is obtained from the client.

   */
  /**
   * requestContext.supports_mcp_auth — Whether the client supports the MCP authentication process.

   *
   * Actual measurement: When true, the official server will automatically append to the end of the tool list of each MCP namespace.

   * A mcp_auth tool (it is not included in the descriptor issued by the client), and in

   * <dynamic_tools> Attach certification instructions at the end of the paragraph. See dynamicTools.ts MCP_AUTH_TOOL.

   */
  supportsMcpAuth?: boolean
  mcpMetaTool?: {
    enabled: boolean
    descriptors: Array<{
      serverName: string
      serverIdentifier: string
      serverUseInstructions?: string
      tools: Array<{
        toolName: string
        description?: string
        inputSchema?: Record<string, unknown>
        inputSchemaJson?: string
        annotationsJson?: string
      }>
    }>
  }
  mcpTools: Array<{
    name: string
    description: string
    inputSchema: Record<string, unknown>
    providerIdentifier: string
    toolName: string
    /**
     * The identifier of the owning server — returns McpArgs.server_identifier (field 9).

     * The client MCPService.callTool uses this to limit the tool search to this server:

     *   for (const g in tools) { if (s && g !== s) continue; ... }
     * If it is not passed, it will degrade to "traverse all servers and get the first tool with the same name". If multiple servers have the same name, routing errors will occur.

     */
    serverIdentifier: string
  }>
  /** MCP server usage instructions (from requestContext.mcp_instructions, proto field 14) */

  mcpInstructions: Array<{
    serverName: string
    instructions: string
    serverIdentifier: string
  }>
  /** IDE state snapshot (from selectedContext.invocation_context.ide_state) */

  ideState?: {
    visibleFiles: Array<IdeFile>
    recentlyViewedFiles: Array<IdeFile>
  }
  /** Document reference for user @ (from selectedContext.documentations) */

  documentations: Array<{ docId: string, name: string }>
  /** User-triggered cursor command (from selectedContext.cursor_commands) */

  cursorCommands: Array<{ name: string, content: string }>
  /** For skills that users manually @, the official will inline the complete content into manually_attached_skills. */

  selectedSkills: ParsedAgentSkill[]
  /** Ordinary Cursor Rules manually @ by the user, the complete text only applies to the current request. */

  selectedCursorRules: ParsedCursorRule[]
  /**
   * Extra context entries (from selectedContext.extra_context_entries).

   * Each item is one of {data} or {blobId}, and the blobId form needs to be unpacked by the blob store (Step 4).

   */
  extraContextEntries: Array<{ data?: string, blobId?: string }>

  // ── SelectedContext extension fields (the client has gathered and injected into LLM one by one) ──


  /**
   * User box selection code (from selectedContext.code_selections, proto field 5)

   * content = selected code; range = starting and ending rows and columns; path is absolute path

   */
  codeSelections: Array<{
    content: string
    path: string
    relativePath?: string
    range?: { startLine: number, startCol: number, endLine: number, endCol: number }
  }>
  /**
   * User box selection terminal output (from selectedContext.terminal_selections, proto field 7)

   * Client-side asynchronous gather, content is multi-line splicing, title/path can be empty

   */
  terminalSelections: Array<{
    content: string
    title?: string
    path?: string
    range?: { startLine: number, startCol: number, endLine: number, endCol: number }
  }>
  /**
   * File contents for user @ (from requestContext.file_contents, proto field 20)

   *
   * **Note: Not under selectedContext, under requestContext**. Cursor client pair

   * "@ Entire file" is processed by filling in requestContext.file_contents (map<path, content>),

   * Don't go to selectedContext.files. In the same way @Folder uses requestContext.project_layouts.

   *
   * Data form: { "/abs/path/file.ts": "<file content>", ... }

   */
  fileContents: Record<string, string>
  /**
   * User @'s project directory tree (from requestContext.project_layouts, proto field 13)

   *
   * Corresponds to the directory structure snapshot triggered by the @Folder menu. Each node is an LsDirectoryTreeNode

   * (recursive structure, including path / files / subfolders). As-is JSON is pushed into XML for LLM to understand.

   */
  projectLayouts: Array<Record<string, unknown>>
  /** Subagent model override (from AgentRunRequest.subagent_model_overrides, field 20) */

  subagentModelOverrides: Array<{
    subagentType: string
    selection: { case: 'model', modelId: string } | { case: 'inherit' } | { case: 'disabled' }
  }>
  /**
   * External links for user @ (from selectedContext.external_links, proto field 9)

   * Contains normal URLs and PDFs (is_pdf + pdf_content / blob_id). There is no @Link entry in the menu,

   * But the client appendDataLink (unminify.js:709435) still has a writing path and the injection is retained.

   */
  externalLinks: Array<{
    url: string
    uuid: string
    filename?: string
    isPdf: boolean
    pdfContent?: string
  }>
  /**
   * Subagent for user @ (from selectedContext.selected_subagents, proto field 22)

   * Only name,server needs to find subagent definition by name

   *
   * ── Deliberately skipped git related fields (decision records) ──

   * gitDiff / gitCommits / gitPrDiffSelections / selectedPullRequests:
   *   There is an official StreamDiffReview / SummarizeWithReferences dedicated backend pipeline,

   *   Directly injecting the original diff/commit after BYOK is separated will explode the context or become invalid data. Depend on

   *   LLM uses the Shell tool to actively run git diff/log/show to obtain more accurate information.

   *
   * gitDiffFromBranchToMain (field 11) **It has been verified that the client will actually send** (@ Branch actual test):

   *   The proto structure is { content: string, full_content_length_char_count: int32 },

   *   The client runs git diff origin/main...HEAD truncated to ~500KB. This can be implemented (with hard truncation)

   *   to within 80KB of the <git_diff_from_branch_to_main> XML block), but:

   *     (1) @ Branch menu usage is expected to be low (in most scenarios, LLM runs the git command itself to be more accurate)

   *     (2) Implementation requires maintaining an extra section of XML rendering logic with threshold branches.

   *   After weighing it, we will not activate it for the time being. The diagnostic management in parseRunRequest is already under continuous observation

   *   Whether the client fills this field, it will be enabled in the future when the usage rate increases.

   *
   * If you want to activate all the above git fields, change them simultaneously: types.ts (add fields) + shared.ts (default value)

   *   + parseRunRequest.ts (parse) + messageBuilder.ts (XML chunk + hard truncation).

   */
  selectedSubagents: Array<{ name: string }>
  /**
   * User @'s browser page (from selectedContext.selected_browsers, proto field 24)

   * From Cursor browser integration, including url + page title

   */
  selectedBrowsers: Array<{
    browserId: string
    url: string
    pageTitle?: string
  }>
  /**
   * Recent agent conversations (from selectedContext.recent_agents_context, proto field 27)

   * Replace past_chats; the client fetches the first N transcript summaries from the recent chat list

   */
  recentAgentsContext: Array<{
    name: string
    path: string
    overview?: string
  }>
  /** Client Edit panel parameters (from RequestedModel.parameters[]) */

  clientThinking?: boolean
  clientThinkingLevel?: string
  clientThinkingBudget?: number
  clientFast?: boolean
  /** Function switch */

  webSearchEnabled: boolean
  webFetchEnabled: boolean
  readLintsEnabled: boolean
  /** ConversationStateStructure.read_paths, cross-round deduplication Rule/Skill association injection. */

  readPaths: string[]
  /** rootPromptMessagesJson — conversation history blob IDs (system + messages chain) */

  historyBlobIds: string[]
  /** turns — ConversationTurnStructure blob IDs */
  historyTurnBlobIds: string[]
  /** @deprecated history compatible alias; new code uses historyTurnBlobIds */

  historyTurns: string[]
  /** summary_archives — compressed historical archive blob IDs */

  historySummaryArchiveIds: string[]
  historyTokenDetails?: { usedTokens: number, maxTokens: number }
  /** The original UserMessage of the current round (only userMessageAction has it; used for turns.user_message to copy) */

  rawUserMessage?: Record<string, unknown>
  /** Images attached to user messages (from SelectedContext.selectedImages) */

  selectedImages: Array<{ mimeType: string, data: string }>
  /** Additional preamble user messages attached to the client when replay / mid-conversation resend */

  prependUserMessages: Array<{ text: string, messageId?: string }>
  isResume: boolean
  /** Completed shell/task results when interrupted (3.4.20+) */

  interruptedResolutions: Array<{ toolCallId: string, shellResult?: Record<string, unknown>, taskResult?: Record<string, unknown> }>
  /** Plan execution triggered by Build button (from action.executePlanAction) */

  isExecutePlan: boolean
  executePlanContent?: string
  executePlanFileUri?: string
  /** Debug mode configuration (from requestContext.debug_mode_config, proto field 15) */

  debugModeConfig?: {
    logPath: string
    serverEndpoint: string
    sessionId: string
  }
  /**Remarks list */

  conversationNotesListing: string
  sharedNotesListing: string
}

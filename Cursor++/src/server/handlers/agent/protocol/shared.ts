import type { ParsedRunRequest } from './types'

/** XML escape: used as attribute and inner text in preamble/system prompt */

export function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**Default parsed value when runRequest is missing or in abnormal form */

export function emptyParsed(): ParsedRunRequest {
  return {
    userText: '',
    modelId: '',
    conversationId: '',
    requestContextTransport: 'legacy',
    clientSupportsDynamicTools: false,
    cursorDynamicTools: [],
    dynamicToolCount: 0,
    dynamicToolTransitionReminder: false,
    mode: '',
    isSummarize: false,
    isSubagent: false,
    isBackgroundTaskCompletion: false,
    backgroundTaskCompletions: [],
    userRules: [],
    alwaysRules: [],
    projectRules: [],
    cursorRules: [],
    agentSkills: [],
    customSubagents: [],
    disabledTeamRules: [],
    env: {},
    mcpServers: [],
    mcpBasePath: '',
    mcpTools: [],
    mcpInstructions: [],
    ideState: undefined,
    documentations: [],
    cursorCommands: [],
    selectedSkills: [],
    selectedCursorRules: [],
    extraContextEntries: [],
    codeSelections: [],
    terminalSelections: [],
    fileContents: {},
    projectLayouts: [],
    externalLinks: [],
    selectedSubagents: [],
    selectedBrowsers: [],
    recentAgentsContext: [],
    webSearchEnabled: false,
    webFetchEnabled: false,
    readLintsEnabled: false,
    readPaths: [],
    historyBlobIds: [],
    historyTurnBlobIds: [],
    historyTurns: [],
    historySummaryArchiveIds: [],
    historyTokenDetails: undefined,
    rawUserMessage: undefined,
    selectedImages: [],
    prependUserMessages: [],
    isResume: false,
    interruptedResolutions: [],
    isExecutePlan: false,
    isGitRepo: false,
    conversationNotesListing: '',
    sharedNotesListing: '',
    subagentModelOverrides: [],
  }
}

/**
 * requestContext.env.workspacePaths is an fsPath string, not a real workspace URI.

 *
 * Cursor checkpoint.previousWorkspaceUris still expects a URI-ish value; this is just the compatibility bit

 * Synthesize file:// prefix string. Do not treat the return value as a real URI, let alone use it for remote/path semantic judgment.

 */
export function workspaceUris(parsed: ParsedRunRequest): string[] {
  return (parsed.env.workspacePaths ?? [])
    .filter(p => p.length > 0)
    .map(p => `file://${p}`)
}

/**
 * Normalize proto `bytes` field.

 *
 * Fields declared as bytes in proto may not be Uint8Array when they arrive at the server - they are JSON encoded

 * Path (RunSSE / BidiAppend downgrade) will turn it into a base64 string. Just use instanceof

 * It is judged that data will be lost silently, and the phenomenon is extremely misleading:

 *
 *   Actual measurement 1-ClaudeCodeRev.log (2026-08-25):

 *     - requestContextParts.mcps_blob_id cannot pass instanceof → blob is never retrieved

 *     - GetBlobResult.blob_data cannot pass instanceof → reports "fetch returned no data",

 *       The client actually returned the data normally.

 *   The superposition of the two places causes the overall MCP to degenerate into legacy_flat + empty tool table.

 *
 * Whenever you read the proto bytes field, you should go here. Do not write instanceof separately.

 */
export function toBytes(raw: unknown): Uint8Array | undefined {
  if (raw instanceof Uint8Array)
    return raw.length > 0 ? raw : undefined
  if (typeof raw === 'string' && raw.length > 0) {
    try {
      const buf = Buffer.from(raw, 'base64')
      return buf.length > 0 ? new Uint8Array(buf) : undefined
    }
    catch {
      return undefined
    }
  }
  return undefined
}

import type { DynamicNamespace } from '../handlers/agent/dynamicTools'
import { describe, expect, it } from 'vitest'
import { getCursorAgentTools } from '../handlers/agent/cursorTools'
import {
  buildDynamicToolsSection,
  MCP_AUTH_TOOL,
  normalizeDynamicNamespaceStatus,
  parseDynamicToolsQuery,
  partitionCursorBuiltinTools,
  renderDynamicToolsResult,
  renderSpilledDynamicToolsResult,
  serializeDynamicToolsResult,
  shortenDescription,
  shouldEnableBuiltinDynamicProfile,
  toDynamicNamespace,
  validateDynamicToolsQuery,
} from '../handlers/agent/dynamicTools'

/**
 * GetDynamicTools render layer - 1:1 replica verification.

 *
 * All expected values come from official measured samples (analysis/mcp-dynamic-tools.md §4.5),

 * Use grok-4.5 to extract agentn.global.api5.cursor.sh, not inference.

 */

const LONG_DESC = `PROBE_DESC_LISTFUNCS — List functions in the loaded binary. Padding for truncation test: ${'x'.repeat(600)}`

const NS: DynamicNamespace[] = [
  {
    name: 'user-ida-pro-mcp',
    source: 'mcp',
    status: 'ready',
    tools: [
      {
        tool: 'decompile',
        description: 'PROBE_DESC_DECOMPILE — Decompile the function at a given address to pseudocode.',
        inputSchema: {
          type: 'object',
          properties: { address: { type: 'string' } },
          required: ['address'],
        },
      },
      { tool: 'list_funcs', description: LONG_DESC, inputSchema: { type: 'object', properties: {} } },
    ],
  },
  {
    name: 'user-probe-two',
    source: 'mcp',
    status: 'ready',
    tools: [{ tool: 'alpha', description: 'PROBE_DESC_ALPHA — second namespace.', inputSchema: { type: 'object' } }],
  },
]

describe('Truncation rules', () => {
  it('Truncated when it exceeds 200 characters, the total length is exactly 200', () => {
    const out = shortenDescription(LONG_DESC)
    expect(out).toHaveLength(200)
    expect(out.endsWith('... [truncated]')).toBe(true)
    expect(out.slice(0, 185)).toBe(LONG_DESC.slice(0, 185))
  })

  it('If the limit is not exceeded, it will be returned as is without adding a suffix.', () => {
    // The longest measured untruncated sample is 179, within the boundary

    const short = 'x'.repeat(179)
    expect(shortenDescription(short)).toBe(short)
    expect(shortenDescription('x'.repeat(185))).toBe('x'.repeat(185))
    expect(shortenDescription('x'.repeat(200))).toBe('x'.repeat(200))
    expect(shortenDescription('x'.repeat(201))).toHaveLength(200)
    expect(shortenDescription('x'.repeat(201))).toMatch(/\.\.\. \[truncated\]$/)
  })
})

describe('single_tool mode', () => {
  it('Return the complete inputSchema without truncating the description', () => {
    const r = renderDynamicToolsResult({ namespace: 'user-ida-pro-mcp', toolName: 'list_funcs' }, NS)
    expect(r.mode).toBe('single_tool')
    expect(r.namespace).toBe('user-ida-pro-mcp')
    expect(r.namespaceStatus).toBe('ready')
    const tool = r.tool as Record<string, unknown>
    expect(tool.tool).toBe('list_funcs')
    expect(tool.description).toBe(LONG_DESC) // Complete, not truncated
    expect(tool.inputSchema).toBeDefined()
  })
})

describe('namespace pattern', () => {
  it('List all tools in this namespace, all with inputSchema', () => {
    const r = renderDynamicToolsResult({ namespace: 'user-ida-pro-mcp' }, NS)
    expect(r.mode).toBe('namespace')
    expect(r.namespaceStatus).toBe('ready')
    const tools = r.tools as Array<Record<string, unknown>>
    expect(tools.map(t => t.tool)).toEqual(['decompile', 'list_funcs'])
    expect(tools.every(t => t.inputSchema !== undefined)).toBe(true)
    // namespace pattern never truncates

    expect(tools[1].description).toBe(LONG_DESC)
  })
})

describe('search mode', () => {
  it('Search across namespaces, the result has no inputSchema and the description is truncated', () => {
    const r = renderDynamicToolsResult({ pattern: 'alpha' }, NS)
    expect(r.mode).toBe('search')
    expect(r.pattern).toBe('alpha')
    const matches = r.matches as Array<Record<string, unknown>>
    expect(matches).toHaveLength(1)
    expect(matches[0].namespace).toBe('user-probe-two')
    expect(matches[0].tool).toBe('alpha')
    expect(matches[0].inputSchema).toBeUndefined()
    expect(matches[0].namespaceStatus).toBeUndefined()
  })

  it('Truncate long description', () => {
    const r = renderDynamicToolsResult({ pattern: 'list_funcs' }, NS)
    const matches = r.matches as Array<Record<string, unknown>>
    expect(matches[0].description).toHaveLength(200)
  })

  it('Namespace-only match is returned first when the namespace name is hit.', () => {
    const r = renderDynamicToolsResult({ pattern: 'ida-pro' }, [{
      ...NS[0],
      description: 'IDA integration instructions.',
    }])
    const matches = r.matches as Array<Record<string, unknown>>
    expect(matches[0]).toEqual({
      namespace: 'user-ida-pro-mcp',
      description: 'IDA integration instructions.',
      namespaceStatus: 'ready',
    })
    expect(matches.slice(1).map(m => m.tool)).toEqual(['decompile', 'list_funcs'])
  })

  it('Illegal regular expressions degenerate into substring matching without throwing', () => {
    const r = renderDynamicToolsResult({ pattern: '[unclosed' }, NS)
    expect(r.mode).toBe('search')
    expect(r.matches).toEqual([])
  })
})

describe('catalog mode', () => {
  it('Returns all namespaces without parameters, the tool is streamlined and the description is truncated', () => {
    const r = renderDynamicToolsResult({}, NS)
    expect(r.mode).toBe('catalog')
    const namespaces = r.namespaces as Array<Record<string, unknown>>
    expect(namespaces.map(n => n.namespace)).toEqual(['user-ida-pro-mcp', 'user-probe-two'])
    const tools = namespaces[0].tools as Array<Record<string, unknown>>
    expect(tools.every(t => t.inputSchema === undefined)).toBe(true)
    expect(tools[1].description).toHaveLength(200)
  })

  it('The catalog will also cut the namespaceDescription that is too long to 200 characters.', () => {
    const r = renderDynamicToolsResult({}, [{
      name: 'user-docs',
      source: 'mcp',
      status: 'ready',
      description: 'x'.repeat(300),
      tools: [],
    }])
    const ns = (r.namespaces as Array<Record<string, unknown>>)[0]
    expect(ns.namespaceDescription).toHaveLength(200)
  })

  it('Cursor source namespace uses namespaceDescription instead of namespaceStatus', () => {
    const r = renderDynamicToolsResult({}, [
      { name: 'cursor', source: 'cursor', description: 'Native Cursor tools.', tools: [] },
    ])
    const ns = (r.namespaces as Array<Record<string, unknown>>)[0]
    expect(ns.namespaceDescription).toBe('Native Cursor tools.')
    expect(ns.namespaceStatus).toBeUndefined()
  })
})

describe('3.17 namespace status', () => {
  it('Map client connected to model side ready and propagate error_message', () => {
    const ns = toDynamicNamespace({
      serverName: 'broken',
      serverIdentifier: 'user-broken',
      status: 'error',
      errorMessage: 'spawn ENOENT',
      instructions: 'Use only read-only operations.',
      tools: [],
    }, false)
    const result = renderDynamicToolsResult({ namespace: 'user-broken' }, [ns])
    expect(result.namespaceStatus).toBe('error')
    expect(result.namespaceError).toBe('spawn ENOENT')
    expect(result.namespaceDescription).toBe('Use only read-only operations.')
    expect(normalizeDynamicNamespaceStatus('connected')).toBe('ready')
  })

  it('The search results carry the status and error of the abnormal namespace', () => {
    const result = renderDynamicToolsResult({ pattern: 'alpha' }, [{
      name: 'user-broken',
      source: 'mcp',
      status: 'error',
      error: 'not running',
      tools: [{ tool: 'alpha', description: 'd', inputSchema: { type: 'object' } }],
    }])
    const match = (result.matches as Array<Record<string, unknown>>)[0]
    expect(match.namespaceStatus).toBe('error')
    expect(match.namespaceError).toBe('not running')
  })
})

describe('mcp_auth append', () => {
  it('When supportsMcpAuth, add mcp_auth at the end of the tool list', () => {
    const ns = toDynamicNamespace(
      {
        serverName: 'ida-pro-mcp',
        serverIdentifier: 'user-ida-pro-mcp',
        status: 'ready',
        tools: [{ name: 'x', providerIdentifier: 'ida-pro-mcp', toolName: 'decompile', description: 'd', inputSchema: {} }],
      },
      true,
    )
    expect(ns.tools.map(t => t.tool)).toEqual(['decompile', MCP_AUTH_TOOL.tool])
  })

  it('No supplement will be made if it is not supported', () => {
    const ns = toDynamicNamespace(
      { serverName: 'x', serverIdentifier: 'user-x', status: 'ready', tools: [] },
      false,
    )
    expect(ns.tools).toEqual([])
  })

  it('Do not append repeatedly when mcp_auth has been provided by the client', () => {
    const ns = toDynamicNamespace({
      serverName: 'a',
      serverIdentifier: 'user-a',
      status: 'connected',
      tools: [{
        name: 'user-a-mcp_auth',
        providerIdentifier: 'a',
        toolName: 'mcp_auth',
        description: 'auth',
        inputSchema: { type: 'object' },
      }],
    }, true)
    expect(ns.tools.filter(t => t.tool === 'mcp_auth')).toHaveLength(1)
    expect(ns.status).toBe('ready')
  })

  it('Each namespace holds an independent mcp_auth schema object', () => {
    // Shared references can pollute all namespaces with one mutation

    const a = toDynamicNamespace({ serverName: 'a', serverIdentifier: 'user-a', status: 'ready', tools: [] }, true)
    const b = toDynamicNamespace({ serverName: 'b', serverIdentifier: 'user-b', status: 'ready', tools: [] }, true)
    expect(a.tools[0].inputSchema).not.toBe(b.tools[0].inputSchema)
    expect((a.tools[0].inputSchema as any).properties).not.toBe((b.tools[0].inputSchema as any).properties)
  })
})

describe('Unknown namespace', () => {
  it('Return not_found instead of throwing', () => {
    const r = renderDynamicToolsResult({ namespace: 'nope' }, NS)
    expect(r.namespaceStatus).toBe('not_found')
    expect(r.error).toContain('nope')
  })

  it('A tool-level error occurs when the namespace exists but the tool does not exist.', () => {
    const r = renderDynamicToolsResult({ namespace: 'user-ida-pro-mcp', toolName: 'nope' }, NS)
    expect(r.mode).toBe('single_tool')
    expect(r.namespaceStatus).toBe('ready')
    expect(r.error).toContain('nope')
  })
})

describe('3.17 Parameter compatibility and large result overflow', () => {
  it('Read dynamic namespace first, while being compatible with the old server/tool_name parameter', () => {
    expect(parseDynamicToolsQuery({ namespace: 'new', server: 'old', toolName: 't' })).toEqual({
      namespace: 'new',
      toolName: 't',
      pattern: undefined,
    })
    expect(parseDynamicToolsQuery({ server: 'old', tool_name: 'legacy' })).toEqual({
      namespace: 'old',
      toolName: 'legacy',
      pattern: undefined,
    })
    expect(validateDynamicToolsQuery({ toolName: 'orphan' })).toContain('requires namespace')
    expect(validateDynamicToolsQuery({ pattern: '[unclosed' })).toContain('Invalid regex pattern')
    expect(validateDynamicToolsQuery({ pattern: 'x'.repeat(257) })).toContain('256')
  })

  // Only the plan is given for overflow writing, and disk writing is performed by the client agent-exec on the machine where the workspace is located (toolRuntime → writeFileViaClient);

  // The server must not be installed on the local machine - the local path to agent-exec in the remote window does not exist (Issue #5 has the same symptom)

  const large = { mode: 'namespace', tools: [{ tool: 'large', description: 'x'.repeat(512) }] }

  it('When the threshold is exceeded, {projectDir}/agent-tools/{uuid}.txt disk writing plan is given, and the inline content is retained for downgrade.', () => {
    const serialized = serializeDynamicToolsResult(large, {
      projectDir: '/home/u/.cursor/projects/repo',
      osVersion: 'linux 5.15.0-91-generic',
      spillThresholdBytes: 64,
    })
    expect(serialized.spill?.path).toMatch(/^\/home\/u\/\.cursor\/projects\/repo\/agent-tools\/[0-9a-f-]{36}\.txt$/)
    expect(JSON.parse(serialized.spill!.fileText)).toEqual(large)
    expect(serialized.spill!.lineCount).toBe(serialized.spill!.fileText.split('\n').length)
    expect(JSON.parse(serialized.content)).toEqual(large)
  })

  it('The path style takes the osVersion of the machine where the workspace is located, not the server platform.', () => {
    const windows = serializeDynamicToolsResult(large, {
      projectDir: 'C:\\Users\\u\\.cursor\\projects\\repo',
      osVersion: 'win32 10.0.22631',
      spillThresholdBytes: 64,
    })
    expect(windows.spill?.path).toMatch(/^C:\\Users\\u\\\.cursor\\projects\\repo\\agent-tools\\[0-9a-f-]{36}\.txt$/)
    // Native Windows + WSL workspace: osVersion comes from agent-exec in WSL, must be spliced with posix

    const wsl = serializeDynamicToolsResult(large, {
      projectDir: '/home/u/.cursor/projects/repo',
      osVersion: 'linux 5.15.167.4-microsoft-standard-WSL2',
      spillThresholdBytes: 64,
    })
    expect(wsl.spill?.path).not.toContain('\\')
  })

  it('When osVersion is missing, the path style is inferred according to the projectDir shape.', () => {
    const windows = serializeDynamicToolsResult(large, { projectDir: 'D:\\p', spillThresholdBytes: 64 })
    expect(windows.spill?.path.startsWith('D:\\p\\agent-tools\\')).toBe(true)
    const posixDir = serializeDynamicToolsResult(large, { projectDir: '/p', spillThresholdBytes: 64 })
    expect(posixDir.spill?.path.startsWith('/p/agent-tools/')).toBe(true)
  })

  it('If projectDir is missing, it will remain inline and no disk writing plan will be given.', () => {
    const serialized = serializeDynamicToolsResult(large, { spillThresholdBytes: 64 })
    expect(serialized.spill).toBeUndefined()
    expect(JSON.parse(serialized.content)).toEqual(large)
  })

  it('The result after successful overwrite points to the actual path reported by the client', () => {
    const serialized = serializeDynamicToolsResult(large, { projectDir: '/p', osVersion: 'darwin 24.6.0', spillThresholdBytes: 64 })
    const content = JSON.parse(renderSpilledDynamicToolsResult({ ...serialized, spill: serialized.spill! }, '/p/agent-tools/actual.txt'))
    expect(content.filePath).toBe('/p/agent-tools/actual.txt')
    expect(content.note).toBe(`Large output has been written to: /p/agent-tools/actual.txt (${serialized.payloadBytes} bytes, ${serialized.spill!.lineCount} lines)`)
  })

  it('Small results are kept inline and use readable JSON', () => {
    const result = { mode: 'catalog', namespaces: [] }
    const serialized = serializeDynamicToolsResult(result, { projectDir: '/p', spillThresholdBytes: 10_000 })
    expect(serialized.spill).toBeUndefined()
    expect(JSON.parse(serialized.content)).toEqual(result)
  })
})

describe('<dynamic_tools> prompt section', () => {
  const servers = [
    { serverIdentifier: 'user-ida-pro-mcp', toolNames: ['decompile', 'list_funcs'] },
    { serverIdentifier: 'user-probe-two', toolNames: ['alpha'], serverUseInstructions: 'USE_ME' },
  ]

  it('namespace name is separated by serverIdentifier and tool name with commas.', () => {
    const s = buildDynamicToolsSection(servers, false)
    expect(s).toContain('<namespace name="user-ida-pro-mcp" tools="decompile, list_funcs" source="mcp" />')
  })

  it('serverUseInstructions renders as namespaceUseInstructions', () => {
    const s = buildDynamicToolsSection(servers, false)
    expect(s).toContain('namespaceUseInstructions="USE_ME"')
  })

  it('supportsMcpAuth When the tool list contains mcp_auth and comes with authentication instructions', () => {
    const s = buildDynamicToolsSection(servers, true)
    expect(s).toContain('tools="decompile, list_funcs, mcp_auth"')
    expect(s).toContain('call `mcp_auth` through `CallDynamicTool`')
  })

  it('When descriptor already contains mcp_auth, prompt will not be listed repeatedly.', () => {
    const s = buildDynamicToolsSection([
      { serverIdentifier: 'user-auth', toolNames: ['mcp_auth'] },
    ], true)
    expect(s).toContain('tools="mcp_auth"')
    expect(s).not.toContain('tools="mcp_auth, mcp_auth"')
  })

  it('When authentication is not supported, neither mcp_auth nor description is included.', () => {
    const s = buildDynamicToolsSection(servers, false)
    expect(s).not.toContain('mcp_auth')
  })

  it('Retain the key introductory words of the official original text', () => {
    const s = buildDynamicToolsSection(servers, false)
    expect(s).toContain('GetDynamicTools` and `CallDynamicTool')
    expect(s).toContain('Always inspect a tool\'s schema before invoking it with `CallDynamicTool`.')
    expect(s).toContain('... [truncated]')
  })

  it('Escape quotes in XML attributes to avoid premature closing of attributes', () => {
    const s = buildDynamicToolsSection(
      [{ serverIdentifier: 'srv', toolNames: ['t'], serverUseInstructions: 'say "hi" & <bye>' }],
      false,
    )
    expect(s).toContain('&quot;hi&quot;')
    expect(s).toContain('&amp;')
    expect(s).toContain('&lt;bye&gt;')
  })

  it('Merge the reserved cursor namespace without appending mcp_auth to it', () => {
    const s = buildDynamicToolsSection([{
      serverIdentifier: 'cursor',
      toolNames: ['TodoWrite', 'Task'],
      serverUseInstructions: 'Native Cursor tools.',
      source: 'cursor',
    }], true)
    expect(s).toContain('name="cursor"')
    expect(s).toContain('tools="TodoWrite, Task"')
    expect(s).toContain('source="cursor"')
    expect(s).not.toContain('mcp_auth')
  })
})

describe('Built-in tools final profile partition', () => {
  const tool = (name: string) => ({
    name,
    description: `${name} description`,
    inputSchema: { type: 'object', properties: {} },
  })

  it('The core/meta tools of the real registry are resident, and Task/TodoWrite is discovered on demand.', () => {
    const result = partitionCursorBuiltinTools(getCursorAgentTools('anthropic'), true)
    const staticNames = result.staticTools.map(item => item.name)
    const dynamicNames = result.dynamicTools.map(item => item.tool)
    expect(staticNames).toEqual(expect.arrayContaining([
      'Read',
      'Shell',
      'Grep',
      'Glob',
      'Edit',
      'Write',
      'AskQuestion',
      'GetDynamicTools',
      'CallDynamicTool',
      'ListMcpResources',
    ]))
    expect(dynamicNames).toEqual(expect.arrayContaining([
      'Task',
      'TodoWrite',
      'ReadLints',
      'FetchMcpResource',
    ]))
    expect(dynamicNames).not.toContain('GetDynamicTools')
    expect(dynamicNames).not.toContain('CallDynamicTool')
    expect(dynamicNames).not.toContain('ListMcpResources')
  })

  it('Core tools and meta tools are resident, and the rest enter the cursor namespace', () => {
    const result = partitionCursorBuiltinTools([
      tool('Read'),
      tool('Shell'),
      tool('AskQuestion'),
      tool('GetDynamicTools'),
      tool('CallDynamicTool'),
      tool('ListMcpResources'),
      tool('FetchMcpResource'),
      tool('TodoWrite'),
      tool('Task'),
      tool('WebSearch'),
    ], true)
    expect(result.staticTools.map(item => item.name)).toEqual([
      'Read',
      'Shell',
      'AskQuestion',
      'GetDynamicTools',
      'CallDynamicTool',
      'ListMcpResources',
    ])
    expect(result.dynamicTools.map(item => item.tool)).toEqual([
      'FetchMcpResource',
      'Task',
      'TodoWrite',
      'WebSearch',
    ])
    expect(result.dynamicTools[0].inputSchema).toEqual({ type: 'object', properties: {} })
    expect(result.dynamicTools.find(item => item.tool === 'TodoWrite')?.conciseStaticContext)
      .toBe('Use this tool to manage complex multi-step tasks.')
  })

  it('Revert Gemini provider\'s uppercase schema type to standard JSON Schema', () => {
    const result = partitionCursorBuiltinTools([{
      name: 'TodoWrite',
      description: 'Manage todos.',
      inputSchema: {
        type: 'OBJECT',
        properties: { todos: { type: 'ARRAY', items: { type: 'STRING' } } },
      },
    }], true)
    expect(result.dynamicTools[0].inputSchema).toEqual({
      type: 'object',
      properties: { todos: { type: 'array', items: { type: 'string' } } },
    })
  })

  it('Remains all-static when the ability is turned off, no tools are lost', () => {
    const tools = [tool('Read'), tool('TodoWrite')]
    const result = partitionCursorBuiltinTools(tools, false)
    expect(result.staticTools).toEqual(tools)
    expect(result.dynamicTools).toEqual([])
  })

  it('Only switch to final in explicit 3.17 capabilities, meta-MCP or enabled sessions', () => {
    const base = {
      clientSupportsDynamicTools: false,
      mcpMetaToolEnabled: false,
      isSubagent: false,
    }
    expect(shouldEnableBuiltinDynamicProfile(base)).toBe(false)
    expect(shouldEnableBuiltinDynamicProfile({ ...base, clientSupportsDynamicTools: true })).toBe(true)
    expect(shouldEnableBuiltinDynamicProfile({ ...base, mcpMetaToolEnabled: true })).toBe(true)
    expect(shouldEnableBuiltinDynamicProfile({ ...base, previousDynamicToolCount: 4 })).toBe(true)
    expect(shouldEnableBuiltinDynamicProfile({ ...base, clientSupportsDynamicTools: true, isSubagent: true })).toBe(false)
  })
})

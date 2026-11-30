import type { AgentServerMessage } from '../gen/agent_v1_pb'
import { create, toBinary } from '@bufbuild/protobuf'
import { expect, it } from 'vitest'
import {
  RequestContextRulesPartSchema,
  RequestContextSkillsPartSchema,
  RequestContextSubagentsPartSchema,
} from '../gen/agent_v1_pb'
import { buildMessages, parseRunRequest } from '../handlers/agent/protocol'
import { toBytes } from '../handlers/agent/protocol/shared'
import {
  applyMcpsPart,
  applyRulesPart,
  applySkillsPart,
  applySubagentsPart,
  fetchRulesPart,
  fetchSkillsPart,
  fetchSubagentsPart,
} from '../handlers/agent/requestContextParts'
import { createEphemeralSession, pushSessionMessage } from '../handlers/agent/session'

/**
 * Cursor 3.13+ requestContextParts shard delivery (ref_only mode) compatible.

 *
 * Actual measurement (2-Cometixy.log, 2026-08-07): requestContext and top level under ref_only

 * mcp_tools is also absent, and the MCP tools table only exists in the mcps blob.

 *
 * **Level Points** - The two are not on the same level, proto (agent.v1) makes it clear:

 *
 *   message ConversationAction {
 *     oneof action { user_message_action = 1; resume_action = 2; ... }
 *     optional RequestContextPartReferences request_context_parts = 17; // action layer

 *   }
 *   message UserMessageAction {
 *     RequestContext request_context = 2; // userAction inner layer

 *   }
 *
 * In the early days of this document, parts was constructed inside userMessageAction, which was the same as the wrong level at that time.

 * The implementation is just self-consistent, so the test is all green and the online ref_only compensation never takes effect.

 * (1-ClaudeCodeRev.log 2026-08-24: actionKeys is

 *  ["userMessageAction","requestContextParts"] The two are parallel and in the same round

 *  mcpMode degenerates legacy_flat, routingTableSize=0). Therefore, it is constructed according to the proto real level here.

 */

function baseRunRequest(action: Record<string, unknown>) {
  return {
    runRequest: {
      conversationId: 'c-parts',
      action,
      modelDetails: { modelId: 'm' },
    },
  }
}

async function consumePart<T>(generator: AsyncGenerator<AgentServerMessage, T, void>): Promise<T> {
  let next = await generator.next()
  while (!next.done)
    next = await generator.next()
  return next.value
}

it('falls back to requestContextParts.dynamicContext when inline requestContext is absent (ref_only)', () => {
  const parsed = parseRunRequest(baseRunRequest({
    // ref_only: There is no requestContext in userMessageAction, parts are hung in the action layer

    userMessageAction: { userMessage: { text: 'q' } },
    requestContextParts: {
      rulesBlobId: new Uint8Array([1]),
      skillsBlobId: new Uint8Array([2]),
      subagentsBlobId: new Uint8Array([3]),
      mcpsBlobId: new Uint8Array([4]),
      mcpsByteLength: 128,
      dynamicContext: {
        webSearchEnabled: true,
        readLintsEnabled: true,
        env: { osType: 'darwin' },
      },
    },
  }))

  // Switches in dynamic_context should be rescued

  expect(parsed.webSearchEnabled).toBe(true)
  expect(parsed.readLintsEnabled).toBe(true)
  expect(parsed.requestContextTransport).toBe('ref_only')
  // The four types of blobId are exposed for sequential retrieval at runtime.

  expect(parsed.rulesBlobId).toEqual(new Uint8Array([1]))
  expect(parsed.skillsBlobId).toEqual(new Uint8Array([2]))
  expect(parsed.subagentsBlobId).toEqual(new Uint8Array([3]))
  expect(parsed.mcpsBlobId).toEqual(new Uint8Array([4]))
  // The tool table is still empty at this point - needs to be filled in by blob retrieval

  expect(parsed.mcpTools).toEqual([])
})

it('prefers inline requestContext over parts when both present (dual)', () => {
  const parsed = parseRunRequest(baseRunRequest({
    userMessageAction: {
      userMessage: { text: 'q' },
      requestContext: { webSearchEnabled: true },
    },
    requestContextParts: {
      mcpsBlobId: new Uint8Array([9]),
      dynamicContext: { webSearchEnabled: false },
    },
  }))

  expect(parsed.webSearchEnabled).toBe(true)
  expect(parsed.requestContextTransport).toBe('dual')
  expect(parsed.rulesBlobId).toBeUndefined()
  expect(parsed.skillsBlobId).toBeUndefined()
  expect(parsed.subagentsBlobId).toBeUndefined()
  expect(parsed.mcpsBlobId).toBeUndefined()
})

it('leaves mcpsBlobId undefined in legacy mode', () => {
  const parsed = parseRunRequest(baseRunRequest({
    userMessageAction: {
      userMessage: { text: 'q' },
      requestContext: { webSearchEnabled: true },
    },
  }))

  expect(parsed.rulesBlobId).toBeUndefined()
  expect(parsed.skillsBlobId).toBeUndefined()
  expect(parsed.subagentsBlobId).toBeUndefined()
  expect(parsed.requestContextTransport).toBe('legacy')
  expect(parsed.clientSupportsDynamicTools).toBe(false)
  expect(parsed.mcpsBlobId).toBeUndefined()
})

it('derives the 3.17 Dynamic Tools capability from explicit RunRequest capability fields', () => {
  const parsed = parseRunRequest({
    runRequest: {
      conversationId: 'c-capability',
      clientSupportsPromptContextUsageRpc: true,
      action: {
        userMessageAction: { userMessage: { text: 'q' }, requestContext: {} },
      },
      modelDetails: { modelId: 'm' },
    },
  })
  expect(parsed.requestContextTransport).toBe('legacy')
  expect(parsed.clientSupportsDynamicTools).toBe(true)
})

it('fetches and decodes all non-MCP Part protobufs over the KV channel', async () => {
  const fetch = async <T>(
    label: string,
    bytes: Uint8Array,
    factory: (session: ReturnType<typeof createEphemeralSession>) => AsyncGenerator<AgentServerMessage, T, void>,
    asBase64 = false,
  ) => {
    const session = createEphemeralSession(`part-${label}`)
    pushSessionMessage(session, {
      kvClientMessage: {
        getBlobResult: {
          blobData: asBase64 ? Buffer.from(bytes).toString('base64') : bytes,
        },
      },
    })
    return consumePart(factory(session))
  }

  const rulesBytes = toBinary(RequestContextRulesPartSchema, create(RequestContextRulesPartSchema, {
    rules: [{
      fullPath: '/workspace/.cursor/rules/a.mdc',
      content: 'rule body',
      type: { type: { case: 'agentFetched', value: { description: 'On demand' } } },
    }],
    cloudRule: 'cloud body',
  }))
  const rules = await fetch('rules', rulesBytes, session => fetchRulesPart({
    session,
    blobId: new Uint8Array([1]),
    allocateBlobId: () => 1,
  }))
  expect(rules).toMatchObject({
    cloudRule: 'cloud body',
    rules: [{ fullPath: '/workspace/.cursor/rules/a.mdc', content: 'rule body' }],
  })

  const skillsBytes = toBinary(RequestContextSkillsPartSchema, create(RequestContextSkillsPartSchema, {
    agentSkills: [{
      fullPath: '/workspace/.cursor/skills/a/SKILL.md',
      content: 'skill body',
      description: 'Skill A',
    }],
  }))
  const skills = await fetch('skills', skillsBytes, session => fetchSkillsPart({
    session,
    blobId: new Uint8Array([2]),
    allocateBlobId: () => 2,
  }), true)
  expect(skills).toMatchObject({
    agentSkills: [{ fullPath: '/workspace/.cursor/skills/a/SKILL.md', content: 'skill body' }],
  })

  const subagentsBytes = toBinary(RequestContextSubagentsPartSchema, create(RequestContextSubagentsPartSchema, {
    customSubagents: [{ name: 'reviewer', description: 'Review code', prompt: 'Review carefully.' }],
  }))
  const subagents = await fetch('subagents', subagentsBytes, session => fetchSubagentsPart({
    session,
    blobId: new Uint8Array([3]),
    allocateBlobId: () => 3,
  }))
  expect(subagents).toMatchObject({
    customSubagents: [{ name: 'reviewer', prompt: 'Review carefully.' }],
  })
})

it('restores Rules, Skills, and Subagents from their decoded ref_only parts', () => {
  const parsed = parseRunRequest(baseRunRequest({
    userMessageAction: { userMessage: { text: 'q' } },
    requestContextParts: {
      rulesBlobId: new Uint8Array([1]),
      skillsBlobId: new Uint8Array([2]),
      subagentsBlobId: new Uint8Array([3]),
      dynamicContext: {
        env: { workspacePaths: ['/workspace'] },
        disabledTeamRules: ['disabled.mdc'],
      },
    },
  }))

  applyRulesPart(parsed, {
    rules: [
      {
        fullPath: '/workspace/.cursor/rules/ts.mdc',
        content: 'Use strict TypeScript.',
        type: { type: { case: 'fileGlobbed', value: { globs: ['**/*.ts'] } } },
      },
      {
        fullPath: '/workspace/.cursor/rules/on-demand.mdc',
        content: 'Read this only when relevant.',
        type: { type: { case: 'agentFetched', value: { description: 'Database changes' } } },
      },
    ],
    nonFileRules: [
      { fullPath: 'team', content: 'Team rule', type: { type: { case: 'global', value: {} } }, source: 1, isRequired: true },
      { fullPath: 'disabled.mdc', content: 'Disabled team rule', type: { type: { case: 'global', value: {} } }, source: 1 },
    ],
    cloudRule: 'AGENTS.md body',
  })
  applySkillsPart(parsed, {
    agentSkills: [{
      fullPath: '/workspace/.cursor/skills/review/SKILL.md',
      content: '---\ndescription: Review changes\n---\nDo the review.',
      description: 'Review changes',
      globs: ['**/*.ts'],
    }],
    skillOptions: { skillDescriptors: [{ name: 'review', enabled: true }] },
  })
  applySubagentsPart(parsed, {
    customSubagents: [{
      fullPath: '/workspace/.cursor/agents/reviewer.md',
      name: 'reviewer',
      description: 'Reviews code.',
      tools: ['Read', 'Grep'],
      model: 'inherit',
      prompt: 'Review carefully.',
      permissionMode: 2,
    }],
  })

  expect(parsed.alwaysRules.map(rule => rule.content)).toContain('Team rule')
  expect(parsed.alwaysRules.map(rule => rule.content)).not.toContain('Disabled team rule')
  expect(parsed.projectRules.map(rule => rule.kind)).toEqual(['fileGlobbed', 'agentFetched'])
  expect(parsed.cloudRule).toBe('AGENTS.md body')
  expect(parsed.agentSkills).toMatchObject([{
    fullPath: '/workspace/.cursor/skills/review/SKILL.md',
    content: expect.stringContaining('Do the review.'),
    globs: ['**/*.ts'],
  }])
  expect(parsed.skillOptions).toMatchObject({ skillDescriptors: [{ name: 'review', enabled: true }] })
  expect(parsed.customSubagents).toMatchObject([{
    name: 'reviewer',
    tools: ['Read', 'Grep'],
    prompt: 'Review carefully.',
    permissionMode: 'readonly',
  }])
})

it('restores MCP tools from a decoded mcps part, reusing parse normalization', () => {
  const parsed = parseRunRequest(baseRunRequest({
    userMessageAction: { userMessage: { text: 'q' } },
    requestContextParts: { mcpsBlobId: new Uint8Array([1]), dynamicContext: {} },
  }))
  expect(parsed.mcpTools).toEqual([])

  applyMcpsPart(parsed, {
    tools: [
      // name = `${serverIdentifier}-${toolName}` — Strip the prefix to get identifier

      { name: 'user-ida-pro-mcp-decompile', providerIdentifier: 'ida-pro-mcp', toolName: 'decompile', description: 'd' },
      { name: 'user-ida-pro-mcp-list_funcs', providerIdentifier: 'ida-pro-mcp', toolName: 'list_funcs', description: 'l' },
    ],
    mcpInstructions: [
      { serverName: 'ida-pro-mcp', serverIdentifier: 'user-ida-pro-mcp', instructions: 'use ida' },
    ],
    mcpFileSystemOptions: {
      workspaceProjectDir: '/proj',
      mcpDescriptors: [
        { serverName: 'ida-pro-mcp', serverIdentifier: 'user-ida-pro-mcp', folderPath: '/proj/mcps/ida' },
      ],
    },
  })

  expect(parsed.mcpTools.map(t => t.name)).toEqual([
    'user-ida-pro-mcp-decompile',
    'user-ida-pro-mcp-list_funcs',
  ])
  // serverIdentifier must be backfilled - used by the client callTool to scope the server

  expect(parsed.mcpTools.every(t => t.serverIdentifier === 'user-ida-pro-mcp')).toBe(true)
  expect(parsed.mcpTools[0].toolName).toBe('decompile')
  expect(parsed.mcpServers[0].serverIdentifier).toBe('user-ida-pro-mcp')
  expect(parsed.mcpBasePath).toBe('/proj/mcps')
  expect(parsed.mcpInstructions[0].instructions).toBe('use ida')
})

it('reads requestContextParts from the ConversationAction level, not from userMessageAction', () => {
  // Regression lock: request_context_parts in proto is field 17 of ConversationAction,

  // Equal to user_message_action. If the return is implemented, it is taken from inside userAction,

  // The mcpsBlobId here will be undefined - it will appear online as ref_only starting from the second round

  // The entire MCP tool table is cleared (mcpMode degradation legacy_flat).

  const parsed = parseRunRequest({
    runRequest: {
      conversationId: 'c-level',
      modelDetails: { modelId: 'm' },
      action: {
        userMessageAction: { userMessage: { text: 'q' } },
        requestContextParts: {
          mcpsBlobId: new Uint8Array([7, 7]),
          dynamicContext: { webSearchEnabled: true },
        },
      },
    },
  })

  expect(parsed.mcpsBlobId).toEqual(new Uint8Array([7, 7]))
  expect(parsed.webSearchEnabled).toBe(true)
})

it('accepts proto bytes as Uint8Array or base64 from JSON transport', () => {
  const raw = new Uint8Array([1, 2, 3, 4])
  expect(toBytes(raw)).toEqual(raw)
  expect(toBytes(Buffer.from(raw).toString('base64'))).toEqual(raw)
  const parsed = parseRunRequest(baseRunRequest({
    userMessageAction: { userMessage: { text: 'q' } },
    requestContextParts: {
      mcpsBlobId: Buffer.from(raw).toString('base64'),
      mcpsByteLength: 128,
      dynamicContext: {},
    },
  }))
  expect(parsed.mcpsBlobId).toEqual(raw)
})

it('restores meta descriptors and routing entries from the mcps blob', () => {
  const parsed = parseRunRequest(baseRunRequest({
    userMessageAction: { userMessage: { text: 'q' } },
    requestContextParts: { mcpsBlobId: new Uint8Array([1]), dynamicContext: {} },
  }))

  applyMcpsPart(parsed, {
    tools: [],
    mcpInstructions: [],
    mcpMetaToolOptions: {
      enabled: true,
      mcpDescriptors: [{
        serverName: 'ida-pro-mcp',
        serverIdentifier: 'user-ida-pro-mcp',
        serverUseInstructions: 'Inspect before calling.',
        tools: [
          { toolName: 'instance_list' },
          { toolName: 'decompile', inputSchemaJson: '{"type":"object","properties":{"address":{"type":"string"}}}' },
          { toolName: '' },
        ],
      }],
    },
  })

  expect(parsed.mcpMetaTool?.descriptors[0].tools.map(t => t.toolName)).toEqual(['instance_list', 'decompile'])
  expect(parsed.mcpTools.map(t => `${t.serverIdentifier}:${t.toolName}`)).toEqual([
    'user-ida-pro-mcp:instance_list',
    'user-ida-pro-mcp:decompile',
  ])
  expect(parsed.mcpTools[1].inputSchema).toEqual({
    type: 'object',
    properties: { address: { type: 'string' } },
  })
  parsed.modelId = 'claude-sonnet-4'
  const system = buildMessages(parsed)[0].content
  expect(system).toContain('<dynamic_tools>')
  expect(system).toContain('name="user-ida-pro-mcp"')
  expect(system).toContain('tools="instance_list, decompile"')
})

it('does not enable meta-tool mode when the mcps blob explicitly disables it', () => {
  const parsed = parseRunRequest(baseRunRequest({
    userMessageAction: { userMessage: { text: 'q' } },
    requestContextParts: { mcpsBlobId: new Uint8Array([1]), dynamicContext: {} },
  }))
  applyMcpsPart(parsed, { tools: [], mcpInstructions: [], mcpMetaToolOptions: { enabled: false } })
  expect(parsed.mcpMetaTool).toBeUndefined()
})

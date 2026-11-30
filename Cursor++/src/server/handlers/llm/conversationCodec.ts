import type Anthropic from '@anthropic-ai/sdk'
import type { Content, Part, Tool } from '@google/genai'
import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionToolMessageParam,
} from 'openai/resources/chat/completions'
import type { Provider } from '../../runtime-config'
import type { SemanticTurn } from './semanticConversation'
import type { StoredMessage } from './storedTranscript'
import type { LLMContentBlock, LLMMessage, LLMTool } from './types'
import { normalizeStoredTranscript as normalizeSemanticTranscript } from './semanticConversation'

export interface ProviderConversationCodec {
  readonly provider: Provider
  readonly name: string
  normalizeMessages: (messages: LLMMessage[]) => LLMMessage[]
  normalizeStoredTranscript: (messages: StoredMessage[]) => SemanticTurn[]
  normalizeSemanticTurns: (turns: SemanticTurn[]) => SemanticTurn[]
}

abstract class BaseConversationCodec implements ProviderConversationCodec {
  constructor(
    readonly provider: Provider,
    readonly name: string,
  ) {}

  normalizeMessages(messages: LLMMessage[]): LLMMessage[] {
    return messages
      .map(message => this.normalizeMessage(message))
      .filter((message): message is LLMMessage => message !== null)
  }

  normalizeStoredTranscript(messages: StoredMessage[]): SemanticTurn[] {
    return this.normalizeSemanticTurns(normalizeSemanticTranscript(messages))
  }

  normalizeSemanticTurns(turns: SemanticTurn[]): SemanticTurn[] {
    return turns
  }

  protected abstract normalizeMessage(message: LLMMessage): LLMMessage | null
}

class AnthropicConversationCodec extends BaseConversationCodec {
  constructor() {
    super('anthropic', 'anthropic')
  }

  protected normalizeMessage(message: LLMMessage): LLMMessage | null {
    if (typeof message.content === 'string')
      return message
    const content = message.content.filter(block => (
      block.type === 'text'
      || block.type === 'image'
      || block.type === 'thinking'
      || block.type === 'tool_use'
      || block.type === 'tool_result'
    ))
    return {
      ...message,
      content,
    }
  }
}

class OpenAIChatConversationCodec extends BaseConversationCodec {
  constructor() {
    super('openai-chat', 'openai-chat')
  }

  normalizeSemanticTurns(turns: SemanticTurn[]): SemanticTurn[] {
    const normalized: SemanticTurn[] = []
    for (const turn of turns) {
      if (turn.kind === 'assistant') {
        normalized.push({
          ...turn,
          reasoningBlocks: [],
        })
        continue
      }
      if (turn.kind === 'tool_results' && turn.results.length > 1) {
        for (const result of turn.results) {
          normalized.push({
            kind: 'tool_results',
            results: [result],
          })
        }
        continue
      }
      normalized.push(turn)
    }
    return normalized
  }

  protected normalizeMessage(message: LLMMessage): LLMMessage | null {
    if (message.role === 'system') {
      return {
        ...message,
        content: collapseTextContent(message.content),
      }
    }

    if (message.role === 'tool') {
      return {
        ...message,
        content: collapseToolContent(message.content),
      }
    }

    if (typeof message.content === 'string')
      return message

    if (message.role === 'assistant') {
      const textBlocks = message.content.filter(block => block.type === 'text')
      const toolUses = message.content.filter((block): block is Extract<LLMContentBlock, { type: 'tool_use' }> => block.type === 'tool_use')
      if (textBlocks.length === 0 && toolUses.length === 0)
        return null
      return {
        ...message,
        content: [
          ...textBlocks,
          ...toolUses,
        ],
      }
    }

    // User message: retain image + text blocks when containing images, otherwise merge into plain text

    const hasImages = message.content.some(block => block.type === 'image')
    if (hasImages) {
      return {
        ...message,
        content: message.content.filter(block => block.type === 'text' || block.type === 'image'),
      }
    }

    return {
      ...message,
      content: collapseTextContent(message.content),
    }
  }
}

class GeminiConversationCodec extends BaseConversationCodec {
  constructor() {
    super('gemini', 'gemini-native')
  }

  normalizeSemanticTurns(turns: SemanticTurn[]): SemanticTurn[] {
    const normalized: SemanticTurn[] = []
    for (const turn of turns) {
      if (turn.kind === 'tool_results' && turn.results.length > 1) {
        for (const result of turn.results) {
          normalized.push({
            kind: 'tool_results',
            results: [result],
          })
        }
        continue
      }
      normalized.push(turn)
    }
    return normalized
  }

  protected normalizeMessage(message: LLMMessage): LLMMessage | null {
    if (message.role === 'system') {
      return {
        ...message,
        content: collapseTextContent(message.content),
      }
    }

    if (message.role === 'tool') {
      return {
        ...message,
        content: collapseToolContent(message.content),
      }
    }

    if (typeof message.content === 'string')
      return message

    if (message.role === 'assistant') {
      const content = message.content.filter(block => (
        block.type === 'text'
        || block.type === 'thinking'
        || block.type === 'tool_use'
        || block.type === 'tool_result'
      ))
      if (content.length === 0)
        return null
      return {
        ...message,
        content,
      }
    }

    // user message: keep image + text/thinking blocks

    return {
      ...message,
      content: message.content.filter(block => block.type === 'text' || block.type === 'thinking' || block.type === 'image'),
    }
  }
}

function collapseTextContent(content: string | LLMContentBlock[]): string {
  if (typeof content === 'string')
    return content
  return content
    .filter((block): block is Extract<LLMContentBlock, { type: 'text' | 'thinking' }> => block.type === 'text' || block.type === 'thinking')
    .map(block => block.text)
    .join('')
}

function collapseToolContent(content: string | LLMContentBlock[]): string {
  if (typeof content === 'string')
    return content
  return content
    .filter((block): block is Extract<LLMContentBlock, { type: 'tool_result' | 'text' }> => block.type === 'tool_result' || block.type === 'text')
    .map(block => block.type === 'tool_result' ? block.content : block.text)
    .join('\n')
}

export function encodeAnthropicRequestMessages(messages: LLMMessage[]): {
  system: Anthropic.MessageCreateParamsStreaming['system'] | undefined
  messages: Anthropic.MessageParam[]
} {
  const systemMessage = messages.find(m => m.role === 'system')
  return {
    system: systemMessage ? toAnthropicSystem(systemMessage.content) : undefined,
    messages: messages
      .filter(m => m.role !== 'system')
      .map(m => toAnthropicMessage(m)),
  }
}

/**
 * Normalization tool schema — make sure the top level is {type: "object"}

 *
 * The MCP tool's inputSchema may be non-standard:

 *   - Zod union → {anyOf: [{type:"object",...}, ...]} No type at the top level

 *   - empty schema → {} or null

 *
 * Anthropic's native API is tolerant, but compatible APIs such as DeepSeek strictly require type: "object".

 * This function is processed uniformly before entering any provider encoding.

 */
function normalizeToolSchema(schema: Record<string, unknown>): Record<string, unknown> {
  if (!schema || typeof schema !== 'object')
    return { type: 'object', properties: {} }

  if (schema.type === 'object')
    return schema

  // anyOf / oneOf: merge properties of all sub-schema (all set to optional)

  const branches = (schema.anyOf ?? schema.oneOf) as Record<string, unknown>[] | undefined
  if (Array.isArray(branches) && branches.length > 0) {
    const merged: Record<string, unknown> = {}
    for (const branch of branches) {
      if (typeof branch === 'object' && branch?.properties) {
        Object.assign(merged, branch.properties)
      }
    }
    return { type: 'object', properties: merged }
  }

  // Other cases: complement type

  return { ...schema, type: 'object', properties: schema.properties ?? {} }
}

export function encodeAnthropicTools(tools: LLMTool[] | undefined): Anthropic.MessageCreateParamsStreaming['tools'] | undefined {
  if (!tools?.length)
    return undefined
  return tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    input_schema: normalizeToolSchema(tool.inputSchema) as Anthropic.Tool['input_schema'],
  }))
}

function toAnthropicSystem(content: LLMMessage['content']): Anthropic.MessageCreateParamsStreaming['system'] {
  if (typeof content === 'string')
    return content
  return content
    .filter((block): block is Extract<LLMContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => ({ type: 'text' as const, text: block.text }))
}

function toAnthropicMessage(msg: LLMMessage): Anthropic.MessageParam {
  if (msg.role === 'tool') {
    return {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: msg.toolCallId ?? '',
        content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
        ...(typeof msg.isError === 'boolean' ? { is_error: msg.isError } : {}),
      }],
    }
  }

  if (typeof msg.content === 'string') {
    return { role: msg.role as 'user' | 'assistant', content: msg.content }
  }

  const blocks: Anthropic.ContentBlockParam[] = []
  for (const block of msg.content) {
    switch (block.type) {
      case 'text':
        blocks.push({ type: 'text', text: block.text })
        break
      case 'image':
        blocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: block.mimeType as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
            data: block.data,
          },
        })
        break
      case 'tool_use':
        blocks.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input })
        break
      case 'thinking':
        // With signature → Return with signature (Anthropic Claude)

        // No signature but text → downgrade to text

        // No signature + empty text → still encoded as thinking (DeepSeek requires empty reasoning_content return)

        // transformMessages has been downgraded across models, and the thinking blocks here are all of the same model.

        if (block.signature) {
          blocks.push({ type: 'thinking', thinking: block.text, signature: block.signature } as any)
        }
        else {
          blocks.push({ type: 'thinking', thinking: block.text ?? '', signature: '' } as any)
        }
        break
      case 'tool_result':
        blocks.push({
          type: 'tool_result',
          tool_use_id: block.toolUseId,
          content: block.content,
          ...(typeof block.isError === 'boolean' ? { is_error: block.isError } : {}),
        })
        break
      default:
        break
    }
  }

  return { role: msg.role as 'user' | 'assistant', content: blocks }
}

export function encodeOpenAIRequestMessages(messages: LLMMessage[]): ChatCompletionMessageParam[] {
  return messages.map(message => toOpenAIMessage(message))
}

export function encodeOpenAITools(tools: LLMTool[] | undefined): ChatCompletionCreateParamsStreaming['tools'] | undefined {
  if (!tools?.length)
    return undefined
  return tools.map(tool => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: normalizeToolSchema(tool.inputSchema),
    },
  }))
}

function toOpenAIMessage(msg: LLMMessage): ChatCompletionMessageParam {
  if (msg.role === 'system') {
    return { role: 'system', content: typeof msg.content === 'string' ? msg.content : '' }
  }

  if (msg.role === 'tool') {
    const toolMessage: ChatCompletionToolMessageParam = {
      role: 'tool',
      content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
      tool_call_id: msg.toolCallId ?? '',
    }
    return toolMessage
  }

  if (typeof msg.content === 'string') {
    return { role: msg.role as 'user' | 'assistant', content: msg.content }
  }

  if (msg.role === 'assistant') {
    const textParts = msg.content
      .filter((block): block is Extract<LLMContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => block.text)
      .join('')
    const toolUses = msg.content.filter((block): block is Extract<LLMContentBlock, { type: 'tool_use' }> => block.type === 'tool_use')

    if (toolUses.length > 0) {
      const assistantMessage: ChatCompletionAssistantMessageParam = {
        role: 'assistant',
        content: textParts || null,
        tool_calls: toolUses.map(block => ({
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input),
          },
        } satisfies ChatCompletionMessageToolCall)),
      }
      return assistantMessage
    }

    return { role: 'assistant', content: textParts }
  }

  // User message: Construct content parts array when including images

  const hasImages = msg.content.some(block => block.type === 'image')
  if (hasImages) {
    const parts: Array<{ type: 'text', text: string } | { type: 'image_url', image_url: { url: string, detail: 'high' } }> = []
    for (const block of msg.content) {
      if (block.type === 'image') {
        parts.push({
          type: 'image_url',
          image_url: {
            url: `data:${block.mimeType};base64,${block.data}`,
            detail: 'high',
          },
        })
      }
      else if (block.type === 'text') {
        parts.push({ type: 'text', text: block.text })
      }
    }
    return { role: 'user', content: parts }
  }

  return {
    role: 'user',
    content: msg.content
      .filter((block): block is Extract<LLMContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => block.text)
      .join(''),
  }
}

export function encodeGeminiRequestMessages(messages: LLMMessage[]): {
  systemInstruction: string | undefined
  contents: Content[]
} {
  const systemMessage = messages.find(m => m.role === 'system')
  const rawContents = messages
    .filter(m => m.role !== 'system')
    .map(m => toGeminiContent(m))

  // Gemini requires: model turn contains N functionCall → the following user turn must contain exactly N functionResponse.

  // BYOK upstream (normalizeSemanticTurns) splits multiple tool_results into independent LLMMessage (required by Anthropic/OpenAI),

  // But Gemini needs to be merged - adjacent role:user + the Content of all functionResponse into one.

  const contents: Content[] = []
  for (const c of rawContents) {
    const prev = contents[contents.length - 1]
    const cParts = c.parts ?? []
    const prevParts = prev?.parts ?? []
    const isAllFuncResp = c.role === 'user' && cParts.length > 0 && cParts.every(p => 'functionResponse' in p)
    const prevIsAllFuncResp = prev?.role === 'user' && prevParts.length > 0 && prevParts.every(p => 'functionResponse' in p)
    if (isAllFuncResp && prevIsAllFuncResp && prev) {
      prev.parts = [...prevParts, ...cParts]
    } else {
      contents.push(c)
    }
  }

  return {
    systemInstruction: systemMessage ? collapseTextContent(systemMessage.content) : undefined,
    contents,
  }
}

export function encodeGeminiTools(tools: LLMTool[] | undefined): Tool[] | undefined {
  if (!tools?.length)
    return undefined
  return [{ functionDeclarations: tools.map(t => ({
    name: t.name,
    description: t.description,
    parameters: normalizeToolSchema(t.inputSchema),
  })) }]
}

function toGeminiContent(msg: LLMMessage): Content {
  if (msg.role === 'tool') {
    return {
      role: 'user',
      parts: [{
        functionResponse: {
          name: msg.toolName ?? '',
          response: {
            toolUseId: msg.toolCallId ?? '',
            content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
            isError: msg.isError ?? false,
          },
        },
      }],
    }
  }

  const role = msg.role === 'assistant' ? 'model' : 'user'

  if (typeof msg.content === 'string') {
    return { role, parts: [{ text: msg.content }] }
  }

  const parts: Part[] = msg.content.map((block) => {
    if (block.type === 'text')
      return { text: block.text }
    if (block.type === 'thinking')
      return { text: block.text, thought: true, ...(block.signature ? { thoughtSignature: block.signature } : {}) } as Part
    if (block.type === 'image') {
      return {
        inlineData: {
          mimeType: block.mimeType,
          data: block.data,
        },
      }
    }
    if (block.type === 'tool_result') {
      return {
        functionResponse: {
          name: block.toolName ?? '',
          response: {
            toolUseId: block.toolUseId,
            content: block.content,
            isError: block.isError ?? false,
          },
        },
      }
    }
    if (block.type === 'tool_use')
      // Gemini SDK FunctionCall definition contains id?(optional), but the API backend does not currently accept this field

      // (pass id → 400 INVALID_ARGUMENT "Unknown name 'id' at function_call").

      // Only send name + args; id transparent transmission can be restored after API support.

      return { functionCall: { name: block.name, args: block.input } }
    return { text: '' }
  })

  return { role, parts }
}

// ── OpenAI Responses API Codec ──
//
// Message normalization differences between Responses API and Chat Completions:

//   - reasoning blocks are retained (Responses API returns reasoning items, which need to be returned in multiple rounds)

//   - tool_results does not need to be split (function_call_output of Responses API is an independent input item)

//   - system messages are kept in normalizeMessages but extracted into instructions when encoding


class OpenAIResponsesConversationCodec extends BaseConversationCodec {
  constructor() {
    super('openai-responses', 'openai-responses')
  }

  normalizeSemanticTurns(turns: SemanticTurn[]): SemanticTurn[] {
    // Responses API supports reasoning, no need to discard reasoningBlocks

    return turns
  }

  protected normalizeMessage(message: LLMMessage): LLMMessage | null {
    if (message.role === 'system') {
      return {
        ...message,
        content: collapseTextContent(message.content),
      }
    }

    if (message.role === 'tool') {
      return {
        ...message,
        content: collapseToolContent(message.content),
      }
    }

    if (typeof message.content === 'string')
      return message

    if (message.role === 'assistant') {
      // Reserve text + tool_use + thinking (reasoning) blocks

      const kept = message.content.filter(block =>
        block.type === 'text' || block.type === 'tool_use' || block.type === 'thinking',
      )
      return kept.length > 0 ? { ...message, content: kept } : null
    }

    // user: keep image + text when images are included, otherwise merge plain text

    const hasImages = message.content.some(block => block.type === 'image')
    if (hasImages) {
      return {
        ...message,
        content: message.content.filter(block => block.type === 'text' || block.type === 'image'),
      }
    }

    return {
      ...message,
      content: collapseTextContent(message.content),
    }
  }
}

export const anthropicConversationCodec: ProviderConversationCodec = new AnthropicConversationCodec()
export const openAIChatConversationCodec: ProviderConversationCodec = new OpenAIChatConversationCodec()
export const openAIResponsesConversationCodec: ProviderConversationCodec = new OpenAIResponsesConversationCodec()
export const geminiConversationCodec: ProviderConversationCodec = new GeminiConversationCodec()

// ── Responses API encoding ──


import type { ResponseInput, ResponseInputItem } from 'openai/resources/responses/responses'

export interface ResponsesEncodedInput {
  instructions: string | undefined
  items: ResponseInput
}

/**
 * LLMMessage[] → Responses API instructions + input items

 *
 * Encoding rules:

 *   - system messages → merged into instructions string

 *   - user/assistant messages → EasyInputMessage items
 *   - assistant tool_use blocks → function_call items (independent item, not nested in message)

 *   - tool messages → function_call_output items (call_id association)

 *   - assistant thinking blocks → ResponseReasoningItem (encrypted_content for stateless multi-round reasoning context retention)

 */
export function encodeResponsesInput(messages: LLMMessage[]): ResponsesEncodedInput {
  let instructions: string | undefined
  const items: ResponseInput = []

  for (const msg of messages) {
    if (msg.role === 'system') {
      const text = typeof msg.content === 'string'
        ? msg.content
        : msg.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('\n')
      instructions = instructions ? `${instructions}\n${text}` : text
      continue
    }

    if (msg.role === 'tool') {
      items.push({
        type: 'function_call_output',
        call_id: msg.toolCallId ?? '',
        output: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
      } as ResponseInputItem.FunctionCallOutput)
      continue
    }

    if (msg.role === 'assistant' && typeof msg.content !== 'string') {
      const textParts = msg.content
        .filter((b): b is Extract<LLMContentBlock, { type: 'text' }> => b.type === 'text')
        .map(b => b.text)
        .join('')
      const toolUses = msg.content
        .filter((b): b is Extract<LLMContentBlock, { type: 'tool_use' }> => b.type === 'tool_use')
      const thinkingBlocks = msg.content
        .filter((b): b is Extract<LLMContentBlock, { type: 'thinking' }> => b.type === 'thinking')

      // thinking → ResponseReasoningItem (only returned by the same provider)

      // Pi method: signature is the complete ResponseReasoningItem JSON, which can be restored directly.

      // Cross-provider thinking block has no valid signature → skipped (downgraded from transformMessages to text).

      for (const tb of thinkingBlocks) {
        if (tb.signature) {
          try {
            const reasoningItem = JSON.parse(tb.signature)
            if (reasoningItem?.type === 'reasoning' && reasoningItem?.id) {
              items.push(reasoningItem as unknown as ResponseInputItem)
            }
          }
          catch { /* Illegal JSON (cross-provider signature)→ skip */ }
        }
      }

      if (textParts) {
        items.push({ role: 'assistant', content: textParts })
      }
      for (const tu of toolUses) {
        items.push({
          type: 'function_call',
          call_id: tu.id,
          name: tu.name,
          arguments: JSON.stringify(tu.input),
        } as unknown as ResponseInputItem)
      }
      continue
    }

    // user / assistant plain text

    if (typeof msg.content === 'string') {
      items.push({ role: msg.role as 'user' | 'assistant', content: msg.content })
      continue
    }

    // user contains pictures

    const hasImages = msg.content.some(b => b.type === 'image')
    if (hasImages) {
      const parts: Array<{ type: 'input_text', text: string } | { type: 'input_image', image_url: string, detail: 'high' }> = []
      for (const block of msg.content) {
        if (block.type === 'image') {
          parts.push({ type: 'input_image', image_url: `data:${block.mimeType};base64,${block.data}`, detail: 'high' })
        }
        else if (block.type === 'text') {
          parts.push({ type: 'input_text', text: block.text })
        }
      }
      items.push({ role: 'user', content: parts as any })
      continue
    }

    // user plain text content blocks

    const text = msg.content
      .filter((b): b is Extract<LLMContentBlock, { type: 'text' }> => b.type === 'text')
      .map(b => b.text)
      .join('')
    items.push({ role: msg.role as 'user' | 'assistant', content: text })
  }

  return { instructions, items }
}

export function encodeResponsesTools(
  tools: LLMTool[] | undefined,
): Array<{ type: 'function', name: string, description: string, parameters: Record<string, unknown>, strict: boolean }> | undefined {
  if (!tools?.length)
    return undefined
  return tools.map(t => ({
    type: 'function' as const,
    name: t.name,
    description: t.description,
    parameters: normalizeToolSchema(t.inputSchema),
    strict: false,
  }))
}

// ── Anthropic Prompt Caching ──
//
// Align Claude Code strategy (HAR demonstration):

//   - system: all text block tags cache_control

//   - messages: the last content block tag of the last user message

//   - tools: no marking (prefix cache automatically overwrites)

//
// Anthropic cache by prefix match: tools → system → messages

// cache_control breakpoint marks the boundary of "cache to here", and the content before the breakpoint is cached.

// Maximum of 4 explicit breakpoints per request; minimum cacheable block size 1024~4096 tokens (by model).


const CACHE_CONTROL_EPHEMERAL = { type: 'ephemeral' as const }

export function applyAnthropicCacheBreakpoints(
  system: Anthropic.MessageCreateParamsStreaming['system'] | undefined,
  messages: Anthropic.MessageParam[],
): {
  system: Anthropic.MessageCreateParamsStreaming['system'] | undefined
  messages: Anthropic.MessageParam[]
} {
  // system: all block tags (system prompt is almost unchanged and has the highest cache hit rate)

  let cachedSystem = system
  if (typeof system === 'string' && system) {
    cachedSystem = [{ type: 'text' as const, text: system, cache_control: CACHE_CONTROL_EPHEMERAL }]
  }
  else if (Array.isArray(system)) {
    cachedSystem = system.map(block => ({ ...block, cache_control: CACHE_CONTROL_EPHEMERAL }))
  }

  // messages: the last content block mark of the last user message (sliding window)

  const cachedMessages = [...messages]
  for (let i = cachedMessages.length - 1; i >= 0; i--) {
    const msg = cachedMessages[i]
    if (msg.role !== 'user')
      continue

    if (typeof msg.content === 'string') {
      cachedMessages[i] = {
        ...msg,
        content: [{ type: 'text' as const, text: msg.content, cache_control: CACHE_CONTROL_EPHEMERAL }],
      }
    }
    else if (Array.isArray(msg.content) && msg.content.length > 0) {
      const content = [...msg.content]
      content[content.length - 1] = { ...content[content.length - 1], cache_control: CACHE_CONTROL_EPHEMERAL } as any
      cachedMessages[i] = { ...msg, content }
    }
    break
  }

  return { system: cachedSystem, messages: cachedMessages }
}

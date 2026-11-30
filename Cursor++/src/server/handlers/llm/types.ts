/**
 * LLM Provider unified type definition

 *
 * Each provider (Anthropic/OpenAI/Gemini) implements this interface.

 * The Agent/Chat protocol translation layer only relies on these types and does not directly depend on the specific SDK.

 */

/** Conversation messages */

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | LLMContentBlock[]
  toolCallId?: string
  toolName?: string
  isError?: boolean
}

/** Content block (used for mixing text + tool_use in assistant messages) */

export type LLMContentBlock
  = | { type: 'text', text: string }
    | { type: 'image', mimeType: string, data: string }
    | { type: 'thinking', text: string, signature?: string, sourceModel?: string, providerOptions?: Record<string, unknown> }
    | { type: 'tool_use', id: string, name: string, input: Record<string, unknown> }
    | { type: 'tool_result', toolUseId: string, toolName?: string, content: string, isError?: boolean }

export type LLMToolResultBlock = Extract<LLMContentBlock, { type: 'tool_result' }>

/** Tool definition */

export interface LLMTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** Streaming delta event */

export type LLMStreamEvent
  = | { type: 'thinking_delta', text: string }
    | { type: 'thinking_done', signature?: string }
    | { type: 'text_delta', text: string }
    | { type: 'tool_use_start', id: string, name: string }
    | { type: 'tool_use_delta', id: string, input: string }
    | { type: 'tool_use_done', id: string, arguments?: string }
    | { type: 'done', usage: LLMUsage, stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | string }

/** Token usage */

export interface LLMUsage {
  /** The number of tokens in the entire prompt, including the cached read and write parts. */

  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

/** Unified streaming request parameters */

export interface LLMStreamRequest {
  model: string
  messages: LLMMessage[]
  tools?: LLMTool[]
  maxTokens?: number
  thinking?: boolean
  /** Thinking level — Anthropic 4.5-opus/4.6+ / OpenAI / Gemini consumption; see ProviderModel.thinkingLevel */

  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  /** Accurate thinking about budgets — old Claude 4.x (legacy budget_tokens) / Gemini accurate coverage */

  thinkingBudgetTokens?: number
  /** Session ID — OpenAI prompt_cache_key (shared prefix cache with session) */

  conversationId?: string
  /** OpenAI service_tier: "priority" enables priority inference */

  serviceTier?: 'priority' | 'default'
  /** Anthropic beta headers — such as context-1m, interleaved-thinking, etc. */

  anthropicBetas?: string[]
}

/** Provider interface — each SDK implements this interface */

export interface LLMProvider {
  readonly name: string

  /** Return async iterator of streaming events */

  stream: (request: LLMStreamRequest) => AsyncIterable<LLMStreamEvent>
}

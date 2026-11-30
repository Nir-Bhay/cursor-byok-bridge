# Change Log

All notable changes to the Cursor++ BYOK extension are documented here.

Format follows [Keep a Changelog](http://keepachangelog.com/).

## [0.0.7]

### Added

- Real-time streaming preview for Edit tool: Aligned with official frame sequence `partialToolCall` → `editToolCallDelta` → `toolCallStarted`. File names and diff edits are displayed immediately during the LLM streaming phase rather than waiting for tool completion.
- Full-chain Thinking retention: Thinking blocks across Anthropic (`signature`), OpenAI Responses (`encrypted_content`), and Gemini (`thoughtSignature`) are accurately captured, stored, and round-tripped.
- Cross-provider thinking downgrade: When switching models across providers and the `(provider:model)` tuple mismatches, thinking blocks gracefully downgrade to plain text, preventing signature incompatibility 400 errors.
- Typed Proto Schema builder: `buildToolCall` uses a registry mapping for 23 `ToolCallSchema` types instead of untyped JS objects, ensuring nested protobuf submessages serialize correctly.
- UI Toast notification system: Clear toasts for Save success/failure and validation errors with specific model and field identifiers, replacing silent failures.
- Comprehensive Thinking configuration: Frontend categorizes Level/Budget options by provider → passes to client → server override → maps to LLM API parameters (`Anthropic adaptive/enabled`, `OpenAI reasoning_effort`, `Gemini thinkingLevel`).
- Mandatory `maxOutputTokens`: Frontend and backend validation replaces hardcoded 8192 defaults.
- Checkpoint committed/draft separation: Provider errors no longer overwrite the committed restoration baseline.
- Anthropic prompt caching: Aligned with Claude Code strategy (marking system prompt and latest user message with `cache_control ephemeral` breakpoints), enabling 0.1x cache read pricing from the second turn onward.
- OpenAI prompt caching: Set `prompt_cache_key = conversationId` (Chat + Responses), aligning with Codex CLI to share prefix cache within the same session.
- Custom Headers: `ProviderEntry.headers` field supports arbitrary custom request headers (e.g., `anthropic-beta`), consumed across all providers with real-time UI JSON validation.
- User-Agent alignment: Anthropic uses Claude Code UA, OpenAI Responses uses Codex CLI UA, with defaults overridable by custom headers.
- Idle hint: Injects `thinkingCompleted(0)` signals during latency windows, resolving perceived UI freezes for models with delayed tool-use streaming (such as GLM).

### Changed

- Edit tool renaming: Renamed `StrReplace` → `Edit` (aligned with Claude Code), preserving the `old_string`/`new_string` single edit schema.
- Enhanced Edit description: Added Read prerequisite notice, line number prefix guidance, and consecutive line merging recommendations.
- Shell tool description: Added references to "use Edit instead" replacing removed `StrReplace`.
- Unified diff generation: `ApplyPatch` utilizes the standard `diff` library (`structuredPatch`) instead of custom LCS implementation.
- Config-driven System prompt: Thinking detection uses `promptProfile.thinking` boolean rather than string-matching `modelId.includes('opus')`.
- Model selector context label: Clean formatting for context window limits (e.g., `1048567` → `"1M"`).
- OpenAI Responses tool parameter architecture: Done-first architecture (`item.arguments` as authoritative source) with delta streaming to UI, matching Codex CLI architecture.
- Upgraded `@anthropic-ai/sdk` to 0.91.1 for `CacheControlEphemeral` type support.

### Fixed

- Missing file name in Edit card: Fixed `partialToolCall` emission timing so the file path is dispatched immediately upon detection.
- Missing stream preview in Edit card: Restored `editRuntime` fallback delta and `conversationRuntime` real-time streaming, emitting content at 30 chars/frame to mirror native typing effects.
- Multi-turn Thinking 400 error: Resolved dropped thinking blocks in `toAnthropicMessage`; safely fallbacks to text without signatures (fixing DeepSeek v4 Pro and Anthropic-compatible endpoints).
- OpenAI Responses cross-provider 400: Avoids synthesizing `ResponseReasoningItem` prefixed with `rs_`, only forwarding reasoning items with valid signatures from the same provider.
- Empty tool parameters in OpenAI Responses: Handles non-streaming argument emission from models like Codex-Spark by populating arguments upon `output_item.done`.
- Windows EOL normalization: Comprehensive LF normalization pipeline across Edit/Write tools (preserving BOM, normalizing `\r\n` and bare `\r`, and restoring original file EOL on write-back).
- Silent provider save failure: Pinpoints validation errors to specific models and fields, auto-expanding invalid model cards.
- String concealing in obfuscator: Used spread syntax in `toast.tsx` to prevent `$store` identifiers from getting mangled.
- Fuzzy search click focus issue: Fixed `mousedown.prevent` preventing blur from triggering `x-effect` updates using microtask scheduling.
- UI freeze during model lag: For models with non-streaming tool use, dispatches `thinkingCompleted(0)` so Cursor transitions smoothly from streaming to "Generating response".

## [0.0.6]

### Fixed

- Fixed empty model string error (`Model '' was not found in ~/.ccursor/providers.json`) when cloud control configurations were empty.

## [0.0.5]

### Added

- Added support for OpenAI Responses provider endpoint type.
- Added client-side error wrapping for LLM failures, preventing error payloads from polluting chat messages and enabling retry workflows.

### Changed

- Streamlined UI by removing confusing legacy configuration fields.
- Replaced default browser select elements with custom theme-compliant components.
- Multi-variant mapping for model display.
- Enhanced hot reload to promptly refresh model lists upon saving.
- Granular logging per instance.

### Fixed

- Revert behavior: Ensures LLM context discards rolled-back content cleanly.
- Subagents correctly inherit models configured for parent agents.
- Corrected tool definitions to resolve persistent `DUMMY_TOOL_RESULT` errors with Qwen models.
- Substantially improved diff rendering and file edit actions for GPT models.
- Resolved login issues in Cursor when BYOK Mode is switched off.

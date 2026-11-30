// Compatibility and heuristic constants shared across the agent runtime.
//
// Categorization:
// - compatibility default: chosen to match stable Cursor client behavior and avoid idle stalls
// - heuristic: local compaction policy, not protocol-defined by Cursor
// - UX timeout: conservative defaults for interactive tool execution

// Keep the agent stream active under common ~5s idle UI/proxy thresholds.
// This is a compatibility/UX interval, not a Cursor protocol requirement.
export const AGENT_HEARTBEAT_INTERVAL_MS = 4_000;

// Foreground shell commands should finish promptly during an agent turn.
// Longer operations should explicitly opt into background-style execution.
export const SHELL_DEFAULT_TIMEOUT_MS = 30_000;

// Cursor shell exec args support a much larger hard timeout for long-running commands.
// Keep aligned across started/exec arg builders.
export const SHELL_HARD_TIMEOUT_MS = 86_400_000;

// Forwarded to Cursor shell exec args to avoid overly large inline file output payloads.
// Compatibility-oriented default in the current implementation.
export const SHELL_FILE_OUTPUT_THRESHOLD_BYTES = 40_000n;

// Cursor shell timeout behavior enum value.
//
// IMPORTANT: Align agent.v1.TimeoutBehavior enum for 3.0.16 proto:

//   UNSPECIFIED = 0
//   CANCEL = 1
//   BACKGROUND = 2 ← here

//
// Bug history: This constant was originally 1, corresponding to CANCEL, causing the Cursor client to call the shell tool

// Misidentified as "cancelled" status, UI triggers fallback to display "Command failed to generate".

// After correcting to 2 (BACKGROUND), the shell tool call is displayed as a normal background execution state in the UI.

// See the Round D record in analysis/checkpoint-revert-protocol.md for details.

export const SHELL_TIMEOUT_BEHAVIOR_BACKGROUND = 2;

// Idle window period idle hint: When there are no new events for a long time after the model outputs text,

// Inject thinkingCompleted to let the client go from streaming_text to waiting_server_next,

// The next heartbeat will trigger the "Generating response" status display.

// Avoid less compatible model providers (such as GLM not streaming tool_use) causing the UI to look stuck.

export const IDLE_HINT_AFTER_MS = 3_000;

// Heuristic compaction policy:
// preserve more recent turns uncompressed so continuation quality keeps short-term state.
// These values are local policy choices, not protocol-defined by Cursor.
export const COMPACTION_MEDIUM_BODY_THRESHOLD = 2;
export const COMPACTION_MEDIUM_BODY_KEEP_TAIL = 2;
export const COMPACTION_LONG_BODY_THRESHOLD = 8;
export const COMPACTION_LONG_BODY_KEEP_TAIL = 6;
// In addition to the number of lines, give tail a volume upper limit (proportion to the context window). After compression, there will be enough room to run for several more rounds.

export const COMPACTION_TAIL_BUDGET_RATIO = 0.25;

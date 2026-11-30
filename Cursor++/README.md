# Cursor++ Extension

Cursor++ is the VS Code / Cursor extension package that runs the local BYOK bridge server, manages provider routes, renders the sidebar configuration webview, and mediates ConnectRPC agent communication.

---

## Directory Structure

```text
Cursor++/
  ├── src/
  │   ├── app/           # React Webview for the sidebar configuration panel
  │   ├── extension.ts   # VS Code extension entry point (registers commands & views)
  │   └── server/        # Fastify + ConnectRPC local proxy server
  │       ├── agents/    # Agent execution loop, stall detection, heartbeat pump
  │       ├── bidi/      # BidiAppend binary and hex streaming handlers
  │       ├── providers/ # OpenAI, Anthropic, Gemini, and OpenAI-compatible adapters
  │       ├── tools/     # MCP invocation, tool normalization, Bash aliases
  │       └── tests/     # Unit and integration tests (Vitest)
  ├── esbuild.js         # Production bundling script
  ├── package.json       # Dependencies and extension manifest
  └── tsconfig.json      # TypeScript compiler configuration
```

---

## Development & Testing

### 1. Install Dependencies

```bash
pnpm install
```

### 2. Run Type Checks

```bash
pnpm run check-types
```

### 3. Run Test Suite

Tests use Vitest. Point `CURSOR_APP_ROOT` to your local Cursor resources directory so native bindings (like `@vscode/sqlite3`) load properly:

```bash
# Windows PowerShell
$env:CURSOR_APP_ROOT="C:\Users\YOUR_USERNAME\AppData\Local\Programs\cursor\resources\app"
pnpm test

# macOS
export CURSOR_APP_ROOT="/Applications/Cursor.app/Contents/Resources/app"
pnpm test

# Linux
export CURSOR_APP_ROOT="/opt/Cursor/resources/app"
pnpm test
```

### 4. Build for Production

```bash
node esbuild.js --production
```

Outputs the bundled extension server and webview assets to `dist/`.

---

## Key Resilience Features

- **Heartbeat Pump:** `drainExecStreamCloseWithHeartbeat` and `iterateWithHeartbeat` keep the SSE connection alive during slow thinking tokens and long CLI/MCP commands.
- **Tool Error Isolation:** `ExecToolClientError` returns structured execution feedback to the LLM instead of triggering `AgentRunAbortedError`.
- **Dynamic MCP Unwrapping:** Supports nested `namespace`/`toolName` parameters and resolves fuzzy tool prefixes automatically.
- **Command Aliases:** `bash` and `Bash` map transparently to the workspace's default terminal executor.
- **Provider Context Hard Caps:** Enforces configured token thresholds to avoid 400 Bad Request payload errors on compact models.

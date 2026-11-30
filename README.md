<p align="center">
  <img src="ccursor.png" width="110" alt="Cursor BYOK Bridge" />
</p>

<h1 align="center">Cursor BYOK Bridge (Enhanced Edition)</h1>

<p align="center">
  <strong>Local ConnectRPC-to-LLM Protocol Bridge &amp; Bring-Your-Own-Key Extension for Cursor IDE</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Cursor-3.31%2B%20Compatible-blue" alt="Cursor Compatible" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18-brightgreen" alt="Node.js 18+" />
  <img src="https://img.shields.io/badge/License-AGPL--3.0-orange" alt="AGPL-3.0 License" />
</p>

---

> **Educational & Research Purpose Notice:** This project is an open-source local protocol translation layer built strictly for **educational study, API interoperability research, and personal development testing**. Please read the full [Legal & Educational Disclaimer](#legal--educational-disclaimer) before using or modifying this software.

---

## Overview

**Cursor BYOK Bridge** is a local extension and protocol adapter that translates Cursor IDE's internal ConnectRPC/protobuf agent traffic into standard REST/streaming calls for external LLM APIs (OpenAI, Anthropic, Google Gemini, DeepSeek, Packet.ai, CommandCode, OpenRouter, Ollama, and any OpenAI-compatible endpoint).

This enhanced fork resolves protocol changes in newer Cursor releases (3.30.8 – 3.31.17+), eliminates multi-minute stall drops, introduces resilient tool execution pipelines for MCP/CLI workflows, and supports reasoning models with extended 1M context windows.

---

## Key Enhancements & Resilience Engine

| Area | Implementation & Impact |
|---|---|
| **Cursor 3.30.8+ / 3.31.17+ Bidi Protocol** | Decodes `BidiAppend` payloads sent via `dataBinary` (`Uint8Array`) alongside legacy hex `data`, preventing 30-second `"Planning next moves"` timeouts without patching `cursor-agent-host`. |
| **Stall Detector & Heartbeat Pump** | Streams background heartbeats via `drainExecStreamCloseWithHeartbeat` and `iterateWithHeartbeat` during long thinking phases, slow TTFB, or long CLI runs. Stops Cursor from dropping into continuous `"Reconnecting..."` loops. |
| **`ExecToolClientError` Isolation** | Distinguishes genuine user aborts (`AgentRunAbortedError`) from client tool execution failures (`ExecToolClientError`). Tool crashes (such as expired MCP tokens, script errors, or non-zero exit codes) report structured tool errors back to the model rather than killing the entire agent run. |
| **Dynamic MCP & Subagent Routing** | Unwraps nested MCP payloads (`namespace`/`toolName`), supports flexible server/tool prefix matching, and maps uncurried arguments cleanly to handle dynamic MCP tool servers (like AWS MCP, Git MCP, and database connectors). |
| **Unified Command Execution Aliases** | Normalizes `bash`, `Bash`, `run_command`, and `run_terminal_command` across tool catalogs and runtime executors so models using alternative shell invocation formats execute without errors. |
| **1M Context & Smart Compaction** | Supports true 1M context windows for capable providers (CommandCode, Packet 1017) while enforcing hard token caps on 128k/131k models (such as 100milionseek) to prevent 400 bad request overflows. Multi-turn KV state tracking prevents state desync. |
| **Real-Time Reasoning Streaming** | Captures `delta.reasoning_content` (DeepSeek, CommandCode, vLLM, Ollama), `delta.reasoning` (OpenRouter/OpenAI), `delta.thought`/`thinking`, and inline `<think>...</think>` tags, routing them directly into Cursor's native collapsible thinking UI. |
| **Undici Keepalive & Socket Pooling** | Uses a dedicated Undici HTTP Agent with keepalive timeouts, socket pooling, and automatic retry guards for upstream drops and split chunk reassembly. |

---

## Architecture

```text
Cursor IDE (Renderer + Extension Host)
  │
  ├─ Renderer / Agent Host (ConnectRPC + REST)
  │    └─ Intercepted & routed to local HTTP/1.1 bridge
  │
  └─ Cursor BYOK Bridge (Localhost @ 127.0.0.1:39831)
       ├─ Fastify + ConnectRPC Server
       ├─ BidiService (supports both hex `data` & binary `dataBinary`)
       ├─ Agent Runtime & Execution Pump:
       │    ├─ Stall Detector & Heartbeat Generator
       │    ├─ Tool Runtime (MCP routing, Bash aliases, ExecClient isolation)
       │    └─ Conversation Compaction & Pending KV Tracker
       ├─ LLM Provider Adapters:
       │    ├─ OpenAI Chat & Responses API (+ reasoning_content / <think>)
       │    ├─ Anthropic Messages API (adaptive thinking + effort levels)
       │    └─ Google Gemini SDK (thought signatures & streaming)
       └─ Local Config (~/.ccursor/providers.json, routes.json)
```

---

## Supported Providers & Endpoints

- **OpenAI:** Official GPT-4o, o1, o3, o4 series via Chat Completions & Responses API.
- **Anthropic:** Claude 3.5 Sonnet, Claude 3.7 Sonnet (with extended thinking and `xhigh` effort levels).
- **Google Gemini:** Gemini 2.0 Flash, Gemini 2.5 Pro via the official `@google/genai` SDK.
- **Packet.ai:** DeepSeek V4.1 Flash, MiniMax M3.1 Flash, and high-speed reasoning endpoints.
- **CommandCode:** 1M context reasoning models with dynamic MCP routing.
- **DeepSeek Direct & Third-Party Aggregators:** DeepSeek V3 / R1, 100milionseek, OpenRouter, Groq, Together AI, SiliconFlow, Fireworks, Ollama, LM Studio, vLLM, SGLang.

---

## Configuration

Configuration files are stored in `~/.ccursor/` (`%USERPROFILE%\.ccursor\` on Windows):

| File | Purpose |
|---|---|
| `providers.json` | Provider endpoints, API credentials, model IDs, token limits, and thinking options |
| `routes.json` | Active BYOK mode toggle and endpoint routing table |
| `models-catalog.json` | Local model metadata cache for sidebar autocomplete |

### Configuration Example (`providers.json`)

```json
{
  "$schemaVersion": 1,
  "providers": [
    {
      "id": "packet-ai",
      "name": "Packet AI",
      "type": "openai-chat",
      "baseUrl": "https://api.packet.ai/v1",
      "auth": {
        "kind": "apiKey",
        "value": "YOUR_PACKET_API_KEY"
      },
      "models": [
        {
          "id": "deepseek-ai-deepseek-v4-1-flash-1017",
          "apiModel": "deepseek-ai-deepseek-v4-1-flash-1017",
          "displayName": "DeepSeek V4.1 Flash (Packet 1M)",
          "contextTokenLimit": 1000000,
          "maxOutputTokens": 8192,
          "thinking": true,
          "defaultOn": true
        },
        {
          "id": "minimaxai-minimax-m3-1-flash",
          "apiModel": "minimaxai-minimax-m3-1-flash",
          "displayName": "MiniMax M3.1 Flash",
          "contextTokenLimit": 1000000,
          "maxOutputTokens": 8192,
          "thinking": false,
          "defaultOn": true
        }
      ]
    },
    {
      "id": "commandcode",
      "name": "CommandCode",
      "type": "openai-chat",
      "baseUrl": "https://api.commandcode.ai/v1",
      "auth": {
        "kind": "apiKey",
        "value": "YOUR_COMMANDCODE_API_KEY"
      },
      "models": [
        {
          "id": "commandcode-deepseek-v4-1",
          "apiModel": "deepseek-v4.1",
          "displayName": "DeepSeek V4.1 (CommandCode 1M)",
          "contextTokenLimit": 1000000,
          "maxOutputTokens": 8192,
          "thinking": true,
          "defaultOn": true
        }
      ]
    },
    {
      "id": "100milionseek",
      "name": "100milionseek",
      "type": "openai-chat",
      "baseUrl": "https://100milionseek.top/v1",
      "auth": {
        "kind": "apiKey",
        "value": "YOUR_HMS_API_KEY"
      },
      "models": [
        {
          "id": "deepseek-v4.1-flash-free",
          "apiModel": "deepseek-v4.1-flash-free",
          "displayName": "DeepSeek V4.1 Flash (128k)",
          "contextTokenLimit": 131072,
          "maxOutputTokens": 8192,
          "thinking": true,
          "defaultOn": true
        }
      ]
    }
  ]
}
```

> **Context Limit Note:** Always match `contextTokenLimit` to the provider's upstream threshold. Models with a 128k/131k ceiling (like `100milionseek`) will reject oversized conversation histories with a 400 error if configured for 1M. Cap those models at `131072`.

---

## Quick Start & Installation

### Prerequisites

- **Cursor IDE** (tested up to v3.31.17)
- **Node.js** `>= 18`
- **pnpm** (`npm install -g pnpm`)

### 1. Build Extension from Source

```bash
git clone https://github.com/Nir-Bhay/cursor-byok-bridge.git
cd cursor-byok-bridge/Cursor++

# Install dependencies and run tests
pnpm install
$env:CURSOR_APP_ROOT="C:\Users\YOUR_USERNAME\AppData\Local\Programs\cursor\resources\app" # Adjust path to your Cursor app root
pnpm test

# Check TypeScript types
pnpm run check-types

# Compile production bundle
node esbuild.js --production
```

Compiled extension and webview output will be generated in `Cursor++/dist/`.

### 2. Deploy Extension to Cursor

1. Copy the contents of `Cursor++/dist/` directly into your Cursor installation's extension folder:
   - **Windows:** `%LOCALAPPDATA%\Programs\cursor\resources\app\extensions\cursor2plus\dist\` (or your custom Cursor installation directory).
   - **macOS:** `/Applications/Cursor.app/Contents/Resources/app/extensions/cursor2plus/dist/`
   - **Linux:** `/opt/Cursor/resources/app/extensions/cursor2plus/dist/`
2. Restart Cursor IDE.
3. Open the **Cursor++ Control Panel** from the left Activity Bar to configure your models and toggle BYOK on.

---

## Troubleshooting Guide

### 1. Persistent "Reconnecting..." Status
- **Cause:** Upstream LLMs during deep thinking or long-running shell/MCP tasks take time before returning the first token, causing the client socket to time out.
- **Fix:** Ensure you have deployed the latest build (`cc6e1f2` or later). The bridge includes a heartbeat pump (`drainExecStreamCloseWithHeartbeat`) that keeps the SSE channel alive throughout long background tasks and thinking stretches.

### 2. "[failed_precondition] Thinking configuration incomplete"
- **Cause:** The provider endpoint does not support `thinking` parameters (or `reasoning_effort`) in the request payload.
- **Fix:** In the Cursor++ sidebar or `providers.json`, toggle `thinking: false` for models that do not accept reasoning parameters, or verify the endpoint supports DeepSeek/o1 thinking schemas.

### 3. Agent Stops or Shows Aborted After Tool Runs
- **Cause:** A tool (such as an AWS MCP server, bash command, or file edit) threw a non-zero exit code or network error. Older versions treated these throws as fatal agent aborts.
- **Fix:** The bridge catches `ExecToolClientError` separately from `AgentRunAbortedError`. The error message is formatted as a tool execution result and fed back to the model so it can diagnose and recover automatically.

### 4. Expired MCP OAuth Credentials (e.g., AWS MCP Server)
- **Cause:** Cloud MCP tools require active session tokens. When credentials expire, tools fail to execute.
- **Fix:** Re-authenticate the server under **Cursor Settings -> Tools & MCP**, or refresh your CLI token. The bridge flags expired authentication directly in the tool response instead of crashing the conversation.

### 5. "Planning next moves" Timeout on Newer Cursor Builds
- **Cause:** Cursor versions 3.30.8+ send `BidiAppend` commands via raw binary (`dataBinary`) rather than hex strings.
- **Fix:** Make sure you are running the compiled extension from this repository, which handles binary protobuf decoding out of the box.

---

## Legal & Educational Disclaimer

1. **Educational & Research Intent:** This repository and all accompanying code are provided strictly for **educational purposes, protocol interoperability research, and local development testing**. It demonstrates how local RPC proxies translate between structured editor agent protocols and public LLM APIs.
2. **No Affiliation:** This project is an independent open-source effort and is **not affiliated with, endorsed by, sponsored by, or connected to Anysphere Inc. (Cursor)** or any third-party LLM provider mentioned in the documentation. All trademarks, product names, and logos are the property of their respective owners.
3. **Compliance & Responsibility:** Users are solely responsible for ensuring that their use of this software complies with all applicable laws, third-party API terms of service, and end-user license agreements (EULAs). Do not use this tool in any way that violates platform terms, circumvents paid entitlements improperly, or infringes intellectual property rights.
4. **No Warranties:** This software is provided **"AS IS"**, without warranty of any kind, express or implied, including but not limited to the warranties of merchantability, fitness for a particular purpose, and non-infringement. In no event shall the authors or copyright holders be liable for any claim, damages, or other liability arising from the use of this software.

---

## License & Attribution

Licensed under the [AGPL-3.0-or-later](LICENSE) license.

- **Upstream Attribution:** Based on [CometixSpace/CCursor](https://github.com/CometixSpace/CCursor) (AGPL-3.0-or-later). All modifications in this fork are documented in the git history and maintained strictly for educational study, protocol research, and compatibility testing.
- See [DISCLAIMER.md](DISCLAIMER.md) for the full legal and educational notice.

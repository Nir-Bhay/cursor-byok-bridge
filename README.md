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

**Cursor BYOK Bridge** is a local extension and protocol adapter that translates Cursor IDE's internal ConnectRPC/protobuf agent traffic into standard REST/streaming calls for external LLM APIs (OpenAI, Anthropic, Google Gemini, DeepSeek, OpenRouter, Ollama, and any OpenAI-compatible endpoint).

This enhanced fork resolves critical compatibility issues in newer Cursor releases (3.30.8 – 3.31.17+) and upgrades both the streaming engine and the sidebar control panel.

### Key Enhancements Over Upstream

| Area | Improvement |
|---|---|
| **Cursor 3.30.8+ / 3.31.17+ Bidi Protocol** | Natively decodes `BidiAppend` payloads sent via `dataBinary` (`Uint8Array`) alongside legacy hex-encoded `data`, eliminating 30-second `"Planning next moves"` timeouts without binary patching `cursor-agent-host`. |
| **Real-Time Reasoning Streaming** | Captures `delta.reasoning_content` (DeepSeek, CommandCode, vLLM, Ollama), `delta.reasoning` (OpenRouter/OpenAI), `delta.thought`/`thinking`, and inline `<think>...</think>` blocks, streaming them directly as `thinking_delta` / `thinking_done` events into Cursor's native collapsible thinking UI. |
| **Anthropic `xhigh` Effort Support** | Fixes `mapThinkingLevelToAnthropicEffort` so `xhigh` maps directly to Anthropic SDK's `'xhigh'` tier instead of collapsing into `'max'`. |
| **Long Tool-Chain Compaction Fix** | Prevents infinite auto-compaction loops during long multi-round agent tool chains using token-aware tail budgeting and CJK-accurate token estimation. |
| **Polished Control Panel UI** | Adds a live filter box for fetched remote models, `✓` indicators for already-added models, a `Test` connection button with model count feedback, `Thinking` badges on model cards, and smart auto-defaults (`contextTokenLimit: 128000`, `maxOutputTokens: 8192`, auto-formatted display names) so adding custom models never blocks on empty-field validation errors. |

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
       ├─ Conversation Runtime & Compaction Engine
       ├─ LLM Provider Adapters:
       │    ├─ OpenAI Chat & Responses API (+ reasoning_content / <think>)
       │    ├─ Anthropic Messages API (adaptive thinking + effort levels)
       │    └─ Google Gemini SDK (thought signatures & streaming)
       └─ Local Config (~/.ccursor/providers.json, routes.json)
```

---

## Supported Providers & Endpoints

- **OpenAI** (Chat Completions & Responses API)
- **Anthropic** (Claude Messages API with adaptive thinking & prompt caching)
- **Google Gemini** (`@google/genai`)
- **OpenAI-Compatible Providers:** DeepSeek, OpenRouter, CommandCode, Groq, Together AI, SiliconFlow, Fireworks, Ollama, LM Studio, vLLM, SGLang

---

## Quick Start

### Prerequisites

- **Cursor IDE** (tested up to v3.31.17)
- **Node.js** `>= 18`
- **pnpm** (`npm install -g pnpm`)

### 1. Build from Source

```bash
git clone https://github.com/Nir-Bhay/cursor-byok-bridge.git
cd cursor-byok-bridge/Cursor++

pnpm install
pnpm run check-types
node esbuild.js --production
```

This outputs the compiled extension and webview bundle into `Cursor++/dist/`.

### 2. Install & Deploy Extension

1. Run the installer from the `installer/` directory (or deploy `Cursor++/dist/*` into your Cursor installation's `resources/app/extensions/cursor2plus/dist/` directory).
2. **Windows Note:** If Cursor is installed in a directory with administrator-only ACLs (causing `EPERM` errors), run the installer from an elevated PowerShell/CMD session or grant your user account write access to the Cursor installation folder.
3. Restart Cursor IDE and open the **Cursor++ Control Panel** from the left Activity Bar.

---

## Configuration

Configuration files live in `~/.ccursor/` (`%USERPROFILE%\.ccursor\` on Windows):

| File | Purpose |
|---|---|
| `providers.json` | Provider endpoints, API keys, model IDs, context limits, and thinking flags |
| `routes.json` | Active BYOK mode toggle and endpoint routing table |
| `models-catalog.json` | Local model metadata cache for autocomplete |

### Example `providers.json`

```json
{
  "$schemaVersion": 1,
  "providers": [
    {
      "id": "deepseek-direct",
      "name": "DeepSeek",
      "type": "openai-chat",
      "baseUrl": "https://api.deepseek.com/v1",
      "auth": {
        "kind": "apiKey",
        "value": "sk-your-api-key-here"
      },
      "models": [
        {
          "id": "deepseek-reasoner",
          "apiModel": "deepseek-reasoner",
          "displayName": "DeepSeek Reasoner",
          "contextTokenLimit": 128000,
          "maxOutputTokens": 8192,
          "thinking": true,
          "defaultOn": true
        }
      ]
    }
  ]
}
```

---

## Troubleshooting

| Symptom | Cause & Solution |
|---|---|
| **`EPERM` during install on Windows** | Cursor folder requires elevated permissions. Run terminal as Administrator or update folder ACLs. |
| **Chat stuck on "Planning next moves"** | Cursor 3.30.8+ sends `BidiAppend` via `dataBinary`. Make sure you are running the updated build from this repository which natively decodes `dataBinary`. |
| **Remote-SSH / GitHub Codespaces not routing** | Remote windows fall back to local `cursor-always-local` (`legacy` topology) so requests reach your local BYOK server. Make sure BYOK is **ON** and click **Reload Window** once if you toggled BYOK after opening the remote window. Also ensure you are using the updated `dataBinary`-compatible build. |
| **No thinking animation on reasoning models** | Ensure you built `Cursor++` from this repo (`openai-chat.ts` streams `reasoning_content` and `<think>` tags as `thinking_delta`). |
| **Cannot sign in to Cursor account** | Click **Switch to Official** in the Control Panel sidebar, complete sign-in, then switch BYOK back ON. |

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

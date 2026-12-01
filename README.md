# Bilingual Bridge v2.9 (Pure-English Agent Context / Local Chinese Proxy UI)

Global Antigravity configuration engineered so the **backend engineering agent operates strictly in English**, keeping non-English text isolated to the local user interface and local documentation mirrors rather than polluting `AGENTS.md`, backend conversation context, or tool call history.

## 0. Local Chinese Proxy Chat Frontend (v2.9.0, Recommended Daily UI)

Launch `launchers\start-chat-frontend.cmd` (or `node tools/chat-frontend.mjs --open`) to open `http://127.0.0.1:18924`:
- **Direct Chinese Input & Chinese-Only Display**: Type Chinese directly in the chat box (`Ctrl+Enter` to send) with zero copy-paste and zero clipboard writes.
- **Sticky-Bottom Auto-Scroll**: The message pane auto-scrolls only when already near the bottom (`<= 60 px`) and skips unchanged poll rebuilds so scrolling up to read history is preserved across polls, while switching conversations or sending a message jumps to the bottom.
- **IDE-Visible Conversations & Turns**: Creates conversations directly via `StartCascade` (`source: CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT`, `projectEnvConfig` / `workspaceUris`), sets pure-English titles via `UpdateConversationAnnotations`, and delivers both initial and follow-up turns via `SendUserCascadeMessage` (`CORTEX_STEP_TYPE_USER_INPUT`) so every turn renders visibly in the Antigravity app. To see a conversation in the Antigravity desktop sidebar, select the matching workspace in `chat-frontend` and open that same workspace folder in Antigravity (the sidebar groups conversations by open project).
- **Authenticated Workspace Selector & Badges**: When `enableWorkspaceDiscovery` is enabled, reads local workspace definitions (`~/.gemini/config/projects/*.json` with home path masked to `~` and raw URIs omitted) behind the `X-Bridge-Token` session header (`GET /api/workspaces`), binds new conversations to the selected `projectId`, and displays workspace/model badges per conversation.
- **Per-Conversation Permission Mode & Idle-Gated Switching (Model Tier Fixed at Creation)**:
  - **Permission Mode (Conversation Annotation)**: Choose Review (`AGENT_PERMISSION_PRESET_REQUEST_REVIEW`) or Turbo (`AGENT_PERMISSION_PRESET_TURBO`, default) when creating a new conversation. On the Connect RPC path, `createWorkerConversation()` writes `annotations.permissionPreset` via `UpdateConversationAnnotations` (`mergeAnnotations: true`) immediately after `StartCascade` and before `SendUserCascadeMessage` — never mutating global `UpdatePermissionSettings` (global temporary switching remains solely as the legacy CLI fallback when Connect RPC is unavailable).
  - **Idle-Gated Mid-Conversation Switching (`POST /api/conversations/:id/permission`)**: Existing conversations allow switching permission mode whenever the polled conversation status is `idle` (`RUN_STATE_IDLE`). `setConversationPermissionPreset()` rejects active/running turns with HTTP `409` (the UI displays a Chinese notice and reverts the selector) and verifies persistence via `GetAllCascadeTrajectories` (`trajectorySummaries[cascadeId].annotations.permissionPreset`) read-back. `GET /api/conversations/:id/poll` reads `runState` from `GetConversation` and the actual `annotations.permissionPreset` from `GetAllCascadeTrajectories` `trajectorySummaries` first, falling back to legacy `executorMetadatas` or local metadata.
  - **Model Tier**: Select `flash_lite`, `flash` (default), or `pro` at conversation creation; `modelSelect` and the model badge remain read-only for existing conversations.
- **Slow-Provider Health Notice**: Authenticated `/api/health` surfaces `slowProvider` and `lastLatencyMs` when provider calls exceed `slowProviderThresholdMs` (`5000 ms`) or hit recent timeouts, displaying a warning state on the UI provider health badge.
- **In-Page Permission Approval Cards (Review Mode)**: Polls `GetCascadeTrajectory` for `CORTEX_STEP_STATUS_WAITING` steps, renders Chinese approval cards (tool name, action type, shell, translated description, and target/command) with **Approve Once** (`PERMISSION_SCOPE_ONCE`), **Allow This Exact Command in Conversation** (`PERMISSION_SCOPE_CONVERSATION` — persists approval for that exact command target for the rest of the conversation; broader workspace/project/global scopes are rejected at the HTTP layer), and **Deny** (`allow: false`) buttons backed by `HandleCascadeUserInteraction`.
- **Hard Outbound CJK & Secret Guard**: Every outgoing prompt (across `chat-frontend`, `web-composer`, and `zh2en`) is translated via the configured small model and MUST pass `hasCjk(outbound) === false` (covering CJK Unified Ideographs Ext A..J, Kangxi/Supplement Radicals, Bopomofo, Enclosed/Compatibility CJK, and Halfwidth/Fullwidth forms) before backend or clipboard delivery. High-confidence credentials/private keys are blocked from cloud translation and redacted from titles, logs, and errors.
- **Scoped Pure-English Worker Conversations**: Creates and tracks only conversations managed by `chat-frontend` (`404` for unmanaged conversation IDs and `400` for malformed/reserved IDs; no cross-session scanning of unrelated `brain/` directories), coalescing overlapping polls and committing index updates atomically. Propagates `ANTIGRAVITY_PROJECT_ID` strictly from explicit workspace selection, `chatProjectId`, `BILINGUAL_BRIDGE_CHAT_PROJECT_ID`, or `ANTIGRAVITY_PROJECT_ID`. Local chat history lives under `.state/chat-frontend/`, honors `stateRetentionDays` TTL pruning, supports per-conversation deletion (`DELETE /api/conversations/:id`), and can run purely in memory (`persistChatHistory: false`).
- **Security Hardening**: Enforced loopback-only bind (`127.0.0.1:18924`), strict `Host` header allowlist, exact-port `http:` `Origin`/`Referer` verification (`403`), CSP / `Cross-Origin-Resource-Policy: same-origin` / `X-Frame-Options: DENY` / `nosniff`, and timing-safe per-launch `X-Bridge-Token` verification on all `/api/*` data & mutation endpoints.

## 1. Architecture Overview (v2.9.0)

```text
1. Pre-Send Inbound (Local, BEFORE Antigravity)
   |- Proxy Chat Frontend (`launchers/start-chat-frontend.cmd`, http://127.0.0.1:18924)
   |- Web Composer (`launchers/start-web-composer.cmd`, http://127.0.0.1:18923, Host/Origin/CSRF hardened)
   |- Terminal CLI (`launchers/start-zh2en-cli.cmd`)
   `- Prefix Clipboard Watch (`launchers/start-clipboard-watch.cmd`, `zh:` prefix only, secret-filtered)
        |  Small Model Provider (local `openai-compatible` e.g. Ollama, or `gemini` / remote API)
        |  Converts non-English prompt -> pure English (retry-with-backoff + latency telemetry)
        v
2. Strict Zero-CJK Gate (`hooks/pre-invocation.mjs`, timeout 25s > shared deadline 21s)
   |- Pure English input -> silent pass-through (`{}`, no injected context)
   `- Raw CJK / fullwidth punctuation / Ext B anywhere (including code blocks) ->
      terminates BEFORE backend model runs, auto-translates + copies to clipboard via `errorMessage`
        v
3. Backend Agent (100% Pure English Context)
   |- Global `~/.gemini/config/AGENTS.md` -> 100% pure English engineering rules
   `- Reasons, calls tools, replies, and writes canonical English `.md`/`.txt` files
        v
4. Local Outbound Localization Layers (Isolated from Backend Context)
   |- `hooks/post-tool-use.mjs` (`write_file|edit_file`, timeout 45s > doc deadline 40s):
   |    Chunked + section-incremental mirror generator (`sibling` or `central` mode),
   |    sensitive-file & `.bilingualignore` filtering, path-hashed LRU+TTL manifest, returns `{}`
   `- `hooks/post-invocation.mjs` (timeout 30s > shared deadline 21s):
        Chunked EN->ZH translation with `glossary.json`, rendered via `systemMessage: ""` + `metadata.user_markdown`
        On failure: emits user-only error notice (`systemMessage: ""`) + records sanitized `.state/last-status.json`
```

## 2. Activation Runbook & Provider Configuration

The bridge ships in **standby mode** with local loopback defaults (`http://127.0.0.1:11434/v1`, `debugLog: false`) until credentials or a local OpenAI-compatible runtime are configured in `.env` or OS User Environment Variables:

1. **Choose & Activate a Provider**:
   - **Option A (Local Model — Recommended, zero cloud egress)**: Install Ollama / LM Studio, pull a lightweight model (e.g., `qwen2.5:3b`), and set in `.env`:
     ```dotenv
     BILINGUAL_BRIDGE_PROVIDER=openai-compatible
     BILINGUAL_BRIDGE_OPENAI_BASE=http://127.0.0.1:11434/v1
     BILINGUAL_BRIDGE_OPENAI_MODEL=qwen2.5:3b
     ```
   - **Option B (Gemini API)**: Copy `.env.example` to `.env` and set:
     ```dotenv
     BILINGUAL_BRIDGE_PROVIDER=gemini
     GEMINI_API_KEY=<your-gemini-api-key>
     ```
   - **Option C (Remote OpenAI-Compatible API)**: Set in `.env`:
     ```dotenv
     BILINGUAL_BRIDGE_PROVIDER=openai-compatible
     BILINGUAL_BRIDGE_OPENAI_BASE=https://api.example.com/v1
     BILINGUAL_BRIDGE_OPENAI_MODEL=<model-id>
     BILINGUAL_BRIDGE_OPENAI_KEY=<your-api-key>
     ```
2. **Manual Provider Switch**:
   - Edit `.env` (overrides `config.json` without modifying tracked files) or update `provider`, `model`, `openaiApiBase`, and `openaiModel` in `config.json`.
   - Changes take effect immediately on the next hook invocation or tool call (restart `chat-frontend.mjs` / `web-composer.mjs` if already running so the UI refreshes).
3. **Verify Offline + Live Smoke Test**:
   ```powershell
   node tools/self-test.mjs
   node tools/self-test.mjs --live
   ```
4. **Regenerate Docs Mirrors (optional, keeps `README.zh.md` in sync locally)**:
   ```powershell
   node tools/translate-file.mjs README.md --force
   ```

## 3. Privacy & Data Minimization Controls

- **Local-First Default**: `config.json` points to loopback `http://127.0.0.1:11434/v1` and sets `debugLog: false` by default (`BILINGUAL_BRIDGE_DEBUG=true` to opt in). Logs and status files mask the OS home directory as `~` and redact credential patterns.
- **No Unconditional Clipboard Scraping**: `tools/zh2en.mjs --watch` only processes clipboard entries explicitly prefixed with `zh:` / `ZH:` (unconditional `--watch-all` is removed), filters out high-confidence secrets/private keys, and requires `--allow-cloud` if used with a remote provider.
- **No Cross-Session Snooping**: `lib/agentapi.mjs` never scans unrelated conversations under `~/.gemini/antigravity/brain/`. `chat-frontend.mjs` strictly isolates API access to conversations created by `chat-frontend` itself and enforces `X-Bridge-Token` on workspace, conversation, and poll routes.
- **Path-Hashed & Bounded State**: `.state/file-mirrors.json` stores SHA-256 path hashes instead of plaintext filesystem paths and expires entries older than `stateRetentionDays` (default `7`). `.state/chat-frontend/` prunes expired conversations by `stateRetentionDays`, supports manual deletion, and supports ephemeral mode (`"persistChatHistory": false`).
- **Sensitive Document Exclusions**: Automatic mirroring skips `.ssh`, `.gnupg`, `.aws`, `.kube`, `secrets`, `.env*`, `*secret*`, `*credential*`, `*password*`, `*token*`, `*.pem`, `*.key`, and files matched by `.bilingualignore`.

## 4. Runtime Platform Verification

After setting credentials, verify the runtime platform contracts in a **fresh conversation**:

1. **Global rules file**: Confirm `~/.gemini/config/AGENTS.md` loads directly into `<RULE[user_global]>` (standalone Antigravity IDE uses `~/.gemini/AGENTS.md` or `~/.gemini/config/rules/*.md`).
2. **`errorMessage` isolation**: Send a short test CJK message in the native prompt -> confirm turn terminates immediately without model output, clipboard receives pure English, and no `PLANNER_RESPONSE` runs. Open a **new conversation** for clean pure-English context.
3. **`metadata.user_markdown` isolation**: Send a pure English prompt in a fresh conversation -> confirm Chinese translation renders inline below the English reply without entering backend context on the following turn.
4. **`PostToolUse` mirroring**: Ask the agent (in English) to write a sample `test-note.md` inside a non-excluded path -> confirm `test-note.zh.md` is created silently and `.state/last-status.json` records `PostToolUse: ok=true`.

## 5. Installation & Git Hygiene

- **Config Integration**: Place or symlink/junction this repository at `~/.gemini/config/bilingual-bridge`. Copy `examples/hooks.json.example` to `~/.gemini/config/hooks.json` and `examples/AGENTS.md.example` to `~/.gemini/config/AGENTS.md` (standalone Antigravity IDE uses `~/.gemini/AGENTS.md` or `~/.gemini/config/rules/*.md`) so Antigravity invokes `node bilingual-bridge/hooks/*.mjs` with pure-English global instructions.
- **Git Hygiene (`.gitignore`)**: `.env`, `.state/`, `mirrors/`, `archive/`, `*.log`, and all `*.zh.*` mirrors (including `README.zh.md`) are excluded from Git tracking so credentials, local state, and generated mirrors remain local.

## 6. Configuration Reference (Safe Defaults Active)

| Setting / Topic | Safe Default | Alternative & Guidance |
| :--- | :--- | :--- |
| **Provider / Privacy** | Local loopback `http://127.0.0.1:11434/v1` in `config.json` | Configure Gemini or a remote OpenAI-compatible API in `.env` when cloud translation is desired. |
| **Debug Logging** | `debugLog: false` | Set `"debugLog": true` or `BILINGUAL_BRIDGE_DEBUG=true` only while troubleshooting. |
| **Chat History** | `persistChatHistory: true`, `stateRetentionDays: 7` | Set `"persistChatHistory": false` for in-memory-only ephemeral sessions; delete any conversation anytime in the UI. |
| **Workspace Discovery** | `enableWorkspaceDiscovery: true` (authenticated + `~`-masked) | Set `"enableWorkspaceDiscovery": false` and configure `chatProjectId` manually to avoid reading `~/.gemini/config/projects/*.json`. |
| **Mirror Storage Policy** | `mirrorStorageMode: "sibling"` (`foo.md` -> `foo.zh.md`) | Set `"mirrorStorageMode": "central"` in `config.json` to keep `*.zh.*` files out of project directories. |
| **Shell-Created Files** | Automatic mirroring covers `write_file\|edit_file` | Run `node tools/reconcile-mirrors.mjs <dir> --apply` after shell scripts generate docs. |

## 7. Directory Layout

```text
~/.gemini/config/
|- AGENTS.md                          # 100% pure English global rules
|- hooks.json                         # PreInvocation (25s), PostToolUse (45s), PostInvocation (30s)
`- bilingual-bridge/                  # Repository root (or junction/symlink)
   |- LICENSE                         # GNU Affero General Public License v3.0 (AGPL-3.0)
   |- VERSION                         # 2.9.0
   |- CHANGELOG.md                    # Release history
   |- README.md                       # Canonical English documentation (README.zh.md is gitignored)
   |- config.json                     # Central settings (privacy-first local defaults)
   |- glossary.json                   # Shared EN -> ZH terminology glossary
   |- .env.example                    # Provider credentials template
   |- examples/                       # Ready-to-copy hooks.json.example & AGENTS.md.example templates
   |- launchers/                      # One-click Windows .cmd launchers
   |- hooks/                          # pre-invocation.mjs, post-tool-use.mjs, post-invocation.mjs
   |- lib/                            # agentapi, config, state, clipboard, translator, mirror, providers/*
   `- tools/                          # chat-frontend, zh2en, web-composer, translate-file, reconcile-mirrors, self-test
```

## 8. License

Released under the [GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE).

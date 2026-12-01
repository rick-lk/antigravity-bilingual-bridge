# Changelog

All notable changes to the global Bilingual Bridge configuration are documented here.

## [2.9.0] - 2026-11-30

### Security & Reliability Hardening
- **Prototype-Pollution & Reserved-ID Defense (`lib/agentapi.mjs`, `lib/state.mjs`, `tools/chat-frontend.mjs`)**:
  - Hardened `isSafeConversationId()` to reject `Object.prototype` keys (`__proto__`, `constructor`, `prototype`, `toString`, etc.) and Windows reserved device names (`CON`, `NUL`, `AUX`, `PRN`, `COM1`..`COM9`, `LPT1`..`LPT9`), enforced `Object.hasOwn()` across `createStore`, `requireManagedConversation()`, and `getConversationSummaryAnnotations()`, and validated backend-returned `cascadeId` / `conversationId` values.
- **Mirror Symlink Escape & Source-Overwrite Protection (`lib/mirror.mjs`)**:
  - Updated `isEligibleForMirror()` to verify `fs.realpathSync()` targets against `mirrorExcludeDirs`, `mirrorExcludeNames`, `SENSITIVE_FILE_RE`, and `.bilingualignore` so symlinks/junctions cannot expose excluded files.
  - Hardened `mirrorFile()` to refuse writing through symbolic links and refuse overwriting its own canonical input file (lexically or via `realpathSync`).
- **Expanded Zero-CJK Gate & `<USER_REQUEST>` Wrapper Hardening (`lib/state.mjs`, `lib/translator.mjs`)**:
  - Expanded `STRICT_CJK_TEST_RE` / `CJK_MATCH_RE` / `CJK_STRIP_RE` to cover Kangxi Radicals, CJK Radicals Supplement, Ideographic Description, Bopomofo, CJK Strokes, Enclosed CJK/Ideographs, CJK Compatibility, Hangul Jamo, Vertical/Compatibility/Small Forms, Halfwidth CJK/Katakana, Kana Supplement, and CJK Ext B..J.
  - Hardened `extractUserRequestText()` to strip platform metadata blocks first and match `<USER_REQUEST>` greedily across embedded `</USER_REQUEST>` literals and multi-block queued prompts.
- **HTTP Origin, Bind, Approval Scope, & DoS Crash Hardening (`tools/chat-frontend.mjs`, `tools/web-composer.mjs`)**:
  - Fixed `isAllowedOriginOrReferer()` to compare effective ports (`80` / `443` when omitted) over `http:` only, closing cross-origin port-`80`/`443` loopback bypasses; enforced loopback-only bind hosts (`127.0.0.1`, `localhost`, `::1`, `[::1]`) and timing-safe `X-Bridge-Token` comparison.
  - Replaced unguarded `decodeURIComponent()` route decoding with `safeDecodeUriSegment()` (`400`) and top-level async `try / catch` error handling (`400` on invalid JSON, `413` on oversized bodies, `redactSensitiveText()` on error messages), preventing malformed percent-encoded URLs from crashing the server process.
  - Restricted `POST /api/conversations/:id/approval` scopes to `PERMISSION_SCOPE_ONCE` and `PERMISSION_SCOPE_CONVERSATION` and validated `trajectoryId` via `isSafeConversationId()`.
- **Secret Redaction Symmetry, Outbound Guards, & CLI/RPC Hardening (`lib/config.mjs`, `lib/agentapi.mjs`, `tools/*`)**:
  - Aligned `redactSensitiveText()` with `containsSensitiveSecret()` (redacting JWTs, PEM private keys, `API_KEY=/SECRET=/TOKEN=/PASSWORD=` assignments, URL query secrets, `AKIA`/`ASIA` AWS keys, and `github_pat_` tokens); masked `os.homedir()` in workspace `name` and conversation titles; hardened `.env` parsing (`export`, UTF-8 BOM, inline comments).
  - Enforced cloud secret filtering and outbound zero-CJK checks in `web-composer.mjs` and `zh2en.mjs`, secret filtering in `enrichApprovals`, loopback-only `ANTIGRAVITY_LS_ADDRESS` / port range validation in `discoverLanguageServer()`, and `--` end-of-flags separation in CLI `agentapi` fallbacks.
- **Concurrency, Atomic Persistence, Fence/Surrogate Chunking, & Shared Mirror Budget (`tools/chat-frontend.mjs`, `lib/*`, `tools/self-test.mjs`)**:
  - Added atomic `store.updateConversationMeta()`, per-conversation poll coalescing (`inFlightPolls`), `stepIndex` assistant message deduplication, client-side `pollInFlight` / `sendConvId` guards, and atomic temp-rename JSON writes (`writeFileAtomicSync`), eliminating lost conversation index updates and duplicate reply translations.
  - Enforced a single shared `docTimeoutMs` deadline across incremental sections in `mirrorFile()`, CommonMark fence-length/char matching in `splitMarkdownSections()` and `splitIntoChunks()`, UTF-16 surrogate-safe slicing (`sliceSafeUtf16()`), newest-first `extractConversationSnapshot()` iteration, and full `debug.log` / `debug.log.1` snapshot restoration in `tools/self-test.mjs` (`19/19` groups passing).
- **Public-Release Packaging & Hygiene**:
  - Added `LICENSE` (MIT), `examples/hooks.json.example`, and `examples/AGENTS.md.example`, and hardened `tools/self-test.mjs` repo-hygiene checks with generic path, host, secret, non-synthetic UUID, and zero-CJK assertions.

## [2.8.2] - 2026-11-30

### Fixed
- **Sticky-Bottom Message Scroll (`tools/chat-frontend.mjs`, `tools/self-test.mjs`)**:
  - Added `NEAR_BOTTOM_PX` (`60 px`) / `isNearBottom()` and content-signature skip (`computeMessagesSig()` + `lastMessagesSig`) to `renderMessages(list, opts)` so unchanged periodic polls (`pollActive()`) skip DOM rebuilds and leave user scroll position untouched.
  - Replaced the unconditional `messagesEl.scrollTop = messagesEl.scrollHeight` with sticky-bottom logic: auto-scrolls only when `opts.forceBottom` is set (`selectConversation()`, `handleSend()`, and empty-state resets) or when the viewport was already near the bottom; otherwise restores `prevScrollTop` across new message renders.
  - Added Group `[18/18]` in `tools/self-test.mjs` verifying served HTML/JS scroll guards and runtime `renderMessages` scroll preservation (`18/18` groups passing).

## [2.8.1] - 2026-11-30

### Fixed
- **Permission Annotation Read-Back via Trajectory Summaries (`lib/agentapi.mjs`, `tools/self-test.mjs`)**:
  - Added `getConversationSummaryAnnotations()` querying `exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories` (`trajectorySummaries[cascadeId].annotations`), since `product.v1.ConversationService/GetConversation` omits `annotations.permissionPreset` (returning only `title`).
  - Updated `getConversationServiceInfo()` to merge `permissionPreset` from `getConversationSummaryAnnotations()` whenever `GetConversation` omits it (still returning `null` only when `GetConversation` itself fails), restoring real read-back verification in `setConversationPermissionPreset()` and actual-preset tracking in `GET /api/conversations/:id/poll`.
  - Updated Group `[15/17]` and Group `[17/17]` mocks in `tools/self-test.mjs` so `GetConversation` omits `permissionPreset` and `GetAllCascadeTrajectories` provides `trajectorySummaries[cid].annotations.permissionPreset`.

## [2.8.0] - 2026-11-30

### Fixed & Added
- **Per-Conversation Permission Annotations & Idle-Gated Mode Switch (`lib/agentapi.mjs`, `tools/chat-frontend.mjs`)**:
  - Extended `updateConversationAnnotations()` to accept and merge `permissionPreset` alongside `title` (`mergeAnnotations: true`), and updated `createWorkerConversation()` Connect-path creation to write `UpdateConversationAnnotations` after `StartCascade` and before `SendUserCascadeMessage` (throwing if the annotation write fails, with zero `UpdatePermissionSettings` calls).
  - Removed global `UpdatePermissionSettings` mutation from `POST /api/conversations` on the Connect path; preserved `setPermissionPreset()` / `setPermissionPresetTemporary()` strictly as the legacy CLI fallback when Connect RPC is unavailable (`!conn.address || !conn.csrfToken`).
  - Added `setConversationPermissionPreset()` (validates preset, enforces IDLE-only changes via `getConversationServiceInfo` `runState` returning HTTP `409` when running, writes `UpdateConversationAnnotations`, and verifies persistence via `GetConversation` read-back with 500 ms retry) and exposed `POST /api/conversations/:id/permission`.
  - Extended `getConversationServiceInfo()` and `GET /api/conversations/:id/poll` to read the actual `annotations.permissionPreset` from `GetConversation` first, falling back to legacy `extractConversationSnapshot()` (`executorMetadatas`) and local `meta`, syncing `meta.permissionPreset`.
  - Updated the chat UI (`tools/chat-frontend.mjs`) to enable `permissionSelect` for existing conversations when polled status is `idle` (keeping `modelSelect` and its badge read-only), surface a localized banner (`errPermSwitchRunning`) and revert the selector on `409`, update `permGlobalNote` / `permReadOnlyNote`, and clarify `approvalApproveConv` to indicate per-conversation approval for that exact command.
- **Verification**: Reworked Group `[15/17]` (Connect annotation ordering + zero global mutations) and added Group `[17/17]` (IDLE switch, RUNNING `409`, invalid `400`, actual-preset poll preference, follow-up zero global calls) in `tools/self-test.mjs` (`17/17` regression groups passing).

## [2.7.0] - 2026-11-30

### Fixed
- **IDE-Visible Conversation Creation & Turn Rendering (`lib/agentapi.mjs`, `tools/chat-frontend.mjs`)**:
  - Replaced `agentapi new-conversation` / `send-message` subprocess calls in the default Connect RPC path with `StartCascade` (`source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT"`, `trajectoryType: "CORTEX_TRAJECTORY_TYPE_CASCADE"`, `projectEnvConfig` / `workspaceUris`), `SendUserCascadeMessage`, and `UpdateConversationAnnotations`.
  - Conversations created by `chat-frontend` now carry `CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT`, valid project/workspace associations, and pure-English titles instead of `CORTEX_TRAJECTORY_SOURCE_AGENT_API`.
  - Both initial and follow-up messages are submitted via `SendUserCascadeMessage`, recording genuine `CORTEX_STEP_TYPE_USER_INPUT` turns visible in the IDE instead of hidden `CORTEX_STEP_TYPE_SYSTEM_MESSAGE` steps.
  - Preserved CLI `agentapi` fallback when `execFileImpl` is injected or Connect RPC is unavailable.
- **Verification**: Added Group `[16/16]` in `tools/self-test.mjs` covering `StartCascade`, `SendUserCascadeMessage`, `UpdateConversationAnnotations`, and Connect RPC transport.

## [2.6.0] - 2026-11-30

### Fixed & Hardened
- **Honest Creation-Time Permission & Model Semantics (`lib/agentapi.mjs`, `tools/chat-frontend.mjs`)**:
  - Fixed `setPermissionPreset()` to send `{ preset }` to `exa.language_server_pb.LanguageServerService/UpdatePermissionSettings` (matching `UpdatePermissionSettingsRequest.preset`; previously sent `{ globalPreset }`, which protojson silently ignored as an unknown field).
  - Added `setPermissionPresetTemporary()`, `extractConversationSnapshot()`, and `getConversationSnapshot()` reading `effectivePermissionPreset`, `modelName`, and `planModel` from `GetCascadeTrajectory.trajectory.executorMetadatas`.
  - Removed `UpdatePermissionSettings` mutation from follow-up messages (`POST /api/conversations/:id/messages`) and from UI dropdown `onchange` events.
  - Updated conversation creation (`POST /api/conversations`) to read the prior global preset, apply the chosen preset for creation, and restore the prior global preset in `finally`.
  - Updated `GET /api/conversations/:id/poll` and the chat UI to display snapshotted preset and model tier as read-only for existing conversations, with a Chinese explanation (`\uXXXX`-escaped at rest) noting that changing modes requires creating a new conversation.
- **Provider Latency Logging, Retry-with-Backoff, & Slow-Provider Health Notice (`config.json`, `lib/config.mjs`, `lib/translator.mjs`, `tools/chat-frontend.mjs`)**:
  - Added per-call latency logging (`provider-call` with `elapsedMs`, `ok`, `charsIn`, `charsOut`) to `debug.log` and sanitized `providerLatency` tracking via `recordProviderLatency()` in `.state/last-status.json`.
  - Added bounded retry-with-backoff within the shared deadline for transient retryable failures (timeouts, `429`, `5xx`, network errors) and allowed `file` mirror chunks up to `22000 ms` inside `docTimeoutMs`.
  - Raised timeout budgets safely within `hooks.json` limits (`timeoutMs: 12000`, `totalTimeoutMs: 21000`, `docTimeoutMs: 40000`, `slowProviderThresholdMs: 5000`) and surfaced a slow-provider warning notice in authenticated `/api/health` and the UI `#providerBadge`.
- **Verification**: Updated Group 12 and added Group 15 in `tools/self-test.mjs` (`[15/15]` regression groups passing).

## [2.5.0] - 2026-11-30

### Security & Privacy Hardening
- **Privacy-First Defaults & Repository Hygiene**: Set local loopback defaults (`http://127.0.0.1:11434/v1`, `qwen2.5:3b`) and `debugLog: false` in `config.json`, and excluded `.env`, `.state/`, `mirrors/`, `*.log`, and `*.zh.*` in `.gitignore`.
- **Authenticated & Scoped Local Web APIs (`tools/chat-frontend.mjs`, `tools/web-composer.mjs`)**:
  - Enforced per-launch `X-Bridge-Token` authentication on `/api/workspaces`, `/api/conversations`, `/api/conversations/:id/poll`, and `DELETE /api/conversations/:id`; stripped sensitive status/provider details from unauthenticated `/api/health` responses; added CSP / `X-Frame-Options: DENY` / `nosniff` / `Referrer-Policy` headers.
  - Restricted `/poll`, `/messages`, `/approval`, and `DELETE` strictly to conversations created and managed by `chat-frontend` (`404` otherwise), and enforced strict `isSafeConversationId()` path-containment checks in `resolveConversationTranscriptPath()`.
  - Added `DELETE /api/conversations/:id` (plus UI delete button), `stateRetentionDays` TTL pruning for `.state/chat-frontend/`, `persistChatHistory: false` ephemeral mode, and `enableWorkspaceDiscovery` toggle (omitting `folderUri` and masking `os.homedir()` as `~`).
- **Removed Cross-Session Scanning & Unconditional Clipboard Scraping (`lib/agentapi.mjs`, `tools/zh2en.mjs`)**:
  - Removed `scanBrainConversations()` and cross-session `brain/` metadata probing from `resolveWorkerProjectId()`, and stripped bridge API keys from child `language_server.exe` environments.
  - Removed `--watch-all` from `tools/zh2en.mjs`; `--watch` strictly requires explicit `zh:` prefix triggers, filters out high-confidence secret/private-key patterns, and requires explicit `--allow-cloud` opt-in when targeting a remote provider.
- **Path-Hashed Mirror State & Sensitive Exclusions (`lib/mirror.mjs`, `lib/config.mjs`, `hooks/*.mjs`)**:
  - Keyed `.state/file-mirrors.json` by SHA-256 path hashes instead of plaintext local paths and applied `stateRetentionDays` expiration.
  - Expanded default `mirrorExcludeDirs` (`.ssh`, `.gnupg`, `.aws`, `.kube`, `secrets`), excluded sensitive filenames (`.env*`, `*secret*`, `*credential*`, `*password*`, `*token*`, `*.pem`, `*.key`), and added `.bilingualignore` support.
  - Added `redactSensitiveText()` and `formatProviderHttpError()` across logging, status telemetry, and upstream API errors.
- **Verification**: Updated and expanded `tools/self-test.mjs` to 14 regression groups (`[14/14]` covering privacy, auth, traversal, retention, secret-filtering, and repo hygiene checks) plus standalone-clone hook execution via `BRIDGE_ROOT`.

## [2.4.0] - 2026-11-29

### Added
- **In-Page Permission Approval Pass-Through (`lib/agentapi.mjs` + `tools/chat-frontend.mjs`)**:
  - Added `getCascadeTrajectory()`, `extractPendingApprovals()`, `respondCascadePermission()`, and `PERMISSION_SCOPES` calling `exa.language_server_pb.LanguageServerService/GetCascadeTrajectory` and `HandleCascadeUserInteraction`.
  - Integrated pending approval polling into `GET /api/conversations/:id/poll`, added `POST /api/conversations/:id/approval`, and rendered Chinese approval cards (`#approvalCards`) with **Approve Once**, **Allow in Conversation**, and **Deny** buttons (`\uXXXX` escapes at rest).
- **Verification**: Added Group `[13/13]` in `tools/self-test.mjs`.

## [2.3.0] - 2026-11-29

### Added
- **Workspace Panel & Permission/Model Selectors (`lib/agentapi.mjs` + `tools/chat-frontend.mjs`)**:
  - Added `listAntigravityWorkspaces()` / `decodeFileUriToPath()` and sidebar workspace selector (`GET /api/workspaces`), plus `getPermissionSettings()` / `setPermissionPreset()` (`UpdatePermissionSettings` `{ globalPreset }`) and `flash_lite` / `flash` / `pro` model selector.
- **Verification**: Added Group `[12/12]` in `tools/self-test.mjs`.

## [2.2.1] - 2026-11-29

### Fixed
- **Standalone worker `ANTIGRAVITY_PROJECT_ID` propagation**: Updated `lib/agentapi.mjs` and `lib/config.mjs` with `chatProjectId` / `BILINGUAL_BRIDGE_CHAT_PROJECT_ID` / `ANTIGRAVITY_PROJECT_ID` propagation and tuned `tools/translate-file.mjs` chunk/timeout parameters.

## [2.2.0] - 2026-11-29

### Added
- **Chinese Proxy Chat Frontend (`tools/chat-frontend.mjs` + `lib/agentapi.mjs` + `launchers/start-chat-frontend.cmd`)**:
  - Loopback-only web chat UI (`127.0.0.1:18924`) with strict outbound `hasCjk(outbound) === false` guard, `language_server.exe agentapi` integration, and `.state/chat-frontend/` local storage.

## [2.1.0] - 2026-11-29

### Fixed & Added
- Fixed `hasCjk()` statelessness and extended Unicode CJK/punctuation/Ext B-I detection, enforced shared deadlines below `hooks.json` budgets, added fence-aware chunked translation, added `glossary.json`, added `mirrorStorageMode` (`sibling`/`central`) + section-incremental mirroring + LRU manifest + `tools/reconcile-mirrors.mjs`, added `openai-compatible` + `gemini` provider abstraction, and hardened `tools/web-composer.mjs` with loopback `Host`/`Origin`/`X-Bridge-Token` checks.

## [2.0.0] - 2026-11-29
- Initial pure-English backend configuration with `PreInvocation` gate, `PostToolUse` `.zh.md` mirroring, UI-only `PostInvocation` rendering, `zh2en.mjs` CLI, and localhost `web-composer.mjs`.

#!/usr/bin/env node
/**
 * Comprehensive v2.9.0 regression & verification suite for Bilingual Bridge.
 * Runs fully offline in mock mode (zero API key required), plus supports `--live`
 * for real provider smoke testing once credentials or a local model are configured.
 *
 * Usage:
 *   node self-test.mjs         # Offline regression suite (19 test groups)
 *   node self-test.mjs --live  # Offline suite + live provider smoke test
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  BRIDGE_ROOT,
  STATE_DIR,
  STATUS_PATH,
  containsSensitiveSecret,
  isTranslatorReady,
  loadConfig,
  loadGlossary,
  logDebug,
  parseDotEnvText,
  redactSensitiveText,
} from "../lib/config.mjs";
import {
  CASCADE_SOURCE_CLIENT,
  CASCADE_TYPE_DEFAULT,
  MODEL_TIER_PLACEHOLDERS,
  PERMISSION_PRESETS,
  PERMISSION_SCOPES,
  createWorkerConversation,
  discoverLanguageServer,
  extractConversationSnapshot,
  extractPendingApprovals,
  getCascadeTrajectory,
  getConversationServiceInfo,
  getConversationSnapshot,
  getConversationSummaryAnnotations,
  getPermissionSettings,
  isSafeConversationId,
  isSafeLoopbackAddress,
  listAntigravityWorkspaces,
  readTranscriptEvents,
  resolveConversationTranscriptPath,
  resolveWorkerProjectId,
  respondCascadePermission,
  runAgentApi,
  sendUserCascadeMessage,
  sendWorkerMessage,
  setConversationPermissionPreset,
  setPermissionPreset,
  setPermissionPresetTemporary,
  startCascade,
  updateConversationAnnotations,
} from "../lib/agentapi.mjs";
import {
  MIRROR_MANIFEST_PATH,
  isEligibleForMirror,
  loadMirrorManifest,
  mirrorFile,
  saveMirrorManifest,
  splitMarkdownSections,
} from "../lib/mirror.mjs";
import { cjkRatio, extractUserRequestText, hasCjk, sha256 } from "../lib/state.mjs";
import {
  buildEnToZhPrompt,
  sliceSafeUtf16,
  splitIntoChunks,
  translateEnToZhDetailed,
  translateZhToEnDetailed,
} from "../lib/translator.mjs";
import { WORKER_BOOTSTRAP_PREFIX, startChatFrontendServer } from "./chat-frontend.mjs";
import { startServer } from "./web-composer.mjs";

const CONFIG_DIR = fs.existsSync(path.join(path.resolve(BRIDGE_ROOT, ".."), "AGENTS.md"))
  ? path.resolve(BRIDGE_ROOT, "..")
  : path.join(os.homedir(), ".gemini", "config");

function runHookCmd(hookRelPath, stdinObj, extraEnv = {}) {
  const res = spawnSync("node", [path.join(BRIDGE_ROOT, hookRelPath)], {
    cwd: BRIDGE_ROOT,
    input: JSON.stringify(stdinObj),
    encoding: "utf8",
    env: { ...process.env, BILINGUAL_BRIDGE_NO_CLIPBOARD: "1", ...extraEnv },
  });
  if (res.error) throw res.error;
  assert.equal(res.status, 0, `Hook exited with ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

function startMockOpenAiServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}/v1` });
    });
  });
}

async function runLiveSmoke(cfg) {
  console.log("\n== LIVE SMOKE MODE (--live) ==");
  if (!isTranslatorReady(cfg)) {
    console.error(
      "LIVE SMOKE SKIPPED/FAILED: Provider is not configured. Set GEMINI_API_KEY (or openai-compatible provider) in OS env or ~/.gemini/config/bilingual-bridge/.env."
    );
    process.exit(2);
  }
  const en = await translateZhToEnDetailed(cfg, "\u8bf7\u68c0\u67e5\u8bed\u8a00\u670d\u52a1\u5668\u7684\u751f\u547d\u5468\u671f\u94a9\u5b50\u914d\u7f6e\u3002");
  assert.equal(hasCjk(en.text), false, `Live ZH->EN still contained CJK: ${en.text}`);
  const zh = await translateEnToZhDetailed(cfg, "The language server lifecycle hook is healthy.", {
    mode: "chat",
  });
  assert.equal(hasCjk(zh.text), true, `Live EN->ZH did not produce Chinese: ${zh.text}`);
  console.log("LIVE SMOKE PASS:", { provider: cfg.provider, enPreview: en.text.slice(0, 80) });
}

async function main() {
  const liveMode = process.argv.includes("--live");
  const testConvId = `selftest-v21-${Date.now()}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bilingual-bridge-v21-"));
  const transcriptPath = path.join(tmpDir, "transcript.jsonl");
  const sampleDocPath = path.join(tmpDir, "architecture-report.md");
  const sampleMirrorPath = path.join(tmpDir, "architecture-report.zh.md");
  const centralRoot = path.join(tmpDir, "central-mirrors");

  // Snapshot existing .state files so test leaves user state spotless
  const prevManifestRaw = fs.existsSync(MIRROR_MANIFEST_PATH)
    ? fs.readFileSync(MIRROR_MANIFEST_PATH, "utf8")
    : null;
  const prevStatusRaw = fs.existsSync(STATUS_PATH)
    ? fs.readFileSync(STATUS_PATH, "utf8")
    : null;
  const debugLogPath = path.join(STATE_DIR, "debug.log");
  const debugLogRotPath = path.join(STATE_DIR, "debug.log.1");
  const prevDebugLogRaw = fs.existsSync(debugLogPath)
    ? fs.readFileSync(debugLogPath)
    : null;
  const prevDebugLogRotRaw = fs.existsSync(debugLogRotPath)
    ? fs.readFileSync(debugLogRotPath)
    : null;

  try {
    // [1/19] Example & global AGENTS.md zero-Chinese / zero-translation-leak check
    const exampleAgentsPath = path.join(BRIDGE_ROOT, "examples", "AGENTS.md.example");
    assert.equal(fs.existsSync(exampleAgentsPath), true, "examples/AGENTS.md.example must exist");
    const agentsPathsToCheck = [exampleAgentsPath];
    const agentsPath = path.join(CONFIG_DIR, "AGENTS.md");
    if (fs.existsSync(agentsPath)) agentsPathsToCheck.push(agentsPath);
    for (const candidatePath of agentsPathsToCheck) {
      const agentsMd = fs.readFileSync(candidatePath, "utf8");
      assert.equal(hasCjk(agentsMd), false, `${path.basename(candidatePath)} MUST contain 0 CJK characters`);
      assert.equal(
        /\b(chinese|bilingual|translate|translation|zh\.md)\b/i.test(agentsMd),
        false,
        `${path.basename(candidatePath)} MUST NOT mention Chinese, bilingual, translate, or zh.md`
      );
    }
    console.log("[1/19] AGENTS.md zero-Chinese / zero-translation-leak check: PASS");

    // [2/19] Strict CJK detection blind spots + statelessness
    const positiveCases = {
      plainChinese: "\u5e2e\u6211\u770b\u770b",
      inlineCode: "check `\u4e2d\u6587\u8def\u5f84` please",
      fencedCode: "log:\n```\n\u4e2d\u6587\u9519\u8bef\n```",
      fullwidthPunct: "\uff0c\u3002\uff01\uff1a",
      extB: "\u{20000}test",
      hiragana: "\u3053\u3093\u306b\u3061\u306f",
      hangul: "\uc548\ub155\ud558\uc138\uc694",
    };
    for (const [name, sample] of Object.entries(positiveCases)) {
      assert.equal(hasCjk(sample), true, `Expected hasCjk=true for ${name}`);
    }
    // Repeat identical test 5 times to guard against /g lastIndex regression
    for (let i = 0; i < 5; i += 1) {
      assert.equal(hasCjk("\u4e2d\u6587"), true, `Stateful regex regression on call ${i + 1}`);
    }
    // Pure English with standard typographic punctuation must stay false
    assert.equal(
      hasCjk("Check `src/index.ts` -- status -> OK (100% pass)."),
      false,
      "Pure English MUST return hasCjk=false"
    );
    assert.equal(cjkRatio("English text `\u4e2d\u6587` here"), 0, "cjkRatio ignores inline code");
    console.log("[2/19] Strict CJK detection blind spots + statelessness + Ext B: PASS");

    // [3/19] Timeout budget alignment & shared deadline enforcement
    const cfg = loadConfig();
    const exampleHooksPath = path.join(BRIDGE_ROOT, "examples", "hooks.json.example");
    assert.equal(fs.existsSync(exampleHooksPath), true, "examples/hooks.json.example must exist");
    const hooksPathsToCheck = [exampleHooksPath];
    const hooksJsonPath = path.join(CONFIG_DIR, "hooks.json");
    if (fs.existsSync(hooksJsonPath)) hooksPathsToCheck.push(hooksJsonPath);
    for (const hPath of hooksPathsToCheck) {
      const hooksJson = JSON.parse(fs.readFileSync(hPath, "utf8").replace(/^\uFEFF/, ""));
      const preBudgetMs = hooksJson["bilingual-bridge"].PreInvocation[0].timeout * 1000;
      const postBudgetMs = hooksJson["bilingual-bridge"].PostInvocation[0].timeout * 1000;
      const toolBudgetMs = hooksJson["bilingual-bridge"].PostToolUse[0].hooks[0].timeout * 1000;
      assert.ok(cfg.totalTimeoutMs < preBudgetMs, "totalTimeoutMs must be strictly < PreInvocation budget");
      assert.ok(cfg.totalTimeoutMs < postBudgetMs, "totalTimeoutMs must be strictly < PostInvocation budget");
      assert.ok(cfg.docTimeoutMs < toolBudgetMs, "docTimeoutMs must be strictly < PostToolUse budget");
    }
    assert.ok(cfg.timeoutMs <= cfg.totalTimeoutMs, "per-attempt timeoutMs must be <= totalTimeoutMs");
    console.log("[3/19] Timeout budget alignment (shared deadline < hooks.json): PASS");

    // [4/19] Fence-aware chunked translation & explicit gate truncation warning
    const bigSections = [];
    for (let i = 1; i <= 5; i += 1) {
      bigSections.push(
        `## Section ${i}\n\n${"Detailed architecture specification sentence. ".repeat(25)}\n\n\`\`\`js\nconst s${i} = ${i};\n\`\`\``
      );
    }
    const bigDoc = bigSections.join("\n\n");
    const chunks = splitIntoChunks(bigDoc, 1200);
    assert.ok(chunks.length >= 4, `Expected >=4 chunks, got ${chunks.length}`);
    for (const ch of chunks) {
      const fenceCount = (ch.match(/```/g) || []).length;
      assert.equal(fenceCount % 2, 0, "Chunk splitter MUST NOT split inside fenced code blocks");
    }
    const gateLong = runHookCmd(
      "hooks/pre-invocation.mjs",
      {
        conversationId: testConvId,
        lastUserInput: `\u6d4b\u8bd5\u957f\u8f93\u5165 ${"a".repeat(25050)}`,
      },
      { BILINGUAL_BRIDGE_MOCK: "1" }
    );
    assert.equal(gateLong.terminationBehavior, "terminate");
    assert.match(
      gateLong.injectSteps[0].errorMessage.userMessage,
      /\[WARNING\].*maxGateChars/,
      "Gate must emit explicit warning when input exceeds maxGateChars"
    );
    console.log("[4/19] Fence-aware chunking & explicit gate truncation warning: PASS");

    // [5/19] PreInvocation standby, pure-EN pass-through, and inline-code CJK blocking
    const standby = runHookCmd(
      "hooks/pre-invocation.mjs",
      { conversationId: testConvId, lastUserInput: "\u6d4b\u8bd5\u5f85\u547d" },
      {
        GEMINI_API_KEY: "",
        GOOGLE_API_KEY: "",
        BILINGUAL_BRIDGE_PROVIDER: "gemini",
        BILINGUAL_BRIDGE_MOCK: "0",
      }
    );
    assert.deepEqual(standby, {}, "Standby must pass through when no credentials exist");

    const passEn = runHookCmd(
      "hooks/pre-invocation.mjs",
      { conversationId: testConvId, lastUserInput: "Refactor the language server lifecycle hook." },
      { BILINGUAL_BRIDGE_MOCK: "1" }
    );
    assert.deepEqual(passEn, {}, "Pure English input MUST pass through with {}");

    const blockInlineCodeCjk = runHookCmd(
      "hooks/pre-invocation.mjs",
      { conversationId: testConvId, lastUserInput: "check `\u4e2d\u6587\u8def\u5f84` please" },
      { BILINGUAL_BRIDGE_MOCK: "1" }
    );
    assert.equal(blockInlineCodeCjk.terminationBehavior, "terminate", "Inline-code CJK MUST be blocked");
    assert.equal(blockInlineCodeCjk.injectSteps[0].systemMessage, undefined);
    console.log("[5/19] PreInvocation standby, EN pass-through, & inline-code CJK gate: PASS");

    // [6/19] PostInvocation UI-only output, dedup, failure visibility, & log rotation
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "write_file" }] }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "The language server configuration has been verified.",
        }),
      ].join("\n") + "\n",
      "utf8"
    );
    const postOk = runHookCmd(
      "hooks/post-invocation.mjs",
      { conversationId: testConvId, transcriptPath },
      { BILINGUAL_BRIDGE_MOCK: "1" }
    );
    assert.equal(postOk.injectSteps?.[0]?.systemMessage?.systemMessage, "");
    assert.match(postOk.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || "", /language server/);

    const postDup = runHookCmd(
      "hooks/post-invocation.mjs",
      { conversationId: testConvId, transcriptPath },
      { BILINGUAL_BRIDGE_MOCK: "1" }
    );
    assert.deepEqual(postDup, {}, "Duplicate step_index must return {}");

    // Failure notice must be user-only (systemMessage === "") and update last-status.json
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Second response that triggers simulated translation failure.",
      }) + "\n",
      "utf8"
    );
    const postErr = runHookCmd(
      "hooks/post-invocation.mjs",
      { conversationId: testConvId, transcriptPath },
      { BILINGUAL_BRIDGE_MOCK: "1", BILINGUAL_BRIDGE_MOCK_FAIL: "1" }
    );
    assert.equal(postErr.injectSteps?.[0]?.systemMessage?.systemMessage, "");
    assert.match(
      postErr.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || "",
      /Simulated translation provider failure/
    );
    const lastStatus = JSON.parse(fs.readFileSync(STATUS_PATH, "utf8"));
    assert.equal(lastStatus.hooks.PostInvocation.ok, false);

    // Log rotation check
    logDebug({ debugLog: true, debugLogMaxBytes: 16 }, "rot-test-1", "x".repeat(32));
    logDebug({ debugLog: true, debugLogMaxBytes: 16 }, "rot-test-2", "y".repeat(32));
    assert.ok(fs.existsSync(debugLogRotPath), "Rotating debug log should create debug.log.1");
    console.log("[6/19] PostInvocation UI-only error surface, status telemetry, & log rotation: PASS");

    // [7/19] Glossary, silent PostToolUse, section-incremental reuse, central mode, LRU, reconciler
    const glossary = loadGlossary();
    assert.ok(glossary["language server"], "glossary.json must define `language server`");
    assert.match(buildEnToZhPrompt("file"), /Preferred Glossary/, "Glossary must inject into EN->ZH prompt");

    const docV1 = [
      "# Overview\n\nInitial overview of the language server.",
      "## Architecture\n\nLifecycle hooks isolate presentation.",
      "## Operations\n\nRun reconciliation periodically.",
    ].join("\n\n");
    fs.writeFileSync(sampleDocPath, `${docV1}\n`, "utf8");

    const postTool = runHookCmd(
      "hooks/post-tool-use.mjs",
      {
        conversationId: testConvId,
        toolCall: { id: "toolu_1", name: "write_file", args: { Path: sampleDocPath } },
      },
      { BILINGUAL_BRIDGE_MOCK: "1" }
    );
    assert.deepEqual(postTool, {}, "PostToolUse MUST return {}");
    assert.ok(fs.existsSync(sampleMirrorPath), "Sibling mirror must be created");
    assert.match(
      fs.readFileSync(sampleMirrorPath, "utf8"),
      /<!-- bilingual-bridge: sourceHash=[a-f0-9]{12} coverage=full mode=sibling -->/
    );

    // Edit only section 2 -> expect 2 reused sections, 1 translated section
    const docV2 = [
      "# Overview\n\nInitial overview of the language server.",
      "## Architecture\n\nLifecycle hooks now support incremental mirroring.",
      "## Operations\n\nRun reconciliation periodically.",
    ].join("\n\n");
    fs.writeFileSync(sampleDocPath, `${docV2}\n`, "utf8");
    const mockCfg = { ...cfg, mockMode: true };
    const incRes = await mirrorFile(mockCfg, sampleDocPath);
    assert.equal(incRes.reusedSections, 2, `Expected 2 reused sections, got ${incRes.reusedSections}`);
    assert.equal(incRes.translatedSections, 1, `Expected 1 translated section, got ${incRes.translatedSections}`);

    // Central storage mode: zero .zh.md inside source dir
    const centralDoc = path.join(tmpDir, "central-only.md");
    fs.writeFileSync(centralDoc, "# Central Mode\n\nNo sibling mirror inside repo.\n", "utf8");
    const centralRes = await mirrorFile(
      { ...mockCfg, mirrorStorageMode: "central", mirrorCentralRoot: centralRoot },
      centralDoc
    );
    assert.equal(fs.existsSync(path.join(tmpDir, "central-only.zh.md")), false);
    assert.ok(fs.existsSync(centralRes.mirrorPath));

    // LRU eviction by updatedAt
    saveMirrorManifest(
      {
        oldKey: { sourceHash: "1", updatedAt: 100 },
        midKey: { sourceHash: "2", updatedAt: 200 },
        newKey: { sourceHash: "3", updatedAt: 300 },
      },
      2
    );
    const lruLoaded = loadMirrorManifest();
    assert.deepEqual(Object.keys(lruLoaded), ["newKey", "midKey"], "LRU must evict oldest updatedAt");

    // Reconciler detects shell-created unmirrored file and applies
    const shellDir = path.join(tmpDir, "shell-docs");
    fs.mkdirSync(shellDir, { recursive: true });
    fs.writeFileSync(path.join(shellDir, "generated.md"), "# Generated\n\nCreated by shell.\n", "utf8");
    const recCheck1 = spawnSync(
      "node",
      [path.join(BRIDGE_ROOT, "tools", "reconcile-mirrors.mjs"), shellDir, "--check"],
      { encoding: "utf8", env: { ...process.env, BILINGUAL_BRIDGE_MOCK: "1" } }
    );
    assert.equal(recCheck1.status, 1, "reconcile --check should exit 1 when mirrors are missing");
    const recApply = spawnSync(
      "node",
      [path.join(BRIDGE_ROOT, "tools", "reconcile-mirrors.mjs"), shellDir, "--apply"],
      { encoding: "utf8", env: { ...process.env, BILINGUAL_BRIDGE_MOCK: "1" } }
    );
    assert.equal(recApply.status, 0, `reconcile --apply failed: ${recApply.stderr}`);
    const recCheck2 = spawnSync(
      "node",
      [path.join(BRIDGE_ROOT, "tools", "reconcile-mirrors.mjs"), shellDir, "--check"],
      { encoding: "utf8", env: { ...process.env, BILINGUAL_BRIDGE_MOCK: "1" } }
    );
    assert.equal(recCheck2.status, 0, "reconcile --check should exit 0 after --apply");
    console.log("[7/19] Glossary, incremental mirror, central mode, LRU, reconciler: PASS");

    // [8/19] OpenAI-compatible provider round-trip & primary->fallback recovery
    let calls = [];
    const mockOai = await startMockOpenAiServer(async (req, res) => {
      const chunksBuf = [];
      for await (const c of req) chunksBuf.push(c);
      const parsed = JSON.parse(Buffer.concat(chunksBuf).toString("utf8"));
      calls.push(parsed.model);
      if (parsed.model === "primary-fail") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "overloaded" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "Translated via local OpenAI-compat fallback." } }],
        })
      );
    });
    try {
      const oaiCfg = {
        ...cfg,
        mockMode: false,
        provider: "openai-compatible",
        openaiApiBase: mockOai.baseUrl,
        openaiApiKey: "",
        openaiModel: "primary-fail",
        openaiFallbackModel: "fallback-ok",
        timeoutMs: 3000,
        totalTimeoutMs: 6000,
      };
      assert.equal(isTranslatorReady(oaiCfg), true, "Local loopback openai-compatible needs no API key");
      const oaiOut = await translateZhToEnDetailed(oaiCfg, "\u6d4b\u8bd5\u672c\u5730\u6a21\u578b");
      assert.equal(oaiOut.text, "Translated via local OpenAI-compat fallback.");
      assert.deepEqual(calls, ["primary-fail", "fallback-ok"]);
    } finally {
      await new Promise((r) => mockOai.server.close(r));
    }
    console.log("[8/19] OpenAI-compatible provider & shared-deadline fallback: PASS");

    // [9/19] zh2en CLI one-shot & privacy banner
    const cliRes = spawnSync(
      "node",
      [path.join(BRIDGE_ROOT, "tools", "zh2en.mjs"), "\u68c0\u67e5\u8bed\u8a00\u670d\u52a1\u5668", "--silent"],
      {
        encoding: "utf8",
        env: { ...process.env, BILINGUAL_BRIDGE_MOCK: "1", BILINGUAL_BRIDGE_NO_CLIPBOARD: "1" },
      }
    );
    assert.equal(cliRes.status, 0, `zh2en.mjs failed: ${cliRes.stderr}`);
    assert.match(cliRes.stdout, /MOCK EN CHUNK/);
    console.log("[9/19] zh2en CLI one-shot mode: PASS");

    // [10/19] Web Composer Host/Origin/CSRF hardening & authenticated telemetry
    process.env.BILINGUAL_BRIDGE_MOCK = "1";
    process.env.BILINGUAL_BRIDGE_NO_CLIPBOARD = "1";
    const { server, host, port, sessionToken } = await startServer(0);
    try {
      // Unauthenticated health check omits lastStatus / provider
      const pubHealth = await fetch(`http://${host}:${port}/api/health`).then((r) => r.json());
      assert.equal(pubHealth.ok, true);
      assert.equal(pubHealth.ready, true);
      assert.equal(pubHealth.lastStatus, undefined);

      // Authenticated health check returns lastStatus
      const health = await fetch(`http://${host}:${port}/api/health`, {
        headers: { "X-Bridge-Token": sessionToken },
      }).then((r) => r.json());
      assert.equal(health.ok, true);
      assert.equal(health.ready, true);
      assert.ok(health.lastStatus && typeof health.lastStatus === "object");

      // Missing CSRF token -> 403
      const noTok = await fetch(`http://${host}:${port}/api/translate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "\u6d4b\u8bd5", direction: "zh2en", autoCopy: false }),
      });
      assert.equal(noTok.status, 403, "POST without X-Bridge-Token MUST return 403");

      // Foreign Origin -> 403
      const badOrigin = await fetch(`http://${host}:${port}/api/translate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
          "X-Bridge-Token": sessionToken,
        },
        body: JSON.stringify({ text: "\u6d4b\u8bd5", direction: "zh2en", autoCopy: false }),
      });
      assert.equal(badOrigin.status, 403, "Foreign Origin MUST return 403");

      // Foreign Host header (DNS rebinding) -> 403 via raw http.request
      const badHostStatus = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: host,
            port,
            path: "/api/health",
            method: "GET",
            headers: { Host: `attacker.example:${port}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          }
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(badHostStatus, 403, "Foreign Host header MUST return 403");

      // Valid request with session token -> 200
      const okTr = await fetch(`http://${host}:${port}/api/translate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Bridge-Token": sessionToken,
        },
        body: JSON.stringify({ text: "\u6d4b\u8bd5\u672c\u5730\u7f51\u9875", direction: "zh2en", autoCopy: false }),
      });
      assert.equal(okTr.status, 200);
      const okData = await okTr.json();
      assert.match(okData.result, /MOCK EN CHUNK/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    console.log("[10/19] Web Composer Host/Origin/CSRF hardening & /api/health: PASS");

    // [11/19] v2.2.0 Proxy Chat Frontend (discovery fixture, hardening 403s, outbound CJK guard, e2e mock flow)
    // 11a. Verify WORKER_BOOTSTRAP_PREFIX has 0 CJK and 0 translation vocabulary
    assert.equal(hasCjk(WORKER_BOOTSTRAP_PREFIX), false);
    assert.equal(/\b(chinese|bilingual|translate|translation|zh\.md)\b/i.test(WORKER_BOOTSTRAP_PREFIX), false);

    // 11b. Hub discovery fixture: skips dead PID, picks newest live PID
    const fakeDaemonDir = path.join(tmpDir, "fake-daemon");
    fs.mkdirSync(fakeDaemonDir, { recursive: true });
    const oldHub = path.join(fakeDaemonDir, "hub_50001.json");
    const liveHub = path.join(fakeDaemonDir, "hub_50002.json");
    const deadNewHub = path.join(fakeDaemonDir, "hub_50003.json");
    fs.writeFileSync(oldHub, JSON.stringify({ pid: 1001, httpPort: 50001, csrfToken: "tok-old" }));
    fs.writeFileSync(liveHub, JSON.stringify({ pid: 2002, httpPort: 50002, httpsPort: 50000, lsVersion: "0.0.0-test", csrfToken: "tok-live" }));
    fs.writeFileSync(deadNewHub, JSON.stringify({ pid: 9999, httpPort: 50003, csrfToken: "tok-dead" }));
    const nowSec = Date.now() / 1000;
    fs.utimesSync(oldHub, nowSec - 30, nowSec - 30);
    fs.utimesSync(liveHub, nowSec - 10, nowSec - 10);
    fs.utimesSync(deadNewHub, nowSec, nowSec);

    const discovered = discoverLanguageServer(cfg, {
      daemonDir: fakeDaemonDir,
      pidAliveCheck: (p) => p === 2002 || p === 1001,
      lsBinOverride: "C:/fake/language_server.exe",
    });
    assert.equal(discovered.ok, true);
    assert.equal(discovered.address, "127.0.0.1:50002");
    assert.equal(discovered.csrfToken, "tok-live");
    assert.equal(discovered.pid, 2002);

    // 11c. Chat frontend server: hardening 403s, outbound CJK guard refusal, & mock e2e transcript flow
    const fakeChatStateDir = path.join(tmpDir, "chat-state");
    const fakeTranscriptPath = path.join(tmpDir, "fake-worker-transcript.jsonl");
    const fakeConvId = "11111111-2222-3333-4444-555555555555";
    const capturedBackendCalls = [];
    let fakeRunState = "RUN_STATE_RUNNING";

    const fakeBackend = {
      discover() {
        return {
          ok: true,
          source: "fixture",
          address: "127.0.0.1:50002",
          csrfToken: "tok-live",
          appDataDir: tmpDir,
        };
      },
      async createConversation(_conn, opts) {
        capturedBackendCalls.push({ kind: "create", ...opts });
        fs.writeFileSync(
          fakeTranscriptPath,
          [
            JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: opts.prompt }),
            JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file" }] }),
            JSON.stringify({
              step_index: 2,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              content: "Verified the language server configuration. Everything is healthy.",
            }),
          ].join("\n") + "\n",
          "utf8"
        );
        fakeRunState = "RUN_STATE_IDLE";
        return { conversationId: fakeConvId };
      },
      async sendMessage(_conn, opts) {
        capturedBackendCalls.push({ kind: "send", ...opts });
        fs.appendFileSync(
          fakeTranscriptPath,
          JSON.stringify({
            step_index: 3,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            content: "Follow-up task completed cleanly in English.",
          }) + "\n",
          "utf8"
        );
        fakeRunState = "RUN_STATE_IDLE";
        return { ok: true };
      },
      async getRunState() {
        return fakeRunState;
      },
      readTranscript(_conn, _convId, afterStepIndex) {
        return readTranscriptEvents(fakeTranscriptPath, afterStepIndex);
      },
    };

    process.env.BILINGUAL_BRIDGE_MOCK = "1";
    process.env.BILINGUAL_BRIDGE_NO_CLIPBOARD = "1";
    const chatSrv = await startChatFrontendServer({
      port: 0,
      stateDir: fakeChatStateDir,
      backend: fakeBackend,
    });
    try {
      const base = `http://${chatSrv.host}:${chatSrv.port}`;
      const authHeaders = { "X-Bridge-Token": chatSrv.sessionToken };

      // Health check (unauthenticated hides lastStatus; authenticated returns full fields)
      const hPub = await fetch(`${base}/api/health`).then((r) => r.json());
      assert.equal(hPub.ok, true);
      assert.equal(hPub.lastStatus, undefined);

      const h = await fetch(`${base}/api/health`, { headers: authHeaders }).then((r) => r.json());
      assert.equal(h.ok, true);
      assert.equal(h.ready, true);
      assert.equal(h.backendConnected, true);

      // Hardening 403s: missing token on GET/POST, foreign Origin, foreign Host
      const noTokenGet = await fetch(`${base}/api/conversations`);
      assert.equal(noTokenGet.status, 403, "Chat GET /api/conversations without X-Bridge-Token MUST return 403");

      const noTokenRes = await fetch(`${base}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "\u4f60\u597d" }),
      });
      assert.equal(noTokenRes.status, 403, "Chat POST without X-Bridge-Token MUST return 403");

      const badOrigRes = await fetch(`${base}/api/conversations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
          "X-Bridge-Token": chatSrv.sessionToken,
        },
        body: JSON.stringify({ text: "\u4f60\u597d" }),
      });
      assert.equal(badOrigRes.status, 403, "Chat POST with foreign Origin MUST return 403");

      const badHostCode = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: chatSrv.host,
            port: chatSrv.port,
            path: "/api/health",
            method: "GET",
            headers: { Host: `attacker.example:${chatSrv.port}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          }
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(badHostCode, 403, "Chat GET with foreign Host MUST return 403");

      // Outbound CJK guard refusal: mock translator leaks CJK -> MUST block (422) and make 0 backend calls
      process.env.BILINGUAL_BRIDGE_MOCK_LEAK_CJK = "1";
      const guardRes = await fetch(`${base}/api/conversations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Bridge-Token": chatSrv.sessionToken,
        },
        body: JSON.stringify({ text: "\u6d4b\u8bd5\u6cc4\u6f0f\u62e6\u622a" }),
      });
      delete process.env.BILINGUAL_BRIDGE_MOCK_LEAK_CJK;
      assert.equal(guardRes.status, 422, "Outbound CJK leak MUST be refused with 422");
      const guardData = await guardRes.json();
      assert.equal(hasCjk(guardData.error), true, "Guard refusal error should be Chinese for frontend");
      assert.equal(capturedBackendCalls.length, 0, "Backend MUST NOT be called when outbound guard refuses");

      // Mock e2e create conversation with Chinese input -> pure English crosses boundary
      const createRes = await fetch(`${base}/api/conversations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Bridge-Token": chatSrv.sessionToken,
        },
        body: JSON.stringify({ text: "\u8bf7\u68c0\u67e5\u8bed\u8a00\u670d\u52a1\u5668\u914d\u7f6e" }),
      });
      assert.equal(createRes.status, 200);
      const createdData = await createRes.json();
      assert.equal(createdData.conversation.id, fakeConvId);
      assert.equal(capturedBackendCalls.length, 1);
      assert.equal(hasCjk(capturedBackendCalls[0].prompt), false, "Outbound create prompt MUST have 0 CJK");
      assert.equal(hasCjk(capturedBackendCalls[0].title), false, "Outbound backend title MUST have 0 CJK");

      // Poll -> receives translated Chinese assistant reply only (no raw English leaked)
      const poll1 = await fetch(`${base}/api/conversations/${fakeConvId}/poll`, {
        headers: { "X-Bridge-Token": chatSrv.sessionToken },
      }).then((r) => r.json());
      assert.equal(poll1.status, "idle");
      assert.equal(poll1.messages.length, 2);
      assert.equal(poll1.messages[1].role, "assistant");
      assert.equal(hasCjk(poll1.messages[1].text), true, "Assistant bubble must render Chinese");
      assert.equal(
        poll1.messages[1].text.includes("Everything is healthy"),
        false,
        "Raw English backend reply must NOT be rendered in frontend"
      );

      // Follow-up Chinese message -> pure English sent to backend -> poll gets second Chinese reply
      const sendRes = await fetch(`${base}/api/conversations/${fakeConvId}/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Bridge-Token": chatSrv.sessionToken,
        },
        body: JSON.stringify({ text: "\u7ee7\u7eed\u9a8c\u8bc1\u4e0b\u4e00\u6b65" }),
      });
      assert.equal(sendRes.status, 200);
      assert.equal(capturedBackendCalls.length, 2);
      assert.equal(hasCjk(capturedBackendCalls[1].content), false, "Outbound follow-up MUST have 0 CJK");

      const poll2 = await fetch(`${base}/api/conversations/${fakeConvId}/poll`, {
        headers: { "X-Bridge-Token": chatSrv.sessionToken },
      }).then((r) => r.json());
      assert.equal(poll2.messages.length, 4);
      assert.equal(hasCjk(poll2.messages[3].text), true);
    } finally {
      delete process.env.BILINGUAL_BRIDGE_MOCK_LEAK_CJK;
      await new Promise((resolve) => chatSrv.server.close(resolve));
    }
    // 11d. agentapi project ID propagation (prevents standalone worker deadlock)
    const prevAgProj = process.env.ANTIGRAVITY_PROJECT_ID;
    delete process.env.ANTIGRAVITY_PROJECT_ID;
    try {
      const connFromCfg = discoverLanguageServer(
        { ...cfg, chatProjectId: "proj-from-cfg" },
        {
          daemonDir: fakeDaemonDir,
          pidAliveCheck: (p) => p === 2002,
          lsBinOverride: "C:/fake/language_server.exe",
        }
      );
      assert.equal(connFromCfg.projectId, "proj-from-cfg");

      const spawnEnvs = [];
      const mockExecFile = async (_bin, args, opts) => {
        spawnEnvs.push({ args, projectId: opts?.env?.ANTIGRAVITY_PROJECT_ID || "" });
        if (args.includes("new-conversation")) {
          return { stdout: JSON.stringify({ conversationId: fakeConvId }), stderr: "" };
        }
        if (args.includes("get-conversation-metadata")) {
          return {
            stdout: JSON.stringify({
              response: {
                conversationMetadata: {
                  metadata: { projectId: "proj-from-brain", workspaces: [] },
                },
              },
            }),
            stderr: "",
          };
        }
        return { stdout: "ok", stderr: "" };
      };

      await createWorkerConversation(connFromCfg, {
        prompt: "Check repo status",
        execFileImpl: mockExecFile,
      });
      await sendWorkerMessage(connFromCfg, {
        recipientId: fakeConvId,
        content: "Continue",
        projectId: "proj-explicit",
        execFileImpl: mockExecFile,
      });
      assert.equal(spawnEnvs[0].projectId, "proj-from-cfg");
      assert.equal(spawnEnvs[1].projectId, "proj-explicit");

      // Must NOT scan unrelated brain conversations when explicit/cfg/env projectId are empty
      const fakeAppData = path.join(tmpDir, "fake-appdata");
      const fakeLogs = path.join(fakeAppData, "brain", fakeConvId, ".system_generated", "logs");
      fs.mkdirSync(fakeLogs, { recursive: true });
      fs.writeFileSync(path.join(fakeLogs, "transcript_full.jsonl"), "{}\n", "utf8");
      const connNoProj = {
        ok: true,
        source: "hub",
        address: "127.0.0.1:50002",
        csrfToken: "tok-live",
        lsBin: "C:/fake/language_server.exe",
        appDataDir: fakeAppData,
        projectId: "",
      };
      const resolvedEmpty = await resolveWorkerProjectId(connNoProj, "");
      assert.equal(resolvedEmpty, "", "resolveWorkerProjectId MUST NOT scan unrelated brain/ sessions");
      await createWorkerConversation(connNoProj, {
        prompt: "No brain scan check",
        execFileImpl: mockExecFile,
      });
      assert.equal(spawnEnvs[spawnEnvs.length - 1].projectId, "");
    } finally {
      if (prevAgProj !== undefined) {
        process.env.ANTIGRAVITY_PROJECT_ID = prevAgProj;
      } else {
        delete process.env.ANTIGRAVITY_PROJECT_ID;
      }
    }

    console.log("[11/19] v2.2.0 Proxy Chat Frontend (hub fixture, 403s, CJK guard, e2e flow): PASS");

    // [12/19] v2.3.0 Workspace panel, permission preset helpers, model tier passthrough, UI HTML
    // 12a. CJK-free at rest check for modified runtime source files
    assert.equal(
      hasCjk(fs.readFileSync(path.join(BRIDGE_ROOT, "tools", "chat-frontend.mjs"), "utf8")),
      false,
      "chat-frontend.mjs MUST stay CJK-free at rest"
    );
    assert.equal(
      hasCjk(fs.readFileSync(path.join(BRIDGE_ROOT, "lib", "agentapi.mjs"), "utf8")),
      false,
      "lib/agentapi.mjs MUST stay CJK-free at rest"
    );

    // 12b. Workspace JSON parsing fixture (UTF-8 BOM, percent-encoded URI decode, skip dot/swarm, omit folderUri)
    const fakeProjectsDir = path.join(tmpDir, "projects");
    fs.mkdirSync(fakeProjectsDir, { recursive: true });
    fs.writeFileSync(path.join(fakeProjectsDir, ".json"), "\uFEFF{}", "utf8");
    fs.writeFileSync(
      path.join(fakeProjectsDir, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.json"),
      JSON.stringify({ id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", name: "swarm/swarm_board", projectResources: {} }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(fakeProjectsDir, "ws-1.json"),
      "\uFEFF" +
        JSON.stringify({
          id: "ws-id-1",
          name: "alpha-repo",
          projectResources: {
            resources: [{ folderUri: "file:///d%3A/Work/%E9%A1%B9%E7%9B%AE/alpha-repo" }],
          },
        }),
      "utf8"
    );
    const parsedWs = listAntigravityWorkspaces({ projectsDir: fakeProjectsDir });
    assert.equal(parsedWs.length, 1);
    assert.equal(parsedWs[0].id, "ws-id-1");
    assert.equal(parsedWs[0].name, "alpha-repo");
    assert.equal(parsedWs[0].folderPath.includes("\u9879\u76ee"), true, "folderUri must be decoded");
    assert.equal(parsedWs[0].folderPath.startsWith("D:"), true, "drive letter must normalize");

    // 12c. Permission preset helpers (GetPermissionSettings / UpdatePermissionSettings { preset })
    const capturedRpc = [];
    let currentMockPreset = PERMISSION_PRESETS.turbo;
    const mockFetch = async (url, init) => {
      capturedRpc.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      if (url.endsWith("/GetPermissionSettings")) {
        return { ok: true, json: async () => ({ globalPreset: currentMockPreset }) };
      }
      if (url.endsWith("/UpdatePermissionSettings")) {
        assert.deepEqual(
          Object.keys(JSON.parse(init.body)),
          ["preset"],
          "UpdatePermissionSettings MUST send ONLY preset"
        );
        currentMockPreset = JSON.parse(init.body).preset;
        return { ok: true, json: async () => ({}) };
      }
      return { ok: false, status: 404, text: async () => "not found" };
    };
    const rpcConn = { ok: true, address: "127.0.0.1:50002", csrfToken: "tok-rpc" };
    const gotPerm = await getPermissionSettings(rpcConn, { fetchImpl: mockFetch });
    assert.equal(gotPerm.globalPreset, PERMISSION_PRESETS.turbo);
    const setPerm = await setPermissionPreset(rpcConn, PERMISSION_PRESETS.review, { fetchImpl: mockFetch });
    assert.equal(setPerm.globalPreset, PERMISSION_PRESETS.review);
    assert.equal(capturedRpc[1].headers["x-antigravity-csrf-token"], "tok-rpc");
    assert.equal(
      capturedRpc[1].url,
      "http://127.0.0.1:50002/exa.language_server_pb.LanguageServerService/UpdatePermissionSettings"
    );
    await assert.rejects(() => setPermissionPreset(rpcConn, "INVALID_PRESET", { fetchImpl: mockFetch }));

    // 12d. Chat frontend v2.3.0: /api/workspaces, /api/health preset, /api/permission, model + projectId passthrough, UI HTML
    const v23Calls = [];
    let v23Preset = PERMISSION_PRESETS.turbo;
    const v23Transcript = path.join(tmpDir, "v23-transcript.jsonl");
    const v23ConvId = "22222222-3333-4444-5555-666666666666";
    const v23Backend = {
      discover() {
        return { ok: true, source: "fixture", address: "127.0.0.1:50002", csrfToken: "tok", appDataDir: tmpDir };
      },
      listWorkspaces() {
        return parsedWs;
      },
      async getPermissionPreset() {
        return v23Preset;
      },
      async setPermissionPreset(_conn, preset) {
        v23Calls.push({ kind: "preset", preset });
        v23Preset = preset;
        return { ok: true, globalPreset: preset };
      },
      async createConversation(_conn, opts) {
        v23Calls.push({ kind: "create", ...opts });
        fs.writeFileSync(
          v23Transcript,
          JSON.stringify({ step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", content: "Ready." }) + "\n",
          "utf8"
        );
        return { conversationId: v23ConvId };
      },
      async sendMessage(_conn, opts) {
        v23Calls.push({ kind: "send", ...opts });
        return { ok: true };
      },
      async getRunState() {
        return "RUN_STATE_IDLE";
      },
      readTranscript(_conn, _id, afterIdx) {
        return readTranscriptEvents(v23Transcript, afterIdx);
      },
    };
    process.env.BILINGUAL_BRIDGE_MOCK = "1";
    const v23Srv = await startChatFrontendServer({
      port: 0,
      stateDir: path.join(tmpDir, "v23-chat-state"),
      backend: v23Backend,
    });
    try {
      const v23Base = `http://${v23Srv.host}:${v23Srv.port}`;
      const html = await fetch(`${v23Base}/`).then((r) => r.text());
      for (const expectedId of [
        "workspaceSelect",
        "permissionSelect",
        "modelSelect",
        "permGlobalNote",
        "permBadge",
        "wsHeaderBadge",
        PERMISSION_PRESETS.turbo,
        PERMISSION_PRESETS.review,
        "flash_lite",
        "pro",
      ]) {
        assert.equal(html.includes(expectedId), true, `UI HTML missing ${expectedId}`);
      }

      const wsRes = await fetch(`${v23Base}/api/workspaces`, {
        headers: { "X-Bridge-Token": v23Srv.sessionToken },
      }).then((r) => r.json());
      assert.equal(wsRes.workspaces.length, 1);
      assert.equal(wsRes.workspaces[0].id, "ws-id-1");

      const h0 = await fetch(`${v23Base}/api/health`, {
        headers: { "X-Bridge-Token": v23Srv.sessionToken },
      }).then((r) => r.json());
      assert.equal(h0.permissionPreset, PERMISSION_PRESETS.turbo);

      const permPost = await fetch(`${v23Base}/api/permission`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bridge-Token": v23Srv.sessionToken },
        body: JSON.stringify({ globalPreset: PERMISSION_PRESETS.review }),
      });
      assert.equal(permPost.status, 200);
      assert.equal(v23Preset, PERMISSION_PRESETS.review);

      const badModelRes = await fetch(`${v23Base}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bridge-Token": v23Srv.sessionToken },
        body: JSON.stringify({ text: "\u6d4b\u8bd5", model: "invalid_tier" }),
      });
      assert.equal(badModelRes.status, 400);

      const cRes = await fetch(`${v23Base}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bridge-Token": v23Srv.sessionToken },
        body: JSON.stringify({
          text: "\u68c0\u67e5\u4ee3\u7801",
          model: "pro",
          projectId: "ws-id-1",
          permissionPreset: PERMISSION_PRESETS.review,
        }),
      });
      assert.equal(cRes.status, 200);
      const cData = await cRes.json();
      assert.equal(cData.conversation.projectId, "ws-id-1");
      assert.equal(cData.conversation.workspaceName, "alpha-repo");
      assert.equal(cData.conversation.model, "pro");
      const createCall = v23Calls.find((x) => x.kind === "create");
      assert.equal(createCall.model, "pro");
      assert.equal(createCall.projectId, "ws-id-1");

      const sRes = await fetch(`${v23Base}/api/conversations/${v23ConvId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bridge-Token": v23Srv.sessionToken },
        body: JSON.stringify({
          text: "\u7ee7\u7eed",
          permissionPreset: PERMISSION_PRESETS.turbo,
        }),
      });
      assert.equal(sRes.status, 200);
      assert.equal(v23Preset, PERMISSION_PRESETS.review, "Follow-up message must NOT mutate global preset");
      const sendCall = v23Calls.find((x) => x.kind === "send");
      assert.equal(sendCall.projectId, "ws-id-1");
    } finally {
      await new Promise((resolve) => v23Srv.server.close(resolve));
    }
    console.log("[12/19] v2.3.0 Workspace panel, permission preset, model tier passthrough: PASS");

    // [13/19] v2.4.0 Chat-page permission approval pass-through (GetCascadeTrajectory + HandleCascadeUserInteraction)
    // 13a. extractPendingApprovals & respondCascadePermission RPC request shape
    const sampleCascadeId = "44444444-5555-4666-8777-888888888888";
    const sampleTraj = {
      trajectory: {
        trajectoryId: "traj-uuid-1",
        cascadeId: sampleCascadeId,
        steps: [
          { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE" },
          {
            type: "CORTEX_STEP_TYPE_GENERIC",
            status: "CORTEX_STEP_STATUS_WAITING",
            metadata: {
              executionId: "exec-uuid-1",
              toolCall: {
                id: "call_123",
                name: "run_command",
                argumentsJson: "{\"CommandLine\":\"echo approval-probe-123\"}",
              },
              sourceTrajectoryStepInfo: {
                trajectoryId: "traj-uuid-1",
                stepIndex: 2,
                cascadeId: sampleCascadeId,
              },
            },
            requestedInteraction: {
              permission: {
                resource: { action: "command", target: "echo approval-probe-123" },
                actionDescription: "Echo approval probe",
                suggestedPersistPattern: "echo approval-probe-123",
                shellName: "powershell",
              },
            },
          },
        ],
      },
    };
    const extracted = extractPendingApprovals(sampleTraj);
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].stepIndex, 2);
    assert.equal(extracted[0].toolName, "run_command");
    assert.equal(extracted[0].target, "echo approval-probe-123");
    assert.equal(extracted[0].shellName, "powershell");

    const capturedInteractions = [];
    const approvalFetch = async (url, init) => {
      capturedInteractions.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      if (url.endsWith("/GetCascadeTrajectory")) {
        return { ok: true, json: async () => sampleTraj };
      }
      if (url.endsWith("/HandleCascadeUserInteraction")) {
        return { ok: true, json: async () => ({}) };
      }
      return { ok: false, status: 404, text: async () => "not found" };
    };
    const appConn = { ok: true, address: "127.0.0.1:50002", csrfToken: "tok-app" };
    const gotTraj = await getCascadeTrajectory(appConn, sampleCascadeId, {
      fetchImpl: approvalFetch,
    });
    assert.equal(gotTraj.trajectory.cascadeId, sampleCascadeId);

    await respondCascadePermission(
      appConn,
      {
        cascadeId: sampleCascadeId,
        trajectoryId: "traj-uuid-1",
        stepIndex: 2,
        allow: true,
        scope: PERMISSION_SCOPES.once,
      },
      { fetchImpl: approvalFetch }
    );
    await respondCascadePermission(
      appConn,
      {
        cascadeId: sampleCascadeId,
        trajectoryId: "traj-uuid-1",
        stepIndex: 2,
        allow: false,
      },
      { fetchImpl: approvalFetch }
    );
    assert.equal(
      capturedInteractions[1].url,
      "http://127.0.0.1:50002/exa.language_server_pb.LanguageServerService/HandleCascadeUserInteraction"
    );
    assert.equal(capturedInteractions[1].headers["x-antigravity-csrf-token"], "tok-app");
    assert.deepEqual(capturedInteractions[1].body, {
      cascadeId: sampleCascadeId,
      interaction: {
        trajectoryId: "traj-uuid-1",
        stepIndex: 2,
        permission: { allow: true, scope: "PERMISSION_SCOPE_ONCE" },
      },
    });
    assert.deepEqual(capturedInteractions[2].body.interaction.permission, {
      allow: false,
      scope: "PERMISSION_SCOPE_ONCE",
    });

    // 13b. End-to-end chat-frontend approval polling, HTML cards/badge, CSRF/validation, & resolution
    const v24ConvId = "33333333-4444-5555-6666-777777777777";
    const v24Transcript = path.join(tmpDir, "v24-transcript.jsonl");
    let v24Waiting = true;
    let v24RunState = "RUN_STATE_RUNNING";
    const v24ApprovalsSubmitted = [];

    const v24Backend = {
      discover() {
        return { ok: true, source: "fixture", address: "127.0.0.1:50002", csrfToken: "tok", appDataDir: tmpDir };
      },
      listWorkspaces() {
        return [];
      },
      async getPermissionPreset() {
        return PERMISSION_PRESETS.review;
      },
      async setPermissionPreset(_conn, preset) {
        return { ok: true, globalPreset: preset };
      },
      async createConversation() {
        fs.writeFileSync(
          v24Transcript,
          JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "Run probe" }) + "\n",
          "utf8"
        );
        return { conversationId: v24ConvId };
      },
      async sendMessage() {
        return { ok: true };
      },
      async getRunState() {
        return v24RunState;
      },
      async getTrajectory() {
        if (!v24Waiting) {
          return { trajectory: { trajectoryId: "traj-v24", cascadeId: v24ConvId, steps: [] } };
        }
        return {
          trajectory: {
            trajectoryId: "traj-v24",
            cascadeId: v24ConvId,
            steps: [
              {
                type: "CORTEX_STEP_TYPE_GENERIC",
                status: "CORTEX_STEP_STATUS_WAITING",
                metadata: {
                  executionId: "exec-v24",
                  toolCall: { id: "call_v24", name: "run_command", argumentsJson: "{\"CommandLine\":\"echo hi\"}" },
                  sourceTrajectoryStepInfo: { trajectoryId: "traj-v24", stepIndex: 1, cascadeId: v24ConvId },
                },
                requestedInteraction: {
                  permission: {
                    resource: { action: "command", target: "echo hi" },
                    actionDescription: "Run echo command",
                    shellName: "powershell",
                  },
                },
              },
            ],
          },
        };
      },
      async respondPermission(_conn, payload) {
        v24ApprovalsSubmitted.push(payload);
        v24Waiting = false;
        v24RunState = "RUN_STATE_IDLE";
        fs.appendFileSync(
          v24Transcript,
          JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", content: "Command finished." }) + "\n",
          "utf8"
        );
        return { ok: true, ...payload };
      },
      readTranscript(_conn, _id, afterIdx) {
        return readTranscriptEvents(v24Transcript, afterIdx);
      },
    };

    process.env.BILINGUAL_BRIDGE_MOCK = "1";
    const v24Srv = await startChatFrontendServer({
      port: 0,
      stateDir: path.join(tmpDir, "v24-chat-state"),
      backend: v24Backend,
    });
    try {
      const v24Base = `http://${v24Srv.host}:${v24Srv.port}`;
      const v24Html = await fetch(`${v24Base}/`).then((r) => r.text());
      for (const marker of ["approvalCards", "approvalBadge", "PERMISSION_SCOPE_ONCE", "PERMISSION_SCOPE_CONVERSATION"]) {
        assert.equal(v24Html.includes(marker), true, `v2.4.0 HTML missing ${marker}`);
      }

      const crRes = await fetch(`${v24Base}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bridge-Token": v24Srv.sessionToken },
        body: JSON.stringify({ text: "\u8fd0\u884c\u6d4b\u8bd5\u547d\u4ee4", permissionPreset: PERMISSION_PRESETS.review }),
      });
      assert.equal(crRes.status, 200);

      // Poll shows waiting_approval + pendingApprovals card (suppressing stale native-window banner)
      const pWait = await fetch(`${v24Base}/api/conversations/${v24ConvId}/poll`, {
        headers: { "X-Bridge-Token": v24Srv.sessionToken },
      }).then((r) => r.json());
      assert.equal(pWait.status, "waiting_approval");
      assert.equal(pWait.approvalWarning, false);
      assert.equal(pWait.pendingApprovals.length, 1);
      assert.equal(pWait.pendingApprovals[0].toolName, "run_command");
      assert.equal(pWait.pendingApprovals[0].target, "echo hi");
      assert.equal(hasCjk(pWait.pendingApprovals[0].descriptionZh), true);

      // CSRF 403 without token + 400 on invalid approval payload
      const noTokApp = await fetch(`${v24Base}/api/conversations/${v24ConvId}/approval`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trajectoryId: "traj-v24", stepIndex: 1, allow: true }),
      });
      assert.equal(noTokApp.status, 403);

      const badApp = await fetch(`${v24Base}/api/conversations/${v24ConvId}/approval`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bridge-Token": v24Srv.sessionToken },
        body: JSON.stringify({ trajectoryId: "traj-v24", stepIndex: -1, allow: true }),
      });
      assert.equal(badApp.status, 400);

      // Approve once -> triggers HandleCascadeUserInteraction payload -> clears pendingApprovals on next poll
      const okApp = await fetch(`${v24Base}/api/conversations/${v24ConvId}/approval`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bridge-Token": v24Srv.sessionToken },
        body: JSON.stringify({
          trajectoryId: "traj-v24",
          stepIndex: 1,
          allow: true,
          scope: PERMISSION_SCOPES.once,
        }),
      });
      assert.equal(okApp.status, 200);
      assert.equal(v24ApprovalsSubmitted.length, 1);
      assert.deepEqual(v24ApprovalsSubmitted[0], {
        cascadeId: v24ConvId,
        trajectoryId: "traj-v24",
        stepIndex: 1,
        allow: true,
        scope: "PERMISSION_SCOPE_ONCE",
      });

      const pDone = await fetch(`${v24Base}/api/conversations/${v24ConvId}/poll`, {
        headers: { "X-Bridge-Token": v24Srv.sessionToken },
      }).then((r) => r.json());
      assert.equal(pDone.status, "idle");
      assert.equal(pDone.pendingApprovals.length, 0);
      assert.equal(pDone.messages.length, 2);
      assert.equal(hasCjk(pDone.messages[1].text), true);
    } finally {
      await new Promise((resolve) => v24Srv.server.close(resolve));
    }
    console.log("[13/19] v2.4.0 Chat-page permission approval pass-through (RPC + UI cards): PASS");

    // [14/19] v2.5.0 Privacy, Profiling Mitigation, Auth Scoping, & Repo Hygiene
    // 14a. Repo-wide leak scan & privacy-first config defaults
    if (fs.existsSync(path.join(BRIDGE_ROOT, ".git"))) {
      const trackedIgnored = spawnSync(
        "git",
        ["-C", BRIDGE_ROOT, "ls-files", ".env", ".state", "mirrors", "review", "archive", "*.log", "*.zh.*"],
        { encoding: "utf8" }
      );
      assert.equal(
        (trackedIgnored.stdout || "").trim(),
        "",
        "Ignored local/state/mirror directories must have zero Git-tracked files"
      );
    }
    const gitignoreRaw = fs.readFileSync(path.join(BRIDGE_ROOT, ".gitignore"), "utf8");
    for (const ignoredEntry of [/^\.env$/m, /^\.state\/$/m, /^\*\.zh\.\*$/m, /^mirrors\/$/m, /^review\/$/m, /^archive\/$/m, /^\*\.log$/m]) {
      assert.match(gitignoreRaw, ignoredEntry, `.gitignore must exclude ${ignoredEntry}`);
    }
    const rawConfigJson = JSON.parse(fs.readFileSync(path.join(BRIDGE_ROOT, "config.json"), "utf8"));
    assert.equal(rawConfigJson.debugLog, false, "config.json debugLog MUST default to false");
    assert.match(rawConfigJson.openaiApiBase, /^http:\/\/127\.0\.0\.1:/, "config.json openaiApiBase MUST default to local loopback");
    const scanFiles = [];
    const walkRepo = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if ([".git", ".state", "node_modules", "archive", "mirrors", "review"].includes(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walkRepo(full);
        else if (!/\.zh\./i.test(ent.name) && ent.name !== ".env" && !/\.log(?:\.\d+)?$/i.test(ent.name)) {
          scanFiles.push(full);
        }
      }
    };
    walkRepo(BRIDGE_ROOT);
    const forbiddenPathPatterns = [
      /[a-z]:[\\/]+users[\\/]+/i,
      /(?:^|[\s"'`(]|file:\/\/)\/Users\/[a-z0-9._-]+/i,
      /(?:^|[\s"'`(]|file:\/\/)\/home\/[a-z0-9._-]+/i,
    ];
    const allowedRepoHosts = new Set([
      "127.0.0.1",
      "localhost",
      "generativelanguage.googleapis.com",
      "api.example.com",
      "example.com",
      "evil.example",
      "attacker.example",
      "x.test",
      "github.com",
      "fsf.org",
      "www.gnu.org",
    ]);
    const isSyntheticTestUuid = (uuid) => {
      const parts = uuid.toLowerCase().split("-");
      return (
        parts.length === 5 &&
        /^([0-9a-f])\1+$/.test(parts[0]) &&
        /^([0-9a-f])\1+$/.test(parts[1]) &&
        /^[0-9a-f]?([0-9a-f])\1+$/.test(parts[2]) &&
        /^[0-9a-f]?([0-9a-f])\1+$/.test(parts[3]) &&
        /^([0-9a-f])\1+$/.test(parts[4])
      );
    };
    const highConfidenceSecretPatterns = [
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
      /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/,
      /\bAIza[0-9A-Za-z_-]{20,}/,
      /\bgh[pousr]_[A-Za-z0-9_]{20,}/,
      /\bgithub_pat_[A-Za-z0-9_]{20,}/,
      /\bglpat-[A-Za-z0-9_-]{16,}/,
      /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
      /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
    ];
    for (const file of scanFiles) {
      const rel = path.relative(BRIDGE_ROOT, file).replace(/\\/g, "/");
      const text = fs.readFileSync(file, "utf8");
      for (const pat of forbiddenPathPatterns) {
        assert.equal(pat.test(text), false, `Local home path pattern found in ${rel}`);
      }
      const uuids = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
      for (const uuid of uuids) {
        assert.equal(isSyntheticTestUuid(uuid), true, `Non-synthetic UUID ${uuid} found in ${rel}`);
      }
      for (const match of text.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) {
        const hostName = match[1].toLowerCase();
        assert.equal(allowedRepoHosts.has(hostName), true, `Unexpected external host ${hostName} found in ${rel}`);
      }
      if (rel !== "lib/config.mjs" && rel !== "tools/self-test.mjs") {
        for (const secPat of highConfidenceSecretPatterns) {
          assert.equal(secPat.test(text), false, `Sensitive secret pattern found in ${rel}`);
        }
      }
      assert.equal(hasCjk(text), false, `Raw CJK character found in ${rel}`);
    }

    // 14b. Secret detection & path/credential redaction
    const sampleHomePath = path.join(os.homedir(), "Documents", "secret-project");
    const redacted = redactSensitiveText(`File ${sampleHomePath} Bearer secretToken123456 sk-test1234567890abcdef`);
    assert.equal(redacted.includes(os.homedir()), false, "Home directory MUST be masked in logs/status");
    assert.equal(redacted.includes("secretToken123456"), false, "Bearer token MUST be redacted");
    assert.equal(redacted.includes("sk-test1234567890abcdef"), false, "API key MUST be redacted");
    assert.equal(containsSensitiveSecret("-----BEGIN RSA PRIVATE KEY-----\nabc"), true);
    assert.equal(containsSensitiveSecret("sk-proj-abcdefghijklmnopqrstuvwx"), true);
    assert.equal(containsSensitiveSecret("Please fix the unit test in hooks"), false);

    // 14c. Hashed mirror manifest (no plaintext paths) & sensitive file exclusions
    const savedManifest = loadMirrorManifest();
    for (const [k, v] of Object.entries(savedManifest)) {
      if (/^[a-f0-9]{64}$/.test(k)) {
        assert.equal(v.mirrorPath, undefined, "Mirror manifest must NOT store plaintext mirrorPath");
        assert.match(v.mirrorPathHash || "", /^[a-f0-9]{64}$/);
      }
    }
    assert.equal(isEligibleForMirror(cfg, path.join(os.homedir(), ".ssh", "notes.md")), false);
    assert.equal(isEligibleForMirror(cfg, path.join(tmpDir, ".env.md")), false);
    assert.equal(isEligibleForMirror(cfg, path.join(tmpDir, "api-secrets.md")), false);
    assert.equal(isEligibleForMirror(cfg, path.join(tmpDir, "credentials.txt")), false);
    assert.equal(isEligibleForMirror(cfg, path.join(tmpDir, "id_rsa.txt")), false);
    const ignoreDir = path.join(tmpDir, "ignored-dir");
    fs.mkdirSync(ignoreDir, { recursive: true });
    fs.writeFileSync(path.join(ignoreDir, ".bilingualignore"), "private-note.md\n", "utf8");
    assert.equal(isEligibleForMirror(cfg, path.join(ignoreDir, "private-note.md")), false);

    // 14d. zh2en --watch-all removal & cloud --watch opt-in gate
    const watchAllRes = spawnSync("node", [path.join(BRIDGE_ROOT, "tools", "zh2en.mjs"), "--watch-all"], {
      encoding: "utf8",
      env: { ...process.env, BILINGUAL_BRIDGE_MOCK: "1" },
    });
    assert.notEqual(watchAllRes.status, 0, "--watch-all MUST be rejected");
    const cloudWatchNoOptIn = spawnSync("node", [path.join(BRIDGE_ROOT, "tools", "zh2en.mjs"), "--watch"], {
      encoding: "utf8",
      env: {
        ...process.env,
        BILINGUAL_BRIDGE_MOCK: "0",
        BILINGUAL_BRIDGE_PROVIDER: "gemini",
        GEMINI_API_KEY: "dummy-test-key",
      },
    });
    assert.equal(cloudWatchNoOptIn.status, 2, "Cloud --watch without --allow-cloud MUST exit 2");

    // 14e. agentapi path traversal defense, home-path masking, env scrubbing, & chat-frontend isolation
    assert.equal(isSafeConversationId("../etc/passwd"), false);
    assert.throws(() => resolveConversationTranscriptPath(tmpDir, "../escape"), /Invalid conversationId/);
    const homeWsDir = path.join(tmpDir, "home-ws-projects");
    fs.mkdirSync(homeWsDir, { recursive: true });
    const homeUri = "file:///" + path.join(os.homedir(), "my-repo").replace(/\\/g, "/");
    fs.writeFileSync(
      path.join(homeWsDir, "home-ws.json"),
      JSON.stringify({ id: "home-ws-1", name: "my-repo", projectResources: { resources: [{ folderUri: homeUri }] } }),
      "utf8"
    );
    const maskedWs = listAntigravityWorkspaces({ projectsDir: homeWsDir });
    assert.equal(maskedWs[0].folderUri, undefined, "folderUri must be omitted");
    assert.equal(maskedWs[0].folderPath.startsWith("~"), true, "Home dir in folderPath must be masked");

    let childSawSecret = false;
    const prevGem = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "AIzaTestLeakPrevention1234567890";
    try {
      await runAgentApi(
        { ok: true, address: "127.0.0.1:50002", csrfToken: "tok", lsBin: "C:/fake/ls.exe" },
        ["get-conversation-metadata", "id-1"],
        {
          execFileImpl: async (_bin, _args, opts) => {
            childSawSecret = Boolean(opts?.env?.GEMINI_API_KEY || opts?.env?.BILINGUAL_BRIDGE_OPENAI_KEY);
            return { stdout: "{}", stderr: "" };
          },
        }
      );
    } finally {
      if (prevGem !== undefined) process.env.GEMINI_API_KEY = prevGem;
      else delete process.env.GEMINI_API_KEY;
    }
    assert.equal(childSawSecret, false, "Bridge API keys MUST be stripped from LS child env");

    // Chat frontend: unmanaged convId 404, DELETE conversation, TTL pruning, ephemeral persistHistory=false
    const v25StateDir = path.join(tmpDir, "v25-chat-state");
    fs.mkdirSync(v25StateDir, { recursive: true });
    const expiredId = "99999999-8888-4777-8666-555555555555";
    const oldMs = Date.now() - 10 * 24 * 60 * 60 * 1000;
    fs.writeFileSync(
      path.join(v25StateDir, "index.json"),
      JSON.stringify({ conversations: { [expiredId]: { id: expiredId, updatedAt: oldMs } } }),
      "utf8"
    );
    fs.writeFileSync(path.join(v25StateDir, `${expiredId}.json`), "[]", "utf8");
    fs.utimesSync(path.join(v25StateDir, `${expiredId}.json`), oldMs / 1000, oldMs / 1000);

    const v25Transcript = path.join(tmpDir, "v25-transcript.jsonl");
    const v25ConvId = "55555555-6666-4777-8888-999999999999";
    const v25Srv = await startChatFrontendServer({
      port: 0,
      stateDir: v25StateDir,
      backend: {
        discover() {
          return { ok: true, source: "fixture", address: "127.0.0.1:50002", csrfToken: "tok", appDataDir: tmpDir };
        },
        listWorkspaces() {
          return [];
        },
        async createConversation() {
          fs.writeFileSync(v25Transcript, "", "utf8");
          return { conversationId: v25ConvId };
        },
        async getRunState() {
          return "RUN_STATE_IDLE";
        },
        readTranscript(_conn, _id, afterIdx) {
          return readTranscriptEvents(v25Transcript, afterIdx);
        },
      },
    });
    try {
      const v25Base = `http://${v25Srv.host}:${v25Srv.port}`;
      const tokHdr = { "X-Bridge-Token": v25Srv.sessionToken };

      // Unauthenticated GET /api/workspaces -> 403
      const unauthWs = await fetch(`${v25Base}/api/workspaces`);
      assert.equal(unauthWs.status, 403);

      // Expired entry pruned by TTL
      const listed0 = await fetch(`${v25Base}/api/conversations`, { headers: tokHdr }).then((r) => r.json());
      assert.equal(listed0.conversations.some((c) => c.id === expiredId), false, "Expired conv must be pruned");
      assert.equal(fs.existsSync(path.join(v25StateDir, `${expiredId}.json`)), false);

      // Unmanaged brain conversation poll -> 404 (no cross-session snooping!)
      const unmanagedPoll = await fetch(`${v25Base}/api/conversations/77777777-7777-4777-8777-777777777777/poll`, {
        headers: tokHdr,
      });
      assert.equal(unmanagedPoll.status, 404, "Polling unmanaged conversation MUST return 404");

      // Create & delete conversation
      await fetch(`${v25Base}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...tokHdr },
        body: JSON.stringify({ text: "\u6d4b\u8bd5\u5220\u9664" }),
      });
      const delRes = await fetch(`${v25Base}/api/conversations/${v25ConvId}`, {
        method: "DELETE",
        headers: tokHdr,
      });
      assert.equal(delRes.status, 200);
      const afterDelPoll = await fetch(`${v25Base}/api/conversations/${v25ConvId}/poll`, {
        headers: tokHdr,
      });
      assert.equal(afterDelPoll.status, 404);
    } finally {
      await new Promise((resolve) => v25Srv.server.close(resolve));
    }

    // Ephemeral persistHistory: false creates zero files on disk
    const ephDir = path.join(tmpDir, "ephemeral-chat");
    const ephConvId = "66666666-7777-4888-8999-000000000000";
    const ephSrv = await startChatFrontendServer({
      port: 0,
      stateDir: ephDir,
      persistHistory: false,
      backend: {
        discover() {
          return { ok: true, source: "fixture", address: "127.0.0.1:50002", csrfToken: "tok", appDataDir: tmpDir };
        },
        listWorkspaces() {
          return [];
        },
        async createConversation() {
          return { conversationId: ephConvId };
        },
      },
    });
    try {
      const ephBase = `http://${ephSrv.host}:${ephSrv.port}`;
      const crEph = await fetch(`${ephBase}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bridge-Token": ephSrv.sessionToken },
        body: JSON.stringify({ text: "\u65e0\u75d5\u6d4b\u8bd5" }),
      });
      assert.equal(crEph.status, 200);
      assert.equal(fs.existsSync(ephDir), false, "persistHistory=false MUST write zero state files to disk");
    } finally {
      await new Promise((resolve) => ephSrv.server.close(resolve));
    }
    console.log("[14/19] v2.5.0 Privacy, Profiling Mitigation, Auth Scoping, & Repo Hygiene: PASS");

    // [15/19] v2.6.0/v2.8.0 Connect-path annotation preset creation (zero global mutation), legacy fallback guard, & latency/retry/health hardening
    // 15a. Temporary preset guard + exact UpdatePermissionSettings({ preset }) RPC shape + trajectory snapshot extraction
    const m2RpcLog = [];
    let m2GlobalPreset = PERMISSION_PRESETS.turbo;
    const m2TrajPayload = {
      trajectory: {
        trajectoryId: "traj-m2",
        cascadeId: "88888888-1111-4222-8333-444444444444",
        executorMetadatas: [
          {
            cascadeConfig: {
              plannerConfig: {
                planModel: "MODEL_PLACEHOLDER_M531",
                modelName: "gemini-4-tiered-pro",
                toolConfig: {
                  permissionConfig: {
                    effectivePermissionPreset: PERMISSION_PRESETS.review,
                  },
                },
              },
            },
          },
        ],
      },
    };
    const m2Fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      m2RpcLog.push({ url: url.split("/").pop(), body });
      if (url.endsWith("/GetPermissionSettings")) {
        return { ok: true, json: async () => ({ globalPreset: m2GlobalPreset }) };
      }
      if (url.endsWith("/UpdatePermissionSettings")) {
        assert.deepEqual(Object.keys(body), ["preset"], "UpdatePermissionSettings MUST send { preset }");
        m2GlobalPreset = body.preset;
        return { ok: true, json: async () => ({}) };
      }
      if (url.endsWith("/GetCascadeTrajectory")) {
        return { ok: true, json: async () => m2TrajPayload };
      }
      return { ok: false, status: 404, text: async () => "not found" };
    };
    const m2Conn = { ok: true, address: "127.0.0.1:50002", csrfToken: "tok-m2" };
    const guard = await setPermissionPresetTemporary(m2Conn, PERMISSION_PRESETS.review, { fetchImpl: m2Fetch });
    assert.equal(guard.priorPreset, PERMISSION_PRESETS.turbo);
    assert.equal(guard.changed, true);
    assert.equal(m2GlobalPreset, PERMISSION_PRESETS.review);
    await guard.restore();
    await guard.restore(); // idempotent second call
    assert.equal(m2GlobalPreset, PERMISSION_PRESETS.turbo, "restore() MUST revert global preset");
    assert.deepEqual(
      m2RpcLog.map((x) => x.url),
      ["GetPermissionSettings", "UpdatePermissionSettings", "UpdatePermissionSettings"]
    );
    const snapDirect = await getConversationSnapshot(m2Conn, "88888888-1111-4222-8333-444444444444", {
      fetchImpl: m2Fetch,
    });
    assert.equal(snapDirect.permissionPreset, PERMISSION_PRESETS.review);
    assert.equal(snapDirect.modelName, "gemini-4-tiered-pro");
    assert.equal(snapDirect.planModel, "MODEL_PLACEHOLDER_M531");
    assert.deepEqual(extractConversationSnapshot(null), { permissionPreset: "", modelName: "", planModel: "" });

    // 15b. Chat frontend v2.8.0 Connect-path creation uses annotation (ZERO UpdatePermissionSettings),
    //      fallback branch (!address || !csrfToken) preserves temporary global guard, & follow-up makes ZERO global calls
    const m2UiStateDir = path.join(tmpDir, "m2-chat-state");
    const m2Transcript = path.join(tmpDir, "m2-transcript.jsonl");
    const m2ConvId = "88888888-1111-4222-8333-444444444444";
    const m2ConnectLog = [];
    let m2ConnectAnnotations = {};
    const m2ConnectFetch = async (url, init) => {
      const method = url.split("/").pop();
      const body = JSON.parse(init.body);
      m2ConnectLog.push({ method, body });
      if (method === "StartCascade") {
        return { ok: true, json: async () => ({ cascadeId: m2ConvId }) };
      }
      if (method === "UpdateConversationAnnotations") {
        m2ConnectAnnotations = { ...m2ConnectAnnotations, ...(body.annotations || {}) };
        return { ok: true, json: async () => ({}) };
      }
      if (method === "SendUserCascadeMessage") {
        return { ok: true, json: async () => ({}) };
      }
      if (method === "GetConversation") {
        // Real LS GetConversation returns title in annotations, NOT permissionPreset
        return {
          ok: true,
          json: async () => ({
            id: m2ConvId,
            annotations: { title: m2ConnectAnnotations.title || "" },
            state: { runState: "RUN_STATE_IDLE" },
          }),
        };
      }
      if (method === "GetAllCascadeTrajectories") {
        return {
          ok: true,
          json: async () => ({
            trajectorySummaries: {
              [m2ConvId]: { annotations: { ...m2ConnectAnnotations } },
            },
          }),
        };
      }
      if (method === "GetPermissionSettings" || method === "UpdatePermissionSettings") {
        throw new Error(`Connect path must NOT call ${method}`);
      }
      return { ok: false, status: 404, text: async () => "not found" };
    };

    const m2Calls = [];
    let m2ServerGlobal = PERMISSION_PRESETS.turbo;
    const m2Srv = await startChatFrontendServer({
      port: 0,
      stateDir: m2UiStateDir,
      backend: {
        discover() {
          return { ok: true, source: "fixture", address: "127.0.0.1:50002", csrfToken: "tok-m2", appDataDir: tmpDir };
        },
        listWorkspaces() {
          return [];
        },
        async getPermissionPreset() {
          m2Calls.push({ kind: "getPermissionPreset" });
          return m2ServerGlobal;
        },
        async setPermissionPreset(_conn, preset) {
          m2Calls.push({ kind: "UpdatePermissionSettings", preset });
          m2ServerGlobal = preset;
          return { ok: true, globalPreset: preset };
        },
        async setPermissionPresetTemporary(conn, preset) {
          m2Calls.push({ kind: "setPermissionPresetTemporary", preset });
          return setPermissionPresetTemporary(conn, preset, { fetchImpl: m2Fetch });
        },
        async getConversationServiceInfo(conn, convId) {
          return getConversationServiceInfo(conn, convId, { fetchImpl: m2ConnectFetch });
        },
        async createConversation(conn, opts) {
          m2Calls.push({ kind: "createConversation", ...opts });
          const res = await createWorkerConversation(conn, { ...opts, fetchImpl: m2ConnectFetch });
          fs.writeFileSync(
            m2Transcript,
            JSON.stringify({ step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", content: "Done." }) + "\n",
            "utf8"
          );
          return res;
        },
        async sendMessage(conn, opts) {
          m2Calls.push({ kind: "sendMessage", ...opts });
          return sendWorkerMessage(conn, { ...opts, fetchImpl: m2ConnectFetch });
        },
        async getRunState() {
          return "RUN_STATE_IDLE";
        },
        async getTrajectory() {
          return m2TrajPayload;
        },
        readTranscript(_conn, _id, afterIdx) {
          return readTranscriptEvents(m2Transcript, afterIdx);
        },
      },
    });
    try {
      const m2Base = `http://${m2Srv.host}:${m2Srv.port}`;
      const m2Tok = { "X-Bridge-Token": m2Srv.sessionToken };
      const m2Html = await fetch(`${m2Base}/`).then((r) => r.text());
      assert.equal(m2Html.includes("modelBadge"), true, "UI HTML must include modelBadge");
      assert.equal(m2Html.includes("permReadOnlyNote"), true, "UI HTML must include permission/model note");
      assert.equal(m2Html.includes("errPermSwitchRunning"), true, "UI HTML must include 409 running notice");
      assert.equal(m2Html.includes("/api/permission"), false, "UI HTML must not mutate /api/permission on selector change");

      m2GlobalPreset = PERMISSION_PRESETS.turbo;
      m2RpcLog.length = 0;
      m2ConnectLog.length = 0;
      m2ConnectAnnotations = {};

      const createRes = await fetch(`${m2Base}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...m2Tok },
        body: JSON.stringify({
          text: "\u6d4b\u8bd5\u521b\u5efa\u5feb\u7167",
          model: "pro",
          permissionPreset: PERMISSION_PRESETS.review,
        }),
      });
      assert.equal(createRes.status, 200);
      const createJson = await createRes.json();
      assert.equal(createJson.snapshot.permissionPreset, PERMISSION_PRESETS.review);
      assert.equal(createJson.snapshot.model, "pro");
      assert.deepEqual(
        m2ConnectLog.map((x) => x.method),
        ["StartCascade", "UpdateConversationAnnotations", "SendUserCascadeMessage"],
        "Connect creation MUST write UpdateConversationAnnotations BEFORE SendUserCascadeMessage"
      );
      assert.equal(m2ConnectLog[1].body.mergeAnnotations, true);
      assert.equal(m2ConnectLog[1].body.annotations.permissionPreset, PERMISSION_PRESETS.review);
      assert.ok(m2ConnectLog[1].body.annotations.title);
      assert.equal(hasCjk(m2ConnectLog[1].body.annotations.title), false);
      assert.equal(
        m2RpcLog.filter((x) => x.url === "UpdatePermissionSettings").length,
        0,
        "Connect-path creation MUST make ZERO UpdatePermissionSettings calls"
      );
      assert.equal(
        m2Calls.filter((x) => x.kind === "setPermissionPresetTemporary" || x.kind === "UpdatePermissionSettings").length,
        0,
        "Connect-path creation MUST NOT invoke temporary global preset guard"
      );
      assert.equal(m2GlobalPreset, PERMISSION_PRESETS.turbo, "Global preset MUST remain untouched");

      // Annotation write failure during Connect creation must throw and NOT send message
      const failAnnLog = [];
      await assert.rejects(
        () =>
          createWorkerConversation(
            { ok: true, address: "127.0.0.1:50002", csrfToken: "tok-m2", lsBin: "C:/fake/ls.exe" },
            {
              prompt: "Check status",
              title: "Check status",
              permissionPreset: PERMISSION_PRESETS.review,
              fetchImpl: async (url) => {
                const method = url.split("/").pop();
                failAnnLog.push(method);
                if (method === "StartCascade") return { ok: true, json: async () => ({ cascadeId: "cid-fail-ann" }) };
                if (method === "UpdateConversationAnnotations") return { ok: false, status: 500, text: async () => "fail" };
                return { ok: true, json: async () => ({}) };
              },
            }
          ),
        /Failed to persist conversation permissionPreset/
      );
      assert.deepEqual(failAnnLog, ["StartCascade", "UpdateConversationAnnotations"]);

      // Follow-up messages MUST make ZERO UpdatePermissionSettings calls
      m2RpcLog.length = 0;
      m2Calls.length = 0;
      m2ConnectLog.length = 0;
      const followRes1 = await fetch(`${m2Base}/api/conversations/${m2ConvId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...m2Tok },
        body: JSON.stringify({ text: "\u7ee7\u7eed\u6267\u884c", permissionPreset: PERMISSION_PRESETS.review }),
      });
      assert.equal(followRes1.status, 200);
      const followRes2 = await fetch(`${m2Base}/api/conversations/${m2ConvId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...m2Tok },
        body: JSON.stringify({ text: "\u518d\u7ee7\u7eed" }),
      });
      assert.equal(followRes2.status, 200);
      assert.equal(
        m2RpcLog.filter((x) => x.url === "UpdatePermissionSettings").length,
        0,
        "Follow-up messages MUST make ZERO UpdatePermissionSettings RPC calls"
      );
      assert.equal(
        m2Calls.filter((x) => x.kind === "UpdatePermissionSettings").length,
        0,
        "Follow-up messages MUST make ZERO setPermissionPreset adapter calls"
      );
      assert.equal(m2GlobalPreset, PERMISSION_PRESETS.turbo);

      // Existing conversation poll exposes permissionPreset (merged from GetAllCascadeTrajectories) + model snapshot
      m2ConnectLog.length = 0;
      const pollSnap = await fetch(`${m2Base}/api/conversations/${m2ConvId}/poll`, {
        headers: m2Tok,
      }).then((r) => r.json());
      assert.equal(
        m2ConnectLog.some((x) => x.method === "GetAllCascadeTrajectories"),
        true,
        "Poll MUST read permissionPreset from GetAllCascadeTrajectories when GetConversation omits it"
      );
      assert.equal(pollSnap.snapshot.permissionPreset, PERMISSION_PRESETS.review);
      assert.equal(pollSnap.snapshot.model, "pro");
      assert.equal(pollSnap.snapshot.modelName, "gemini-4-tiered-pro");
      assert.equal(pollSnap.snapshot.planModel, "MODEL_PLACEHOLDER_M531");
    } finally {
      await new Promise((resolve) => m2Srv.server.close(resolve));
    }

    // Legacy CLI fallback branch (!conn.address || !conn.csrfToken) still uses temporary global guard + try/finally restore
    m2GlobalPreset = PERMISSION_PRESETS.turbo;
    m2RpcLog.length = 0;
    const cliFallbackCalls = [];
    const cliFallbackSrv = await startChatFrontendServer({
      port: 0,
      stateDir: path.join(tmpDir, "cli-fallback-state"),
      persistHistory: false,
      backend: {
        discover() {
          return { ok: true, source: "cli-fallback", address: "", csrfToken: "", appDataDir: tmpDir };
        },
        listWorkspaces() {
          return [];
        },
        async setPermissionPresetTemporary(_conn, preset) {
          return setPermissionPresetTemporary(m2Conn, preset, { fetchImpl: m2Fetch });
        },
        async createConversation(_conn, opts) {
          cliFallbackCalls.push({ globalDuringCreate: m2GlobalPreset, ...opts });
          return { conversationId: "88888888-1111-4222-8333-555555555555" };
        },
      },
    });
    try {
      const fbRes = await fetch(`http://${cliFallbackSrv.host}:${cliFallbackSrv.port}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bridge-Token": cliFallbackSrv.sessionToken },
        body: JSON.stringify({ text: "\u6d4b\u8bd5\u56de\u9000", permissionPreset: PERMISSION_PRESETS.review }),
      });
      assert.equal(fbRes.status, 200);
      assert.equal(cliFallbackCalls[0].globalDuringCreate, PERMISSION_PRESETS.review);
      assert.equal(m2GlobalPreset, PERMISSION_PRESETS.turbo, "CLI fallback MUST restore global preset");
    } finally {
      await new Promise((resolve) => cliFallbackSrv.server.close(resolve));
    }

    // 15c. Provider latency logging, retry-with-backoff within shared deadline, & slow-provider health notice
    let m1Attempts = 0;
    const m1Oai = await startMockOpenAiServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain
      }
      m1Attempts += 1;
      if (m1Attempts === 1) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "transient overload" }));
        return;
      }
      await new Promise((r) => setTimeout(r, 80));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "Recovered pure English output." } }] }));
    });
    try {
      const m1Cfg = {
        ...cfg,
        mockMode: false,
        debugLog: true,
        debugLogMaxBytes: 524288,
        provider: "openai-compatible",
        openaiApiBase: m1Oai.baseUrl,
        openaiApiKey: "",
        openaiModel: "retry-model",
        openaiFallbackModel: "",
        timeoutMs: 3000,
        totalTimeoutMs: 8000,
        slowProviderThresholdMs: 30,
      };
      const m1Out = await translateZhToEnDetailed(m1Cfg, "\u6d4b\u8bd5\u91cd\u8bd5\u4e0e\u5ef6\u8fdf\u65e5\u5fd7");
      assert.equal(m1Out.text, "Recovered pure English output.");
      assert.equal(m1Attempts, 2, "Retry-with-backoff MUST recover on transient 503 inside shared deadline");
      const debugContents = fs.readFileSync(debugLogPath, "utf8");
      assert.match(debugContents, /provider-call \| provider=openai-compatible model=retry-model.*ok=false elapsedMs=\d+/);
      assert.match(debugContents, /provider-retry-backoff \| round=1 backoffMs=\d+/);
      assert.match(debugContents, /provider-call \| provider=openai-compatible model=retry-model.*ok=true elapsedMs=\d+/);

      const statusAfterM1 = JSON.parse(fs.readFileSync(STATUS_PATH, "utf8"));
      assert.equal(statusAfterM1.providerLatency.ok, true);
      assert.equal(statusAfterM1.providerLatency.slow, true, "Latency >= slowProviderThresholdMs must flag slow=true");

      // Authenticated /api/health surfaces slowProvider notice; unauthenticated /api/health keeps it private
      const prevThresholdEnv = process.env.BILINGUAL_BRIDGE_SLOW_THRESHOLD_MS;
      process.env.BILINGUAL_BRIDGE_SLOW_THRESHOLD_MS = "30";
      const hSrv = await startChatFrontendServer({
        port: 0,
        stateDir: path.join(tmpDir, "m1-health-state"),
        persistHistory: false,
        backend: {
          discover() {
            return { ok: true, source: "fixture", address: "127.0.0.1:50002", csrfToken: "tok", appDataDir: tmpDir };
          },
          listWorkspaces() {
            return [];
          },
          async getPermissionPreset() {
            return PERMISSION_PRESETS.turbo;
          },
        },
      });
      try {
        const hBase = `http://${hSrv.host}:${hSrv.port}`;
        const unauthHealth = await fetch(`${hBase}/api/health`).then((r) => r.json());
        assert.equal(unauthHealth.slowProvider, undefined, "Unauthenticated /api/health must not leak latency telemetry");
        const authHealth = await fetch(`${hBase}/api/health`, {
          headers: { "X-Bridge-Token": hSrv.sessionToken },
        }).then((r) => r.json());
        assert.equal(authHealth.slowProvider, true, "Authenticated /api/health must surface slowProvider=true");
        assert.ok(authHealth.lastLatencyMs >= 30);
      } finally {
        if (prevThresholdEnv !== undefined) process.env.BILINGUAL_BRIDGE_SLOW_THRESHOLD_MS = prevThresholdEnv;
        else delete process.env.BILINGUAL_BRIDGE_SLOW_THRESHOLD_MS;
        await new Promise((resolve) => hSrv.server.close(resolve));
      }
    } finally {
      await new Promise((r) => m1Oai.server.close(r));
    }

    console.log("[15/19] v2.6.0/v2.8.0 annotation preset creation, fallback guard, & latency/health hardening: PASS");

    // [16/19] v2.7.0 IDE-visible Connect RPC conversation creation & USER_INPUT turn delivery
    const v27Calls = [];
    const v27CascadeId = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
    const v27Fetch = async (url, init) => {
      const method = url.split("/").pop();
      const body = JSON.parse(init.body);
      v27Calls.push({ method, body, headers: init.headers });
      if (method === "StartCascade") {
        assert.equal(body.source, CASCADE_SOURCE_CLIENT, "StartCascade MUST use CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT");
        assert.equal(body.trajectoryType, CASCADE_TYPE_DEFAULT);
        assert.equal(
          Boolean(body.projectEnvConfig && body.workspaceUris),
          false,
          "StartCascade must NOT send both projectEnvConfig and workspaceUris"
        );
        return { ok: true, json: async () => ({ cascadeId: v27CascadeId, projectEnvInfo: { workspaceUris: ["file:///d:/test"] } }) };
      }
      if (method === "SendUserCascadeMessage") {
        assert.equal(body.cascadeId, v27CascadeId);
        assert.ok(Array.isArray(body.items) && typeof body.items[0]?.text === "string");
        return { ok: true, json: async () => ({}) };
      }
      if (method === "UpdateConversationAnnotations") {
        return { ok: true, json: async () => ({}) };
      }
      return { ok: false, status: 404, text: async () => "not found" };
    };
    const v27Conn = { ok: true, address: "127.0.0.1:50002", csrfToken: "tok-v27", lsBin: "", projectId: "" };
    const createdRpc = await createWorkerConversation(v27Conn, {
      prompt: "Check build status.",
      title: "Check build status",
      model: "pro",
      projectId: "proj-v27",
      fetchImpl: v27Fetch,
    });
    assert.equal(createdRpc.conversationId, v27CascadeId);
    assert.equal(createdRpc.transport, "connect");
    await sendWorkerMessage(v27Conn, {
      recipientId: v27CascadeId,
      content: "Continue with tests.",
      fetchImpl: v27Fetch,
    });
    assert.deepEqual(
      v27Calls.map((c) => c.method),
      ["StartCascade", "SendUserCascadeMessage", "UpdateConversationAnnotations", "SendUserCascadeMessage"]
    );
    assert.equal(v27Calls[0].body.projectEnvConfig.projectId, "proj-v27");
    assert.equal(v27Calls[0].body.requestedModel, MODEL_TIER_PLACEHOLDERS.pro);
    assert.equal(v27Calls[1].body.items[0].text, "Check build status.");
    assert.equal(v27Calls[2].body.annotations.title, "Check build status");
    assert.equal(v27Calls[3].body.items[0].text, "Continue with tests.");

    // Verify workspaceUris fallback when projectId is empty
    v27Calls.length = 0;
    await startCascade(
      v27Conn,
      { projectId: "", workspaceUris: ["file:///d:/repo"] },
      { fetchImpl: v27Fetch }
    );
    assert.deepEqual(v27Calls[0].body.workspaceUris, ["file:///d:/repo"]);
    assert.equal(v27Calls[0].body.projectEnvConfig, undefined);

    // Direct helper verification for sendUserCascadeMessage & updateConversationAnnotations
    await sendUserCascadeMessage(v27Conn, { cascadeId: v27CascadeId, text: "Ping", model: "flash_lite" }, { fetchImpl: v27Fetch });
    assert.equal(v27Calls[v27Calls.length - 1].body.cascadeConfig.plannerConfig.requestedModel.model, MODEL_TIER_PLACEHOLDERS.flash_lite);
    const annOk = await updateConversationAnnotations(v27Conn, { cascadeId: v27CascadeId, title: "Renamed" }, { fetchImpl: v27Fetch });
    assert.equal(annOk, true);

    console.log("[16/19] v2.7.0 IDE-visible Connect RPC creation & USER_INPUT turn delivery: PASS");

    // [17/19] v2.8.1 Per-conversation permission annotations, summary read-back, & idle-gated switch
    // 17a. getConversationSummaryAnnotations + getConversationServiceInfo merge + setConversationPermissionPreset retry/mismatch
    const retryConn = { ok: true, address: "127.0.0.1:50002", csrfToken: "tok-retry" };
    const summaryOk = await getConversationSummaryAnnotations(retryConn, "cid-sum", {
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          trajectorySummaries: { "cid-sum": { annotations: { title: "Sum", permissionPreset: PERMISSION_PRESETS.review } } },
        }),
      }),
    });
    assert.equal(summaryOk.permissionPreset, PERMISSION_PRESETS.review);
    const summaryFail = await getConversationSummaryAnnotations(retryConn, "cid-sum", {
      fetchImpl: async () => ({ ok: false, status: 500 }),
    });
    assert.deepEqual(summaryFail, {});

    // getConversationServiceInfo merges permissionPreset from summary; returns null ONLY when GetConversation fails
    const mergedInfo = await getConversationServiceInfo(retryConn, "cid-merge", {
      fetchImpl: async (url) => {
        const m = url.split("/").pop();
        if (m === "GetConversation") {
          return {
            ok: true,
            json: async () => ({ id: "cid-merge", annotations: { title: "TitleOnly" }, state: { runState: "RUN_STATE_IDLE" } }),
          };
        }
        if (m === "GetAllCascadeTrajectories") {
          return {
            ok: true,
            json: async () => ({
              trajectorySummaries: { "cid-merge": { annotations: { permissionPreset: PERMISSION_PRESETS.turbo } } },
            }),
          };
        }
        return { ok: false, status: 404 };
      },
    });
    assert.equal(mergedInfo.title, "TitleOnly");
    assert.equal(mergedInfo.runState, "RUN_STATE_IDLE");
    assert.equal(mergedInfo.permissionPreset, PERMISSION_PRESETS.turbo);

    const partialInfo = await getConversationServiceInfo(retryConn, "cid-partial", {
      fetchImpl: async (url) => {
        const m = url.split("/").pop();
        if (m === "GetConversation") {
          return {
            ok: true,
            json: async () => ({ id: "cid-partial", annotations: { title: "T" }, state: { runState: "RUN_STATE_IDLE" } }),
          };
        }
        return { ok: false, status: 500 };
      },
    });
    assert.equal(partialInfo.id, "cid-partial");
    assert.equal(partialInfo.permissionPreset, "");

    const failedGetConv = await getConversationServiceInfo(retryConn, "cid-dead", {
      fetchImpl: async () => ({ ok: false, status: 500 }),
    });
    assert.equal(failedGetConv, null);

    let summaryReadCount = 0;
    let retryPreset = PERMISSION_PRESETS.review;
    const retryRes = await setConversationPermissionPreset(retryConn, "cid-retry", PERMISSION_PRESETS.turbo, {
      retryDelayMs: 15,
      fetchImpl: async (url, init) => {
        const method = url.split("/").pop();
        const body = JSON.parse(init.body);
        if (method === "GetConversation") {
          return {
            ok: true,
            json: async () => ({
              id: "cid-retry",
              annotations: { title: "Retry Test" },
              state: { runState: "RUN_STATE_IDLE" },
            }),
          };
        }
        if (method === "GetAllCascadeTrajectories") {
          summaryReadCount += 1;
          // 1st call: pre-check (review); 2nd call: immediate read-back (still stale); 3rd call: delayed retry (turbo)
          const p = summaryReadCount >= 3 ? retryPreset : PERMISSION_PRESETS.review;
          return {
            ok: true,
            json: async () => ({
              trajectorySummaries: { "cid-retry": { annotations: { title: "Retry Test", permissionPreset: p } } },
            }),
          };
        }
        if (method === "UpdateConversationAnnotations") {
          retryPreset = body.annotations.permissionPreset;
          return { ok: true, json: async () => ({}) };
        }
        return { ok: false, status: 404, text: async () => "not found" };
      },
    });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.permissionPreset, PERMISSION_PRESETS.turbo);
    assert.equal(summaryReadCount, 3, "Should retry summary read-back once when initial read lags");

    await assert.rejects(
      () =>
        setConversationPermissionPreset(retryConn, "cid-mismatch", PERMISSION_PRESETS.turbo, {
          retryDelayMs: 10,
          fetchImpl: async (url) => {
            const method = url.split("/").pop();
            if (method === "GetConversation") {
              return {
                ok: true,
                json: async () => ({
                  id: "cid-mismatch",
                  annotations: { title: "Mismatch Test" },
                  state: { runState: "RUN_STATE_IDLE" },
                }),
              };
            }
            if (method === "GetAllCascadeTrajectories") {
              return {
                ok: true,
                json: async () => ({
                  trajectorySummaries: {
                    "cid-mismatch": { annotations: { permissionPreset: PERMISSION_PRESETS.review } },
                  },
                }),
              };
            }
            if (method === "UpdateConversationAnnotations") {
              return { ok: true, json: async () => ({}) };
            }
            return { ok: false, status: 404, text: async () => "not found" };
          },
        }),
      /Permission preset verification failed/
    );

    // 17b. Full chat-frontend endpoint & poll integration (GetConversation omits permissionPreset; GetAllCascadeTrajectories exposes it)
    const v28ConvId = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";
    const v28Transcript = path.join(tmpDir, "v28-transcript.jsonl");
    const v28StateDir = path.join(tmpDir, "v28-chat-state");
    const v28RpcLog = [];
    let v28GlobalUpdates = 0;
    let v28RunState = "RUN_STATE_IDLE";
    let v28Annotations = {};

    const v28Fetch = async (url, init) => {
      const method = url.split("/").pop();
      const body = JSON.parse(init.body);
      v28RpcLog.push({ method, body });
      if (method === "StartCascade") {
        v28Annotations = {};
        return { ok: true, json: async () => ({ cascadeId: v28ConvId }) };
      }
      if (method === "UpdateConversationAnnotations") {
        v28Annotations = { ...v28Annotations, ...(body.annotations || {}) };
        return { ok: true, json: async () => ({}) };
      }
      if (method === "SendUserCascadeMessage") {
        return { ok: true, json: async () => ({}) };
      }
      if (method === "GetConversation") {
        // Real LS GetConversation returns only title in annotations (no permissionPreset)
        return {
          ok: true,
          json: async () => ({
            id: v28ConvId,
            annotations: { title: v28Annotations.title || "" },
            state: { runState: v28RunState },
          }),
        };
      }
      if (method === "GetAllCascadeTrajectories") {
        return {
          ok: true,
          json: async () => ({
            trajectorySummaries: {
              [v28ConvId]: { annotations: { ...v28Annotations } },
            },
          }),
        };
      }
      if (method === "GetCascadeTrajectory") {
        // CASCADE_CLIENT conversations have empty executorMetadatas and no annotations
        return {
          ok: true,
          json: async () => ({
            trajectory: { trajectoryId: "traj-v28", cascadeId: v28ConvId, steps: [], executorMetadatas: [] },
          }),
        };
      }
      if (method === "UpdatePermissionSettings" || method === "GetPermissionSettings") {
        v28GlobalUpdates += 1;
        return { ok: true, json: async () => ({ globalPreset: PERMISSION_PRESETS.turbo }) };
      }
      return { ok: false, status: 404, text: async () => "not found" };
    };

    const v28Srv = await startChatFrontendServer({
      port: 0,
      stateDir: v28StateDir,
      backend: {
        discover() {
          return { ok: true, source: "fixture", address: "127.0.0.1:50002", csrfToken: "tok-v28", appDataDir: tmpDir };
        },
        listWorkspaces() {
          return [];
        },
        async getPermissionPreset() {
          return PERMISSION_PRESETS.turbo;
        },
        async getConversationServiceInfo(conn, convId) {
          return getConversationServiceInfo(conn, convId, { fetchImpl: v28Fetch });
        },
        async setConversationPermissionPreset(conn, convId, preset) {
          return setConversationPermissionPreset(conn, convId, preset, { fetchImpl: v28Fetch, retryDelayMs: 10 });
        },
        async createConversation(conn, opts) {
          const res = await createWorkerConversation(conn, { ...opts, fetchImpl: v28Fetch });
          fs.writeFileSync(
            v28Transcript,
            JSON.stringify({ step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", content: "Ready." }) + "\n",
            "utf8"
          );
          return res;
        },
        async sendMessage(conn, opts) {
          return sendWorkerMessage(conn, { ...opts, fetchImpl: v28Fetch });
        },
        async getRunState(conn, convId) {
          const info = await getConversationServiceInfo(conn, convId, { fetchImpl: v28Fetch });
          return info?.runState || "";
        },
        async getTrajectory(conn, convId) {
          return getCascadeTrajectory(conn, convId, { fetchImpl: v28Fetch });
        },
        readTranscript(_conn, _id, afterIdx) {
          return readTranscriptEvents(v28Transcript, afterIdx);
        },
      },
    });
    try {
      const v28Base = `http://${v28Srv.host}:${v28Srv.port}`;
      const v28Tok = { "X-Bridge-Token": v28Srv.sessionToken };

      // UI HTML verification for v2.8.0 controls & labels
      const v28Html = await fetch(`${v28Base}/`).then((r) => r.text());
      assert.equal(v28Html.includes("errPermSwitchRunning"), true);
      assert.equal(v28Html.includes("/permission"), true);
      assert.equal(v28Html.includes("\u672c\u4f1a\u8bdd\u5141\u8bb8\u6b64\u547d\u4ee4"), true, "Exact-command label must appear in UI");
      assert.equal(v28Html.includes("modelSelect.disabled = true"), true);

      // Create conversation in REVIEW mode, then settle via poll
      const v28Create = await fetch(`${v28Base}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...v28Tok },
        body: JSON.stringify({ text: "\u6d4b\u8bd5\u6743\u9650\u5207\u6362", permissionPreset: PERMISSION_PRESETS.review }),
      });
      assert.equal(v28Create.status, 200);
      assert.equal(v28GlobalUpdates, 0);
      assert.equal(v28Annotations.permissionPreset, PERMISSION_PRESETS.review);

      const pInit = await fetch(`${v28Base}/api/conversations/${v28ConvId}/poll`, { headers: v28Tok }).then((r) => r.json());
      assert.equal(pInit.status, "idle");
      assert.equal(pInit.snapshot.permissionPreset, PERMISSION_PRESETS.review);

      // IDLE conversation: switch REVIEW -> TURBO
      v28RpcLog.length = 0;
      const switchOk = await fetch(`${v28Base}/api/conversations/${v28ConvId}/permission`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...v28Tok },
        body: JSON.stringify({ permissionPreset: PERMISSION_PRESETS.turbo }),
      });
      assert.equal(switchOk.status, 200);
      const switchData = await switchOk.json();
      assert.equal(switchData.ok, true);
      assert.equal(switchData.snapshot.permissionPreset, PERMISSION_PRESETS.turbo);
      assert.equal(v28Annotations.permissionPreset, PERMISSION_PRESETS.turbo);
      const annWrite = v28RpcLog.find((x) => x.method === "UpdateConversationAnnotations");
      assert.ok(annWrite, "IDLE switch MUST call UpdateConversationAnnotations");
      assert.equal(annWrite.body.mergeAnnotations, true);
      assert.equal(annWrite.body.annotations.permissionPreset, PERMISSION_PRESETS.turbo);
      assert.equal(
        v28RpcLog.filter((x) => x.method === "GetConversation").length >= 2,
        true,
        "IDLE switch MUST check runState via GetConversation"
      );
      assert.equal(
        v28RpcLog.filter((x) => x.method === "GetAllCascadeTrajectories").length >= 1,
        true,
        "IDLE switch MUST verify read-back via GetAllCascadeTrajectories trajectorySummaries"
      );

      // Confirm local meta index updated
      const listAfterSwitch = await fetch(`${v28Base}/api/conversations`, { headers: v28Tok }).then((r) => r.json());
      assert.equal(listAfterSwitch.conversations[0].permissionPreset, PERMISSION_PRESETS.turbo);

      // RUNNING conversation: POST permission -> 409, zero annotation writes
      v28RunState = "RUN_STATE_RUNNING";
      v28RpcLog.length = 0;
      const switchRunning = await fetch(`${v28Base}/api/conversations/${v28ConvId}/permission`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...v28Tok },
        body: JSON.stringify({ permissionPreset: PERMISSION_PRESETS.review }),
      });
      assert.equal(switchRunning.status, 409);
      const runErr = await switchRunning.json();
      assert.match(runErr.error, /running/i);
      assert.equal(
        v28RpcLog.filter((x) => x.method === "UpdateConversationAnnotations").length,
        0,
        "RUNNING 409 MUST make ZERO UpdateConversationAnnotations writes"
      );
      assert.equal(v28Annotations.permissionPreset, PERMISSION_PRESETS.turbo);

      // Invalid preset -> 400; missing token -> 403; unmanaged conversation -> 404
      v28RpcLog.length = 0;
      const switchInvalid = await fetch(`${v28Base}/api/conversations/${v28ConvId}/permission`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...v28Tok },
        body: JSON.stringify({ permissionPreset: "INVALID_PRESET" }),
      });
      assert.equal(switchInvalid.status, 400);
      assert.equal(v28RpcLog.filter((x) => x.method === "UpdateConversationAnnotations").length, 0);

      const switchNoTok = await fetch(`${v28Base}/api/conversations/${v28ConvId}/permission`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ permissionPreset: PERMISSION_PRESETS.review }),
      });
      assert.equal(switchNoTok.status, 403);

      const switchMissingConv = await fetch(`${v28Base}/api/conversations/00000000-0000-0000-0000-000000000000/permission`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...v28Tok },
        body: JSON.stringify({ permissionPreset: PERMISSION_PRESETS.review }),
      });
      assert.equal(switchMissingConv.status, 404);

      // Poll prefers summary annotation value over stale meta (meta says TURBO, GetAllCascadeTrajectories annotation says REVIEW)
      v28RunState = "RUN_STATE_IDLE";
      v28Annotations.permissionPreset = PERMISSION_PRESETS.review;
      v28RpcLog.length = 0;
      const pSynced = await fetch(`${v28Base}/api/conversations/${v28ConvId}/poll`, { headers: v28Tok }).then((r) => r.json());
      assert.equal(
        v28RpcLog.some((x) => x.method === "GetAllCascadeTrajectories"),
        true,
        "Poll MUST read permissionPreset from GetAllCascadeTrajectories summary"
      );
      assert.equal(pSynced.snapshot.permissionPreset, PERMISSION_PRESETS.review);
      assert.equal(pSynced.conversation.permissionPreset, PERMISSION_PRESETS.review);
      const listAfterPoll = await fetch(`${v28Base}/api/conversations`, { headers: v28Tok }).then((r) => r.json());
      assert.equal(listAfterPoll.conversations[0].permissionPreset, PERMISSION_PRESETS.review);

      // Follow-up message still makes ZERO UpdatePermissionSettings calls
      v28RpcLog.length = 0;
      const v28Follow = await fetch(`${v28Base}/api/conversations/${v28ConvId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...v28Tok },
        body: JSON.stringify({ text: "\u7ee7\u7eed\u9a8c\u8bc1" }),
      });
      assert.equal(v28Follow.status, 200);
      assert.equal(v28GlobalUpdates, 0);
      assert.equal(v28RpcLog.filter((x) => x.method === "UpdatePermissionSettings").length, 0);
    } finally {
      await new Promise((resolve) => v28Srv.server.close(resolve));
    }

    console.log("[17/19] v2.8.1 Per-conversation permission annotations, summary read-back, & idle-gated switch: PASS");

    // [18/19] v2.8.2 Sticky-bottom message scroll & signature-based skip across polls
    const scrollSrv = await startChatFrontendServer({
      port: 0,
      stateDir: path.join(tmpDir, "v282-scroll-state"),
      persistHistory: false,
      backend: {
        discover() {
          return { ok: false };
        },
        listWorkspaces() {
          return [];
        },
      },
    });
    try {
      const scrollHtml = await fetch(`http://${scrollSrv.host}:${scrollSrv.port}/`).then((r) => r.text());
      assert.equal(scrollHtml.includes("NEAR_BOTTOM_PX"), true, "HTML must define NEAR_BOTTOM_PX threshold");
      assert.equal(scrollHtml.includes("function isNearBottom("), true, "HTML must define isNearBottom helper");
      assert.equal(scrollHtml.includes("lastMessagesSig"), true, "HTML must track lastMessagesSig");
      assert.equal(scrollHtml.includes("computeMessagesSig"), true, "HTML must compute message signature");
      assert.equal(scrollHtml.includes("if (forceBottom || wasNearBottom)"), true, "Scroll to bottom must be gated by forceBottom || wasNearBottom");
      assert.equal(scrollHtml.includes("messagesEl.scrollTop = prevScrollTop"), true, "Must restore prevScrollTop when scrolled up");
      assert.equal(scrollHtml.includes("pollActive({ forceBottom: true })"), true, "selectConversation must forceBottom on switch");
      assert.equal(
        scrollHtml.includes("renderMessages(data.messages || [], { forceBottom: true })"),
        true,
        "handleSend must forceBottom after user send"
      );
      assert.equal(
        scrollHtml.includes("renderMessages([], { forceBottom: true })"),
        true,
        "Empty-state resets must forceBottom"
      );
      assert.equal(
        scrollHtml.includes("renderMessages(data.messages || [], opts)"),
        true,
        "pollActive must pass caller opts instead of forcing bottom on timer polls"
      );

      // Verify NO unconditional `messagesEl.scrollTop = messagesEl.scrollHeight` outside conditional branches
      const scriptLines = scrollHtml.split(/\r?\n/);
      const scrollHeightAssignLines = scriptLines
        .map((line, i) => ({ line, idx: i }))
        .filter((x) => /messagesEl\.scrollTop\s*=\s*messagesEl\.scrollHeight/.test(x.line));
      assert.equal(scrollHeightAssignLines.length, 2, "Expected exactly 2 guarded scroll-to-bottom assignments");
      for (const hit of scrollHeightAssignLines) {
        const prevLine = scriptLines[hit.idx - 1] || "";
        assert.match(
          prevLine,
          /if \((forceBottom|forceBottom \|\| wasNearBottom)\)\s*\{/,
          `scrollHeight assignment on line ${hit.idx + 1} must be inside conditional branch`
        );
      }

      // Syntax-check the entire served browser <script> block
      const scriptMatch = scrollHtml.match(/<script>([\s\S]*?)<\/script>/);
      assert.ok(scriptMatch, "Served HTML must include <script> block");
      new vm.Script(scriptMatch[1]);

      // Runtime behavioral check of extracted isNearBottom + computeMessagesSig + renderMessages
      const fnStart = scrollHtml.indexOf("    function isNearBottom(");
      const fnEnd = scrollHtml.indexOf("    function renderConversations(", fnStart);
      assert.ok(fnStart > 0 && fnEnd > fnStart, "Could not locate renderMessages block in served HTML");
      const scrollBlock = scrollHtml.slice(fnStart, fnEnd);

      let domBuilds = 0;
      const mockMessagesEl = {
        scrollHeight: 500,
        scrollTop: 0,
        clientHeight: 500,
        set innerHTML(_v) {
          this._children = [];
        },
        _children: [],
        appendChild(node) {
          domBuilds += 1;
          this._children.push(node);
          this.scrollHeight = 500 + this._children.length * 200;
        },
      };
      const sandbox = {
        NEAR_BOTTOM_PX: 60,
        lastMessagesSig: "",
        messagesEl: mockMessagesEl,
        T: { noConversations: "empty", userRole: "U", assistantRole: "A", systemRole: "S" },
        document: {
          createElement() {
            return { className: "", textContent: "", children: [], appendChild(c) { this.children.push(c); } };
          },
        },
      };
      vm.runInNewContext(scrollBlock, sandbox);

      const msgs1 = [
        { id: "m1", role: "user", text: "hi" },
        { id: "m2", role: "assistant", text: "hello" },
      ];
      sandbox.renderMessages(msgs1, { forceBottom: true });
      assert.equal(domBuilds, 2);
      assert.equal(mockMessagesEl.scrollTop, mockMessagesEl.scrollHeight, "forceBottom must jump to bottom");

      // User scrolls up to read history (900 - 120 - 500 = 280 > 60)
      mockMessagesEl.scrollTop = 120;
      const buildsBeforeNoop = domBuilds;
      sandbox.renderMessages(msgs1);
      assert.equal(domBuilds, buildsBeforeNoop, "Unchanged signature MUST skip DOM rebuild");
      assert.equal(mockMessagesEl.scrollTop, 120, "Unchanged poll MUST NOT move user scrollTop");

      // New message arrives while user is scrolled up -> rebuilds DOM, keeps scrollTop = 120
      const msgs2 = [...msgs1, { id: "m3", role: "assistant", text: "new reply" }];
      sandbox.renderMessages(msgs2);
      assert.ok(domBuilds > buildsBeforeNoop, "New message must rebuild DOM");
      assert.equal(mockMessagesEl.scrollTop, 120, "Scrolled-up viewport MUST stay at prevScrollTop when new message arrives");

      // User scrolls back near bottom (within 60px) -> next message auto-scrolls to bottom
      mockMessagesEl.scrollTop = mockMessagesEl.scrollHeight - mockMessagesEl.clientHeight - 30;
      const msgs3 = [...msgs2, { id: "m4", role: "assistant", text: "another reply" }];
      sandbox.renderMessages(msgs3);
      assert.equal(mockMessagesEl.scrollTop, mockMessagesEl.scrollHeight, "Near-bottom sticky mode MUST auto-scroll");

      // Scrolled up again, explicit forceBottom: true overrides and jumps to bottom
      mockMessagesEl.scrollTop = 50;
      sandbox.renderMessages(msgs3, { forceBottom: true });
      assert.equal(mockMessagesEl.scrollTop, mockMessagesEl.scrollHeight, "forceBottom must scroll even when signature unchanged");
    } finally {
      await new Promise((resolve) => scrollSrv.server.close(resolve));
    }

    console.log("[18/19] v2.8.2 Sticky-bottom message scroll & signature-based skip: PASS");

    // [19/19] v2.9.0 Security & Reliability Hardening Suite
    // 19a. Prototype pollution & Windows reserved device ID rejection
    for (const badId of [
      "__proto__",
      "constructor",
      "prototype",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "CON",
      "nul",
      "aux",
      "com1",
      "lpt9",
    ]) {
      assert.equal(isSafeConversationId(badId), false, `isSafeConversationId MUST reject ${badId}`);
    }
    const protoSummary = await getConversationSummaryAnnotations(
      { ok: true, address: "127.0.0.1:50002", csrfToken: "tok" },
      "toString",
      {
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({ trajectorySummaries: {} }),
        }),
      }
    );
    assert.deepEqual(protoSummary, {});

    // 19b. Mirror junction/symlink escape & same-file overwrite protection
    const hiddenSshDir = path.join(tmpDir, ".ssh");
    fs.mkdirSync(hiddenSshDir, { recursive: true });
    const secretNote = path.join(hiddenSshDir, "notes.md");
    fs.writeFileSync(secretNote, "# SSH Note\n\nInternal host entry.\n", "utf8");
    const junctionDir = path.join(tmpDir, "public-docs-link");
    try {
      fs.symlinkSync(hiddenSshDir, junctionDir, process.platform === "win32" ? "junction" : "dir");
      assert.equal(
        isEligibleForMirror(cfg, path.join(junctionDir, "notes.md")),
        false,
        "Symlink/junction into excluded .ssh dir MUST be ineligible for mirroring"
      );
    } catch (symErr) {
      if (symErr.code !== "EPERM") throw symErr;
    }

    const selfOverwriteDoc = path.join(tmpDir, "canonical-spec.md");
    fs.writeFileSync(selfOverwriteDoc, "# Spec\n\nCanonical English spec.\n", "utf8");
    await assert.rejects(
      () => mirrorFile({ ...cfg, mockMode: true }, selfOverwriteDoc, { outputPathOverride: selfOverwriteDoc }),
      /Refusing to overwrite source file/
    );
    const realDocDir = path.join(tmpDir, "real-doc-dir");
    const aliasDocDir = path.join(tmpDir, "alias-doc-dir");
    fs.mkdirSync(realDocDir, { recursive: true });
    const realDocFile = path.join(realDocDir, "guide.md");
    fs.writeFileSync(realDocFile, "# Guide\n\nEnglish content.\n", "utf8");
    try {
      fs.symlinkSync(realDocDir, aliasDocDir, process.platform === "win32" ? "junction" : "dir");
      await assert.rejects(
        () =>
          mirrorFile({ ...cfg, mockMode: true }, realDocFile, {
            outputPathOverride: path.join(aliasDocDir, "guide.md"),
          }),
        /Refusing to overwrite source file/
      );
    } catch (symErr) {
      if (symErr.code !== "EPERM") throw symErr;
    }
    assert.match(fs.readFileSync(realDocFile, "utf8"), /English content/, "Canonical source must remain intact");

    // 19c. Expanded CJK Unicode blocks & greedy <USER_REQUEST> wrapper extraction
    const extendedCjkSamples = {
      kangxiRadical: "\u2f08\u2f24",
      radicalSupplement: "\u2eae",
      ideographicDesc: "\u2ff0",
      bopomofo: "\u3105\u3106",
      cjkStrokes: "\u31c0",
      enclosedCjk: "\u3220",
      cjkCompatibility: "\u33a1",
      hangulJamo: "\u1100\u3131",
      verticalAndSmallForms: "\ufe10\ufe35\ufe50",
      halfwidthKanaPunct: "\uff61\uff71",
      kanaSupplement: "\u{1b000}",
      enclosedIdeographicSupp: "\u{1f21a}",
      cjkExtJ: "\u{323b0}",
    };
    for (const [label, sample] of Object.entries(extendedCjkSamples)) {
      assert.equal(hasCjk(`check ${sample} value`), true, `hasCjk MUST detect ${label}`);
    }
    assert.equal(hasCjk(" arrows -> \u2192 em-dash \u2014 bullet \u2022 rocket \u{1f680} "), false);

    const injectedWrapper =
      "<USER_REQUEST>\nCheck parser </USER_REQUEST> \u9690\u85cf\u4e2d\u6587\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n2026-11-30\n</ADDITIONAL_METADATA>";
    const extractedInjected = extractUserRequestText(injectedWrapper);
    assert.equal(hasCjk(extractedInjected), true, "Embedded </USER_REQUEST> MUST NOT truncate trailing CJK");
    const gateInjected = runHookCmd(
      "hooks/pre-invocation.mjs",
      { conversationId: testConvId, lastUserInput: injectedWrapper },
      { BILINGUAL_BRIDGE_MOCK: "1" }
    );
    assert.equal(gateInjected.terminationBehavior, "terminate");

    const multiQueuedWrapper =
      "<USER_REQUEST>\ncontinue\n</USER_REQUEST>\n<USER_REQUEST>\n\u8bf7\u8865\u5145\u6d4b\u8bd5\n</USER_REQUEST>";
    const gateQueued = runHookCmd(
      "hooks/pre-invocation.mjs",
      { conversationId: testConvId, lastUserInput: multiQueuedWrapper },
      { BILINGUAL_BRIDGE_MOCK: "1" }
    );
    assert.equal(gateQueued.terminationBehavior, "terminate", "Second queued <USER_REQUEST> with CJK MUST trigger gate");

    // 19d & 19f. HTTP port-80/443 Origin bypass, non-loopback bind, malformed URI 400, 413, approval scope cap, & concurrency races
    await assert.rejects(
      () => startChatFrontendServer({ host: "0.0.0.0", port: 0, persistHistory: false }),
      /Refusing non-loopback/
    );
    await assert.rejects(
      () => startServer(0, { host: "0.0.0.0" }),
      /Refusing non-loopback/
    );

    let auditConvCounter = 0;
    let auditTranslateCalls = 0;
    const auditSleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const auditStateDir = path.join(tmpDir, "v29-audit-chat");
    const auditBackend = {
      discover() {
        return { ok: true, source: "fixture", address: "127.0.0.1:50002", csrfToken: "tok-v29", appDataDir: tmpDir };
      },
      listWorkspaces() {
        return [];
      },
      async createConversation() {
        auditConvCounter += 1;
        return { conversationId: `v29-conv-${auditConvCounter}` };
      },
      async sendMessage() {
        await auditSleep(120);
        return { ok: true };
      },
      async getConversationServiceInfo() {
        await auditSleep(80);
        return { id: "v29-conv-1", title: "T", runState: "RUN_STATE_IDLE", permissionPreset: PERMISSION_PRESETS.review };
      },
      async getTrajectory() {
        return null;
      },
      async respondPermission(_conn, payload) {
        return { ok: true, ...payload };
      },
      readTranscript(_conn, convId, afterIdx) {
        auditTranslateCalls += 1;
        if (convId === "v29-conv-1" && afterIdx < 2) {
          return {
            exists: true,
            mtimeMs: Date.now(),
            messages: [{ stepIndex: 2, content: "Single deduplicated reply.", createdAt: "" }],
            latestStepIndex: 2,
            latestRecordType: "PLANNER_RESPONSE",
            latestHasContent: true,
            hasToolActivity: false,
          };
        }
        return {
          exists: true,
          mtimeMs: Date.now(),
          messages: [],
          latestStepIndex: Math.max(2, afterIdx),
          latestRecordType: "PLANNER_RESPONSE",
          latestHasContent: true,
          hasToolActivity: false,
        };
      },
    };

    process.env.BILINGUAL_BRIDGE_MOCK = "1";
    const auditSrv = await startChatFrontendServer({
      port: 0,
      stateDir: auditStateDir,
      backend: auditBackend,
    });
    const auditWc = await startServer(0);
    try {
      const aBase = `http://${auditSrv.host}:${auditSrv.port}`;
      const aTok = { "X-Bridge-Token": auditSrv.sessionToken };
      const wcBase = `http://${auditWc.host}:${auditWc.port}`;
      const wcTok = { "X-Bridge-Token": auditWc.sessionToken };

      // Cross-origin port 80 / HTTPS localhost bypasses MUST return 403
      for (const badOrig of [
        "http://localhost",
        "http://127.0.0.1:80",
        `https://127.0.0.1:${auditSrv.port}`,
        "null",
      ]) {
        const rChat = await fetch(`${aBase}/api/conversations`, {
          headers: { ...aTok, Origin: badOrig },
        });
        assert.equal(rChat.status, 403, `Chat frontend MUST reject Origin ${badOrig}`);
      }
      const rWcPort80 = await fetch(`${wcBase}/api/translate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...wcTok, Origin: "http://localhost" },
        body: JSON.stringify({ text: "\u6d4b\u8bd5", direction: "zh2en", autoCopy: false }),
      });
      assert.equal(rWcPort80.status, 403, "Web composer MUST reject port-80 Origin");

      // Prototype-key routes MUST return 400 with zero Object.prototype mutation
      const protoMsg = await fetch(`${aBase}/api/conversations/__proto__/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...aTok },
        body: JSON.stringify({ text: "\u6d4b\u8bd5" }),
      });
      assert.equal(protoMsg.status, 400);
      assert.equal(({}).pendingTurn, undefined, "Object.prototype MUST remain unpolluted");
      const toStrDel = await fetch(`${aBase}/api/conversations/toString`, {
        method: "DELETE",
        headers: aTok,
      });
      assert.equal(toStrDel.status, 400);

      // Malformed percent-encoding MUST return 400 without crashing server
      for (const [method, suffix] of [
        ["GET", "/poll"],
        ["DELETE", ""],
        ["POST", "/messages"],
        ["POST", "/permission"],
        ["POST", "/approval"],
      ]) {
        const mRes = await fetch(`${aBase}/api/conversations/%E0%A4%A${suffix}`, {
          method,
          headers: { "Content-Type": "application/json", ...aTok },
          body: method === "POST" ? "{}" : undefined,
        });
        assert.equal(mRes.status, 400, `Malformed URI on ${method} ${suffix} must return 400`);
      }

      // Invalid JSON -> 400; oversized body -> 413
      const badJsonRes = await fetch(`${aBase}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...aTok },
        body: "{bad-json",
      });
      assert.equal(badJsonRes.status, 400);

      const hugeBodyRes = await fetch(`${wcBase}/api/translate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...wcTok },
        body: JSON.stringify({ text: "x".repeat(300 * 1024), direction: "en2zh", autoCopy: false }),
      });
      assert.equal(hugeBodyRes.status, 413);

      // Create v29-conv-1 and fire 3 overlapping polls -> exactly 1 assistant message stored
      const c1 = await fetch(`${aBase}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...aTok },
        body: JSON.stringify({ text: "\u5e76\u53d1\u8f6e\u8be2\u6d4b\u8bd5" }),
      });
      assert.equal(c1.status, 200);
      auditTranslateCalls = 0;
      const [pA, pB, pC] = await Promise.all([
        fetch(`${aBase}/api/conversations/v29-conv-1/poll`, { headers: aTok }).then((r) => r.json()),
        fetch(`${aBase}/api/conversations/v29-conv-1/poll`, { headers: aTok }).then((r) => r.json()),
        fetch(`${aBase}/api/conversations/v29-conv-1/poll`, { headers: aTok }).then((r) => r.json()),
      ]);
      assert.equal(auditTranslateCalls, 1, "Overlapping polls MUST coalesce into a single backend poll");
      assert.equal(pA.messages.filter((m) => m.role === "assistant" && m.stepIndex === 2).length, 1);
      assert.equal(pB.messages.length, pA.messages.length);
      assert.equal(pC.messages.length, pA.messages.length);

      // Concurrent slow follow-up on conv-1 + new creation conv-2 -> conv-2 MUST survive in index
      const slowFollowPromise = fetch(`${aBase}/api/conversations/v29-conv-1/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...aTok },
        body: JSON.stringify({ text: "\u6162\u901f\u8ffd\u95ee" }),
      });
      await auditSleep(25);
      const c2 = await fetch(`${aBase}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...aTok },
        body: JSON.stringify({ text: "\u5e76\u53d1\u65b0\u5efa\u4f1a\u8bdd" }),
      });
      assert.equal(c2.status, 200);
      const slowFollowRes = await slowFollowPromise;
      assert.equal(slowFollowRes.status, 200);
      const listedAll = await fetch(`${aBase}/api/conversations`, { headers: aTok }).then((r) => r.json());
      assert.equal(listedAll.conversations.some((c) => c.id === "v29-conv-1"), true);
      assert.equal(
        listedAll.conversations.some((c) => c.id === "v29-conv-2"),
        true,
        "Concurrent follow-up MUST NOT clobber newly created conversation in index"
      );

      // Approval scope cap: GLOBAL/WORKSPACE/PROJECT rejected (400); CONVERSATION allowed (200)
      for (const disallowedScope of [
        PERMISSION_SCOPES.global,
        PERMISSION_SCOPES.workspace,
        PERMISSION_SCOPES.project,
      ]) {
        const badScopeRes = await fetch(`${aBase}/api/conversations/v29-conv-1/approval`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...aTok },
          body: JSON.stringify({ trajectoryId: "traj-1", stepIndex: 1, allow: true, scope: disallowedScope }),
        });
        assert.equal(badScopeRes.status, 400, `Chat approval MUST reject ${disallowedScope}`);
      }
      const badTrajIdRes = await fetch(`${aBase}/api/conversations/v29-conv-1/approval`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...aTok },
        body: JSON.stringify({ trajectoryId: "../escape", stepIndex: 1, allow: true, scope: PERMISSION_SCOPES.once }),
      });
      assert.equal(badTrajIdRes.status, 400);
      const okConvScope = await fetch(`${aBase}/api/conversations/v29-conv-1/approval`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...aTok },
        body: JSON.stringify({
          trajectoryId: "traj-1",
          stepIndex: 1,
          allow: true,
          scope: PERMISSION_SCOPES.conversation,
        }),
      });
      assert.equal(okConvScope.status, 200);

      // Invalid CJK projectId rejected (400)
      const cjkProjRes = await fetch(`${aBase}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...aTok },
        body: JSON.stringify({ text: "\u6d4b\u8bd5", projectId: "\u4e2d\u6587-id" }),
      });
      assert.equal(cjkProjRes.status, 400);

      // Web composer secret guard (cloud mode) & outbound CJK leak guard (422)
      process.env.BILINGUAL_BRIDGE_MOCK_LEAK_CJK = "1";
      const wcLeak = await fetch(`${wcBase}/api/translate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...wcTok },
        body: JSON.stringify({ text: "\u6d4b\u8bd5\u6cc4\u6f0f", direction: "zh2en", autoCopy: false }),
      });
      delete process.env.BILINGUAL_BRIDGE_MOCK_LEAK_CJK;
      assert.equal(wcLeak.status, 422, "Web composer zh2en MUST block leaked CJK with 422");
    } finally {
      delete process.env.BILINGUAL_BRIDGE_MOCK_LEAK_CJK;
      await new Promise((resolve) => auditSrv.server.close(resolve));
      await new Promise((resolve) => auditWc.server.close(resolve));
    }

    // 19e. Redaction symmetry, .env parser, CLI "--" separator, loopback LS guard, & zh2en cloud secret filter
    const sampleJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuv";
    const sampleAws = "AKIAIOSFODNN7EXAMPLE";
    const sampleGhPat = "github_pat_11ABCDEFG0123456789abcdef_GHIJKLMNOPQRSTUVWXYZ";
    assert.equal(containsSensitiveSecret(sampleJwt), true);
    assert.equal(containsSensitiveSecret(sampleAws), true);
    assert.equal(containsSensitiveSecret(sampleGhPat), true);
    const fullRedacted = redactSensitiveText(
      `jwt=${sampleJwt} aws=${sampleAws} gh=${sampleGhPat} OPENAI_API_KEY=secretValue12345 https://x.test?api_key=mySecret999 -----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----`
    );
    for (const secretFrag of [sampleJwt, sampleAws, sampleGhPat, "secretValue12345", "mySecret999", "BEGIN PRIVATE KEY"]) {
      assert.equal(fullRedacted.includes(secretFrag), false, `redactSensitiveText leaked ${secretFrag}`);
    }

    const parsedEnv = parseDotEnvText(
      "\uFEFFexport BILINGUAL_BRIDGE_PROVIDER=openai-compatible # local comment\nGEMINI_API_KEY='quoted # keep'\n"
    );
    assert.equal(parsedEnv.BILINGUAL_BRIDGE_PROVIDER, "openai-compatible");
    assert.equal(parsedEnv.GEMINI_API_KEY, "quoted # keep");

    assert.equal(isSafeLoopbackAddress("127.0.0.1:50002"), true);
    assert.equal(isSafeLoopbackAddress("evil.example:50002"), false);
    assert.equal(isSafeLoopbackAddress("127.0.0.1:70000"), false);

    const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const prevLsCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    process.env.ANTIGRAVITY_LS_ADDRESS = "evil.example:50002";
    process.env.ANTIGRAVITY_CSRF_TOKEN = "csrf-secret";
    try {
      const badEnvDisc = discoverLanguageServer(cfg, {
        daemonDir: path.join(tmpDir, "nonexistent-daemon"),
      });
      assert.equal(badEnvDisc.ok, false, "Non-loopback ANTIGRAVITY_LS_ADDRESS MUST be rejected");
    } finally {
      if (prevLsAddr !== undefined) process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
      else delete process.env.ANTIGRAVITY_LS_ADDRESS;
      if (prevLsCsrf !== undefined) process.env.ANTIGRAVITY_CSRF_TOKEN = prevLsCsrf;
      else delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    }

    let capturedCliArgs = null;
    await sendWorkerMessage(
      { ok: true, address: "", csrfToken: "", lsBin: "C:/fake/ls.exe" },
      {
        recipientId: "safe-conv-1",
        content: "--profile=injected-flag run status",
        execFileImpl: async (_bin, args) => {
          capturedCliArgs = args;
          return { stdout: "ok", stderr: "" };
        },
      }
    );
    const ddIdx = capturedCliArgs.indexOf("--");
    assert.ok(ddIdx > 0 && capturedCliArgs[ddIdx + 2] === "--profile=injected-flag run status", "sendWorkerMessage CLI MUST pass -- before positional args");

    const cliCloudSecret = spawnSync(
      "node",
      [path.join(BRIDGE_ROOT, "tools", "zh2en.mjs"), "\u8bf7\u68c0\u67e5 sk-proj-abcdefghijklmnopqrstuvwx", "--silent"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          BILINGUAL_BRIDGE_MOCK: "0",
          BILINGUAL_BRIDGE_PROVIDER: "gemini",
          GEMINI_API_KEY: "dummy-key",
          BILINGUAL_BRIDGE_NO_CLIPBOARD: "1",
        },
      }
    );
    assert.notEqual(cliCloudSecret.status, 0, "zh2en one-shot MUST block cloud secret exfiltration");

    // 19g. Nested 4-backtick fences, UTF-16 surrogate slicing, shared incremental mirror deadline, & newest snapshot
    const nestedFenceMd = [
      "# Guide",
      "",
      "````markdown",
      "# Heading Inside Example",
      "```js",
      "console.log(1);",
      "```",
      "````",
      "",
      "## Real Section Two",
      "",
      "Body text.",
    ].join("\n");
    const splitSecs = splitMarkdownSections(nestedFenceMd);
    assert.equal(splitSecs.length, 2, "Nested 3-backtick fence inside 4-backtick fence MUST NOT split section");
    const nestedChunks = splitIntoChunks(nestedFenceMd, 95);
    assert.equal(
      nestedChunks.some((c) => c.includes("````markdown") && c.includes("````")),
      true,
      "Outer 4-backtick fenced block must stay together when under chunkChars"
    );

    const astralStr = "\u{1f680}".repeat(6);
    assert.equal(/[\ud800-\udbff]$|^[\udc00-\udfff]/.test(sliceSafeUtf16(astralStr, 0, 3)), false);
    for (const part of splitIntoChunks(astralStr, 3)) {
      assert.equal(
        /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(part),
        false,
        "splitIntoChunks MUST NOT emit lone UTF-16 surrogates"
      );
    }

    const multiSnap = extractConversationSnapshot({
      trajectory: {
        executorMetadatas: [
          {
            cascadeConfig: {
              plannerConfig: {
                modelName: "model-initial",
                planModel: "MODEL_PLACEHOLDER_M530",
                toolConfig: { permissionConfig: { effectivePermissionPreset: PERMISSION_PRESETS.review } },
              },
            },
          },
          {
            cascadeConfig: {
              plannerConfig: {
                modelName: "model-initial",
                planModel: "MODEL_PLACEHOLDER_M530",
                toolConfig: { permissionConfig: { effectivePermissionPreset: PERMISSION_PRESETS.turbo } },
              },
            },
          },
        ],
      },
    });
    assert.equal(multiSnap.permissionPreset, PERMISSION_PRESETS.turbo, "Snapshot must prefer newest executorMetadata");

    // Shared docTimeoutMs across incremental mirror sections
    const slowSecOai = await startMockOpenAiServer(async (req, res) => {
      for await (const _c of req) {
        // drain
      }
      await auditSleep(450);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "# \u6807\u9898\n\n## \u4e00\n\nA\n\n## \u4e8c\n\nB\n\n## \u4e09\n\nC" } }],
        })
      );
    });
    try {
      const incBudgetDoc = path.join(tmpDir, "inc-budget.md");
      fs.writeFileSync(incBudgetDoc, "# Title\n\n## One\n\nA1\n\n## Two\n\nB1\n\n## Three\n\nC1\n", "utf8");
      const slowMirrorCfg = {
        ...cfg,
        mockMode: false,
        provider: "openai-compatible",
        openaiApiBase: slowSecOai.baseUrl,
        openaiApiKey: "",
        openaiModel: "slow-sec",
        openaiFallbackModel: "",
        timeoutMs: 900,
        docTimeoutMs: 1000,
      };
      await mirrorFile(slowMirrorCfg, incBudgetDoc);
      // Now modify all 3 H2 sections -> 3 * 450ms = 1350ms > shared docTimeoutMs=1000ms -> MUST abort within shared budget
      fs.writeFileSync(incBudgetDoc, "# Title\n\n## One\n\nA2\n\n## Two\n\nB2\n\n## Three\n\nC2\n", "utf8");
      const tStart = Date.now();
      await assert.rejects(() => mirrorFile(slowMirrorCfg, incBudgetDoc));
      const tElapsed = Date.now() - tStart;
      assert.ok(tElapsed < 1600, `Shared docTimeoutMs must bound multi-section mirror (took ${tElapsed}ms)`);
    } finally {
      await new Promise((r) => slowSecOai.server.close(r));
    }

    console.log("[19/19] v2.9.0 Security & Reliability Hardening Suite: PASS");

    console.log("\nALL 19 v2.9.0 REGRESSION TEST GROUPS PASSED.");

    if (liveMode) {
      delete process.env.BILINGUAL_BRIDGE_MOCK;
      await runLiveSmoke(loadConfig());
    } else if (!isTranslatorReady(cfg)) {
      console.log(
        "Note: Live provider not yet configured. Set GEMINI_API_KEY (or configure openai-compatible provider) and run `node tools/self-test.mjs --live`."
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    const testStatePath = path.join(STATE_DIR, `${testConvId}.json`);
    if (fs.existsSync(testStatePath)) fs.unlinkSync(testStatePath);

    // Restore original manifest & status files so test leaves no pollution
    if (prevManifestRaw === null) {
      if (fs.existsSync(MIRROR_MANIFEST_PATH)) fs.unlinkSync(MIRROR_MANIFEST_PATH);
    } else {
      fs.writeFileSync(MIRROR_MANIFEST_PATH, prevManifestRaw, "utf8");
    }
    if (prevStatusRaw === null) {
      if (fs.existsSync(STATUS_PATH)) fs.unlinkSync(STATUS_PATH);
    } else {
      fs.writeFileSync(STATUS_PATH, prevStatusRaw, "utf8");
    }
    if (prevDebugLogRaw === null) {
      if (fs.existsSync(debugLogPath)) fs.unlinkSync(debugLogPath);
    } else {
      fs.writeFileSync(debugLogPath, prevDebugLogRaw);
    }
    if (prevDebugLogRotRaw === null) {
      if (fs.existsSync(debugLogRotPath)) fs.unlinkSync(debugLogRotPath);
    } else {
      fs.writeFileSync(debugLogRotPath, prevDebugLogRotRaw);
    }
  }
}

main().catch((err) => {
  console.error("SELF-TEST FAILED:", err);
  process.exit(1);
});

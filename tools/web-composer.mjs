#!/usr/bin/env node
/**
 * Hardened localhost-only web composer for low-friction pre-send translation.
 * Security controls:
 *  - Loopback bind (`127.0.0.1`)
 *  - Strict Host header allowlist (blocks DNS rebinding)
 *  - Rejects foreign Origin / Referer headers on /api/*
 *  - Requires per-launch random X-Bridge-Token on POST /api/* (blocks local CSRF)
 * Observability:
 *  - Surfaces provider/local badge and `.state/last-status.json` hook health in /api/health
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import { copyToClipboard } from "../lib/clipboard.mjs";
import {
  containsSensitiveSecret,
  getActiveModel,
  isLocalProvider,
  isTranslatorReady,
  loadConfig,
  readLastStatus,
  redactSensitiveText,
} from "../lib/config.mjs";
import { hasCjk } from "../lib/state.mjs";
import { translateEnToZhDetailed, translateZhToEnDetailed } from "../lib/translator.mjs";

function renderHtml(sessionToken) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Bilingual Bridge v2.1</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0f1117;
      --panel: #171a23;
      --border: #2a3040;
      --text: #e6ebf5;
      --muted: #93a0b8;
      --accent: #4f8cff;
      --ok: #2ecc71;
      --warn: #f39c12;
      --err: #e74c3c;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--text);
      padding: 20px;
    }
    .wrap { max-width: 960px; margin: 0 auto; display: grid; gap: 16px; }
    header {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 12px; border-bottom: 1px solid var(--border); padding-bottom: 12px;
    }
    h1 { font-size: 18px; margin: 0; font-weight: 600; }
    .badge {
      font-size: 12px; padding: 4px 10px; border-radius: 999px;
      background: var(--panel); border: 1px solid var(--border); color: var(--muted);
    }
    .badge.ok { border-color: var(--ok); color: var(--ok); }
    .badge.warn { border-color: var(--warn); color: var(--warn); }
    .hook-bar {
      font-size: 12px; padding: 8px 12px; border-radius: 8px;
      background: var(--panel); border: 1px solid var(--border); color: var(--muted);
    }
    .hook-bar.err { border-color: var(--err); color: var(--err); }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    @media (max-width: 760px) { .grid { grid-template-columns: 1fr; } }
    .card {
      background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
      padding: 14px; display: flex; flex-direction: column; gap: 10px;
    }
    .card-head { display: flex; justify-content: space-between; align-items: center; font-size: 13px; color: var(--muted); }
    textarea {
      width: 100%; min-height: 240px; resize: vertical;
      background: #0c0e14; color: var(--text); border: 1px solid var(--border);
      border-radius: 8px; padding: 12px; font-size: 14px; line-height: 1.55;
      font-family: ui-monospace, SFMono-Regular, Consolas, "Microsoft YaHei", monospace;
    }
    textarea:focus { outline: 2px solid var(--accent); border-color: transparent; }
    .controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
    .btn-group { display: flex; gap: 8px; flex-wrap: wrap; }
    button {
      background: var(--accent); color: #fff; border: none; border-radius: 8px;
      padding: 8px 14px; font-size: 13px; font-weight: 600; cursor: pointer;
    }
    button.secondary { background: #232838; color: var(--text); border: 1px solid var(--border); }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .status { font-size: 13px; color: var(--muted); min-height: 20px; }
    .status.ok { color: var(--ok); }
    .status.err { color: var(--err); }
    .tabs { display: flex; gap: 8px; }
    .tab { padding: 6px 12px; border-radius: 8px; font-size: 12px; background: #1e2330; color: var(--muted); border: 1px solid var(--border); cursor: pointer; }
    .tab.active { background: var(--accent); color: #fff; border-color: var(--accent); }
    .hint { font-size: 12px; color: var(--muted); }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Bilingual Bridge v2.1 &middot; Local Pre-Send Composer</h1>
        <div class="hint">Convert prompts to pure English before pasting into Antigravity (zero CJK trace in backend context).</div>
      </div>
      <div id="healthBadge" class="badge">Checking...</div>
    </header>

    <div id="hookStatusBar" class="hook-bar">Hook status: loading...</div>

    <div class="controls">
      <div class="tabs">
        <button class="tab active" id="tabZhEn" type="button">ZH -&gt; EN (Send to Antigravity)</button>
        <button class="tab" id="tabEnZh" type="button">EN -&gt; ZH (Local Review)</button>
      </div>
      <label class="hint">
        <input type="checkbox" id="autoCopy" checked /> Auto-copy result to clipboard
      </label>
    </div>

    <div class="grid">
      <section class="card">
        <div class="card-head">
          <span id="inLabel">Input</span>
          <span class="hint">Shortcut: Ctrl + Enter</span>
        </div>
        <textarea id="inputBox" placeholder="Enter your prompt here..."></textarea>
        <div class="btn-group">
          <button id="goBtn" type="button">Translate &amp; Copy</button>
          <button id="clearBtn" class="secondary" type="button">Clear</button>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <span id="outLabel">Output (Pure English)</span>
          <button id="copyBtn" class="secondary" type="button">Copy</button>
        </div>
        <textarea id="outputBox" readonly placeholder="Translation output appears here..."></textarea>
        <div id="status" class="status"></div>
      </section>
    </div>
  </div>

  <script>
    const SESSION_TOKEN = ${JSON.stringify(sessionToken)};
    let direction = "zh2en";
    const inputBox = document.getElementById("inputBox");
    const outputBox = document.getElementById("outputBox");
    const statusEl = document.getElementById("status");
    const goBtn = document.getElementById("goBtn");
    const autoCopyEl = document.getElementById("autoCopy");
    const healthBadge = document.getElementById("healthBadge");
    const hookStatusBar = document.getElementById("hookStatusBar");
    const tabZhEn = document.getElementById("tabZhEn");
    const tabEnZh = document.getElementById("tabEnZh");
    const inLabel = document.getElementById("inLabel");
    const outLabel = document.getElementById("outLabel");

    function setStatus(text, cls = "") {
      statusEl.textContent = text;
      statusEl.className = "status" + (cls ? " " + cls : "");
    }

    function setDirection(next) {
      direction = next;
      tabZhEn.classList.toggle("active", next === "zh2en");
      tabEnZh.classList.toggle("active", next === "en2zh");
      inLabel.textContent = next === "zh2en" ? "Input (Source)" : "Input (English)";
      outLabel.textContent = next === "zh2en" ? "Output (Pure English)" : "Output (Localized Review)";
      inputBox.focus();
    }

    tabZhEn.onclick = () => setDirection("zh2en");
    tabEnZh.onclick = () => setDirection("en2zh");

    async function checkHealth() {
      try {
        const res = await fetch("/api/health", {
          headers: { "X-Bridge-Token": SESSION_TOKEN },
        });
        const data = await res.json();
        if (data.ready) {
          const modeTag = data.mockMode ? " (MOCK)" : (data.isLocal ? " (LOCAL)" : " (CLOUD)");
          healthBadge.textContent = "Ready · " + data.provider + "/" + data.model + modeTag;
          healthBadge.className = "badge ok";
        } else {
          healthBadge.textContent = "Not Configured (" + data.provider + ")";
          healthBadge.className = "badge warn";
        }
        const hooks = data.lastStatus?.hooks || {};
        const names = Object.keys(hooks);
        if (!names.length) {
          hookStatusBar.textContent = "Hook telemetry: no hook events recorded yet.";
          hookStatusBar.className = "hook-bar";
        } else {
          const anyErr = names.some((n) => !hooks[n].ok);
          hookStatusBar.className = "hook-bar" + (anyErr ? " err" : "");
          hookStatusBar.textContent = "Hook telemetry: " + names.map((n) => n + "=" + (hooks[n].ok ? "OK" : "ERR") + " (" + hooks[n].message + ")").join(" | ");
        }
      } catch {
        healthBadge.textContent = "Unreachable";
      }
    }

    async function doTranslate() {
      const text = inputBox.value.trim();
      if (!text) return;
      goBtn.disabled = true;
      setStatus("Translating...");
      try {
        const res = await fetch("/api/translate", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Bridge-Token": SESSION_TOKEN,
          },
          body: JSON.stringify({ text, direction, autoCopy: autoCopyEl.checked }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
        outputBox.value = data.result;
        if (autoCopyEl.checked) {
          try { await navigator.clipboard.writeText(data.result); } catch {}
        }
        const truncNote = data.truncated ? " [TRUNCATED]" : "";
        const copyNote = autoCopyEl.checked ? " · Copied to clipboard" : "";
        setStatus("Done (" + data.ms + "ms, " + data.chunkCount + " chunk(s))" + copyNote + truncNote, "ok");
      } catch (err) {
        setStatus("Error: " + err.message, "err");
      } finally {
        goBtn.disabled = false;
      }
    }

    goBtn.onclick = doTranslate;
    document.getElementById("clearBtn").onclick = () => {
      inputBox.value = "";
      outputBox.value = "";
      setStatus("");
      inputBox.focus();
    };
    document.getElementById("copyBtn").onclick = async () => {
      if (!outputBox.value) return;
      try {
        await navigator.clipboard.writeText(outputBox.value);
        setStatus("Copied to clipboard", "ok");
      } catch {
        outputBox.select();
        document.execCommand("copy");
        setStatus("Copied to clipboard", "ok");
      }
    };
    inputBox.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        doTranslate();
      }
    });

    checkHealth();
    setInterval(checkHealth, 15000);
    inputBox.focus();
  </script>
</body>
</html>`;
}

function readBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > maxBytes) {
        failed = true;
        req.resume();
        const err = new Error("Request body too large");
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (!failed) reject(err);
    });
  });
}

function parseJsonBody(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const err = new Error("JSON body must be an object");
      err.statusCode = 400;
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err.statusCode) throw err;
    const bad = new Error("Invalid JSON request body");
    bad.statusCode = 400;
    throw bad;
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  res.end(body);
}

function isLoopbackBindHost(host) {
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(String(host || "").trim().toLowerCase());
}

function isValidToken(candidate, expected) {
  const a = Buffer.from(String(candidate || ""), "utf8");
  const b = Buffer.from(String(expected || ""), "utf8");
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isAllowedLoopbackHost(hostHeader, boundPort) {
  if (!hostHeader) return false;
  const normalized = String(hostHeader).trim().toLowerCase();
  const allowed = new Set([
    `127.0.0.1:${boundPort}`,
    `localhost:${boundPort}`,
    `[::1]:${boundPort}`,
    "127.0.0.1",
    "localhost",
    "[::1]",
  ]);
  return allowed.has(normalized);
}

function isAllowedOriginOrReferer(headerVal, boundPort) {
  if (!headerVal) return true;
  try {
    const u = new URL(headerVal);
    const hostOk = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(u.hostname.toLowerCase());
    const effectivePort = u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80);
    return u.protocol === "http:" && hostOk && effectivePort === Number(boundPort);
  } catch {
    return false;
  }
}

export function startServer(portOverride, options = {}) {
  const cfg = loadConfig();
  const host = options.host || cfg.webComposerHost || "127.0.0.1";
  if (!isLoopbackBindHost(host)) {
    return Promise.reject(new Error(`Refusing non-loopback webComposerHost: ${host}`));
  }
  const port = portOverride !== undefined ? portOverride : cfg.webComposerPort;
  const sessionToken = crypto.randomBytes(24).toString("hex");
  let boundPort = port;

  const server = http.createServer(async (req, res) => {
    try {
      // 1. Strict Host allowlist (mitigates DNS rebinding)
      if (!isAllowedLoopbackHost(req.headers.host, boundPort)) {
        sendJson(res, 403, { error: "Forbidden host header" });
        return;
      }

      const urlPath = (req.url || "/").split("?")[0];

      // 2. Reject foreign Origin / Referer on all /api/* routes
      if (urlPath.startsWith("/api/")) {
        if (
          !isAllowedOriginOrReferer(req.headers.origin, boundPort) ||
          !isAllowedOriginOrReferer(req.headers.referer, boundPort)
        ) {
          sendJson(res, 403, { error: "Forbidden cross-origin request" });
          return;
        }
      }

      if (req.method === "GET" && urlPath === "/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy":
            "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
          "Cross-Origin-Resource-Policy": "same-origin",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Referrer-Policy": "no-referrer",
        });
        res.end(renderHtml(sessionToken));
        return;
      }

      if (req.method === "GET" && urlPath === "/api/health") {
        const liveCfg = loadConfig();
        const authed = isValidToken(req.headers["x-bridge-token"], sessionToken);
        const baseHealth = {
          ok: true,
          ready: isTranslatorReady(liveCfg),
          isLocal: isLocalProvider(liveCfg),
          mockMode: liveCfg.mockMode,
        };
        if (authed) {
          baseHealth.provider = liveCfg.provider;
          baseHealth.model = getActiveModel(liveCfg);
          baseHealth.fallbackModel =
            liveCfg.provider === "openai-compatible"
              ? liveCfg.openaiFallbackModel
              : liveCfg.fallbackModel;
          baseHealth.lastStatus = readLastStatus();
        }
        sendJson(res, 200, baseHealth);
        return;
      }

      if (req.method === "POST" && urlPath === "/api/translate") {
        // 3. Per-launch CSRF token verification
        if (!isValidToken(req.headers["x-bridge-token"], sessionToken)) {
          sendJson(res, 403, { error: "Missing or invalid X-Bridge-Token" });
          return;
        }

        const liveCfg = loadConfig();
        if (!isTranslatorReady(liveCfg)) {
          sendJson(res, 400, {
            error:
              "Translator provider is not configured in OS env or ~/.gemini/config/bilingual-bridge/.env",
          });
          return;
        }
        const raw = await readBody(req);
        const { text, direction = "zh2en", autoCopy = true } = parseJsonBody(raw);
        if (direction !== "zh2en" && direction !== "en2zh") {
          sendJson(res, 400, { error: "Invalid translation direction" });
          return;
        }
        const sourceText = String(text || "");
        if (!sourceText.trim()) {
          sendJson(res, 400, { error: "Empty text" });
          return;
        }
        if (!isLocalProvider(liveCfg) && !liveCfg.mockMode && containsSensitiveSecret(sourceText)) {
          sendJson(res, 400, {
            error:
              "Input appears to contain credentials or private key material; switch to a local provider or redact before translating.",
          });
          return;
        }
        const start = Date.now();
        const detail =
          direction === "en2zh"
            ? await translateEnToZhDetailed(liveCfg, sourceText, { mode: "chat" })
            : await translateZhToEnDetailed(liveCfg, sourceText);
        if (direction === "zh2en" && (!detail.text.trim() || hasCjk(detail.text))) {
          sendJson(res, 422, {
            error: "Outbound zero-CJK guard blocked translation output containing non-English CJK characters.",
          });
          return;
        }
        const copied =
          autoCopy && !liveCfg.disableClipboard ? copyToClipboard(detail.text) : false;
        sendJson(res, 200, {
          result: detail.text,
          copied,
          ms: Date.now() - start,
          chunkCount: detail.chunkCount,
          truncated: detail.truncated,
        });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, err.statusCode || 500, { error: redactSensitiveText(err.message) });
      }
    }
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      boundPort = addr.port;
      resolve({ server, host, port: boundPort, sessionToken });
    });
  });
}

if (
  import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` ||
  process.argv[1]?.endsWith("web-composer.mjs")
) {
  const shouldOpen = process.argv.includes("--open");
  startServer()
    .then(({ host, port }) => {
      const url = `http://${host}:${port}`;
      console.log(`Bilingual Bridge Web Composer running at ${url}`);
      console.log("Press Ctrl+C to stop.");
      if (shouldOpen && process.platform === "win32") {
        spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
      }
    })
    .catch((err) => {
      console.error(`Failed to start web composer: ${err.message}`);
      process.exit(1);
    });
}

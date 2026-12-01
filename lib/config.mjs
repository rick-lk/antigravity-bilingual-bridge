import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const BRIDGE_ROOT = path.resolve(__dirname, "..");
export const STATE_DIR = process.env.BILINGUAL_BRIDGE_STATE_DIR
  ? path.resolve(process.env.BILINGUAL_BRIDGE_STATE_DIR)
  : path.join(BRIDGE_ROOT, ".state");
export const STATUS_PATH = path.join(STATE_DIR, "last-status.json");
export const DEFAULT_CENTRAL_MIRROR_ROOT = path.join(BRIDGE_ROOT, "mirrors");

export function writeFileAtomicSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, targetPath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup error
    }
    fs.writeFileSync(targetPath, content, "utf8");
  }
}

export function parseDotEnvText(rawText) {
  const result = Object.create(null);
  const raw = String(rawText || "").replace(/^\uFEFF/, "");
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim().replace(/^export\s+/, "").trim();
    if (!key) continue;
    let val = line.slice(eqIdx + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    } else {
      val = val.replace(/\s+#.*$/, "").trim();
    }
    result[key] = val;
  }
  return result;
}

function parseDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return Object.create(null);
  return parseDotEnvText(fs.readFileSync(filePath, "utf8"));
}

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const norm = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(norm)) return true;
  if (["0", "false", "no", "off"].includes(norm)) return false;
  return fallback;
}

export function loadConfig() {
  const configPath = path.join(BRIDGE_ROOT, "config.json");
  let fileCfg = {};
  try {
    if (fs.existsSync(configPath)) {
      fileCfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
    }
  } catch {
    fileCfg = {};
  }

  const dotEnv = parseDotEnv(path.join(BRIDGE_ROOT, ".env"));
  const getEnv = (key) => process.env[key] ?? dotEnv[key];

  const apiKey = (getEnv("GEMINI_API_KEY") || getEnv("GOOGLE_API_KEY") || "").trim();
  const openaiApiKey = (
    getEnv("BILINGUAL_BRIDGE_OPENAI_KEY") ||
    getEnv("OPENAI_API_KEY") ||
    ""
  ).trim();
  const provider = (getEnv("BILINGUAL_BRIDGE_PROVIDER") || fileCfg.provider || "gemini")
    .trim()
    .toLowerCase();
  const enabled = parseBool(
    getEnv("BILINGUAL_BRIDGE_ENABLED"),
    fileCfg.enabled !== false
  );
  const debugLog = parseBool(
    getEnv("BILINGUAL_BRIDGE_DEBUG"),
    fileCfg.debugLog === true
  );
  const enableWorkspaceDiscovery = parseBool(
    getEnv("BILINGUAL_BRIDGE_WORKSPACE_DISCOVERY"),
    fileCfg.enableWorkspaceDiscovery !== false
  );
  const persistChatHistory = parseBool(
    getEnv("BILINGUAL_BRIDGE_PERSIST_HISTORY"),
    fileCfg.persistChatHistory !== false
  );
  const mockMode = parseBool(process.env.BILINGUAL_BRIDGE_MOCK, false);
  const disableClipboard = parseBool(process.env.BILINGUAL_BRIDGE_NO_CLIPBOARD, false);
  const mirrorStorageMode = (
    getEnv("BILINGUAL_BRIDGE_MIRROR_MODE") ||
    fileCfg.mirrorStorageMode ||
    "sibling"
  )
    .trim()
    .toLowerCase();

  return {
    enabled,
    provider: provider === "openai-compatible" ? "openai-compatible" : "gemini",
    apiKey: apiKey === "your_gemini_api_key_here" ? "" : apiKey,
    model: (getEnv("BILINGUAL_BRIDGE_MODEL") || fileCfg.model || "gemini-3.5-flash-lite").trim(),
    fallbackModel: (
      getEnv("BILINGUAL_BRIDGE_FALLBACK_MODEL") ||
      fileCfg.fallbackModel ||
      "gemini-2.5-flash-lite"
    ).trim(),
    apiBase: (
      getEnv("BILINGUAL_BRIDGE_API_BASE") ||
      fileCfg.apiBase ||
      "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/+$/, ""),
    openaiApiBase: (
      getEnv("BILINGUAL_BRIDGE_OPENAI_BASE") ||
      fileCfg.openaiApiBase ||
      "http://127.0.0.1:11434/v1"
    ).replace(/\/+$/, ""),
    openaiApiKey,
    openaiModel: (
      getEnv("BILINGUAL_BRIDGE_OPENAI_MODEL") ||
      fileCfg.openaiModel ||
      "qwen2.5:3b"
    ).trim(),
    openaiFallbackModel: (
      getEnv("BILINGUAL_BRIDGE_OPENAI_FALLBACK_MODEL") ||
      fileCfg.openaiFallbackModel ||
      ""
    ).trim(),
    timeoutMs: Number(getEnv("BILINGUAL_BRIDGE_TIMEOUT_MS")) || Number(fileCfg.timeoutMs) || 12000,
    totalTimeoutMs:
      Number(getEnv("BILINGUAL_BRIDGE_TOTAL_TIMEOUT_MS")) || Number(fileCfg.totalTimeoutMs) || 21000,
    docTimeoutMs:
      Number(getEnv("BILINGUAL_BRIDGE_DOC_TIMEOUT_MS")) || Number(fileCfg.docTimeoutMs) || 40000,
    slowProviderThresholdMs:
      Number(getEnv("BILINGUAL_BRIDGE_SLOW_THRESHOLD_MS")) || Number(fileCfg.slowProviderThresholdMs) || 5000,
    chunkChars: Number(fileCfg.chunkChars) || 8000,
    maxTotalChars: Number(fileCfg.maxTotalChars) || 120000,
    maxGateChars: Number(fileCfg.maxGateChars) || 24000,
    strictZeroChineseGate: parseBool(
      getEnv("BILINGUAL_BRIDGE_STRICT_GATE"),
      fileCfg.strictZeroChineseGate !== false
    ),
    requireApiKeyForGate: fileCfg.requireApiKeyForGate !== false,
    autoCopyGateTranslation: fileCfg.autoCopyGateTranslation !== false && !disableClipboard,
    translateAssistantOutput: fileCfg.translateAssistantOutput !== false,
    autoMirrorOutputFiles: fileCfg.autoMirrorOutputFiles !== false,
    mirrorStorageMode: mirrorStorageMode === "central" ? "central" : "sibling",
    mirrorCentralRoot: (
      getEnv("BILINGUAL_BRIDGE_CENTRAL_ROOT") ||
      fileCfg.mirrorCentralRoot ||
      DEFAULT_CENTRAL_MIRROR_ROOT
    ).trim(),
    mirrorMaxEntries: Number(fileCfg.mirrorMaxEntries) || 500,
    mirrorExtensions: Array.isArray(fileCfg.mirrorExtensions)
      ? fileCfg.mirrorExtensions.map((e) => e.toLowerCase())
      : [".md", ".txt"],
    mirrorExcludeNames: Array.isArray(fileCfg.mirrorExcludeNames)
      ? fileCfg.mirrorExcludeNames.map((n) => n.toLowerCase())
      : ["agents.md", "gemini.md", "claude.md"],
    mirrorExcludeDirs: Array.isArray(fileCfg.mirrorExcludeDirs)
      ? fileCfg.mirrorExcludeDirs.map((d) => d.toLowerCase())
      : [
          ".gemini",
          ".git",
          ".ssh",
          ".gnupg",
          ".aws",
          ".kube",
          "secrets",
          "node_modules",
          ".state",
          "dist",
          "build",
          "review",
          "archive",
        ],
    webComposerHost: fileCfg.webComposerHost || "127.0.0.1",
    webComposerPort: Number(getEnv("BILINGUAL_BRIDGE_PORT")) || Number(fileCfg.webComposerPort) || 18923,
    chatFrontendHost: fileCfg.chatFrontendHost || "127.0.0.1",
    chatFrontendPort:
      Number(getEnv("BILINGUAL_BRIDGE_CHAT_PORT")) || Number(fileCfg.chatFrontendPort) || 18924,
    chatPollMs: Number(fileCfg.chatPollMs) || 1500,
    chatSettleMs: Number(getEnv("BILINGUAL_BRIDGE_CHAT_SETTLE_MS")) || Number(fileCfg.chatSettleMs) || 8000,
    chatApprovalWarnMs: Number(fileCfg.chatApprovalWarnMs) || 45000,
    chatProjectId: (
      getEnv("BILINGUAL_BRIDGE_CHAT_PROJECT_ID") ||
      getEnv("ANTIGRAVITY_PROJECT_ID") ||
      fileCfg.chatProjectId ||
      ""
    ).trim(),
    enableWorkspaceDiscovery,
    persistChatHistory,
    languageServerPath: (getEnv("BILINGUAL_BRIDGE_LS_BIN") || fileCfg.languageServerPath || "").trim(),
    antigravityDataDir: (
      getEnv("BILINGUAL_BRIDGE_AGY_DATA_DIR") ||
      fileCfg.antigravityDataDir ||
      path.join(os.homedir(), ".gemini", "antigravity")
    ).trim(),
    uiHeader: fileCfg.uiHeader || "**[\u4e2d\u6587\u5448\u73b0 \u00b7 \u672c\u5730\u5c0f\u6a21\u578b\u7ffb\u8bd1]**",
    stateRetentionDays: Number(fileCfg.stateRetentionDays) || 7,
    debugLog,
    debugLogMaxBytes: Number(fileCfg.debugLogMaxBytes) || 524288,
    mockMode,
    disableClipboard,
  };
}

export function getActiveModel(cfg) {
  return cfg.provider === "openai-compatible" ? cfg.openaiModel : cfg.model;
}

export function isLocalProvider(cfg) {
  if (cfg.provider !== "openai-compatible") return false;
  try {
    const u = new URL(cfg.openaiApiBase);
    return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isTranslatorReady(cfg) {
  if (cfg.mockMode) return true;
  if (cfg.provider === "openai-compatible") {
    if (!cfg.openaiApiBase || !cfg.openaiModel) return false;
    return isLocalProvider(cfg) || Boolean(cfg.openaiApiKey);
  }
  return Boolean(cfg.apiKey);
}

export function loadGlossary() {
  const glossaryPath = path.join(BRIDGE_ROOT, "glossary.json");
  try {
    if (!fs.existsSync(glossaryPath)) return {};
    const raw = JSON.parse(fs.readFileSync(glossaryPath, "utf8"));
    const terms = raw?.terms && typeof raw.terms === "object" ? raw.terms : {};
    const out = {};
    for (const [k, v] of Object.entries(terms)) {
      if (typeof k === "string" && typeof v === "string" && k.trim() && v.trim()) {
        out[k.trim()] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/,
  /\bAIza[0-9A-Za-z_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{16,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /\b[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD)\s*=\s*\S{8,}/,
];

/**
 * Returns true when text appears to contain high-confidence credentials or private keys.
 */
export function containsSensitiveSecret(text) {
  const input = String(text || "");
  if (!input) return false;
  return SECRET_PATTERNS.some((re) => re.test(input));
}

/**
 * Masks the user's home directory path and sensitive credential patterns before logging/status output.
 */
export function redactSensitiveText(text) {
  let out = String(text ?? "");
  if (!out) return "";

  const home = os.homedir();
  if (home) {
    const escapedBack = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const homeSlash = home.replace(/\\/g, "/");
    const escapedSlash = homeSlash.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const flags = process.platform === "win32" ? "gi" : "g";
    out = out.replace(new RegExp(escapedBack, flags), "~");
    out = out.replace(new RegExp(escapedSlash, flags), "~");
  }

  return out
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED_PRIVATE_KEY]"
    )
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@")
    .replace(/([?&](?:api[_-]?key|key|token|access_token|secret)=)[^&\s#]+/gi, "$1[REDACTED]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]")
    .replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/g, "[REDACTED_KEY]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_KEY]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED_KEY]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}/g, "[REDACTED_TOKEN]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[REDACTED_TOKEN]")
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}/g, "[REDACTED_TOKEN]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED_TOKEN]")
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
      "[REDACTED_JWT]"
    )
    .replace(
      /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD)\s*=\s*)\S{8,}/g,
      "$1[REDACTED]"
    );
}

/**
 * Formats an upstream API HTTP error safely without leaking raw response bodies or keys.
 */
export function formatProviderHttpError(providerLabel, status, rawBody = "") {
  let detail = "";
  const text = String(rawBody || "").trim();
  if (text) {
    try {
      const parsed = JSON.parse(text);
      const msg = parsed?.error?.message || parsed?.message || "";
      if (typeof msg === "string" && msg.trim()) {
        detail = msg.trim();
      }
    } catch {
      detail = text;
    }
  }
  const safeDetail = detail ? redactSensitiveText(detail).replace(/\s+/g, " ").slice(0, 140) : "";
  const err = new Error(
    safeDetail ? `${providerLabel} HTTP ${status}: ${safeDetail}` : `${providerLabel} HTTP ${status}`
  );
  err.status = status;
  return err;
}

export function logDebug(cfg, label, detail = "") {
  if (!cfg?.debugLog) return;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const logPath = path.join(STATE_DIR, "debug.log");
    const maxBytes = cfg.debugLogMaxBytes || 524288;
    if (fs.existsSync(logPath)) {
      const stat = fs.statSync(logPath);
      if (stat.size >= maxBytes) {
        const rotated = path.join(STATE_DIR, "debug.log.1");
        try {
          if (fs.existsSync(rotated)) fs.unlinkSync(rotated);
          fs.renameSync(logPath, rotated);
        } catch {
          // Best-effort rotation
        }
      }
    }
    const stamp = new Date().toISOString();
    const safeDetail = detail ? redactSensitiveText(detail) : "";
    const line = `[${stamp}] ${label}${safeDetail ? ` | ${safeDetail}` : ""}\n`;
    fs.appendFileSync(logPath, line, "utf8");
  } catch {
    // Never break hooks on logging error
  }
}

export function recordStatus(hookName, entry) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    let data = { updatedAt: 0, hooks: {} };
    if (fs.existsSync(STATUS_PATH)) {
      try {
        data = JSON.parse(fs.readFileSync(STATUS_PATH, "utf8"));
        if (!data || typeof data !== "object") data = { updatedAt: 0, hooks: {} };
        if (!data.hooks || typeof data.hooks !== "object") data.hooks = {};
      } catch {
        data = { updatedAt: 0, hooks: {} };
      }
    }
    const now = Date.now();
    data.updatedAt = now;
    data.hooks[hookName] = {
      ok: Boolean(entry.ok),
      message: redactSensitiveText(String(entry.message || "")).slice(0, 240),
      provider: entry.provider || "",
      model: entry.model || "",
      at: new Date(now).toISOString(),
    };
    writeFileAtomicSync(STATUS_PATH, JSON.stringify(data, null, 2));
  } catch {
    // Never break hooks on status write error
  }
}

export function recordProviderLatency(cfg, entry) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    let data = { updatedAt: 0, hooks: {} };
    if (fs.existsSync(STATUS_PATH)) {
      try {
        data = JSON.parse(fs.readFileSync(STATUS_PATH, "utf8"));
        if (!data || typeof data !== "object") data = { updatedAt: 0, hooks: {} };
        if (!data.hooks || typeof data.hooks !== "object") data.hooks = {};
      } catch {
        data = { updatedAt: 0, hooks: {} };
      }
    }
    const now = Date.now();
    const thresholdMs = Number(cfg?.slowProviderThresholdMs) || 5000;
    const elapsedMs = Math.max(0, Math.round(Number(entry?.elapsedMs) || 0));
    const prev = data.providerLatency && typeof data.providerLatency === "object" ? data.providerLatency : {};
    const prevMax = Number(prev.maxRecentMs) || 0;
    data.updatedAt = now;
    data.providerLatency = {
      lastMs: elapsedMs,
      maxRecentMs: elapsedMs > prevMax ? elapsedMs : Math.round(prevMax * 0.7 + elapsedMs * 0.3),
      slow: !entry?.ok || elapsedMs >= thresholdMs,
      slowThresholdMs: thresholdMs,
      ok: Boolean(entry?.ok),
      provider: entry?.provider || "",
      model: entry?.model || "",
      at: new Date(now).toISOString(),
    };
    writeFileAtomicSync(STATUS_PATH, JSON.stringify(data, null, 2));
  } catch {
    // Never break hooks on latency status write error
  }
}

export function readLastStatus() {
  try {
    if (fs.existsSync(STATUS_PATH)) {
      return JSON.parse(fs.readFileSync(STATUS_PATH, "utf8"));
    }
  } catch {
    // Ignore corrupted status file
  }
  return { updatedAt: 0, hooks: {} };
}

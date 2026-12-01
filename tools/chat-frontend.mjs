#!/usr/bin/env node
/**
 * Loopback-only Chinese Proxy Chat Frontend for Antigravity (v2.2.0).
 *
 * Core guarantee:
 *  - User types Chinese directly in the browser UI (zero copy-paste, zero clipboard writes).
 *  - Outbound text is translated to English and MUST pass `hasCjk(outbound) === false`
 *    before any backend call; otherwise the send is blocked and a Chinese error is shown.
 *  - Backend (Antigravity worker conversation) receives ONLY pure English.
 *  - Inbound worker replies from `transcript_full.jsonl` are translated to Simplified Chinese
 *    and ONLY Chinese is rendered in the UI.
 *  - All Chinese UI literals are stored as \uXXXX escapes so this source file is CJK-free at rest.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  MODEL_TIERS,
  PERMISSION_PRESETS,
  PERMISSION_SCOPES,
  VALID_PERMISSION_PRESETS,
  VALID_PERMISSION_SCOPES,
  createWorkerConversation,
  discoverLanguageServer,
  extractConversationSnapshot,
  extractPendingApprovals,
  getCascadeTrajectory,
  getConversationServiceInfo,
  getPermissionSettings,
  isSafeConversationId,
  isSafeLoopbackAddress,
  listAntigravityWorkspaces,
  readTranscriptEvents,
  resolveConversationTranscriptPath,
  respondCascadePermission,
  sendWorkerMessage,
  setConversationPermissionPreset,
  setPermissionPreset,
  setPermissionPresetTemporary,
} from "../lib/agentapi.mjs";
import {
  STATE_DIR,
  containsSensitiveSecret,
  getActiveModel,
  isLocalProvider,
  isTranslatorReady,
  loadConfig,
  logDebug,
  readLastStatus,
  recordStatus,
  redactSensitiveText,
  writeFileAtomicSync,
} from "../lib/config.mjs";
import { hasCjk, pruneOldFilesInDir, sha256 } from "../lib/state.mjs";
import { translateEnToZhDetailed, translateZhToEnDetailed } from "../lib/translator.mjs";

const CHAT_STATE_DIR = path.join(STATE_DIR, "chat-frontend");
const ALLOWED_CHAT_APPROVAL_SCOPES = new Set([
  PERMISSION_SCOPES.once,
  PERMISSION_SCOPES.conversation,
]);
const SAFE_PROJECT_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const WIN_RESERVED_BASE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

// Pure-English worker session prompt (zero translation vocabulary)
export const WORKER_BOOTSTRAP_PREFIX =
  "You are a software engineering assistant. Respond directly to each request in clear English.";

const UI_TEXT = {
  title: "\u53cc\u8bed\u6865\u63a5 \u00b7 \u4e2d\u6587\u5bf9\u8bdd\u524d\u7aef",
  subtitle: "\u76f4\u63a5\u8f93\u5165\u4e2d\u6587\u5bf9\u8bdd\uff0c\u540e\u7aef\u5168\u7a0b\u7eaf\u82f1\u6587\u65e0\u611f\u77e5\uff0c\u524d\u7aef\u4ec5\u5448\u73b0\u4e2d\u6587",
  newChat: "+ \u65b0\u5efa\u5bf9\u8bdd",
  refresh: "\u5237\u65b0",
  conversations: "\u5bf9\u8bdd\u5217\u8868",
  noConversations: "\u6682\u65e0\u5bf9\u8bdd\uff0c\u70b9\u51fb\u5de6\u4e0a\u89d2\u65b0\u5efa\u6216\u76f4\u63a5\u5728\u4e0b\u65b9\u8f93\u5165\u5f00\u59cb\u3002",
  placeholder: "\u76f4\u63a5\u8f93\u5165\u4e2d\u6587\u9700\u6c42\u6216\u95ee\u9898\uff08Ctrl + Enter \u53d1\u9001\uff09...",
  send: "\u53d1\u9001",
  statusIdle: "\u7a7a\u95f2",
  statusTranslating: "\u6b63\u5728\u7ffb\u8bd1...",
  statusSending: "\u6b63\u5728\u53d1\u9001\u81f3\u540e\u7aef...",
  statusWorking: "\u540e\u7aef\u6b63\u5728\u601d\u8003\u6216\u6267\u884c\u5de5\u5177\uff0c\u8bf7\u7a0d\u5019...",
  statusError: "\u5f02\u5e38",
  approvalWarn:
    "\u540e\u7aef\u957f\u65f6\u95f4\u672a\u8fd4\u56de\u65b0\u6b65\u9aa4\uff0c\u53ef\u80fd\u6b63\u5728\u7b49\u5f85\u5de5\u5177\u6743\u9650\u5ba1\u6279\u3002\u8bf7\u5207\u6362\u5230 Antigravity \u539f\u751f\u7a97\u53e3\u786e\u8ba4\u662f\u5426\u6709\u5f85\u6279\u51c6\u64cd\u4f5c\uff0c\u6279\u51c6\u540e\u672c\u9875\u4f1a\u81ea\u52a8\u6062\u590d\u63a5\u6536\u56de\u590d\u3002",
  providerReadyLocal: "\u5c0f\u6a21\u578b\u5df2\u5c31\u7eea\uff08\u672c\u5730\uff09",
  providerReadyCloud: "\u5c0f\u6a21\u578b\u5df2\u5c31\u7eea\uff08\u4e91\u7aef\uff09",
  providerReadyMock: "\u5c0f\u6a21\u578b\u5df2\u5c31\u7eea\uff08\u6a21\u62df\u6a21\u5f0f\uff09",
  providerSlow: "\u54cd\u5e94\u8f83\u6162",
  providerNotReady: "\u5c0f\u6a21\u578b\u672a\u914d\u7f6e\uff08\u8bf7\u914d\u7f6e GEMINI_API_KEY \u6216\u672c\u5730\u6a21\u578b\uff09",
  lsConnected: "\u540e\u7aef\u5df2\u8fde\u63a5",
  lsDisconnected: "\u672a\u68c0\u6d4b\u5230\u8fd0\u884c\u4e2d\u7684 Antigravity \u540e\u7aef",
  errProviderNotReady: "\u7ffb\u8bd1\u5c0f\u6a21\u578b\u5c1a\u672a\u914d\u7f6e\uff0c\u5df2\u62d2\u7edd\u53d1\u9001\uff08\u4fdd\u62a4\u540e\u7aef\u96f6\u4e2d\u6587\u6c61\u67d3\uff09\u3002\u8bf7\u5148\u5728 .env \u6216\u73af\u5883\u53d8\u91cf\u4e2d\u914d\u7f6e GEMINI_API_KEY \u6216\u672c\u5730\u6a21\u578b\u3002",
  errOutboundGuard: "\u51fa\u7ad9\u96f6\u4e2d\u6587\u95e8\u7981\u62e6\u622a\uff1a\u7ffb\u8bd1\u7ed3\u679c\u4ecd\u6b8b\u7559\u975e\u7eaf\u82f1\u6587\u5b57\u7b26\uff0c\u5df2\u62d2\u7edd\u53d1\u9001\u81f3\u540e\u7aef\u3002\u8bf7\u91cd\u8bd5\u6216\u7b80\u5316\u8f93\u5165\u3002",
  errTranslateFailed: "\u4e2d\u8bd1\u82f1\u5931\u8d25\uff0c\u672a\u5411\u540e\u7aef\u53d1\u9001\u4efb\u4f55\u5185\u5bb9\uff1a",
  errReplyTranslateFailed: "\u540e\u7aef\u5df2\u8fd4\u56de\u5185\u5bb9\uff0c\u4f46\u672c\u5730\u82f1\u8bd1\u4e2d\u5931\u8d25\uff08\u5df2\u9690\u85cf\u82f1\u6587\u539f\u6587\uff09\uff0c\u8bf7\u68c0\u67e5\u7ffb\u8bd1\u6a21\u578b\u72b6\u6001\u3002",
  defaultChatTitle: "\u65b0\u5bf9\u8bdd",
  userRole: "\u6211",
  assistantRole: "\u52a9\u624b",
  systemRole: "\u7cfb\u7edf\u63d0\u793a",
  workspaceLabel: "\u5de5\u4f5c\u533a",
  workspaceAuto: "\u9ed8\u8ba4\u5de5\u4f5c\u533a\uff08\u81ea\u52a8\uff09",
  workspaceNoPath: "\u672a\u7ed1\u5b9a\u672c\u5730\u76ee\u5f55",
  permLabel: "\u6743\u9650\u6a21\u5f0f",
  permReview: "\u5ba1\u6838",
  permTurbo: "\u5feb\u901f",
  permBadgePrefix: "\u6743\u9650\uff1a",
  permUnknown: "\u672a\u77e5",
  permGlobalNote: "\u6743\u9650\u6a21\u5f0f\u6309\u5f53\u524d\u4f1a\u8bdd\u72ec\u7acb\u4fdd\u5b58\uff08\u4f1a\u8bdd\u6ce8\u89e3\uff09\uff0c\u4e0d\u4f1a\u4fee\u6539\u5168\u5c40\u9ed8\u8ba4\u8bbe\u7f6e\uff1b\u6a21\u578b\u6863\u4f4d\u5728\u521b\u5efa\u65f6\u56fa\u5b9a\u3002",
  permReadOnlyNote: "\u6743\u9650\u6a21\u5f0f\u4ec5\u4f5c\u7528\u4e8e\u5f53\u524d\u4f1a\u8bdd\uff0c\u7a7a\u95f2\u65f6\u53ef\u5207\u6362\uff08\u4e0d\u5f71\u54cd\u5168\u5c40\u8bbe\u7f6e\uff09\uff1b\u6a21\u578b\u6863\u4f4d\u5728\u521b\u5efa\u65f6\u56fa\u5b9a\uff08\u53ea\u8bfb\uff09\u3002",
  permUpdating: "\u6b63\u5728\u5207\u6362\u6743\u9650\u6a21\u5f0f...",
  errPermSwitchRunning: "\u5f53\u524d\u8f6e\u6b21\u6b63\u5728\u8fd0\u884c\uff0c\u8bf7\u7b49\u5f85\u672c\u8f6e\u5b8c\u6210\u540e\u518d\u5207\u6362\u6743\u9650\u6a21\u5f0f\u3002",
  modelBadgePrefix: "\u6a21\u578b\uff1a",
  readOnlyTag: "\uff08\u53ea\u8bfb\uff09",
  modelLabel: "\u6a21\u578b\u6863\u4f4d",
  modelFlashLite: "\u6781\u901f (flash_lite)",
  modelFlash: "\u5747\u8861 (flash)",
  modelPro: "\u9ad8\u9636 (pro)",
  wsBadgePrefix: "\u5de5\u4f5c\u533a\uff1a",
  statusWaitingApproval: "\u7b49\u5f85\u60a8\u5728\u672c\u9875\u5ba1\u6279\u64cd\u4f5c...",
  approvalBadgeWaiting: "\u5f85\u5ba1\u6279",
  approvalBadgeClear: "\u65e0\u5f85\u5ba1\u6279",
  approvalCardTitle: "\u9700\u8981\u6743\u9650\u5ba1\u6279",
  approvalTool: "\u5de5\u5177",
  approvalAction: "\u64cd\u4f5c\u7c7b\u578b",
  approvalTarget: "\u76ee\u6807 / \u547d\u4ee4",
  approvalDesc: "\u64cd\u4f5c\u8bf4\u660e",
  approvalShell: "\u7ec8\u7aef",
  approvalApproveOnce: "\u5141\u8bb8\u672c\u6b21",
  approvalApproveConv: "\u672c\u4f1a\u8bdd\u5141\u8bb8\u6b64\u547d\u4ee4",
  approvalDeny: "\u62d2\u7edd",
  approvalSubmitting: "\u6b63\u5728\u63d0\u4ea4\u5ba1\u6279...",
  deleteConv: "\u5220\u9664",
  errSensitiveSecret:
    "\u68c0\u6d4b\u5230\u7591\u4f3c\u5bc6\u94a5\u6216\u51ed\u636e\uff0c\u5df2\u62d2\u7edd\u53d1\u9001\u81f3\u4e91\u7aef\u7ffb\u8bd1\uff08\u8bf7\u6539\u7528\u672c\u5730\u6a21\u578b\u6216\u8131\u654f\u540e\u91cd\u8bd5\uff09\u3002",
};

function createStore(stateDir, { persist = true, retentionDays = 7 } = {}) {
  const indexPath = path.join(stateDir, "index.json");
  let memIndex = { conversations: {} };
  const memMessages = new Map();

  function ensureDir() {
    if (persist) {
      fs.mkdirSync(stateDir, { recursive: true });
    }
  }

  function msgPath(convId) {
    let safe = String(convId || "default").replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!safe || safe === "." || safe === ".." || WIN_RESERVED_BASE_RE.test(safe)) {
      safe = `conv_${sha256(String(convId || "default")).slice(0, 16)}`;
    }
    return path.join(stateDir, `${safe}.json`);
  }

  function normalizeConversationsMap(rawMap) {
    const out = {};
    if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return out;
    for (const [id, meta] of Object.entries(rawMap)) {
      if (!isSafeConversationId(id) || !meta || typeof meta !== "object") continue;
      out[id] = meta;
    }
    return out;
  }

  function pruneExpired(indexObj) {
    const safeMap = normalizeConversationsMap(indexObj?.conversations);
    const days = Number(retentionDays);
    if (!Number.isFinite(days) || days <= 0) return { conversations: safeMap };
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const nextConversations = {};
    for (const [id, meta] of Object.entries(safeMap)) {
      const ts = Number(meta?.updatedAt || meta?.createdAt || 0);
      if (!ts || ts >= cutoff) {
        nextConversations[id] = meta;
      } else if (persist) {
        try {
          const p = msgPath(id);
          if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch {
          // ignore
        }
      } else {
        memMessages.delete(id);
      }
    }
    if (persist) {
      pruneOldFilesInDir(stateDir, days, ["index.json"]);
    }
    return { conversations: nextConversations };
  }

  function loadIndex() {
    if (!persist) {
      memIndex = pruneExpired(memIndex);
      return { conversations: { ...memIndex.conversations } };
    }
    try {
      if (fs.existsSync(indexPath)) {
        const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
        if (parsed && typeof parsed === "object" && parsed.conversations) {
          return pruneExpired(parsed);
        }
      }
    } catch {
      // Ignore corrupted index
    }
    return { conversations: {} };
  }

  function saveIndex(index) {
    const pruned = pruneExpired(index);
    if (!persist) {
      memIndex = pruned;
      return;
    }
    ensureDir();
    writeFileAtomicSync(indexPath, JSON.stringify(pruned, null, 2));
  }

  function updateConversationMeta(convId, mutator) {
    const latest = loadIndex();
    if (!Object.hasOwn(latest.conversations, convId)) return null;
    const current = latest.conversations[convId];
    const next = mutator({ ...current });
    if (!next) return current;
    latest.conversations[convId] = next;
    saveIndex(latest);
    return next;
  }

  function loadMessages(convId) {
    if (!persist) {
      return [...(memMessages.get(convId) || [])];
    }
    try {
      const p = msgPath(convId);
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
        return Array.isArray(parsed) ? parsed : [];
      }
    } catch {
      // Ignore corrupted history
    }
    return [];
  }

  function saveMessages(convId, messages) {
    if (!persist) {
      memMessages.set(convId, [...messages]);
      return;
    }
    ensureDir();
    writeFileAtomicSync(msgPath(convId), JSON.stringify(messages, null, 2));
  }

  function appendMessage(convId, msg) {
    const list = loadMessages(convId);
    const stepIndex = typeof msg.stepIndex === "number" ? msg.stepIndex : -1;
    if (
      msg.role === "assistant" &&
      stepIndex >= 0 &&
      list.some((m) => m.role === "assistant" && m.stepIndex === stepIndex)
    ) {
      return list;
    }
    list.push({
      id: msg.id || crypto.randomUUID(),
      role: msg.role,
      text: msg.text,
      stepIndex,
      at: msg.at || new Date().toISOString(),
    });
    saveMessages(convId, list);
    return list;
  }

  function deleteConversation(convId) {
    const index = loadIndex();
    const existed = Object.hasOwn(index.conversations, convId);
    if (existed) {
      delete index.conversations[convId];
      saveIndex(index);
    }
    if (!persist) {
      memMessages.delete(convId);
    } else {
      try {
        const p = msgPath(convId);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
    return existed;
  }

  if (persist) {
    pruneOldFilesInDir(stateDir, retentionDays, ["index.json"]);
  }

  return {
    loadIndex,
    saveIndex,
    updateConversationMeta,
    loadMessages,
    saveMessages,
    appendMessage,
    deleteConversation,
  };
}

function createDefaultBackendAdapter(options = {}) {
  return {
    discover(cfg) {
      return discoverLanguageServer(cfg);
    },
    listWorkspaces(conn, cfg) {
      if (cfg && cfg.enableWorkspaceDiscovery === false) return [];
      return listAntigravityWorkspaces({
        appDataDir: conn?.appDataDir,
        projectsDir: options.projectsDir,
      });
    },
    async getPermissionPreset(conn) {
      const res = await getPermissionSettings(conn);
      return res?.globalPreset || "";
    },
    async setPermissionPreset(conn, preset) {
      return setPermissionPreset(conn, preset);
    },
    async setPermissionPresetTemporary(conn, preset) {
      return setPermissionPresetTemporary(conn, preset);
    },
    async getConversationServiceInfo(conn, convId) {
      return getConversationServiceInfo(conn, convId);
    },
    async setConversationPermissionPreset(conn, convId, preset) {
      return setConversationPermissionPreset(conn, convId, preset);
    },
    async createConversation(conn, opts) {
      return createWorkerConversation(conn, opts);
    },
    async sendMessage(conn, opts) {
      return sendWorkerMessage(conn, opts);
    },
    async getRunState(conn, convId) {
      const info = await getConversationServiceInfo(conn, convId);
      return info?.runState || "";
    },
    async getTrajectory(conn, convId) {
      return getCascadeTrajectory(conn, convId);
    },
    async respondPermission(conn, payload) {
      return respondCascadePermission(conn, payload);
    },
    readTranscript(conn, convId, afterStepIndex) {
      const p = resolveConversationTranscriptPath(conn.appDataDir, convId);
      return readTranscriptEvents(p, afterStepIndex);
    },
  };
}

function isLoopbackBindHost(host) {
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(String(host || "").trim().toLowerCase());
}

function isValidToken(candidate, expected) {
  const a = Buffer.from(String(candidate || ""), "utf8");
  const b = Buffer.from(String(expected || ""), "utf8");
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function safeDecodeUriSegment(raw) {
  try {
    return decodeURIComponent(String(raw || ""));
  } catch {
    return null;
  }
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

function readBody(req, maxBytes = 512 * 1024) {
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

function renderHtml(sessionToken, pollMs) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${UI_TEXT.title}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0e1118;
      --panel: #161b26;
      --sidebar: #121620;
      --border: #262e40;
      --text: #e7ecf5;
      --muted: #93a1b9;
      --accent: #4c8dff;
      --user-bubble: #1f3c6e;
      --bot-bubble: #1a202e;
      --ok: #2ecc71;
      --warn: #f39c12;
      --err: #e74c3c;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; height: 100vh; display: flex; overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      background: var(--bg); color: var(--text);
    }
    .sidebar {
      width: 260px; flex-shrink: 0; background: var(--sidebar);
      border-right: 1px solid var(--border); display: flex; flex-direction: column;
    }
    .side-top { padding: 14px; border-bottom: 1px solid var(--border); display: flex; gap: 8px; }
    .side-ws {
      padding: 10px 14px; border-bottom: 1px solid var(--border);
      display: flex; flex-direction: column; gap: 6px; background: #101521;
    }
    .side-ws label { font-size: 11px; color: var(--muted); font-weight: 600; }
    .ws-path {
      font-size: 11px; color: var(--muted); word-break: break-all;
      line-height: 1.35; min-height: 15px;
    }
    select {
      background: #0c0f16; color: var(--text); border: 1px solid var(--border);
      border-radius: 7px; padding: 6px 8px; font-size: 12px; font-family: inherit;
    }
    select:focus { outline: 2px solid var(--accent); border-color: transparent; }
    .side-list { flex: 1; overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 6px; }
    .conv-item {
      padding: 10px 12px; border-radius: 8px; cursor: pointer;
      border: 1px solid transparent; background: transparent; color: var(--text);
      text-align: left; font-size: 13px; display: flex; justify-content: space-between; align-items: center;
      gap: 6px;
    }
    .conv-item:hover { background: #1a2130; }
    .conv-item.active { background: #1e283c; border-color: var(--accent); }
    .conv-info { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 3px; }
    .conv-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .conv-badges { display: flex; gap: 4px; flex-wrap: wrap; }
    .conv-ws {
      font-size: 10px; padding: 1px 6px; border-radius: 999px;
      background: #141c2c; border: 1px solid #2b3a55; color: #9fc0ff;
      max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; margin-left: 8px; }
    .dot.working { background: var(--warn); }
    .dot.idle { background: var(--ok); }
    .conv-del {
      background: transparent; color: var(--muted); border: none; padding: 2px 6px;
      font-size: 12px; border-radius: 4px; cursor: pointer; flex-shrink: 0;
    }
    .conv-del:hover { color: var(--err); background: #2a1820; }
    .main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
    header {
      padding: 12px 18px; border-bottom: 1px solid var(--border);
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
      background: var(--panel);
    }
    .title-block h1 { margin: 0; font-size: 16px; }
    .title-block .sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
    .badges { display: flex; gap: 8px; flex-wrap: wrap; }
    .badge {
      font-size: 12px; padding: 4px 10px; border-radius: 999px;
      border: 1px solid var(--border); color: var(--muted); background: #0f131c;
    }
    .badge.ok { border-color: var(--ok); color: var(--ok); }
    .badge.warn { border-color: var(--warn); color: var(--warn); }
    .badge.err { border-color: var(--err); color: var(--err); }
    .banner {
      display: none; padding: 10px 18px; font-size: 13px;
      border-bottom: 1px solid var(--border);
    }
    .banner.warn { display: block; background: #2c2210; color: #ffd080; }
    .banner.err { display: block; background: #2e1416; color: #ff9c9c; }
    .messages {
      flex: 1; overflow-y: auto; padding: 18px; display: flex; flex-direction: column; gap: 12px;
    }
    .empty { color: var(--muted); font-size: 14px; margin: auto; text-align: center; max-width: 420px; }
    .msg {
      max-width: 82%; padding: 12px 14px; border-radius: 12px;
      font-size: 14px; line-height: 1.6; white-space: pre-wrap; word-break: break-word;
      border: 1px solid var(--border);
    }
    .msg.user { align-self: flex-end; background: var(--user-bubble); border-color: #2f5596; }
    .msg.assistant { align-self: flex-start; background: var(--bot-bubble); }
    .msg.system { align-self: center; background: #241b14; border-color: var(--warn); color: #ffd48a; font-size: 13px; }
    .msg-role { font-size: 11px; color: var(--muted); margin-bottom: 4px; }
    .composer {
      padding: 12px 18px; border-top: 1px solid var(--border); background: var(--panel);
      display: flex; flex-direction: column; gap: 8px;
    }
    .composer-controls {
      display: flex; flex-wrap: wrap; align-items: center; gap: 12px; font-size: 12px;
    }
    .ctrl-group { display: flex; align-items: center; gap: 6px; }
    .ctrl-group label { color: var(--muted); font-weight: 600; }
    .global-note { font-size: 11px; color: #f5c36c; }
    .composer-row { display: flex; gap: 10px; align-items: flex-end; }
    textarea {
      flex: 1; min-height: 68px; max-height: 220px; resize: vertical;
      background: #0c0f16; color: var(--text); border: 1px solid var(--border);
      border-radius: 10px; padding: 10px 12px; font-size: 14px; line-height: 1.5;
      font-family: inherit;
    }
    textarea:focus { outline: 2px solid var(--accent); border-color: transparent; }
    button {
      background: var(--accent); color: #fff; border: none; border-radius: 8px;
      padding: 9px 16px; font-size: 13px; font-weight: 600; cursor: pointer;
    }
    button.secondary { background: #22293a; color: var(--text); border: 1px solid var(--border); }
    button.approve-btn { background: #1f7a4c; }
    button.deny-btn { background: #9b2c2c; }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .approval-cards {
      display: none; padding: 10px 18px; border-top: 1px solid var(--border);
      background: #1b1710; flex-direction: column; gap: 8px;
    }
    .approval-cards.has-items { display: flex; }
    .approval-card {
      border: 1px solid var(--warn); background: #231d12; border-radius: 10px;
      padding: 10px 12px; display: flex; flex-direction: column; gap: 6px;
    }
    .approval-head { font-size: 13px; font-weight: 700; color: #ffd080; }
    .approval-meta { font-size: 12px; color: var(--text); display: grid; gap: 3px; }
    .approval-code {
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
      background: #0d111a; padding: 4px 8px; border-radius: 6px;
      border: 1px solid var(--border); word-break: break-all; font-size: 12px;
    }
    .approval-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; }
    .status-line { font-size: 12px; color: var(--muted); min-height: 18px; }
  </style>
</head>
<body>
  <aside class="sidebar">
    <div class="side-top">
      <button id="newBtn" style="flex:1" type="button">${UI_TEXT.newChat}</button>
      <button id="refreshBtn" class="secondary" type="button">${UI_TEXT.refresh}</button>
    </div>
    <div class="side-ws">
      <label for="workspaceSelect">${UI_TEXT.workspaceLabel}</label>
      <select id="workspaceSelect">
        <option value="">${UI_TEXT.workspaceAuto}</option>
      </select>
      <div id="workspacePath" class="ws-path">${UI_TEXT.workspaceNoPath}</div>
    </div>
    <div id="convList" class="side-list"></div>
  </aside>
  <main class="main">
    <header>
      <div class="title-block">
        <h1 id="activeTitle">${UI_TEXT.title}</h1>
        <div class="sub">${UI_TEXT.subtitle}</div>
      </div>
      <div class="badges">
        <span id="wsHeaderBadge" class="badge">${UI_TEXT.workspaceAuto}</span>
        <span id="permBadge" class="badge">...</span>
        <span id="modelBadge" class="badge">${UI_TEXT.modelBadgePrefix}flash</span>
        <span id="approvalBadge" class="badge">${UI_TEXT.approvalBadgeClear}</span>
        <span id="providerBadge" class="badge">...</span>
        <span id="lsBadge" class="badge">...</span>
      </div>
    </header>
    <div id="noticeBanner" class="banner"></div>
    <section id="messages" class="messages">
      <div class="empty">${UI_TEXT.noConversations}</div>
    </section>
    <section id="approvalCards" class="approval-cards"></section>
    <footer class="composer">
      <div class="composer-controls">
        <div class="ctrl-group">
          <label for="permissionSelect">${UI_TEXT.permLabel}</label>
          <select id="permissionSelect">
            <option value="${PERMISSION_PRESETS.turbo}" selected>${UI_TEXT.permTurbo}</option>
            <option value="${PERMISSION_PRESETS.review}">${UI_TEXT.permReview}</option>
          </select>
        </div>
        <div class="ctrl-group">
          <label for="modelSelect">${UI_TEXT.modelLabel}</label>
          <select id="modelSelect">
            <option value="flash_lite">${UI_TEXT.modelFlashLite}</option>
            <option value="flash" selected>${UI_TEXT.modelFlash}</option>
            <option value="pro">${UI_TEXT.modelPro}</option>
          </select>
        </div>
        <span id="permGlobalNote" class="global-note">${UI_TEXT.permGlobalNote}</span>
      </div>
      <div class="composer-row">
        <textarea id="inputBox" placeholder="${UI_TEXT.placeholder}"></textarea>
        <button id="sendBtn" type="button">${UI_TEXT.send}</button>
      </div>
      <div id="statusLine" class="status-line">${UI_TEXT.statusIdle}</div>
    </footer>
  </main>

  <script>
    const TOKEN = ${JSON.stringify(sessionToken)};
    const POLL_MS = ${Number(pollMs) || 1500};
    const T = ${JSON.stringify(UI_TEXT)};
    const PRESETS = ${JSON.stringify(PERMISSION_PRESETS)};
    const SCOPES = ${JSON.stringify(PERMISSION_SCOPES)};
    let activeConvId = null;
    let activeSnapshot = null;
    let activeStatus = "idle";
    let pollTimer = null;
    let pollInFlight = false;
    let workspaceList = [];
    let permUserTouched = false;
    let permSwitching = false;
    let transientBannerUntil = 0;
    let lastMessagesSig = "";
    const NEAR_BOTTOM_PX = 60;

    const convListEl = document.getElementById("convList");
    const messagesEl = document.getElementById("messages");
    const approvalCardsEl = document.getElementById("approvalCards");
    const inputBox = document.getElementById("inputBox");
    const sendBtn = document.getElementById("sendBtn");
    const statusLine = document.getElementById("statusLine");
    const noticeBanner = document.getElementById("noticeBanner");
    const providerBadge = document.getElementById("providerBadge");
    const lsBadge = document.getElementById("lsBadge");
    const permBadge = document.getElementById("permBadge");
    const modelBadge = document.getElementById("modelBadge");
    const approvalBadge = document.getElementById("approvalBadge");
    const wsHeaderBadge = document.getElementById("wsHeaderBadge");
    const activeTitleEl = document.getElementById("activeTitle");
    const workspaceSelect = document.getElementById("workspaceSelect");
    const workspacePathEl = document.getElementById("workspacePath");
    const permissionSelect = document.getElementById("permissionSelect");
    const modelSelect = document.getElementById("modelSelect");
    const permGlobalNote = document.getElementById("permGlobalNote");

    function showBanner(msg, cls, holdMs = 0) {
      if (!msg) {
        transientBannerUntil = 0;
        noticeBanner.className = "banner";
        noticeBanner.textContent = "";
        return;
      }
      transientBannerUntil = holdMs > 0 ? (Date.now() + holdMs) : 0;
      noticeBanner.className = "banner " + cls;
      noticeBanner.textContent = msg;
    }

    function formatPermLabel(preset, readOnly) {
      let base = T.permBadgePrefix + T.permUnknown;
      if (preset === PRESETS.review) base = T.permBadgePrefix + T.permReview;
      else if (preset === PRESETS.turbo) base = T.permBadgePrefix + T.permTurbo;
      return readOnly ? base + T.readOnlyTag : base;
    }

    function updatePermBadge(preset, readOnly) {
      permBadge.textContent = formatPermLabel(preset, readOnly);
      permBadge.className = "badge " + (preset === PRESETS.review ? "warn" : (preset === PRESETS.turbo ? "ok" : ""));
    }

    function updateModelBadge(modelLabel, readOnly) {
      const m = modelLabel || modelSelect.value || "flash";
      modelBadge.textContent = T.modelBadgePrefix + m + (readOnly ? T.readOnlyTag : "");
    }

    function syncModeControls(snapshot, status) {
      if (activeConvId) {
        const effStatus = status || activeStatus || "idle";
        permissionSelect.disabled = permSwitching || effStatus !== "idle";
        modelSelect.disabled = true;
        permGlobalNote.textContent = T.permReadOnlyNote;
        const p = snapshot?.permissionPreset || "";
        if (!permSwitching && (p === PRESETS.review || p === PRESETS.turbo)) {
          permissionSelect.value = p;
        }
        const mTier = snapshot?.model || "";
        if (mTier === "flash_lite" || mTier === "flash" || mTier === "pro") {
          modelSelect.value = mTier;
        }
        updatePermBadge(p, false);
        updateModelBadge(snapshot?.modelName ? (mTier ? mTier + " / " + snapshot.modelName : snapshot.modelName) : mTier, true);
      } else {
        permissionSelect.disabled = false;
        modelSelect.disabled = false;
        permGlobalNote.textContent = T.permGlobalNote;
        updatePermBadge(permissionSelect.value, false);
        updateModelBadge(modelSelect.value, false);
      }
    }

    function updateWorkspaceDisplay() {
      const id = workspaceSelect.value || "";
      const ws = workspaceList.find((w) => w.id === id);
      workspacePathEl.textContent = ws ? (ws.folderPath || T.workspaceNoPath) : T.workspaceNoPath;
      if (!activeConvId) {
        wsHeaderBadge.textContent = T.wsBadgePrefix + (ws ? ws.name : T.workspaceAuto);
      }
    }

    async function apiGet(url) {
      const res = await fetch(url, {
        headers: { "X-Bridge-Token": TOKEN },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
      return data;
    }

    async function apiPost(url, body) {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Bridge-Token": TOKEN,
        },
        body: JSON.stringify(body || {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data.error || ("HTTP " + res.status));
        err.status = res.status;
        throw err;
      }
      return data;
    }

    async function apiDelete(url) {
      const res = await fetch(url, {
        method: "DELETE",
        headers: { "X-Bridge-Token": TOKEN },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
      return data;
    }

    function isNearBottom(el) {
      return el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX;
    }

    function computeMessagesSig(list) {
      if (!Array.isArray(list) || !list.length) return "0";
      return (
        list.length +
        ":" +
        list
          .map((m, idx) => (m.id || idx) + "|" + (m.role || "") + "|" + (m.text || "").length + "|" + (m.text || ""))
          .join("\\n")
      );
    }

    function renderMessages(list, opts) {
      const forceBottom = Boolean(opts && opts.forceBottom);
      const sig = computeMessagesSig(list);
      if (sig === lastMessagesSig) {
        if (forceBottom) {
          messagesEl.scrollTop = messagesEl.scrollHeight;
        }
        return;
      }
      const prevScrollTop = messagesEl.scrollTop;
      const wasNearBottom = isNearBottom(messagesEl);
      lastMessagesSig = sig;
      messagesEl.innerHTML = "";
      if (!list || !list.length) {
        const empty = document.createElement("div");
        empty.className = "empty";
        empty.textContent = T.noConversations;
        messagesEl.appendChild(empty);
      } else {
        for (const m of list) {
          const wrap = document.createElement("div");
          wrap.className = "msg " + (m.role || "assistant");
          const role = document.createElement("div");
          role.className = "msg-role";
          role.textContent = m.role === "user" ? T.userRole : (m.role === "system" ? T.systemRole : T.assistantRole);
          const body = document.createElement("div");
          body.textContent = m.text || "";
          wrap.appendChild(role);
          wrap.appendChild(body);
          messagesEl.appendChild(wrap);
        }
      }
      if (forceBottom || wasNearBottom) {
        messagesEl.scrollTop = messagesEl.scrollHeight;
      } else {
        messagesEl.scrollTop = prevScrollTop;
      }
    }

    function renderConversations(items) {
      convListEl.innerHTML = "";
      for (const c of items) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "conv-item" + (c.id === activeConvId ? " active" : "");
        const info = document.createElement("div");
        info.className = "conv-info";
        const title = document.createElement("span");
        title.className = "conv-title";
        title.textContent = c.title || T.defaultChatTitle;
        info.appendChild(title);
        if (c.workspaceName || c.model) {
          const badges = document.createElement("div");
          badges.className = "conv-badges";
          if (c.workspaceName) {
            const wsTag = document.createElement("span");
            wsTag.className = "conv-ws";
            wsTag.textContent = c.workspaceName;
            badges.appendChild(wsTag);
          }
          if (c.model) {
            const mTag = document.createElement("span");
            mTag.className = "conv-ws";
            mTag.textContent = c.model;
            badges.appendChild(mTag);
          }
          info.appendChild(badges);
        }
        const dot = document.createElement("span");
        dot.className = "dot " + (c.pendingTurn ? "working" : "idle");
        const delBtn = document.createElement("span");
        delBtn.className = "conv-del";
        delBtn.title = T.deleteConv;
        delBtn.textContent = "\u00d7";
        delBtn.onclick = (e) => {
          e.stopPropagation();
          deleteConversation(c.id);
        };
        btn.appendChild(info);
        btn.appendChild(dot);
        btn.appendChild(delBtn);
        btn.onclick = () => selectConversation(c);
        convListEl.appendChild(btn);
      }
    }

    async function deleteConversation(convId) {
      try {
        await apiDelete("/api/conversations/" + encodeURIComponent(convId));
        if (activeConvId === convId) {
          activeConvId = null;
          activeSnapshot = null;
          activeStatus = "idle";
          permSwitching = false;
          lastMessagesSig = "";
          activeTitleEl.textContent = T.defaultChatTitle;
          renderMessages([], { forceBottom: true });
          renderApprovals([]);
          syncModeControls(null, "idle");
          statusLine.textContent = T.statusIdle;
        }
        await refreshConversations();
      } catch (err) {
        showBanner(err.message, "err");
      }
    }

    async function refreshWorkspaces() {
      try {
        const data = await apiGet("/api/workspaces");
        const prev = workspaceSelect.value;
        workspaceList = Array.isArray(data.workspaces) ? data.workspaces : [];
        workspaceSelect.innerHTML = "";
        const defOpt = document.createElement("option");
        defOpt.value = "";
        defOpt.textContent = T.workspaceAuto;
        workspaceSelect.appendChild(defOpt);
        for (const ws of workspaceList) {
          const opt = document.createElement("option");
          opt.value = ws.id;
          opt.textContent = ws.folderPath ? (ws.name + " (" + ws.folderPath + ")") : ws.name;
          workspaceSelect.appendChild(opt);
        }
        if (prev && workspaceList.some((w) => w.id === prev)) {
          workspaceSelect.value = prev;
        }
        updateWorkspaceDisplay();
      } catch {}
    }

    async function refreshHealth() {
      try {
        const h = await apiGet("/api/health");
        if (h.ready) {
          const baseLabel = h.mockMode
            ? T.providerReadyMock
            : (h.isLocal ? T.providerReadyLocal : T.providerReadyCloud);
          if (h.slowProvider) {
            const sec = h.lastLatencyMs ? " " + (h.lastLatencyMs / 1000).toFixed(1) + "s" : "";
            providerBadge.textContent = baseLabel + " (" + T.providerSlow + sec + ")";
            providerBadge.className = "badge warn";
          } else {
            providerBadge.textContent = baseLabel;
            providerBadge.className = "badge ok";
          }
        } else {
          providerBadge.textContent = T.providerNotReady;
          providerBadge.className = "badge warn";
        }
        if (h.backendConnected) {
          lsBadge.textContent = T.lsConnected;
          lsBadge.className = "badge ok";
        } else {
          lsBadge.textContent = T.lsDisconnected;
          lsBadge.className = "badge err";
        }
        if (!activeConvId) {
          if (h.permissionPreset) {
            if (!permUserTouched && (h.permissionPreset === PRESETS.review || h.permissionPreset === PRESETS.turbo)) {
              permissionSelect.value = h.permissionPreset;
            }
          }
          syncModeControls(null, "idle");
        }
      } catch {
        lsBadge.textContent = T.lsDisconnected;
        lsBadge.className = "badge err";
      }
    }

    async function refreshConversations() {
      try {
        const data = await apiGet("/api/conversations");
        renderConversations(data.conversations || []);
        if (!activeConvId && data.conversations?.length) {
          selectConversation(data.conversations[0]);
        }
      } catch {}
    }

    async function selectConversation(conv) {
      activeConvId = conv.id;
      activeStatus = conv.pendingTurn ? "working" : "idle";
      permSwitching = false;
      lastMessagesSig = "";
      activeSnapshot = {
        permissionPreset: conv.permissionPreset || "",
        model: conv.model || "",
        modelName: conv.snapshotModelName || "",
        readOnly: true,
      };
      activeTitleEl.textContent = conv.title || T.defaultChatTitle;
      wsHeaderBadge.textContent = T.wsBadgePrefix + (conv.workspaceName || T.workspaceAuto);
      syncModeControls(activeSnapshot, activeStatus);
      showBanner("", "");
      await pollActive({ forceBottom: true });
      refreshConversations();
    }

    function renderApprovals(items) {
      approvalCardsEl.innerHTML = "";
      const list = Array.isArray(items) ? items : [];
      if (!list.length) {
        approvalCardsEl.className = "approval-cards";
        approvalBadge.textContent = T.approvalBadgeClear;
        approvalBadge.className = "badge";
        return;
      }
      approvalCardsEl.className = "approval-cards has-items";
      approvalBadge.textContent = T.approvalBadgeWaiting + " (" + list.length + ")";
      approvalBadge.className = "badge warn";
      for (const item of list) {
        const card = document.createElement("div");
        card.className = "approval-card";
        const head = document.createElement("div");
        head.className = "approval-head";
        head.textContent = T.approvalCardTitle;
        card.appendChild(head);

        const meta = document.createElement("div");
        meta.className = "approval-meta";
        const addLine = (label, val, isCode) => {
          if (!val) return;
          const row = document.createElement("div");
          const strong = document.createElement("strong");
          strong.textContent = label + ": ";
          row.appendChild(strong);
          if (isCode) {
            const code = document.createElement("div");
            code.className = "approval-code";
            code.textContent = val;
            row.appendChild(code);
          } else {
            const span = document.createElement("span");
            span.textContent = val;
            row.appendChild(span);
          }
          meta.appendChild(row);
        };
        addLine(T.approvalTool, item.toolName, false);
        addLine(T.approvalAction, item.action, false);
        addLine(T.approvalShell, item.shellName, false);
        addLine(T.approvalDesc, item.descriptionZh || item.actionDescription, false);
        addLine(T.approvalTarget, item.target || item.argumentsJson, true);
        card.appendChild(meta);

        const actions = document.createElement("div");
        actions.className = "approval-actions";
        const mkBtn = (label, cls, allow, scope) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = cls;
          btn.textContent = label;
          btn.onclick = () => submitApproval(card, item, allow, scope);
          return btn;
        };
        actions.appendChild(mkBtn(T.approvalApproveOnce, "approve-btn", true, SCOPES.once));
        actions.appendChild(mkBtn(T.approvalApproveConv, "secondary", true, SCOPES.conversation));
        actions.appendChild(mkBtn(T.approvalDeny, "deny-btn", false, SCOPES.once));
        card.appendChild(actions);

        approvalCardsEl.appendChild(card);
      }
    }

    async function submitApproval(card, item, allow, scope) {
      if (!activeConvId) return;
      const targetConvId = activeConvId;
      const buttons = card.querySelectorAll("button");
      buttons.forEach((b) => { b.disabled = true; });
      statusLine.textContent = T.approvalSubmitting;
      showBanner("", "");
      try {
        await apiPost("/api/conversations/" + encodeURIComponent(targetConvId) + "/approval", {
          trajectoryId: item.trajectoryId,
          stepIndex: item.stepIndex,
          allow,
          scope,
        });
        if (activeConvId === targetConvId) {
          await pollActive();
        }
      } catch (err) {
        if (activeConvId === targetConvId) {
          buttons.forEach((b) => { b.disabled = false; });
          statusLine.textContent = T.statusError;
          showBanner(err.message, "err");
        }
      }
    }

    async function pollActive(opts) {
      if (!activeConvId) return;
      const forceBottom = Boolean(opts && opts.forceBottom);
      if (pollInFlight && !forceBottom) return;
      const targetConvId = activeConvId;
      pollInFlight = true;
      try {
        const data = await apiGet("/api/conversations/" + encodeURIComponent(targetConvId) + "/poll");
        if (activeConvId !== targetConvId) return;
        renderMessages(data.messages || [], opts);
        renderApprovals(data.pendingApprovals || []);
        activeStatus = data.status || "idle";
        if (data.snapshot) {
          activeSnapshot = data.snapshot;
          syncModeControls(activeSnapshot, activeStatus);
        } else if (data.conversation) {
          activeSnapshot = {
            permissionPreset: data.conversation.permissionPreset || "",
            model: data.conversation.model || "",
            modelName: data.conversation.snapshotModelName || "",
            readOnly: true,
          };
          syncModeControls(activeSnapshot, activeStatus);
        }
        if (data.status === "waiting_approval") {
          statusLine.textContent = T.statusWaitingApproval;
        } else if (data.status === "working") {
          statusLine.textContent = T.statusWorking;
        } else {
          statusLine.textContent = T.statusIdle;
        }
        if (data.approvalWarning) {
          showBanner(T.approvalWarn, "warn");
        } else if (data.lastError) {
          showBanner(data.lastError, "err");
        } else if (!transientBannerUntil || Date.now() >= transientBannerUntil) {
          showBanner("", "");
        }
      } catch (err) {
        if (activeConvId === targetConvId) {
          statusLine.textContent = T.statusError;
          showBanner(err.message, "err");
        }
      } finally {
        pollInFlight = false;
      }
    }

    async function handleSend() {
      const text = inputBox.value.trim();
      if (!text) return;
      const sendConvId = activeConvId;
      sendBtn.disabled = true;
      showBanner("", "");
      statusLine.textContent = T.statusTranslating;
      const permissionPreset = permissionSelect.value || PRESETS.turbo;
      const model = modelSelect.value || "flash";
      const projectId = workspaceSelect.value || "";
      const ws = workspaceList.find((w) => w.id === projectId);
      const workspaceName = ws ? ws.name : "";
      try {
        let data;
        if (!sendConvId) {
          statusLine.textContent = T.statusSending;
          data = await apiPost("/api/conversations", {
            text,
            model,
            projectId,
            workspaceName,
            permissionPreset,
          });
          if (!activeConvId) {
            activeConvId = data.conversation.id;
            lastMessagesSig = "";
            activeStatus = data.conversation?.pendingTurn ? "working" : "idle";
            activeSnapshot = data.snapshot || {
              permissionPreset: data.conversation.permissionPreset || permissionPreset,
              model: data.conversation.model || model,
              modelName: data.conversation.snapshotModelName || "",
              readOnly: true,
            };
            activeTitleEl.textContent = data.conversation.title;
            wsHeaderBadge.textContent = T.wsBadgePrefix + (data.conversation.workspaceName || T.workspaceAuto);
            syncModeControls(activeSnapshot, activeStatus);
            if (inputBox.value.trim() === text) inputBox.value = "";
            renderMessages(data.messages || [], { forceBottom: true });
            statusLine.textContent = T.statusWorking;
          }
        } else {
          statusLine.textContent = T.statusSending;
          data = await apiPost("/api/conversations/" + encodeURIComponent(sendConvId) + "/messages", {
            text,
          });
          if (activeConvId === sendConvId) {
            activeStatus = "working";
            syncModeControls(activeSnapshot, activeStatus);
            if (inputBox.value.trim() === text) inputBox.value = "";
            renderMessages(data.messages || [], { forceBottom: true });
            statusLine.textContent = T.statusWorking;
          }
        }
        await refreshConversations();
      } catch (err) {
        if (activeConvId === sendConvId) {
          statusLine.textContent = T.statusError;
          showBanner(err.message, "err");
        }
      } finally {
        sendBtn.disabled = false;
        inputBox.focus();
      }
    }

    workspaceSelect.onchange = updateWorkspaceDisplay;
    permissionSelect.onchange = async () => {
      if (!activeConvId) {
        permUserTouched = true;
        syncModeControls(null, "idle");
        return;
      }
      const targetPreset = permissionSelect.value;
      const prevPreset = activeSnapshot?.permissionPreset || "";
      if (!targetPreset || targetPreset === prevPreset) {
        syncModeControls(activeSnapshot, activeStatus);
        return;
      }
      const targetConvId = activeConvId;
      permSwitching = true;
      permissionSelect.disabled = true;
      statusLine.textContent = T.permUpdating;
      showBanner("", "");
      try {
        const data = await apiPost(
          "/api/conversations/" + encodeURIComponent(targetConvId) + "/permission",
          { permissionPreset: targetPreset }
        );
        if (activeConvId === targetConvId) {
          permSwitching = false;
          activeSnapshot = data.snapshot || {
            permissionPreset: targetPreset,
            model: activeSnapshot?.model || "",
            modelName: activeSnapshot?.modelName || "",
            readOnly: true,
          };
          syncModeControls(activeSnapshot, activeStatus);
          statusLine.textContent = activeStatus === "idle" ? T.statusIdle : T.statusWorking;
          refreshConversations();
        }
      } catch (err) {
        if (activeConvId === targetConvId) {
          permSwitching = false;
          permissionSelect.value =
            prevPreset === PRESETS.review || prevPreset === PRESETS.turbo ? prevPreset : PRESETS.turbo;
          if (err.status === 409) {
            activeStatus = "working";
            showBanner(T.errPermSwitchRunning, "warn", 6000);
          } else {
            showBanner(err.message, "err", 6000);
          }
          syncModeControls(activeSnapshot, activeStatus);
          statusLine.textContent = T.statusError;
        }
      }
    };
    modelSelect.onchange = () => {
      if (activeConvId) return;
      syncModeControls(null, "idle");
    };

    document.getElementById("newBtn").onclick = () => {
      activeConvId = null;
      activeSnapshot = null;
      activeStatus = "idle";
      permSwitching = false;
      lastMessagesSig = "";
      activeTitleEl.textContent = T.defaultChatTitle;
      updateWorkspaceDisplay();
      syncModeControls(null, "idle");
      renderMessages([], { forceBottom: true });
      renderApprovals([]);
      showBanner("", "");
      statusLine.textContent = T.statusIdle;
      inputBox.focus();
    };
    document.getElementById("refreshBtn").onclick = () => {
      refreshWorkspaces();
      refreshHealth();
      refreshConversations();
      pollActive();
    };
    sendBtn.onclick = handleSend;
    inputBox.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        handleSend();
      }
    });

    refreshWorkspaces();
    refreshHealth();
    refreshConversations();
    pollTimer = setInterval(() => {
      if (activeConvId) pollActive();
    }, POLL_MS);
    setInterval(refreshHealth, 15000);
    inputBox.focus();
  </script>
</body>
</html>`;
}

/**
 * Translates user input to English and enforces the HARD ZERO-CJK GUARD.
 * Throws a localized Chinese error if provider is unconfigured, translation fails,
 * or any CJK character remains in the outbound text.
 */
export async function preparePureEnglishOutbound(cfg, userText) {
  if (!isTranslatorReady(cfg)) {
    const err = new Error(UI_TEXT.errProviderNotReady);
    err.statusCode = 400;
    throw err;
  }

  const rawText = String(userText || "");
  if (!isLocalProvider(cfg) && !cfg.mockMode && containsSensitiveSecret(rawText)) {
    const err = new Error(UI_TEXT.errSensitiveSecret);
    err.statusCode = 400;
    throw err;
  }

  let translated;
  try {
    translated = await translateZhToEnDetailed(cfg, rawText, {
      maxChars: cfg.maxGateChars,
      totalTimeoutMs: cfg.totalTimeoutMs,
    });
  } catch (err) {
    const wrapped = new Error(`${UI_TEXT.errTranslateFailed}${redactSensitiveText(err.message)}`);
    wrapped.statusCode = 502;
    throw wrapped;
  }

  const outbound = String(translated.text || "").trim();
  if (!outbound || hasCjk(outbound)) {
    const err = new Error(UI_TEXT.errOutboundGuard);
    err.statusCode = 422;
    throw err;
  }

  return { outbound, truncated: translated.truncated };
}

export function startChatFrontendServer(options = {}) {
  const baseCfg = loadConfig();
  const host = options.host || baseCfg.chatFrontendHost || "127.0.0.1";
  if (!isLoopbackBindHost(host)) {
    return Promise.reject(new Error(`Refusing non-loopback chatFrontendHost: ${host}`));
  }
  const port = options.port !== undefined ? options.port : baseCfg.chatFrontendPort;
  const stateDir = options.stateDir || CHAT_STATE_DIR;
  const persistHistory =
    options.persistHistory !== undefined
      ? Boolean(options.persistHistory)
      : baseCfg.persistChatHistory !== false;
  const backend = options.backend || createDefaultBackendAdapter(options);
  const store = createStore(stateDir, {
    persist: persistHistory,
    retentionDays: baseCfg.stateRetentionDays,
  });
  const sessionToken = crypto.randomBytes(24).toString("hex");
  const approvalDescCache = new Map();
  const inFlightPolls = new Map();
  let boundPort = port;

  function requireManagedConversation(convId) {
    if (!isSafeConversationId(convId)) {
      const err = new Error("Invalid conversation ID");
      err.statusCode = 400;
      throw err;
    }
    const index = store.loadIndex();
    if (!Object.hasOwn(index.conversations, convId)) {
      const err = new Error("Conversation not managed by chat-frontend");
      err.statusCode = 404;
      throw err;
    }
    const meta = index.conversations[convId];
    return { index, meta };
  }

  async function enrichApprovals(liveCfg, convId, items) {
    if (!items.length) return [];
    const out = [];
    for (const item of items) {
      const desc = String(item.actionDescription || "").trim();
      let descriptionZh = desc;
      if (desc && !hasCjk(desc)) {
        const cacheKey = `${convId}:${item.trajectoryId}:${item.stepIndex}:${item.executionId}:${sha256(desc)}`;
        if (approvalDescCache.has(cacheKey)) {
          descriptionZh = approvalDescCache.get(cacheKey);
        } else if (
          !isLocalProvider(liveCfg) &&
          !liveCfg.mockMode &&
          containsSensitiveSecret(desc)
        ) {
          descriptionZh = redactSensitiveText(desc);
        } else if (isTranslatorReady(liveCfg)) {
          try {
            const zh = await translateEnToZhDetailed(liveCfg, desc, {
              mode: "chat",
              totalTimeoutMs: Math.min(5000, liveCfg.totalTimeoutMs || 5000),
            });
            descriptionZh = zh.text || desc;
            if (approvalDescCache.size >= 200) {
              const firstKey = approvalDescCache.keys().next().value;
              approvalDescCache.delete(firstKey);
            }
            approvalDescCache.set(cacheKey, descriptionZh);
          } catch {
            descriptionZh = redactSensitiveText(desc);
          }
        }
      }
      out.push({ ...item, descriptionZh });
    }
    return out;
  }

  async function pollConversationImpl(liveCfg, convId) {
    const { meta: initialMeta } = requireManagedConversation(convId);
    const meta = { ...initialMeta };

    const conn = backend.discover(liveCfg);
    if (!conn.ok) {
      return {
        conversation: meta,
        messages: store.loadMessages(convId),
        pendingApprovals: [],
        snapshot: {
          permissionPreset: meta.permissionPreset || "",
          model: meta.model || "",
          modelName: meta.snapshotModelName || "",
          planModel: "",
          readOnly: true,
        },
        status: meta.pendingTurn ? "working" : "idle",
        approvalWarning: false,
        lastError: UI_TEXT.lsDisconnected,
      };
    }

    const events = backend.readTranscript(conn, convId, meta.lastStepIndex);
    let translatedNew = false;
    let stepChanged = false;
    let errorChanged = false;

    if (events.messages.length > 0) {
      for (const msg of events.messages) {
        try {
          const zh = await translateEnToZhDetailed(liveCfg, msg.content, {
            mode: "chat",
            totalTimeoutMs: liveCfg.totalTimeoutMs,
          });
          store.appendMessage(convId, {
            role: "assistant",
            text: zh.text,
            stepIndex: msg.stepIndex,
            at: msg.createdAt || new Date().toISOString(),
          });
          meta.lastStepIndex = Math.max(meta.lastStepIndex, msg.stepIndex);
          meta.lastActivityAt = Date.now();
          meta.updatedAt = Date.now();
          meta.lastError = "";
          translatedNew = true;
          stepChanged = true;
          errorChanged = true;
          recordStatus("ChatFrontend", {
            ok: true,
            message: `Translated worker reply step ${msg.stepIndex}`,
            provider: liveCfg.provider,
            model: getActiveModel(liveCfg),
          });
        } catch (err) {
          const safeErr = redactSensitiveText(err.message);
          logDebug(liveCfg, "chat-frontend-reply-translate-error", safeErr);
          meta.lastError = UI_TEXT.errReplyTranslateFailed;
          errorChanged = true;
          recordStatus("ChatFrontend", {
            ok: false,
            message: safeErr,
            provider: liveCfg.provider,
            model: getActiveModel(liveCfg),
          });
          break;
        }
      }
    } else if (events.latestStepIndex > meta.lastStepIndex) {
      // Intermediate tool/system steps advanced without a final text reply
      meta.lastStepIndex = events.latestStepIndex;
      meta.lastActivityAt = Date.now();
      stepChanged = true;
    }

    // Query live ConversationService info (runState + permissionPreset annotation)
    let serviceInfo = null;
    if (typeof backend.getConversationServiceInfo === "function") {
      try {
        serviceInfo = await backend.getConversationServiceInfo(conn, convId);
      } catch {
        serviceInfo = null;
      }
    }

    // Turn completion detection: prefer live ConversationService runState, fallback to chatSettleMs
    let runState = serviceInfo?.runState || "";
    let settledTurn = false;
    if (meta.pendingTurn) {
      if (!runState && typeof backend.getRunState === "function") {
        runState = await backend.getRunState(conn, convId);
      }
      const quietMs = events.mtimeMs ? Date.now() - events.mtimeMs : 0;
      const settledByRunState =
        runState === "RUN_STATE_IDLE" &&
        (translatedNew || events.latestHasContent || Date.now() - meta.pendingSince > liveCfg.chatSettleMs);
      const settledByQuiet =
        !runState &&
        events.latestHasContent &&
        events.messages.length === 0 &&
        quietMs >= liveCfg.chatSettleMs;

      if (settledByRunState || settledByQuiet) {
        meta.pendingTurn = false;
        settledTurn = true;
      }
    }

    let pendingApprovals = [];
    let trajSnapshot = { permissionPreset: "", modelName: "", planModel: "" };
    if (typeof backend.getTrajectory === "function") {
      try {
        const traj = await backend.getTrajectory(conn, convId);
        if (traj) {
          trajSnapshot = extractConversationSnapshot(traj);
          if (trajSnapshot.modelName) {
            meta.snapshotModelName = trajSnapshot.modelName;
          }
          const rawApprovals = extractPendingApprovals(traj);
          pendingApprovals = await enrichApprovals(liveCfg, convId, rawApprovals);
          if (pendingApprovals.length > 0) {
            meta.lastActivityAt = Date.now();
          }
        }
      } catch {
        pendingApprovals = [];
      }
    }

    const annPresetRaw = String(serviceInfo?.permissionPreset || "").trim();
    const trajPresetRaw = String(trajSnapshot.permissionPreset || "").trim();
    const annPreset = VALID_PERMISSION_PRESETS.has(annPresetRaw) ? annPresetRaw : "";
    const trajPreset = VALID_PERMISSION_PRESETS.has(trajPresetRaw) ? trajPresetRaw : "";
    const actualPreset = annPreset || trajPreset;
    if (actualPreset) {
      meta.permissionPreset = actualPreset;
    }

    const savedMeta =
      store.updateConversationMeta(convId, (curr) => {
        const merged = { ...curr };
        if (stepChanged) {
          merged.lastStepIndex = Math.max(Number(curr.lastStepIndex ?? -1), meta.lastStepIndex);
          merged.lastActivityAt = Math.max(Number(curr.lastActivityAt || 0), meta.lastActivityAt || 0);
        }
        if (translatedNew) {
          merged.updatedAt = Math.max(Number(curr.updatedAt || 0), meta.updatedAt || 0);
        }
        if (errorChanged) {
          merged.lastError = meta.lastError;
        }
        if (settledTurn && Number(curr.pendingSince || 0) <= Number(initialMeta.pendingSince || 0)) {
          merged.pendingTurn = false;
        }
        if (trajSnapshot.modelName) {
          merged.snapshotModelName = trajSnapshot.modelName;
        }
        if (pendingApprovals.length > 0) {
          merged.lastActivityAt = Math.max(Number(curr.lastActivityAt || 0), meta.lastActivityAt || 0);
        }
        if (actualPreset) {
          merged.permissionPreset = actualPreset;
        }
        return merged;
      }) || meta;

    const snapshot = {
      permissionPreset: actualPreset || savedMeta.permissionPreset || "",
      model: savedMeta.model || "",
      modelName: trajSnapshot.modelName || savedMeta.snapshotModelName || "",
      planModel: trajSnapshot.planModel || "",
      readOnly: true,
    };

    const idleSinceActivity =
      Date.now() - (savedMeta.lastActivityAt || savedMeta.pendingSince || Date.now());
    const approvalWarning =
      pendingApprovals.length === 0 &&
      savedMeta.pendingTurn &&
      idleSinceActivity >= liveCfg.chatApprovalWarnMs;

    const status =
      pendingApprovals.length > 0
        ? "waiting_approval"
        : (savedMeta.pendingTurn ? "working" : "idle");

    return {
      conversation: savedMeta,
      messages: store.loadMessages(convId),
      pendingApprovals,
      snapshot,
      status,
      runState,
      approvalWarning,
      lastError: savedMeta.lastError || "",
    };
  }

  function pollConversation(liveCfg, convId) {
    requireManagedConversation(convId);
    if (inFlightPolls.has(convId)) {
      return inFlightPolls.get(convId);
    }
    const p = pollConversationImpl(liveCfg, convId).finally(() => {
      inFlightPolls.delete(convId);
    });
    inFlightPolls.set(convId, p);
    return p;
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedLoopbackHost(req.headers.host, boundPort)) {
        sendJson(res, 403, { error: "Forbidden host header" });
        return;
      }

      const urlPath = (req.url || "/").split("?")[0];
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
        const liveCfg = loadConfig();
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
        res.end(renderHtml(sessionToken, liveCfg.chatPollMs));
        return;
      }

      const hasValidToken = isValidToken(req.headers["x-bridge-token"], sessionToken);

      if (req.method === "GET" && urlPath === "/api/health") {
        const liveCfg = loadConfig();
        const conn = backend.discover(liveCfg);
        const baseHealth = {
          ok: true,
          ready: isTranslatorReady(liveCfg),
          isLocal: isLocalProvider(liveCfg),
          mockMode: liveCfg.mockMode,
          backendConnected: Boolean(conn.ok),
          permissionPresets: PERMISSION_PRESETS,
          modelTiers: MODEL_TIERS,
        };
        if (hasValidToken) {
          let permissionPreset = "";
          if (conn.ok && typeof backend.getPermissionPreset === "function") {
            try {
              permissionPreset = (await backend.getPermissionPreset(conn)) || "";
            } catch {
              permissionPreset = "";
            }
          }
          const lastStatus = readLastStatus();
          const lat = lastStatus?.providerLatency;
          const thresholdMs = Number(liveCfg.slowProviderThresholdMs) || 5000;
          const recentTimeoutHook = Object.entries(lastStatus?.hooks || {}).find(
            ([, h]) => h && h.ok === false && /timeout|aborted/i.test(String(h.message || ""))
          );
          const latNewerThanTimeout = Boolean(
            lat?.ok &&
            lat?.at &&
            (!recentTimeoutHook || Date.parse(lat.at) >= Date.parse(recentTimeoutHook[1]?.at || ""))
          );
          const slowProvider = Boolean(
            (lat && (lat.slow || Number(lat.lastMs) >= thresholdMs || lat.ok === false)) ||
            (recentTimeoutHook && !latNewerThanTimeout)
          );
          baseHealth.provider = liveCfg.provider;
          baseHealth.model = getActiveModel(liveCfg);
          baseHealth.backendSource = conn.source || "";
          baseHealth.permissionPreset = permissionPreset;
          baseHealth.lastStatus = lastStatus;
          baseHealth.slowProvider = slowProvider;
          baseHealth.lastLatencyMs = Number(lat?.lastMs) || 0;
          baseHealth.slowProviderThresholdMs = thresholdMs;
        }
        sendJson(res, 200, baseHealth);
        return;
      }

      // All remaining /api/* endpoints require per-launch X-Bridge-Token
      if (urlPath.startsWith("/api/") && !hasValidToken) {
        sendJson(res, 403, { error: "Missing or invalid X-Bridge-Token" });
        return;
      }

      if (req.method === "GET" && urlPath === "/api/workspaces") {
        const liveCfg = loadConfig();
        if (liveCfg.enableWorkspaceDiscovery === false) {
          sendJson(res, 200, { workspaces: [] });
          return;
        }
        const conn = backend.discover(liveCfg);
        const workspaces =
          typeof backend.listWorkspaces === "function"
            ? backend.listWorkspaces(conn, liveCfg)
            : listAntigravityWorkspaces({
                appDataDir: conn?.appDataDir || liveCfg.antigravityDataDir,
                projectsDir: options.projectsDir,
              });
        sendJson(res, 200, { workspaces });
        return;
      }

      if (req.method === "GET" && urlPath === "/api/conversations") {
        const index = store.loadIndex();
        const items = Object.values(index.conversations).sort(
          (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)
        );
        sendJson(res, 200, { conversations: items });
        return;
      }

      const pollMatch = urlPath.match(/^\/api\/conversations\/([^/]+)\/poll$/);
      if (req.method === "GET" && pollMatch) {
        const convId = safeDecodeUriSegment(pollMatch[1]);
        if (convId === null) {
          sendJson(res, 400, { error: "Malformed conversation ID" });
          return;
        }
        const liveCfg = loadConfig();
        const result = await pollConversation(liveCfg, convId);
        sendJson(res, 200, result);
        return;
      }

      const delMatch = urlPath.match(/^\/api\/conversations\/([^/]+)$/);
      if (req.method === "DELETE" && delMatch) {
        const convId = safeDecodeUriSegment(delMatch[1]);
        if (convId === null || !isSafeConversationId(convId)) {
          sendJson(res, 400, { error: "Invalid conversation ID" });
          return;
        }
        const deleted = store.deleteConversation(convId);
        sendJson(
          res,
          deleted ? 200 : 404,
          deleted ? { ok: true, id: convId } : { error: "Conversation not found" }
        );
        return;
      }

      // Update global permission preset
      if (req.method === "POST" && urlPath === "/api/permission") {
        const liveCfg = loadConfig();
        const raw = await readBody(req);
        const { globalPreset = "" } = parseJsonBody(raw);
        const preset = String(globalPreset || "").trim();
        if (!VALID_PERMISSION_PRESETS.has(preset)) {
          sendJson(res, 400, { error: "Invalid permission preset" });
          return;
        }
        const conn = backend.discover(liveCfg);
        if (!conn.ok) {
          sendJson(res, 503, { error: UI_TEXT.lsDisconnected });
          return;
        }
        if (typeof backend.setPermissionPreset === "function") {
          await backend.setPermissionPreset(conn, preset);
        }
        sendJson(res, 200, { ok: true, globalPreset: preset });
        return;
      }

      // Create new pure-English worker conversation and send initial message
      if (req.method === "POST" && urlPath === "/api/conversations") {
        const liveCfg = loadConfig();
        const raw = await readBody(req);
        const {
          text = "",
          model = "",
          projectId = "",
          workspaceName = "",
          permissionPreset = "",
        } = parseJsonBody(raw);
        const zhInput = String(text).trim();
        if (!zhInput) {
          sendJson(res, 400, { error: "Empty message" });
          return;
        }

        const effectiveModel = String(model || "").trim() || "flash";
        if (!MODEL_TIERS.includes(effectiveModel)) {
          sendJson(res, 400, { error: `Invalid model tier: ${effectiveModel}` });
          return;
        }

        const rawPreset = String(permissionPreset || "").trim();
        if (rawPreset && !VALID_PERMISSION_PRESETS.has(rawPreset)) {
          sendJson(res, 400, { error: `Invalid permission preset: ${rawPreset}` });
          return;
        }
        const effectivePreset = rawPreset || PERMISSION_PRESETS.turbo;

        const effectiveProjectId = String(projectId || "").trim();
        if (
          effectiveProjectId &&
          (hasCjk(effectiveProjectId) || !SAFE_PROJECT_ID_RE.test(effectiveProjectId))
        ) {
          sendJson(res, 400, { error: "Invalid projectId" });
          return;
        }

        // Translate + HARD CJK GUARD before touching backend
        const { outbound } = await preparePureEnglishOutbound(liveCfg, zhInput);
        const conn = backend.discover(liveCfg);
        if (!conn.ok) {
          sendJson(res, 503, { error: UI_TEXT.lsDisconnected });
          return;
        }

        let resolvedWorkspaceName = redactSensitiveText(String(workspaceName || "").trim());
        if (
          effectiveProjectId &&
          !resolvedWorkspaceName &&
          liveCfg.enableWorkspaceDiscovery !== false &&
          typeof backend.listWorkspaces === "function"
        ) {
          const matchedWs = backend.listWorkspaces(conn, liveCfg).find((w) => w.id === effectiveProjectId);
          if (matchedWs) resolvedWorkspaceName = matchedWs.name;
        }

        const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
        const cleanEnglishTitle = redactSensitiveText(outbound).replace(/\s+/g, " ").trim().slice(0, 60);
        const backendTitle = cleanEnglishTitle || `Engineering Session ${stamp}`;
        const bootstrapPrompt = `${WORKER_BOOTSTRAP_PREFIX}\n\nRequest:\n${outbound}`;
        if (hasCjk(bootstrapPrompt) || hasCjk(backendTitle)) {
          sendJson(res, 422, { error: UI_TEXT.errOutboundGuard });
          return;
        }

        const hasConnectPath = Boolean(isSafeLoopbackAddress(conn.address) && conn.csrfToken);
        let restorePresetFn = null;
        if (!hasConnectPath) {
          if (typeof backend.setPermissionPresetTemporary === "function") {
            const guard = await backend.setPermissionPresetTemporary(conn, effectivePreset);
            restorePresetFn = () => guard.restore();
          } else if (typeof backend.setPermissionPreset === "function") {
            let priorPreset = "";
            if (typeof backend.getPermissionPreset === "function") {
              try {
                priorPreset = (await backend.getPermissionPreset(conn)) || "";
              } catch {
                priorPreset = "";
              }
            }
            const changed = priorPreset !== effectivePreset;
            if (changed) {
              await backend.setPermissionPreset(conn, effectivePreset);
            }
            if (changed && VALID_PERMISSION_PRESETS.has(priorPreset)) {
              restorePresetFn = () => backend.setPermissionPreset(conn, priorPreset);
            }
          }
        }

        let created;
        try {
          created = await backend.createConversation(conn, {
            prompt: bootstrapPrompt,
            title: backendTitle,
            model: effectiveModel,
            projectId: effectiveProjectId,
            permissionPreset: effectivePreset,
          });
        } finally {
          if (restorePresetFn) {
            try {
              await restorePresetFn();
            } catch (restoreErr) {
              logDebug(liveCfg, "chat-frontend-restore-preset-error", redactSensitiveText(restoreErr.message));
            }
          }
        }

        const convId = String(created?.conversationId || "").trim();
        if (!isSafeConversationId(convId)) {
          sendJson(res, 502, { error: "Backend returned invalid conversationId" });
          return;
        }
        const safeZhTitleSource = redactSensitiveText(zhInput);
        const zhTitle =
          safeZhTitleSource.length > 18 ? `${safeZhTitleSource.slice(0, 18)}...` : safeZhTitleSource;
        const now = Date.now();
        const latestIndex = store.loadIndex();
        const meta = {
          id: convId,
          title: zhTitle || UI_TEXT.defaultChatTitle,
          projectId: effectiveProjectId || conn.projectId || "",
          workspaceName: resolvedWorkspaceName,
          model: effectiveModel,
          permissionPreset: effectivePreset,
          snapshotModelName: "",
          createdAt: now,
          updatedAt: now,
          lastStepIndex: -1,
          pendingTurn: true,
          pendingSince: now,
          lastActivityAt: now,
          lastError: "",
        };
        latestIndex.conversations[convId] = meta;
        store.saveIndex(latestIndex);

        const messages = store.appendMessage(convId, {
          role: "user",
          text: zhInput,
        });

        logDebug(
          liveCfg,
          "chat-frontend-new-conv",
          `convHash=${sha256(convId).slice(0, 12)} model=${effectiveModel} preset=${effectivePreset}`
        );
        sendJson(res, 200, {
          conversation: meta,
          messages,
          snapshot: {
            permissionPreset: effectivePreset,
            model: effectiveModel,
            modelName: "",
            planModel: "",
            readOnly: true,
          },
        });
        return;
      }

      // Update per-conversation permission preset via annotation (IDLE-gated)
      const convPermMatch = urlPath.match(/^\/api\/conversations\/([^/]+)\/permission$/);
      if (req.method === "POST" && convPermMatch) {
        const convId = safeDecodeUriSegment(convPermMatch[1]);
        if (convId === null) {
          sendJson(res, 400, { error: "Malformed conversation ID" });
          return;
        }
        const liveCfg = loadConfig();
        const { meta: initialMeta } = requireManagedConversation(convId);
        const raw = await readBody(req);
        const { permissionPreset = "" } = parseJsonBody(raw);
        const preset = String(permissionPreset || "").trim();
        if (!VALID_PERMISSION_PRESETS.has(preset)) {
          sendJson(res, 400, { error: `Invalid permission preset: ${preset}` });
          return;
        }

        const conn = backend.discover(liveCfg);
        if (!conn.ok) {
          sendJson(res, 503, { error: UI_TEXT.lsDisconnected });
          return;
        }
        if (typeof backend.setConversationPermissionPreset !== "function") {
          sendJson(res, 501, { error: "Conversation permission handler unavailable" });
          return;
        }

        const result = await backend.setConversationPermissionPreset(conn, convId, preset);
        const confirmedPreset = VALID_PERMISSION_PRESETS.has(result?.permissionPreset)
          ? result.permissionPreset
          : preset;

        const now = Date.now();
        const updatedMeta =
          store.updateConversationMeta(convId, (curr) => ({
            ...curr,
            permissionPreset: confirmedPreset,
            updatedAt: now,
            lastError: "",
          })) || { ...initialMeta, permissionPreset: confirmedPreset, updatedAt: now, lastError: "" };

        logDebug(
          liveCfg,
          "chat-frontend-conv-permission",
          `convHash=${sha256(convId).slice(0, 12)} preset=${confirmedPreset}`
        );
        sendJson(res, 200, {
          ok: true,
          conversation: updatedMeta,
          snapshot: {
            permissionPreset: confirmedPreset,
            model: updatedMeta.model || "",
            modelName: updatedMeta.snapshotModelName || "",
            planModel: "",
            readOnly: true,
          },
        });
        return;
      }

      // Send follow-up message to existing pure-English worker conversation.
      // Never mutates global permission preset; per-conversation preset is managed via annotations.
      const msgMatch = urlPath.match(/^\/api\/conversations\/([^/]+)\/messages$/);
      if (req.method === "POST" && msgMatch) {
        const convId = safeDecodeUriSegment(msgMatch[1]);
        if (convId === null) {
          sendJson(res, 400, { error: "Malformed conversation ID" });
          return;
        }
        const liveCfg = loadConfig();
        const { meta: existingMeta } = requireManagedConversation(convId);
        const raw = await readBody(req);
        const { text = "" } = parseJsonBody(raw);
        const zhInput = String(text).trim();
        if (!zhInput) {
          sendJson(res, 400, { error: "Empty message" });
          return;
        }

        // Translate + HARD CJK GUARD before touching backend
        const { outbound } = await preparePureEnglishOutbound(liveCfg, zhInput);
        const conn = backend.discover(liveCfg);
        if (!conn.ok) {
          sendJson(res, 503, { error: UI_TEXT.lsDisconnected });
          return;
        }

        await backend.sendMessage(conn, {
          recipientId: convId,
          content: outbound,
          title: "User Request",
          projectId: existingMeta.projectId || "",
        });

        const now = Date.now();
        const updatedMeta = store.updateConversationMeta(convId, (curr) => ({
          ...curr,
          updatedAt: now,
          pendingTurn: true,
          pendingSince: now,
          lastActivityAt: now,
          lastError: "",
        }));
        if (!updatedMeta) {
          sendJson(res, 404, { error: "Conversation not managed by chat-frontend" });
          return;
        }

        const messages = store.appendMessage(convId, {
          role: "user",
          text: zhInput,
        });

        logDebug(liveCfg, "chat-frontend-send", `convHash=${sha256(convId).slice(0, 12)}`);
        sendJson(res, 200, { conversation: updatedMeta, messages });
        return;
      }

      // Respond to a pending permission approval card via HandleCascadeUserInteraction
      const approvalMatch = urlPath.match(/^\/api\/conversations\/([^/]+)\/approval$/);
      if (req.method === "POST" && approvalMatch) {
        const convId = safeDecodeUriSegment(approvalMatch[1]);
        if (convId === null) {
          sendJson(res, 400, { error: "Malformed conversation ID" });
          return;
        }
        const liveCfg = loadConfig();
        requireManagedConversation(convId);
        const raw = await readBody(req);
        const { trajectoryId = "", stepIndex, allow, scope = "" } = parseJsonBody(raw);
        const tid = String(trajectoryId || "").trim();
        const idx = Number(stepIndex);
        const effScope = String(scope || "").trim() || PERMISSION_SCOPES.once;

        if (!isSafeConversationId(tid) || !Number.isInteger(idx) || idx < 0 || typeof allow !== "boolean") {
          sendJson(res, 400, { error: "Missing or invalid trajectoryId/stepIndex/allow" });
          return;
        }
        if (!ALLOWED_CHAT_APPROVAL_SCOPES.has(effScope)) {
          sendJson(res, 400, { error: `Disallowed chat approval scope: ${effScope}` });
          return;
        }

        const conn = backend.discover(liveCfg);
        if (!conn.ok) {
          sendJson(res, 503, { error: UI_TEXT.lsDisconnected });
          return;
        }
        if (typeof backend.respondPermission !== "function") {
          sendJson(res, 501, { error: "Permission response handler unavailable" });
          return;
        }

        const result = await backend.respondPermission(conn, {
          cascadeId: convId,
          trajectoryId: tid,
          stepIndex: idx,
          allow,
          scope: effScope,
        });

        const now = Date.now();
        store.updateConversationMeta(convId, (curr) => ({
          ...curr,
          updatedAt: now,
          lastActivityAt: now,
          pendingSince: curr.pendingTurn && curr.pendingSince ? curr.pendingSince : now,
          pendingTurn: true,
          lastError: "",
        }));

        logDebug(
          liveCfg,
          "chat-frontend-approval",
          `convHash=${sha256(convId).slice(0, 12)} step=${idx} allow=${allow} scope=${effScope}`
        );
        sendJson(res, 200, { ok: true, result });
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
  (process.argv[1] && import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}`) ||
  process.argv[1]?.endsWith("chat-frontend.mjs")
) {
  const shouldOpen = process.argv.includes("--open");
  startChatFrontendServer()
    .then(({ host, port }) => {
      const url = `http://${host}:${port}`;
      console.log(`Bilingual Bridge Chat Frontend running at ${url}`);
      console.log("Press Ctrl+C to stop.");
      if (shouldOpen && process.platform === "win32") {
        spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
      }
    })
    .catch((err) => {
      console.error(`Failed to start chat frontend: ${err.message}`);
      process.exit(1);
    });
}

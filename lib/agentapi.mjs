import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { redactSensitiveText } from "./config.mjs";

const execFileAsync = promisify(execFile);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SAFE_CONV_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const FORBIDDEN_OBJECT_KEYS = new Set([
  "__proto__",
  "prototype",
  "constructor",
  "tostring",
  "valueof",
  "hasownproperty",
  "isprototypeof",
  "propertyisenumerable",
  "tolocalestring",
]);
const WIN_RESERVED_ID_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const LOOPBACK_ADDR_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i;

export function isSafeConversationId(conversationId) {
  const id = String(conversationId || "").trim();
  if (!SAFE_CONV_ID_RE.test(id)) return false;
  if (FORBIDDEN_OBJECT_KEYS.has(id.toLowerCase())) return false;
  if (WIN_RESERVED_ID_RE.test(id)) return false;
  return true;
}

export function isSafeLoopbackAddress(address) {
  const raw = String(address || "").trim();
  const m = raw.match(LOOPBACK_ADDR_RE);
  if (!m) return false;
  const port = Number(m[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function hasSafeConnectEndpoint(conn) {
  return Boolean(conn?.ok && conn.csrfToken && isSafeLoopbackAddress(conn.address));
}

export const PERMISSION_PRESETS = Object.freeze({
  review: "AGENT_PERMISSION_PRESET_REQUEST_REVIEW",
  turbo: "AGENT_PERMISSION_PRESET_TURBO",
});

export const VALID_PERMISSION_PRESETS = new Set(Object.values(PERMISSION_PRESETS));
export const PERMISSION_SCOPES = Object.freeze({
  once: "PERMISSION_SCOPE_ONCE",
  conversation: "PERMISSION_SCOPE_CONVERSATION",
  workspace: "PERMISSION_SCOPE_WORKSPACE",
  project: "PERMISSION_SCOPE_PROJECT",
  global: "PERMISSION_SCOPE_GLOBAL",
});
export const VALID_PERMISSION_SCOPES = new Set(Object.values(PERMISSION_SCOPES));
export const MODEL_TIERS = Object.freeze(["flash_lite", "flash", "pro"]);
export const MODEL_TIER_PLACEHOLDERS = Object.freeze({
  flash_lite: "MODEL_PLACEHOLDER_M198",
  flash: "MODEL_PLACEHOLDER_M530",
  pro: "MODEL_PLACEHOLDER_M531",
});
export const CASCADE_SOURCE_CLIENT = "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT";
export const CASCADE_TYPE_DEFAULT = "CORTEX_TRAJECTORY_TYPE_CASCADE";

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

export function resolveLanguageServerBinary(cfg = {}) {
  const explicit = cfg.languageServerPath || process.env.BILINGUAL_BRIDGE_LS_BIN || "";
  if (explicit && fs.existsSync(explicit)) return explicit;

  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const candidates = [
      path.join(localAppData, "Programs", "antigravity", "resources", "bin", "language_server.exe"),
      path.join(localAppData, "antigravity", "resources", "bin", "language_server.exe"),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  return "";
}

/**
 * Discovers the active Antigravity language server HTTP port and CSRF token
 * from the newest `~/.gemini/antigravity/daemon/hub_*.json` whose PID is alive.
 * Supports fixture injection via `options.daemonDir` and `options.pidAliveCheck`.
 */
export function discoverLanguageServer(cfg = {}, options = {}) {
  const appDataDir =
    options.appDataDir || cfg.antigravityDataDir || path.join(os.homedir(), ".gemini", "antigravity");
  const daemonDir = options.daemonDir || path.join(appDataDir, "daemon");
  const pidCheck = options.pidAliveCheck || isPidAlive;
  const lsBin =
    options.lsBinOverride !== undefined ? options.lsBinOverride : resolveLanguageServerBinary(cfg);
  const projectId = String(
    options.projectId ?? cfg.chatProjectId ?? process.env.ANTIGRAVITY_PROJECT_ID ?? ""
  ).trim();

  if (fs.existsSync(daemonDir)) {
    const hubFiles = fs
      .readdirSync(daemonDir)
      .filter((name) => /^hub_\d+\.json$/i.test(name))
      .map((name) => {
        const fullPath = path.join(daemonDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(fullPath).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { name, fullPath, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const item of hubFiles) {
      try {
        const data = JSON.parse(fs.readFileSync(item.fullPath, "utf8"));
        const httpPort = Number(data?.httpPort);
        const pid = Number(data?.pid);
        const csrfToken = typeof data?.csrfToken === "string" ? data.csrfToken.trim() : "";
        if (
          !Number.isInteger(httpPort) ||
          httpPort < 1 ||
          httpPort > 65535 ||
          !csrfToken ||
          !pidCheck(pid)
        ) {
          continue;
        }
        return {
          ok: true,
          source: "hub",
          hubFile: item.fullPath,
          pid,
          httpPort,
          httpsPort: Number(data?.httpsPort) || 0,
          lsVersion: String(data?.lsVersion || ""),
          address: `127.0.0.1:${httpPort}`,
          csrfToken,
          lsBin,
          appDataDir,
          projectId,
        };
      } catch {
        // Skip unreadable or malformed hub json
      }
    }
  }

  // Fallback to explicit process env if launched inside an Antigravity shell (loopback only)
  const envAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const envCsrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (envAddr && envCsrf && isSafeLoopbackAddress(envAddr)) {
    return {
      ok: true,
      source: "env",
      hubFile: "",
      pid: 0,
      httpPort: Number(envAddr.split(":").pop()) || 0,
      httpsPort: 0,
      lsVersion: "",
      address: envAddr,
      csrfToken: envCsrf,
      lsBin,
      appDataDir,
      projectId,
    };
  }

  return {
    ok: false,
    reason: "No live Antigravity language server hub file found",
    lsBin,
    appDataDir,
    projectId,
  };
}

/**
 * Resolves the Antigravity project ID for worker spawn/message calls without
 * scanning unrelated user conversations.
 * Priority: explicit override -> conn.projectId (from config chatProjectId) -> process.env.ANTIGRAVITY_PROJECT_ID.
 */
export async function resolveWorkerProjectId(conn, explicitProjectId = "") {
  return String(
    explicitProjectId || conn?.projectId || process.env.ANTIGRAVITY_PROJECT_ID || ""
  ).trim();
}

/**
 * Direct invocation of `language_server.exe agentapi ...` without a shell.
 */
export async function runAgentApi(
  conn,
  args,
  { timeoutMs = 20000, projectId = "", execFileImpl = execFileAsync } = {}
) {
  if (!conn?.ok) {
    throw new Error(conn?.reason || "Antigravity language server is not running");
  }
  if (!conn.lsBin) {
    throw new Error("language_server.exe binary not found (set languageServerPath in config.json)");
  }

  const childEnv = { ...process.env };
  delete childEnv.GEMINI_API_KEY;
  delete childEnv.GOOGLE_API_KEY;
  delete childEnv.OPENAI_API_KEY;
  delete childEnv.BILINGUAL_BRIDGE_OPENAI_KEY;

  const env = {
    ...childEnv,
    ANTIGRAVITY_LS_ADDRESS: conn.address,
    ANTIGRAVITY_CSRF_TOKEN: conn.csrfToken,
  };
  const resolvedProjectId = String(
    projectId || conn.projectId || process.env.ANTIGRAVITY_PROJECT_ID || ""
  ).trim();
  if (resolvedProjectId) {
    env.ANTIGRAVITY_PROJECT_ID = resolvedProjectId;
  }

  const { stdout, stderr } = await execFileImpl(conn.lsBin, ["agentapi", ...args], {
    env,
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });

  return { stdout: String(stdout || "").trim(), stderr: String(stderr || "").trim() };
}

export function resolveRequestedModel(model) {
  const m = String(model || "").trim();
  if (!m) return "";
  if (MODEL_TIER_PLACEHOLDERS[m]) return MODEL_TIER_PLACEHOLDERS[m];
  if (m.startsWith("MODEL_")) return m;
  return "";
}

/**
 * Starts a native IDE-visible cascade conversation via LanguageServerService/StartCascade.
 */
export async function startCascade(
  conn,
  {
    projectId = "",
    workspaceUris = [],
    source = CASCADE_SOURCE_CLIENT,
    trajectoryType = CASCADE_TYPE_DEFAULT,
    requestedModel = "",
  } = {},
  { fetchImpl = fetch } = {}
) {
  if (!hasSafeConnectEndpoint(conn)) {
    throw new Error(conn?.reason || "Antigravity language server is not connected");
  }
  const body = { source, trajectoryType };
  const effectiveProjectId = String(projectId || "").trim();
  const uris = Array.isArray(workspaceUris) ? workspaceUris.filter(Boolean) : [];
  // StartCascade rejects specifying both workspaceUris and projectEnvConfig.
  if (effectiveProjectId) {
    body.projectEnvConfig = {
      projectId: effectiveProjectId,
      defaultProjectEnvironment: {},
    };
  } else if (uris.length > 0) {
    body.workspaceUris = uris;
  }
  const resolvedModel = resolveRequestedModel(requestedModel);
  if (resolvedModel) {
    body.requestedModel = resolvedModel;
  }

  const res = await fetchImpl(
    `http://${conn.address}/exa.language_server_pb.LanguageServerService/StartCascade`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": conn.csrfToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`StartCascade HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = await res.json();
  const cascadeId = String(data?.cascadeId || "").trim();
  if (!cascadeId || !isSafeConversationId(cascadeId)) {
    throw new Error("StartCascade response missing or invalid cascadeId");
  }
  return { cascadeId, projectEnvInfo: data?.projectEnvInfo || null, raw: data };
}

/**
 * Sends a native user turn via LanguageServerService/SendUserCascadeMessage so turns
 * record as CORTEX_STEP_TYPE_USER_INPUT (visible in the IDE) rather than SYSTEM_MESSAGE.
 */
export async function sendUserCascadeMessage(
  conn,
  { cascadeId, text, model = "" } = {},
  { fetchImpl = fetch } = {}
) {
  if (!hasSafeConnectEndpoint(conn)) {
    throw new Error(conn?.reason || "Antigravity language server is not connected");
  }
  const cid = String(cascadeId || "").trim();
  const content = String(text || "");
  if (!isSafeConversationId(cid)) throw new Error("Invalid cascadeId");
  if (!content.trim()) throw new Error("Message text is required");

  const resolvedModel = resolveRequestedModel(model);
  const makeBody = (includeConfig) => {
    const payload = {
      cascadeId: cid,
      items: [{ text: content }],
    };
    if (includeConfig && resolvedModel) {
      payload.cascadeConfig = {
        plannerConfig: {
          requestedModel: { model: resolvedModel },
        },
      };
    }
    return payload;
  };

  let res = await fetchImpl(
    `http://${conn.address}/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": conn.csrfToken,
      },
      body: JSON.stringify(makeBody(true)),
      signal: AbortSignal.timeout(15000),
    }
  );
  if (!res.ok && res.status === 400 && resolvedModel) {
    res = await fetchImpl(
      `http://${conn.address}/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": conn.csrfToken,
        },
        body: JSON.stringify(makeBody(false)),
        signal: AbortSignal.timeout(15000),
      }
    );
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`SendUserCascadeMessage HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = await res.json().catch(() => ({}));
  return { ok: true, cascadeId: cid, raw: data };
}

/**
 * Sets or merges conversation annotations (title and/or permissionPreset) via UpdateConversationAnnotations.
 */
export async function updateConversationAnnotations(
  conn,
  { cascadeId, title = "", permissionPreset = "" } = {},
  { fetchImpl = fetch } = {}
) {
  const cid = String(cascadeId || "").trim();
  const cleanTitle = String(title || "").trim();
  const cleanPreset = String(permissionPreset || "").trim();
  const hasValidPreset = VALID_PERMISSION_PRESETS.has(cleanPreset);
  if (!isSafeConversationId(cid) || (!cleanTitle && !hasValidPreset) || !hasSafeConnectEndpoint(conn)) {
    return false;
  }
  const annotations = {};
  if (cleanTitle) annotations.title = cleanTitle;
  if (hasValidPreset) annotations.permissionPreset = cleanPreset;
  try {
    const res = await fetchImpl(
      `http://${conn.address}/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": conn.csrfToken,
        },
        body: JSON.stringify({
          cascadeId: cid,
          annotations,
          mergeAnnotations: true,
        }),
        signal: AbortSignal.timeout(5000),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function createWorkerConversation(
  conn,
  {
    prompt,
    title = "",
    model = "",
    profile = "",
    projectId = "",
    workspaceUris = [],
    permissionPreset = "",
    execFileImpl,
    fetchImpl,
  } = {}
) {
  const effectiveProjectId = await resolveWorkerProjectId(conn, projectId);
  const cleanTitle = String(title || "").trim();
  const cleanPreset = String(permissionPreset || "").trim();
  if (cleanPreset && !VALID_PERMISSION_PRESETS.has(cleanPreset)) {
    throw new Error(`Invalid permission preset: ${cleanPreset}`);
  }

  // Prefer native IDE Connect RPCs (StartCascade + UpdateConversationAnnotations + SendUserCascadeMessage)
  // so conversations use source=CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT and USER_INPUT turns.
  // Preserve CLI path when execFileImpl is explicitly injected or HTTP+JSON endpoint is unavailable.
  if (!execFileImpl && hasSafeConnectEndpoint(conn) && !profile) {
    let started = null;
    try {
      const f = fetchImpl || fetch;
      started = await startCascade(
        conn,
        {
          projectId: effectiveProjectId,
          workspaceUris,
          source: CASCADE_SOURCE_CLIENT,
          trajectoryType: CASCADE_TYPE_DEFAULT,
          requestedModel: model,
        },
        { fetchImpl: f }
      );
      if (cleanPreset) {
        const annOk = await updateConversationAnnotations(
          conn,
          {
            cascadeId: started.cascadeId,
            title: cleanTitle,
            permissionPreset: cleanPreset,
          },
          { fetchImpl: f }
        );
        if (!annOk) {
          throw new Error(`Failed to persist conversation permissionPreset (${cleanPreset})`);
        }
      }
      await sendUserCascadeMessage(
        conn,
        {
          cascadeId: started.cascadeId,
          text: prompt,
          model,
        },
        { fetchImpl: f }
      );
      if (!cleanPreset && cleanTitle) {
        await updateConversationAnnotations(
          conn,
          { cascadeId: started.cascadeId, title: cleanTitle },
          { fetchImpl: f }
        );
      }
      return { conversationId: started.cascadeId, transport: "connect", raw: started.raw };
    } catch (rpcErr) {
      if (started || cleanPreset || !conn.lsBin || fetchImpl) {
        throw rpcErr;
      }
    }
  }

  const safeFlagVal = (v) => /^[a-zA-Z0-9._:-]{1,64}$/.test(v);
  const args = ["new-conversation"];
  if (model) {
    if (!safeFlagVal(model)) throw new Error(`Invalid model identifier: ${model}`);
    args.push(`--model=${model}`);
  }
  if (cleanTitle) {
    args.push(`--title=${cleanTitle.replace(/[\r\n\0]/g, " ")}`);
  }
  if (profile) {
    if (!safeFlagVal(profile)) throw new Error(`Invalid profile identifier: ${profile}`);
    args.push(`--profile=${profile}`);
  }
  args.push("--", String(prompt || ""));

  const { stdout, stderr } = await runAgentApi(conn, args, {
    timeoutMs: 25000,
    projectId: effectiveProjectId,
    execFileImpl,
  });
  const combined = `${stdout}\n${stderr}`;
  let conversationId = "";
  try {
    const parsed = JSON.parse(stdout);
    conversationId =
      parsed?.conversationId ||
      parsed?.conversation?.id ||
      parsed?.id ||
      parsed?.response?.conversationId ||
      "";
  } catch {
    // Fallback to UUID extraction
  }
  if (!conversationId) {
    const m = combined.match(UUID_RE);
    if (m) conversationId = m[0];
  }
  if (!conversationId || !isSafeConversationId(conversationId)) {
    throw new Error(`Could not extract valid conversationId from agentapi output: ${combined.slice(0, 200)}`);
  }
  return { conversationId, transport: "agentapi", raw: stdout };
}

export async function sendWorkerMessage(
  conn,
  { recipientId, content, title = "", projectId = "", execFileImpl, fetchImpl } = {}
) {
  const cid = String(recipientId || "").trim();
  if (!isSafeConversationId(cid)) {
    throw new Error("Invalid recipientId");
  }
  if (!execFileImpl && hasSafeConnectEndpoint(conn)) {
    try {
      const res = await sendUserCascadeMessage(
        conn,
        { cascadeId: cid, text: content },
        { fetchImpl: fetchImpl || fetch }
      );
      return { ok: true, transport: "connect", raw: res.raw };
    } catch (rpcErr) {
      if (!conn.lsBin || fetchImpl) {
        throw rpcErr;
      }
    }
  }

  const args = ["send-message"];
  if (title) args.push(`--title=${String(title).replace(/[\r\n\0]/g, " ")}`);
  args.push("--", cid, String(content || ""));
  const effectiveProjectId = await resolveWorkerProjectId(conn, projectId);
  const { stdout } = await runAgentApi(conn, args, {
    timeoutMs: 25000,
    projectId: effectiveProjectId,
    execFileImpl,
  });
  return { ok: true, transport: "agentapi", raw: stdout };
}

export async function getConversationMetadata(
  conn,
  conversationId,
  { projectId = "", execFileImpl } = {}
) {
  const cid = String(conversationId || "").trim();
  if (!isSafeConversationId(cid)) {
    throw new Error("Invalid conversationId");
  }
  const { stdout } = await runAgentApi(conn, ["get-conversation-metadata", "--", cid], {
    timeoutMs: 10000,
    projectId,
    execFileImpl,
  });
  return JSON.parse(stdout);
}

/**
 * Reads per-conversation annotations from LanguageServerService/GetAllCascadeTrajectories
 * (`trajectorySummaries[cascadeId].annotations`), returning `{}` gracefully on failure.
 */
export async function getConversationSummaryAnnotations(
  conn,
  cascadeId,
  { fetchImpl = fetch } = {}
) {
  const cid = String(cascadeId || "").trim();
  if (!isSafeConversationId(cid) || !hasSafeConnectEndpoint(conn)) return {};
  try {
    const res = await fetchImpl(
      `http://${conn.address}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": conn.csrfToken,
        },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) return {};
    const data = await res.json();
    const summaries = data?.trajectorySummaries;
    if (!summaries || typeof summaries !== "object" || !Object.hasOwn(summaries, cid)) {
      return {};
    }
    const ann = summaries[cid]?.annotations;
    return ann && typeof ann === "object" ? ann : {};
  } catch {
    return {};
  }
}

/**
 * Queries Connect HTTP+JSON ConversationService for title and runState, merging
 * permissionPreset from GetAllCascadeTrajectories summary annotations when absent.
 * Returns null only if GetConversation itself fails or is unavailable.
 */
export async function getConversationServiceInfo(
  conn,
  conversationId,
  { fetchImpl = fetch } = {}
) {
  const cid = String(conversationId || "").trim();
  if (!isSafeConversationId(cid) || !hasSafeConnectEndpoint(conn)) return null;
  try {
    const res = await fetchImpl(
      `http://${conn.address}/product.v1.ConversationService/GetConversation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": conn.csrfToken,
        },
        body: JSON.stringify({ conversationId: cid }),
        signal: AbortSignal.timeout(4000),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    let permissionPreset = String(data?.annotations?.permissionPreset || "").trim();
    if (!permissionPreset) {
      const summaryAnn = await getConversationSummaryAnnotations(conn, cid, { fetchImpl });
      permissionPreset = String(summaryAnn?.permissionPreset || "").trim();
    }
    return {
      id: data?.id || cid,
      title: data?.annotations?.title || "",
      runState: data?.state?.runState || "",
      updateTime: data?.state?.updateTime || "",
      permissionPreset,
    };
  } catch {
    return null;
  }
}

const NON_ACTIVE_RUN_STATES = new Set([
  "",
  "RUN_STATE_IDLE",
  "RUN_STATE_UNSPECIFIED",
  "RUN_STATE_COMPLETED",
  "RUN_STATE_ERROR",
  "RUN_STATE_FAILED",
  "RUN_STATE_CANCELLED",
  "RUN_STATE_CANCELED",
]);

/**
 * Updates per-conversation permissionPreset annotation when the conversation is IDLE
 * and verifies persistence via merged summary annotations read-back.
 */
export async function setConversationPermissionPreset(
  conn,
  cascadeId,
  preset,
  { fetchImpl = fetch, retryDelayMs = 500 } = {}
) {
  const cid = String(cascadeId || "").trim();
  if (!isSafeConversationId(cid)) {
    const err = new Error("Invalid cascadeId");
    err.statusCode = 400;
    throw err;
  }
  const normalized = String(preset || "").trim();
  if (!VALID_PERMISSION_PRESETS.has(normalized)) {
    const err = new Error(`Invalid permission preset: ${normalized}`);
    err.statusCode = 400;
    throw err;
  }
  if (!hasSafeConnectEndpoint(conn)) {
    const err = new Error(conn?.reason || "Antigravity language server is not connected");
    err.statusCode = 503;
    throw err;
  }

  const info = await getConversationServiceInfo(conn, cid, { fetchImpl });
  if (!info) {
    throw new Error("Failed to read conversation state before updating permission preset");
  }
  const runState = String(info.runState || "").trim();
  if (!NON_ACTIVE_RUN_STATES.has(runState)) {
    const err = new Error(
      "Conversation is running; permission mode can be changed when the current turn finishes."
    );
    err.statusCode = 409;
    throw err;
  }

  const updated = await updateConversationAnnotations(
    conn,
    { cascadeId: cid, permissionPreset: normalized },
    { fetchImpl }
  );
  if (!updated) {
    throw new Error("UpdateConversationAnnotations failed for permissionPreset");
  }

  let verified = await getConversationServiceInfo(conn, cid, { fetchImpl });
  if (verified?.permissionPreset !== normalized) {
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    verified = await getConversationServiceInfo(conn, cid, { fetchImpl });
  }
  if (verified?.permissionPreset !== normalized) {
    throw new Error(
      `Permission preset verification failed: expected ${normalized}, got ${verified?.permissionPreset || "empty"}`
    );
  }

  return { ok: true, permissionPreset: normalized };
}

export function decodeFileUriToPath(uri) {
  const raw = String(uri || "").trim();
  if (!raw) return "";
  let stripped = raw;
  if (/^file:\/\/localhost\//i.test(stripped)) {
    stripped = stripped.slice(17);
  } else if (/^file:\/\/\//i.test(stripped)) {
    stripped = stripped.slice(8);
  } else if (/^file:\/\//i.test(stripped)) {
    stripped = stripped.slice(7);
  }
  try {
    stripped = decodeURIComponent(stripped);
  } catch {
    // Keep partially decoded string if malformed escape exists
  }
  if (/^\/[a-zA-Z]:/.test(stripped)) {
    stripped = stripped.slice(1);
  }
  if (/^[a-z]:\//.test(stripped)) {
    stripped = stripped[0].toUpperCase() + stripped.slice(1);
  }
  return stripped.replace(/\//g, path.sep);
}

/**
 * Lists Antigravity workspaces from `~/.gemini/config/projects/*.json`.
 */
export function listAntigravityWorkspaces(options = {}) {
  const projectsDir =
    options.projectsDir ||
    (options.appDataDir
      ? path.join(path.dirname(options.appDataDir), "config", "projects")
      : path.join(os.homedir(), ".gemini", "config", "projects"));
  if (!projectsDir || !fs.existsSync(projectsDir)) return [];

  const entries = fs.readdirSync(projectsDir).filter((name) => name.toLowerCase().endsWith(".json"));
  const workspaces = [];
  for (const name of entries) {
    const fullPath = path.join(projectsDir, name);
    try {
      const raw = fs.readFileSync(fullPath, "utf8").replace(/^\uFEFF/, "").trim();
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      const id = typeof parsed?.id === "string" ? parsed.id.trim() : "";
      const wsName = typeof parsed?.name === "string" ? parsed.name.trim() : "";
      const folderUri =
        typeof parsed?.projectResources?.resources?.[0]?.folderUri === "string"
          ? parsed.projectResources.resources[0].folderUri.trim()
          : "";
      if (!id || !wsName) continue;
      if (!folderUri && wsName.startsWith("swarm/")) continue;
      workspaces.push({
        id,
        name: redactSensitiveText(wsName),
        folderPath: redactSensitiveText(decodeFileUriToPath(folderUri)),
      });
    } catch {
      // Ignore malformed or unreadable project json
    }
  }
  workspaces.sort((a, b) => a.name.localeCompare(b.name));
  return workspaces;
}

/**
 * Reads global permission settings via Connect HTTP+JSON.
 */
export async function getPermissionSettings(conn, { fetchImpl = fetch } = {}) {
  if (!hasSafeConnectEndpoint(conn)) return null;
  try {
    const res = await fetchImpl(
      `http://${conn.address}/exa.language_server_pb.LanguageServerService/GetPermissionSettings`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": conn.csrfToken,
        },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(4000),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    return {
      globalPreset: typeof data?.globalPreset === "string" ? data.globalPreset : "",
    };
  } catch {
    return null;
  }
}

/**
 * Updates global permission preset via UpdatePermissionSettings ({ preset }).
 * Note: UpdatePermissionSettingsRequest uses field `preset` (while GetPermissionSettingsResponse
 * returns `globalPreset`). Used only as the legacy CLI fallback when Connect RPC is unavailable;
 * Connect-path conversations use per-conversation annotations via UpdateConversationAnnotations.
 */
export async function setPermissionPreset(conn, preset, { fetchImpl = fetch } = {}) {
  const normalized = String(preset || "").trim();
  if (!VALID_PERMISSION_PRESETS.has(normalized)) {
    throw new Error(`Invalid permission preset: ${normalized}`);
  }
  if (!hasSafeConnectEndpoint(conn)) {
    throw new Error(conn?.reason || "Antigravity language server is not connected");
  }
  const res = await fetchImpl(
    `http://${conn.address}/exa.language_server_pb.LanguageServerService/UpdatePermissionSettings`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": conn.csrfToken,
      },
      body: JSON.stringify({ preset: normalized }),
      signal: AbortSignal.timeout(5000),
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`UpdatePermissionSettings HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = await res.json().catch(() => ({}));
  return {
    ok: true,
    globalPreset:
      typeof data?.globalPreset === "string" && data.globalPreset ? data.globalPreset : normalized,
  };
}

/**
 * Temporarily sets the global permission preset for creating a new conversation,
 * returning an idempotent `restore()` handle that restores the prior global preset.
 */
export async function setPermissionPresetTemporary(
  conn,
  targetPreset,
  { fetchImpl = fetch } = {}
) {
  const normalized = String(targetPreset || "").trim();
  if (!VALID_PERMISSION_PRESETS.has(normalized)) {
    throw new Error(`Invalid permission preset: ${normalized}`);
  }
  const prior = await getPermissionSettings(conn, { fetchImpl });
  const priorPreset = VALID_PERMISSION_PRESETS.has(prior?.globalPreset) ? prior.globalPreset : "";
  const changed = priorPreset !== normalized;
  if (changed) {
    await setPermissionPreset(conn, normalized, { fetchImpl });
  }
  let restored = false;
  return {
    priorPreset,
    appliedPreset: normalized,
    changed,
    async restore() {
      if (restored || !changed || !priorPreset) return { restored: false, priorPreset };
      restored = true;
      await setPermissionPreset(conn, priorPreset, { fetchImpl });
      return { restored: true, priorPreset };
    },
  };
}

/**
 * Fetches full cascade trajectory (including WAITING permission steps absent from transcript_full.jsonl).
 */
export async function getCascadeTrajectory(conn, cascadeId, { fetchImpl = fetch } = {}) {
  const id = String(cascadeId || "").trim();
  if (!isSafeConversationId(id) || !hasSafeConnectEndpoint(conn)) return null;
  try {
    const res = await fetchImpl(
      `http://${conn.address}/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": conn.csrfToken,
        },
        body: JSON.stringify({ cascadeId: id }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Extracts the latest effective permission preset and model snapshot from GetCascadeTrajectory.
 */
export function extractConversationSnapshot(trajectoryResponse) {
  const ems = Array.isArray(trajectoryResponse?.trajectory?.executorMetadatas)
    ? trajectoryResponse.trajectory.executorMetadatas
    : (Array.isArray(trajectoryResponse?.executorMetadatas) ? trajectoryResponse.executorMetadatas : []);
  if (!ems.length) {
    return { permissionPreset: "", modelName: "", planModel: "" };
  }
  let permissionPreset = "";
  let modelName = "";
  let planModel = "";
  for (let i = ems.length - 1; i >= 0; i -= 1) {
    const em = ems[i];
    const pc = em?.cascadeConfig?.plannerConfig;
    if (!pc || typeof pc !== "object") continue;
    if (!permissionPreset) {
      const p = String(pc?.toolConfig?.permissionConfig?.effectivePermissionPreset || "").trim();
      if (p) permissionPreset = p;
    }
    if (!modelName && typeof pc.modelName === "string" && pc.modelName.trim()) {
      modelName = pc.modelName.trim();
    }
    if (!planModel && typeof pc.planModel === "string" && pc.planModel.trim()) {
      planModel = pc.planModel.trim();
    }
    if (permissionPreset && modelName && planModel) break;
  }
  return { permissionPreset, modelName, planModel };
}

export async function getConversationSnapshot(conn, cascadeId, { fetchImpl = fetch } = {}) {
  const traj = await getCascadeTrajectory(conn, cascadeId, { fetchImpl });
  return extractConversationSnapshot(traj);
}

/**
 * Extracts pending permission approval steps from a GetCascadeTrajectory response.
 */
export function extractPendingApprovals(trajectoryResponse) {
  const traj = trajectoryResponse?.trajectory;
  const steps = Array.isArray(traj?.steps) ? traj.steps : [];
  const pending = [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (step?.status !== "CORTEX_STEP_STATUS_WAITING") continue;
    const perm = step?.requestedInteraction?.permission;
    if (!perm || typeof perm !== "object") continue;
    const srcInfo = step?.metadata?.sourceTrajectoryStepInfo || {};
    const toolCall = step?.metadata?.toolCall || {};
    const stepIndex = typeof srcInfo.stepIndex === "number" ? srcInfo.stepIndex : i;
    const cascadeId = String(srcInfo.cascadeId || traj?.cascadeId || "").trim();
    const trajectoryId = String(srcInfo.trajectoryId || traj?.trajectoryId || "").trim();
    pending.push({
      cascadeId,
      trajectoryId,
      stepIndex,
      executionId: String(step?.metadata?.executionId || "").trim(),
      toolCallId: String(toolCall.id || "").trim(),
      toolName: String(toolCall.name || "").trim(),
      argumentsJson: String(toolCall.argumentsJson || "").trim(),
      action: String(perm?.resource?.action || "").trim(),
      target: String(perm?.resource?.target || "").trim(),
      actionDescription: String(perm?.actionDescription || "").trim(),
      suggestedPersistPattern: String(perm?.suggestedPersistPattern || "").trim(),
      shellName: String(perm?.shellName || "").trim(),
    });
  }
  return pending;
}

/**
 * Responds to a WAITING permission approval step via HandleCascadeUserInteraction.
 * Uses flat protojson oneof shape: { cascadeId, interaction: { trajectoryId, stepIndex, permission: { allow, scope } } }.
 */
export async function respondCascadePermission(
  conn,
  { cascadeId, trajectoryId, stepIndex, allow, scope = PERMISSION_SCOPES.once },
  { fetchImpl = fetch } = {}
) {
  if (!hasSafeConnectEndpoint(conn)) {
    throw new Error(conn?.reason || "Antigravity language server is not connected");
  }
  const cid = String(cascadeId || "").trim();
  const tid = String(trajectoryId || "").trim();
  const idx = Number(stepIndex);
  const effScope = String(scope || PERMISSION_SCOPES.once).trim();
  if (!isSafeConversationId(cid)) throw new Error("Invalid cascadeId");
  if (!isSafeConversationId(tid)) throw new Error("Invalid trajectoryId");
  if (!Number.isInteger(idx) || idx < 0) throw new Error("stepIndex must be a non-negative integer");
  if (typeof allow !== "boolean") throw new Error("allow must be a boolean");
  if (!VALID_PERMISSION_SCOPES.has(effScope)) throw new Error(`Invalid permission scope: ${effScope}`);

  const payload = {
    cascadeId: cid,
    interaction: {
      trajectoryId: tid,
      stepIndex: idx,
      permission: {
        allow,
        scope: effScope,
      },
    },
  };

  const res = await fetchImpl(
    `http://${conn.address}/exa.language_server_pb.LanguageServerService/HandleCascadeUserInteraction`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": conn.csrfToken,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`HandleCascadeUserInteraction HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = await res.json().catch(() => ({}));
  return {
    ok: true,
    cascadeId: cid,
    trajectoryId: tid,
    stepIndex: idx,
    allow,
    scope: effScope,
    raw: data,
  };
}

export function resolveConversationTranscriptPath(appDataDir, conversationId) {
  const cid = String(conversationId || "").trim();
  if (!isSafeConversationId(cid)) {
    throw new Error("Invalid conversationId");
  }
  const baseAppData = appDataDir || path.join(os.homedir(), ".gemini", "antigravity");
  const brainRoot = path.resolve(baseAppData, "brain");
  const logsDir = path.resolve(brainRoot, cid, ".system_generated", "logs");
  if (!logsDir.startsWith(brainRoot + path.sep)) {
    throw new Error("Conversation path escaped brain directory");
  }
  if (fs.existsSync(logsDir) && fs.existsSync(brainRoot)) {
    const realRoot = fs.realpathSync(brainRoot);
    const realLogs = fs.realpathSync(logsDir);
    const rootPrefix =
      process.platform === "win32" ? (realRoot + path.sep).toLowerCase() : realRoot + path.sep;
    const logsTarget = process.platform === "win32" ? realLogs.toLowerCase() : realLogs;
    if (!logsTarget.startsWith(rootPrefix)) {
      throw new Error("Conversation symlink escaped brain directory");
    }
  }
  const fullPath = path.join(logsDir, "transcript_full.jsonl");
  if (fs.existsSync(fullPath)) return fullPath;
  const compactPath = path.join(logsDir, "transcript.jsonl");
  if (fs.existsSync(compactPath)) return compactPath;
  return fullPath;
}

/**
 * Incrementally parses transcript_full.jsonl for new MODEL PLANNER_RESPONSE
 * content records and intermediate tool activity signals.
 */
export function readTranscriptEvents(transcriptPath, afterStepIndex = -1) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return {
      exists: false,
      mtimeMs: 0,
      messages: [],
      latestStepIndex: afterStepIndex,
      latestRecordType: "",
      latestHasContent: false,
      hasToolActivity: false,
    };
  }

  const stat = fs.statSync(transcriptPath);
  const raw = fs.readFileSync(transcriptPath, "utf8");
  const lines = raw.split(/\r?\n/);

  const messages = [];
  let latestStepIndex = afterStepIndex;
  let latestRecordType = "";
  let latestHasContent = false;
  let hasToolActivity = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const idx = typeof rec.step_index === "number" ? rec.step_index : -1;
    if (idx >= latestStepIndex) {
      latestStepIndex = idx;
      latestRecordType = String(rec.type || "");
      latestHasContent =
        rec.type === "PLANNER_RESPONSE" &&
        rec.source === "MODEL" &&
        typeof rec.content === "string" &&
        rec.content.trim().length > 0;
    }

    if (idx <= afterStepIndex) continue;

    if (rec.type === "PLANNER_RESPONSE" && rec.source === "MODEL") {
      const text = typeof rec.content === "string" ? rec.content.trim() : "";
      if (text) {
        messages.push({
          stepIndex: idx,
          content: text,
          createdAt: rec.created_at || "",
        });
      }
      if (Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0) {
        hasToolActivity = true;
      }
    } else if (rec.type === "GENERIC" && rec.source === "MODEL") {
      hasToolActivity = true;
    }
  }

  return {
    exists: true,
    mtimeMs: stat.mtimeMs,
    messages,
    latestStepIndex,
    latestRecordType,
    latestHasContent,
    hasToolActivity,
  };
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getActiveModel,
  isTranslatorReady,
  loadConfig,
  logDebug,
  recordStatus,
  redactSensitiveText,
} from "../lib/config.mjs";
import { cjkRatio, loadState, readStdinJson, saveState, sha256 } from "../lib/state.mjs";
import { translateEnToZhDetailed } from "../lib/translator.mjs";

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function expandHome(filePath) {
  if (!filePath) return "";
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

function resolveTranscriptFile(transcriptPath) {
  const expanded = expandHome(transcriptPath);
  if (!expanded) return "";
  const fullPath = path.join(path.dirname(expanded), "transcript_full.jsonl");
  if (fs.existsSync(fullPath)) return fullPath;
  if (fs.existsSync(expanded)) return expanded;
  return "";
}

function findLatestPlannerResponse(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const rec = JSON.parse(line);
      if (rec?.type === "PLANNER_RESPONSE" && rec?.source === "MODEL") {
        return rec;
      }
    } catch {
      // Skip partial trailing line
    }
  }
  return null;
}

async function main() {
  const cfg = loadConfig();
  if (!cfg.enabled || !cfg.translateAssistantOutput || !isTranslatorReady(cfg)) {
    emit({});
    return;
  }

  let payload = {};
  try {
    payload = await readStdinJson();
  } catch (err) {
    logDebug(cfg, "post-invocation-stdin-error", err.message);
    emit({});
    return;
  }

  const transcriptFile = resolveTranscriptFile(payload.transcriptPath);
  if (!transcriptFile) {
    logDebug(cfg, "post-invocation-no-transcript", redactSensitiveText(String(payload.transcriptPath || "")));
    emit({});
    return;
  }

  const latest = findLatestPlannerResponse(transcriptFile);
  if (!latest) {
    emit({});
    return;
  }

  const content = typeof latest.content === "string" ? latest.content.trim() : "";
  if (!content) {
    emit({});
    return;
  }

  const conversationId = payload.conversationId || "default";
  const state = loadState(conversationId);
  const stepIndex = typeof latest.step_index === "number" ? latest.step_index : -1;

  if (stepIndex >= 0 && stepIndex <= (state.lastTranslatedStepIndex ?? -1)) {
    emit({});
    return;
  }

  if (cjkRatio(content) >= 0.35) {
    if (stepIndex >= 0) {
      state.lastTranslatedStepIndex = stepIndex;
      saveState(conversationId, state, cfg.stateRetentionDays);
    }
    emit({});
    return;
  }

  try {
    const res = await translateEnToZhDetailed(cfg, content, {
      mode: "chat",
      totalTimeoutMs: cfg.totalTimeoutMs,
    });
    if (stepIndex >= 0) {
      state.lastTranslatedStepIndex = stepIndex;
      saveState(conversationId, state, cfg.stateRetentionDays);
    }

    const footerNote = res.truncated
      ? `\n\n> [Notice] Output truncated at ${res.translatedChars}/${res.originalChars} chars.`
      : "";

    logDebug(
      cfg,
      "post-invocation-translated",
      `convHash=${sha256(conversationId).slice(0, 12)} step=${stepIndex} chunks=${res.chunkCount} truncated=${res.truncated}`
    );
    recordStatus("PostInvocation", {
      ok: true,
      message: `Translated step ${stepIndex} (${res.chunkCount} chunk(s))`,
      provider: cfg.provider,
      model: getActiveModel(cfg),
    });

    // systemMessage is "" so Chinese presentation NEVER enters the backend model context.
    emit({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: "",
            metadata: {
              user_markdown: `${cfg.uiHeader}\n\n${res.text}${footerNote}`,
            },
          },
        },
      ],
    });
  } catch (err) {
    const safeErr = redactSensitiveText(err.message);
    logDebug(cfg, "post-invocation-translate-error", safeErr);
    recordStatus("PostInvocation", {
      ok: false,
      message: safeErr,
      provider: cfg.provider,
      model: getActiveModel(cfg),
    });

    // User-only degradation notice (systemMessage === "", zero backend visibility)
    emit({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: "",
            metadata: {
              user_markdown: `> **[\u672c\u5730\u7ffb\u8bd1\u5c42\u5f02\u5e38]** ${safeErr} (check \`~/.gemini/config/bilingual-bridge/.state/debug.log\`)`,
            },
          },
        },
      ],
    });
  }
}

main().catch(() => {
  emit({});
});

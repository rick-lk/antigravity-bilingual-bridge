import path from "node:path";
import {
  getActiveModel,
  isTranslatorReady,
  loadConfig,
  logDebug,
  recordStatus,
  redactSensitiveText,
} from "../lib/config.mjs";
import { isEligibleForMirror, mirrorFile } from "../lib/mirror.mjs";
import { readStdinJson, sha256 } from "../lib/state.mjs";

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function main() {
  const cfg = loadConfig();
  if (!cfg.enabled || !cfg.autoMirrorOutputFiles || !isTranslatorReady(cfg)) {
    emit({});
    return;
  }

  let payload = {};
  try {
    payload = await readStdinJson();
  } catch (err) {
    logDebug(cfg, "post-tool-use-stdin-error", err.message);
    emit({});
    return;
  }

  if (payload.error) {
    emit({});
    return;
  }

  const args = payload?.toolCall?.args || {};
  const targetPath = args.Path || args.path || args.filePath || "";
  if (!isEligibleForMirror(cfg, targetPath)) {
    emit({});
    return;
  }

  const resolved = path.resolve(targetPath);
  const pathTag = sha256(resolved).slice(0, 12);
  try {
    const res = await mirrorFile(cfg, resolved);
    if (res.status === "updated") {
      recordStatus("PostToolUse", {
        ok: true,
        message: `Mirrored ${path.basename(resolved)} (reused=${res.reusedSections}, translated=${res.translatedSections}, coverage=${res.coverage})`,
        provider: cfg.provider,
        model: getActiveModel(cfg),
      });
    }
  } catch (err) {
    const safeErr = redactSensitiveText(err.message);
    logDebug(cfg, "post-tool-use-error", `pathHash=${pathTag}: ${safeErr}`);
    recordStatus("PostToolUse", {
      ok: false,
      message: `Mirror failed (${pathTag}): ${safeErr}`,
      provider: cfg.provider,
      model: getActiveModel(cfg),
    });
  }

  // Always return empty object so backend model has zero awareness of the Chinese mirror.
  emit({});
}

main().catch(() => {
  emit({});
});

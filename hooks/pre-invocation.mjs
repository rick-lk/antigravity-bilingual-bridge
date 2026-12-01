import { copyToClipboard } from "../lib/clipboard.mjs";
import {
  containsSensitiveSecret,
  getActiveModel,
  isLocalProvider,
  isTranslatorReady,
  loadConfig,
  logDebug,
  recordStatus,
  redactSensitiveText,
} from "../lib/config.mjs";
import { extractUserRequestText, hasCjk, readStdinJson } from "../lib/state.mjs";
import { translateZhToEnDetailed } from "../lib/translator.mjs";

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function main() {
  const cfg = loadConfig();
  if (!cfg.enabled || !cfg.strictZeroChineseGate) {
    emit({});
    return;
  }

  const ready = isTranslatorReady(cfg);
  if (!ready && cfg.requireApiKeyForGate) {
    // Standby until provider credentials or local endpoint are configured so the user is never locked out.
    emit({});
    return;
  }

  let payload = {};
  try {
    payload = await readStdinJson();
  } catch (err) {
    logDebug(cfg, "pre-invocation-stdin-error", err.message);
    emit({});
    return;
  }

  const cleanInput = extractUserRequestText(payload.lastUserInput || "");
  if (!cleanInput || !hasCjk(cleanInput)) {
    // Pure English input -> zero-trace pass-through (inject nothing into backend context).
    emit({});
    return;
  }

  let translated = "";
  let truncated = false;
  let originalChars = cleanInput.length;
  let translatedChars = cleanInput.length;
  let translateErr = "";

  if (ready) {
    if (!isLocalProvider(cfg) && !cfg.mockMode && containsSensitiveSecret(cleanInput)) {
      translateErr = "Input appears to contain credentials or private key material; skipped cloud translation";
      recordStatus("PreInvocation", {
        ok: false,
        message: translateErr,
        provider: cfg.provider,
        model: getActiveModel(cfg),
      });
    } else {
      try {
        const res = await translateZhToEnDetailed(cfg, cleanInput, {
          maxChars: cfg.maxGateChars,
          totalTimeoutMs: cfg.totalTimeoutMs,
        });
        translated = res.text;
        truncated = res.truncated;
        originalChars = res.originalChars;
        translatedChars = res.translatedChars;
        recordStatus("PreInvocation", {
          ok: true,
          message: truncated
            ? `Gate blocked CJK input (truncated ${originalChars} -> ${translatedChars} chars)`
            : "Gate blocked CJK input and translated to pure English",
          provider: cfg.provider,
          model: getActiveModel(cfg),
        });
      } catch (err) {
        translateErr = redactSensitiveText(err.message);
        logDebug(cfg, "pre-invocation-gate-translate-error", translateErr);
        recordStatus("PreInvocation", {
          ok: false,
          message: `Gate translation failed: ${translateErr}`,
          provider: cfg.provider,
          model: getActiveModel(cfg),
        });
      }
    }
  }

  let copied = false;
  if (translated && cfg.autoCopyGateTranslation) {
    copied = copyToClipboard(translated);
  }

  const lines = [
    "[\u96f6\u4e2d\u6587\u95e8\u7981] \u68c0\u6d4b\u5230\u975e\u7eaf\u82f1\u6587\u8f93\u5165\uff0c\u5df2\u963b\u65ad\u672c\u6b21\u540e\u7aef\u6a21\u578b\u8c03\u7528\uff08\u540e\u7aef\u6a21\u578b\u672a\u63a5\u89e6\u4efb\u4f55\u4e2d\u6587\uff09\u3002",
    "\ud83d\udca1 \u4e2d\u6587\u8f93\u5165\u8bf7\u6539\u7528\u804a\u5929\u524d\u7aef\uff1a\u53cc\u51fb launchers\\start-chat-frontend.cmd\uff08http://127.0.0.1:18924\uff09\uff0c\u6216\u7c98\u8d34\u4e0b\u65b9\u82f1\u6587\u5230\u65b0\u5efa\u4f1a\u8bdd\u3002\u7ee7\u7eed\u5728\u672c\u4f1a\u8bdd\u53d1\u4e2d\u6587\u53ea\u4f1a\u88ab\u53cd\u590d\u62e6\u622a\uff0c\u4e14\u4f1a\u5361\u6b7b\u8f93\u5165\u961f\u5217\u3002",
  ];

  if (translated) {
    lines.push(
      copied
        ? "\u5df2\u7531\u5c0f\u6a21\u578b\u81ea\u52a8\u8bd1\u4e3a\u7eaf\u82f1\u6587\u5e76\u5199\u5165\u526a\u8d34\u677f\u3002\u8bf7\u65b0\u5efa\u7a7a\u767d\u4f1a\u8bdd\u5e76\u76f4\u63a5 Ctrl+V \u53d1\u9001\uff1a"
        : "\u5df2\u7531\u5c0f\u6a21\u578b\u81ea\u52a8\u8bd1\u4e3a\u7eaf\u82f1\u6587\uff0c\u8bf7\u590d\u5236\u540e\u5728\u65b0\u5efa\u7a7a\u767d\u4f1a\u8bdd\u4e2d\u53d1\u9001\uff1a"
    );
    if (truncated) {
      lines.push(
        `[WARNING] Input exceeded maxGateChars (${originalChars} > ${translatedChars} chars); tail was truncated. Split into smaller prompts or use web-composer.`
      );
    }
    lines.push("", "```text", translated, "```");
  } else {
    lines.push(
      `\u81ea\u52a8\u7ffb\u8bd1\u5931\u8d25\uff08${translateErr || "provider credentials not configured"}\uff09\u3002\u8bf7\u5148\u4f7f\u7528\u672c\u5730\u524d\u7f6e\u5de5\u5177\u8f6c\u4e3a\u7eaf\u82f1\u6587\u540e\u518d\u53d1\u9001\u3002`
    );
  }

  logDebug(cfg, "pre-invocation-gate-blocked", `copied=${copied} truncated=${truncated}`);
  emit({
    injectSteps: [
      {
        errorMessage: {
          userMessage: lines.join("\n"),
        },
      },
    ],
    terminationBehavior: "terminate",
  });
}

main().catch((err) => {
  try {
    const cfg = loadConfig();
    logDebug(cfg, "pre-invocation-fatal", err.message);
  } catch {
    // ignore
  }
  emit({});
});

#!/usr/bin/env node
/**
 * Low-friction pre-send translator (CLI + Interactive + Clipboard Watch).
 * Converts non-English prompts into pure English and copies directly to the clipboard
 * BEFORE text ever enters Antigravity, ensuring zero CJK trace in backend context.
 *
 * Usage:
 *   node zh2en.mjs "<prompt>"    One-shot translate + auto-copy to clipboard
 *   node zh2en.mjs               Interactive mode
 *   node zh2en.mjs --watch       Auto-translate clipboard text prefixed with `zh:`
 *   --allow-cloud                Explicit opt-in required for `--watch` with cloud providers
 *   --silent                     Disable console bell completion signal
 */
import readline from "node:readline";
import { copyToClipboard, readClipboard } from "../lib/clipboard.mjs";
import {
  containsSensitiveSecret,
  getActiveModel,
  isLocalProvider,
  isTranslatorReady,
  loadConfig,
  redactSensitiveText,
} from "../lib/config.mjs";
import { hasCjk } from "../lib/state.mjs";
import { translateZhToEnDetailed } from "../lib/translator.mjs";

function ensureReady(cfg) {
  if (!isTranslatorReady(cfg)) {
    console.error(
      "Error: Translator provider is not configured.\nSet GEMINI_API_KEY (or configure openai-compatible provider) in OS env or ~/.gemini/config/bilingual-bridge/.env"
    );
    process.exit(2);
  }
}

function printPrivacyBanner(cfg) {
  const local = isLocalProvider(cfg);
  const endpoint = cfg.provider === "openai-compatible" ? cfg.openaiApiBase : cfg.apiBase;
  console.log(
    `Provider: ${cfg.provider}/${getActiveModel(cfg)} (${local ? "LOCAL loopback" : "CLOUD endpoint"}: ${endpoint})`
  );
  if (!local && !cfg.mockMode) {
    console.log(
      "Privacy notice: Translated text is sent to the configured cloud API. Switch `provider` to `openai-compatible` with a local model (e.g. Ollama) for offline translation."
    );
  }
}

async function translateAndCopy(cfg, input, { expectedClipboard = null, silent = false } = {}) {
  if (!isLocalProvider(cfg) && !cfg.mockMode && containsSensitiveSecret(input)) {
    throw new Error(
      "Input appears to contain credentials or private key material; skipped cloud translation."
    );
  }
  const start = Date.now();
  const res = await translateZhToEnDetailed(cfg, input);
  const translated = String(res.text || "").trim();
  if (!translated || hasCjk(translated)) {
    throw new Error(
      "Outbound zero-CJK guard blocked translation output containing non-English CJK characters."
    );
  }
  const ms = Date.now() - start;

  let copied = false;
  let raceDetected = false;

  if (!cfg.disableClipboard) {
    if (expectedClipboard !== null) {
      const latestClip = readClipboard();
      if (latestClip && latestClip !== expectedClipboard) {
        raceDetected = true;
      }
    }
    if (!raceDetected) {
      copied = copyToClipboard(translated);
    }
  }

  if (!silent && !cfg.mockMode) {
    process.stdout.write("\x07");
  }

  const copyTag = raceDetected
    ? ", SKIPPED clipboard write (clipboard changed during translation)"
    : copied
      ? ", copied to clipboard"
      : "";
  console.log(`\n--- Pure English (${ms}ms${copyTag}) ---`);
  if (res.truncated) {
    console.log(
      `[WARNING] Input truncated (${res.originalChars} -> ${res.translatedChars} chars).`
    );
  }
  console.log(translated);
  console.log("--------------------------------------------------\n");
  return { translated, copied, raceDetected };
}

async function runInteractive(cfg, silent) {
  console.log("Bilingual Bridge - zh2en Interactive Mode (Ctrl+C to exit)");
  printPrivacyBanner(cfg);
  console.log("Enter text and press Enter -> pure English is auto-copied to clipboard.\n");

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "IN> ",
  });

  rl.prompt();
  rl.on("line", async (line) => {
    const text = line.trim();
    if (!text) {
      rl.prompt();
      return;
    }
    if (text === "/exit" || text === "/quit") {
      rl.close();
      return;
    }
    rl.pause();
    try {
      await translateAndCopy(cfg, text, { silent });
    } catch (err) {
      console.error(`Translation failed: ${redactSensitiveText(err.message)}\n`);
    } finally {
      rl.resume();
      rl.prompt();
    }
  });
}

async function runWatch(cfg, allowCloud, silent) {
  const local = isLocalProvider(cfg);
  if (!local && !cfg.mockMode && !allowCloud) {
    console.error(
      "Error: Clipboard watch with a cloud provider requires explicit `--allow-cloud` opt-in, or switch to a local loopback model (e.g. Ollama)."
    );
    process.exit(2);
  }

  console.log("Bilingual Bridge - Clipboard Watch Mode (prefix copied text with `zh:` -> pure English)");
  printPrivacyBanner(cfg);
  console.log("Press Ctrl+C to stop.\n");

  let lastSeen = readClipboard();
  let busy = false;

  setInterval(async () => {
    if (busy) return;
    const current = readClipboard();
    if (!current || current === lastSeen) return;
    lastSeen = current;

    const m = current.trim().match(/^(?:zh:|ZH:|\u4e2d\uff1a|\u4e2d:)\s*([\s\S]+)$/);
    const candidate = m ? m[1].trim() : "";
    if (!candidate) return;

    if (containsSensitiveSecret(candidate)) {
      console.warn("Skipped clipboard entry: detected high-confidence credential or private key pattern.");
      return;
    }

    busy = true;
    try {
      const { translated, copied } = await translateAndCopy(cfg, candidate, {
        expectedClipboard: current,
        silent,
      });
      if (copied) {
        lastSeen = translated;
      } else {
        lastSeen = readClipboard();
      }
    } catch (err) {
      console.error(`Clipboard translation failed: ${redactSensitiveText(err.message)}`);
    } finally {
      busy = false;
    }
  }, 1000);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      [
        "Usage:",
        '  node zh2en.mjs "<prompt>"     One-shot translate + auto-copy to clipboard',
        "  node zh2en.mjs                Interactive mode",
        "  node zh2en.mjs --watch        Auto-translate clipboard text prefixed with `zh:`",
        "  --allow-cloud                 Required opt-in when using --watch with a cloud provider",
        "  --silent                      Disable completion bell",
      ].join("\n")
    );
    return;
  }

  if (args.includes("--watch-all")) {
    console.error(
      "Error: `--watch-all` was removed to prevent unconditional clipboard scraping. Use `--watch` with an explicit `zh:` prefix."
    );
    process.exit(1);
  }

  const silent = args.includes("--silent");
  const allowCloud = args.includes("--allow-cloud");
  const filtered = args.filter((a) => a !== "--silent" && a !== "--allow-cloud");
  const cfg = loadConfig();
  ensureReady(cfg);

  if (filtered.includes("--watch")) {
    await runWatch(cfg, allowCloud, silent);
    return;
  }

  const textArg = filtered.join(" ").trim();
  if (textArg) {
    await translateAndCopy(cfg, textArg, { silent });
    return;
  }

  await runInteractive(cfg, silent);
}

main().catch((err) => {
  console.error(`Error: ${redactSensitiveText(err.message)}`);
  process.exit(1);
});

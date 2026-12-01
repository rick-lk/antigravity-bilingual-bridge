#!/usr/bin/env node
/**
 * Dual-copy document translator using the shared mirror engine (chunked + glossary + manifest).
 *
 * Usage:
 *   node translate-file.mjs <input-english-file> [output-chinese-file] [--force] [--mode sibling|central]
 */
import { isTranslatorReady, loadConfig, redactSensitiveText } from "../lib/config.mjs";
import { mirrorFile } from "../lib/mirror.mjs";

async function main() {
  const rawArgs = process.argv.slice(2);
  if (!rawArgs.length || rawArgs.includes("--help") || rawArgs.includes("-h")) {
    console.log(
      "Usage: node translate-file.mjs <input-english-file> [output-chinese-file] [--force] [--mode sibling|central]"
    );
    process.exit(rawArgs.length ? 0 : 1);
  }

  const force = rawArgs.includes("--force");
  let modeOverride = "";
  const positional = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    if (rawArgs[i] === "--force") continue;
    if (rawArgs[i] === "--mode" && rawArgs[i + 1]) {
      modeOverride = rawArgs[i + 1];
      i += 1;
      continue;
    }
    positional.push(rawArgs[i]);
  }

  const [inputArg, outputArg] = positional;
  if (!inputArg) {
    console.error("Error: Missing input file path.");
    process.exit(1);
  }

  const cfg = loadConfig();
  if (modeOverride === "central" || modeOverride === "sibling") {
    cfg.mirrorStorageMode = modeOverride;
  }
  // Interactive CLI has no 25s-45s hook deadline; give smaller chunks generous budget.
  cfg.timeoutMs = Math.max(cfg.timeoutMs, 60000);
  cfg.docTimeoutMs = Math.max(cfg.docTimeoutMs, 180000);
  cfg.chunkChars = Math.min(cfg.chunkChars, 2200);

  if (!isTranslatorReady(cfg)) {
    console.error(
      "Error: Translator provider is not configured. Set GEMINI_API_KEY (or configure openai-compatible provider) in OS env or ~/.gemini/config/bilingual-bridge/.env."
    );
    process.exit(2);
  }

  const res = await mirrorFile(cfg, inputArg, {
    outputPathOverride: outputArg || "",
    force,
  });
  console.log(
    `${res.status}: ${res.sourcePath} -> ${res.mirrorPath} (reused=${res.reusedSections}, translated=${res.translatedSections}${res.coverage ? `, coverage=${res.coverage}` : ""})`
  );
}

main().catch((err) => {
  console.error(`Translation failed: ${redactSensitiveText(err.message)}`);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * Mirror reconciliation tool for missing or stale documentation mirrors (including shell-created files).
 *
 * Usage:
 *   node reconcile-mirrors.mjs <dir> [--check]   # Report missing/stale/up-to-date mirrors
 *   node reconcile-mirrors.mjs <dir> --apply     # Generate/update all missing or stale mirrors
 */
import {
  getActiveModel,
  isLocalProvider,
  isTranslatorReady,
  loadConfig,
  redactSensitiveText,
} from "../lib/config.mjs";
import { mirrorFile, scanMirrorStatus } from "../lib/mirror.mjs";

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    console.log(
      [
        "Usage:",
        "  node reconcile-mirrors.mjs <dir> [--check]  Audit missing/stale mirrors (exit 1 if out of sync)",
        "  node reconcile-mirrors.mjs <dir> --apply    Create/update all missing or stale mirrors",
      ].join("\n")
    );
    process.exit(args.length ? 0 : 1);
  }

  const apply = args.includes("--apply");
  const targetDir = args.find((a) => !a.startsWith("--"));
  if (!targetDir) {
    console.error("Error: Missing target directory.");
    process.exit(1);
  }

  const cfg = loadConfig();
  const report = scanMirrorStatus(cfg, targetDir);

  let upToDate = 0;
  let missing = 0;
  let stale = 0;
  for (const item of report) {
    if (item.state === "up-to-date") upToDate += 1;
    else if (item.state === "missing") missing += 1;
    else stale += 1;
    console.log(`[${item.state.toUpperCase()}] ${item.sourcePath} -> ${item.mirrorPath}`);
  }

  console.log(`\nSummary: total=${report.length} up-to-date=${upToDate} missing=${missing} stale=${stale}`);

  if (!apply) {
    process.exit(missing + stale > 0 ? 1 : 0);
  }

  const pending = report.filter((r) => r.state !== "up-to-date");
  if (!pending.length) {
    console.log("All mirrors are already up to date.");
    return;
  }

  if (!isTranslatorReady(cfg)) {
    console.error("Error: Translator provider is not configured; cannot apply mirror updates.");
    process.exit(2);
  }

  const local = isLocalProvider(cfg);
  const endpoint = cfg.provider === "openai-compatible" ? cfg.openaiApiBase : cfg.apiBase;
  console.log(
    `Applying ${pending.length} mirror update(s) via ${cfg.provider}/${getActiveModel(cfg)} (${local ? "LOCAL" : "CLOUD"}: ${endpoint})...`
  );

  for (const item of pending) {
    const res = await mirrorFile(cfg, item.sourcePath);
    console.log(`Reconciled: ${res.sourcePath} -> ${res.mirrorPath} (${res.status})`);
  }
}

main().catch((err) => {
  console.error(`Reconciliation failed: ${redactSensitiveText(err.message)}`);
  process.exit(1);
});

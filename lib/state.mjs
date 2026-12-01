import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR, writeFileAtomicSync } from "./config.mjs";

// Stateless Unicode regex (no /g flag!) covering East Asian & CJK blocks:
// - Hangul Jamo (U+1100..U+11FF, U+A960..U+A97F, U+D7B0..U+D7FF)
// - CJK Radicals Supplement, Kangxi Radicals, Ideographic Description (U+2E80..U+2FFF)
// - CJK Symbols/Punctuation, Hiragana, Katakana, Bopomofo, Compat Jamo, Kanbun,
//   Bopomofo Ext, CJK Strokes, Katakana Ext, Enclosed CJK, CJK Compatibility (U+3000..U+33FF)
// - CJK Unified Ideographs Ext A (U+3400..U+4DBF) & Unified Ideographs (U+4E00..U+9FFF)
// - Hangul Syllables (U+AC00..U+D7AF) & CJK Compatibility Ideographs (U+F900..U+FAFF)
// - Vertical Forms, CJK Compatibility Forms, Small Form Variants (U+FE10..U+FE6F)
// - Fullwidth ASCII/Punctuation, Halfwidth CJK/Katakana/Hangul Forms (U+FF01..U+FFDC, U+FFE0..U+FFE6)
// - Kana Supplement/Ext-A/Small Ext (U+1B000..U+1B16F) & Enclosed Ideographic Supplement (U+1F200..U+1F2FF)
// - CJK Unified Ideographs Ext B..J & Compatibility Supplement (U+20000..U+3347F)
const CJK_RANGES_SOURCE =
  "\\u1100-\\u11ff\\u2e80-\\u2fdf\\u2ff0-\\u2fff\\u3000-\\u33ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\ua960-\\ua97f\\uac00-\\ud7ff\\uf900-\\ufaff\\ufe10-\\ufe6f\\uff01-\\uffdc\\uffe0-\\uffe6\\u{1b000}-\\u{1b16f}\\u{1f200}-\\u{1f2ff}\\u{20000}-\\u{3347f}";

const STRICT_CJK_TEST_RE = new RegExp(`[${CJK_RANGES_SOURCE}]`, "u");
const CJK_MATCH_RE = new RegExp(`[${CJK_RANGES_SOURCE}]`, "gu");
export const CJK_STRIP_RE = new RegExp(`[${CJK_RANGES_SOURCE}]+`, "gu");

const WIN_RESERVED_BASE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export function sha256(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

export function stripCodeForDetection(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/https?:\/\/\S+/g, " ");
}

/**
 * Strict CJK detector for the zero-trace gate.
 * Scans raw text without exempting inline code or fenced code blocks.
 * Stateless (no /g lastIndex mutation).
 */
export function hasCjk(text) {
  return STRICT_CJK_TEST_RE.test(String(text || ""));
}

/**
 * Computes CJK ratio over prose (excluding fenced/inline code and URLs)
 * to decide whether an outbound reply or document is already Chinese.
 */
export function cjkRatio(text) {
  const plain = stripCodeForDetection(text).replace(/\s+/g, "");
  const chars = Array.from(plain);
  if (!chars.length) return 0;
  const matches = plain.match(CJK_MATCH_RE);
  return (matches ? matches.length : 0) / chars.length;
}

export function extractUserRequestText(rawInput) {
  const cleaned = String(rawInput || "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
  if (!cleaned) return "";
  const match = cleaned.match(/<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>/);
  if (match) {
    return match[1].replace(/<\/USER_REQUEST>\s*<USER_REQUEST>/g, "\n\n").trim();
  }
  return cleaned;
}

function stateFilePath(conversationId) {
  let safeId = String(conversationId || "default").replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!safeId || safeId === "." || safeId === ".." || WIN_RESERVED_BASE_RE.test(safeId)) {
    safeId = `conv_${sha256(String(conversationId || "default")).slice(0, 16)}`;
  }
  return path.join(STATE_DIR, `${safeId}.json`);
}

export function loadState(conversationId) {
  const filePath = stateFilePath(conversationId);
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch {
    // Ignore corrupted state
  }
  return {
    bridgeAnnounced: false,
    lastTranslatedInputHash: "",
    lastTranslatedStepIndex: -1,
    updatedAt: 0,
  };
}

export function saveState(conversationId, state, retentionDays = 7) {
  try {
    const nextState = { ...state, updatedAt: Date.now() };
    writeFileAtomicSync(stateFilePath(conversationId), JSON.stringify(nextState, null, 2));
    pruneOldStates(retentionDays);
  } catch {
    // Never break hooks on state persistence error
  }
}

export function pruneOldFilesInDir(dirPath, retentionDays, excludeNames = []) {
  try {
    if (!fs.existsSync(dirPath)) return;
    const days = Number(retentionDays);
    if (!Number.isFinite(days) || days <= 0) return;
    const excluded = new Set(excludeNames.map((n) => String(n).toLowerCase()));
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    for (const entry of fs.readdirSync(dirPath)) {
      if (!entry.endsWith(".json")) continue;
      if (excluded.has(entry.toLowerCase())) continue;
      const fullPath = path.join(dirPath, entry);
      const stat = fs.statSync(fullPath);
      if (stat.mtimeMs < cutoff) {
        fs.unlinkSync(fullPath);
      }
    }
  } catch {
    // Ignore cleanup errors
  }
}

function pruneOldStates(retentionDays) {
  pruneOldFilesInDir(STATE_DIR, retentionDays, ["file-mirrors.json", "last-status.json"]);
}

export async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

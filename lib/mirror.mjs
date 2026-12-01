import fs from "node:fs";
import path from "node:path";
import { STATE_DIR, logDebug, writeFileAtomicSync } from "./config.mjs";
import { cjkRatio, sha256 } from "./state.mjs";
import { translateEnToZhDetailed } from "./translator.mjs";

export const MIRROR_MANIFEST_PATH = path.join(STATE_DIR, "file-mirrors.json");
const META_COMMENT_RE = /\n*<!--\s*bilingual-bridge:\s*([^>]+?)\s*-->\s*$/;
const SENSITIVE_FILE_RE =
  /^(?:\.env.*|.*(?:secret|credential|password|token|apikey|api_key|private[_-]?key).*|id_(?:rsa|ed25519|ecdsa|dsa).*|.*\.(?:pem|key|p12|pfx))$/i;

export function loadMirrorManifest() {
  try {
    if (fs.existsSync(MIRROR_MANIFEST_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(MIRROR_MANIFEST_PATH, "utf8"));
      if (parsed && typeof parsed === "object") {
        // Normalize legacy string-hash entries if present
        const normalized = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") {
            normalized[k] = { sourceHash: v, mirrorPath: "", mirrorHash: "", updatedAt: 0 };
          } else if (v && typeof v === "object") {
            normalized[k] = v;
          }
        }
        return normalized;
      }
    }
  } catch {
    // Ignore corrupted manifest
  }
  return {};
}

export function saveMirrorManifest(manifest, maxEntries = 500, retentionDays = 0) {
  try {
    let entries = Object.entries(manifest);
    if (retentionDays > 0) {
      const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
      entries = entries.filter(([k, v]) => {
        if (/[\\/]|^[a-zA-Z]:/.test(k)) return false;
        const ts = Number(v?.updatedAt || 0);
        return ts > 0 && ts >= cutoff;
      });
    }
    // True LRU eviction: sort descending by updatedAt and keep most recently used
    entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    const kept = entries.slice(0, Math.max(1, maxEntries));
    const ordered = Object.fromEntries(kept);
    writeFileAtomicSync(MIRROR_MANIFEST_PATH, JSON.stringify(ordered, null, 2));
  } catch {
    // Never fail hook on manifest persistence error
  }
}

export function deriveMirrorPath(cfg, inputPath) {
  const resolved = path.resolve(inputPath);
  const parsed = path.parse(resolved);
  const ext = parsed.ext || ".md";
  const zhFileName = parsed.name.endsWith(".en")
    ? `${parsed.name.slice(0, -3)}.zh${ext}`
    : `${parsed.name}.zh${ext}`;

  if (cfg.mirrorStorageMode === "central") {
    const dirHash = sha256(parsed.dir.toLowerCase()).slice(0, 12);
    const dirSlug = path.basename(parsed.dir).replace(/[^a-zA-Z0-9._-]/g, "_") || "root";
    return path.join(cfg.mirrorCentralRoot, `${dirSlug}-${dirHash}`, zhFileName);
  }
  return path.join(parsed.dir, zhFileName);
}

function isIgnoredByBilingualIgnore(startDir, baseLower) {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 5; depth += 1) {
    const ignoreFile = path.join(current, ".bilingualignore");
    try {
      if (fs.existsSync(ignoreFile)) {
        const lines = fs
          .readFileSync(ignoreFile, "utf8")
          .split(/\r?\n/)
          .map((l) => l.trim().toLowerCase())
          .filter((l) => l && !l.startsWith("#"));
        if (lines.includes("*") || lines.includes(baseLower)) {
          return true;
        }
      }
    } catch {
      // Ignore unreadable ignore file
    }
    const parent = path.dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return false;
}

function isResolvedPathEligible(cfg, resolved) {
  const parsed = path.parse(resolved);
  const ext = parsed.ext.toLowerCase();
  const baseLower = parsed.base.toLowerCase();

  if (!cfg.mirrorExtensions.includes(ext)) return false;
  if (parsed.name.toLowerCase().endsWith(".zh")) return false;
  if (cfg.mirrorExcludeNames.includes(baseLower)) return false;
  if (SENSITIVE_FILE_RE.test(baseLower)) return false;

  const segments = resolved.split(/[\\/]+/).map((s) => s.toLowerCase());
  for (const excluded of cfg.mirrorExcludeDirs) {
    if (segments.includes(excluded)) return false;
  }
  if (isIgnoredByBilingualIgnore(parsed.dir, baseLower)) return false;
  return true;
}

export function isEligibleForMirror(cfg, targetPath) {
  if (!targetPath) return false;
  const resolved = path.resolve(targetPath);
  if (!isResolvedPathEligible(cfg, resolved)) return false;
  try {
    if (fs.existsSync(resolved)) {
      const real = fs.realpathSync(resolved);
      if (real !== resolved && !isResolvedPathEligible(cfg, real)) {
        return false;
      }
    } else if (fs.lstatSync(resolved, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * Splits a Markdown document into fence-aware top-level / H2 sections
 * for section-level incremental re-translation.
 */
export function splitMarkdownSections(text) {
  const lines = String(text || "").split(/\r?\n/);
  const sections = [];
  let buf = [];
  let fenceChar = "";
  let fenceLen = 0;

  const flush = () => {
    if (buf.length) {
      sections.push(buf.join("\n"));
      buf = [];
    }
  };

  for (const line of lines) {
    if (!fenceChar) {
      const openMatch = line.match(/^\s*(`{3,}|~{3,})/);
      if (openMatch) {
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        buf.push(line);
        continue;
      }
    } else {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      buf.push(line);
      continue;
    }
    if (/^#{1,2}\s+/.test(line) && buf.length > 0) {
      flush();
      buf.push(line);
      continue;
    }
    buf.push(line);
  }
  flush();
  return sections;
}

function stripMetaFooter(text) {
  return String(text || "").replace(META_COMMENT_RE, "").trimEnd();
}

function appendMetaFooter(text, ext, { sourceHash, coverage, storageMode }) {
  const clean = String(text || "").trimEnd();
  if (ext.toLowerCase() !== ".md") return `${clean}\n`;
  return `${clean}\n\n<!-- bilingual-bridge: sourceHash=${sourceHash.slice(0, 12)} coverage=${coverage} mode=${storageMode} -->\n`;
}

/**
 * Generates or incrementally updates the Chinese mirror for an English document.
 */
export async function mirrorFile(cfg, inputPath, { outputPathOverride = "", force = false } = {}) {
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Input file not found: ${resolved}`);
  }

  const mirrorPath = outputPathOverride
    ? path.resolve(outputPathOverride)
    : deriveMirrorPath(cfg, resolved);
  const sameLexical =
    process.platform === "win32"
      ? mirrorPath.toLowerCase() === resolved.toLowerCase()
      : mirrorPath === resolved;
  if (sameLexical) {
    throw new Error("Refusing to overwrite source file with mirror output");
  }
  const destLstat = fs.lstatSync(mirrorPath, { throwIfNoEntry: false });
  if (destLstat?.isSymbolicLink()) {
    throw new Error("Refusing to write mirror through symbolic link");
  }
  if (destLstat) {
    const realSrc = fs.realpathSync(resolved);
    const realDst = fs.realpathSync(mirrorPath);
    const sameReal =
      process.platform === "win32"
        ? realSrc.toLowerCase() === realDst.toLowerCase()
        : realSrc === realDst;
    if (sameReal) {
      throw new Error("Refusing to overwrite source file with mirror output");
    }
  }

  const content = fs.readFileSync(resolved, "utf8");
  const ext = path.extname(resolved).toLowerCase();

  if (!content.trim()) {
    writeFileAtomicSync(mirrorPath, content);
    return { status: "empty", sourcePath: resolved, mirrorPath, reusedSections: 0, translatedSections: 0 };
  }

  if (!force && cjkRatio(content) >= 0.35) {
    return { status: "skipped-already-cjk", sourcePath: resolved, mirrorPath, reusedSections: 0, translatedSections: 0 };
  }

  const sourceHash = sha256(content);
  const sourceKey = sha256(resolved);
  const mirrorPathHash = sha256(mirrorPath);
  const manifest = loadMirrorManifest();
  const prev = manifest[sourceKey] || manifest[resolved];

  const sameMirrorDest =
    prev && (prev.mirrorPathHash === mirrorPathHash || prev.mirrorPath === mirrorPath);
  if (!force && prev && prev.sourceHash === sourceHash && sameMirrorDest && fs.existsSync(mirrorPath)) {
    const existingDiskHash = sha256(fs.readFileSync(mirrorPath, "utf8"));
    if (!prev.mirrorHash || prev.mirrorHash === existingDiskHash) {
      delete manifest[resolved];
      manifest[sourceKey] = {
        ...prev,
        mirrorPathHash,
        updatedAt: Date.now(),
      };
      delete manifest[sourceKey].mirrorPath;
      saveMirrorManifest(manifest, cfg.mirrorMaxEntries, cfg.stateRetentionDays);
      return { status: "up-to-date", sourcePath: resolved, mirrorPath, reusedSections: 0, translatedSections: 0 };
    }
  }

  const sections = ext === ".md" ? splitMarkdownSections(content) : [content];
  const sectionHashes = sections.map((s) => sha256(s));

  let prevTranslatedSections = null;
  if (
    !force &&
    ext === ".md" &&
    prev &&
    Array.isArray(prev.sectionHashes) &&
    sameMirrorDest &&
    fs.existsSync(mirrorPath)
  ) {
    const existingBody = stripMetaFooter(fs.readFileSync(mirrorPath, "utf8"));
    const existingSplit = splitMarkdownSections(existingBody);
    if (existingSplit.length === prev.sectionHashes.length) {
      prevTranslatedSections = new Map();
      for (let i = 0; i < prev.sectionHashes.length; i += 1) {
        prevTranslatedSections.set(prev.sectionHashes[i], existingSplit[i]);
      }
    }
  }

  let reusedSections = 0;
  let translatedSections = 0;
  let anyTruncated = false;
  const outSections = [];

  const docBudgetMs = Number(cfg.docTimeoutMs) || 40000;
  const docDeadlineAt = Date.now() + docBudgetMs;

  if (prevTranslatedSections && sections.length > 1) {
    for (let i = 0; i < sections.length; i += 1) {
      const h = sectionHashes[i];
      if (prevTranslatedSections.has(h)) {
        outSections.push(prevTranslatedSections.get(h));
        reusedSections += 1;
      } else {
        const remDocMs = docDeadlineAt - Date.now();
        if (remDocMs < 500) {
          throw new Error("Document mirror shared deadline exhausted across sections");
        }
        const res = await translateEnToZhDetailed(cfg, sections[i], {
          mode: "file",
          totalTimeoutMs: remDocMs,
        });
        if (res.truncated) anyTruncated = true;
        outSections.push(res.text.trimEnd());
        translatedSections += 1;
      }
    }
  } else {
    const res = await translateEnToZhDetailed(cfg, content, {
      mode: "file",
      totalTimeoutMs: docBudgetMs,
    });
    if (res.truncated) anyTruncated = true;
    outSections.push(res.text.trimEnd());
    translatedSections = sections.length;
  }

  const coverage = anyTruncated ? "partial" : "full";
  const finalBody = appendMetaFooter(outSections.join("\n\n"), ext, {
    sourceHash,
    coverage,
    storageMode: cfg.mirrorStorageMode,
  });

  if (fs.lstatSync(mirrorPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("Refusing to write mirror through symbolic link");
  }
  writeFileAtomicSync(mirrorPath, finalBody);

  delete manifest[resolved];
  manifest[sourceKey] = {
    sourceHash,
    mirrorPathHash,
    mirrorHash: sha256(finalBody),
    sectionHashes,
    storageMode: cfg.mirrorStorageMode,
    coverage,
    updatedAt: Date.now(),
  };
  saveMirrorManifest(manifest, cfg.mirrorMaxEntries, cfg.stateRetentionDays);
  logDebug(
    cfg,
    "mirror-updated",
    `pathHash=${sourceKey.slice(0, 12)} (reused=${reusedSections}, translated=${translatedSections}, coverage=${coverage})`
  );

  return {
    status: "updated",
    sourcePath: resolved,
    mirrorPath,
    reusedSections,
    translatedSections,
    coverage,
  };
}

/**
 * Recursively walks a directory to audit or reconcile mirrors
 * (catches shell-created files missed by PostToolUse).
 */
export function scanMirrorStatus(cfg, rootDir) {
  const root = path.resolve(rootDir);
  const manifest = loadMirrorManifest();
  const report = [];

  function walk(dir) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (cfg.mirrorExcludeDirs.includes(ent.name.toLowerCase())) continue;
        walk(full);
        continue;
      }
      if (!ent.isFile()) continue;
      if (!isEligibleForMirror(cfg, full)) continue;

      const content = fs.readFileSync(full, "utf8");
      if (!content.trim() || cjkRatio(content) >= 0.35) continue;

      const sourceHash = sha256(content);
      const sourceKey = sha256(full);
      const mirrorPath = deriveMirrorPath(cfg, full);
      const mirrorPathHash = sha256(mirrorPath);
      const exists = fs.existsSync(mirrorPath);
      const entry = manifest[sourceKey] || manifest[full];

      let state = "missing";
      if (exists) {
        const mirrorText = fs.readFileSync(mirrorPath, "utf8");
        const metaMatch = mirrorText.match(META_COMMENT_RE);
        const footerHasHash = metaMatch && metaMatch[1].includes(`sourceHash=${sourceHash.slice(0, 12)}`);
        const sameMirror =
          entry && (entry.mirrorPathHash === mirrorPathHash || entry.mirrorPath === mirrorPath);
        if (entry && entry.sourceHash === sourceHash && sameMirror) {
          state = "up-to-date";
        } else if (footerHasHash) {
          state = "up-to-date";
        } else {
          state = "stale";
        }
      }

      report.push({ sourcePath: full, mirrorPath, state, sourceHash: sourceHash.slice(0, 12) });
    }
  }

  walk(root);
  return report;
}

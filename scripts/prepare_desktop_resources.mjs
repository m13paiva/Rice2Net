#!/usr/bin/env node
/**
 * prepare_desktop_resources.mjs
 *
 * Stages the bundled installer SQLite packs from `desktop_data/` into
 * `src-tauri/resources/` (gitignored) for Tauri bundling:
 *   - rice_metadata.db    (65.6 MB — core genes, aliases & pre-propagated ORA)
 *   - rice_motifs.db.gz   (193.4 MB — motifs + PWMs + 11.58M binds; auto-extracted on 1st launch)
 *   - packs-manifest.json (checksums, sizes, schema_version & optional pack metadata)
 *
 * `rice_coexpression.db.gz` is intentionally NOT bundled here; it is distributed as
 * the optional extra pack (downloaded in-app or imported offline from file).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const srcDir = path.join(repoRoot, "desktop_data");
const dstDir = path.join(repoRoot, "src-tauri", "resources");

const BUNDLED_RESOURCES = [
  "rice_metadata.db",
  "rice_motifs.db.gz",
  "packs-manifest.json",
];

fs.mkdirSync(dstDir, { recursive: true });

let totalBytes = 0;
for (const filename of BUNDLED_RESOURCES) {
  const src = path.join(srcDir, filename);
  const dst = path.join(dstDir, filename);
  if (!fs.existsSync(src)) {
    throw new Error(
      `Missing bundled desktop resource: ${src}\n` +
        `Run tools/export_neo4j_to_sqlite.py first to generate Schema v2.0.0 packs.`
    );
  }

  const srcStat = fs.statSync(src);
  let needsLinkOrCopy = true;
  if (fs.existsSync(dst)) {
    const dstStat = fs.statSync(dst);
    if (dstStat.ino === srcStat.ino && dstStat.dev === srcStat.dev) {
      needsLinkOrCopy = false;
    } else if (dstStat.size === srcStat.size && dstStat.mtimeMs === srcStat.mtimeMs) {
      needsLinkOrCopy = false;
    } else {
      fs.unlinkSync(dst);
    }
  }

  if (needsLinkOrCopy) {
    try {
      fs.linkSync(src, dst);
    } catch {
      fs.copyFileSync(src, dst);
    }
  }
  totalBytes += srcStat.size;
}

const mb = (totalBytes / (1024 * 1024)).toFixed(2);
console.log(
  `[desktop:stage-resources] Staged ${BUNDLED_RESOURCES.join(", ")} into src-tauri/resources/ (${mb} MB)`
);

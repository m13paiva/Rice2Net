#!/usr/bin/env node
/**
 * prepare_desktop_frontend.mjs
 *
 * Stages strictly the runtime web frontend assets into `desktop_dist/` for Tauri v2's
 * `frontendDist` so server code, desktop_data/ (1+ GB), layout_out/, tools/, and
 * node_modules/ are never embedded in the desktop binary.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const outDir = path.join(repoRoot, "desktop_dist");

const ROOT_FILES = [
  "index.html",
  "homepage.html",
  "style.css",
  "homepage_styles.css",
];

const VENDOR_FILES = [
  "vendor/d3.v7.min.js",
  "vendor/infomap.umd.js",
];

const FIGURE_FILES = [
  "figures/dataset_comp.png",
  "figures/db_structure.svg",
  "figures/fct_logo.png",
  "figures/fct_nova_logo.png",
  "figures/gplants_logo.png",
  "figures/itqb_logo.png",
  "figures/network.png",
  "figures/rice2net_icon.png",
  "figures/rice2net_logo_dark.png",
  "figures/rice2net_logo_light.png",
  "figures/sat_auroc.png",
  "figures/violin_half.png",
];

// Bundled sample subnetwork (1,223 genes, 35,037 edges) for immediate offline exploration
// even before downloading the optional 1.55M-edge reference coexpression pack.
const SAMPLE_FILES = [
  "demo_data/network.json",
];

function copyFileClean(relPath) {
  const src = path.join(repoRoot, relPath);
  const dst = path.join(outDir, relPath);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required frontend asset: ${relPath}`);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function copyDirJs(relDir) {
  const srcDir = path.join(repoRoot, relDir);
  const dstDir = path.join(outDir, relDir);
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirJs(path.join(relDir, entry.name));
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

function dirSizeBytes(dirPath) {
  let total = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const p = path.join(dirPath, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(p);
    else if (entry.isFile()) total += fs.statSync(p).size;
  }
  return total;
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

for (const f of ROOT_FILES) copyFileClean(f);
for (const f of VENDOR_FILES) copyFileClean(f);
for (const f of FIGURE_FILES) copyFileClean(f);
for (const f of SAMPLE_FILES) copyFileClean(f);
copyDirJs("app");

// Downscale oversized staged raster figures in desktop_dist/ so WebKitGTK / WKWebView / WebView2
// decodes & scrolls the homepage at 60 FPS (without touching original high-res figures/ in git).
const pyOptimizeScript = `
import os, sys
try:
    from PIL import Image
except Exception:
    sys.exit(0)

out_dir = sys.argv[1]
targets = [
    ("figures/network.png", 1400, 1400),
    ("figures/dataset_comp.png", 1400, 1400),
    ("figures/gplants_logo.png", 480, 240),
]
for rel, max_w, max_h in targets:
    p = os.path.join(out_dir, rel)
    if not os.path.isfile(p):
        continue
    with Image.open(p) as im:
        w, h = im.size
        if w <= max_w and h <= max_h:
            continue
        im = im.copy()
        im.thumbnail((max_w, max_h), Image.Resampling.LANCZOS)
        im.save(p, format="PNG", optimize=True)
        print(f"[desktop:stage] Optimized {rel}: {w}x{h} -> {im.size[0]}x{im.size[1]} ({os.path.getsize(p)/1024:.0f} KB)")
`;
for (const pyBin of ["python3", "python"]) {
  const pyRes = spawnSync(pyBin, ["-c", pyOptimizeScript, outDir], {
    encoding: "utf8",
  });
  if (pyRes.status === 0 && pyRes.stdout) {
    process.stdout.write(pyRes.stdout);
    break;
  }
}

const mb = (dirSizeBytes(outDir) / (1024 * 1024)).toFixed(2);
console.log(`[desktop:stage] Staged frontend assets into desktop_dist/ (${mb} MB)`);

/**
 * globals.js - Global State & Configuration Registry
 * 
 * Central registry for application state, theme palettes, visual specifications,
 * random number generation, visibility state, and global utility helpers.
 */

// Seeded random number generator for reproducible force layout simulations
let _seed = 42;
const API_BASE = "http://localhost:3000";
window.API_BASE = API_BASE;
function mulberry32(a) {
  return function () {
    var t = (a += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
let rng = mulberry32(_seed);
function random() {
  return rng();
}

/** Global Application Theme & Performance Limits */
let THEME =
  (typeof window !== "undefined" && window.__INITIAL_THEME__) ||
  (typeof window !== "undefined" && typeof window.detectSystemTheme === "function"
    ? window.detectSystemTheme()
    : "dark");
if (typeof window !== "undefined" && typeof window.applyThemeClasses === "function") {
  window.applyThemeClasses(THEME);
}
const PERFORMANCE_LIMIT = 5000;
const PERFORMANCE_LIMIT_EDGES = 40000;

/** Canvas Interaction Mode & Selection State */
let CURRENT_MODE = "pan";
let SELECTED_NODE = null;
let HOVERED_EDGE = null;

/** Primary Raw Network Topology Storage */
let RAW_DATA = { nodes: [], links: [], adjacency: new Map() };
window.HAS_LOADED_NETWORK = false;
window.IS_GLOBAL_LOADED = false;
window.NETWORK_META = null;
window.__NODE_NEIGHBOR_COUNT_CACHE__ = new Map();

/** Functional Cluster Annotations State (populated on global init, Community Discovery, or import) */
window.CLUSTERS_ENABLED = true;
let CLUSTER_STATE = {
  data: new Map(),      // Map<geneId, clusterId>
  active: new Set(),    // Set<clusterId>
  legend: [],           // Array<{ id, name, color, count, genes, terms, topTerm, customColor }>
  byId: new Map(),      // Map<clusterId, clusterObj>
  isAvailable: false,
  source: null,         // "db" | "discovered" | "imported" | null
  lastStats: null,
};

/** Promoter-Binding Motif (Regulation) Analysis State */
window.REGULATION_STATE = {
  isAvailable: false,
  sources: [],
  edgeCount: 0,
};

/**
 * Global Legend Visibility Toggles State
 * Tracks visibility levels for node types, target selections, rogue nodes,
 * coexpression edges, and regulation edges.
 */
let VISIBILITY_STATE = {
  TF: true,
  PredictedTF: true,
  PredictedTR: true,
  AnnotatedGene: true,
  Gene: true,
  Target: true,
  Rogue: false,
  EdgeCoexp: 2,
  EdgeBoth: 0,
  EdgeReg: 0,
};
window.VISIBILITY_STATE = VISIBILITY_STATE;

let HAS_LOADED_REGULATES = false;

/**
 * Checks whether regulation edge rendering mode is currently active.
 * @returns {boolean} True if regulation edges are visible.
 */
window.isRegulationActive = function () {
  return (VISIBILITY_STATE.EdgeBoth ?? 0) > 0;
};

/**
 * Determines whether a given network edge should be visible based on active legend toggles.
 * @param {Object} l - Edge link object.
 * @returns {boolean} True if the edge is visible.
 */
window.isEdgeVisible = function (l) {
  const hasInt = l.has_interacts !== false;
  const hasReg = !!(l.has_regulates && (Array.isArray(l.directions) ? l.directions.length > 0 : true));
  const isRegActive = window.isRegulationActive();

  if (isRegActive && hasReg) return true;
  if (hasInt) return (VISIBILITY_STATE.EdgeCoexp ?? 2) > 0;
  if (hasReg) return (VISIBILITY_STATE.EdgeReg ?? 0) > 0;
  return false;
};

/**
 * Returns the currently active gene ID export format ("MSU" or "RAP").
 * @returns {string} ID mode string.
 */
window.getExportIdMode = function () {
  const checkbox = document.getElementById("export-id-mode");
  return checkbox && checkbox.checked ? "MSU" : "RAP";
};

document.addEventListener("DOMContentLoaded", () => {
  const checkbox = document.getElementById("export-id-mode");
  const label = document.getElementById("export-id-mode-label");
  if (checkbox && label) {
    checkbox.addEventListener("change", (e) => {
      label.innerText = e.target.checked ? "MSU IDs" : "RAP IDs";
    });
  }
});

/**
 * Resolves the appropriate node identifier based on the user's export ID setting.
 * @param {Object} node - Node object.
 * @returns {string} Formatted node ID.
 */
window.getExportNodeId = function (node) {
  if (!node) return "";
  const mode = window.getExportIdMode();
  const normalize = (value, isMsu = false) => {
    if (value === undefined || value === null) return "";
    const first = String(value)
      .split(",")
      .map((s) => s.trim())
      .find(Boolean);
    if (
      !first ||
      first.toLowerCase() === "none" ||
      first.toLowerCase() === "null"
    )
      return "";
    return isMsu ? first.replace(/\.\d+$/, "") : first;
  };

  const rap =
    normalize(node.id) ||
    normalize(node.metadata?.RAP_ID) ||
    normalize(node.metadata?.["RAP ID"]);
  const msu =
    normalize(node.msu_id, true) ||
    normalize(node.metadata?.MSU_ID, true) ||
    normalize(node.metadata?.["MSU ID"], true);

  if (mode === "MSU") return msu || rap || String(node.id || "");
  else return rap || msu || String(node.id || "");
};

/** Dynamic Z-Score Filter Threshold State (slider hidden when network has no z_score values) */
const DEFAULT_ZSCORE_THRESHOLD = 1;
let ZSCORE_STATE = {
  enabled: false,
  min: 0,
  max: 1,
  defaultThreshold: DEFAULT_ZSCORE_THRESHOLD,
  threshold: DEFAULT_ZSCORE_THRESHOLD,
};
window.DEFAULT_ZSCORE_THRESHOLD = DEFAULT_ZSCORE_THRESHOLD;
window.ZSCORE_STATE = ZSCORE_STATE;

const PARAMS = new URLSearchParams(window.location.search);

/** Default cluster definitions for functional module annotations */
let clusterFiles = [
  "A - response to external biotic stimulus.txt",
  "B - photosynthesis.txt",
  "C - translation.txt",
  "D - transcription.txt",
  "E - response to stress.txt",
  "F - stress signalling.txt",
  "G - transmembrane transport.txt",
  "H - protein folding.txt",
  "I - cell wall biogenisis, cytoskeleton organization, mitosis.txt",
  "J - cell cycle.txt",
  "K - RNA modification.txt",
  "M - electron transport chain, ribossome.txt",
];
let clusterNames = clusterFiles.map((f) => f.replace(/\.txt$/i, ""));

/**
 * Updates the active cluster file registry.
 * @param {Array<string>} fileList - List of cluster filenames.
 */
window.processClusterDirectory = function (fileList) {
  if (!Array.isArray(fileList)) return;

  clusterFiles = fileList.filter((f) => f.toLowerCase().endsWith(".txt"));
  clusterNames = clusterFiles.map((f) => f.replace(/\.txt$/i, ""));

  if (typeof CONFIG !== "undefined" && CONFIG.files) {
    CONFIG.files.clusters = clusterFiles;
  }
};

/** Dark Theme Color Palette Definition (high-contrast on #1a1a1a) */
const DARK_PALETTE = {
  EdgeRGB: "225, 232, 242",
  Transparent: "rgba(0,0,0,0)",
  TF: "#FF3B30",
  Predicted: "#FFD60A",
  Green: "#32CD32",
  Gene: "#00FFFF",
  AnnotatedGene: "#3B9EFF",
  Clusters: [
    "#FF453A", // Vibrant Red
    "#2EE86C", // Neon Green
    "#3B9EFF", // Bright Blue
    "#FFD60A", // Gold/Yellow
    "#FF4FD8", // Bright Magenta
    "#00E5FF", // Cyan
    "#FF9F0A", // Vivid Orange
    "#BF5AF2", // Bright Purple
    "#A8E61D", // Chartreuse
    "#FF69B4", // Hot Pink
    "#00FA9A", // Spring Green
    "#B8A9F5", // Soft Periwinkle
  ],
};

/** Light Theme Color Palette Definition (WCAG >= 4.2:1 contrast on #ffffff) */
const LIGHT_PALETTE = {
  EdgeRGB: "95, 105, 120",
  Transparent: "rgba(0,0,0,0)",
  TF: "#C62828",
  Predicted: "#B4690E",
  Green: "#15803D",
  Gene: "#00796B",
  AnnotatedGene: "#1D4ED8",
  Clusters: [
    "#C81E3A", // Crimson Red (matches Dark #1 Red)
    "#1B7F3A", // Forest Emerald (matches Dark #2 Green)
    "#1D4ED8", // Royal Blue (matches Dark #3 Blue)
    "#9A6700", // Deep Ochre (matches Dark #4 Gold)
    "#B81D8C", // Deep Magenta (matches Dark #5 Magenta)
    "#0369A1", // Ocean Cyan (matches Dark #6 Cyan)
    "#C2410C", // Burnt Orange (matches Dark #7 Orange)
    "#7E22CE", // Deep Purple (matches Dark #8 Purple)
    "#4D7C0F", // Olive Green (matches Dark #9 Chartreuse)
    "#BE185D", // Raspberry Pink (matches Dark #10 Hot Pink)
    "#0F766E", // Deep Teal (matches Dark #11 Spring Green)
    "#4338CA", // Indigo (matches Dark #12 Periwinkle)
  ],
};

/**
 * Adapts an arbitrary hex color to guarantee strong visual contrast against
 * either the dark canvas (#1a1a1a) or light canvas (#ffffff), preserving its hue.
 * @param {string} hexColor - Input color (#RGB or #RRGGBB).
 * @param {"dark"|"light"} [theme=THEME] - Target canvas theme.
 * @returns {string} Adapted #RRGGBB hex color.
 */
window.adaptColorForTheme = function (hexColor, theme = THEME) {
  if (!hexColor || typeof hexColor !== "string") return hexColor;
  const cleaned = hexColor.trim();
  let hex = cleaned.startsWith("#") ? cleaned.slice(1) : cleaned;
  if (hex.length === 3) {
    hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
  }
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return cleaned;

  const r0 = parseInt(hex.slice(0, 2), 16);
  const g0 = parseInt(hex.slice(2, 4), 16);
  const b0 = parseInt(hex.slice(4, 6), 16);

  const relLuminance = (r, g, b) => {
    const toLin = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
  };

  const rgbToHsl = (r, g, b) => {
    r /= 255;
    g /= 255;
    b /= 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    let h = 0;
    let s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      switch (max) {
        case r:
          h = (g - b) / d + (g < b ? 6 : 0);
          break;
        case g:
          h = (b - r) / d + 2;
          break;
        case b:
          h = (r - g) / d + 4;
          break;
      }
      h /= 6;
    }
    return [h * 360, s, l];
  };

  const hslToRgb = (h, s, l) => {
    const k = (n) => (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n) =>
      l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return [
      Math.round(f(0) * 255),
      Math.round(f(8) * 255),
      Math.round(f(4) * 255),
    ];
  };

  const toHexStr = (r, g, b) =>
    "#" +
    [r, g, b]
      .map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase();

  const curL = relLuminance(r0, g0, b0);

  if (theme === "light") {
    // Ensure WCAG relative luminance <= 0.20 (contrast >= 4.2:1 on #ffffff)
    const maxLightLum = 0.2;
    if (curL <= maxLightLum) return "#" + hex.toUpperCase();
    const [h, s0, l0] = rgbToHsl(r0, g0, b0);
    const s = s0 > 0.15 ? Math.min(1, Math.max(s0, 0.72)) : s0;
    let lo = 0.05;
    let hi = l0;
    let bestRgb = [r0, g0, b0];
    for (let i = 0; i < 18; i++) {
      const mid = (lo + hi) / 2;
      const rgb = hslToRgb(h, s, mid);
      const lum = relLuminance(rgb[0], rgb[1], rgb[2]);
      if (lum > maxLightLum) {
        hi = mid;
      } else {
        bestRgb = rgb;
        lo = mid;
      }
    }
    return toHexStr(bestRgb[0], bestRgb[1], bestRgb[2]);
  }

  // Dark canvas (#1a1a1a): ensure relative luminance >= 0.20 (contrast >= 4.15:1)
  const minDarkLum = 0.2;
  if (curL >= minDarkLum) return "#" + hex.toUpperCase();
  const [h, s0, l0] = rgbToHsl(r0, g0, b0);
  const s = s0 > 0.12 ? Math.min(0.92, Math.max(s0, 0.58)) : s0;
  let lo = l0;
  let hi = 0.88;
  let bestRgb = [r0, g0, b0];
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2;
    const rgb = hslToRgb(h, s, mid);
    const lum = relLuminance(rgb[0], rgb[1], rgb[2]);
    if (lum < minDarkLum) {
      lo = mid;
    } else {
      bestRgb = rgb;
      hi = mid;
    }
  }
  return toHexStr(bestRgb[0], bestRgb[1], bestRgb[2]);
};

/**
 * Resolves a cluster's active display hex color for the requested theme.
 * @param {Object|null} cluster - Cluster entry object.
 * @param {number} [index=0] - Cluster index fallback.
 * @param {"dark"|"light"} [theme=THEME] - Target theme.
 * @returns {string} Hex color string (#RRGGBB).
 */
window.resolveClusterColorForTheme = function (cluster, index = 0, theme = THEME) {
  const palette = (theme === "light" ? LIGHT_PALETTE : DARK_PALETTE).Clusters;
  if (cluster && cluster.userPickedColor && cluster.baseColor) {
    if (cluster.pickedInTheme === theme) return cluster.baseColor;
    return window.adaptColorForTheme(cluster.baseColor, theme);
  }
  if (cluster && cluster.baseColor) {
    return window.adaptColorForTheme(cluster.baseColor, theme);
  }
  if (index < palette.length) {
    return palette[index];
  }
  const hue = Math.round(((index * 137.508) + 25) % 360);
  const s = 0.78;
  const l = theme === "light" ? 0.36 : 0.58;
  const k = (n) => (n + hue / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const hx = (x) => Math.round(x * 255).toString(16).padStart(2, "0");
  return window.adaptColorForTheme(`#${hx(f(0))}${hx(f(8))}${hx(f(4))}`.toUpperCase(), theme);
};

/** Master Application Visual & Physics Configuration */
const CONFIG = {
  files: {
    json: "main_network.json",
    edges: PARAMS.get("edges") || "edges.tsv",
    metadata: PARAMS.get("meta") || "metadata.json",
    green: PARAMS.get("green") || "green_list.tsv",
    clusterDir: "clusters/",
    clusters: clusterFiles,
  },
  visuals: {
    baseSize: parseFloat(PARAMS.get("baseSize")) || 2,
    sizeMult: parseFloat(PARAMS.get("sizeMult")) || 2.5,
    edgeWidth: parseFloat(PARAMS.get("edgeWidth")) || 0.3,
    edgeAlpha: 0.5,
    rogueOpacity: 0.2,
    colors: THEME === "light" ? { ...LIGHT_PALETTE } : { ...DARK_PALETTE },
  },
  physics: {
    repulsion: 300,
    linkDist: 5,
    collision: 0.8,
    radial: 0.1,
    initialTicks: 400,
  },
};

/**
 * Checks whether a given node type string represents a transcription factor or related regulator.
 * @param {string} type - Node type string.
 * @returns {boolean} True if type is TF-like.
 */
window.isTfLikeType = function (type) {
  const t = String(type || "")
    .trim()
    .toLowerCase();
  return (
    t === "tf" ||
    t === "transcription factor" ||
    t === "predicted tf" ||
    t === "predicted tr"
  );
};

/**
 * Returns visual rendering specifications (shape, color, label, visibility key) for a node type.
 * @param {string} type - Node type identifier.
 * @returns {Object} Visual specification object.
 */
window.getTypeVisualSpec = function (type) {
  const t = String(type || "Gene")
    .trim()
    .toLowerCase();

  if (t === "tf" || t === "transcription factor") {
    return {
      label: "Transcription Factor",
      shape: "diamond",
      color: CONFIG.visuals.colors.TF,
      hollow: false,
      dashed: false,
      visibilityKey: "TF",
    };
  } else if (t === "predicted tf") {
    return {
      label: "Predicted TF",
      shape: "diamond",
      color: CONFIG.visuals.colors.Predicted,
      hollow: false,
      dashed: false,
      visibilityKey: "PredictedTF",
    };
  } else if (t === "predicted tr") {
    return {
      label: "Predicted TR",
      shape: "diamond",
      color: CONFIG.visuals.colors.Predicted,
      hollow: true,
      dashed: false,
      visibilityKey: "PredictedTR",
    };
  } else if (t === "annotated gene") {
    return {
      label: "Annotated Gene",
      shape: "circle",
      color: CONFIG.visuals.colors.AnnotatedGene,
      hollow: true,
      dashed: false,
      visibilityKey: "AnnotatedGene",
    };
  }

  return {
    label: "Gene",
    shape: "circle",
    color: CONFIG.visuals.colors.Gene,
    hollow: true,
    dashed: false,
    visibilityKey: "Gene",
  };
};

/**
 * Applies type-specific styling properties (colors, shapes, outlines) directly to a node object.
 * @param {Object} node - Target node object.
 * @param {string|null} colorOverride - Optional color override.
 * @param {string|null} labelOverride - Optional label override.
 */
window.applyNodeTypeStyling = function (
  node,
  colorOverride = null,
  labelOverride = null,
) {
  const spec = window.getTypeVisualSpec(node.originalType || "Gene");
  const color = colorOverride || spec.color;
  node.shape = spec.shape;
  node.typeLabel = labelOverride || spec.label;
  node.hollow = !!spec.hollow;
  node.dashed = !!spec.dashed;
  node.fillColor = spec.hollow ? CONFIG.visuals.colors.Transparent : color;
  node.strokeColor = color;
  node.color = color;
};

/**
 * Checks whether a given node type is visible based on VISIBILITY_STATE.
 * @param {string} type - Node type string.
 * @returns {boolean} True if visible.
 */
window.isTypeVisible = function (type) {
  const spec = window.getTypeVisualSpec(type);
  return !!VISIBILITY_STATE[spec.visibilityKey];
};

// Initialize UI control inputs with default configuration settings
document.getElementById("viz-base-size").value = CONFIG.visuals.baseSize;
document.getElementById("viz-size-mult").value = CONFIG.visuals.sizeMult;
document.getElementById("viz-edge-width").value = CONFIG.visuals.edgeWidth;
document.getElementById("viz-edge-alpha").value = CONFIG.visuals.edgeAlpha;
document.getElementById("phys-repulsion").value = CONFIG.physics.repulsion;
document.getElementById("phys-link-dist").value = CONFIG.physics.linkDist;
document.getElementById("phys-collision").value = CONFIG.physics.collision;
document.getElementById("phys-radial").value = CONFIG.physics.radial;

/** Global Simulation and Graph State Variables */
let simulation,
  isInteracting = false;
let nodes = [],
  links = [],
  quadtree;
let transform = d3.zoomIdentity;
let ticksDone = 0;
const totalTicks = CONFIG.physics.initialTicks;
const ticksPerFrame = 25;
let debounceTimer = null;
let highlightDebounce = null;

/**
 * Determines whether the current graph exceeds performance threshold limits.
 * @returns {boolean} True if the network is considered heavy.
 */
window.isHeavyGraph = function () {
  return (
    nodes.length > PERFORMANCE_LIMIT || links.length > PERFORMANCE_LIMIT_EDGES
  );
};

/** Canvas Initialization & Resize Handling */
const canvas = document.getElementById("network-canvas");
const ctx = canvas.getContext("2d", { alpha: false }) || canvas.getContext("2d");
let width, height;

let _drawRafId = null;
window.scheduleDraw = function () {
  if (_drawRafId !== null) return;
  _drawRafId = requestAnimationFrame(() => {
    _drawRafId = null;
    if (typeof window.draw === "function") window.draw();
  });
};

function resize() {
  width = window.innerWidth;
  height = window.innerHeight;
  canvas.width = width;
  canvas.height = height;
  if (typeof window.scheduleDraw === "function") window.scheduleDraw();
  else if (typeof window.draw === "function") requestAnimationFrame(window.draw);
}
window.addEventListener("resize", resize);
resize();

window.__APP_CORE__ = window.__APP_CORE__ || {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

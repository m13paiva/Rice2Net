/**
 * analyze.js - Community Discovery (Infomap + ORA), ORA Report Modal,
 * and Promoter-Binding Motifs Controller
 *
 * Orchestrates:
 *  - Running Infomap community detection + Hypergeometric ORA (BH-FDR) on visible graph
 *  - Running ORA-only re-analysis on imported networks with saved cluster metadata
 *  - Interactive cluster management (rename, recolor, delete, clear, TSV export)
 *  - ORA report modal with horizontal Fold bar charts and lazy gene-overlap expansion
 *  - Promoter-Binding Motifs source-filtered regulation discovery & legend visibility
 */

(function () {
  let activeOraClusterId = null;
  let activeOraSourceFilter = "ALL";
  let isOraModalOpen = false;
  let lastCustomBackground = [];
  let lastGlobalBackground = [];
  let lastGlobalZScoreThreshold = null;
  let lastVisibleBackgroundNodes = [];
  let oraGenesPopupState = null; // { title, subtitle, filenameBase, items, filterText, notice }
  let isInspectingGeneFromPopup = false;

  // Multi-parameter ORA sort chain (primary -> secondary -> tertiary)
  const ORA_SORT_FIELDS = [
    { key: "pAdj", label: "Adj. p (FDR)", defaultDir: "asc" },
    { key: "pValue", label: "p-value", defaultDir: "asc" },
    { key: "foldEnrichment", label: "Fold", defaultDir: "desc" },
    { key: "overlap", label: "Overlap (k)", defaultDir: "desc" },
    { key: "termSize", label: "Term Size (M)", defaultDir: "asc" },
    { key: "source", label: "Source", defaultDir: "asc" },
    { key: "termId", label: "Term ID", defaultDir: "asc" },
    { key: "name", label: "Description", defaultDir: "asc" },
  ];

  let oraSortCriteria = [
    { key: "pAdj", dir: "asc" },
    { key: "foldEnrichment", dir: "desc" },
    { key: "overlap", dir: "desc" },
  ];

  function getSortFieldDefaultDir(key) {
    const f = ORA_SORT_FIELDS.find((x) => x.key === key);
    return f ? f.defaultDir : "asc";
  }

  function compareOraTerms(a, b) {
    for (let i = 0; i < oraSortCriteria.length; i++) {
      const crit = oraSortCriteria[i];
      if (!crit || !crit.key || crit.key === "none") continue;
      const mult = crit.dir === "desc" ? -1 : 1;
      const k = crit.key;
      const va = a ? a[k] : null;
      const vb = b ? b[k] : null;

      let cmp = 0;
      if (k === "source" || k === "termId" || k === "name") {
        cmp = String(va || "").localeCompare(String(vb || ""), undefined, {
          numeric: true,
          sensitivity: "base",
        });
      } else {
        const na = Number(va);
        const nb = Number(vb);
        const fa = Number.isFinite(na) ? na : 0;
        const fb = Number.isFinite(nb) ? nb : 0;
        cmp = fa < fb ? -1 : fa > fb ? 1 : 0;
      }

      if (cmp !== 0) return cmp * mult;
    }
    return 0;
  }

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function hslToHex(h, s, l) {
    s /= 100;
    l /= 100;
    const k = (n) => (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n) =>
      l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    const toHex = (x) =>
      Math.round(x * 255)
        .toString(16)
        .padStart(2, "0");
    return `#${toHex(f(0))}${toHex(f(8))}${toHex(f(4))}`.toUpperCase();
  }

  function pickClusterColor(index) {
    if (typeof window.resolveClusterColorForTheme === "function") {
      return window.resolveClusterColorForTheme(null, index, THEME);
    }
    const palette =
      (CONFIG &&
        CONFIG.visuals &&
        CONFIG.visuals.colors &&
        CONFIG.visuals.colors.Clusters) ||
      [];
    if (index < palette.length) return palette[index];
    const hue = Math.round(((index * 137.508) + 25) % 360);
    const light = THEME === "light" ? 36 : 58;
    return hslToHex(hue, 78, light);
  }

  /**
   * Maps a normalized fold ratio [0..1] to a continuous color scale:
   * light green near 0 -> warm yellow -> deep orange -> dark red at high fold.
   */
  function foldRatioToColor(ratio) {
    const t = Math.max(0, Math.min(1, Number(ratio) || 0));
    const stops = [
      { pos: 0.0, rgb: [168, 230, 163] },  // Light green (#A8E6A3)
      { pos: 0.35, rgb: [244, 211, 94] },  // Warm yellow (#F4D35E)
      { pos: 0.7, rgb: [224, 109, 43] },   // Orange-red (#E06D2B)
      { pos: 1.0, rgb: [139, 0, 0] },      // Dark red (#8B0000)
    ];

    for (let i = 0; i < stops.length - 1; i++) {
      const a = stops[i];
      const b = stops[i + 1];
      if (t >= a.pos && t <= b.pos) {
        const local = (t - a.pos) / (b.pos - a.pos || 1);
        const r = Math.round(a.rgb[0] + (b.rgb[0] - a.rgb[0]) * local);
        const g = Math.round(a.rgb[1] + (b.rgb[1] - a.rgb[1]) * local);
        const bl = Math.round(a.rgb[2] + (b.rgb[2] - a.rgb[2]) * local);
        return `rgb(${r}, ${g}, ${bl})`;
      }
    }
    return "rgb(139, 0, 0)";
  }

  function formatPValue(p) {
    if (p === null || p === undefined || !Number.isFinite(p)) return "-";
    if (p === 0) return "< 1e-300";
    if (p < 0.001) return p.toExponential(2);
    return p.toFixed(4);
  }

  function formatBackgroundLabel(bg) {
    if (!bg) return "";
    const modeLabel =
      bg.mode === "none"
        ? "All genes in rice genome"
        : bg.mode === "global"
        ? `Global network (${(bg.rawBackgroundSize || 0).toLocaleString()} genes)`
        : bg.mode === "custom"
        ? `Custom list (${(bg.rawBackgroundSize || 0).toLocaleString()} genes)`
        : `Visible network (${(bg.rawBackgroundSize || 0).toLocaleString()} genes)`;
    const scopeLabel = bg.annotatedOnly ? "annotated only" : "all genes";
    return `${modeLabel}, ${scopeLabel}`;
  }

  function getCurrentZScoreThresholdOrNull() {
    if (
      typeof ZSCORE_STATE !== "undefined" &&
      ZSCORE_STATE.enabled &&
      Number.isFinite(Number(ZSCORE_STATE.threshold))
    ) {
      return Number(ZSCORE_STATE.threshold);
    }
    return null;
  }

  function shouldUseServerGlobalBackground() {
    const mode = window.RICE2NET_API ? window.RICE2NET_API.getMode() : "http";
    const hasBackendGlobal =
      mode === "http" ||
      (mode === "tauri" && Boolean(window.NETWORK_META && window.NETWORK_META.coexpressionInstalled));
    return Boolean(!window.IS_IMPORTED_NETWORK && !window.IS_GLOBAL_LOADED && hasBackendGlobal);
  }

  /**
   * Returns all unique gene IDs connected in the global master network (RAW_DATA.links)
   * under the currently active Z-Score threshold.
   */
  function extractGlobalNetworkGenesAtCurrentZScore() {
    const masterLinks = (typeof RAW_DATA !== "undefined" && Array.isArray(RAW_DATA.links)) ? RAW_DATA.links : links;
    const zEnabled = typeof ZSCORE_STATE !== "undefined" && ZSCORE_STATE.enabled;
    const threshold = zEnabled ? ZSCORE_STATE.threshold : -Infinity;
    const geneSet = new Set();

    for (let i = 0; i < masterLinks.length; i++) {
      const l = masterLinks[i];
      if (!l) continue;
      if (zEnabled) {
        const zVal =
          l.z_score !== undefined && l.z_score !== null && l.z_score !== ""
            ? Number(l.z_score)
            : null;
        if (zVal === null || !Number.isFinite(zVal) || zVal < threshold) continue;
      }
      const sId = String(l.source?.id || l.source || "").trim();
      const tId = String(l.target?.id || l.target || "").trim();
      if (sId && !sId.startsWith("__dummy")) geneSet.add(sId);
      if (tId && !tId.startsWith("__dummy")) geneSet.add(tId);
    }
    return Array.from(geneSet);
  }

  window.onBackgroundModeChange = function (mode) {
    const wrap = document.getElementById("cd-bg-custom-wrap");
    if (!wrap) return;
    wrap.style.display = mode === "custom" ? "block" : "none";
  };

  window.loadBackgroundFile = function (input) {
    if (input && input.files && input.files[0]) {
      const reader = new FileReader();
      reader.onload = function (e) {
        const box = document.getElementById("cd-bg-input");
        if (box) box.value = e.target.result || "";
      };
      reader.readAsText(input.files[0]);
    }
  };

  /**
   * Extracts strictly the currently displayed (visible) nodes and visible edges from the graph.
   */
  function extractVisibleSubgraph() {
    const visibleNodes = [];
    const idToIdx = new Map();

    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n || n.isDummy || String(n.id).startsWith("__dummy")) continue;
      if (n.isRogue && !VISIBILITY_STATE.Rogue) continue;
      if (n.color === CONFIG.visuals.colors.Transparent) continue;
      const id = String(n.id);
      if (!idToIdx.has(id)) {
        idToIdx.set(id, visibleNodes.length);
        visibleNodes.push(id);
      }
    }

    const visibleEdges = [];
    for (let i = 0; i < links.length; i++) {
      const l = links[i];
      if (window.isEdgeVisible && !window.isEdgeVisible(l)) continue;
      const sId = String(l.source?.id || l.source);
      const tId = String(l.target?.id || l.target);
      const sIdx = idToIdx.get(sId);
      const tIdx = idToIdx.get(tId);
      if (sIdx === undefined || tIdx === undefined || sIdx === tIdx) continue;
      const rawW =
        l.weight !== undefined && l.weight !== null
          ? Number(l.weight)
          : l.value !== undefined && l.value !== null
          ? Number(l.value)
          : 1;
      visibleEdges.push([sIdx, tIdx, Number.isFinite(rawW) ? rawW : 1]);
    }

    return { visibleNodes, visibleEdges };
  }

  /**
   * Synchronizes the Analyze -> Community Discovery status summary card.
   */
  window.updateCommunityDiscoverySummary = function (customMessage = null, variant = "normal") {
    const panel = document.getElementById("cd-results-panel");
    const summaryEl = document.getElementById("cd-status-summary");
    if (!panel || !summaryEl) return;

    summaryEl.classList.remove("cd-status-empty", "cd-status-error");

    if (customMessage) {
      panel.style.display = "block";
      if (variant === "empty") summaryEl.classList.add("cd-status-empty");
      if (variant === "error") summaryEl.classList.add("cd-status-error");
      summaryEl.innerHTML = customMessage;
      const viewBtn = panel.querySelector(".btn-export");
      const clearBtn = panel.querySelector(".btn-clear");
      const hasClusters = CLUSTER_STATE.legend.length > 0;
      if (viewBtn) viewBtn.style.display = hasClusters ? "block" : "none";
      if (clearBtn) clearBtn.style.display = hasClusters ? "block" : "none";
      return;
    }

    if (!CLUSTER_STATE.source || CLUSTER_STATE.legend.length === 0) {
      panel.style.display = "none";
      return;
    }

    panel.style.display = "block";
    const stats = CLUSTER_STATE.lastStats || {};
    const kept = CLUSTER_STATE.legend.length;
    const totalMods = stats.totalModulesDetected ?? kept;
    const bgText = formatBackgroundLabel(stats.background);
    const pThr = stats.pvalThreshold ?? 0.05;
    const mt = stats.markovTime;

    const sourceTag =
      CLUSTER_STATE.source === "db"
        ? "Reference network clusters"
        : CLUSTER_STATE.source === "imported"
        ? "Imported clusters (ORA refreshed)"
        : `from ${totalMods} Infomap modules`;

    const mtPart = mt !== undefined && mt !== null ? `Markov time: ${escapeHtml(mt)} &middot; ` : "";

    summaryEl.innerHTML = `
      <div><strong>${kept}</strong> cluster${kept === 1 ? "" : "s"} active <span style="opacity:0.75;">(${escapeHtml(sourceTag)})</span></div>
      <div style="font-size:0.74rem; opacity:0.8; margin-top:4px;">
        ${mtPart}FDR &le; ${escapeHtml(pThr)}${bgText ? `<br/>${escapeHtml(bgText)}` : ""}
      </div>
    `;

    const viewBtn = panel.querySelector(".btn-export");
    const clearBtn = panel.querySelector(".btn-clear");
    if (viewBtn) viewBtn.style.display = "block";
    if (clearBtn) clearBtn.style.display = "block";
  };

  /**
   * Executes Community Discovery (Infomap + ORA) on the currently displayed visible graph.
   */
  window.runCommunityDiscoveryUI = async function () {
    const markovInput = document.getElementById("cd-markov-time");
    const bgModeSelect = document.getElementById("cd-bg-mode");
    const bgCustomInput = document.getElementById("cd-bg-input");
    const scopeAnnotatedRadio = document.getElementById("cd-scope-annotated");
    const pvalInput = document.getElementById("cd-pval-threshold");
    const runBtn = document.getElementById("cd-run-btn");

    const markovTime = parseFloat(markovInput ? markovInput.value : "1");
    const backgroundMode = bgModeSelect ? bgModeSelect.value : "global";
    const annotatedOnly = scopeAnnotatedRadio ? scopeAnnotatedRadio.checked : true;
    const pvalThreshold = parseFloat(pvalInput ? pvalInput.value : "0.05");

    if (!Number.isFinite(markovTime) || markovTime <= 0 || markovTime > 100) {
      window.updateCommunityDiscoverySummary(
        "Markov time must be a positive number (e.g. 1).",
        "error"
      );
      return;
    }

    if (!Number.isFinite(pvalThreshold) || pvalThreshold <= 0 || pvalThreshold > 1) {
      window.updateCommunityDiscoverySummary(
        "Adjusted p-value threshold must be between 0 and 1 (e.g. 0.05).",
        "error"
      );
      return;
    }

    let customBackground = [];
    let globalBackground = [];
    const currentZScoreThreshold = getCurrentZScoreThresholdOrNull();
    const useServerGlobalBg = backgroundMode === "global" && shouldUseServerGlobalBackground();

    if (backgroundMode === "custom") {
      const rawText = bgCustomInput ? bgCustomInput.value : "";
      customBackground = window.parseRawTargets
        ? window.parseRawTargets(rawText)
        : rawText
            .split(/[\r\n,\t\s]+/)
            .map((s) => s.trim())
            .filter(Boolean);
      if (customBackground.length === 0) {
        window.updateCommunityDiscoverySummary(
          "Please enter or import at least one gene in the Custom list background.",
          "error"
        );
        return;
      }
    } else if (backgroundMode === "global" && !useServerGlobalBg) {
      if (
        !window.IS_IMPORTED_NETWORK &&
        !window.IS_GLOBAL_LOADED &&
        window.RICE2NET_API &&
        typeof window.RICE2NET_API.getGlobalNetworkGenes === "function"
      ) {
        globalBackground = await window.RICE2NET_API.getGlobalNetworkGenes(currentZScoreThreshold);
      } else {
        globalBackground = extractGlobalNetworkGenesAtCurrentZScore();
      }
      if (globalBackground.length < 2) {
        window.updateCommunityDiscoverySummary(
          "No connected genes found in the global network at the current Z-Score threshold.",
          "error"
        );
        return;
      }
    }

    const { visibleNodes, visibleEdges } = extractVisibleSubgraph();
    if (visibleNodes.length < 2 || visibleEdges.length < 1) {
      window.updateCommunityDiscoverySummary(
        "At least 2 visible nodes and 1 visible edge are required to run Community Discovery.",
        "error"
      );
      return;
    }

    const loader = document.getElementById("loader");
    const loaderText = document.getElementById("loader-text");
    const progressBar = document.getElementById("progress-bar");

    if (runBtn) {
      runBtn.disabled = true;
      runBtn.textContent = "RUNNING...";
    }
    if (document.body && document.body.classList) {
      document.body.classList.add("is-loading");
    }
    if (loader) loader.style.display = "block";
    if (loaderText) {
      loaderText.innerText = `RUNNING COMMUNITY DISCOVERY & ORA (${visibleNodes.length.toLocaleString()} GENES)...`;
    }
    if (progressBar) progressBar.style.width = "45%";

    try {
      const response = await window.RICE2NET_API.runCommunityDiscovery({
        nodes: visibleNodes,
        edges: visibleEdges,
        markovTime,
        backgroundMode,
        customBackground,
        globalBackground,
        zScoreThreshold: useServerGlobalBg ? currentZScoreThreshold : null,
        annotatedOnly,
        pvalThreshold,
      });

      if (progressBar) progressBar.style.width = "100%";

      const discovered = Array.isArray(response.clusters) ? response.clusters : [];
      CLUSTER_STATE.data.clear();
      CLUSTER_STATE.active.clear();
      CLUSTER_STATE.legend = [];
      CLUSTER_STATE.byId.clear();
      CLUSTER_STATE.source = "discovered";
      CLUSTER_STATE.lastStats = response.stats || null;
      lastCustomBackground = backgroundMode === "custom" ? [...customBackground] : [];
      lastGlobalBackground = backgroundMode === "global" ? [...globalBackground] : [];
      lastGlobalZScoreThreshold = backgroundMode === "global" ? currentZScoreThreshold : null;
      lastVisibleBackgroundNodes = [...visibleNodes];

      discovered.forEach((c, idx) => {
        const id = String(c.id || `cd_${idx + 1}`);
        const color = pickClusterColor(idx);
        const clusterObj = {
          id,
          moduleId: c.moduleId,
          name: c.name || `Cluster ${idx + 1}`,
          color,
          baseColor: null,
          customColor: false,
          userPickedColor: false,
          pickedInTheme: null,
          count: Array.isArray(c.genes) ? c.genes.length : c.size || 0,
          genes: Array.isArray(c.genes) ? c.genes.map(String) : [],
          topTerm: c.topTerm || null,
          termsCount: c.termsCount || (Array.isArray(c.terms) ? c.terms.length : 0),
          terms: Array.isArray(c.terms) ? c.terms : [],
        };
        CLUSTER_STATE.legend.push(clusterObj);
        CLUSTER_STATE.byId.set(id, clusterObj);
        CLUSTER_STATE.active.add(id);
        clusterObj.genes.forEach((gid) => {
          CLUSTER_STATE.data.set(String(gid), id);
        });
      });

      window.CLUSTERS_ENABLED = discovered.length > 0;
      if (typeof window.updateClusterAvailability === "function") {
        window.updateClusterAvailability();
      }
      if (typeof window.reapplyColors === "function") {
        window.reapplyColors();
      }

      if (discovered.length > 0) {
        const legendClusters = document.getElementById("legend-clusters");
        const det = legendClusters ? legendClusters.querySelector("details") : null;
        if (det) det.setAttribute("open", "");
        window.updateCommunityDiscoverySummary();
      } else {
        const totalMods = response.stats?.totalModulesDetected ?? 0;
        window.updateCommunityDiscoverySummary(
          `No clusters passed the adjusted p-value threshold (&le; ${escapeHtml(
            pvalThreshold
          )}) out of ${totalMods} Infomap module${totalMods === 1 ? "" : "s"}. Try adjusting Markov time, background scope, or p-value threshold.`,
          "empty"
        );
      }
    } catch (err) {
      console.error("Community Discovery failed:", err);
      window.updateCommunityDiscoverySummary(
        escapeHtml(err.message || "Community Discovery failed."),
        "error"
      );
    } finally {
      if (runBtn) {
        runBtn.disabled = false;
        runBtn.textContent = "GO";
      }
      if (loader) loader.style.display = "none";
      if (document.body && document.body.classList) {
        document.body.classList.remove("is-loading");
      }
    }
  };

  /**
   * Loads clusters restored from an imported JSON or TSV file and runs ORA-only
   * re-analysis against the imported network using the saved adjusted p-value threshold.
   */
  window.loadImportedClustersAndRunOra = async function (clusterBundle) {
    if (!clusterBundle || !Array.isArray(clusterBundle.items) || clusterBundle.items.length === 0) {
      return;
    }

    const pvalThreshold =
      Number.isFinite(Number(clusterBundle.pvalThreshold)) &&
      Number(clusterBundle.pvalThreshold) > 0 &&
      Number(clusterBundle.pvalThreshold) <= 1
        ? Number(clusterBundle.pvalThreshold)
        : 0.05;
    const backgroundMode =
      clusterBundle.backgroundMode === "none" ? "none" : "global";
    const annotatedOnly =
      clusterBundle.annotatedOnly !== undefined ? Boolean(clusterBundle.annotatedOnly) : true;
    const markovTime =
      Number.isFinite(Number(clusterBundle.markovTime)) && Number(clusterBundle.markovTime) > 0
        ? Number(clusterBundle.markovTime)
        : null;

    // Sync Community Discovery UI inputs with the imported settings
    const pvalInput = document.getElementById("cd-pval-threshold");
    if (pvalInput) pvalInput.value = pvalThreshold;
    const bgSelect = document.getElementById("cd-bg-mode");
    if (bgSelect) {
      bgSelect.value = backgroundMode;
      window.onBackgroundModeChange(backgroundMode);
    }
    const scopeAnn = document.getElementById("cd-scope-annotated");
    const scopeAll = document.getElementById("cd-scope-all");
    if (scopeAnn && scopeAll) {
      scopeAnn.checked = annotatedOnly;
      scopeAll.checked = !annotatedOnly;
    }
    if (markovTime !== null) {
      const mtInput = document.getElementById("cd-markov-time");
      if (mtInput) mtInput.value = markovTime;
    }

    // Build lookup from imported node IDs (and RAP/MSU aliases) -> active canvas node ID
    const aliasToNodeId = new Map();
    const activeNodeIds = [];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n || n.isDummy || String(n.id).startsWith("__dummy")) continue;
      const nid = String(n.id);
      activeNodeIds.push(nid);
      aliasToNodeId.set(nid.toLowerCase(), nid);
      if (n.rap_id) aliasToNodeId.set(String(n.rap_id).toLowerCase(), nid);
      if (n.msu_id) {
        const m = String(n.msu_id).toLowerCase();
        aliasToNodeId.set(m, nid);
        aliasToNodeId.set(m.replace(/\.\d+$/, ""), nid);
      }
    }

    // Populate CLUSTER_STATE immediately so clusters appear right away
    CLUSTER_STATE.data.clear();
    CLUSTER_STATE.active.clear();
    CLUSTER_STATE.legend = [];
    CLUSTER_STATE.byId.clear();
    CLUSTER_STATE.source = "imported";

    const preparedForOra = [];
    clusterBundle.items.forEach((raw, idx) => {
      const id = String(raw.id || `imp_${idx + 1}`);
      const name = String(raw.name || `Cluster ${idx + 1}`).trim();
      const baseColor = raw.color ? String(raw.color).trim() : null;
      const color =
        typeof window.resolveClusterColorForTheme === "function"
          ? window.resolveClusterColorForTheme({ baseColor, userPickedColor: false }, idx, THEME)
          : baseColor || pickClusterColor(idx);
      const geneSet = new Set();
      (raw.genes || []).forEach((g) => {
        const key = String(g || "").trim().toLowerCase();
        if (!key) return;
        const resolved = aliasToNodeId.get(key) || aliasToNodeId.get(key.replace(/\.\d+$/, ""));
        if (resolved) geneSet.add(resolved);
      });

      if (geneSet.size === 0) return;

      const geneList = Array.from(geneSet);
      const entry = {
        id,
        name,
        color,
        baseColor,
        customColor: Boolean(baseColor),
        userPickedColor: false,
        pickedInTheme: null,
        count: geneList.length,
        genes: geneList,
        topTerm: null,
        termsCount: 0,
        terms: [],
      };
      CLUSTER_STATE.legend.push(entry);
      CLUSTER_STATE.byId.set(id, entry);
      CLUSTER_STATE.active.add(id);
      geneList.forEach((gid) => CLUSTER_STATE.data.set(gid, id));

      preparedForOra.push({
        id,
        name,
        color,
        customColor: true,
        genes: geneList,
      });
    });

    if (CLUSTER_STATE.legend.length === 0) {
      CLUSTER_STATE.source = null;
      window.CLUSTERS_ENABLED = false;
      if (typeof window.updateClusterAvailability === "function") window.updateClusterAvailability();
      return;
    }

    const importedGlobalBackground =
      backgroundMode === "global" ? extractGlobalNetworkGenesAtCurrentZScore() : [];
    lastGlobalBackground = importedGlobalBackground;

    CLUSTER_STATE.lastStats = {
      totalModulesDetected: CLUSTER_STATE.legend.length,
      enrichedClustersCount: 0,
      markovTime,
      pvalThreshold,
      background: {
        mode: backgroundMode,
        annotatedOnly,
        rawBackgroundSize:
          backgroundMode === "global" ? importedGlobalBackground.length : activeNodeIds.length,
      },
    };

    window.CLUSTERS_ENABLED = true;
    if (typeof window.updateClusterAvailability === "function") window.updateClusterAvailability();
    if (typeof window.reapplyColors === "function") window.reapplyColors();
    window.updateCommunityDiscoverySummary();

    // Run ORA-only on the imported clusters (works in both backend and static Web Demo modes)
    if (window.RICE2NET_API && typeof window.RICE2NET_API.runOra === "function") {
      const loader = document.getElementById("loader");
      const loaderText = document.getElementById("loader-text");
      const progressBar = document.getElementById("progress-bar");
      const wasHidden = !loader || loader.style.display === "none";

      if (wasHidden && loader) {
        loader.style.display = "block";
        if (loaderText) loaderText.innerText = "RUNNING ORA ON IMPORTED CLUSTERS...";
        if (progressBar) progressBar.style.width = "60%";
      }

      try {
        const res = await window.RICE2NET_API.runOra({
          nodes: activeNodeIds,
          clusters: preparedForOra,
          backgroundMode,
          globalBackground: importedGlobalBackground,
          annotatedOnly,
          pvalThreshold,
        });

        if (res && Array.isArray(res.clusters)) {
          res.clusters.forEach((rc) => {
            const target = CLUSTER_STATE.byId.get(String(rc.id));
            if (!target) return;
            target.terms = Array.isArray(rc.terms) ? rc.terms : [];
            target.termsCount = target.terms.length;
            target.topTerm = target.terms.length > 0 ? target.terms[0] : null;
          });
          if (res.stats) {
            CLUSTER_STATE.lastStats = {
              ...res.stats,
              markovTime,
            };
          }
          if (typeof window.renderClusterLegend === "function") window.renderClusterLegend();
          window.updateCommunityDiscoverySummary();
        }
      } catch (err) {
        console.warn("ORA re-analysis on imported clusters failed:", err);
      } finally {
        if (wasHidden && loader) loader.style.display = "none";
      }
    }
  };

  /**
   * Renames a cluster by ID and syncs canvas, legend, and open ORA modal.
   */
  window.renameCluster = function (clusterId, newName) {
    const cluster = CLUSTER_STATE.byId.get(String(clusterId));
    if (!cluster) return;
    const cleaned = String(newName || "").trim();
    if (!cleaned) {
      if (typeof window.renderClusterLegend === "function") window.renderClusterLegend();
      return;
    }
    cluster.name = cleaned;
    if (typeof window.reapplyColors === "function") window.reapplyColors();
    if (isOraModalOpen) renderOraModalContent();
  };

  /**
   * Live-updates a cluster's color on the canvas and swatches without tearing down
   * an open native <input type="color"> picker dialog.
   */
  window.setClusterColor = function (clusterId, hexColor, commit = true) {
    const id = String(clusterId);
    const cluster = CLUSTER_STATE.byId.get(id);
    if (!cluster || !hexColor) return;
    cluster.color = String(hexColor);
    cluster.baseColor = String(hexColor);
    cluster.customColor = true;
    cluster.userPickedColor = true;
    cluster.pickedInTheme = THEME;

    document
      .querySelectorAll(`[data-cluster-color-id="${id}"]`)
      .forEach((el) => {
        if (el.tagName === "INPUT") {
          if (el.value.toLowerCase() !== cluster.color.toLowerCase()) {
            el.value = cluster.color;
          }
        } else {
          el.style.background = cluster.color;
        }
      });

    if (commit) {
      if (typeof window.reapplyColors === "function") window.reapplyColors();
      if (isOraModalOpen) renderOraModalContent();
    } else {
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (!n || n.isTarget) continue;
        if (CLUSTER_STATE.data.get(String(n.id)) !== id) continue;
        if (!CLUSTER_STATE.active.has(id)) continue;
        const baseSpec = window.getTypeVisualSpec
          ? window.getTypeVisualSpec(n.originalType || "Gene")
          : { visibilityKey: "Gene" };
        if (
          baseSpec.visibilityKey === "Gene" ||
          baseSpec.visibilityKey === "AnnotatedGene"
        ) {
          n.color = cluster.color;
          n.strokeColor = cluster.color;
          if (!n.hollow) n.fillColor = cluster.color;
        }
      }
      if (typeof window.draw === "function") requestAnimationFrame(window.draw);
    }
  };

  /**
   * Deletes a single cluster (underlying nodes remain visible with default type styling).
   */
  window.deleteCluster = function (clusterId) {
    const id = String(clusterId);
    const cluster = CLUSTER_STATE.byId.get(id);
    if (!cluster) return;

    CLUSTER_STATE.byId.delete(id);
    CLUSTER_STATE.active.delete(id);
    CLUSTER_STATE.legend = CLUSTER_STATE.legend.filter((c) => c.id !== id);

    for (const [geneId, assignedId] of CLUSTER_STATE.data.entries()) {
      if (assignedId === id) CLUSTER_STATE.data.delete(geneId);
    }

    if (CLUSTER_STATE.legend.length === 0) {
      window.CLUSTERS_ENABLED = false;
      CLUSTER_STATE.source = null;
      if (isOraModalOpen && typeof window.closeDetails === "function") {
        window.closeDetails();
      }
    } else if (activeOraClusterId === id) {
      activeOraClusterId = CLUSTER_STATE.legend[0].id;
    }

    if (typeof window.updateClusterAvailability === "function") {
      window.updateClusterAvailability();
    }
    if (typeof window.reapplyColors === "function") {
      window.reapplyColors();
    }
    window.updateCommunityDiscoverySummary();
    if (isOraModalOpen && CLUSTER_STATE.legend.length > 0) {
      renderOraModalContent();
    }
  };

  /**
   * Merges `sourceClusterId` into `targetClusterId`.
   * The receiving target cluster keeps its name and color, absorbs all unique genes
   * from the source cluster, and refreshes its ORA enrichment table.
   */
  window.mergeClusterInto = async function (sourceClusterId, targetClusterId) {
    const srcId = String(sourceClusterId || "");
    const dstId = String(targetClusterId || "");
    if (!srcId || !dstId || srcId === dstId) return;

    const src = CLUSTER_STATE.byId.get(srcId);
    const dst = CLUSTER_STATE.byId.get(dstId);
    if (!src || !dst) return;

    const mergeBtn = document.getElementById("ora-merge-btn");
    const mergeSel = document.getElementById("ora-merge-target-select");
    if (mergeBtn) {
      mergeBtn.disabled = true;
      mergeBtn.textContent = "Merging...";
    }
    if (mergeSel) mergeSel.disabled = true;

    try {
      const mergedGeneSet = new Set([
        ...(Array.isArray(dst.genes) ? dst.genes.map(String) : []),
        ...(Array.isArray(src.genes) ? src.genes.map(String) : []),
      ]);
      const mergedGenes = Array.from(mergedGeneSet);

      dst.genes = mergedGenes;
      dst.count = mergedGenes.length;
      dst.size = mergedGenes.length;

      // Remap source cluster genes in CLUSTER_STATE.data to receiving target cluster
      for (const [geneId, assignedId] of CLUSTER_STATE.data.entries()) {
        if (assignedId === srcId) {
          CLUSTER_STATE.data.set(geneId, dstId);
        }
      }
      mergedGenes.forEach((gid) => {
        CLUSTER_STATE.data.set(String(gid), dstId);
      });

      const wasActive = CLUSTER_STATE.active.has(dstId) || CLUSTER_STATE.active.has(srcId);
      CLUSTER_STATE.byId.delete(srcId);
      CLUSTER_STATE.active.delete(srcId);
      CLUSTER_STATE.legend = CLUSTER_STATE.legend.filter((c) => c.id !== srcId);
      if (wasActive) CLUSTER_STATE.active.add(dstId);

      // Keep merged customized clusters active across filters/exports
      CLUSTER_STATE.source = "discovered";
      activeOraClusterId = dstId;

      // Re-run ORA-only on the merged cluster using current background/threshold settings
      if (window.RICE2NET_API && typeof window.RICE2NET_API.runOra === "function") {
        const stats = CLUSTER_STATE.lastStats || {};
        const bgInfo = stats.background || {};
        const backgroundMode = bgInfo.mode || "global";
        const annotatedOnly = bgInfo.annotatedOnly !== undefined ? Boolean(bgInfo.annotatedOnly) : true;
        const pvalThreshold =
          stats.pvalThreshold !== undefined && stats.pvalThreshold !== null
            ? Number(stats.pvalThreshold)
            : parseFloat(document.getElementById("cd-pval-threshold")?.value) || 0.05;

        const visibleNodes =
          lastVisibleBackgroundNodes.length > 0
            ? lastVisibleBackgroundNodes
            : extractVisibleSubgraph().visibleNodes;

        const mergeUseServerGlobalBg =
          backgroundMode === "global" && shouldUseServerGlobalBackground();
        const mergeZScoreThreshold =
          lastGlobalZScoreThreshold !== null
            ? lastGlobalZScoreThreshold
            : getCurrentZScoreThresholdOrNull();
        let mergeGlobalBg = [];
        if (backgroundMode === "global" && !mergeUseServerGlobalBg) {
          if (lastGlobalBackground.length > 0) {
            mergeGlobalBg = lastGlobalBackground;
          } else if (
            !window.IS_IMPORTED_NETWORK &&
            !window.IS_GLOBAL_LOADED &&
            window.RICE2NET_API &&
            typeof window.RICE2NET_API.getGlobalNetworkGenes === "function"
          ) {
            mergeGlobalBg = await window.RICE2NET_API.getGlobalNetworkGenes(mergeZScoreThreshold);
          } else {
            mergeGlobalBg = extractGlobalNetworkGenesAtCurrentZScore();
          }
        }

        const oraPayload = {
          nodes: visibleNodes,
          clusters: [
            {
              id: dst.id,
              name: dst.name,
              color: dst.color,
              customColor: dst.customColor,
              genes: dst.genes,
            },
          ],
          backgroundMode,
          customBackground: backgroundMode === "custom" ? lastCustomBackground : [],
          globalBackground: mergeGlobalBg,
          zScoreThreshold: mergeUseServerGlobalBg ? mergeZScoreThreshold : null,
          annotatedOnly,
          pvalThreshold,
        };

        try {
          const oraRes = await window.RICE2NET_API.runOra(oraPayload);
          const updated =
            oraRes && Array.isArray(oraRes.clusters)
              ? oraRes.clusters.find((c) => String(c.id) === dstId) || oraRes.clusters[0]
              : null;
          if (updated) {
            dst.terms = Array.isArray(updated.terms) ? updated.terms : [];
            dst.termsCount = dst.terms.length;
            dst.topTerm = dst.terms.length > 0 ? dst.terms[0] : null;
          }
          if (CLUSTER_STATE.lastStats) {
            CLUSTER_STATE.lastStats.enrichedClustersCount = CLUSTER_STATE.legend.filter(
              (c) => (c.terms && c.terms.length > 0) || c.termsCount > 0
            ).length;
          }
        } catch (err) {
          console.warn("ORA refresh after cluster merge failed:", err);
        }
      }

      if (typeof window.updateClusterAvailability === "function") {
        window.updateClusterAvailability();
      }
      if (typeof window.reapplyColors === "function") {
        window.reapplyColors();
      }
      if (typeof window.renderClusterLegend === "function") {
        window.renderClusterLegend();
      }
      window.updateCommunityDiscoverySummary();
      if (isOraModalOpen) {
        renderOraModalContent();
      }
    } finally {
      if (mergeBtn) {
        mergeBtn.disabled = false;
        mergeBtn.textContent = "Merge";
      }
      if (mergeSel) mergeSel.disabled = false;
    }
  };

  window.mergeClusterIntoSelected = function (sourceClusterId) {
    const sel = document.getElementById("ora-merge-target-select");
    const targetId = sel ? sel.value : "";
    if (!targetId) {
      if (sel) sel.focus();
      return;
    }
    window.mergeClusterInto(sourceClusterId, targetId);
  };

  /**
   * Resets all in-memory cluster state cleanly (used on import, revert, or manual clear).
   */
  window.resetClustersState = function () {
    CLUSTER_STATE.data.clear();
    CLUSTER_STATE.active.clear();
    CLUSTER_STATE.legend = [];
    CLUSTER_STATE.byId.clear();
    CLUSTER_STATE.source = null;
    CLUSTER_STATE.lastStats = null;
    CLUSTER_STATE.isAvailable = false;
    activeOraClusterId = null;

    if (isOraModalOpen && typeof window.closeDetails === "function") {
      window.closeDetails();
    }
    window.updateCommunityDiscoverySummary();
  };

  /**
   * Clears all active clusters and restores default network styling.
   */
  window.clearDiscoveredClusters = function () {
    window.resetClustersState();
    window.CLUSTERS_ENABLED = false;

    if (typeof window.updateClusterAvailability === "function") {
      window.updateClusterAvailability();
    }
    if (typeof window.reapplyColors === "function") {
      window.reapplyColors();
    }
  };

  /**
   * Exports ORA results (for one cluster or all active clusters) as a TSV file.
   */
  window.exportClusterOraTSV = function (clusterId = null) {
    const targets = clusterId
      ? [CLUSTER_STATE.byId.get(String(clusterId))].filter(Boolean)
      : CLUSTER_STATE.legend;

    if (!targets || targets.length === 0) return;

    const headers = [
      "Cluster_ID",
      "Cluster_Name",
      "Cluster_Size",
      "Source",
      "Term_ID",
      "Term_Name",
      "Overlap",
      "Query_Size",
      "Term_Size",
      "Background_Size",
      "P_Value",
      "P_Adjusted_BH",
      "Fold",
      "Overlap_Genes",
    ];
    const rows = [headers.join("\t")];

    targets.forEach((c) => {
      const sortedTerms = [...(c.terms || [])].sort(compareOraTerms);
      sortedTerms.forEach((t) => {
        rows.push(
          [
            c.id,
            String(c.name || "").replace(/\t|\r|\n/g, " "),
            c.count,
            t.source,
            t.termId,
            String(t.name || "").replace(/\t|\r|\n/g, " "),
            t.overlap,
            t.querySize,
            t.termSize,
            t.backgroundSize,
            t.pValue,
            t.pAdj,
            t.foldEnrichment,
            Array.isArray(t.genes) ? t.genes.join(",") : "",
          ].join("\t")
        );
      });
    });

    const oraFileName = clusterId
      ? `cluster_${clusterId}_ora.tsv`
      : "community_discovery_ora.tsv";
    if (typeof window.rice2netSaveFile === "function") {
      window.rice2netSaveFile(rows.join("\n"), oraFileName, "text/tab-separated-values;charset=utf-8");
    } else {
      const blob = new Blob([rows.join("\n")], { type: "text/tab-separated-values" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = oraFileName;
      a.click();
      URL.revokeObjectURL(url);
    }
  };

  /**
   * Exports the gene list of a specific cluster as a TSV file.
   */
  window.exportClusterGenesTSV = function (clusterId) {
    const cluster = CLUSTER_STATE.byId.get(String(clusterId));
    if (!cluster) return;

    const pvalThreshold =
      (CLUSTER_STATE.lastStats && CLUSTER_STATE.lastStats.pvalThreshold) ??
      (parseFloat(document.getElementById("cd-pval-threshold")?.value) || 0.05);

    const nodeMap = new Map(nodes.map((n) => [String(n.id), n]));
    const rows = [
      "Gene_ID\tRAP_ID\tMSU_ID\tIdentifier\tSymbol\tType\tCluster_ID\tCluster_Name\tCluster_Color\tCluster_Pval_Threshold",
    ];
    cluster.genes.forEach((gid) => {
      const n = nodeMap.get(String(gid));
      const exportId = n && window.getExportNodeId ? window.getExportNodeId(n) : gid;
      rows.push(
        [
          exportId,
          (n && (n.rap_id || n.id)) || gid,
          (n && n.msu_id) || "",
          (n && n.identifier) || "",
          (n && n.symbol) || "",
          (n && n.originalType) || "Gene",
          cluster.id,
          String(cluster.name || "").replace(/\t|\r|\n/g, " "),
          cluster.color || "",
          pvalThreshold,
        ].join("\t")
      );
    });

    const genesFileName = `cluster_${cluster.id}_genes.tsv`;
    if (typeof window.rice2netSaveFile === "function") {
      window.rice2netSaveFile(rows.join("\n"), genesFileName, "text/tab-separated-values;charset=utf-8");
    } else {
      const blob = new Blob([rows.join("\n")], { type: "text/tab-separated-values" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = genesFileName;
      a.click();
      URL.revokeObjectURL(url);
    }
  };

  function getTermLinkHtml(term) {
    const tid = escapeHtml(term.termId);
    if (term.source && term.source.startsWith("GO:")) {
      return `<a href="https://www.ebi.ac.uk/QuickGO/term/${encodeURIComponent(
        term.termId
      )}" target="_blank" class="detail-link" style="font-family:monospace;">${tid}</a>`;
    }
    if (term.source === "KEGG" && term.termId) {
      return `<a href="https://www.genome.jp/entry/${encodeURIComponent(
        term.termId
      )}" target="_blank" class="detail-link" style="font-family:monospace;">${tid}</a>`;
    }
    return `<span class="detail-code-accent">${tid}</span>`;
  }

  function buildNodeLookupMap() {
    const map = new Map();
    if (typeof nodes !== "undefined" && Array.isArray(nodes)) {
      for (let i = 0; i < nodes.length; i++) {
        if (nodes[i] && nodes[i].id != null) map.set(String(nodes[i].id), nodes[i]);
      }
    }
    if (typeof RAW_DATA !== "undefined" && Array.isArray(RAW_DATA.nodes)) {
      for (let i = 0; i < RAW_DATA.nodes.length; i++) {
        const n = RAW_DATA.nodes[i];
        if (n && n.id != null && !map.has(String(n.id))) map.set(String(n.id), n);
      }
    }
    return map;
  }

  function formatGeneLabel(geneId, nodeLookup = null, infoObj = null) {
    const gid = String(geneId);
    const graphNode = nodeLookup ? nodeLookup.get(gid) : null;
    const candidate = graphNode || (infoObj && typeof infoObj === "object" ? { id: gid, ...infoObj } : { id: gid });
    if (typeof window.getNodeDisplayText === "function") {
      return window.getNodeDisplayText(candidate);
    }
    return candidate.identifier || candidate.symbol || gid;
  }

  function renderGeneLinksHtml(geneList, geneInfoList = null) {
    if (!Array.isArray(geneList) || geneList.length === 0) {
      return `<span style="opacity:0.6; font-size:0.76rem;">No overlapping genes resolved.</span>`;
    }
    const nodeLookup = buildNodeLookupMap();
    const infoById = new Map();
    if (Array.isArray(geneInfoList)) {
      geneInfoList.forEach((info) => {
        if (info && info.id) infoById.set(String(info.id), info);
      });
    }
    const geneLinks = geneList
      .slice(0, 60)
      .map((gid) => {
        const display = formatGeneLabel(gid, nodeLookup, infoById.get(String(gid)));
        return `<span title="${escapeHtml(gid)}" class="detail-link" style="font-size:0.78rem; margin-right:8px;" onclick="window.inspectGeneFromOra('${escapeHtml(
          gid
        )}')">${escapeHtml(display)}</span>`;
      })
      .join("");
    const moreNote =
      geneList.length > 60
        ? `<span style="opacity:0.6; font-size:0.75rem;">+${geneList.length - 60} more</span>`
        : "";
    return geneLinks + moreNote;
  }

  /**
   * Lazily fetches overlap gene IDs for DB-loaded cluster terms on first <details> toggle.
   */
  window.loadTermOverlapGenes = async function (clusterId, termIdx, detailsEl) {
    if (!detailsEl || !detailsEl.open) return;
    const cluster = CLUSTER_STATE.byId.get(String(clusterId));
    if (!cluster || !Array.isArray(cluster.terms)) return;
    const term = cluster.terms[termIdx];
    if (!term || Array.isArray(term.genes)) return;

    const targetDiv = detailsEl.querySelector(".ora-genes-slot");
    if (!targetDiv) return;
    targetDiv.innerHTML = `<span style="opacity:0.6; font-size:0.76rem;">Loading genes...</span>`;

    try {
      const stats = CLUSTER_STATE.lastStats || {};
      const bgInfo = stats.background || {};
      const backgroundMode = bgInfo.mode || "global";
      const termUseServerGlobalBg =
        backgroundMode === "global" && shouldUseServerGlobalBackground();
      const termZThreshold =
        lastGlobalZScoreThreshold !== null
          ? lastGlobalZScoreThreshold
          : getCurrentZScoreThresholdOrNull();
      let termBgGenes = [];
      if (backgroundMode === "custom") {
        termBgGenes = lastCustomBackground;
      } else if (backgroundMode === "global" && !termUseServerGlobalBg) {
        if (lastGlobalBackground.length > 0) {
          termBgGenes = lastGlobalBackground;
        } else if (
          !window.IS_IMPORTED_NETWORK &&
          !window.IS_GLOBAL_LOADED &&
          window.RICE2NET_API &&
          typeof window.RICE2NET_API.getGlobalNetworkGenes === "function"
        ) {
          termBgGenes = await window.RICE2NET_API.getGlobalNetworkGenes(termZThreshold);
        } else {
          termBgGenes = extractGlobalNetworkGenesAtCurrentZScore();
        }
      }

      const res = await window.RICE2NET_API.getTermGenes({
        source: term.source,
        termId: term.termId,
        mode: "overlap",
        clusterGenes: cluster.genes,
        backgroundMode,
        backgroundGenes: termBgGenes,
        zScoreThreshold: termUseServerGlobalBg ? termZThreshold : null,
      });
      term.genes = Array.isArray(res && res.genes) ? res.genes : [];
      if (Array.isArray(res && res.geneInfo)) term._geneInfo = res.geneInfo;
      targetDiv.innerHTML = renderGeneLinksHtml(term.genes, term._geneInfo);
    } catch (err) {
      targetDiv.innerHTML = `<span class="detail-status-error" style="font-size:0.76rem; padding:0;">Could not load overlap genes.</span>`;
    }
  };

  function ensureOraGenesPopupDom() {
    let overlay = document.getElementById("ora-genes-overlay");
    let modal = document.getElementById("ora-genes-modal");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "ora-genes-overlay";
      overlay.addEventListener("click", () => window.closeOraTermGenesPopup());
      document.body.appendChild(overlay);
    }
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "ora-genes-modal";
      document.body.appendChild(modal);
    }
    return { overlay, modal };
  }

  function renderOraGenesPopup() {
    const modal = document.getElementById("ora-genes-modal");
    if (!modal || !oraGenesPopupState) return;

    const st = oraGenesPopupState;
    const query = String(st.filterText || "").trim().toLowerCase();
    const filtered = query
      ? st.items.filter(
          (item) =>
            item.displayName.toLowerCase().includes(query) ||
            item.id.toLowerCase().includes(query) ||
            (item.msu_id && item.msu_id.toLowerCase().includes(query)) ||
            (item.originalType && item.originalType.toLowerCase().includes(query))
        )
      : st.items;

    const rowsHtml =
      filtered.length > 0
        ? filtered
            .map((item, idx) => {
              const spec = window.getTypeVisualSpec
                ? window.getTypeVisualSpec(item.originalType || "Gene")
                : { shape: "circle", color: CONFIG.visuals.colors.Gene, hollow: true, label: "Gene" };
              const bg = spec.hollow ? "transparent" : spec.color;
              let iconStyle = `display:inline-block; width:10px; height:10px; margin-right:8px; background-color:${bg}; border:1.5px solid ${spec.color}; box-sizing:border-box; flex-shrink:0;`;
              iconStyle +=
                spec.shape === "diamond"
                  ? " transform: rotate(45deg);"
                  : " border-radius: 50%;";
              const secondaryParts = [];
              if (item.id && item.id !== item.displayName) secondaryParts.push(item.id);
              if (item.msu_id && item.msu_id !== "." && item.msu_id !== item.displayName) {
                secondaryParts.push(item.msu_id);
              }
              return `
                <tr class="ora-gene-row" onclick="window.inspectGeneFromOraPopup(${item._idx})">
                  <td>
                    <div style="display:flex; align-items:center;">
                      <span style="${iconStyle}"></span>
                      <span class="ora-gene-primary-name">${escapeHtml(item.displayName)}</span>
                    </div>
                  </td>
                  <td class="ora-gene-secondary-id">${escapeHtml(secondaryParts.join(" · ") || item.id)}</td>
                  <td style="font-size:0.78rem; opacity:0.8; white-space:nowrap;">${escapeHtml(spec.label)}</td>
                </tr>
              `;
            })
            .join("")
        : `<tr><td colspan="3" style="text-align:center; padding:16px; opacity:0.65;">${
            st.loading ? "Loading genes..." : "No matching genes found."
          }</td></tr>`;

    const noticeHtml = st.notice
      ? `<div class="ora-notice-banner">${escapeHtml(
          st.notice
        )}</div>`
      : "";

    modal.innerHTML = `
      <div class="ora-genes-modal-header">
        <div>
          <div class="ora-genes-modal-title">
            <span class="ora-source-badge" style="margin-right:6px;">${escapeHtml(st.source)}</span>
            ${getTermLinkHtml({ source: st.source, termId: st.termId })}
            <span style="margin-left:6px;">&mdash; ${escapeHtml(st.termName)}</span>
          </div>
          <div class="ora-genes-modal-subtitle">${escapeHtml(st.subtitle)}</div>
        </div>
        <button type="button" class="ora-genes-modal-close" onclick="window.closeOraTermGenesPopup()" data-tooltip="Close gene list popup." data-tooltip-hint="false">&times;</button>
      </div>

      <div class="ora-genes-modal-actions">
        <button type="button" class="ora-small-btn" id="ora-genes-dl-tsv" data-tooltip="Download these genes with full database annotations as TSV." ${
          st.loading || st.items.length === 0 ? "disabled" : ""
        } onclick="window.downloadOraPopupGenesTSV()">Download Genes + Metadata (.tsv)</button>
        <button type="button" class="ora-small-btn" id="ora-genes-dl-txt" data-tooltip="Download these gene IDs as a plain text list (one per line)." ${
          st.loading || st.items.length === 0 ? "disabled" : ""
        } onclick="window.downloadOraPopupGenesTXT()">Download Gene List (.txt)</button>
        <input
          type="text"
          id="ora-genes-search-input"
          class="ora-genes-search"
          data-tooltip="Filter listed genes by ID, symbol, or type."
          data-tooltip-hint="false"
          placeholder="Filter ${st.items.length.toLocaleString()} genes..."
          value="${escapeHtml(st.filterText || "")}"
          oninput="window.filterOraTermGenesPopup(this.value)"
        />
      </div>

      ${noticeHtml}

      <div class="ora-genes-modal-list">
        <table class="ora-genes-table">
          <thead>
            <tr>
              <th>Gene Identifier</th>
              <th>IDs</th>
              <th>Type</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    `;
  }

  window.filterOraTermGenesPopup = function (val) {
    if (!oraGenesPopupState) return;
    oraGenesPopupState.filterText = String(val || "");
    renderOraGenesPopup();
    const inp = document.getElementById("ora-genes-search-input");
    if (inp) {
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
    }
  };

  window.closeOraTermGenesPopup = function () {
    const overlay = document.getElementById("ora-genes-overlay");
    const modal = document.getElementById("ora-genes-modal");
    if (overlay) overlay.style.display = "none";
    if (modal) modal.style.display = "none";
    oraGenesPopupState = null;
    isInspectingGeneFromPopup = false;
  };

  window.inspectGeneFromOraPopup = function (itemIdx) {
    if (!oraGenesPopupState || !Array.isArray(oraGenesPopupState.items)) return;
    const item = oraGenesPopupState.items[itemIdx];
    if (!item) return;

    isInspectingGeneFromPopup = true;
    const box = document.getElementById("detail-box");
    const overlay = document.getElementById("detail-overlay");
    if (overlay) overlay.style.zIndex = "299";
    if (box) box.style.zIndex = "300";

    if (typeof window.selectNode === "function") {
      window.selectNode(item.id, item);
    }
  };

  /**
   * Opens the Gene List popup when clicking X (overlap) or Y (termSize) in the ORA Report.
   * @param {string} clusterId - Active cluster ID.
   * @param {number} termIdx - Index into cluster.terms.
   * @param {"overlap"|"term"} mode - "overlap" for X (cluster ∩ term), "term" for Y (background ∩ term).
   */
  window.openOraTermGenesPopup = async function (clusterId, termIdx, mode = "overlap") {
    const cluster = CLUSTER_STATE.byId.get(String(clusterId));
    if (!cluster || !Array.isArray(cluster.terms)) return;
    const term = cluster.terms[termIdx];
    if (!term) return;

    const isTermMode = mode === "term";
    const stats = CLUSTER_STATE.lastStats || {};
    const bgInfo = stats.background || {};
    const backgroundMode = bgInfo.mode || "global";

    let backgroundGenes = [];
    const popupUseServerGlobalBg =
      backgroundMode === "global" && shouldUseServerGlobalBackground();
    const popupZThreshold =
      lastGlobalZScoreThreshold !== null
        ? lastGlobalZScoreThreshold
        : getCurrentZScoreThresholdOrNull();

    if (backgroundMode === "custom") {
      backgroundGenes = lastCustomBackground;
    } else if (backgroundMode === "global" && !popupUseServerGlobalBg) {
      if (lastGlobalBackground.length > 0) {
        backgroundGenes = lastGlobalBackground;
      } else if (
        !window.IS_IMPORTED_NETWORK &&
        !window.IS_GLOBAL_LOADED &&
        window.RICE2NET_API &&
        typeof window.RICE2NET_API.getGlobalNetworkGenes === "function"
      ) {
        backgroundGenes = await window.RICE2NET_API.getGlobalNetworkGenes(popupZThreshold);
      } else {
        backgroundGenes = extractGlobalNetworkGenesAtCurrentZScore();
      }
    } else if (backgroundMode === "network") {
      if (lastVisibleBackgroundNodes.length > 0) {
        backgroundGenes = lastVisibleBackgroundNodes;
      } else {
        backgroundGenes = extractVisibleSubgraph().visibleNodes;
      }
    }

    const safeTermFile = String(term.termId || "term").replace(/[^A-Za-z0-9_.-]+/g, "_");
    const safeClusterFile = String(cluster.id || "cluster").replace(/[^A-Za-z0-9_.-]+/g, "_");

    const { overlay, modal } = ensureOraGenesPopupDom();
    oraGenesPopupState = {
      source: term.source,
      termId: term.termId,
      termName: term.name || term.termId,
      mode: isTermMode ? "term" : "overlap",
      clusterId: cluster.id,
      clusterName: cluster.name,
      subtitle: isTermMode
        ? `Loading ${term.termSize} background genes belonging to this term...`
        : `Loading ${term.overlap} overlapping genes in ${cluster.name}...`,
      filenameBase: isTermMode
        ? `${safeTermFile}_term_genes`
        : `${safeClusterFile}_${safeTermFile}_overlap_genes`,
      items: [],
      filterText: "",
      loading: true,
      notice: "",
    };

    overlay.style.display = "block";
    modal.style.display = "flex";
    renderOraGenesPopup();

    try {
      const res = await window.RICE2NET_API.getTermGenes({
        source: term.source,
        termId: term.termId,
        mode: isTermMode ? "term" : "overlap",
        clusterGenes: cluster.genes,
        backgroundMode,
        backgroundGenes,
        zScoreThreshold: popupUseServerGlobalBg ? popupZThreshold : null,
      });

      const nodeLookup = buildNodeLookupMap();
      const rawIds = Array.isArray(res && res.genes) ? res.genes : [];
      const rawInfo = Array.isArray(res && res.geneInfo) ? res.geneInfo : [];
      const infoById = new Map();
      rawInfo.forEach((info) => {
        if (info && info.id) infoById.set(String(info.id), info);
      });

      // Cache overlap genes on the term object too
      if (!isTermMode) {
        term.genes = rawIds;
        if (rawInfo.length > 0) term._geneInfo = rawInfo;
      }

      const items = rawIds.map((gid) => {
        const strId = String(gid);
        const graphNode = nodeLookup.get(strId);
        const info = infoById.get(strId) || {};
        const merged = {
          id: strId,
          rap_id: (graphNode && graphNode.rap_id) || info.rap_id || strId,
          identifier: (graphNode && graphNode.identifier) || info.identifier || "",
          symbol: (graphNode && graphNode.symbol) || info.symbol || "",
          msu_id: (graphNode && graphNode.msu_id) || info.msu_id || "",
          originalType: (graphNode && graphNode.originalType) || info.originalType || "Gene",
        };
        merged.displayName = formatGeneLabel(strId, nodeLookup, merged);
        return merged;
      });

      items.sort((a, b) =>
        a.displayName.localeCompare(b.displayName, undefined, { numeric: true, sensitivity: "base" })
      );
      items.forEach((it, i) => {
        it._idx = i;
      });

      if (!oraGenesPopupState) return; // User closed popup while loading
      oraGenesPopupState.items = items;
      oraGenesPopupState.loading = false;
      oraGenesPopupState.subtitle = isTermMode
        ? `${items.length.toLocaleString()} gene${items.length === 1 ? "" : "s"} in background belonging to ${term.termId}`
        : `${items.length.toLocaleString()} overlapping gene${items.length === 1 ? "" : "s"} in ${cluster.name}`;

      if (res && res.isPartialGenomeDemo && res.totalTermGenomeSize) {
        oraGenesPopupState.notice = `Showing ${items.length.toLocaleString()} curated Web Demo genes out of ${Number(
          res.totalTermGenomeSize
        ).toLocaleString()} total genome-wide genes for this term.`;
      }

      renderOraGenesPopup();
    } catch (err) {
      console.error("Failed to load ORA term genes:", err);
      if (!oraGenesPopupState) return;
      oraGenesPopupState.loading = false;
      oraGenesPopupState.subtitle = "Failed to load gene list.";
      oraGenesPopupState.notice = err.message || "Could not retrieve genes for this term.";
      renderOraGenesPopup();
    }
  };

  window.downloadOraPopupGenesTXT = function () {
    if (!oraGenesPopupState || !oraGenesPopupState.items.length) return;
    const nodeLookup = buildNodeLookupMap();
    const lines = oraGenesPopupState.items.map((item) => {
      const n = nodeLookup.get(item.id) || item;
      return window.getExportNodeId ? window.getExportNodeId(n) : item.id;
    });
    const txtFileName = `${oraGenesPopupState.filenameBase}.txt`;
    if (typeof window.rice2netSaveFile === "function") {
      window.rice2netSaveFile(lines.join("\n") + "\n", txtFileName, "text/plain;charset=utf-8");
    } else {
      const blob = new Blob([lines.join("\n") + "\n"], { type: "text/plain" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = txtFileName;
      a.click();
      URL.revokeObjectURL(url);
    }
  };

  window.downloadOraPopupGenesTSV = async function () {
    if (!oraGenesPopupState || !oraGenesPopupState.items.length) return;
    const items = oraGenesPopupState.items;
    const dlBtn = document.getElementById("ora-genes-dl-tsv");
    const origText = dlBtn ? dlBtn.textContent : "";
    if (dlBtn) {
      dlBtn.disabled = true;
      dlBtn.textContent = "Fetching metadata...";
    }

    try {
      const apiMode = window.RICE2NET_API ? window.RICE2NET_API.getMode() : "http";
      const isBatchedMode = apiMode === "http" || apiMode === "tauri";
      const batchSize = isBatchedMode ? (apiMode === "tauri" ? 1000 : 500) : items.length;
      const metaById = new Map();

      for (let i = 0; i < items.length; i += batchSize) {
        const chunk = items.slice(i, i + batchSize);
        const ids = chunk.map((it) => String(it.rap_id || it.id));
        try {
          const res = await window.RICE2NET_API.getNodesMetadataBatch(ids);
          const nodesById = (res && res.nodesById) || {};
          chunk.forEach((it) => {
            const key = String(it.rap_id || it.id);
            if (nodesById[key]) metaById.set(it.id, nodesById[key]);
            else if (nodesById[it.id]) metaById.set(it.id, nodesById[it.id]);
          });
        } catch (err) {
          console.warn("Metadata batch failed during ORA gene export:", err);
        }
      }

      const nodeLookup = buildNodeLookupMap();
      const headers = [
        "Gene_ID",
        "Identifier",
        "RAP_ID",
        "MSU_ID",
        "Symbol",
        "Type",
        "Cluster_ID",
        "Cluster_Name",
        "Full_Name",
        "KEGG_Gene",
        "TF_Transcripts",
        "TF_Family",
        "GO_Terms",
        "KEGG_Pathways",
        "MapMan_Bins",
        "Uniprot_Entries",
      ];

      const cleanCell = (v) => String(v == null ? "" : v).replace(/[\t\r\n]+/g, " ");

      const rows = [headers.join("\t")];
      items.forEach((it) => {
        const graphNode = nodeLookup.get(it.id) || it;
        const d = metaById.get(it.id) || {};
        const exportId = window.getExportNodeId ? window.getExportNodeId(graphNode) : it.id;

        const cid = CLUSTER_STATE.data.get(it.id) || "";
        const cObj = cid && CLUSTER_STATE.byId ? CLUSTER_STATE.byId.get(cid) : null;

        let tfIds = "", tfFams = "";
        if (Array.isArray(d.tfDetail) && d.tfDetail.length > 0) {
          tfIds = Array.from(new Set(d.tfDetail.map((tf) => tf.id))).filter(Boolean).join(",");
          tfFams = Array.from(new Set(d.tfDetail.map((tf) => tf.family))).filter(Boolean).join(",");
        }

        let goStr = "";
        if (d.attributes && Array.isArray(d.attributes.GO) && d.attributes.GO.length > 0) {
          goStr = Array.from(new Set(d.attributes.GO.map((g) => g.id))).filter(Boolean).join(",");
        }

        let keggStr = "";
        if (Array.isArray(d.keggDetail) && d.keggDetail.length > 0) {
          keggStr = Array.from(new Set(d.keggDetail.map((k) => k.code))).filter(Boolean).join(",");
        }

        let mapmanStr = "";
        if (Array.isArray(d.mapmanPaths) && d.mapmanPaths.length > 0) {
          const bins = new Set();
          d.mapmanPaths.forEach((p) => {
            if (Array.isArray(p)) p.forEach((node) => { if (node && node.bincode) bins.add(node.bincode); });
          });
          mapmanStr = Array.from(bins).filter(Boolean).join(",");
        }

        let uniprotStr = "";
        if (Array.isArray(d.uniprotDetail) && d.uniprotDetail.length > 0) {
          uniprotStr = Array.from(new Set(d.uniprotDetail.map((u) => u.entry))).filter(Boolean).join(",");
        }

        rows.push(
          [
            cleanCell(exportId),
            cleanCell(d.identifier || it.identifier || it.displayName),
            cleanCell(d.id || it.rap_id || it.id),
            cleanCell(d.msu_id || it.msu_id || ""),
            cleanCell(d.symbol || it.symbol || ""),
            cleanCell(d.type || it.originalType || "Gene"),
            cleanCell(cObj ? cObj.id : ""),
            cleanCell(cObj ? cObj.name : ""),
            cleanCell(d.full_name || ""),
            cleanCell(d.kegg_gene || ""),
            cleanCell(tfIds),
            cleanCell(tfFams),
            cleanCell(goStr),
            cleanCell(keggStr),
            cleanCell(mapmanStr),
            cleanCell(uniprotStr),
          ].join("\t")
        );
      });

      const metaFileName = `${oraGenesPopupState.filenameBase}_metadata.tsv`;
      if (typeof window.rice2netSaveFile === "function") {
        await window.rice2netSaveFile(rows.join("\n"), metaFileName, "text/tab-separated-values;charset=utf-8");
      } else {
        const blob = new Blob([rows.join("\n")], { type: "text/tab-separated-values" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = metaFileName;
        a.click();
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      console.error("Failed to download ORA gene metadata TSV:", err);
      alert("Failed to export gene metadata.");
    } finally {
      if (dlBtn) {
        dlBtn.disabled = false;
        dlBtn.textContent = origText || "Download Genes + Metadata (.tsv)";
      }
    }
  };

  function renderOraModalContent() {
    const titleEl = document.getElementById("d-id");
    const contentEl = document.getElementById("detail-content");
    if (!titleEl || !contentEl) return;

    if (!CLUSTER_STATE.legend || CLUSTER_STATE.legend.length === 0) {
      titleEl.innerHTML = "Community Discovery — ORA Results";
      contentEl.innerHTML = `<div style="padding:20px; opacity:0.7;">No ORA clusters are currently displayed.</div>`;
      return;
    }

    let selected = CLUSTER_STATE.byId.get(String(activeOraClusterId));
    if (!selected) {
      selected = CLUSTER_STATE.legend[0];
      activeOraClusterId = selected.id;
    }

    const stats = CLUSTER_STATE.lastStats || {};
    const bgLine = formatBackgroundLabel(stats.background);

    titleEl.innerHTML = `
      <span data-cluster-color-id="${escapeHtml(
        selected.id
      )}" style="display:inline-block; width:18px; height:18px; border-radius:4px; background:${escapeHtml(
        selected.color
      )}; margin-right:12px; flex-shrink:0;"></span>
      <span style="font-size:1.65rem;">Community Discovery — ORA Report</span>
    `;

    const tabsHtml = CLUSTER_STATE.legend
      .map((c) => {
        const isAct = c.id === selected.id;
        return `
        <button type="button" class="ora-tab-btn ${isAct ? "active" : ""}" data-tooltip="Switch to ${escapeHtml(c.name)} (${c.count} genes) ORA results." data-tooltip-hint="false" onclick="window.selectOraClusterTab('${escapeHtml(
          c.id
        )}')">
          <span class="ora-tab-swatch" data-cluster-color-id="${escapeHtml(
            c.id
          )}" style="background:${escapeHtml(c.color)};"></span>
          <span>${escapeHtml(c.name)}</span>
          <span style="opacity:0.65; font-size:0.78rem;">(${c.count})</span>
        </button>
      `;
      })
      .join("");

    const allTerms = selected.terms || [];
    const sourceCounts = { ALL: allTerms.length };
    allTerms.forEach((t) => {
      sourceCounts[t.source] = (sourceCounts[t.source] || 0) + 1;
    });
    const availableSources = ["ALL", "GO:BP", "GO:MF", "GO:CC", "MapMan", "KEGG"].filter(
      (s) => s === "ALL" || (sourceCounts[s] && sourceCounts[s] > 0)
    );
    if (!availableSources.includes(activeOraSourceFilter)) {
      activeOraSourceFilter = "ALL";
    }

    const filterChipsHtml = availableSources
      .map(
        (s) => `
      <button type="button" class="ora-filter-chip ${
        activeOraSourceFilter === s ? "active" : ""
      }" data-tooltip="${
        s === "ALL"
          ? "Show ORA terms from all annotation sources."
          : `Filter ORA table to show only ${escapeHtml(s)} terms.`
      }" data-tooltip-hint="false" onclick="window.setOraSourceFilter('${escapeHtml(s)}')">
        ${escapeHtml(s)} (${sourceCounts[s] || 0})
      </button>
    `
      )
      .join("");

    const filteredPairs = allTerms
      .map((term, origIdx) => ({ term, origIdx }))
      .filter(({ term }) => activeOraSourceFilter === "ALL" || term.source === activeOraSourceFilter)
      .sort((a, b) => compareOraTerms(a.term, b.term));

    // Shared 0..maxFold axis across all terms in this cluster view
    let maxFold = 1;
    for (let i = 0; i < filteredPairs.length; i++) {
      const f = Number(filteredPairs[i].term.foldEnrichment) || 0;
      if (f > maxFold) maxFold = f;
    }

    // Build multi-parameter sort toolbar (Primary -> Secondary -> Tertiary)
    const buildSortControl = (levelIdx, labelText, allowNone) => {
      const crit = oraSortCriteria[levelIdx] || { key: "none", dir: "asc" };
      const optionsHtml =
        (allowNone
          ? `<option value="none" ${crit.key === "none" ? "selected" : ""}>None</option>`
          : "") +
        ORA_SORT_FIELDS.map(
          (f) =>
            `<option value="${escapeHtml(f.key)}" ${
              crit.key === f.key ? "selected" : ""
            }>${escapeHtml(f.label)}</option>`
        ).join("");
      const dirLabel = crit.dir === "desc" ? "&darr;" : "&uarr;";
      const dirTitle = crit.dir === "desc" ? "Descending (click to flip)" : "Ascending (click to flip)";
      const disabledAttr = crit.key === "none" ? "disabled" : "";

      return `
        <div class="ora-sort-level">
          <span class="ora-sort-label">${labelText}</span>
          <select class="ora-sort-select" data-tooltip="Choose column for ${labelText.toLowerCase()} sorting of ORA terms." data-tooltip-hint="false" onchange="window.setOraSortKey(${levelIdx}, this.value)">
            ${optionsHtml}
          </select>
          <button
            type="button"
            class="ora-sort-dir-btn"
            data-tooltip="${dirTitle}"
            data-tooltip-hint="false"
            ${disabledAttr}
            onclick="window.toggleOraSortDir(${levelIdx})"
          >${dirLabel}</button>
        </div>
      `;
    };

    const sortToolbarHtml = `
      <div class="ora-sort-bar">
        ${buildSortControl(0, "Order by", false)}
        ${buildSortControl(1, "Then", true)}
        ${buildSortControl(2, "Then", true)}
        <button type="button" class="ora-sort-reset-btn" data-tooltip="Reset sorting to default (Adj. p ↑, Fold ↓, Overlap ↓)." data-tooltip-hint="false" onclick="window.resetOraSort()">Reset</button>
      </div>
    `;

    const headerSortBadge = (fieldKey) => {
      const idx = oraSortCriteria.findIndex((c) => c && c.key === fieldKey);
      if (idx === -1) return "";
      const arrow = oraSortCriteria[idx].dir === "desc" ? "↓" : "↑";
      const rank = oraSortCriteria.filter((c) => c && c.key !== "none").length > 1 ? `${idx + 1}` : "";
      return `<span class="ora-th-sort-badge">${rank}${arrow}</span>`;
    };

    const rowsHtml = filteredPairs
      .map(({ term: t, origIdx }) => {
        const foldVal = Number(t.foldEnrichment) || 0;
        const ratio = maxFold > 0 ? Math.max(0, Math.min(1, foldVal / maxFold)) : 0;
        const barWidthPct = (ratio * 100).toFixed(2);
        const barColor = foldRatioToColor(ratio);

        const hasPreloadedGenes = Array.isArray(t.genes);
        const genesContent = hasPreloadedGenes ? renderGeneLinksHtml(t.genes, t._geneInfo) : "";
        const onToggleAttr = hasPreloadedGenes
          ? ""
          : `ontoggle="window.loadTermOverlapGenes('${escapeHtml(selected.id)}', ${origIdx}, this)"`;

        return `
          <tr>
            <td><span class="ora-source-badge">${escapeHtml(t.source)}</span></td>
            <td>${getTermLinkHtml(t)}</td>
            <td>
              <div>${escapeHtml(t.name)}</div>
              <details style="margin:4px 0 0 0; padding:0; border:none;" ${onToggleAttr}>
                <summary style="font-size:0.75rem; color:var(--text-subtle); margin:0; font-weight:normal; cursor:pointer;">Genes (${t.overlap})</summary>
                <div class="ora-genes-slot" style="margin-top:4px; line-height:1.5; word-break:break-word;">${genesContent}</div>
              </details>
            </td>
            <td style="white-space:nowrap; font-family:monospace;">
              <button type="button" class="ora-overlap-link" data-tooltip="View ${t.overlap} overlapping genes in ${escapeHtml(selected.name)}." data-tooltip-hint="false" onclick="window.openOraTermGenesPopup('${escapeHtml(selected.id)}', ${origIdx}, 'overlap')">${t.overlap}</button>
              <span style="opacity:0.6;">/</span>
              <button type="button" class="ora-overlap-link" data-tooltip="View ${t.termSize} background genes belonging to ${escapeHtml(t.termId)}." data-tooltip-hint="false" onclick="window.openOraTermGenesPopup('${escapeHtml(selected.id)}', ${origIdx}, 'term')">${t.termSize}</button>
              <span style="opacity:0.6; font-size:0.76rem;">(n=${t.querySize}, N=${t.backgroundSize})</span>
            </td>
            <td style="white-space:nowrap; font-family:monospace;">${formatPValue(t.pValue)}</td>
            <td style="white-space:nowrap; font-family:monospace; font-weight:bold;">${formatPValue(t.pAdj)}</td>
            <td class="ora-fold-cell">
              <div class="ora-fold-wrap" data-tooltip="Fold enrichment: ${foldVal.toFixed(2)}× (scale: 0 to ${maxFold.toFixed(1)}×)." data-tooltip-hint="false">
                <div class="ora-fold-track">
                  <div class="ora-fold-bar" style="width:${barWidthPct}%; background:${barColor};"></div>
                </div>
                <span class="ora-fold-val">${foldVal.toFixed(2)}&times;</span>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    const emptyNotice =
      filteredPairs.length === 0
        ? `<tr><td colspan="7" style="text-align:center; padding:18px; opacity:0.65;">No significant ORA terms at the current adjusted p-value threshold.</td></tr>`
        : "";

    const mtSummary =
      stats.markovTime !== undefined && stats.markovTime !== null
        ? `<strong>Markov Time:</strong> ${escapeHtml(stats.markovTime)} &middot; `
        : "";

    const otherClusters = CLUSTER_STATE.legend.filter((c) => c.id !== selected.id);
    const mergeControlHtml =
      otherClusters.length > 0
        ? `
        <div class="ora-merge-group">
          <select id="ora-merge-target-select" class="ora-sort-select ora-merge-select" data-tooltip="Select a destination cluster to merge this cluster into (keeps destination name & color).">
            <option value="">Merge into...</option>
            ${otherClusters
              .map(
                (c) =>
                  `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)} (${c.count})</option>`
              )
              .join("")}
          </select>
          <button type="button" id="ora-merge-btn" class="ora-small-btn ora-merge-btn" data-tooltip="Merge this cluster's genes into the selected cluster and re-run ORA." onclick="window.mergeClusterIntoSelected('${escapeHtml(
            selected.id
          )}')">Merge</button>
        </div>
      `
        : "";

    contentEl.innerHTML = `
      <div style="font-size:0.84rem; opacity:0.8; margin-bottom:12px;">
        ${mtSummary}<strong>Threshold:</strong> FDR &le; ${escapeHtml(
      stats.pvalThreshold ?? 0.05
    )}${bgLine ? ` &middot; <strong>Background:</strong> ${escapeHtml(bgLine)}` : ""}
      </div>

      <div class="ora-cluster-tabs">${tabsHtml}</div>

      <div class="ora-cluster-toolbar">
        <input
          type="color"
          class="cluster-color-input"
          data-cluster-color-id="${escapeHtml(selected.id)}"
          style="width:28px; height:28px;"
          value="${escapeHtml(selected.color)}"
          data-tooltip="Change this cluster's highlight color."
          data-tooltip-hint="false"
          oninput="window.setClusterColor('${escapeHtml(selected.id)}', this.value, false)"
          onchange="window.setClusterColor('${escapeHtml(selected.id)}', this.value, true)"
        />
        <input
          type="text"
          class="ora-name-input"
          value="${escapeHtml(selected.name)}"
          data-tooltip="Edit to rename this cluster (press Enter to save)."
          data-tooltip-hint="false"
          onchange="window.renameCluster('${escapeHtml(selected.id)}', this.value)"
          onkeydown="if(event.key==='Enter'){this.blur();}"
        />
        <span style="font-size:0.84rem; opacity:0.8; white-space:nowrap;">${selected.count} genes &middot; ${allTerms.length} ORA term${allTerms.length === 1 ? "" : "s"}</span>
        <button type="button" class="ora-small-btn" data-tooltip="Download this cluster's genes and metadata as TSV." onclick="window.exportClusterGenesTSV('${escapeHtml(
          selected.id
        )}')">Export Genes (.tsv)</button>
        <button type="button" class="ora-small-btn" data-tooltip="Download ORA enrichment results for this cluster as TSV." onclick="window.exportClusterOraTSV('${escapeHtml(
          selected.id
        )}')">Export Cluster ORA (.tsv)</button>
        <button type="button" class="ora-small-btn" data-tooltip="Download ORA enrichment results for all active clusters as TSV." onclick="window.exportClusterOraTSV()">Export All ORA (.tsv)</button>
        <button type="button" class="ora-small-btn ora-danger" data-tooltip="Remove this cluster from the active analysis." onclick="window.deleteCluster('${escapeHtml(
          selected.id
        )}')">Delete Cluster</button>
        ${mergeControlHtml}
      </div>

      <div class="ora-source-filters">${filterChipsHtml}</div>
      ${sortToolbarHtml}

      <div style="overflow-x:auto;">
        <table class="ora-table">
          <thead>
            <tr>
              <th class="ora-th-sortable" data-tooltip="Click to sort by Source (Shift+click for secondary sort)." data-tooltip-hint="false" onclick="window.clickOraHeaderSort('source', event)">Source${headerSortBadge("source")}</th>
              <th class="ora-th-sortable" data-tooltip="Click to sort by Term ID (Shift+click for secondary sort)." data-tooltip-hint="false" onclick="window.clickOraHeaderSort('termId', event)">Term ID${headerSortBadge("termId")}</th>
              <th class="ora-th-sortable" data-tooltip="Click to sort by Description (Shift+click for secondary sort)." data-tooltip-hint="false" onclick="window.clickOraHeaderSort('name', event)">Description${headerSortBadge("name")}</th>
              <th class="ora-th-sortable" data-tooltip="Click to sort by Overlap k (Shift+click for secondary sort)." data-tooltip-hint="false" onclick="window.clickOraHeaderSort('overlap', event)">Overlap (k/M)${headerSortBadge("overlap")}</th>
              <th class="ora-th-sortable" data-tooltip="Click to sort by raw p-value (Shift+click for secondary sort)." data-tooltip-hint="false" onclick="window.clickOraHeaderSort('pValue', event)">p-value${headerSortBadge("pValue")}</th>
              <th class="ora-th-sortable" data-tooltip="Click to sort by BH-adjusted p-value (Shift+click for secondary sort)." data-tooltip-hint="false" onclick="window.clickOraHeaderSort('pAdj', event)">Adj. p (FDR)${headerSortBadge("pAdj")}</th>
              <th class="ora-fold-header ora-th-sortable" data-tooltip="Click to sort by Fold enrichment (Shift+click for secondary sort)." data-tooltip-hint="false" onclick="window.clickOraHeaderSort('foldEnrichment', event)">
                <div>Fold${headerSortBadge("foldEnrichment")}</div>
                <div class="ora-fold-axis-labels"><span>0</span><span>${maxFold.toFixed(1)}&times;</span></div>
              </th>
            </tr>
          </thead>
          <tbody>${rowsHtml}${emptyNotice}</tbody>
        </table>
      </div>
    `;
  }

  window.selectOraClusterTab = function (clusterId) {
    activeOraClusterId = String(clusterId);
    renderOraModalContent();
  };

  window.setOraSourceFilter = function (src) {
    activeOraSourceFilter = String(src || "ALL");
    renderOraModalContent();
  };

  window.setOraSortKey = function (levelIdx, fieldKey) {
    const idx = Number(levelIdx);
    if (!Number.isInteger(idx) || idx < 0 || idx > 2) return;
    const key = String(fieldKey || "none");
    oraSortCriteria[idx] = {
      key,
      dir: key === "none" ? "asc" : getSortFieldDefaultDir(key),
    };
    renderOraModalContent();
  };

  window.toggleOraSortDir = function (levelIdx) {
    const idx = Number(levelIdx);
    if (!oraSortCriteria[idx] || oraSortCriteria[idx].key === "none") return;
    oraSortCriteria[idx].dir = oraSortCriteria[idx].dir === "asc" ? "desc" : "asc";
    renderOraModalContent();
  };

  window.resetOraSort = function () {
    oraSortCriteria = [
      { key: "pAdj", dir: "asc" },
      { key: "foldEnrichment", dir: "desc" },
      { key: "overlap", dir: "desc" },
    ];
    renderOraModalContent();
  };

  window.clickOraHeaderSort = function (fieldKey, evt) {
    const key = String(fieldKey || "");
    if (!key) return;
    const isShift = Boolean(evt && evt.shiftKey);

    if (isShift) {
      // Shift+click updates secondary sort criterion
      if (oraSortCriteria[1] && oraSortCriteria[1].key === key) {
        oraSortCriteria[1].dir = oraSortCriteria[1].dir === "asc" ? "desc" : "asc";
      } else {
        oraSortCriteria[1] = { key, dir: getSortFieldDefaultDir(key) };
      }
    } else {
      // Normal click toggles direction if already primary, otherwise promotes to primary
      if (oraSortCriteria[0] && oraSortCriteria[0].key === key) {
        oraSortCriteria[0].dir = oraSortCriteria[0].dir === "asc" ? "desc" : "asc";
      } else {
        const rest = oraSortCriteria.filter((c) => c && c.key !== key);
        oraSortCriteria = [
          { key, dir: getSortFieldDefaultDir(key) },
          rest[0] || { key: "none", dir: "asc" },
          rest[1] || { key: "none", dir: "asc" },
        ];
      }
    }
    renderOraModalContent();
  };

  window.inspectGeneFromOra = function (geneId) {
    isOraModalOpen = false;
    if (typeof window.selectNode === "function") {
      window.selectNode(geneId);
    }
  };

  window.openClusterOraModal = function (clusterId = null) {
    if (!CLUSTER_STATE.legend || CLUSTER_STATE.legend.length === 0) return;
    if (clusterId && CLUSTER_STATE.byId.has(String(clusterId))) {
      activeOraClusterId = String(clusterId);
    } else if (!activeOraClusterId || !CLUSTER_STATE.byId.has(String(activeOraClusterId))) {
      activeOraClusterId = CLUSTER_STATE.legend[0].id;
    }

    isOraModalOpen = true;
    const box = document.getElementById("detail-box");
    const overlay = document.getElementById("detail-overlay");
    if (box) box.style.display = "flex";
    if (overlay) overlay.style.display = "block";
    const tooltip = document.getElementById("tooltip");
    if (tooltip) tooltip.style.display = "none";

    renderOraModalContent();
  };

  window.refreshOraModalForTheme = function () {
    if (isOraModalOpen && !isInspectingGeneFromPopup) {
      renderOraModalContent();
    }
    if (oraGenesPopupState) {
      renderOraGenesPopup();
    }
  };

  // =========================================================================
  // PROMOTER-BINDING MOTIFS CONTROLLER (Analyze -> Promoter-Binding Motifs)
  // =========================================================================

  function updateMotifSummary(html, variant = "normal", showClear = true) {
    const panel = document.getElementById("pbm-results-panel");
    const summaryEl = document.getElementById("pbm-status-summary");
    if (!panel || !summaryEl) return;

    summaryEl.classList.remove("cd-status-empty", "cd-status-error");
    if (!html) {
      panel.style.display = "none";
      return;
    }

    panel.style.display = "block";
    if (variant === "empty") summaryEl.classList.add("cd-status-empty");
    if (variant === "error") summaryEl.classList.add("cd-status-error");
    summaryEl.innerHTML = html;

    const exportBtn = document.getElementById("pbm-export-btn");
    if (exportBtn) exportBtn.style.display = showClear ? "block" : "none";
    const clearBtn = panel.querySelector(".btn-clear");
    if (clearBtn) clearBtn.style.display = showClear ? "block" : "none";
  }

  /**
   * Executes Promoter-Binding Motif regulation discovery on the currently displayed graph,
   * replacing any previous regulation results and displaying Regulation in the Edge Legend.
   */
  window.runPromoterMotifAnalysisUI = async function () {
    const checks = Array.from(document.querySelectorAll(".pbm-source-check"));
    const selectedSources = checks.filter((c) => c.checked).map((c) => c.value);

    if (selectedSources.length === 0) {
      updateMotifSummary(
        "Please select at least one motif source before running the search.",
        "error",
        Boolean(window.REGULATION_STATE && window.REGULATION_STATE.isAvailable)
      );
      return;
    }

    const runBtn = document.getElementById("pbm-run-btn");
    if (runBtn) {
      runBtn.disabled = true;
      runBtn.textContent = "RUNNING...";
    }
    if (document.body && document.body.classList) {
      document.body.classList.add("is-loading");
    }

    try {
      // Immediately clear all previous regulation edges, legend item, and canvas arrows BEFORE running analysis
      window.clearPromoterMotifAnalysis(false);
      await new Promise((resolve) => {
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => setTimeout(resolve, 20));
        } else {
          setTimeout(resolve, 20);
        }
      });

      // Query strictly the visible graph with only the newly selected motif sources
      const { matchedEdgesCount, scannedEdgesCount } = await window.fetchRegulationEdges(
        selectedSources,
        true
      );

      window.REGULATION_STATE.sources = selectedSources;
      window.REGULATION_STATE.edgeCount = matchedEdgesCount;

      if (matchedEdgesCount > 0) {
        window.REGULATION_STATE.isAvailable = true;
        VISIBILITY_STATE.EdgeBoth = 2; // Appear immediately in show state
        updateMotifSummary(
          `<div><strong>${matchedEdgesCount.toLocaleString()}</strong> regulatory edge${
            matchedEdgesCount === 1 ? "" : "s"
          } found <span style="opacity:0.75;">(out of ${scannedEdgesCount.toLocaleString()} edges)</span></div>
          <div style="font-size:0.74rem; opacity:0.8; margin-top:4px;">Sources: ${escapeHtml(
            selectedSources.join(", ")
          )}</div>`,
          "normal",
          true
        );
      } else {
        window.REGULATION_STATE.isAvailable = false;
        VISIBILITY_STATE.EdgeBoth = 0;
        updateMotifSummary(
          `No promoter-binding motif occurrences found across ${scannedEdgesCount.toLocaleString()} visible edge${
            scannedEdgesCount === 1 ? "" : "s"
          } for the selected source${selectedSources.length === 1 ? "" : "s"}.`,
          "empty",
          false
        );
      }

      if (typeof window.reapplyColors === "function") {
        window.reapplyColors();
      }
    } catch (err) {
      console.error("Promoter-Binding Motifs analysis failed:", err);
      window.REGULATION_STATE.isAvailable = false;
      VISIBILITY_STATE.EdgeBoth = 0;
      if (typeof window.reapplyColors === "function") window.reapplyColors();
      updateMotifSummary(
        escapeHtml(err.message || "Promoter-binding motif search failed."),
        "error",
        false
      );
    } finally {
      if (runBtn) {
        runBtn.disabled = false;
        runBtn.textContent = "GO";
      }
      if (document.body && document.body.classList) {
        document.body.classList.remove("is-loading");
      }
    }
  };

  /**
   * Clears all regulation edges from memory and removes Regulation from the edge legend.
   */
  window.clearPromoterMotifAnalysis = function (silent = false) {
    if (typeof window.resetAllRegulationEdges === "function") {
      window.resetAllRegulationEdges();
    }
    if (typeof window.REGULATION_STATE !== "undefined") {
      window.REGULATION_STATE.isAvailable = false;
      window.REGULATION_STATE.sources = [];
      window.REGULATION_STATE.edgeCount = 0;
    }
    if (typeof VISIBILITY_STATE !== "undefined") {
      VISIBILITY_STATE.EdgeBoth = 0;
    }
    updateMotifSummary(null);
    if (!silent && typeof window.reapplyColors === "function") {
      window.reapplyColors();
    }
  };

  // Track modal open state cleanly when closeDetails is invoked
  window.addEventListener("DOMContentLoaded", () => {
    const origClose = window.closeDetails;
    if (typeof origClose === "function") {
      window.closeDetails = function () {
        if (isInspectingGeneFromPopup && oraGenesPopupState) {
          isInspectingGeneFromPopup = false;
          const box = document.getElementById("detail-box");
          const overlay = document.getElementById("detail-overlay");
          if (overlay) overlay.style.zIndex = "";
          if (box) box.style.zIndex = "";
          if (isOraModalOpen) {
            renderOraModalContent();
            return;
          }
        }
        isOraModalOpen = false;
        window.closeOraTermGenesPopup();
        return origClose.apply(this, arguments);
      };
    }
  });
})();

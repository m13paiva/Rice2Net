/**
 * data.js - Data Ingestion, Filtering, and API Integration Module
 * 
 * Handles network data initialization from the backend API, batch regulation edge fetching,
 * functional cluster metadata loading, node metadata hydration, and subnetwork filtering.
 */

window.__APP_CORE__ = window.__APP_CORE__ || {};

window.IS_IMPORTED_NETWORK = false;
window.IS_FILTERED_NETWORK = false;

/** Dynamic CSS rule to control cluster legend display based on network availability */
const clusterStyle = document.createElement("style");
clusterStyle.innerHTML = `body.hide-clusters #legend-clusters { display: none !important; }`;
document.head.appendChild(clusterStyle);

/**
 * Updates cluster legend availability state based on filtering and custom import status.
 */
window.updateClusterAvailability = function () {
  if (
    (CLUSTER_STATE.source === "discovered" || CLUSTER_STATE.source === "imported") &&
    CLUSTER_STATE.legend.length > 0
  ) {
    window.CLUSTERS_ENABLED = true;
    CLUSTER_STATE.isAvailable = true;
    document.body.classList.remove("hide-clusters");
    if (typeof window.renderClusterLegend === "function") window.renderClusterLegend();
    return;
  }

  if (!window.CLUSTERS_ENABLED || CLUSTER_STATE.legend.length === 0) {
    CLUSTER_STATE.isAvailable = false;
    document.body.classList.add("hide-clusters");
    if (CLUSTER_STATE.active.size > 0) CLUSTER_STATE.active.clear();
    if (typeof window.renderClusterLegend === "function") window.renderClusterLegend();
    return;
  }

  const isFiltered = window.IS_FILTERED_NETWORK || (nodes.length > 0 && RAW_DATA.nodes && nodes.length < RAW_DATA.nodes.length);
  CLUSTER_STATE.isAvailable = !(window.IS_IMPORTED_NETWORK || isFiltered);

  if (!CLUSTER_STATE.isAvailable) {
    document.body.classList.add("hide-clusters");
    if (CLUSTER_STATE.active.size > 0) {
        CLUSTER_STATE.active.clear();
        if (typeof window.reapplyColors === "function") window.reapplyColors();
    }
  } else {
    document.body.classList.remove("hide-clusters");
    if (typeof window.renderClusterLegend === "function") window.renderClusterLegend();
  }
};

/**
 * Builds an adjacency matrix mapping node IDs to their connected neighbors and link indices.
 * @param {Array<Object>} nodeList - Array of node objects.
 * @param {Array<Object>} linkList - Array of edge link objects.
 * @returns {Map<string, Array<{n: string, idx: number}>>} Adjacency map.
 */
function buildAdjacency(nodeList, linkList) {
  const adj = new Map();
  nodeList.forEach((n) => adj.set(String(n.id), []));

  linkList.forEach((l, idx) => {
    const s = String(l.source?.id || l.source);
    const t = String(l.target?.id || l.target);
    if (adj.has(s) && adj.has(t)) {
      adj.get(s).push({ n: t, idx });
      adj.get(t).push({ n: s, idx });
    }
  });

  return adj;
}

/**
 * Returns a cached adjacency map for the full active master topology (RAW_DATA.nodes/links),
 * rebuilding only when RAW_DATA.links reference changes (init, import, or revert).
 * @returns {Map<string, Array<{n: string, idx: number}>>} Full adjacency map.
 */
function getFullAdjacency() {
  if (
    RAW_DATA.fullAdjacency &&
    RAW_DATA._fullAdjacencyLinksRef === RAW_DATA.links
  ) {
    return RAW_DATA.fullAdjacency;
  }
  RAW_DATA.fullAdjacency = buildAdjacency(
    RAW_DATA.nodes || [],
    RAW_DATA.links || []
  );
  RAW_DATA._fullAdjacencyLinksRef = RAW_DATA.links;
  return RAW_DATA.fullAdjacency;
}

/**
 * Determines whether a node is currently visible and interactive (eligible for quadtree hit-testing).
 * @param {Object} n - Node object.
 * @returns {boolean} True if node is visible and interactive.
 */
window.isNodeInteractive = function (n) {
  if (!n || n.isDummy || String(n.id).startsWith("__dummy")) return false;
  if (n.x == null || n.y == null) return false;
  if (n.color === CONFIG.visuals.colors.Transparent) return false;
  if (n.isRogue && !VISIBILITY_STATE.Rogue) return false;
  return true;
};

/**
 * Rebuilds the spatial quadtree containing only currently visible/interactive nodes
 * so hidden or Z-Score-filtered nodes cannot be hovered, clicked, or block underlying edges.
 */
window.rebuildInteractiveQuadtree = function () {
  if (typeof d3 === "undefined") return;
  const interactiveNodes = [];
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (window.isNodeInteractive(n)) {
      interactiveNodes.push(n);
    }
  }
  quadtree = d3
    .quadtree()
    .x((d) => d.x)
    .y((d) => d.y)
    .addAll(interactiveNodes);
};

/**
 * Applies Z-Score threshold filtering (when enabled) and target gene isolation
 * to update active graph nodes and links.
 */
window.applyEdgeFilter = function () {
  if (typeof window.invalidateEdgeLayerCache === "function") {
    window.invalidateEdgeLayerCache();
  }
  if (
    !window.HAS_LOADED_NETWORK &&
    (!RAW_DATA.workingNodes || RAW_DATA.workingNodes.length === 0) &&
    (!RAW_DATA.nodes || RAW_DATA.nodes.length === 0)
  ) {
    return;
  }

  const zEnabled = typeof ZSCORE_STATE !== "undefined" && ZSCORE_STATE.enabled;
  const threshold = zEnabled ? ZSCORE_STATE.threshold : -Infinity;

  // Clear stale hover state so filtered-out edges/nodes cannot stay highlighted or clicked
  if (typeof HOVERED_EDGE !== "undefined") HOVERED_EDGE = null;
  const tooltipEl = document.getElementById("tooltip");
  if (tooltipEl) tooltipEl.style.display = "none";
  if (typeof canvas !== "undefined" && canvas && canvas.classList) {
    canvas.classList.remove("hovering");
  }

  let sourceNodes = RAW_DATA.workingNodes;
  if (!sourceNodes) {
    sourceNodes = RAW_DATA.nodes.map((n) => ({ ...n }));
    RAW_DATA.workingNodes = sourceNodes;
  }

  const sourceLinks = RAW_DATA.workingLinks || RAW_DATA.links;
  const nodeMap = new Map();
  const counts = new Map();
  for (let i = 0; i < sourceNodes.length; i++) {
    const n = sourceNodes[i];
    const idStr = String(n.id);
    nodeMap.set(idStr, n);
    counts.set(idStr, 0);
  }

  const nextLinks = [];
  for (let i = 0; i < sourceLinks.length; i++) {
    const l = sourceLinks[i];
    if (zEnabled) {
      const zVal =
        l.z_score !== undefined && l.z_score !== null && l.z_score !== ""
          ? Number(l.z_score)
          : null;
      if (zVal === null || !Number.isFinite(zVal) || zVal < threshold) continue;
    }

    const sId = String(l.source?.id || l.source);
    const tId = String(l.target?.id || l.target);
    const sNode = nodeMap.get(sId);
    const tNode = nodeMap.get(tId);
    if (!sNode || !tNode) continue;

    counts.set(sId, (counts.get(sId) || 0) + 1);
    counts.set(tId, (counts.get(tId) || 0) + 1);

    nextLinks.push({
      source: sNode,
      target: tNode,
      weight: l.weight,
      z_score: l.z_score !== undefined && l.z_score !== null ? l.z_score : null,
      sign: l.sign || null,
      has_interacts: l.has_interacts !== undefined ? l.has_interacts : true,
      has_regulates: l.has_regulates || false,
      directions: l.directions || null,
      binds: l.binds || null,
      reg_matched: l.reg_matched || false,
    });
  }
  links = nextLinks;

  const textInput = document.getElementById("target-input");
  const text = textInput ? textInput.value : "";
  const rawTargets = window.parseRawTargets
    ? window.parseRawTargets(text)
    : text.split(/[\r\n,\t]+/).map((s) => s.trim()).filter(Boolean);
  const targetSet = window.resolveTargetIds
    ? window.resolveTargetIds(rawTargets)
    : new Set(rawTargets);
  const isTargeted = targetSet.size > 0;

  const nextNodes = [];
  let hasUnplacedRogue = false;
  for (let i = 0; i < sourceNodes.length; i++) {
    const n = sourceNodes[i];
    const idStr = String(n.id);
    const deg = counts.get(idStr) || 0;
    n.deg = deg;
    if (deg > 0) {
      n.isRogue = false;
      n.dashed = false;
    } else {
      n.isRogue = true;
      n.dashed = true;
      if (n.x == null || n.y == null) hasUnplacedRogue = true;
    }
    nextNodes.push(n);
  }
  nodes = nextNodes;

  if (hasUnplacedRogue && typeof window.positionUnplacedRogueNodes === "function") {
    window.positionUnplacedRogueNodes();
  }

  if (typeof updateVisualProps === "function") updateVisualProps();

  const isZThresholdChanged =
    zEnabled && Math.abs(threshold - ZSCORE_STATE.defaultThreshold) > 1e-6;
  window.IS_FILTERED_NETWORK =
    (!window.IS_IMPORTED_NETWORK && !window.IS_GLOBAL_LOADED) ||
    RAW_DATA.workingLinks !== null ||
    isTargeted ||
    isZThresholdChanged;
  window.updateClusterAvailability();

  if (
    !zEnabled &&
    sourceLinks === RAW_DATA.links &&
    links.length === RAW_DATA.links.length &&
    RAW_DATA.fullAdjacency &&
    RAW_DATA._fullAdjacencyLinksRef === RAW_DATA.links
  ) {
    RAW_DATA.adjacency = RAW_DATA.fullAdjacency;
  } else {
    RAW_DATA.adjacency = buildAdjacency(nodes, links);
  }

  if (typeof simulation !== "undefined" && simulation) {
    simulation.nodes(nodes);
    simulation.force("link").links(links);
    if (typeof isSimRunning !== "undefined" && isSimRunning) simulation.alpha(0.3).restart();
    else simulation.stop();
  }

  if (typeof window.reapplyColors === "function") {
    window.reapplyColors();
  } else {
    if (typeof updateVisualProps === "function") updateVisualProps();
    window.rebuildInteractiveQuadtree();
    if (typeof window.updateActiveCounts === "function") window.updateActiveCounts();
    if (typeof window.updateTargetCounts === "function") window.updateTargetCounts();
    if (typeof window.draw === "function") requestAnimationFrame(window.draw);
  }
};

/**
 * Resets all cached regulatory annotations on active, working, raw, and embedded edges.
 */
window.resetAllRegulationEdges = function () {
  const clearArr = (arr) => {
    if (!Array.isArray(arr)) return;
    for (let i = 0; i < arr.length; i++) {
      const e = arr[i];
      if (!e) continue;
      e.has_regulates = false;
      e.directions = null;
      e.reg_matched = false;
      delete e.clicked_src;
      delete e.clicked_tgt;
    }
  };
  clearArr(links);
  if (RAW_DATA) {
    clearArr(RAW_DATA.links);
    clearArr(RAW_DATA.workingLinks);
    clearArr(RAW_DATA.embeddedLinks);
  }
  if (typeof HOVERED_EDGE !== "undefined") {
    HOVERED_EDGE = null;
  }
};

/**
 * Batches and fetches promoter-binding motif regulatory directions via RICE2NET_API
 * strictly on edges connecting currently visible nodes, filtered by selected motif sources.
 * @param {Array<string>|null} sources - Selected motif database source names.
 * @param {boolean} resetPrevious - Forget previous regulation results before scanning (default true).
 * @returns {Promise<{ matchedEdgesCount: number, scannedEdgesCount: number }>}
 */
window.fetchRegulationEdges = async function (sources = null, resetPrevious = true) {
  if (resetPrevious) {
    window.resetAllRegulationEdges();
  }

  // Strictly select edges whose endpoints are currently visible on the graph
  const visibleNodeSet = new Set();
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n || n.isDummy || String(n.id).startsWith("__dummy")) continue;
    if (n.isRogue && !VISIBILITY_STATE.Rogue) continue;
    if (n.color === CONFIG.visuals.colors.Transparent) continue;
    visibleNodeSet.add(String(n.id));
  }

  const pendingEdges = links.filter((l) => {
    if (!resetPrevious && l.reg_matched) return false;
    const sId = String(l.source?.id || l.source);
    const tId = String(l.target?.id || l.target);
    return visibleNodeSet.has(sId) && visibleNodeSet.has(tId);
  });

  if (pendingEdges.length === 0) {
    return { matchedEdgesCount: 0, scannedEdgesCount: 0 };
  }

  const loader = document.getElementById("loader");
  const loaderText = document.getElementById("loader-text");
  const progressBar = document.getElementById("progress-bar");

  if (loader) loader.style.display = "block";
  if (progressBar) progressBar.style.width = "0%";
  if (loaderText) loaderText.innerText = "FETCHING PROMOTER-BINDING MOTIF OCCURRENCES... 0%";

  const batchSize = 500;
  const totalBatches = Math.ceil(pendingEdges.length / batchSize);

  const pendingByQueryKey = new Map();
  pendingEdges.forEach((l) => {
    const sNodeId = String(l.source?.id || l.source);
    const tNodeId = String(l.target?.id || l.target);
    const sQueryId = String(l.source?.rap_id || sNodeId);
    const tQueryId = String(l.target?.rap_id || tNodeId);
    const key = `${sQueryId}-${tQueryId}`;
    if (!pendingByQueryKey.has(key)) pendingByQueryKey.set(key, []);
    pendingByQueryKey.get(key).push({
      edge: l,
      sNodeId,
      tNodeId,
      sQueryId,
      tQueryId,
    });
  });

  const fullAdj = getFullAdjacency();
  const findRawEdge = (sId, tId) => {
    const neighbors = fullAdj.get(sId);
    if (!neighbors || !RAW_DATA.links) return null;
    for (let i = 0; i < neighbors.length; i++) {
      if (neighbors[i].n === tId) {
        return RAW_DATA.links[neighbors[i].idx] || null;
      }
    }
    return null;
  };

  // Index workingLinks by canonical endpoint pair so regulation annotations survive Z-Score re-filtering in subnetwork mode
  const workingEdgeByPair = new Map();
  if (Array.isArray(RAW_DATA.workingLinks)) {
    for (let i = 0; i < RAW_DATA.workingLinks.length; i++) {
      const wl = RAW_DATA.workingLinks[i];
      if (!wl) continue;
      const ws = String(wl.source?.id || wl.source);
      const wt = String(wl.target?.id || wl.target);
      const pKey = ws < wt ? `${ws}|${wt}` : `${wt}|${ws}`;
      workingEdgeByPair.set(pKey, wl);
    }
  }
  const findWorkingEdge = (sId, tId) => {
    if (workingEdgeByPair.size === 0) return null;
    const pKey = sId < tId ? `${sId}|${tId}` : `${tId}|${sId}`;
    return workingEdgeByPair.get(pKey) || null;
  };

  let matchedEdgesCount = 0;

  try {
    for (let i = 0; i < totalBatches; i++) {
      const start = i * batchSize;
      const end = Math.min(start + batchSize, pendingEdges.length);
      const batch = pendingEdges.slice(start, end);

      const pairs = batch.map((l) => ({
        s: String(l.source?.rap_id || l.source?.id || l.source),
        t: String(l.target?.rap_id || l.target?.id || l.target),
      }));

      const data = await window.RICE2NET_API.checkRegulates(pairs, sources);

      (data.edges || []).forEach((e) => {
        const key = `${e.original_s}-${e.original_t}`;
        const matches = pendingByQueryKey.get(key);
        if (!matches) return;

        matches.forEach(({ edge, sNodeId, tNodeId, sQueryId, tQueryId }) => {
          const mappedDirs = (e.directions || []).map((d) => {
            let src = d.src;
            let tgt = d.tgt;
            if (d.src === sQueryId && d.tgt === tQueryId) {
              src = sNodeId;
              tgt = tNodeId;
            } else if (d.src === tQueryId && d.tgt === sQueryId) {
              src = tNodeId;
              tgt = sNodeId;
            }
            return { src, tgt };
          });

          const hasReg = mappedDirs.length > 0;
          if (hasReg && !edge.has_regulates) matchedEdgesCount++;
          edge.has_regulates = hasReg;
          edge.directions = mappedDirs;

          const rawEdge = findRawEdge(sNodeId, tNodeId);
          if (rawEdge && rawEdge !== edge) {
            rawEdge.has_regulates = hasReg;
            rawEdge.directions = mappedDirs;
          }
          const workEdge = findWorkingEdge(sNodeId, tNodeId);
          if (workEdge && workEdge !== edge) {
            workEdge.has_regulates = hasReg;
            workEdge.directions = mappedDirs;
          }
        });
      });

      batch.forEach((l) => {
        l.reg_matched = true;
        const sId = String(l.source?.id || l.source);
        const tId = String(l.target?.id || l.target);
        const rawEdge = findRawEdge(sId, tId);
        if (rawEdge) rawEdge.reg_matched = true;
        const workEdge = findWorkingEdge(sId, tId);
        if (workEdge) workEdge.reg_matched = true;
      });

      if (loaderText && progressBar) {
        const pct = Math.round(((i + 1) / totalBatches) * 100);
        loaderText.innerText = `FETCHING PROMOTER-BINDING MOTIF OCCURRENCES... ${pct}%`;
        progressBar.style.width = `${pct}%`;
      }

      if (totalBatches > 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
    }

    if (typeof window.draw === "function") requestAnimationFrame(window.draw);
    return { matchedEdgesCount, scannedEdgesCount: pendingEdges.length };
  } catch (e) {
    throw new Error(`Promoter-binding motif search failed: ${e.message}`);
  } finally {
    if (loader) loader.style.display = "none";
  }
};

/**
 * Loads precomputed global functional cluster definitions, colors, and ORA terms via RICE2NET_API.
 */
async function loadClusters() {
  CLUSTER_STATE.active.clear();
  CLUSTER_STATE.legend = [];
  CLUSTER_STATE.data.clear();
  if (CLUSTER_STATE.byId) CLUSTER_STATE.byId.clear();
  CLUSTER_STATE.source = null;
  CLUSTER_STATE.lastStats = null;

  const isDemo =
    window.RICE2NET_API &&
    typeof window.RICE2NET_API.isDemoMode === "function" &&
    window.RICE2NET_API.isDemoMode();

  if (!window.CLUSTERS_ENABLED || isDemo) {
    window.updateClusterAvailability();
    return;
  }

  const loaderText = document.getElementById("loader-text");
  if (loaderText) loaderText.innerText = "LOADING CLUSTERS...";

  try {
    const data = await window.RICE2NET_API.getClusters();
    if (data && Array.isArray(data.clusters) && data.clusters.length > 0) {
      CLUSTER_STATE.source = "db";
      const meta = data.meta || {};
      CLUSTER_STATE.lastStats = {
        totalModulesDetected: data.clusters.length,
        enrichedClustersCount: data.clusters.length,
        markovTime: meta.markovTime ?? 1.5,
        pvalThreshold: meta.pvalThreshold ?? 0.05,
        background: {
          mode: meta.backgroundMode === "none" ? "none" : "global",
          annotatedOnly: meta.annotatedOnly !== false,
          rawBackgroundSize: (RAW_DATA && RAW_DATA.nodes ? RAW_DATA.nodes.length : nodes.length) || 0,
        },
      };

      data.clusters.forEach((cluster, index) => {
        const id = String(cluster.id || `db_${index + 1}`);
        const name = cluster.name;
        const baseColor = cluster.color ? String(cluster.color).trim() : null;
        const color =
          typeof window.resolveClusterColorForTheme === "function"
            ? window.resolveClusterColorForTheme({ baseColor, userPickedColor: false }, index, THEME)
            : baseColor ||
              CONFIG.visuals.colors.Clusters[index % CONFIG.visuals.colors.Clusters.length];
        const geneList = Array.isArray(cluster.genes) ? cluster.genes.map(String) : [];
        const termList = Array.isArray(cluster.terms) ? cluster.terms : [];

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
          topTerm: cluster.topTerm || (termList.length > 0 ? termList[0] : null),
          termsCount: cluster.termsCount ?? termList.length,
          terms: termList,
        };
        CLUSTER_STATE.active.add(id);
        CLUSTER_STATE.legend.push(entry);
        if (CLUSTER_STATE.byId) CLUSTER_STATE.byId.set(id, entry);

        geneList.forEach((geneId) => {
          CLUSTER_STATE.data.set(geneId, id);
        });
      });

      if (typeof window.updateCommunityDiscoverySummary === "function") {
        window.updateCommunityDiscoverySummary();
      }
    }
  } catch (e) {
    console.error("Cluster API load failed:", e);
  }

  window.updateClusterAvailability();
}

/**
 * Hydrates local node metadata from database nodes mapping.
 */
async function hydrateMetadata() {
  const loaderText = document.getElementById("loader-text");
  if (loaderText) loaderText.innerText = "APPLYING METADATA...";
  await new Promise(r => setTimeout(r, 50));

  const normKey = (s) => String(s || "").trim().toLowerCase();
  const normMsu = (s) => normKey(s).replace(/^loc_/, "").replace(/\.\d+$/, "");
  const normRap = (s) => normKey(s).replace(/^(os\d{2})t(\d{7})(-\d+)?$/, "$1g$2");

  const dbMap = new Map();
  if (RAW_DATA.dbNodes) {
    RAW_DATA.dbNodes.forEach(n => {
      const idKey = normKey(n.id);
      if (idKey) dbMap.set(idKey, n);
      if (n.msu_id && n.msu_id !== ".") {
        String(n.msu_id).split(/[,;\s]+/).map(s => s.trim()).filter(Boolean).forEach(part => {
          const pk = normKey(part);
          if (pk) dbMap.set(pk, n);
          const noIso = pk.replace(/\.\d+$/, "");
          if (noIso) dbMap.set(noIso, n);
          const stripped = normMsu(part);
          if (stripped) dbMap.set(stripped, n);
        });
      }
      if (n.identifier && n.identifier !== ".") {
        const ik = normKey(n.identifier);
        if (ik && !dbMap.has(ik)) dbMap.set(ik, n);
      }
      if (n.symbol && n.symbol !== ".") {
        const sk = normKey(n.symbol);
        if (sk && !dbMap.has(sk)) dbMap.set(sk, n);
      }
    });
  }

  const lookupDb = (val) => {
    if (!val || val === ".") return null;
    const k = normKey(val);
    if (dbMap.has(k)) return dbMap.get(k);
    const rk = normRap(val);
    if (dbMap.has(rk)) return dbMap.get(rk);
    const mk = normMsu(val);
    if (dbMap.has(mk)) return dbMap.get(mk);
    return null;
  };

  const unresolvedNodes = [];
  nodes.forEach((n) => {
    n.metadata = n.metadata || {};
    n.tfDetail = n.tfDetail || [];
    n.keggDetail = n.keggDetail || [];
    n.symbol = n.symbol || "";
    n.originalType = n.originalType || "Gene";

    const dbInfo = lookupDb(n.id) || lookupDb(n.rap_id) || lookupDb(n.msu_id) || lookupDb(n.identifier);
    if (dbInfo) {
      n.originalType = dbInfo.originalType || n.originalType;
      n.symbol = dbInfo.symbol || n.symbol;
      if (dbInfo.id) {
        n.rap_id = n.rap_id || dbInfo.id;
        n.metadata["RAP_ID"] = dbInfo.id;
      }
      if (dbInfo.msu_id) {
        n.msu_id = n.msu_id || dbInfo.msu_id;
        n.metadata["MSU_ID"] = dbInfo.msu_id;
      }
      if (dbInfo.identifier) {
        n.identifier = n.identifier || dbInfo.identifier;
        n.metadata["Identifier"] = dbInfo.identifier;
      }
    } else {
      unresolvedNodes.push(n);
    }

    if (n.rap_id) n.metadata["RAP_ID"] = n.rap_id;
    if (n.identifier) n.metadata["Identifier"] = n.identifier;
    if (n.msu_id) n.metadata["MSU_ID"] = n.msu_id;

    if (window.applyNodeTypeStyling) window.applyNodeTypeStyling(n);
  });

  // When the global network hasn't been loaded into RAW_DATA.dbNodes, resolve imported node types & aliases on demand via API
  if (
    unresolvedNodes.length > 0 &&
    window.RICE2NET_API &&
    typeof window.RICE2NET_API.resolveNodes === "function"
  ) {
    try {
      const candidateTokens = [];
      const seenTokens = new Set();
      const pushTok = (val) => {
        if (!val || val === "." || val === "-") return;
        const s = String(val).trim();
        if (s && !seenTokens.has(s)) {
          seenTokens.add(s);
          candidateTokens.push(s);
        }
      };

      unresolvedNodes.forEach((n) => {
        pushTok(n.id);
        pushTok(n.rap_id);
        pushTok(n.msu_id);
        pushTok(n.identifier);
      });

      const resolvedByToken = Object.create(null);
      const CHUNK_SIZE = 2000;
      for (let i = 0; i < candidateTokens.length; i += CHUNK_SIZE) {
        const chunk = candidateTokens.slice(i, i + CHUNK_SIZE);
        const res = await window.RICE2NET_API.resolveNodes(chunk);
        const mapObj = (res && res.resolvedById) || {};
        Object.keys(mapObj).forEach((k) => {
          resolvedByToken[k] = mapObj[k];
        });
      }

      unresolvedNodes.forEach((n) => {
        const info =
          resolvedByToken[String(n.id || "").trim()] ||
          resolvedByToken[String(n.rap_id || "").trim()] ||
          resolvedByToken[String(n.msu_id || "").trim()] ||
          resolvedByToken[String(n.identifier || "").trim()];
        if (!info) return;

        n.originalType = info.originalType || n.originalType;
        n.symbol = info.symbol && info.symbol !== "." ? info.symbol : n.symbol;
        if (info.id) {
          n.rap_id = n.rap_id || info.id;
          n.metadata["RAP_ID"] = info.id;
        }
        if (info.msu_id && info.msu_id !== ".") {
          n.msu_id = n.msu_id || info.msu_id;
          n.metadata["MSU_ID"] = info.msu_id;
        }
        if (info.identifier && info.identifier !== ".") {
          n.identifier = n.identifier || info.identifier;
          n.metadata["Identifier"] = info.identifier;
        }
        if (window.applyNodeTypeStyling) window.applyNodeTypeStyling(n);
      });
    } catch (err) {
      console.warn("On-demand node metadata resolution failed:", err);
    }
  }
}

/**
 * Caches a metadata snapshot for all active nodes.
 */
function cacheMetaSnapshot() {
  RAW_DATA.metaById = new Map(
    nodes.map((n) => [
      String(n.id),
      {
        originalType: n.originalType || "Gene",
        symbol: n.symbol || "",
        rap_id: n.rap_id || (n.metadata && n.metadata.RAP_ID) || "",
        identifier: n.identifier || (n.metadata && n.metadata.Identifier) || "",
        msu_id: n.msu_id || (n.metadata && n.metadata.MSU_ID) || "",
        metadata: n.metadata ? { ...n.metadata } : {},
        tfDetail: Array.isArray(n.tfDetail) ? n.tfDetail.map((x) => ({ ...x })) : [],
        keggDetail: Array.isArray(n.keggDetail) ? n.keggDetail.map((x) => ({ ...x })) : [],
      },
    ]),
  );
}

/** Fallback node type styling function */
window.applyTypeStyling = window.applyTypeStyling || function (n) {
  if (n.originalType === "TF") {
    n.color = CONFIG?.visuals?.colors?.TF || "#d62728";
    n.shape = "diamond";
    n.typeLabel = "Transcription Factor";
  } else if (n.originalType === "Predicted TF") {
    n.color = CONFIG?.visuals?.colors?.Predicted || "#ff7f0e";
    n.shape = "diamond";
    n.typeLabel = "Predicted TF";
  } else if (n.originalType === "Predicted TR") {
    n.color = CONFIG?.visuals?.colors?.Predicted || "#ff7f0e";
    n.shape = "diamond";
    n.hollow = true;
    n.typeLabel = "Predicted TR";
  } else if (n.originalType === "Annotated Gene") {
    n.color = CONFIG?.visuals?.colors?.AnnotatedGene || "#2ca02c";
    n.shape = "circle";
    n.typeLabel = "Annotated Gene";
  } else {
    n.color = CONFIG?.visuals?.colors?.Gene || "#1f77b4";
    n.shape = "circle";
    n.typeLabel = "Gene";
  }
};

/**
 * Toggles the empty-canvas welcome overlay visibility via body.empty-canvas.
 * @param {boolean} visible - True to display the empty-canvas start screen.
 */
window.setEmptyCanvasVisible = function (visible) {
  if (!document.body || !document.body.classList) return;
  document.body.classList.toggle("empty-canvas", Boolean(visible));
};

/**
 * Synchronizes the empty-canvas start menu content between Reference Database mode
 * and Imported Network mode.
 */
window.updateEmptyCanvasOverlayContent = function () {
  const metaEl = document.getElementById("empty-canvas-meta");
  const globalLabel = document.getElementById("btn-start-global-label");
  const globalDesc = document.getElementById("btn-start-global-desc");
  const globalBtn = document.getElementById("btn-start-global");
  const filterBtn = document.getElementById("btn-start-filter");
  const importBtn = document.getElementById("btn-start-import");
  const clearImportsBtn = document.getElementById("btn-start-clear-imports");
  const packsBar = document.getElementById("empty-desktop-packs-bar");
  const packsLabel = document.getElementById("empty-desktop-packs-label");
  const isDesktop = Boolean(
    window.RICE2NET_API &&
      typeof window.RICE2NET_API.isDesktopMode === "function" &&
      window.RICE2NET_API.isDesktopMode()
  );

  if (window.IS_IMPORTED_NETWORK) {
    const masterLinks = Array.isArray(RAW_DATA && RAW_DATA.links) ? RAW_DATA.links : [];
    const connectedSet = new Set();
    for (let i = 0; i < masterLinks.length; i++) {
      const l = masterLinks[i];
      if (!l) continue;
      const s = String(l.source?.id || l.source || "").trim();
      const t = String(l.target?.id || l.target || "").trim();
      if (s && !s.startsWith("__dummy")) connectedSet.add(s);
      if (t && !t.startsWith("__dummy")) connectedSet.add(t);
    }

    if (metaEl) {
      metaEl.classList.remove("meta-error");
      metaEl.textContent = `Imported network ready · ${connectedSet.size.toLocaleString()} connected genes · ${masterLinks.length.toLocaleString()} edges`;
    }
    if (globalLabel) globalLabel.textContent = "Show Global Network";
    if (globalDesc) globalDesc.textContent = "Load the full imported network";
    if (importBtn) importBtn.style.display = "none";
    if (clearImportsBtn) clearImportsBtn.style.display = "flex";
    if (filterBtn) filterBtn.classList.add("empty-action-primary");
    if (globalBtn) globalBtn.classList.remove("empty-action-primary");
    if (packsBar) packsBar.style.display = isDesktop ? "flex" : "none";
    return;
  }

  if (importBtn) importBtn.style.display = "flex";
  if (clearImportsBtn) clearImportsBtn.style.display = "none";

  if (isDesktop && window.NETWORK_META && window.NETWORK_META.coexpressionInstalled === false) {
    if (globalLabel) globalLabel.textContent = "Open Sample Network";
    if (globalDesc) {
      globalDesc.textContent = "Explore bundled 1,223-gene sample offline";
    }
    if (importBtn) importBtn.classList.add("empty-action-primary");
    if (filterBtn) filterBtn.classList.remove("empty-action-primary");
    if (packsBar) packsBar.style.display = "flex";
    if (packsLabel) {
      packsLabel.textContent = "Install Reference Coexpression Pack (~54 MB) / Manage Packs";
    }
    if (metaEl) {
      const totalG = Number(window.NETWORK_META.totalGenes || 46036).toLocaleString();
      const motifsNote = window.NETWORK_META.motifsInstalled
        ? "Annotations & motifs ready"
        : "Annotations ready · Unpacking motifs...";
      metaEl.classList.remove("meta-error");
      metaEl.textContent = `${motifsNote} · ${totalG} rice genes · Extra reference network pack not installed`;
    }
    return;
  }

  if (globalLabel) globalLabel.textContent = "Show Global Network";
  if (globalDesc) {
    globalDesc.textContent = "Load the full reference network & clusters";
  }
  if (importBtn) importBtn.classList.remove("empty-action-primary");
  if (filterBtn) filterBtn.classList.add("empty-action-primary");
  if (packsBar) packsBar.style.display = isDesktop ? "flex" : "none";
  if (packsLabel) packsLabel.textContent = "Manage Offline Data Packs";

  if (metaEl) {
    if (window.NETWORK_META) {
      const genesText = Number(
        window.NETWORK_META.connectedGenes || window.NETWORK_META.totalGenes || 0
      ).toLocaleString();
      const edgesText = Number(window.NETWORK_META.totalEdges || 0).toLocaleString();
      metaEl.classList.remove("meta-error");
      const prefix = isDesktop ? "Offline database ready" : "Reference database ready";
      const motifsSuffix =
        isDesktop && window.NETWORK_META.motifsInstalled === false
          ? " · Unpacking motifs..."
          : "";
      metaEl.textContent = `${prefix} · ${genesText} connected genes · ${edgesText} edges${motifsSuffix}`;
    } else if (window.NETWORK_META_ERROR) {
      metaEl.classList.add("meta-error");
      metaEl.textContent = isDesktop
        ? "Unable to open the local Rice2Net database. Check Data Packs."
        : "Unable to connect to the Rice2Net server. You can still import local files.";
    } else {
      metaEl.classList.remove("meta-error");
      metaEl.textContent = isDesktop
        ? "Opening local Rice2Net database..."
        : "Connecting to Rice2Net database...";
    }
  }
};

/**
 * Transitions the workspace cleanly into the empty-canvas start menu (either Reference DB mode
 * or Imported Network mode when `preserveImport` is true) without forcing a global reload.
 */
window.enterEmptyCanvas = function (options = {}) {
  const clearTargetText = options.clearTargets !== false;
  const preserveImport = Boolean(options.preserveImport && window.IS_IMPORTED_NETWORK);

  if (typeof simulation !== "undefined" && simulation) simulation.stop();
  if (typeof window.invalidateEdgeLayerCache === "function") window.invalidateEdgeLayerCache();
  if (typeof window.closeDetails === "function") window.closeDetails();

  const tooltipEl = document.getElementById("tooltip");
  if (tooltipEl) tooltipEl.style.display = "none";
  const ctxMenu = document.getElementById("context-menu");
  if (ctxMenu) ctxMenu.style.display = "none";

  if (!preserveImport) {
    if (typeof window.hideDemoImportNotice === "function") window.hideDemoImportNotice();
    const jsonInfo = document.getElementById("import-json-info");
    if (jsonInfo) jsonInfo.style.display = "none";
    const edgesInfo = document.getElementById("import-edges-info");
    if (edgesInfo) edgesInfo.style.display = "none";
    const jsonFile = document.getElementById("import-json-file");
    if (jsonFile) jsonFile.value = "";
    const edgesFile = document.getElementById("import-edges-file");
    if (edgesFile) edgesFile.value = "";
  }

  if (clearTargetText) {
    const targetInput = document.getElementById("target-input");
    if (targetInput) targetInput.value = "";
    const targetFile = document.getElementById("target-file");
    if (targetFile) targetFile.value = "";
    const targetPrune = document.getElementById("target-prune");
    if (targetPrune) targetPrune.checked = false;
    const targetDepth = document.getElementById("target-depth");
    if (targetDepth) targetDepth.value = 1;
  }

  if (typeof window.resetClustersState === "function") {
    window.resetClustersState();
  }
  if (typeof window.clearPromoterMotifAnalysis === "function") {
    window.clearPromoterMotifAnalysis(true);
  } else {
    if (typeof window.resetAllRegulationEdges === "function") window.resetAllRegulationEdges();
    if (typeof window.REGULATION_STATE !== "undefined") {
      window.REGULATION_STATE.isAvailable = false;
      window.REGULATION_STATE.sources = [];
      window.REGULATION_STATE.edgeCount = 0;
    }
  }

  if (typeof VISIBILITY_STATE !== "undefined") {
    VISIBILITY_STATE.EdgeBoth = 0;
    VISIBILITY_STATE.Rogue = 0;
  }

  nodes = [];
  links = [];
  if (typeof quadtree !== "undefined") quadtree = null;
  if (typeof HOVERED_EDGE !== "undefined") HOVERED_EDGE = null;
  if (typeof SELECTED_NODE !== "undefined") SELECTED_NODE = null;

  if (preserveImport) {
    RAW_DATA.workingNodes = null;
    RAW_DATA.workingLinks = null;
    RAW_DATA.adjacency = new Map();
    window.IS_IMPORTED_NETWORK = true;
  } else {
    RAW_DATA.nodes = [];
    RAW_DATA.links = [];
    RAW_DATA.workingNodes = null;
    RAW_DATA.workingLinks = null;
    RAW_DATA.adjacency = new Map();
    RAW_DATA.fullAdjacency = null;
    RAW_DATA._fullAdjacencyLinksRef = null;
    RAW_DATA.metaById = new Map();
    RAW_DATA.importedClusterBundle = null;
    window.IS_IMPORTED_NETWORK = false;
  }

  window.HAS_LOADED_NETWORK = false;
  window.IS_GLOBAL_LOADED = false;
  window.IS_SAMPLE_NETWORK = false;
  window.IS_FILTERED_NETWORK = false;
  window.CLUSTERS_ENABLED = false;

  const legendTarget = document.getElementById("legend-target");
  if (legendTarget) legendTarget.style.display = "none";

  const valNodes = document.getElementById("val-nodes");
  const valEdges = document.getElementById("val-edges");
  const valTargets = document.getElementById("val-targets");
  if (valNodes) valNodes.innerText = "-";
  if (valEdges) valEdges.innerText = "-";
  if (valTargets) valTargets.style.display = "none";

  if (preserveImport) {
    if (typeof window.configureZScoreBounds === "function") {
      window.configureZScoreBounds(RAW_DATA.links);
    }
  } else if (
    window.NETWORK_META &&
    typeof window.configureZScoreBoundsFromMeta === "function"
  ) {
    window.configureZScoreBoundsFromMeta(window.NETWORK_META);
  }

  if (typeof window.updateClusterAvailability === "function") {
    window.updateClusterAvailability();
  }

  const loader = document.getElementById("loader");
  if (loader) loader.style.display = "none";
  if (document.body && document.body.classList) {
    document.body.classList.remove("is-loading");
  }
  window.updateEmptyCanvasOverlayContent();
  window.setEmptyCanvasVisible(true);

  if (typeof window.draw === "function") requestAnimationFrame(window.draw);
};

/**
 * Clears imported files and returns immediately to the Reference Database start menu
 * without reloading the global reference network.
 */
window.clearImports = function () {
  if (typeof enterApp === "function") enterApp();
  window.enterEmptyCanvas({ clearTargets: true, preserveImport: false });
};

/**
 * Displays the full currently imported network from the Imported Init Menu.
 */
window.showFullImportedNetwork = async function () {
  if (!window.IS_IMPORTED_NETWORK || !Array.isArray(RAW_DATA.nodes) || RAW_DATA.nodes.length === 0) {
    window.enterEmptyCanvas({ clearTargets: true, preserveImport: false });
    return;
  }

  const loader = document.getElementById("loader");
  const loaderText = document.getElementById("loader-text");
  const progressBar = document.getElementById("progress-bar");

  if (document.body && document.body.classList) document.body.classList.add("is-loading");
  if (loader) loader.style.display = "block";
  if (loaderText) loaderText.innerText = "LOADING IMPORTED NETWORK...";
  if (progressBar) progressBar.style.width = "35%";
  await new Promise((r) => setTimeout(r, 20));

  try {
    if (typeof simulation !== "undefined" && simulation) simulation.stop();
    if (typeof VISIBILITY_STATE !== "undefined") {
      VISIBILITY_STATE.Rogue = 0;
      VISIBILITY_STATE.EdgeBoth = 0;
    }

    const hasCachedPos = RAW_DATA.nodes.some(
      (n) => n.x !== null && n.x !== undefined && n.y !== null && n.y !== undefined
    );
    const w = typeof width !== "undefined" ? width : window.innerWidth || 1000;
    const h = typeof height !== "undefined" ? height : window.innerHeight || 1000;
    rng = mulberry32(typeof _seed !== "undefined" ? _seed : 42);

    nodes = RAW_DATA.nodes.map((n) => {
      const nodeHasPos =
        n.x !== null && n.x !== undefined && n.y !== null && n.y !== undefined;
      const copy = hasCachedPos
        ? { ...n, _hasLayoutPos: nodeHasPos }
        : { ...n, x: w / 2 + random(), y: h / 2 + random(), vx: 0, vy: 0, _hasLayoutPos: false };
      if (typeof window.applyNodeTypeStyling === "function") {
        window.applyNodeTypeStyling(copy);
      }
      return copy;
    });

    RAW_DATA.workingNodes = nodes;
    RAW_DATA.workingLinks = null;

    window.HAS_LOADED_NETWORK = true;
    window.IS_GLOBAL_LOADED = false;
    window.IS_IMPORTED_NETWORK = true;
    window.IS_FILTERED_NETWORK = false;
    window.setEmptyCanvasVisible(false);

    const hasZScore =
      typeof window.configureZScoreBounds === "function"
        ? window.configureZScoreBounds(RAW_DATA.links)
        : false;

    if (hasZScore && typeof window.applyEdgeFilter === "function") {
      links = [];
      window.applyEdgeFilter();
    } else {
      const nodeMap = new Map(nodes.map((n) => [String(n.id), n]));
      links = RAW_DATA.links
        .map((e) => ({
          source: nodeMap.get(String(e.source?.id || e.source)),
          target: nodeMap.get(String(e.target?.id || e.target)),
          weight:
            e.weight !== undefined && e.weight !== null
              ? e.weight
              : e.value !== undefined && e.value !== null
              ? e.value
              : 1,
          z_score: e.z_score !== undefined && e.z_score !== null ? e.z_score : null,
          sign: e.sign || null,
          has_interacts: e.has_interacts !== false,
          has_regulates: false,
          directions: null,
          reg_matched: false,
        }))
        .filter((l) => l.source && l.target);

      RAW_DATA.adjacency = buildAdjacency(nodes, links);
      RAW_DATA.fullAdjacency = RAW_DATA.adjacency;
      RAW_DATA._fullAdjacencyLinksRef = RAW_DATA.links;
    }

    if (progressBar) progressBar.style.width = "100%";
    if (loader) loader.style.display = "none";
    if (document.body && document.body.classList) document.body.classList.remove("is-loading");

    if (hasCachedPos) {
      if (typeof finishSetup === "function") finishSetup(true);
    } else if (typeof startCalculation === "function") {
      startCalculation(true);
    }

    if (
      RAW_DATA.importedClusterBundle &&
      Array.isArray(RAW_DATA.importedClusterBundle.items) &&
      RAW_DATA.importedClusterBundle.items.length > 0 &&
      typeof window.loadImportedClustersAndRunOra === "function"
    ) {
      await window.loadImportedClustersAndRunOra(RAW_DATA.importedClusterBundle);
    }
  } catch (err) {
    console.error("Failed to display full imported network:", err);
    if (loader) loader.style.display = "none";
    if (document.body && document.body.classList) document.body.classList.remove("is-loading");
  }
};

/**
 * Lightweight startup entry point: initializes an empty canvas immediately and fetches
 * only compact database metadata (Z-Score bounds & summary counts) without loading the global network.
 */
async function initEmptyApp() {
  window.NETWORK_META_ERROR = false;
  window.enterEmptyCanvas({ clearTargets: false, preserveImport: false });

  if (typeof initZScoreControls === "function") initZScoreControls();
  if (typeof initLegendStructure === "function") initLegendStructure();

  try {
    if (window.RICE2NET_API && typeof window.RICE2NET_API.getNetworkMeta === "function") {
      const meta = await window.RICE2NET_API.getNetworkMeta();
      window.NETWORK_META = meta;
      window.NETWORK_META_ERROR = false;

      // Apply DB Z-Score bounds unless the user already imported/loaded another network
      if (!window.IS_IMPORTED_NETWORK && !window.IS_GLOBAL_LOADED) {
        const preservedThreshold =
          typeof ZSCORE_STATE !== "undefined" &&
          ZSCORE_STATE.enabled &&
          Number.isFinite(ZSCORE_STATE.threshold)
            ? ZSCORE_STATE.threshold
            : null;
        if (typeof window.configureZScoreBoundsFromMeta === "function") {
          window.configureZScoreBoundsFromMeta(meta, preservedThreshold);
        }
      }

      if (!window.IS_IMPORTED_NETWORK) {
        window.updateEmptyCanvasOverlayContent();
      }
    }
  } catch (err) {
    console.error("Failed to fetch lightweight network metadata:", err);
    window.NETWORK_META_ERROR = true;
    if (!window.IS_IMPORTED_NETWORK) {
      window.updateEmptyCanvasOverlayContent();
    }
  }
}

/**
 * Loads the complete global reference network and precomputed clusters (explicitly triggered
 * by "Show Global Network"), or displays the full imported network when in Imported mode.
 */
async function loadGlobalNetwork() {
  if (window.IS_IMPORTED_NETWORK) {
    return window.showFullImportedNetwork();
  }

  // On Desktop without the optional Reference Coexpression pack, open the bundled 1,223-gene sample network
  if (
    window.RICE2NET_API &&
    typeof window.RICE2NET_API.isDesktopMode === "function" &&
    window.RICE2NET_API.isDesktopMode() &&
    window.NETWORK_META &&
    window.NETWORK_META.coexpressionInstalled === false &&
    typeof window.openDesktopSampleNetwork === "function"
  ) {
    return window.openDesktopSampleNetwork();
  }

  // Fast in-memory restore if global network was already downloaded earlier in this session
  if (
    RAW_DATA &&
    Array.isArray(RAW_DATA.embeddedNodes) &&
    RAW_DATA.embeddedNodes.length > 0 &&
    Array.isArray(RAW_DATA.embeddedLinks)
  ) {
    return window.restoreCachedGlobalNetwork();
  }

  const loader = document.getElementById("loader");
  const loaderText = document.getElementById("loader-text");
  const progressBar = document.getElementById("progress-bar");

  // Clear any prior import / subnetwork overlays before loading global network
  const jsonInfo = document.getElementById("import-json-info");
  if (jsonInfo) jsonInfo.style.display = "none";
  const edgesInfo = document.getElementById("import-edges-info");
  if (edgesInfo) edgesInfo.style.display = "none";
  const jsonFile = document.getElementById("import-json-file");
  if (jsonFile) jsonFile.value = "";
  const edgesFile = document.getElementById("import-edges-file");
  if (edgesFile) edgesFile.value = "";
  if (typeof window.hideDemoImportNotice === "function") window.hideDemoImportNotice();
  if (typeof window.closeDetails === "function") window.closeDetails();
  if (typeof window.resetClustersState === "function") window.resetClustersState();
  if (typeof window.clearPromoterMotifAnalysis === "function") {
    window.clearPromoterMotifAnalysis(true);
  }
  if (typeof VISIBILITY_STATE !== "undefined") {
    VISIBILITY_STATE.EdgeBoth = 0;
    VISIBILITY_STATE.Rogue = 0;
  }

  if (document.body && document.body.classList) document.body.classList.add("is-loading");
  if (loader) loader.style.display = "block";
  if (loaderText) loaderText.innerText = "FETCHING GLOBAL NETWORK TOPOLOGY...";
  if (progressBar) progressBar.style.width = "10%";
  await new Promise(r => setTimeout(r, 50));

  try {
    const graphData = await window.RICE2NET_API.initNetwork();

    // Keep single immutable baseline references (avoid cloning ~1.55M edges on load)
    RAW_DATA.embeddedNodes = graphData.nodes || [];
    RAW_DATA.embeddedLinks = graphData.edges || [];
    RAW_DATA.dbNodes = RAW_DATA.embeddedNodes;
    RAW_DATA.nodes = RAW_DATA.embeddedNodes;
    RAW_DATA.links = RAW_DATA.embeddedLinks;

    nodes = RAW_DATA.nodes.map((n) => ({
      ...n,
      _hasLayoutPos: n.x !== null && n.x !== undefined && n.y !== null && n.y !== undefined,
    }));
    RAW_DATA.workingNodes = nodes;
    RAW_DATA.workingLinks = null;

    window.HAS_LOADED_NETWORK = true;
    window.IS_GLOBAL_LOADED = true;
    window.IS_IMPORTED_NETWORK = false;
    window.IS_SAMPLE_NETWORK = false;
    window.IS_FILTERED_NETWORK = false;
    window.CLUSTERS_ENABLED = true;
    window.setEmptyCanvasVisible(false);

    if (window.CLUSTERS_ENABLED && typeof loadClusters === "function") {
        if (loaderText) loaderText.innerText = "LOADING CLUSTERS...";
        if (progressBar) progressBar.style.width = "40%";
        await loadClusters();
    } else if (typeof window.updateClusterAvailability === "function") {
        window.updateClusterAvailability();
    }

    if (loaderText) loaderText.innerText = "PREPARING NETWORK METADATA...";
    if (progressBar) progressBar.style.width = "70%";

    nodes.forEach((n) => {
      n.metadata = {};
      n.keggDetail = [];
      n.tfDetail = [];
      n.originalType = n.originalType || "Gene";
      n.identifier = n.identifier || "";

      if (n.msu_id) n.metadata["MSU_ID"] = n.msu_id;
      if (n.identifier) n.metadata["Identifier"] = n.identifier;

      if (window.applyNodeTypeStyling) window.applyNodeTypeStyling(n);
    });

    if (typeof cacheMetaSnapshot === "function") cacheMetaSnapshot();

    // Configure dynamic Z-Score filter bounds (default 1.00 when present, hidden when absent).
    // When Z-Score filtering is enabled, applyEdgeFilter() materializes only edges >= defaultThreshold
    // directly from RAW_DATA.links, avoiding redundant multi-million-edge allocations.
    RAW_DATA.fullAdjacency = null;
    RAW_DATA._fullAdjacencyLinksRef = null;

    const hasZScore =
      typeof window.configureZScoreBounds === "function"
        ? window.configureZScoreBounds(RAW_DATA.links)
        : false;

    if (hasZScore && typeof window.applyEdgeFilter === "function") {
      links = [];
      window.applyEdgeFilter();
    } else {
      const nodeMap = new Map(nodes.map((n) => [String(n.id), n]));
      links = RAW_DATA.links
        .map((e) => ({
          source: nodeMap.get(String(e.source?.id || e.source)),
          target: nodeMap.get(String(e.target?.id || e.target)),
          weight:
            e.weight !== undefined && e.weight !== null
              ? e.weight
              : e.value !== undefined && e.value !== null
              ? e.value
              : 1,
          z_score: e.z_score !== undefined && e.z_score !== null ? e.z_score : null,
          sign: e.sign || null,
          has_interacts: e.has_interacts !== undefined ? e.has_interacts : true,
          has_regulates: e.has_regulates || false,
          directions: e.directions || null,
          binds: e.binds || null,
          reg_matched: !!e.reg_matched,
        }))
        .filter((l) => l.source && l.target);

      RAW_DATA.adjacency = buildAdjacency(nodes, links);
      RAW_DATA.fullAdjacency = RAW_DATA.adjacency;
      RAW_DATA._fullAdjacencyLinksRef = RAW_DATA.links;
    }

    if (nodes.length > 0 && nodes.some((n) => n.x !== undefined && n.x !== null)) {
      if (loaderText) loaderText.innerText = "RENDERING...";
      if (progressBar) progressBar.style.width = "100%";
      if (typeof finishSetup === "function") finishSetup(true);
      if (loader) loader.style.display = "none";
      if (document.body && document.body.classList) document.body.classList.remove("is-loading");
    } else {
      if (loaderText) loaderText.innerText = "INITIALIZING LAYOUT SIMULATION...";
      if (progressBar) progressBar.style.width = "100%";
      await new Promise(r => setTimeout(r, 50));
      if (document.body && document.body.classList) document.body.classList.remove("is-loading");
      if (typeof startCalculation === "function") startCalculation(true);
    }
  } catch (error) {
    console.error("Failed to fetch global network.", error);
    if (loader) loader.style.display = "none";
    if (document.body && document.body.classList) document.body.classList.remove("is-loading");
    if (!window.HAS_LOADED_NETWORK) {
      window.setEmptyCanvasVisible(true);
    }
    const isDesktopErr =
      window.RICE2NET_API &&
      typeof window.RICE2NET_API.isDesktopMode === "function" &&
      window.RICE2NET_API.isDesktopMode();
    if (
      isDesktopErr &&
      String(error && error.message ? error.message : error).includes("COEXPRESSION_PACK_MISSING") &&
      typeof window.openDesktopPacksModal === "function"
    ) {
      window.openDesktopPacksModal(
        "Install the optional Reference Coexpression Network & Clusters pack to view the 1.55M-edge global network."
      );
    } else {
      alert(
        isDesktopErr
          ? "Unable to load the global network from the local Rice2Net database."
          : "Unable to connect to the Rice2Net server to load the global network."
      );
    }
  }
}
window.loadGlobalNetwork = loadGlobalNetwork;
const main = loadGlobalNetwork;

/**
 * In-memory restoration of the cached global database network without re-querying Neo4j
 * (only invoked when the user explicitly clicks "Show Global Network").
 */
window.restoreCachedGlobalNetwork = async function () {
  const nextPaint = () => new Promise((r) => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => setTimeout(r, 30));
    } else {
      setTimeout(r, 30);
    }
  });

  // 1. Immediately clear import UI, overlays, filters, and active selection state
  const jsonInfo = document.getElementById("import-json-info");
  if (jsonInfo) jsonInfo.style.display = "none";
  const edgesInfo = document.getElementById("import-edges-info");
  if (edgesInfo) edgesInfo.style.display = "none";
  const jsonFile = document.getElementById("import-json-file");
  if (jsonFile) jsonFile.value = "";
  const edgesFile = document.getElementById("import-edges-file");
  if (edgesFile) edgesFile.value = "";

  const targetInput = document.getElementById("target-input");
  if (targetInput) targetInput.value = "";
  const targetFile = document.getElementById("target-file");
  if (targetFile) targetFile.value = "";
  if (typeof window.closeDetails === "function") window.closeDetails();

  const tooltipEl = document.getElementById("tooltip");
  if (tooltipEl) tooltipEl.style.display = "none";
  const ctxMenu = document.getElementById("context-menu");
  if (ctxMenu) ctxMenu.style.display = "none";
  if (typeof window.hideDemoImportNotice === "function") window.hideDemoImportNotice();

  if (typeof simulation !== "undefined" && simulation) simulation.stop();

  window.IS_IMPORTED_NETWORK = false;
  window.IS_FILTERED_NETWORK = false;
  // Always reset any in-memory clusters and promoter-binding motif overlays when reverting to the embedded network
  if (typeof window.resetClustersState === "function") {
    window.resetClustersState();
  } else if (typeof window.clearDiscoveredClusters === "function") {
    window.clearDiscoveredClusters();
  }
  if (typeof window.clearPromoterMotifAnalysis === "function") {
    window.clearPromoterMotifAnalysis(true);
  } else {
    if (typeof window.resetAllRegulationEdges === "function") window.resetAllRegulationEdges();
    if (typeof window.REGULATION_STATE !== "undefined") {
      window.REGULATION_STATE.isAvailable = false;
      window.REGULATION_STATE.sources = [];
      window.REGULATION_STATE.edgeCount = 0;
    }
  }
  if (typeof VISIBILITY_STATE !== "undefined") {
    VISIBILITY_STATE.EdgeBoth = 0;
    VISIBILITY_STATE.Rogue = 0;
  }
  if (typeof enterApp === "function") enterApp();

  // 2. Immediately clear canvas & disable interaction before doing any work
  nodes = [];
  links = [];
  if (typeof quadtree !== "undefined") quadtree = null;
  if (typeof HOVERED_NODE !== "undefined") HOVERED_NODE = null;
  if (typeof HOVERED_EDGE !== "undefined") HOVERED_EDGE = null;
  if (typeof SELECTED_NODE !== "undefined") SELECTED_NODE = null;

  const valNodes = document.getElementById("val-nodes");
  const valEdges = document.getElementById("val-edges");
  const valTargets = document.getElementById("val-targets");
  if (valNodes) valNodes.innerText = "-";
  if (valEdges) valEdges.innerText = "-";
  if (valTargets) valTargets.style.display = "none";

  if (typeof window.draw === "function") window.draw();

  const loader = document.getElementById("loader");
  const loaderText = document.getElementById("loader-text");
  const progressBar = document.getElementById("progress-bar");

  if (document.body && document.body.classList) document.body.classList.add("is-loading");
  if (loader) loader.style.display = "block";
  if (loaderText) loaderText.innerText = "CLEARING WORKSPACE...";
  if (progressBar) progressBar.style.width = "10%";
  await nextPaint();

  try {
    if (
      RAW_DATA &&
      Array.isArray(RAW_DATA.embeddedNodes) &&
      RAW_DATA.embeddedNodes.length > 0 &&
      Array.isArray(RAW_DATA.embeddedLinks)
    ) {
      if (loaderText) loaderText.innerText = "RESTORING REFERENCE NETWORK...";
      if (progressBar) progressBar.style.width = "30%";
      await nextPaint();

      RAW_DATA.nodes = RAW_DATA.embeddedNodes;
      RAW_DATA.links = RAW_DATA.embeddedLinks;
      RAW_DATA.dbNodes = RAW_DATA.embeddedNodes;

      nodes = RAW_DATA.nodes.map((n) => ({
      ...n,
      _hasLayoutPos: n.x !== null && n.x !== undefined && n.y !== null && n.y !== undefined,
    }));
      RAW_DATA.workingNodes = nodes;
      RAW_DATA.workingLinks = null;

      window.HAS_LOADED_NETWORK = true;
      window.IS_GLOBAL_LOADED = true;
      window.IS_IMPORTED_NETWORK = false;
      window.IS_FILTERED_NETWORK = false;
      window.setEmptyCanvasVisible(false);

      window.CLUSTERS_ENABLED = true;
      if (window.CLUSTERS_ENABLED && typeof loadClusters === "function") {
        if (loaderText) loaderText.innerText = "LOADING CLUSTERS...";
        if (progressBar) progressBar.style.width = "55%";
        await nextPaint();
        await loadClusters();
      } else if (typeof window.updateClusterAvailability === "function") {
        window.updateClusterAvailability();
      }

      if (loaderText) loaderText.innerText = "PREPARING NETWORK METADATA...";
      if (progressBar) progressBar.style.width = "75%";
      await nextPaint();

      nodes.forEach((n) => {
        n.metadata = {};
        n.keggDetail = [];
        n.tfDetail = [];
        n.originalType = n.originalType || "Gene";
        n.identifier = n.identifier || "";

        if (n.msu_id) n.metadata["MSU_ID"] = n.msu_id;
        if (n.identifier) n.metadata["Identifier"] = n.identifier;

        if (window.applyNodeTypeStyling) window.applyNodeTypeStyling(n);
      });

      if (typeof cacheMetaSnapshot === "function") cacheMetaSnapshot();

      RAW_DATA.fullAdjacency = null;
      RAW_DATA._fullAdjacencyLinksRef = null;

      const hasZScore =
        typeof window.configureZScoreBounds === "function"
          ? window.configureZScoreBounds(RAW_DATA.links)
          : false;

      if (hasZScore && typeof window.applyEdgeFilter === "function") {
        links = [];
        window.applyEdgeFilter();
      } else {
        const nodeMap = new Map(nodes.map((n) => [String(n.id), n]));
        links = RAW_DATA.links
          .map((e) => ({
            source: nodeMap.get(String(e.source?.id || e.source)),
            target: nodeMap.get(String(e.target?.id || e.target)),
            weight:
              e.weight !== undefined && e.weight !== null
                ? e.weight
                : e.value !== undefined && e.value !== null
                ? e.value
                : 1,
            z_score: e.z_score !== undefined && e.z_score !== null ? e.z_score : null,
            sign: e.sign || null,
            has_interacts: e.has_interacts !== undefined ? e.has_interacts : true,
            has_regulates: e.has_regulates || false,
            directions: e.directions || null,
            binds: e.binds || null,
            reg_matched: !!e.reg_matched,
          }))
          .filter((l) => l.source && l.target);

        RAW_DATA.adjacency = buildAdjacency(nodes, links);
        RAW_DATA.fullAdjacency = RAW_DATA.adjacency;
        RAW_DATA._fullAdjacencyLinksRef = RAW_DATA.links;
      }

      if (typeof updateClusterAvailability === "function") updateClusterAvailability();

      if (loaderText) loaderText.innerText = "RENDERING GLOBAL NETWORK...";
      if (progressBar) progressBar.style.width = "95%";
      await nextPaint();

      if (typeof finishSetup === "function") finishSetup(true);
      if (typeof window.reapplyColors === "function") window.reapplyColors();
      if (typeof window.autoFit === "function") window.autoFit();

      if (progressBar) progressBar.style.width = "100%";
      await nextPaint();
    } else {
      window.enterEmptyCanvas();
    }
  } finally {
    if (loader) loader.style.display = "none";
    if (document.body && document.body.classList) document.body.classList.remove("is-loading");
  }
};

// Exiting an import always returns immediately to the Reference Database start menu
// instead of forcing a heavy global network reload.
window.revertToEmbeddedNetworkCore = window.clearImports;

window.__APP_CORE__.initEmptyApp = initEmptyApp;
window.__APP_CORE__.loadGlobalNetwork = loadGlobalNetwork;
window.__APP_CORE__.showFullImportedNetwork = window.showFullImportedNetwork;
window.__APP_CORE__.restoreCachedGlobalNetwork = window.restoreCachedGlobalNetwork;
window.__APP_CORE__.clearImports = window.clearImports;
window.__APP_CORE__.enterEmptyCanvas = window.enterEmptyCanvas;
window.__APP_CORE__.main = loadGlobalNetwork;
window.__APP_CORE__.hydrateMetadata = hydrateMetadata;
window.__APP_CORE__.buildAdjacency = buildAdjacency;
window.__APP_CORE__.getFullAdjacency = getFullAdjacency;
window.__APP_CORE__.cacheMetaSnapshot = cacheMetaSnapshot;
window.__APP_CORE__.revertToEmbeddedNetworkCore = window.clearImports;

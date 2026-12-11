/**
 * exporters.js - Network Data Export Module
 * 
 * Provides network topology export options (TSV edge lists, JSON network layout files,
 * annotated TSV gene lists, and high-resolution PNG canvas renderings).
 * All exports synchronize node degree, rogue status, and link visibility.
 */

/**
 * Checks whether a given node should be visible in exported data.
 * @param {Object} node - Node object.
 * @param {Set<string>|null} targetSet - Optional target ID set.
 * @returns {boolean} True if visible for export.
 */
function isNodeVisibleForExport(node, targetSet = null) {
  if (!node || node.isDummy || String(node.id).startsWith("__dummy")) return false;
  if (node.isRogue && !VISIBILITY_STATE.Rogue) return false;

  const baseSpec = window.getTypeVisualSpec ? window.getTypeVisualSpec(node.originalType || "Gene") : { visibilityKey: "Gene" };
  if (VISIBILITY_STATE[baseSpec.visibilityKey] > 0) return true;

  if (window.CLUSTERS_ENABLED && CLUSTER_STATE.data.has(String(node.id))) {
    const clusterId = CLUSTER_STATE.data.get(String(node.id));
    if (CLUSTER_STATE.active.has(clusterId)) return true;
  }

  const resolvedTargetSet = targetSet || (typeof getExportTargetSet === 'function' ? getExportTargetSet() : new Set());
  if (VISIBILITY_STATE.Target > 0 && resolvedTargetSet.has(node.id)) return true;
  return false;
}

/**
 * Returns an array of all currently visible nodes eligible for export.
 * @returns {Array<Object>} Visible nodes.
 */
function getVisibleExportNodes() {
  const targetSet = typeof getExportTargetSet === 'function' ? getExportTargetSet() : new Set();
  return nodes.filter((n) => isNodeVisibleForExport(n, targetSet));
}

/**
 * Returns a map of visible nodes keyed by node ID.
 * @returns {Map<string, Object>} Map of visible nodes.
 */
function getVisibleExportNodeMap() {
  return new Map(getVisibleExportNodes().map((n) => [n.id, n]));
}

/**
 * Returns an array of visible edge links for export.
 * @returns {Array<Object>} Array of visible link objects.
 */
function getVisibleExportLinks() {
  const visibleNodeMap = getVisibleExportNodeMap();
  return links.filter((l) => {
    if (window.isEdgeVisible && !window.isEdgeVisible(l)) return false;
    const sourceId = l.source?.id || l.source;
    const targetId = l.target?.id || l.target;
    return visibleNodeMap.has(sourceId) && visibleNodeMap.has(targetId);
  });
}

/**
 * Helper function to determine edge export endpoints based on node type priority.
 * @param {Object} link - Edge link object.
 * @returns {Array<Object>} Pair of endpoint nodes [target, source].
 */
function getEdgeExportEndpoints(link) {
  const sourceNode = link.source;
  const targetNode = link.target;
  const priority = (node) => {
    switch (node?.originalType) {
      case "TF": return 3;
      case "Predicted TF": return 2;
      case "Predicted TR": return 1;
      default: return 0;
    }
  };
  return priority(targetNode) > priority(sourceNode) ? [targetNode, sourceNode] : [sourceNode, targetNode];
}

/**
 * Downloads generated content as a file via a dynamically created anchor element.
 * @param {string} content - File payload string.
 * @param {string} filename - Output filename.
 * @param {string} mimeType - MIME content type.
 */
function downloadFile(content, filename, mimeType) {
  if (typeof window.rice2netSaveFile === "function") {
    return window.rice2netSaveFile(content, filename, mimeType);
  }
  const a = document.createElement("a");
  const blob = new Blob([content], { type: mimeType });
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
}

/**
 * Initializes export configuration panel controls and ID mode toggles.
 */
function initExportControls() {
  const tfOnlyRow = document.getElementById("export-tfs-only-row");
  if (tfOnlyRow) tfOnlyRow.remove();

  const tfOnly = document.getElementById("export-tfs-only");
  if (tfOnly) {
    const tfOnlyContainer = tfOnly.closest("label") || tfOnly.parentElement;
    if (tfOnlyContainer) tfOnlyContainer.remove();
    else tfOnly.remove();
  }

  const checkbox = document.getElementById("export-id-mode");
  const label = document.getElementById("export-id-mode-label");
  if (!checkbox) return;

  const syncLabel = () => {
    if (label) label.textContent = checkbox.checked ? "MSU IDs" : "RAP IDs";
  };
  syncLabel();

  if (checkbox.dataset.bound === "1") return;
  checkbox.addEventListener("change", syncLabel);
  checkbox.dataset.bound = "1";
}

/**
 * Builds a serializable cluster metadata bundle restricted to currently visible nodes.
 * Includes cluster IDs, names, colors, gene lists (in active export ID format), and ORA parameters
 * (including adjusted p-value threshold for automatic ORA re-analysis upon re-import).
 */
function buildExportClusterBundle(visibleNodeMap) {
  if (
    !window.CLUSTERS_ENABLED ||
    typeof CLUSTER_STATE === "undefined" ||
    CLUSTER_STATE.isAvailable === false ||
    !Array.isArray(CLUSTER_STATE.legend) ||
    CLUSTER_STATE.legend.length === 0
  ) {
    return null;
  }

  const stats = CLUSTER_STATE.lastStats || {};
  const pvalThreshold =
    Number.isFinite(Number(stats.pvalThreshold)) && Number(stats.pvalThreshold) > 0
      ? Number(stats.pvalThreshold)
      : parseFloat(document.getElementById("cd-pval-threshold")?.value) || 0.05;
  const backgroundMode =
    (stats.background && stats.background.mode) ||
    document.getElementById("cd-bg-mode")?.value ||
    "global";
  const annotatedOnly =
    stats.background && stats.background.annotatedOnly !== undefined
      ? Boolean(stats.background.annotatedOnly)
      : true;
  const markovTime =
    Number.isFinite(Number(stats.markovTime)) && Number(stats.markovTime) > 0
      ? Number(stats.markovTime)
      : null;

  const items = [];
  const geneToCluster = new Map();

  CLUSTER_STATE.legend.forEach((c) => {
    const cid = String(c.id || c.name);
    if (!CLUSTER_STATE.active.has(cid)) return;
    const exportedGenes = [];
    const seen = new Set();
    const sourceGenes = Array.isArray(c.genes) ? c.genes : [];

    sourceGenes.forEach((gid) => {
      const node = visibleNodeMap.get(String(gid));
      if (!node) return;
      const outId = window.getExportNodeId ? window.getExportNodeId(node) : String(node.id);
      if (outId && !seen.has(outId)) {
        seen.add(outId);
        exportedGenes.push(outId);
        geneToCluster.set(String(node.id), {
          id: cid,
          name: c.name,
          color: c.color,
          pvalThreshold,
        });
      }
    });

    if (exportedGenes.length > 0) {
      items.push({
        id: cid,
        name: c.name,
        color: c.color,
        customColor: Boolean(c.customColor),
        genes: exportedGenes,
      });
    }
  });

  if (items.length === 0) return null;

  return {
    pvalThreshold,
    backgroundMode,
    annotatedOnly,
    markovTime,
    items,
    geneToCluster,
  };
}

/**
 * Exports visible network edges to a Tab-Separated Values (TSV) file.
 * Includes cluster metadata comments (#RICE2NET_*) and Source_Cluster / Target_Cluster
 * columns when clusters are active so re-importing restores clusters and re-runs ORA.
 */
window.exportTSV = async function () {
  try {
    if (typeof window.reapplyColors === "function") window.reapplyColors();

    const isRegActive = window.isRegulationActive ? window.isRegulationActive() : (VISIBILITY_STATE.EdgeBoth ?? 0) > 0;
    const nodeById = new Map();
    const visibleNodeMap = new Map();
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      nodeById.set(String(n.id), n);
      if (n.isDummy || String(n.id).startsWith("__dummy")) continue;
      if ((n.isRogue && !VISIBILITY_STATE.Rogue) || n.color === CONFIG.visuals.colors.Transparent) continue;
      visibleNodeMap.set(String(n.id), n);
    }

    const clusterBundle = buildExportClusterBundle(visibleNodeMap);
    const hasClusters = Boolean(clusterBundle);

    const rows = [];
    if (hasClusters) {
      const metaObj = {
        pvalThreshold: clusterBundle.pvalThreshold,
        backgroundMode: clusterBundle.backgroundMode,
        annotatedOnly: clusterBundle.annotatedOnly,
        markovTime: clusterBundle.markovTime,
      };
      rows.push(`#RICE2NET_CLUSTERS_META\t${JSON.stringify(metaObj)}`);
      clusterBundle.items.forEach((c) => {
        const cleanName = String(c.name || "").replace(/[\t\r\n]+/g, " ");
        rows.push(`#RICE2NET_CLUSTER\t${c.id}\t${cleanName}\t${c.color || ""}`);
      });
      rows.push("Source\tTarget\tWeight\tZ_Score\tDirectional\tSign\tSource_Cluster\tTarget_Cluster");
    } else {
      rows.push("Source\tTarget\tWeight\tZ_Score\tDirectional\tSign");
    }

    let exportedCount = 0;

    const getClusterCell = (node) => {
      if (!hasClusters || !node) return "";
      const cInfo = clusterBundle.geneToCluster.get(String(node.id));
      return cInfo ? cInfo.id : "";
    };

    links.forEach((l) => {
      if (window.isEdgeVisible && !window.isEdgeVisible(l)) return;

      const sId = String(l.source?.id || l.source);
      const tId = String(l.target?.id || l.target);
      const sNode = typeof l.source === "object" ? l.source : nodeById.get(sId);
      const tNode = typeof l.target === "object" ? l.target : nodeById.get(tId);

      if (!sNode || !tNode) return;
      if ((sNode.isRogue && !VISIBILITY_STATE.Rogue) || sNode.color === CONFIG.visuals.colors.Transparent) return;
      if ((tNode.isRogue && !VISIBILITY_STATE.Rogue) || tNode.color === CONFIG.visuals.colors.Transparent) return;

      const weight = l.weight !== undefined && l.weight !== null ? l.weight : (l.value || l.w || "1");
      const zScoreVal = l.z_score !== undefined && l.z_score !== null ? l.z_score : "";
      const signVal = l.sign || "";

      const isDirectional = isRegActive && !!l.has_regulates && Array.isArray(l.directions) && l.directions.length > 0;

      if (isDirectional) {
        l.directions.forEach((dir) => {
          const dirSrcNode = nodeById.get(String(dir.src));
          const dirTgtNode = nodeById.get(String(dir.tgt));

          if (!dirSrcNode || !dirTgtNode) return;

          const sOut = window.getExportNodeId ? window.getExportNodeId(dirSrcNode) : dir.src;
          const tOut = window.getExportNodeId ? window.getExportNodeId(dirTgtNode) : dir.tgt;

          if (!sOut || !tOut) return;

          const baseRow = `${sOut}\t${tOut}\t${weight}\t${zScoreVal}\ttrue\t${signVal}`;
          rows.push(
            hasClusters
              ? `${baseRow}\t${getClusterCell(dirSrcNode)}\t${getClusterCell(dirTgtNode)}`
              : baseRow
          );
          exportedCount++;
        });
      } else {
        const sOut = window.getExportNodeId ? window.getExportNodeId(sNode) : sId;
        const tOut = window.getExportNodeId ? window.getExportNodeId(tNode) : tId;

        if (!sOut || !tOut) return;

        const baseRow = `${sOut}\t${tOut}\t${weight}\t${zScoreVal}\tfalse\t${signVal}`;
        rows.push(
          hasClusters
            ? `${baseRow}\t${getClusterCell(sNode)}\t${getClusterCell(tNode)}`
            : baseRow
        );
        exportedCount++;
      }
    });

    if (exportedCount === 0) { alert("No visible edges to export."); return; }

    await downloadFile(rows.join("\n"), "network_edges.tsv", "text/tab-separated-values;charset=utf-8");
  } catch (e) {
    console.error("Failed to export TSV:", e);
    alert("TSV Export failed. Please check the browser console for details.");
  }
};

/**
 * Exports visible nodes, links, and active cluster metadata to a JSON layout structure file.
 */
window.exportJSON = async function () {
  try {
    if (typeof window.reapplyColors === "function") window.reapplyColors();

    const isRegActive = window.isRegulationActive ? window.isRegulationActive() : (VISIBILITY_STATE.EdgeBoth ?? 0) > 0;

    const exportNodes = [];
    const visibleNodeMap = new Map();

    nodes.forEach((n) => {
      if (n.isDummy || String(n.id).startsWith("__dummy")) return;
      if ((n.isRogue && !VISIBILITY_STATE.Rogue) || n.color === CONFIG.visuals.colors.Transparent) return;
      visibleNodeMap.set(String(n.id), n);
      exportNodes.push({
        id: window.getExportNodeId ? window.getExportNodeId(n) : n.id,
        rap_id: n.rap_id || n.id,
        symbol: n.symbol || (n.metadata && (n.metadata.Symbol || n.metadata.symbol)) || "",
        identifier: n.identifier || (n.metadata && (n.metadata.Identifier || n.metadata.identifier)) || "",
        msu_id: n.msu_id || (n.metadata && (n.metadata.MSU_ID || n.metadata.msu_id)) || "",
        x: Math.round(n.x * 100) / 100,
        y: Math.round(n.y * 100) / 100,
        r: n.r,
        deg: n.deg !== undefined && n.deg !== null ? n.deg : 0,
        originalType: n.originalType || "Gene",
        isRogue: !!n.isRogue,
      });
    });

    if (exportNodes.length === 0) { alert("No visible nodes to export."); return; }

    const exportLinks = [];
    links.forEach((l) => {
      if (window.isEdgeVisible && !window.isEdgeVisible(l)) return;

      const sId = String(l.source?.id || l.source);
      const tId = String(l.target?.id || l.target);

      const sNode = typeof l.source === "object" ? (visibleNodeMap.has(sId) ? l.source : null) : visibleNodeMap.get(sId);
      const tNode = typeof l.target === "object" ? (visibleNodeMap.has(tId) ? l.target : null) : visibleNodeMap.get(tId);

      if (sNode && tNode) {
        exportLinks.push({
          source: window.getExportNodeId ? window.getExportNodeId(sNode) : sId,
          target: window.getExportNodeId ? window.getExportNodeId(tNode) : tId,
          weight: l.weight !== undefined && l.weight !== null ? l.weight : (l.value || 1),
          z_score: l.z_score !== undefined && l.z_score !== null ? l.z_score : null,
          sign: l.sign || null,
          has_interacts: l.has_interacts !== false,
          has_regulates: isRegActive ? !!l.has_regulates : false,
        });
      }
    });

    const exportObj = { nodes: exportNodes, edges: exportLinks };
    const clusterBundle = buildExportClusterBundle(visibleNodeMap);
    if (clusterBundle) {
      exportObj.clusters = {
        pvalThreshold: clusterBundle.pvalThreshold,
        backgroundMode: clusterBundle.backgroundMode,
        annotatedOnly: clusterBundle.annotatedOnly,
        markovTime: clusterBundle.markovTime,
        items: clusterBundle.items,
      };
    }

    const payload = JSON.stringify(exportObj, null, 2);
    await downloadFile(payload, "network_layout.json", "application/json;charset=utf-8");
  } catch (e) {
    console.error("Failed to export JSON:", e);
    alert("JSON Export failed. Please check the browser console for details.");
  }
};

/**
 * Fetches full database metadata for visible genes and exports a TSV table file.
 */
window.exportGenesTSV = async function () {
  try {
    if (typeof window.reapplyColors === "function") window.reapplyColors();

    const exportNodes = nodes.filter((n) => {
      if (n.isDummy || String(n.id).startsWith("__dummy")) return false;
      if ((n.isRogue && !VISIBILITY_STATE.Rogue) || n.color === CONFIG.visuals.colors.Transparent) return false;
      return true;
    });

    if (exportNodes.length === 0) { alert("No visible genes to export."); return; }

    const loader = document.getElementById("loader");
    const loaderText = document.getElementById("loader-text");
    const progressBar = document.getElementById("progress-bar");

    if (loader && loaderText) {
      loader.style.display = "block";
      loaderText.innerText = "FETCHING GENE METADATA... 0%";
      if (progressBar) progressBar.style.width = "0%";
    }

    const apiMode = window.RICE2NET_API ? window.RICE2NET_API.getMode() : "http";
    const isBatchedMode = apiMode === "http" || apiMode === "tauri";
    const batchSize = isBatchedMode ? (apiMode === "tauri" ? 1000 : 500) : exportNodes.length;
    const totalNodes = exportNodes.length;
    const totalBatches = Math.max(1, Math.ceil(totalNodes / batchSize));

    for (let i = 0; i < totalNodes; i += batchSize) {
      const batch = exportNodes.slice(i, i + batchSize);
      const lookupIds = batch.map((n) => String(n.rap_id || n.id));
      try {
        const data = await window.RICE2NET_API.getNodesMetadataBatch(lookupIds);
        const nodesById = (data && data.nodesById) || {};
        batch.forEach((n) => {
          const lookupKey = String(n.rap_id || n.id);
          if (nodesById[lookupKey]) {
            n.dbData = nodesById[lookupKey];
          } else if (nodesById[String(n.id)]) {
            n.dbData = nodesById[String(n.id)];
          }
        });
      } catch (e) {
        console.warn(`Batch metadata fetch failed for chunk starting at ${i}:`, e);
      }

      if (loaderText && progressBar) {
        const currentBatch = Math.floor(i / batchSize) + 1;
        const pct = Math.round((currentBatch / totalBatches) * 100);
        loaderText.innerText = `FETCHING GENE METADATA... ${pct}%`;
        progressBar.style.width = `${pct}%`;
      }
    }

    const visibleNodeMap = new Map(exportNodes.map((n) => [String(n.id), n]));
    const clusterBundle = buildExportClusterBundle(visibleNodeMap);

    const headers = [
      "Gene_ID", "Type", "Visual_Label", "Cluster_ID", "Cluster_Name", "Cluster_Color", "Cluster_Pval_Threshold",
      "Symbol", "MSU_ID", "Identifier",
      "Full_Name", "KEGG_Gene", "TF_Transcripts", "TF_Family", "GO_Terms",
      "KEGG_Pathways", "MapMan_Bins", "Uniprot_Entries"
    ];

    const rows = exportNodes.map((n) => {
      const row = [];
      row.push(window.getExportNodeId ? window.getExportNodeId(n) : n.id);
      row.push(n.originalType || "Gene");
      row.push(n.typeLabel || "Gene");

      const cInfo = clusterBundle ? clusterBundle.geneToCluster.get(String(n.id)) : null;
      row.push(cInfo ? cInfo.id : "");
      row.push(cInfo ? String(cInfo.name || "").replace(/[\t\r\n]+/g, " ") : "");
      row.push(cInfo ? (cInfo.color || "") : "");
      row.push(cInfo ? cInfo.pvalThreshold : "");

      const d = n.dbData || {};

      row.push(d.symbol || n.symbol || "");
      row.push(d.msu_id || n.msu_id || "");
      row.push(n.identifier || d.identifier || "");
      row.push(d.full_name || "");
      row.push(d.kegg_gene || "");

      let tfIds = "", tfFams = "";
      if (d.tfDetail && d.tfDetail.length > 0) {
        tfIds = Array.from(new Set(d.tfDetail.map(tf => tf.id))).filter(Boolean).join(",");
        tfFams = Array.from(new Set(d.tfDetail.map(tf => tf.family))).filter(Boolean).join(",");
      }
      row.push(tfIds);
      row.push(tfFams);

      let goStr = "";
      if (d.attributes && d.attributes.GO && d.attributes.GO.length > 0) {
        goStr = Array.from(new Set(d.attributes.GO.map(g => g.id))).filter(Boolean).join(",");
      }
      row.push(goStr);

      let keggStr = "";
      if (d.keggDetail && d.keggDetail.length > 0) {
        keggStr = Array.from(new Set(d.keggDetail.map(k => k.code))).filter(Boolean).join(",");
      }
      row.push(keggStr);

      let mapmanStr = "";
      if (d.mapmanPaths && d.mapmanPaths.length > 0) {
        const bins = new Set();
        d.mapmanPaths.forEach(path => {
          path.forEach(node => { if(node.bincode) bins.add(node.bincode); });
        });
        mapmanStr = Array.from(bins).filter(Boolean).join(",");
      }
      row.push(mapmanStr);

      let uniprotStr = "";
      if (d.uniprotDetail && d.uniprotDetail.length > 0) {
        uniprotStr = Array.from(new Set(d.uniprotDetail.map(u => u.entry))).filter(Boolean).join(",");
      }
      row.push(uniprotStr);

      return row.join("\t");
    });

    if (loader) loader.style.display = "none";

    const tsvContent = headers.join("\t") + "\n" + rows.join("\n");
    await downloadFile(tsvContent, "genes_list.tsv", "text/tab-separated-values;charset=utf-8");
  } catch (e) {
    if (document.getElementById("loader")) document.getElementById("loader").style.display = "none";
    console.error("Failed to export Genes TSV:", e);
    alert("Genes Export failed. Please check the browser console for details.");
  }
};

/**
 * Generates a high-resolution PNG image export of the current canvas view and legend overlay.
 */
window.exportPNG = function () {
  if (!nodes || nodes.length === 0) {
    alert("No visible nodes to export.");
    return;
  }
  const loader = document.getElementById("loader");
  const loaderText = document.getElementById("loader-text");
  const progressBar = document.getElementById("progress-bar");

  if (loader && loaderText) {
    loader.style.display = "block";
    loaderText.innerText = "GENERATING HIGH-RESOLUTION IMAGE...";
    if (progressBar) progressBar.style.width = "100%";
  }

  setTimeout(() => {
    try {
      const scale = 6;
      const exportCanvas = document.createElement("canvas");
      const exportCtx = exportCanvas.getContext("2d");

      const text = document.getElementById("target-input")?.value || "";
      const rawTargets = window.parseRawTargets
        ? window.parseRawTargets(text)
        : text.split(/[\r\n,\t]+/).map((s) => s.trim()).filter(Boolean);
      const targetSet = window.resolveTargetIds ? window.resolveTargetIds(rawTargets) : new Set(rawTargets);

      const presentTypes = new Set();
      const presentClusters = new Set();
      let hasPresentTarget = false;
      const forceEdgeToggle = document.getElementById("export-force-edges");
      const forceShowEdges = forceEdgeToggle ? forceEdgeToggle.checked : false;

      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      let hasVisible = false;

      for (const n of nodes) {
        if (n.isDummy || String(n.id).startsWith("__dummy")) continue;
        if (n.isRogue && !VISIBILITY_STATE.Rogue) continue;
        if (!forceShowEdges && n.color === CONFIG.visuals.colors.Transparent) continue;
        hasVisible = true;
        if (n.x < minX) minX = n.x;
        if (n.x > maxX) maxX = n.x;
        if (n.y < minY) minY = n.y;
        if (n.y > maxY) maxY = n.y;

        const baseSpec = window.getTypeVisualSpec ? window.getTypeVisualSpec(n.originalType || "Gene") : { visibilityKey: "Gene" };
        presentTypes.add(baseSpec.visibilityKey);
        if (targetSet.has(String(n.id))) hasPresentTarget = true;
        if (window.CLUSTERS_ENABLED && CLUSTER_STATE.data.has(String(n.id))) {
          presentClusters.add(CLUSTER_STATE.data.get(String(n.id)));
        }
      }

      if (!hasVisible) { minX = 0; maxX = 800; minY = 0; maxY = 600; }

      const marginPx = 40;
      const graphPixelW = (maxX - minX) * transform.k;
      const graphPixelH = (maxY - minY) * transform.k;

      const nodeItems = [];
      const addLegendItem = (arr, key, baseColor, label, shape, hollow) => {
        let st = VISIBILITY_STATE[key];
        if (st === true) st = 2;
        if (st === false) st = 0;
        if (st === 2 && presentTypes.has(key)) {
          arr.push({ color: baseColor, label: label, shape: shape, hollow: hollow, dashed: false });
        }
      };

      addLegendItem(nodeItems, "TF", CONFIG.visuals.colors.TF, "Transcription Factor", "diamond", false);
      addLegendItem(nodeItems, "PredictedTF", CONFIG.visuals.colors.Predicted, "Predicted TF", "diamond", false);
      addLegendItem(nodeItems, "PredictedTR", CONFIG.visuals.colors.Predicted, "Predicted TR", "diamond", true);

      let tgtSt = VISIBILITY_STATE.Target;
      if (tgtSt === true) tgtSt = 2;
      if (tgtSt === false) tgtSt = 0;
      const showTarget = document.getElementById("legend-target") && document.getElementById("legend-target").style.display !== "none";

      if (showTarget && tgtSt === 2 && hasPresentTarget) {
        nodeItems.push({ color: CONFIG.visuals.colors.Green, label: "Target Gene", shape: "circle", hollow: false, dashed: false });
      }

      addLegendItem(nodeItems, "AnnotatedGene", CONFIG.visuals.colors.AnnotatedGene, "Annotated Gene", "circle", true);
      addLegendItem(nodeItems, "Gene", CONFIG.visuals.colors.Gene, "Other Gene", "circle", true);

      const activeClusters = window.CLUSTERS_ENABLED
        ? [...CLUSTER_STATE.legend].filter((c) => {
            const key = c.id || c.name;
            return CLUSTER_STATE.active.has(key) && presentClusters.has(key);
          })
        : [];

      const items = [];
      if (nodeItems.length > 0) {
        items.push({ isHeader: true, label: "Node legend" });
        items.push(...nodeItems);
      }
      if (activeClusters.length > 0) {
        items.push({ isHeader: true, label: "Cluster legend" });
        items.push(...activeClusters.map((c) => ({ color: c.color, label: c.name, shape: "square", hollow: false, dashed: false })));
      }

      const hasLegend = items.length > 0;
      const lw = 400;
      const legendPadding = 20;
      const headerFont = "bold 16px Segoe UI, sans-serif";
      const itemFont = "15px Segoe UI, sans-serif";
      const lineHeight = 22;
      const itemSpacing = 14;
      const maxTextWidth = lw - 80;

      let totalLegendHeight = legendPadding;
      items.forEach((item) => {
        exportCtx.font = item.isHeader ? headerFont : itemFont;
        const words = item.label.split(" ");
        let currentLine = "";
        const lines = [];

        words.forEach((word) => {
          const testLine = currentLine + (currentLine ? " " : "") + word;
          const metrics = exportCtx.measureText(testLine);
          if (metrics.width > maxTextWidth && currentLine !== "") {
            lines.push(currentLine);
            currentLine = word;
          } else {
            currentLine = testLine;
          }
        });
        if (currentLine) lines.push(currentLine);
        item.lines = lines;

        if (item.isHeader) item.height = lines.length * lineHeight + itemSpacing + 8;
        else item.height = Math.max(20, lines.length * lineHeight) + itemSpacing;
        totalLegendHeight += item.height;
      });
      totalLegendHeight += legendPadding;

      const lh = hasLegend ? Math.max(150, totalLegendHeight) : 0;
      const legendTotalWidth = hasLegend ? lw : 0;
      const targetW = graphPixelW + marginPx * 2;
      const targetH = graphPixelH + marginPx * 2;
      const finalW = targetW + legendTotalWidth + (hasLegend ? marginPx : 0);
      const finalH = Math.max(targetH, lh + marginPx * 2);

      exportCanvas.width = finalW * scale;
      exportCanvas.height = finalH * scale;
      exportCtx.fillStyle = THEME === "dark" ? "#1a1a1a" : "#ffffff";
      exportCtx.fillRect(0, 0, exportCanvas.width, exportCanvas.height);

      exportCtx.save();
      exportCtx.scale(scale, scale);

      // --- GRAPH RENDERING ---
      exportCtx.save();
      const graphOffsetY = (finalH - graphPixelH) / 2;
      const graphOffsetX = marginPx;
      exportCtx.translate(graphOffsetX - minX * transform.k, graphOffsetY - minY * transform.k);
      exportCtx.scale(transform.k, transform.k);

      const edgeW = parseFloat(document.getElementById("viz-edge-width")?.value) || 0.3;
      const edgeA = parseFloat(document.getElementById("viz-edge-alpha")?.value) || 0.5;
      const isHeavyExport = typeof window.isHeavyGraph === "function" && window.isHeavyGraph();
      const finalAlpha =
        THEME === "light"
          ? isHeavyExport
            ? Math.min(0.45, edgeA * 0.7)
            : Math.min(0.9, edgeA * 1.4)
          : edgeA;

      const isRegActive = window.isRegulationActive ? window.isRegulationActive() : (VISIBILITY_STATE.EdgeBoth ?? 0) > 0;
      const normalAlpha = isRegActive ? finalAlpha * 0.4 : finalAlpha;
      const regLinks = isRegActive ? [] : null;
      const PNG_EDGE_BATCH = 15000;

      exportCtx.lineWidth = Math.max(edgeW / transform.k, edgeW);
      exportCtx.strokeStyle = `rgba(${CONFIG.visuals.colors.EdgeRGB}, ${normalAlpha})`;
      exportCtx.beginPath();
      let pngBatchCount = 0;

      links.forEach((l) => {
        if (l.source?.x != null && l.source?.y != null && l.target?.x != null && l.target?.y != null) {
          const isSourceVisible = l.source.color !== CONFIG.visuals.colors.Transparent;
          const isTargetVisible = l.target.color !== CONFIG.visuals.colors.Transparent;
          if (!forceShowEdges && (!isSourceVisible || !isTargetVisible)) return;
          if ((l.source.isRogue || l.target.isRogue) && !VISIBILITY_STATE.Rogue) return;

          const isVisible = window.isEdgeVisible ? window.isEdgeVisible(l) : true;
          if (!isVisible) return;

          const hasReg = !!(isRegActive && l.has_regulates && Array.isArray(l.directions) && l.directions.length > 0);

          if (hasReg) {
            regLinks.push(l);
          } else {
            exportCtx.moveTo(l.source.x, l.source.y);
            exportCtx.lineTo(l.target.x, l.target.y);
            pngBatchCount++;
            if (pngBatchCount >= PNG_EDGE_BATCH) {
              exportCtx.stroke();
              exportCtx.beginPath();
              pngBatchCount = 0;
            }
          }
        }
      });

      if (pngBatchCount > 0) {
        exportCtx.stroke();
      }

      if (regLinks && regLinks.length > 0 && window.drawArrow) {
        exportCtx.strokeStyle = `rgba(${CONFIG.visuals.colors.EdgeRGB}, 1.0)`;
        regLinks.forEach((l) => {
          const hasInt = l.has_interacts !== false;
          l.directions.forEach((dir) => {
            const srcNode = String(l.source.id) === dir.src ? l.source : l.target;
            const tgtNode = String(l.target.id) === dir.tgt ? l.target : l.source;
            window.drawArrow(exportCtx, srcNode.x, srcNode.y, tgtNode.x, tgtNode.y, tgtNode.r || 5, !hasInt, 1.0);
          });
        });
      }

      for (const n of nodes) {
        if (n.isDummy || String(n.id).startsWith("__dummy")) continue;
        if (n.isRogue && !VISIBILITY_STATE.Rogue) continue;
        if (n.color === CONFIG.visuals.colors.Transparent) continue;

        exportCtx.save();
        const isHollow = !!n.hollow;
        const isDashed = n.isRogue ? true : !!n.dashed;
        const strokeW = (isHollow ? 1.6 : 1) / transform.k;
        exportCtx.lineWidth = strokeW;
        exportCtx.setLineDash(isDashed ? [4 / transform.k, 3 / transform.k] : []);

        exportCtx.beginPath();
        if (n.shape === "diamond") {
          const rNode = n.r * 1.2;
          exportCtx.moveTo(n.x, n.y - rNode); exportCtx.lineTo(n.x + rNode, n.y); exportCtx.lineTo(n.x, n.y + rNode); exportCtx.lineTo(n.x - rNode, n.y); exportCtx.closePath();
        } else {
          exportCtx.arc(n.x, n.y, n.r, 0, 2 * Math.PI);
        }

        const fillColor = n.fillColor !== undefined ? n.fillColor : n.color;
        if (!isHollow && fillColor && fillColor !== CONFIG.visuals.colors.Transparent) {
          exportCtx.globalAlpha = n.isRogue ? CONFIG.visuals.rogueOpacity : 1.0;
          exportCtx.fillStyle = fillColor; exportCtx.fill(); exportCtx.globalAlpha = 1.0;
        }

        exportCtx.strokeStyle = n.strokeColor || n.color || "#000";
        exportCtx.stroke();
        exportCtx.restore();
      }
      exportCtx.setLineDash([]);
      exportCtx.restore();

      // --- LEGEND RENDERING ---
      if (hasLegend) {
        const lx = targetW;
        const ly = (finalH - lh) / 2;
        exportCtx.fillStyle = THEME === "dark" ? "rgba(40,40,40,0.9)" : "rgba(245,245,245,0.9)";
        exportCtx.strokeStyle = THEME === "dark" ? "#555" : "#ccc";
        exportCtx.lineWidth = 1;
        exportCtx.fillRect(lx, ly, lw, lh); exportCtx.strokeRect(lx, ly, lw, lh);

        let currentY = ly + legendPadding;
        items.forEach((item) => {
          if (item.isHeader) {
            exportCtx.fillStyle = THEME === "dark" ? "#bbb" : "#555";
            exportCtx.font = headerFont; exportCtx.textAlign = "left"; exportCtx.textBaseline = "middle";
            item.lines.forEach((line, index) => {
              exportCtx.fillText(line.toUpperCase(), lx + 20, currentY + index * lineHeight + lineHeight / 2);
            });
            currentY += item.height;
          } else {
            exportCtx.fillStyle = THEME === "dark" ? "#eee" : "#333";
            exportCtx.font = itemFont; exportCtx.textAlign = "left"; exportCtx.textBaseline = "middle";
            const iconY = currentY + lineHeight / 2, iconX = lx + 30;

            exportCtx.save();
            exportCtx.lineWidth = item.hollow ? 2 : 1;
            exportCtx.setLineDash(item.dashed ? [4, 3] : []);
            exportCtx.beginPath();
            if (item.shape === "square") {
              exportCtx.rect(iconX - 6, iconY - 6, 12, 12);
            } else if (item.shape === "circle") {
              exportCtx.arc(iconX, iconY, 6, 0, Math.PI * 2);
            } else {
              const rLegend = 6;
              exportCtx.moveTo(iconX, iconY - rLegend); exportCtx.lineTo(iconX + rLegend, iconY); exportCtx.lineTo(iconX, iconY + rLegend); exportCtx.lineTo(iconX - rLegend, iconY); exportCtx.closePath();
            }
            if (!item.hollow) { exportCtx.fillStyle = item.color; exportCtx.fill(); }
            exportCtx.strokeStyle = item.color; exportCtx.stroke(); exportCtx.restore();

            item.lines.forEach((line, index) => { exportCtx.fillText(line, lx + 50, currentY + index * lineHeight + lineHeight / 2); });
            currentY += item.height;
          }
        });
      }
      exportCtx.restore();

      const url = exportCanvas.toDataURL("image/png");
      if (typeof window.rice2netSaveFile === "function") {
        window.rice2netSaveFile(url, "network_view_highres.png", "image/png");
      } else {
        const a = document.createElement("a");
        a.href = url;
        a.download = "network_view_highres.png";
        a.click();
      }
    } catch (err) {
      console.error("Failed to generate high-res PNG:", err);
      alert("Browser memory limit exceeded for canvas export.");
    } finally {
      if (loader) loader.style.display = "none";
      if (typeof window.draw === "function") requestAnimationFrame(window.draw);
    }
  }, 50);
};

/**
 * Promoter-binding motif TSV export helpers & exporters.
 * Shared by both the Analyze -> Promoter-Binding Motifs bulk export and the
 * per-edge download action inside Edge Details.
 */
const PROMOTER_BIND_SOURCE_PRIORITY = {
  "PlantTFDB": 1,
  "JASPAR Core": 2,
  "JASPAR Unvalidated": 3,
  "CIS-BP": 4,
};

const PROMOTER_BIND_TSV_HEADERS = [
  "Source",
  "Target",
  "Weight",
  "Z_Score",
  "Sign",
  "Motif_ID",
  "Motif_Source",
  "Matched_Sequence",
  "Strand",
  "Position",
  "Position_Start",
  "Position_Stop",
  "P_Value",
  "Q_Value",
  "Occurrence",
  "PWM",
];

function parsePromoterBindInt(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "object" && "low" in val) return val.low;
  const parsed = parseInt(val, 10);
  return isNaN(parsed) ? null : parsed;
}

function cleanExportTsvCell(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[\t\r\n]+/g, " ");
}

function sortPromoterBindEntries(binds) {
  if (!Array.isArray(binds)) return [];
  const getPriority = (src) => PROMOTER_BIND_SOURCE_PRIORITY[src] || 99;
  return [...binds].sort((a, b) => {
    const pA = getPriority(a && a.motif_source);
    const pB = getPriority(b && b.motif_source);
    if (pA !== pB) return pA - pB;
    const mA = String((a && a.motif_id) || "Unknown");
    const mB = String((b && b.motif_id) || "Unknown");
    const cmp = mA.localeCompare(mB);
    if (cmp !== 0) return cmp;
    const pvA = parseFloat(a && a.p_value);
    const pvB = parseFloat(b && b.p_value);
    const nA = Number.isFinite(pvA) ? pvA : 0;
    const nB = Number.isFinite(pvB) ? pvB : 0;
    return nA - nB;
  });
}

function formatPwmTsvCell(rawPwm) {
  if (rawPwm === null || rawPwm === undefined || rawPwm === "") return "";
  if (typeof rawPwm === "string") {
    return cleanExportTsvCell(rawPwm);
  }
  try {
    return cleanExportTsvCell(JSON.stringify(rawPwm));
  } catch (_) {
    return "";
  }
}

function buildPromoterBindTsvRow(edgeMeta, bind, pwmsByMotif = null) {
  const sLow = parsePromoterBindInt(bind && bind.start);
  const eLow = parsePromoterBindInt(bind && bind.stop);
  const startPos = sLow !== null ? sLow - 2000 : null;
  const stopPos = eLow !== null ? eLow - 2000 : null;
  const posStr = startPos !== null && stopPos !== null ? `[${startPos}, ${stopPos}]` : "";
  const occVal = parsePromoterBindInt(bind && bind.occurrence);
  const rawPwm =
    bind && bind.pwm !== undefined && bind.pwm !== null
      ? bind.pwm
      : pwmsByMotif && bind && bind.motif_id
      ? pwmsByMotif[bind.motif_id]
      : null;

  return [
    cleanExportTsvCell(edgeMeta.sourceOut),
    cleanExportTsvCell(edgeMeta.targetOut),
    cleanExportTsvCell(edgeMeta.weight),
    cleanExportTsvCell(edgeMeta.z_score),
    cleanExportTsvCell(edgeMeta.sign),
    cleanExportTsvCell(bind && bind.motif_id),
    cleanExportTsvCell(bind && bind.motif_source),
    cleanExportTsvCell(bind && bind.matched_sequence),
    cleanExportTsvCell(bind && bind.strand),
    cleanExportTsvCell(posStr),
    startPos !== null ? String(startPos) : "",
    stopPos !== null ? String(stopPos) : "",
    cleanExportTsvCell(bind && bind.p_value),
    cleanExportTsvCell(bind && bind.q_value),
    occVal !== null ? String(occVal) : "",
    formatPwmTsvCell(rawPwm),
  ].join("\t");
}

function downloadTsvFile(content, filename) {
  if (typeof window.rice2netSaveFile === "function") {
    return window.rice2netSaveFile(content, filename, "text/tab-separated-values;charset=utf-8");
  }
  const blob = new Blob([content], { type: "text/tab-separated-values;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 100);
}

/**
 * Exports TF-promoter binding events for a single directed regulation edge as a TSV file.
 * @param {Object} edgeMeta - Edge metadata ({ sourceNode, targetNode, sourceId, targetId, weight, z_score, sign }).
 * @param {Array<Object>} binds - Binding event records fetched for this directed edge.
 */
window.exportEdgeBindsTSV = function (edgeMeta, binds) {
  try {
    if (!Array.isArray(binds) || binds.length === 0) {
      alert("No promoter-binding events available to export for this edge.");
      return;
    }

    const sourceOut =
      edgeMeta && edgeMeta.sourceNode && window.getExportNodeId
        ? window.getExportNodeId(edgeMeta.sourceNode)
        : String((edgeMeta && (edgeMeta.sourceOut || edgeMeta.sourceId)) || "");
    const targetOut =
      edgeMeta && edgeMeta.targetNode && window.getExportNodeId
        ? window.getExportNodeId(edgeMeta.targetNode)
        : String((edgeMeta && (edgeMeta.targetOut || edgeMeta.targetId)) || "");

    const normalizedMeta = {
      sourceOut,
      targetOut,
      weight:
        edgeMeta && edgeMeta.weight !== undefined && edgeMeta.weight !== null
          ? edgeMeta.weight
          : "1",
      z_score:
        edgeMeta && edgeMeta.z_score !== undefined && edgeMeta.z_score !== null
          ? edgeMeta.z_score
          : "",
      sign: (edgeMeta && edgeMeta.sign) || "",
    };

    const sortedBinds = sortPromoterBindEntries(binds);
    const rows = [PROMOTER_BIND_TSV_HEADERS.join("\t")];
    sortedBinds.forEach((b) => {
      rows.push(buildPromoterBindTsvRow(normalizedMeta, b));
    });

    const sanitizeFilePart = (val) =>
      String(val || "unknown")
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "") || "unknown";

    const filename = `promoter_binding_${sanitizeFilePart(sourceOut)}_to_${sanitizeFilePart(targetOut)}.tsv`;
    downloadTsvFile(rows.join("\n"), filename);
  } catch (e) {
    console.error("Failed to export edge promoter-binding events TSV:", e);
    alert("Promoter-binding export failed. Please check the browser console for details.");
  }
};

let isExportingRegulationBinds = false;

/**
 * Fetches and exports a TSV table containing all TF-promoter binding events
 * across every visible regulation edge from the active Promoter-Binding Motifs analysis.
 */
window.exportRegulationBindsTSV = async function () {
  if (isExportingRegulationBinds) return;
  isExportingRegulationBinds = true;

  const exportBtn = document.getElementById("pbm-export-btn");
  const originalBtnText = exportBtn ? exportBtn.textContent : null;
  const loader = document.getElementById("loader");
  const loaderText = document.getElementById("loader-text");
  const progressBar = document.getElementById("progress-bar");

  try {
    if (typeof window.reapplyColors === "function") window.reapplyColors();

    const visibleNodeMap = new Map();
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n || n.isDummy || String(n.id).startsWith("__dummy")) continue;
      if ((n.isRogue && !VISIBILITY_STATE.Rogue) || n.color === CONFIG.visuals.colors.Transparent) continue;
      visibleNodeMap.set(String(n.id), n);
    }

    const directedEdges = [];
    const seenDirectedKeys = new Set();
    const uniqueQueryPairs = [];
    const seenQueryKeys = new Set();

    links.forEach((l) => {
      if (!l || !l.has_regulates || !Array.isArray(l.directions) || l.directions.length === 0) return;

      const weight = l.weight !== undefined && l.weight !== null ? l.weight : (l.value || l.w || "1");
      const zScoreVal = l.z_score !== undefined && l.z_score !== null ? l.z_score : "";
      const signVal = l.sign || "";

      l.directions.forEach((dir) => {
        if (!dir || !dir.src || !dir.tgt) return;
        const dirSrcId = String(dir.src);
        const dirTgtId = String(dir.tgt);
        const dirSrcNode = visibleNodeMap.get(dirSrcId);
        const dirTgtNode = visibleNodeMap.get(dirTgtId);
        if (!dirSrcNode || !dirTgtNode) return;

        const directedKey = `${dirSrcId}->${dirTgtId}`;
        if (seenDirectedKeys.has(directedKey)) return;
        seenDirectedKeys.add(directedKey);

        const lookupSource = String(dirSrcNode.rap_id || dirSrcId);
        const lookupTarget = String(dirTgtNode.rap_id || dirTgtId);
        const queryKey = `${lookupSource}->${lookupTarget}`;

        if (!seenQueryKeys.has(queryKey)) {
          seenQueryKeys.add(queryKey);
          uniqueQueryPairs.push({ source: lookupSource, target: lookupTarget });
        }

        const sourceOut = window.getExportNodeId ? window.getExportNodeId(dirSrcNode) : dirSrcId;
        const targetOut = window.getExportNodeId ? window.getExportNodeId(dirTgtNode) : dirTgtId;
        if (!sourceOut || !targetOut) return;

        directedEdges.push({
          queryKey,
          sourceOut,
          targetOut,
          weight,
          z_score: zScoreVal,
          sign: signVal,
        });
      });
    });

    if (directedEdges.length === 0) {
      alert("No regulation edges available to export. Run Promoter-Binding Motifs analysis first.");
      return;
    }

    directedEdges.sort((a, b) => {
      const sCmp = String(a.sourceOut).localeCompare(String(b.sourceOut));
      if (sCmp !== 0) return sCmp;
      return String(a.targetOut).localeCompare(String(b.targetOut));
    });

    if (exportBtn) {
      exportBtn.disabled = true;
      exportBtn.textContent = "EXPORTING...";
    }
    if (document.body && document.body.classList) {
      document.body.classList.add("is-loading");
    }
    if (loader && loaderText) {
      loader.style.display = "block";
      loaderText.innerText = "EXPORTING PROMOTER-BINDING EVENTS... 0%";
      if (progressBar) progressBar.style.width = "0%";
    }

    const activeSources =
      window.REGULATION_STATE &&
      Array.isArray(window.REGULATION_STATE.sources) &&
      window.REGULATION_STATE.sources.length > 0
        ? window.REGULATION_STATE.sources
        : null;

    const apiMode = window.RICE2NET_API ? window.RICE2NET_API.getMode() : "http";
    const isBatchedMode = apiMode === "http" || apiMode === "tauri";
    const batchSize = isBatchedMode ? (apiMode === "tauri" ? 500 : 250) : uniqueQueryPairs.length;
    const totalBatches = Math.max(1, Math.ceil(uniqueQueryPairs.length / batchSize));
    const allBindsByPair = Object.create(null);
    const allPwmsByMotif = Object.create(null);

    for (let i = 0; i < uniqueQueryPairs.length; i += batchSize) {
      const batchPairs = uniqueQueryPairs.slice(i, i + batchSize);
      const data = await window.RICE2NET_API.getBindsBatch(batchPairs, activeSources);
      const bindsByPair = (data && data.bindsByPair) || {};
      const pwmsByMotif = (data && data.pwmsByMotif) || {};
      Object.keys(bindsByPair).forEach((k) => {
        allBindsByPair[k] = bindsByPair[k];
      });
      Object.keys(pwmsByMotif).forEach((mId) => {
        if (!(mId in allPwmsByMotif)) allPwmsByMotif[mId] = pwmsByMotif[mId];
      });

      if (loaderText && progressBar) {
        const currentBatch = Math.floor(i / batchSize) + 1;
        const pct = Math.round((currentBatch / totalBatches) * 100);
        loaderText.innerText = `EXPORTING PROMOTER-BINDING EVENTS... ${pct}%`;
        progressBar.style.width = `${pct}%`;
      }

      if (isBatchedMode && totalBatches > 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }

    const rows = [PROMOTER_BIND_TSV_HEADERS.join("\t")];
    let eventCount = 0;

    directedEdges.forEach((edgeMeta) => {
      const binds = allBindsByPair[edgeMeta.queryKey];
      if (!Array.isArray(binds) || binds.length === 0) return;
      const sortedBinds = sortPromoterBindEntries(binds);
      sortedBinds.forEach((b) => {
        rows.push(buildPromoterBindTsvRow(edgeMeta, b, allPwmsByMotif));
        eventCount++;
      });
    });

    if (eventCount === 0) {
      alert("No promoter-binding events found for the current regulation edges.");
      return;
    }

    downloadTsvFile(rows.join("\n"), "promoter_binding_events.tsv");
  } catch (e) {
    console.error("Failed to export promoter-binding events TSV:", e);
    alert("Promoter-binding events export failed. Please check the browser console for details.");
  } finally {
    isExportingRegulationBinds = false;
    if (loader) loader.style.display = "none";
    if (exportBtn) {
      exportBtn.disabled = false;
      if (originalBtnText !== null) exportBtn.textContent = originalBtnText;
    }
    if (document.body && document.body.classList) {
      document.body.classList.remove("is-loading");
    }
  }
};

initExportControls();
window.addEventListener("load", initExportControls);

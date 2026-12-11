/**
 * filter.js - Subnetwork Extraction & Filtering Domain Module
 * 
 * Implements target gene subnetwork extraction, neighborhood expansion by search depth,
 * leaf pruning algorithms, single-node contraction/expansion/pop operations, and network restoration.
 */

window.__APP_CORE__ = window.__APP_CORE__ || {};

/**
 * Standard utility to parse raw user target input strings into an array of distinct target tokens.
 * Handles newlines, tabs, commas, and safely handles rice symbols containing semicolons (e.g. HKT1;5).
 * @param {string|Array<string>} rawInput - Input target text or array of strings.
 * @returns {Array<string>} Cleaned array of target search tokens.
 */
window.parseRawTargets = function (rawInput) {
  if (!rawInput) return [];
  const inputList = Array.isArray(rawInput) ? rawInput : [rawInput];
  const results = [];
  inputList.forEach((item) => {
    if (!item) return;
    String(item)
      .split(/[\r\n,\t\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((s) => {
        if (s.includes(";") && !/^[A-Za-z0-9_]+;\d+$/i.test(s)) {
          s.split(/;\s*/).map((p) => p.trim()).filter(Boolean).forEach((p) => {
            if (!results.includes(p)) results.push(p);
          });
        } else {
          if (!results.includes(s)) results.push(s);
        }
      });
  });
  return results;
};

/**
 * Resolves user target strings (RAP IDs, MSU IDs, and Gene Identifiers/Symbols) to internal node IDs.
 * Supports RAP locus/transcript IDs, MSU IDs (with/without LOC_ or isoform, multi-MSU), and gene identifiers (with/without Os prefix).
 * @param {Array<string>} rawTargets - Array of raw input target identifiers.
 * @returns {Set<string>} Set of resolved internal node IDs.
 */
window.resolveTargetIds = function (rawTargets) {
  const resolved = new Set();
  if (!rawTargets) return resolved;

  const expandedTargets = window.parseRawTargets(rawTargets);
  if (expandedTargets.length === 0) return resolved;

  const normalize = (s) => String(s || "").trim().toLowerCase();
  const normalizeMsu = (s) => normalize(s).replace(/^loc_/, "").replace(/\.\d+$/, "");
  const normalizeRap = (s) => normalize(s).replace(/^(os\d{2})t(\d{7})(-\d+)?$/, "$1g$2");

  const targetSet = new Set();
  const targetMsuSet = new Set();

  expandedTargets.forEach((raw) => {
    const n = normalize(raw);
    if (!n) return;
    targetSet.add(n);

    // Support RAP transcript ID -> RAP gene ID (e.g. Os01t0100900-01 -> os01g0100900)
    const rap = normalizeRap(n);
    if (rap !== n) targetSet.add(rap);

    // Support MSU ID normalization (strip LOC_ and .isoform)
    targetMsuSet.add(normalizeMsu(n));

    // Support Os-prefixed rice gene symbols (e.g. OsNAC20 -> nac20, OsDREB2A -> dreb2a)
    if (n.startsWith("os") && n.length > 3 && !/^os\d{2}[gt]\d+/i.test(n)) {
      targetSet.add(n.slice(2));
    }
  });

  const matchesSingle = (val, isMsu = false) => {
    if (!val || val === "." || val === "-" || val === "null" || val === "none") return false;
    const nVal = normalize(val);
    if (targetSet.has(nVal)) return true;
    if (nVal.startsWith("os") && !/^os\d{2}[gt]\d+/i.test(nVal)) {
      if (targetSet.has(nVal.slice(2))) return true;
    }
    const rapVal = normalizeRap(nVal);
    if (rapVal !== nVal && targetSet.has(rapVal)) return true;
    if (isMsu || nVal.startsWith("loc_os") || /^os\d{2}g\d{5}(\.\d+)?$/i.test(nVal)) {
      if (targetMsuSet.has(normalizeMsu(nVal))) return true;
    }
    return false;
  };

  const matchesTarget = (val, isMsu = false) => {
    if (!val || val === "." || val === "-" || val === "null" || val === "none") return false;
    const str = String(val).trim();
    if (matchesSingle(str, isMsu)) return true;
    if (isMsu && (str.includes(",") || str.includes(";") || str.includes(" "))) {
      const parts = str.split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
      return parts.some((p) => matchesSingle(p, true));
    }
    return false;
  };

  const checkNode = (n) => {
    if (!n || n.isDummy) return;
    const id = String(n.id);
    if (id.startsWith("__dummy")) return;
    if (matchesTarget(id)) { resolved.add(id); return; }
    if (n.rap_id && matchesTarget(n.rap_id)) { resolved.add(id); return; }
    if (n.msu_id && matchesTarget(n.msu_id, true)) { resolved.add(id); return; }
    if (n.identifier && matchesTarget(n.identifier)) { resolved.add(id); return; }
    if (n.tf_id && matchesTarget(n.tf_id, true)) { resolved.add(id); return; }
    if (n.symbol && matchesTarget(n.symbol)) { resolved.add(id); return; }

    if (n.metadata) {
      const meta = n.metadata;
      const keys = ["MSU_ID", "MSU ID", "msu_id", "RAP_ID", "RAP ID", "Identifier", "identifier", "Symbol", "symbol"];
      for (const k of keys) {
        if (meta[k]) {
          const isMsuKey = k.toUpperCase().includes("MSU");
          if (matchesTarget(meta[k], isMsuKey)) {
            resolved.add(id);
            return;
          }
          const parts = String(meta[k]).split(/[,;\t]+/).map((s) => s.trim()).filter(Boolean);
          if (parts.some((p) => matchesSingle(p, isMsuKey))) {
            resolved.add(id);
            return;
          }
        }
      }
    }
  };

  if (Array.isArray(nodes)) nodes.forEach(checkNode);
  if (RAW_DATA && Array.isArray(RAW_DATA.workingNodes) && RAW_DATA.workingNodes !== nodes) {
    RAW_DATA.workingNodes.forEach(checkNode);
  }
  if (RAW_DATA && Array.isArray(RAW_DATA.nodes)) RAW_DATA.nodes.forEach(checkNode);
  if (!window.IS_IMPORTED_NETWORK && RAW_DATA && Array.isArray(RAW_DATA.dbNodes)) {
    RAW_DATA.dbNodes.forEach(checkNode);
  }

  if (RAW_DATA && RAW_DATA.metaById) {
    const validIds = RAW_DATA.nodes ? new Set(RAW_DATA.nodes.map((n) => String(n.id))) : null;
    RAW_DATA.metaById.forEach((meta, rawId) => {
      const id = String(rawId);
      if (id.startsWith("__dummy") || resolved.has(id)) return;
      if (validIds && !validIds.has(id)) return;
      if (matchesTarget(id)) { resolved.add(id); return; }
      if (meta.rap_id && matchesTarget(meta.rap_id)) { resolved.add(id); return; }
      if (meta.identifier && matchesTarget(meta.identifier)) { resolved.add(id); return; }
      if (meta.msu_id && matchesTarget(meta.msu_id, true)) { resolved.add(id); return; }
      if (meta.symbol && matchesTarget(meta.symbol)) { resolved.add(id); return; }
      if (meta.metadata) {
        const keys = ["MSU_ID", "MSU ID", "msu_id", "RAP_ID", "RAP ID", "Identifier", "identifier", "Symbol", "symbol"];
        for (const k of keys) {
          if (meta.metadata[k]) {
            const isMsuKey = k.toUpperCase().includes("MSU");
            if (matchesTarget(meta.metadata[k], isMsuKey)) {
              resolved.add(id);
              return;
            }
          }
        }
      }
    });
  }

  return resolved;
};

/**
 * Copies cached metadata properties onto a target node object.
 * @param {Object} n - Target node object.
 */
function applyMetaToNode(n) {
  const m = RAW_DATA.metaById && RAW_DATA.metaById.get(String(n.id));
  if (m) {
    n.originalType = m.originalType || n.originalType || "Gene";
    n.symbol = n.symbol || m.symbol || "";
    n.rap_id = n.rap_id || m.rap_id || "";
    n.identifier = n.identifier || m.identifier || "";
    n.msu_id = n.msu_id || m.msu_id || "";
    n.metadata = { ...m.metadata };
    n.tfDetail = (m.tfDetail || []).map((x) => ({ ...x }));
    n.keggDetail = (m.keggDetail || []).map((x) => ({ ...x }));
  } else {
    n.originalType = n.originalType || "Gene";
    n.metadata = n.metadata || {};
    n.tfDetail = n.tfDetail || [];
    n.keggDetail = n.keggDetail || [];
    n.symbol = n.symbol || "";
  }
}

/**
 * Applies visual styling specifications onto a target node object.
 * @param {Object} n - Target node object.
 */
function applyTypeStyling(n) {
  if (window.applyNodeTypeStyling) {
    window.applyNodeTypeStyling(n);
    return;
  }

  if (n.originalType === "TF") {
    n.color = CONFIG.visuals.colors.TF;
    n.shape = "diamond";
    n.typeLabel = "Transcription Factor";
  } else {
    n.color = CONFIG.visuals.colors.Gene;
    n.shape = "circle";
    n.typeLabel = "Gene";
  }
}

/**
 * Removes a single node from the active subnetwork view.
 * @param {string} nodeId - Target node ID to remove.
 */
window.popNode = function(nodeId) {
    if (window.IS_IMPORTED_NETWORK) return;

    if (!RAW_DATA.workingNodes) RAW_DATA.workingNodes = [...RAW_DATA.nodes];
    if (!RAW_DATA.workingLinks) RAW_DATA.workingLinks = [...RAW_DATA.links];

    const activeNode = nodes.find(n => String(n.id) === String(nodeId));
    if (!activeNode) return;

    const affectedIds = new Set();
    links.forEach(l => {
        const s = String(l.source.id || l.source);
        const t = String(l.target.id || l.target);
        if (s === String(nodeId)) affectedIds.add(t);
        if (t === String(nodeId)) affectedIds.add(s);
    });

    RAW_DATA.workingNodes = RAW_DATA.workingNodes.filter(n => String(n.id) !== String(nodeId));
    RAW_DATA.workingLinks = RAW_DATA.workingLinks.filter(l =>
        String(l.source.id || l.source) !== String(nodeId) &&
        String(l.target.id || l.target) !== String(nodeId)
    );

    if (
        RAW_DATA.workingNodes.length === 0 &&
        typeof window.enterEmptyCanvas === "function"
    ) {
        window.enterEmptyCanvas({
            clearTargets: false,
            preserveImport: Boolean(window.IS_IMPORTED_NETWORK),
        });
        return;
    }

    window.IS_FILTERED_NETWORK = true;
    if (typeof window.updateClusterAvailability === "function") window.updateClusterAvailability();
    if (typeof window.applyEdgeFilter === "function") window.applyEdgeFilter();

    if (typeof window.runLocalPhysics === "function") {
        window.runLocalPhysics(Array.from(affectedIds));
    }
};

/**
 * Contracts leaf connections attached to a target node.
 * @param {string} nodeId - Target node ID to contract.
 */
window.contractNode = function(nodeId) {
    if (window.IS_IMPORTED_NETWORK) return;

    if (!RAW_DATA.workingNodes) RAW_DATA.workingNodes = [...RAW_DATA.nodes];
    if (!RAW_DATA.workingLinks) RAW_DATA.workingLinks = [...RAW_DATA.links];

    const activeNode = nodes.find(n => String(n.id) === String(nodeId));
    if (!activeNode) return;

    const uniqueNeighbors = new Map();
    nodes.forEach(n => uniqueNeighbors.set(String(n.id), new Set()));
    links.forEach(l => {
        const s = String(l.source.id || l.source);
        const t = String(l.target.id || l.target);
        if (s !== t) {
            if (uniqueNeighbors.has(s)) uniqueNeighbors.get(s).add(t);
            if (uniqueNeighbors.has(t)) uniqueNeighbors.get(t).add(s);
        }
    });

    const myNeighbors = uniqueNeighbors.get(String(nodeId)) || new Set();
    const isLeaf = myNeighbors.size <= 1;

    if (isLeaf) {
        window.popNode(nodeId);
        return;
    }

    const leavesToRemove = new Set();
    myNeighbors.forEach(neighborId => {
        if (uniqueNeighbors.get(neighborId)?.size === 1) {
            leavesToRemove.add(neighborId);
        }
    });

    if (leavesToRemove.size === 0) return;

    const affectedIds = new Set([String(nodeId)]);

    RAW_DATA.workingNodes = RAW_DATA.workingNodes.filter(n => !leavesToRemove.has(String(n.id)));
    RAW_DATA.workingLinks = RAW_DATA.workingLinks.filter(l => {
        const s = String(l.source.id || l.source);
        const t = String(l.target.id || l.target);
        return !leavesToRemove.has(s) && !leavesToRemove.has(t);
    });

    window.IS_FILTERED_NETWORK = true;
    if (typeof window.updateClusterAvailability === "function") window.updateClusterAvailability();
    if (typeof window.applyEdgeFilter === "function") window.applyEdgeFilter();

    if (typeof window.runLocalPhysics === "function") {
        window.runLocalPhysics(Array.from(affectedIds));
    }
};

/**
 * Checks whether a master edge passes the active Z-Score threshold (if enabled).
 * @param {Object} l - Edge object from RAW_DATA.links.
 * @returns {boolean} True if edge qualifies under current Z-Score setting.
 */
function edgePassesZScore(l) {
  if (typeof ZSCORE_STATE === "undefined" || !ZSCORE_STATE.enabled) return true;
  if (!l || l.z_score === null || l.z_score === undefined || l.z_score === "") return false;
  const z = Number(l.z_score);
  return Number.isFinite(z) && z >= ZSCORE_STATE.threshold;
}

/**
 * Expands a target node by adding back its missing 1st-degree neighbors from the master topology
 * (or directly from Neo4j when the global network has not been loaded into memory),
 * respecting the active Z-Score threshold when enabled.
 * @param {string} nodeId - Target node ID to expand.
 */
window.expandNode = async function(nodeId) {
    if (window.IS_IMPORTED_NETWORK) return;

    const strNodeId = String(nodeId);
    const connectNeighbors = document.getElementById("target-cross-edges")
      ? document.getElementById("target-cross-edges").checked
      : true;

    // On-demand database expansion when global network is not loaded in browser memory
    if (!window.IS_GLOBAL_LOADED) {
        if (!Array.isArray(RAW_DATA.workingNodes)) RAW_DATA.workingNodes = [...nodes];
        if (!Array.isArray(RAW_DATA.workingLinks)) RAW_DATA.workingLinks = [...links];

        const targetNode = RAW_DATA.workingNodes.find(n => String(n.id) === strNodeId);
        const activeNode = nodes.find(n => String(n.id) === strNodeId);
        if (!targetNode || !activeNode) return;

        const currentWorkingIds = new Set(RAW_DATA.workingNodes.map(n => String(n.id)));
        const minZ =
          typeof ZSCORE_STATE !== "undefined" &&
          ZSCORE_STATE.enabled &&
          Number.isFinite(Number(ZSCORE_STATE.threshold))
            ? Number(ZSCORE_STATE.threshold)
            : null;

        const loader = document.getElementById("loader");
        const loaderText = document.getElementById("loader-text");
        const progressBar = document.getElementById("progress-bar");
        if (document.body && document.body.classList) document.body.classList.add("is-loading");
        if (loader) loader.style.display = "block";
        if (loaderText) loaderText.innerText = "EXPANDING NODE...";
        if (progressBar) progressBar.style.width = "60%";

        try {
            const res = await window.RICE2NET_API.expandNode({
                nodeId: strNodeId,
                existingNodeIds: Array.from(currentWorkingIds),
                minZ,
                connectNeighbors,
            });

            const returnedNodes = Array.isArray(res && res.nodes) ? res.nodes : [];
            const returnedEdges = Array.isArray(res && res.edges) ? res.edges : [];

            const affectedIds = new Set([strNodeId]);
            const currentAdj = RAW_DATA.adjacency ? RAW_DATA.adjacency.get(strNodeId) || [] : [];
            for (let i = 0; i < currentAdj.length; i++) {
                affectedIds.add(currentAdj[i].n);
            }

            if (!RAW_DATA.metaById) RAW_DATA.metaById = new Map();
            const baseX = activeNode.x != null ? activeNode.x : (typeof width !== "undefined" ? width / 2 : 500);
            const baseY = activeNode.y != null ? activeNode.y : (typeof height !== "undefined" ? height / 2 : 400);

            const nodesToAdd = [];
            for (let i = 0; i < returnedNodes.length; i++) {
                const n = returnedNodes[i];
                const nId = String(n.id);
                if (currentWorkingIds.has(nId)) continue;

                const nn = {
                    ...n,
                    id: nId,
                    x: baseX + (Math.random() * 20 - 10),
                    y: baseY + (Math.random() * 20 - 10),
                    vx: 0,
                    vy: 0,
                    isRogue: false,
                    dashed: false,
                    _hasLayoutPos: true,
                    metadata: {},
                    tfDetail: [],
                    keggDetail: [],
                    originalType: n.originalType || "Gene",
                    identifier: n.identifier || "",
                    symbol: n.symbol || "",
                    msu_id: n.msu_id || "",
                };
                if (nn.msu_id) nn.metadata["MSU_ID"] = nn.msu_id;
                if (nn.identifier) nn.metadata["Identifier"] = nn.identifier;
                if (typeof applyTypeStyling === "function") applyTypeStyling(nn);

                RAW_DATA.metaById.set(nId, {
                    originalType: nn.originalType,
                    symbol: nn.symbol,
                    rap_id: nn.id,
                    identifier: nn.identifier,
                    msu_id: nn.msu_id,
                    metadata: { ...nn.metadata },
                    tfDetail: [],
                    keggDetail: [],
                });

                nodesToAdd.push(nn);
                currentWorkingIds.add(nId);
                affectedIds.add(nId);
            }

            const existingWorkingLinkKeys = new Set(
                RAW_DATA.workingLinks.map(l => {
                    const s = String(l.source?.id || l.source);
                    const t = String(l.target?.id || l.target);
                    return s < t ? `${s}-${t}` : `${t}-${s}`;
                })
            );

            const newEdges = [];
            for (let i = 0; i < returnedEdges.length; i++) {
                const e = returnedEdges[i];
                if (!e) continue;
                const s = String(e.source?.id || e.source);
                const t = String(e.target?.id || e.target);
                if (!s || !t || s === t) continue;
                if (!currentWorkingIds.has(s) || !currentWorkingIds.has(t)) continue;
                const key = s < t ? `${s}-${t}` : `${t}-${s}`;
                if (existingWorkingLinkKeys.has(key)) continue;

                existingWorkingLinkKeys.add(key);
                newEdges.push({
                    source: s,
                    target: t,
                    weight: e.weight !== undefined && e.weight !== null ? e.weight : 1,
                    z_score: e.z_score !== undefined && e.z_score !== null ? e.z_score : null,
                    sign: e.sign || null,
                    has_interacts: e.has_interacts !== false,
                    has_regulates: false,
                    directions: null,
                    reg_matched: false,
                });
                affectedIds.add(s);
                affectedIds.add(t);
            }

            if (nodesToAdd.length === 0 && newEdges.length === 0) return;

            RAW_DATA.workingNodes.push(...nodesToAdd);
            RAW_DATA.workingLinks.push(...newEdges);

            window.IS_FILTERED_NETWORK = true;
            if (typeof window.updateClusterAvailability === "function") window.updateClusterAvailability();
            if (typeof window.applyEdgeFilter === "function") window.applyEdgeFilter();
            if (typeof window.runLocalPhysics === "function") {
                window.runLocalPhysics(Array.from(affectedIds));
            }
        } catch (err) {
            console.error("Failed to expand node:", err);
            alert("Failed to expand node neighbors from database.");
        } finally {
            if (loader) loader.style.display = "none";
            if (document.body && document.body.classList) document.body.classList.remove("is-loading");
        }
        return;
    }

    if (!RAW_DATA.workingNodes) RAW_DATA.workingNodes = [...RAW_DATA.nodes];
    if (!RAW_DATA.workingLinks) RAW_DATA.workingLinks = [...RAW_DATA.links];

    const targetNode = RAW_DATA.workingNodes.find(n => String(n.id) === strNodeId);
    if (!targetNode) return;

    const activeNode = nodes.find(n => String(n.id) === strNodeId);
    if (!activeNode) return;

    const fullAdj = window.__APP_CORE__.getFullAdjacency
      ? window.__APP_CORE__.getFullAdjacency()
      : window.__APP_CORE__.buildAdjacency(RAW_DATA.nodes, RAW_DATA.links);

    const fullNeighbors = new Set();
    const myFullEntries = fullAdj.get(strNodeId) || [];
    for (let i = 0; i < myFullEntries.length; i++) {
      const edgeObj = RAW_DATA.links[myFullEntries[i].idx];
      if (!edgePassesZScore(edgeObj)) continue;
      fullNeighbors.add(myFullEntries[i].n);
    }

    const currentWorkingIds = new Set(RAW_DATA.workingNodes.map(n => String(n.id)));
    const newNeighborIds = new Set([...fullNeighbors].filter(id => !currentWorkingIds.has(id)));

    const existingWorkingLinkKeys = new Set(
        RAW_DATA.workingLinks.map(l => {
            const s = String(l.source.id || l.source);
            const t = String(l.target.id || l.target);
            return s < t ? `${s}-${t}` : `${t}-${s}`;
        })
    );

    // Also detect any direct edges between strNodeId and existing canvas nodes that were previously omitted
    const missingDirectEdgeIndices = [];
    for (let i = 0; i < myFullEntries.length; i++) {
        const entry = myFullEntries[i];
        const edgeObj = RAW_DATA.links[entry.idx];
        if (!edgePassesZScore(edgeObj)) continue;
        if (currentWorkingIds.has(entry.n)) {
            const key = strNodeId < entry.n ? `${strNodeId}-${entry.n}` : `${entry.n}-${strNodeId}`;
            if (!existingWorkingLinkKeys.has(key)) missingDirectEdgeIndices.push(entry.idx);
        }
    }

    if (newNeighborIds.size === 0 && missingDirectEdgeIndices.length === 0) return;

    const nodesToAdd = [];
    const affectedIds = new Set([strNodeId]);

    const currentAdj = RAW_DATA.adjacency ? RAW_DATA.adjacency.get(strNodeId) || [] : [];
    for (let i = 0; i < currentAdj.length; i++) {
      affectedIds.add(currentAdj[i].n);
    }

    RAW_DATA.nodes.forEach(n => {
        const nId = String(n.id);
        if (newNeighborIds.has(nId)) {
            const nn = { ...n, x: activeNode.x + (Math.random() * 20 - 10), y: activeNode.y + (Math.random() * 20 - 10), vx: 0, vy: 0, isRogue: false, dashed: false, _hasLayoutPos: true };
            if (typeof applyMetaToNode === "function") applyMetaToNode(nn);
            if (typeof applyTypeStyling === "function") applyTypeStyling(nn);
            nodesToAdd.push(nn);
            currentWorkingIds.add(nId);
            affectedIds.add(nId);
        }
    });

    RAW_DATA.workingNodes.push(...nodesToAdd);

    const newEdges = [];
    const considerLinkByIdx = (idx, forceDirect = false) => {
        const l = RAW_DATA.links[idx];
        if (!l || !edgePassesZScore(l)) return;
        const s = String(l.source.id || l.source);
        const t = String(l.target.id || l.target);
        const key = s < t ? `${s}-${t}` : `${t}-${s}`;
        if (existingWorkingLinkKeys.has(key)) return;

        const sIsNew = newNeighborIds.has(s);
        const tIsNew = newNeighborIds.has(t);

        if (forceDirect || (s === strNodeId && tIsNew) || (t === strNodeId && sIsNew)) {
            newEdges.push(l);
            existingWorkingLinkKeys.add(key);
            affectedIds.add(s);
            affectedIds.add(t);
        } else if (connectNeighbors && ((sIsNew && currentWorkingIds.has(t)) || (tIsNew && currentWorkingIds.has(s)))) {
            newEdges.push(l);
            existingWorkingLinkKeys.add(key);
            affectedIds.add(s);
            affectedIds.add(t);
        }
    };

    missingDirectEdgeIndices.forEach((idx) => considerLinkByIdx(idx, true));

    newNeighborIds.forEach((nId) => {
        const entries = fullAdj.get(nId) || [];
        for (let i = 0; i < entries.length; i++) {
            considerLinkByIdx(entries[i].idx, false);
        }
    });

    RAW_DATA.workingLinks.push(...newEdges);

    window.IS_FILTERED_NETWORK = true;
    if (typeof window.updateClusterAvailability === "function") window.updateClusterAvailability();
    if (typeof window.applyEdgeFilter === "function") window.applyEdgeFilter();

    if (typeof window.runLocalPhysics === "function") {
        window.runLocalPhysics(Array.from(affectedIds));
    }
};

/**
 * Restores the subnetwork view back to full master network topology.
 */
window.resetToFull = async function () {
  if (window.IS_IMPORTED_NETWORK && typeof window.showFullImportedNetwork === "function") {
    return window.showFullImportedNetwork();
  }
  if (typeof window.enterEmptyCanvas === "function") {
    window.enterEmptyCanvas({ clearTargets: true, preserveImport: false });
    return;
  }

  const loader = document.getElementById("loader");
  const progressBar = document.getElementById("progress-bar");
  const loaderText = document.getElementById("loader-text");

  loader.style.display = "block";
  loaderText.innerText = "RESTORING NETWORK... 0%";
  progressBar.style.width = "0%";
  await sleep(50);

  if (
    typeof ZSCORE_STATE !== "undefined" &&
    ZSCORE_STATE.enabled &&
    typeof window.updateZScoreControlUI === "function"
  ) {
    window.updateZScoreControlUI(ZSCORE_STATE.defaultThreshold);
  }

  if (typeof VISIBILITY_STATE !== "undefined") {
    VISIBILITY_STATE.Rogue = 0;
  }

  if (simulation) simulation.stop();

  const text = document.getElementById("target-input").value;
  const rawTargets = window.parseRawTargets
    ? window.parseRawTargets(text)
    : text.split(/[\r\n,\t]+/).map((s) => s.trim()).filter(Boolean);

  const targetSet = window.resolveTargetIds(rawTargets);
  const hasTargets = targetSet.size > 0;

  document.getElementById("legend-target").style.display = hasTargets
    ? "flex"
    : "none";

  const hasCachedPos =
    RAW_DATA.nodes.length > 0 &&
    RAW_DATA.nodes.some((n) => n.x !== null && n.x !== undefined && n.y !== null && n.y !== undefined);

  nodes = [];
  const totalN = RAW_DATA.nodes.length;
  const chunkSize = 5000;

  const w = typeof width !== "undefined" ? width : window.innerWidth || 1000;
  const h = typeof height !== "undefined" ? height : window.innerHeight || 1000;

  rng = mulberry32(typeof _seed !== "undefined" ? _seed : 42);

  for (let i = 0; i < totalN; i += chunkSize) {
    const slice = RAW_DATA.nodes.slice(i, i + chunkSize);
    const chunk = slice.map((n) => {
      const nodeHasPos = n.x !== null && n.x !== undefined && n.y !== null && n.y !== undefined;
      const newNode = hasCachedPos
        ? { ...n, _hasLayoutPos: nodeHasPos }
        : { ...n, x: w / 2 + random(), y: h / 2 + random(), vx: 0, vy: 0, _hasLayoutPos: false };
      applyMetaToNode(newNode);
      applyTypeStyling(newNode);
      if (hasTargets && targetSet.has(String(newNode.id))) {
        newNode.color =
          typeof CONFIG !== "undefined" && CONFIG.visuals
            ? CONFIG.visuals.colors.Green
            : "#00ff00";
        newNode.typeLabel = "Target Gene";
        newNode.strokeColor = newNode.color;
        newNode.strokeWidth = 2;
      }
      return newNode;
    });
    nodes.push(...chunk);

    const pct = Math.round(((i + chunkSize) / totalN) * 100);
    progressBar.style.width = pct + "%";
    loaderText.innerText = `RESTORING NETWORK... ${Math.min(pct, 100)}%`;
    await sleep(10);
  }

  RAW_DATA.workingNodes = nodes;
  RAW_DATA.workingLinks = null;

  window.IS_FILTERED_NETWORK = false;
  if (typeof window.updateClusterAvailability === "function") window.updateClusterAvailability();

  if (typeof window.applyEdgeFilter === "function") {
    window.applyEdgeFilter();
  }

  if (hasCachedPos) {
    loaderText.innerText = "FINALIZING NETWORK VIEW...";
    await sleep(50);
    loader.style.display = "none";
    finishSetup(true);
  } else {
    startCalculation(true);
  }
};

/**
 * Extracts a subnetwork centered around user-specified target genes up to a specified depth.
 */
window.runFilter = async function () {
  const text = document.getElementById("target-input").value;
  if (!text.trim()) {
    alert("Please enter target genes.");
    return;
  }

  const rawTargets = window.parseRawTargets
    ? window.parseRawTargets(text)
    : text.split(/[\r\n,\t]+/).map((s) => s.trim()).filter(Boolean);

  let parsedDepth = parseInt(document.getElementById("target-depth").value);
  const depth = isNaN(parsedDepth) ? 1 : Math.max(0, parsedDepth);

  const prune = document.getElementById("target-prune").checked;
  const connectNeighbors = document.getElementById("target-cross-edges")
    ? document.getElementById("target-cross-edges").checked
    : true;

  const loader = document.getElementById("loader");
  const progressBar = document.getElementById("progress-bar");

  // On-demand database subnetwork query when global network is not loaded and not in imported mode
  if (!window.IS_IMPORTED_NETWORK && !window.IS_GLOBAL_LOADED) {
    if (
      window.RICE2NET_API &&
      typeof window.RICE2NET_API.isDesktopMode === "function" &&
      window.RICE2NET_API.isDesktopMode() &&
      window.NETWORK_META &&
      window.NETWORK_META.coexpressionInstalled === false
    ) {
      if (typeof window.openDesktopPacksModal === "function") {
        window.openDesktopPacksModal(
          "Querying the full 1.55M-edge reference network requires the optional Reference Coexpression Network & Clusters pack. Download or import rice_coexpression.db.gz below, or import your own network file."
        );
      } else {
        alert("Please install the optional Reference Coexpression Network pack in Data Packs to query the reference network.");
      }
      return;
    }

    if (document.body && document.body.classList) document.body.classList.add("is-loading");
    if (loader) loader.style.display = "block";
    document.getElementById("loader-text").innerText = "QUERYING SUBNETWORK...";
    if (progressBar) progressBar.style.width = "40%";
    await sleep(30);

    try {
      const minZ =
        typeof ZSCORE_STATE !== "undefined" &&
        ZSCORE_STATE.enabled &&
        Number.isFinite(Number(ZSCORE_STATE.threshold))
          ? Number(ZSCORE_STATE.threshold)
          : null;

      const res = await window.RICE2NET_API.querySubnetwork({
        targets: rawTargets,
        depth,
        connectNeighbors,
        prune,
        minZ,
      });

      const returnedNodes = Array.isArray(res && res.nodes) ? res.nodes : [];
      const returnedEdges = Array.isArray(res && res.edges) ? res.edges : [];
      const resolvedTargetSet = new Set(
        Array.isArray(res && res.resolvedTargetIds) ? res.resolvedTargetIds.map(String) : []
      );

      if (returnedNodes.length === 0) {
        if (loader) loader.style.display = "none";
        if (document.body && document.body.classList) document.body.classList.remove("is-loading");
        alert(`No valid targets found.\nChecked ${rawTargets.length} IDs.`);
        return;
      }

      if (progressBar) progressBar.style.width = "85%";

      if (typeof window.closeDetails === "function") window.closeDetails();
      if (typeof window.resetClustersState === "function") window.resetClustersState();
      if (typeof window.clearPromoterMotifAnalysis === "function") {
        window.clearPromoterMotifAnalysis(true);
      }
      if (typeof VISIBILITY_STATE !== "undefined") {
        VISIBILITY_STATE.EdgeBoth = 0;
      }

      const w = typeof width !== "undefined" ? width : window.innerWidth || 1000;
      const h = typeof height !== "undefined" ? height : window.innerHeight || 1000;
      rng = mulberry32(typeof _seed !== "undefined" ? _seed : 42);

      const subNodes = returnedNodes.map((n) => {
        const idStr = String(n.id);
        const isRogueNode = Boolean(n.isRogue);
        const isTargetNode = Boolean(n.isTarget || resolvedTargetSet.has(idStr));
        const newNode = {
          ...n,
          id: idStr,
          x: isRogueNode ? null : w / 2 + random(),
          y: isRogueNode ? null : h / 2 + random(),
          vx: 0,
          vy: 0,
          isRogue: isRogueNode,
          dashed: isRogueNode,
          isTarget: isTargetNode,
          _hasLayoutPos: false,
          metadata: {},
          tfDetail: [],
          keggDetail: [],
          originalType: n.originalType || "Gene",
          identifier: n.identifier || "",
          symbol: n.symbol || "",
          msu_id: n.msu_id || "",
        };
        if (newNode.msu_id) newNode.metadata["MSU_ID"] = newNode.msu_id;
        if (newNode.identifier) newNode.metadata["Identifier"] = newNode.identifier;
        applyTypeStyling(newNode);
        if (isTargetNode) {
          newNode.color =
            typeof CONFIG !== "undefined" && CONFIG.visuals
              ? CONFIG.visuals.colors.Green
              : "#00ff00";
          newNode.typeLabel = "Target Gene";
          newNode.strokeColor = newNode.color;
          newNode.strokeWidth = 2;
        }
        return newNode;
      });

      const targetSubNodes = subNodes.filter((n) => n.isTarget);
      const allTargetsAreRogue =
        targetSubNodes.length > 0 && targetSubNodes.every((n) => n.isRogue);
      if (typeof VISIBILITY_STATE !== "undefined") {
        VISIBILITY_STATE.Rogue = allTargetsAreRogue ? 2 : 0;
      }
      const rogueCheckbox = document.getElementById("vis-Rogue");
      if (rogueCheckbox) rogueCheckbox.checked = allTargetsAreRogue;

      RAW_DATA.nodes = [];
      RAW_DATA.links = [];
      RAW_DATA.workingNodes = subNodes;
      RAW_DATA.workingLinks = returnedEdges;
      RAW_DATA.fullAdjacency = null;
      RAW_DATA._fullAdjacencyLinksRef = null;

      nodes = subNodes;
      if (
        window.__APP_CORE__ &&
        typeof window.__APP_CORE__.cacheMetaSnapshot === "function"
      ) {
        window.__APP_CORE__.cacheMetaSnapshot();
      }

      window.HAS_LOADED_NETWORK = true;
      window.IS_FILTERED_NETWORK = true;
      window.IS_GLOBAL_LOADED = false;
      window.IS_IMPORTED_NETWORK = false;
      if (typeof window.setEmptyCanvasVisible === "function") {
        window.setEmptyCanvasVisible(false);
      }

      const legendTarget = document.getElementById("legend-target");
      if (legendTarget) legendTarget.style.display = "flex";

      if (typeof window.updateClusterAvailability === "function") {
        window.updateClusterAvailability();
      }
      if (typeof window.applyEdgeFilter === "function") {
        window.applyEdgeFilter();
      }

      if (loader) loader.style.display = "none";
      if (document.body && document.body.classList) document.body.classList.remove("is-loading");

      startCalculation(true);
    } catch (err) {
      console.error("Subnetwork query failed:", err);
      if (loader) loader.style.display = "none";
      if (document.body && document.body.classList) document.body.classList.remove("is-loading");
      alert("Failed to query subnetwork from the Rice2Net server.");
    }
    return;
  }

  const targetSet = window.resolveTargetIds(rawTargets);

  loader.style.display = "block";
  document.getElementById("loader-text").innerText = "FILTERING NETWORK...";
  if (progressBar) progressBar.style.width = "100%";
  await sleep(50);

  // Preserve the user's current Z-Score slider value and compute the targeted subnetwork
  // strictly using edges with z_score >= ZSCORE_STATE.threshold (when Z-Score is available).
  const fullAdjacency = window.__APP_CORE__.getFullAdjacency
    ? window.__APP_CORE__.getFullAdjacency()
    : window.__APP_CORE__.buildAdjacency(RAW_DATA.nodes, RAW_DATA.links);

  const startNodes = new Set();
  targetSet.forEach((t) => {
    if (fullAdjacency.has(t)) startNodes.add(t);
  });

  if (startNodes.size === 0) {
    alert(`No valid targets found.\nChecked ${rawTargets.length} IDs.`);
    loader.style.display = "none";
    return;
  }

  const keptEdgeIndices = new Set();
  const visitedNodes = new Set(startNodes);
  let currentLayer = new Set(startNodes);

  for (let i = 0; i < depth; i++) {
    if (currentLayer.size === 0) break;
    const nextLayer = new Set();
    for (const nodeId of currentLayer) {
      const neighbors = fullAdjacency.get(nodeId) || [];
      for (const edgeObj of neighbors) {
        if (!edgePassesZScore(RAW_DATA.links[edgeObj.idx])) continue;
        if (!connectNeighbors) {
          keptEdgeIndices.add(edgeObj.idx);
        }
        if (!visitedNodes.has(edgeObj.n)) {
          visitedNodes.add(edgeObj.n);
          nextLayer.add(edgeObj.n);
        }
      }
    }
    currentLayer = nextLayer;
  }

  if (connectNeighbors) {
    visitedNodes.forEach((nodeId) => {
      const neighbors = fullAdjacency.get(nodeId) || [];
      for (const edgeObj of neighbors) {
        if (!edgePassesZScore(RAW_DATA.links[edgeObj.idx])) continue;
        if (visitedNodes.has(edgeObj.n)) {
          keptEdgeIndices.add(edgeObj.idx);
        }
      }
    });
  }

  if (prune && keptEdgeIndices.size > 0) {
    const localAdj = new Map();
    const edgeMap = new Map();
    for (const idx of keptEdgeIndices) {
      const l = RAW_DATA.links[idx];
      const s = String(l.source?.id || l.source);
      const t = String(l.target?.id || l.target);
      if (!localAdj.has(s)) localAdj.set(s, new Set());
      if (!localAdj.has(t)) localAdj.set(t, new Set());
      localAdj.get(s).add(t);
      localAdj.get(t).add(s);
      edgeMap.set(idx, [s, t]);
    }

    const queue = [];
    localAdj.forEach((neighbors, id) => {
      if (neighbors.size === 1 && !startNodes.has(id)) queue.push(id);
    });

    const removedNodes = new Set();
    while (queue.length > 0) {
      const u = queue.shift();
      removedNodes.add(u);
      const neighbors = localAdj.get(u);
      if (!neighbors) continue;
      for (const v of neighbors) {
        if (removedNodes.has(v)) continue;
        const vNeighbors = localAdj.get(v);
        vNeighbors.delete(u);
        if (vNeighbors.size === 1 && !startNodes.has(v)) queue.push(v);
      }
    }

    const prunedIndices = new Set();
    for (const idx of keptEdgeIndices) {
      const [s, t] = edgeMap.get(idx);
      if (!removedNodes.has(s) && !removedNodes.has(t)) prunedIndices.add(idx);
    }
    keptEdgeIndices.clear();
    prunedIndices.forEach((x) => keptEdgeIndices.add(x));
  }

  if (keptEdgeIndices.size === 0 && startNodes.size === 0) {
    alert("No edges found.");
    loader.style.display = "none";
    return;
  }

  const finalNodeIds = new Set();
  const subgraphLinks = [];

  for (const idx of keptEdgeIndices) {
    const l = RAW_DATA.links[idx];
    const s = String(l.source?.id || l.source);
    const t = String(l.target?.id || l.target);
    finalNodeIds.add(s);
    finalNodeIds.add(t);
    subgraphLinks.push(l);
  }

  const w = typeof width !== "undefined" ? width : window.innerWidth || 1000;
  const h = typeof height !== "undefined" ? height : window.innerHeight || 1000;

  rng = mulberry32(typeof _seed !== "undefined" ? _seed : 42);

  const subNodes = RAW_DATA.nodes
    .filter((n) => finalNodeIds.has(String(n.id)))
    .map((n) => {
      const newNode = {
        ...n,
        x: w / 2 + random(),
        y: h / 2 + random(),
        vx: 0,
        vy: 0,
        isRogue: false,
        dashed: false,
        _hasLayoutPos: false,
      };
      applyMetaToNode(newNode);
      applyTypeStyling(newNode);
      if (startNodes.has(String(newNode.id))) {
        newNode.isTarget = true;
        newNode.color =
          typeof CONFIG !== "undefined" && CONFIG.visuals
            ? CONFIG.visuals.colors.Green
            : "#00ff00";
        newNode.typeLabel = "Target Gene";
        newNode.strokeColor = newNode.color;
        newNode.strokeWidth = 2;
      }
      return newNode;
    });

  const subNodesMap = new Set(subNodes.map((n) => String(n.id)));
  const rawNodeById = new Map();
  if (RAW_DATA.nodes) {
    for (let i = 0; i < RAW_DATA.nodes.length; i++) {
      rawNodeById.set(String(RAW_DATA.nodes[i].id), RAW_DATA.nodes[i]);
    }
  }
  if (!window.IS_IMPORTED_NETWORK && RAW_DATA.dbNodes && RAW_DATA.dbNodes !== RAW_DATA.nodes) {
    for (let i = 0; i < RAW_DATA.dbNodes.length; i++) {
      const k = String(RAW_DATA.dbNodes[i].id);
      if (!rawNodeById.has(k)) rawNodeById.set(k, RAW_DATA.dbNodes[i]);
    }
  }
  targetSet.forEach((tId) => {
    const strTId = String(tId);
    if (!subNodesMap.has(strTId)) {
      const originalNode = rawNodeById.get(strTId);
      if (originalNode) {
        const newNode = {
          ...originalNode,
          x: null,
          y: null,
          vx: 0,
          vy: 0,
          isRogue: true,
          dashed: true,
          isTarget: true,
          _hasLayoutPos: false,
        };
        applyMetaToNode(newNode);
        applyTypeStyling(newNode);

        newNode.color =
          typeof CONFIG !== "undefined" && CONFIG.visuals
            ? CONFIG.visuals.colors.Green
            : "#00ff00";
        newNode.typeLabel = "Target Gene";
        newNode.strokeColor = newNode.color;
        newNode.strokeWidth = 2;

        subNodes.push(newNode);
      }
    }
  });

  // Keep rogue genes hidden by default unless every target in the filtered network is a rogue node
  const targetSubNodes = subNodes.filter((n) => n.isTarget);
  const allTargetsAreRogue =
    targetSubNodes.length > 0 && targetSubNodes.every((n) => n.isRogue);
  if (typeof VISIBILITY_STATE !== "undefined") {
    VISIBILITY_STATE.Rogue = allTargetsAreRogue ? 2 : 0;
  }
  const rogueCheckbox = document.getElementById("vis-Rogue");
  if (rogueCheckbox) rogueCheckbox.checked = allTargetsAreRogue;

  RAW_DATA.workingNodes = subNodes;
  RAW_DATA.workingLinks = subgraphLinks;

  window.HAS_LOADED_NETWORK = true;
  window.IS_FILTERED_NETWORK = true;
  if (typeof window.setEmptyCanvasVisible === "function") {
    window.setEmptyCanvasVisible(false);
  }

  document.getElementById("legend-target").style.display = "flex";

  if (typeof window.updateClusterAvailability === "function") window.updateClusterAvailability();

  if (typeof window.applyEdgeFilter === "function") {
    window.applyEdgeFilter();
  }

  loader.style.display = "none";

  startCalculation(true);
};

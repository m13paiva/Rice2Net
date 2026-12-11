/**
 * api.js - Unified Data Adapter (HTTP + Static Web Demo + Tauri v2 Desktop Modes)
 *
 * Centralizes all 16 network, cluster, gene metadata, regulation, motif binding,
 * community discovery, ORA, and desktop data-pack operations behind `window.RICE2NET_API`.
 *
 * Supported Modes:
 *  - "tauri":  Invokes local Rust + rusqlite IPC commands in Rice2Net Desktop (auto-detected).
 *  - "static": Serves data from static JSON bundles (`demo_data/*.json`) on GitHub Pages / `?demo=1`.
 *  - "http":   Calls the Express + Neo4j backend using `window.API_BASE` (default on web).
 */

(function () {
  function isTauriRuntime() {
    try {
      if (typeof window === "undefined") return false;
      if (window.RICE2NET_MODE === "tauri") return true;
      if (window.RICE2NET_MODE === "http" || window.RICE2NET_MODE === "static") {
        return false;
      }
      return Boolean(
        window.__TAURI_INTERNALS__ ||
          (window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === "function")
      );
    } catch (_) {
      return false;
    }
  }

  function tauriInvoke(cmd, args = {}) {
    if (
      typeof window !== "undefined" &&
      window.__TAURI__ &&
      window.__TAURI__.core &&
      typeof window.__TAURI__.core.invoke === "function"
    ) {
      return window.__TAURI__.core.invoke(cmd, args);
    }
    if (
      typeof window !== "undefined" &&
      window.__TAURI_INTERNALS__ &&
      typeof window.__TAURI_INTERNALS__.invoke === "function"
    ) {
      return window.__TAURI_INTERNALS__.invoke(cmd, args);
    }
    return Promise.reject(new Error(`Tauri IPC unavailable for command: ${cmd}`));
  }

  function tauriListen(eventName, handler) {
    if (
      typeof window !== "undefined" &&
      window.__TAURI__ &&
      window.__TAURI__.event &&
      typeof window.__TAURI__.event.listen === "function"
    ) {
      return window.__TAURI__.event.listen(eventName, (ev) => handler(ev && ev.payload));
    }
    return Promise.resolve(() => {});
  }

  function isDemoHostOrParam() {
    try {
      if (typeof window !== "undefined" && window.RICE2NET_MODE === "static") {
        return true;
      }
      if (typeof window !== "undefined" && window.RICE2NET_MODE === "http") {
        return false;
      }
      if (typeof location !== "undefined") {
        const host = String(location.hostname || "").toLowerCase();
        if (host.endsWith("github.io")) return true;
        const params = new URLSearchParams(location.search || "");
        const demoParam = String(params.get("demo") || "").toLowerCase();
        if (demoParam === "1" || demoParam === "true") return true;
      }
    } catch (e) {}
    return false;
  }

  function getMode() {
    if (isTauriRuntime()) return "tauri";
    return isDemoHostOrParam() ? "static" : "http";
  }

  function isDemoMode() {
    return getMode() === "static";
  }

  function isDesktopMode() {
    return getMode() === "tauri";
  }

  function getApiBase() {
    if (typeof window.API_BASE !== "undefined") return window.API_BASE;
    if (typeof API_BASE !== "undefined") return API_BASE;
    return "";
  }

  function getDemoBase() {
    return (window.RICE2NET_DEMO_BASE || "demo_data").replace(/\/+$/, "");
  }

  // In-memory caches for Static Demo Mode
  const staticCache = {
    network: null,
    meta: null,
    clusters: null,
    metadata: null,
    metadataLookup: null,
    regulation: null,
    regPairMap: null,
    bindsPairMap: null,
  };

  async function fetchJson(url, options) {
    const res = await fetch(url, options);
    if (!res.ok) {
      const err = new Error(`Request failed (${res.status}): ${url}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  function normalizeLookupKey(val) {
    return String(val || "").trim().toLowerCase();
  }

  function normalizeMsuKey(val) {
    return normalizeLookupKey(val).replace(/^loc_/, "").replace(/\.\d+$/, "");
  }

  function normalizeRapKey(val) {
    return normalizeLookupKey(val).replace(/^(os\d{2})t(\d{7})(-\d+)?$/, "$1g$2");
  }

  function lookupStaticMeta(map, id) {
    if (!id) return null;
    const k = normalizeLookupKey(id);
    if (map.has(k)) return map.get(k);
    const rk = normalizeRapKey(id);
    if (rk !== k && map.has(rk)) return map.get(rk);
    const mk = normalizeMsuKey(id);
    if (mk && map.has(mk)) return map.get(mk);
    return null;
  }

  async function loadStaticMetadata() {
    if (staticCache.metadataLookup) return staticCache.metadataLookup;

    const raw = await fetchJson(`${getDemoBase()}/metadata.json`);
    const map = new Map();
    const entries = Array.isArray(raw) ? raw : Object.values(raw || {});

    entries.forEach((entry) => {
      if (!entry || typeof entry !== "object") return;
      if (entry.id) map.set(normalizeLookupKey(entry.id), entry);
      if (entry.msu_id && entry.msu_id !== ".") {
        String(entry.msu_id)
          .split(/[,;\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
          .forEach((part) => {
            const k = normalizeLookupKey(part);
            if (k && !map.has(k)) map.set(k, entry);
            const noIso = k.replace(/\.\d+$/, "");
            if (noIso && !map.has(noIso)) map.set(noIso, entry);
            const stripped = normalizeMsuKey(part);
            if (stripped && !map.has(stripped)) map.set(stripped, entry);
          });
      }
      if (entry.identifier && entry.identifier !== ".") {
        const k = normalizeLookupKey(entry.identifier);
        if (k && !map.has(k)) map.set(k, entry);
      }
      if (entry.symbol && entry.symbol !== ".") {
        const k = normalizeLookupKey(entry.symbol);
        if (k && !map.has(k)) map.set(k, entry);
      }
    });

    // Preserve exact top-level dictionary keys too
    if (raw && !Array.isArray(raw)) {
      Object.keys(raw).forEach((key) => {
        const k = normalizeLookupKey(key);
        if (k && !map.has(k)) map.set(k, raw[key]);
      });
    }

    staticCache.metadata = raw;
    staticCache.metadataLookup = map;
    return map;
  }

  async function loadStaticRegulation() {
    if (staticCache.regPairMap && staticCache.bindsPairMap) {
      return {
        regPairMap: staticCache.regPairMap,
        bindsPairMap: staticCache.bindsPairMap,
        pwmsByMotif: staticCache.pwmsByMotif || {},
      };
    }

    let raw = {};
    try {
      raw = await fetchJson(`${getDemoBase()}/regulation.json`);
    } catch (err) {
      if (err.status !== 404) throw err;
    }

    const regPairMap = new Map();
    const bindsPairMap = new Map();

    const addDirection = (src, tgt, dirSources = null) => {
      const a = String(src);
      const b = String(tgt);
      const pairKey = a < b ? `${a}|${b}` : `${b}|${a}`;
      if (!regPairMap.has(pairKey)) regPairMap.set(pairKey, []);
      const list = regPairMap.get(pairKey);
      const existing = list.find((d) => d.src === a && d.tgt === b);
      if (!existing) {
        const entry = { src: a, tgt: b };
        if (Array.isArray(dirSources) && dirSources.length > 0) {
          entry.sources = dirSources;
        }
        list.push(entry);
      } else if (Array.isArray(dirSources) && dirSources.length > 0) {
        const merged = new Set([...(existing.sources || []), ...dirSources]);
        existing.sources = Array.from(merged);
      }
    };

    if (raw && Array.isArray(raw.edges)) {
      raw.edges.forEach((e) => {
        if (Array.isArray(e.directions)) {
          e.directions.forEach((d) => {
            if (d && d.src && d.tgt) addDirection(d.src, d.tgt, d.sources);
          });
        } else if (e.src && e.tgt) {
          addDirection(e.src, e.tgt, e.sources);
        }
      });
    } else if (raw && raw.directions && typeof raw.directions === "object") {
      Object.values(raw.directions).forEach((dirs) => {
        if (Array.isArray(dirs)) {
          dirs.forEach((d) => {
            if (d && d.src && d.tgt) addDirection(d.src, d.tgt, d.sources);
          });
        }
      });
    }

    const bindsObj = raw && (raw.bindsByPair || raw.binds);
    const pwmsByMotif =
      raw && raw.pwmsByMotif && typeof raw.pwmsByMotif === "object"
        ? raw.pwmsByMotif
        : {};
    if (bindsObj && typeof bindsObj === "object") {
      Object.entries(bindsObj).forEach(([key, binds]) => {
        if (Array.isArray(binds)) {
          const hydrated = binds.map((b) => {
            if (b && b.pwm == null && b.motif_id && pwmsByMotif[b.motif_id] !== undefined) {
              return { ...b, pwm: pwmsByMotif[b.motif_id] };
            }
            return b;
          });
          bindsPairMap.set(key, hydrated);
          const parts = key.split("->");
          if (parts.length === 2 && hydrated.length > 0) {
            addDirection(parts[0], parts[1]);
          }
        }
      });
    }

    staticCache.regulation = raw;
    staticCache.regPairMap = regPairMap;
    staticCache.bindsPairMap = bindsPairMap;
    staticCache.pwmsByMotif = pwmsByMotif;
    return { regPairMap, bindsPairMap, pwmsByMotif };
  }

  /**
   * Unpacks compact-v1 integer-indexed edge tuples [sIdx, tIdx, weight, z_score, signCode]
   * in-place to minimize transient peak browser memory on multi-million-edge networks.
   */
  function unpackCompactNetwork(data) {
    if (
      !data ||
      data.format !== "compact-v1" ||
      !Array.isArray(data.nodes) ||
      !Array.isArray(data.edges)
    ) {
      return data;
    }

    const nodeIds = new Array(data.nodes.length);
    for (let i = 0; i < data.nodes.length; i++) {
      nodeIds[i] = data.nodes[i].id;
    }

    const edges = data.edges;
    for (let i = 0; i < edges.length; i++) {
      const tuple = edges[i];
      if (!Array.isArray(tuple)) continue;
      const signCode = tuple[4];
      edges[i] = {
        source: nodeIds[tuple[0]],
        target: nodeIds[tuple[1]],
        weight: tuple[2],
        z_score: tuple[3],
        sign: signCode === 1 ? "+" : signCode === -1 ? "-" : null,
        has_interacts: true,
        has_regulates: false,
      };
    }

    delete data.format;
    return data;
  }

  /**
   * 1. Fetch initial network topology (nodes + edges)
   */
  async function initNetwork() {
    if (getMode() === "tauri") {
      const raw = await tauriInvoke("init_network");
      return unpackCompactNetwork(raw);
    }
    if (getMode() === "static") {
      if (!staticCache.network) {
        staticCache.network = unpackCompactNetwork(
          await fetchJson(`${getDemoBase()}/network.json`)
        );
      }
      return staticCache.network;
    }
    const raw = await fetchJson(`${getApiBase()}/api/network/init`);
    return unpackCompactNetwork(raw);
  }

  function edgeMeetsMinZ(e, minZ) {
    if (minZ === null || minZ === undefined || !Number.isFinite(Number(minZ))) return true;
    if (!e || e.z_score === null || e.z_score === undefined || e.z_score === "") return false;
    const z = Number(e.z_score);
    return Number.isFinite(z) && z >= Number(minZ);
  }

  function staticMatchesTargetToken(node, tokenSet, tokenMsuSet) {
    const isBlank = (v) => {
      if (v === null || v === undefined) return false;
      const s = String(v).trim().toLowerCase();
      return !s || s === "." || s === "-" || s === "null" || s === "none";
    };
    const matchSingle = (val, isMsu = false) => {
      if (!val || isBlank(val)) return false;
      const low = normalizeLookupKey(val);
      if (tokenSet.has(low)) return true;
      if (low.startsWith("os") && !/^os\d{2}[gt]\d+/i.test(low) && tokenSet.has(low.slice(2))) {
        return true;
      }
      const rap = normalizeRapKey(low);
      if (rap !== low && tokenSet.has(rap)) return true;
      if (isMsu || low.startsWith("loc_os") || /^os\d{2}g\d{5}(\.\d+)?$/i.test(low)) {
        if (tokenMsuSet.has(normalizeMsuKey(low))) return true;
      }
      return false;
    };
    const matchField = (val, isMsu = false) => {
      if (!val || isBlank(val)) return false;
      const s = String(val).trim();
      if (matchSingle(s, isMsu)) return true;
      if (isMsu && (s.includes(",") || s.includes(";") || s.includes(" "))) {
        return s.split(/[,;\s]+/).map((p) => p.trim()).filter(Boolean).some((p) => matchSingle(p, true));
      }
      return false;
    };

    if (matchField(node.id)) return true;
    if (node.rap_id && matchField(node.rap_id)) return true;
    if (node.msu_id && matchField(node.msu_id, true)) return true;
    if (node.identifier && matchField(node.identifier)) return true;
    if (node.tf_id && matchField(node.tf_id, true)) return true;
    if (node.symbol && matchField(node.symbol)) return true;
    return false;
  }

  /**
   * 1b. Fetch lightweight network metadata (Z-Score bounds, gene/edge counts) for empty-canvas startup
   */
  async function getNetworkMeta() {
    if (getMode() === "tauri") {
      return tauriInvoke("get_network_meta");
    }
    if (getMode() === "static") {
      if (staticCache.meta) return staticCache.meta;
      const net = await initNetwork();
      const allNodes = Array.isArray(net.nodes) ? net.nodes : [];
      const allEdges = Array.isArray(net.edges) ? net.edges : [];
      let minZ = Infinity;
      let maxZ = -Infinity;
      let zCount = 0;
      const connected = new Set();

      for (let i = 0; i < allEdges.length; i++) {
        const e = allEdges[i];
        if (!e) continue;
        const s = String(e.source?.id || e.source || "");
        const t = String(e.target?.id || e.target || "");
        if (s) connected.add(s);
        if (t) connected.add(t);
        if (e.z_score !== null && e.z_score !== undefined && e.z_score !== "") {
          const z = Number(e.z_score);
          if (Number.isFinite(z)) {
            zCount++;
            if (z < minZ) minZ = z;
            if (z > maxZ) maxZ = z;
          }
        }
      }

      const hasZScore = zCount > 0;
      const roundedMin = hasZScore ? Math.floor(minZ * 100) / 100 : 0;
      const roundedMax = hasZScore ? Math.ceil(maxZ * 100) / 100 : 1;
      const effMax = hasZScore ? (roundedMax > roundedMin ? roundedMax : roundedMin + 0.01) : 1;
      const defThresh = hasZScore ? Math.min(effMax, Math.max(roundedMin, 1)) : 1;

      staticCache.meta = {
        hasZScore,
        minZ: roundedMin,
        maxZ: effMax,
        defaultThreshold: defThresh,
        totalGenes: allNodes.length,
        connectedGenes: connected.size,
        totalEdges: allEdges.length,
      };
      return staticCache.meta;
    }

    return fetchJson(`${getApiBase()}/api/network/meta`);
  }

  /**
   * 1c. Resolve a batch of gene IDs/symbols/MSU IDs into lightweight node summaries
   */
  async function resolveNodes(ids) {
    if (!Array.isArray(ids) || ids.length === 0) {
      return { resolvedById: {} };
    }

    if (getMode() === "tauri") {
      return tauriInvoke("resolve_nodes", { ids: ids.map(String) });
    }

    if (getMode() === "static") {
      const lookup = await loadStaticMetadata();
      const resolvedById = {};
      ids.forEach((id) => {
        const key = String(id || "").trim();
        if (!key) return;
        const hit = lookupStaticMeta(lookup, key);
        if (hit) {
          resolvedById[key] = {
            id: hit.id || key,
            originalType: hit.type || hit.originalType || "Gene",
            symbol: hit.symbol || "",
            msu_id: hit.msu_id || "",
            identifier: hit.identifier || "",
            deg: hit.deg ?? 0,
          };
        }
      });
      return { resolvedById };
    }

    return fetchJson(`${getApiBase()}/api/network/nodes/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
    });
  }

  /**
   * 1d. Query direct database neighbor count for a single node at minZ
   */
  async function getNodeNeighborCount(nodeId, minZ = null) {
    if (!nodeId) return { id: "", count: 0 };

    if (getMode() === "tauri") {
      const parsedMinZ =
        minZ !== null && minZ !== undefined && Number.isFinite(Number(minZ))
          ? Number(minZ)
          : null;
      return tauriInvoke("get_node_neighbor_count", {
        nodeId: String(nodeId),
        minZ: parsedMinZ,
      });
    }

    if (getMode() === "static") {
      const net = await initNetwork();
      const idStr = String(nodeId);
      const nbrs = new Set();
      const allEdges = Array.isArray(net.edges) ? net.edges : [];
      for (let i = 0; i < allEdges.length; i++) {
        const e = allEdges[i];
        if (!edgeMeetsMinZ(e, minZ)) continue;
        const s = String(e.source?.id || e.source);
        const t = String(e.target?.id || e.target);
        if (s === idStr && t !== idStr) nbrs.add(t);
        else if (t === idStr && s !== idStr) nbrs.add(s);
      }
      return { id: idStr, count: nbrs.size };
    }

    let url = `${getApiBase()}/api/network/node/${encodeURIComponent(nodeId)}/neighbor-count`;
    if (minZ !== null && minZ !== undefined && Number.isFinite(Number(minZ))) {
      url += `?minZ=${encodeURIComponent(Number(minZ))}`;
    }
    return fetchJson(url);
  }

  /**
   * 1e. Query a target-centered subnetwork on demand
   */
  async function querySubnetwork(params) {
    const {
      targets = [],
      depth = 1,
      connectNeighbors = true,
      prune = false,
      minZ = null,
    } = params || {};

    if (getMode() === "tauri") {
      const parsedMinZ =
        minZ !== null && minZ !== undefined && Number.isFinite(Number(minZ))
          ? Number(minZ)
          : null;
      const raw = await tauriInvoke("query_subnetwork_cmd", {
        params: {
          targets: targets.map(String),
          depth: parseInt(depth, 10) || 0,
          connectNeighbors: Boolean(connectNeighbors),
          prune: Boolean(prune),
          minZ: parsedMinZ,
        },
      });
      return unpackCompactNetwork(raw);
    }

    if (getMode() === "static") {
      const net = await initNetwork();
      const allNodes = Array.isArray(net.nodes) ? net.nodes : [];
      const allEdges = Array.isArray(net.edges) ? net.edges : [];

      const tokenSet = new Set();
      const tokenMsuSet = new Set();
      targets.forEach((raw) => {
        const n = normalizeLookupKey(raw);
        if (!n) return;
        tokenSet.add(n);
        const rap = normalizeRapKey(n);
        if (rap !== n) tokenSet.add(rap);
        tokenMsuSet.add(normalizeMsuKey(n));
        if (n.startsWith("os") && n.length > 3 && !/^os\d{2}[gt]\d+/i.test(n)) {
          tokenSet.add(n.slice(2));
        }
      });

      const nodeById = new Map();
      const startNodes = new Set();
      for (let i = 0; i < allNodes.length; i++) {
        const n = allNodes[i];
        const id = String(n.id);
        nodeById.set(id, n);
        if (staticMatchesTargetToken(n, tokenSet, tokenMsuSet)) {
          startNodes.add(id);
        }
      }

      if (startNodes.size === 0) {
        return { nodes: [], edges: [], resolvedTargetIds: [] };
      }

      const adj = new Map();
      allNodes.forEach((n) => adj.set(String(n.id), []));
      for (let i = 0; i < allEdges.length; i++) {
        const e = allEdges[i];
        if (!edgeMeetsMinZ(e, minZ)) continue;
        const s = String(e.source?.id || e.source);
        const t = String(e.target?.id || e.target);
        if (s === t || !adj.has(s) || !adj.has(t)) continue;
        adj.get(s).push({ n: t, idx: i });
        adj.get(t).push({ n: s, idx: i });
      }

      const keptIndices = new Set();
      const visited = new Set(startNodes);
      let layer = new Set(startNodes);
      const effDepth = Math.max(0, parseInt(depth, 10) || 0);

      for (let d = 0; d < effDepth; d++) {
        if (layer.size === 0) break;
        const nextLayer = new Set();
        layer.forEach((nid) => {
          const entries = adj.get(nid) || [];
          for (let j = 0; j < entries.length; j++) {
            const entry = entries[j];
            if (!connectNeighbors) keptIndices.add(entry.idx);
            if (!visited.has(entry.n)) {
              visited.add(entry.n);
              nextLayer.add(entry.n);
            }
          }
        });
        layer = nextLayer;
      }

      if (connectNeighbors) {
        visited.forEach((nid) => {
          const entries = adj.get(nid) || [];
          for (let j = 0; j < entries.length; j++) {
            if (visited.has(entries[j].n)) keptIndices.add(entries[j].idx);
          }
        });
      }

      if (prune && keptIndices.size > 0) {
        const localAdj = new Map();
        const edgeEndpoints = new Map();
        keptIndices.forEach((idx) => {
          const e = allEdges[idx];
          const s = String(e.source?.id || e.source);
          const t = String(e.target?.id || e.target);
          if (!localAdj.has(s)) localAdj.set(s, new Set());
          if (!localAdj.has(t)) localAdj.set(t, new Set());
          localAdj.get(s).add(t);
          localAdj.get(t).add(s);
          edgeEndpoints.set(idx, [s, t]);
        });
        const queue = [];
        localAdj.forEach((nbrs, id) => {
          if (nbrs.size === 1 && !startNodes.has(id)) queue.push(id);
        });
        const removed = new Set();
        while (queue.length > 0) {
          const u = queue.shift();
          removed.add(u);
          const nbrs = localAdj.get(u);
          if (!nbrs) continue;
          nbrs.forEach((v) => {
            if (removed.has(v)) return;
            const vn = localAdj.get(v);
            vn.delete(u);
            if (vn.size === 1 && !startNodes.has(v)) queue.push(v);
          });
        }
        Array.from(keptIndices).forEach((idx) => {
          const [s, t] = edgeEndpoints.get(idx);
          if (removed.has(s) || removed.has(t)) keptIndices.delete(idx);
        });
      }

      const connectedIds = new Set();
      const outEdges = [];
      keptIndices.forEach((idx) => {
        const e = allEdges[idx];
        const s = String(e.source?.id || e.source);
        const t = String(e.target?.id || e.target);
        connectedIds.add(s);
        connectedIds.add(t);
        outEdges.push({
          source: s,
          target: t,
          weight: e.weight,
          z_score: e.z_score ?? null,
          sign: e.sign || null,
          has_interacts: e.has_interacts !== false,
          has_regulates: false,
        });
      });

      const outNodes = [];
      const pushed = new Set();
      const pushNode = (id, isRogue) => {
        if (pushed.has(id)) return;
        const base = nodeById.get(id);
        if (!base) return;
        pushed.add(id);
        outNodes.push({
          ...base,
          x: null,
          y: null,
          isTarget: startNodes.has(id),
          isRogue,
        });
      };
      connectedIds.forEach((id) => pushNode(id, false));
      startNodes.forEach((id) => {
        if (!connectedIds.has(id)) pushNode(id, true);
      });

      return { nodes: outNodes, edges: outEdges, resolvedTargetIds: Array.from(startNodes) };
    }

    const raw = await fetchJson(`${getApiBase()}/api/network/subnetwork`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targets, depth, connectNeighbors, prune, minZ }),
    });
    return unpackCompactNetwork(raw);
  }

  /**
   * 1f. Expand a single node by fetching its missing 1st-degree neighbors (and optional cross-edges)
   */
  async function expandNode(params) {
    const {
      nodeId,
      existingNodeIds = [],
      minZ = null,
      connectNeighbors = true,
    } = params || {};

    if (!nodeId) return { nodes: [], edges: [] };

    if (getMode() === "tauri") {
      const parsedMinZ =
        minZ !== null && minZ !== undefined && Number.isFinite(Number(minZ))
          ? Number(minZ)
          : null;
      return tauriInvoke("expand_node_cmd", {
        params: {
          nodeId: String(nodeId),
          existingNodeIds: existingNodeIds.map(String),
          minZ: parsedMinZ,
          connectNeighbors: Boolean(connectNeighbors),
        },
      });
    }

    if (getMode() === "static") {
      const net = await initNetwork();
      const idStr = String(nodeId);
      const existingSet = new Set(existingNodeIds.map(String));
      existingSet.add(idStr);
      const allNodes = Array.isArray(net.nodes) ? net.nodes : [];
      const allEdges = Array.isArray(net.edges) ? net.edges : [];
      const nodeById = new Map(allNodes.map((n) => [String(n.id), n]));

      const newNeighborIds = new Set();
      const edgeMap = new Map();
      const addEdge = (e, s, t) => {
        const key = s < t ? `${s}|${t}` : `${t}|${s}`;
        if (!edgeMap.has(key)) {
          edgeMap.set(key, {
            source: s,
            target: t,
            weight: e.weight,
            z_score: e.z_score ?? null,
            sign: e.sign || null,
            has_interacts: e.has_interacts !== false,
            has_regulates: false,
          });
        }
      };

      for (let i = 0; i < allEdges.length; i++) {
        const e = allEdges[i];
        if (!edgeMeetsMinZ(e, minZ)) continue;
        const s = String(e.source?.id || e.source);
        const t = String(e.target?.id || e.target);
        if (s === idStr && t !== idStr) {
          addEdge(e, s, t);
          if (!existingSet.has(t)) newNeighborIds.add(t);
        } else if (t === idStr && s !== idStr) {
          addEdge(e, s, t);
          if (!existingSet.has(s)) newNeighborIds.add(s);
        }
      }

      if (connectNeighbors && newNeighborIds.size > 0) {
        const allWorking = new Set(existingSet);
        newNeighborIds.forEach((id) => allWorking.add(id));
        for (let i = 0; i < allEdges.length; i++) {
          const e = allEdges[i];
          if (!edgeMeetsMinZ(e, minZ)) continue;
          const s = String(e.source?.id || e.source);
          const t = String(e.target?.id || e.target);
          if ((newNeighborIds.has(s) && allWorking.has(t)) || (newNeighborIds.has(t) && allWorking.has(s))) {
            addEdge(e, s, t);
          }
        }
      }

      const outNodes = [];
      newNeighborIds.forEach((id) => {
        const base = nodeById.get(id);
        if (base) outNodes.push({ ...base, x: null, y: null, isRogue: false });
      });

      return { nodes: outNodes, edges: Array.from(edgeMap.values()) };
    }

    return fetchJson(`${getApiBase()}/api/network/expand`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nodeId, existingNodeIds, minZ, connectNeighbors }),
    });
  }

  /**
   * 1g. Returns connected gene IDs from the global network at minZ (static & tauri ORA helper)
   */
  async function getGlobalNetworkGenes(minZ = null) {
    if (getMode() === "tauri") {
      const parsedMinZ =
        minZ !== null && minZ !== undefined && Number.isFinite(Number(minZ))
          ? Number(minZ)
          : null;
      return tauriInvoke("get_global_network_genes", { minZ: parsedMinZ });
    }
    if (getMode() !== "static") return [];
    const net = await initNetwork();
    const allEdges = Array.isArray(net.edges) ? net.edges : [];
    const geneSet = new Set();
    for (let i = 0; i < allEdges.length; i++) {
      const e = allEdges[i];
      if (!edgeMeetsMinZ(e, minZ)) continue;
      const s = String(e.source?.id || e.source || "").trim();
      const t = String(e.target?.id || e.target || "").trim();
      if (s) geneSet.add(s);
      if (t) geneSet.add(t);
    }
    return Array.from(geneSet);
  }

  /**
   * 2. Fetch functional cluster definitions
   */
  async function getClusters() {
    if (getMode() === "tauri") {
      return tauriInvoke("get_clusters");
    }
    if (getMode() === "static") {
      if (!staticCache.clusters) {
        try {
          staticCache.clusters = await fetchJson(`${getDemoBase()}/clusters.json`);
        } catch (err) {
          if (err.status === 404) staticCache.clusters = { clusters: [] };
          else throw err;
        }
      }
      return staticCache.clusters;
    }
    return fetchJson(`${getApiBase()}/api/network/clusters`);
  }

  /**
   * 3. Fetch full metadata for a single gene node
   */
  async function getNodeMetadata(id) {
    if (!id) return null;
    if (getMode() === "tauri") {
      return tauriInvoke("get_node_metadata", { id: String(id) });
    }
    if (getMode() === "static") {
      const lookup = await loadStaticMetadata();
      return lookupStaticMeta(lookup, id);
    }

    const res = await fetch(
      `${getApiBase()}/api/network/node/${encodeURIComponent(id)}`
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      const err = new Error(`Failed to fetch node metadata (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  /**
   * 4. Fetch full metadata for a batch of gene IDs
   */
  async function getNodesMetadataBatch(ids) {
    if (!Array.isArray(ids) || ids.length === 0) {
      return { nodesById: {} };
    }

    if (getMode() === "tauri") {
      return tauriInvoke("get_nodes_metadata_batch", { ids: ids.map(String) });
    }

    if (getMode() === "static") {
      const lookup = await loadStaticMetadata();
      const nodesById = {};
      ids.forEach((id) => {
        const entry = lookupStaticMeta(lookup, id);
        if (entry) nodesById[String(id)] = entry;
      });
      return { nodesById };
    }

    const res = await fetch(`${getApiBase()}/api/network/nodes/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
    });

    if (res.ok) {
      return res.json();
    }

    // Fallback for older backend instances without /api/network/nodes/batch
    if (res.status === 404 || res.status === 405) {
      const nodesById = {};
      const concurrency = 25;
      for (let i = 0; i < ids.length; i += concurrency) {
        const chunk = ids.slice(i, i + concurrency);
        await Promise.all(
          chunk.map(async (id) => {
            try {
              const data = await getNodeMetadata(id);
              if (data) nodesById[String(id)] = data;
            } catch (e) {
              console.warn(`Fallback metadata fetch failed for ${id}`);
            }
          })
        );
      }
      return { nodesById };
    }

    const err = new Error(`Batch node metadata request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }

  const STATIC_MOTIF_SOURCE_ALIAS = {
    PlantTFDB: "PlantTFDB",
    "JASPAR Core": "JASPAR Core",
    JASPAR_Core: "JASPAR Core",
    "JASPAR Unvalidated": "JASPAR Unvalidated",
    JASPAR_Unvalidated: "JASPAR Unvalidated",
    "CIS-BP": "CIS-BP",
    CIS_BP: "CIS-BP",
  };

  function normalizeStaticSourceSet(sources) {
    if (!Array.isArray(sources)) return null;
    const set = new Set();
    sources.forEach((s) => {
      const canon = STATIC_MOTIF_SOURCE_ALIAS[String(s || "").trim()];
      if (canon) set.add(canon);
    });
    return set;
  }

  /**
   * 5. Query regulatory directions for a batch of undirected gene pairs (optionally filtered by motif sources)
   */
  async function checkRegulates(pairs, sources = null) {
    if (!Array.isArray(pairs) || pairs.length === 0) {
      return { edges: [] };
    }

    if (getMode() === "tauri") {
      return tauriInvoke("check_regulates", {
        pairs: pairs.map((p) => ({ s: String(p.s), t: String(p.t) })),
        sources: Array.isArray(sources) ? sources : null,
      });
    }

    if (getMode() === "static") {
      const { regPairMap, bindsPairMap } = await loadStaticRegulation();
      const sourceSet = normalizeStaticSourceSet(sources);
      if (sourceSet && sourceSet.size === 0) {
        return { edges: [] };
      }
      const edges = [];
      pairs.forEach((p) => {
        if (!p || !p.s || !p.t) return;
        const a = String(p.s);
        const b = String(p.t);
        const pairKey = a < b ? `${a}|${b}` : `${b}|${a}`;
        let directions = regPairMap.get(pairKey);
        if (directions && directions.length > 0 && sourceSet) {
          directions = directions.filter((d) => {
            if (Array.isArray(d.sources) && d.sources.length > 0) {
              return d.sources.some((src) => sourceSet.has(src));
            }
            const binds = bindsPairMap.get(`${d.src}->${d.tgt}`) || [];
            return binds.some((m) => sourceSet.has(m.motif_source));
          });
        }
        if (directions && directions.length > 0) {
          edges.push({
            original_s: a,
            original_t: b,
            directions: directions.map((d) => ({ src: d.src, tgt: d.tgt })),
            has_regulates: true,
          });
        }
      });
      return { edges };
    }

    const bodyPayload = { pairs };
    if (Array.isArray(sources)) bodyPayload.sources = sources;

    return fetchJson(`${getApiBase()}/api/network/edges/regulates`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyPayload),
    });
  }

  /**
   * 6. Fetch TF-promoter motif binding events for a single directed edge
   */
  async function getBinds(source, target, sources = null) {
    if (!source || !target) return { binds: [] };

    if (getMode() === "tauri") {
      return tauriInvoke("get_binds", {
        source: String(source),
        target: String(target),
        sources: Array.isArray(sources) ? sources : null,
      });
    }

    if (getMode() === "static") {
      const { bindsPairMap } = await loadStaticRegulation();
      const key = `${String(source)}->${String(target)}`;
      let binds = bindsPairMap.get(key) || [];
      const sourceSet = normalizeStaticSourceSet(sources);
      if (sourceSet) {
        binds = binds.filter((b) => sourceSet.has(b.motif_source));
      }
      return { binds };
    }

    let url = `${getApiBase()}/api/network/edges/binds?source=${encodeURIComponent(
      source
    )}&target=${encodeURIComponent(target)}`;
    if (Array.isArray(sources) && sources.length > 0) {
      url += `&sources=${encodeURIComponent(sources.join(","))}`;
    }
    return fetchJson(url);
  }

  /**
   * 7. Fetch TF-promoter motif binding events for a batch of directed edges
   */
  async function getBindsBatch(pairs, sources = null) {
    if (!Array.isArray(pairs) || pairs.length === 0) {
      return { bindsByPair: {} };
    }

    if (getMode() === "tauri") {
      const payload = await tauriInvoke("get_binds_batch", {
        pairs: pairs.map((p) => ({
          source: String(p.source || p.s || ""),
          target: String(p.target || p.t || ""),
        })),
        sources: Array.isArray(sources) ? sources : null,
      });
      const pwmsByMotif = (payload && payload.pwmsByMotif) || {};
      const bindsByPair = (payload && payload.bindsByPair) || {};
      if (Object.keys(pwmsByMotif).length > 0) {
        Object.values(bindsByPair).forEach((list) => {
          if (!Array.isArray(list)) return;
          for (let i = 0; i < list.length; i++) {
            const b = list[i];
            if (b && b.pwm == null && b.motif_id && pwmsByMotif[b.motif_id] !== undefined) {
              b.pwm = pwmsByMotif[b.motif_id];
            }
          }
        });
      }
      return { bindsByPair, pwmsByMotif };
    }

    if (getMode() === "static") {
      const { bindsPairMap, pwmsByMotif } = await loadStaticRegulation();
      const sourceSet = normalizeStaticSourceSet(sources);
      const bindsByPair = {};
      pairs.forEach((p) => {
        const src = String(p.source || p.s || "");
        const tgt = String(p.target || p.t || "");
        if (!src || !tgt) return;
        const key = `${src}->${tgt}`;
        if (bindsPairMap.has(key)) {
          let list = bindsPairMap.get(key);
          if (sourceSet) list = list.filter((b) => sourceSet.has(b.motif_source));
          bindsByPair[key] = list;
        }
      });
      return { bindsByPair, pwmsByMotif: pwmsByMotif || {} };
    }

    const bodyPayload = { pairs };
    if (Array.isArray(sources)) bodyPayload.sources = sources;

    const res = await fetch(`${getApiBase()}/api/network/edges/binds`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyPayload),
    });

    if (res.ok) {
      const payload = await res.json();
      const pwmsByMotif = (payload && payload.pwmsByMotif) || {};
      const bindsByPair = (payload && payload.bindsByPair) || {};
      if (Object.keys(pwmsByMotif).length > 0) {
        Object.values(bindsByPair).forEach((list) => {
          if (!Array.isArray(list)) return;
          for (let i = 0; i < list.length; i++) {
            const b = list[i];
            if (b && b.pwm == null && b.motif_id && pwmsByMotif[b.motif_id] !== undefined) {
              b.pwm = pwmsByMotif[b.motif_id];
            }
          }
        });
      }
      return { bindsByPair, pwmsByMotif };
    }

    // Fallback to individual GET calls if batch endpoint unavailable
    if (res.status === 404 || res.status === 405) {
      const bindsByPair = {};
      await Promise.all(
        pairs.map(async (p) => {
          const src = String(p.source || p.s || "");
          const tgt = String(p.target || p.t || "");
          if (!src || !tgt) return;
          try {
            const data = await getBinds(src, tgt, sources);
            bindsByPair[`${src}->${tgt}`] = data.binds || [];
          } catch (e) {
            console.warn(`Fallback binds fetch failed for ${src}->${tgt}`);
          }
        })
      );
      return { bindsByPair };
    }

    const err = new Error(`Batch binds request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }

  /**
   * 8. Run Infomap Community Discovery + ORA on visible graph
   */
  async function runCommunityDiscovery(payload) {
    if (getMode() === "tauri") {
      const p = payload || {};
      const visibleNodes = Array.isArray(p.nodes) ? p.nodes.map(String) : [];
      const visibleEdges = Array.isArray(p.edges) ? p.edges : [];
      const markovTime =
        p.markovTime !== undefined && p.markovTime !== null ? Number(p.markovTime) : 1;

      if (
        typeof window === "undefined" ||
        !window.RICE2NET_STATIC_ANALYZE ||
        typeof window.RICE2NET_STATIC_ANALYZE.runInfomapBrowser !== "function"
      ) {
        throw new Error("Infomap WebAssembly engine is not loaded.");
      }

      const infomapRes = await window.RICE2NET_STATIC_ANALYZE.runInfomapBrowser(
        visibleNodes,
        visibleEdges,
        markovTime
      );

      return tauriInvoke("run_ora_for_modules", {
        payload: {
          modules: infomapRes.modules || [],
          visibleNodes,
          visibleEdgesCount: visibleEdges.length,
          codelength: infomapRes.codelength,
          infomapElapsedMs: infomapRes.elapsedMs || 0,
          markovTime,
          backgroundMode: p.backgroundMode || "global",
          customBackground: Array.isArray(p.customBackground) ? p.customBackground.map(String) : [],
          globalBackground: Array.isArray(p.globalBackground) ? p.globalBackground.map(String) : [],
          zScoreThreshold:
            p.zScoreThreshold !== undefined &&
            p.zScoreThreshold !== null &&
            Number.isFinite(Number(p.zScoreThreshold))
              ? Number(p.zScoreThreshold)
              : null,
          annotatedOnly: p.annotatedOnly !== undefined ? Boolean(p.annotatedOnly) : true,
          pvalThreshold:
            p.pvalThreshold !== undefined && p.pvalThreshold !== null
              ? Number(p.pvalThreshold)
              : 0.05,
        },
      });
    }

    if (getMode() === "static") {
      if (
        typeof window !== "undefined" &&
        window.RICE2NET_STATIC_ANALYZE &&
        typeof window.RICE2NET_STATIC_ANALYZE.runCommunityDiscovery === "function"
      ) {
        return window.RICE2NET_STATIC_ANALYZE.runCommunityDiscovery(
          getDemoBase(),
          payload || {}
        );
      }
      throw new Error(
        "Static Community Discovery engine is not loaded."
      );
    }

    const res = await fetch(`${getApiBase()}/api/analyze/community-discovery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {}),
    });

    let body = null;
    try {
      body = await res.json();
    } catch (e) {}

    if (!res.ok) {
      const msg =
        (body && body.error) ||
        `Community Discovery request failed (${res.status})`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return body;
  }

  /**
   * 9. Run ORA-only on pre-defined or imported clusters
   */
  async function runOra(payload) {
    if (getMode() === "tauri") {
      const p = payload || {};
      return tauriInvoke("run_ora", {
        payload: {
          nodes: Array.isArray(p.nodes) ? p.nodes.map(String) : [],
          clusters: Array.isArray(p.clusters)
            ? p.clusters.map((c) => ({
                id: c.id != null ? String(c.id) : null,
                name: c.name != null ? String(c.name) : null,
                color: c.color || null,
                customColor: c.customColor !== undefined ? Boolean(c.customColor) : null,
                genes: Array.isArray(c.genes) ? c.genes.map(String) : [],
              }))
            : [],
          backgroundMode: p.backgroundMode || "network",
          customBackground: Array.isArray(p.customBackground) ? p.customBackground.map(String) : [],
          globalBackground: Array.isArray(p.globalBackground) ? p.globalBackground.map(String) : [],
          zScoreThreshold:
            p.zScoreThreshold !== undefined &&
            p.zScoreThreshold !== null &&
            Number.isFinite(Number(p.zScoreThreshold))
              ? Number(p.zScoreThreshold)
              : null,
          annotatedOnly: p.annotatedOnly !== undefined ? Boolean(p.annotatedOnly) : true,
          pvalThreshold:
            p.pvalThreshold !== undefined && p.pvalThreshold !== null
              ? Number(p.pvalThreshold)
              : 0.05,
        },
      });
    }

    if (getMode() === "static") {
      if (
        typeof window !== "undefined" &&
        window.RICE2NET_STATIC_ANALYZE &&
        typeof window.RICE2NET_STATIC_ANALYZE.runOra === "function"
      ) {
        return window.RICE2NET_STATIC_ANALYZE.runOra(
          getDemoBase(),
          payload || {}
        );
      }
      throw new Error("Static ORA engine is not loaded.");
    }

    const res = await fetch(`${getApiBase()}/api/analyze/ora`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {}),
    });

    let body = null;
    try {
      body = await res.json();
    } catch (e) {}

    if (!res.ok) {
      const msg =
        (body && body.error) || `ORA request failed (${res.status})`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return body;
  }

  /**
   * 10. Lazily resolve overlapping graph gene IDs for a DB-stored cluster term
   */
  async function getTermGenes(payload) {
    if (getMode() === "tauri") {
      const p = payload || {};
      return tauriInvoke("get_term_genes", {
        payload: {
          source: String(p.source || ""),
          termId: String(p.termId || ""),
          mode: p.mode ? String(p.mode) : "overlap",
          clusterGenes: Array.isArray(p.clusterGenes) ? p.clusterGenes.map(String) : [],
          backgroundMode: p.backgroundMode || "network",
          backgroundGenes: Array.isArray(p.backgroundGenes) ? p.backgroundGenes.map(String) : [],
          zScoreThreshold:
            p.zScoreThreshold !== undefined &&
            p.zScoreThreshold !== null &&
            Number.isFinite(Number(p.zScoreThreshold))
              ? Number(p.zScoreThreshold)
              : null,
        },
      });
    }

    if (getMode() === "static") {
      if (
        typeof window !== "undefined" &&
        window.RICE2NET_STATIC_ANALYZE &&
        typeof window.RICE2NET_STATIC_ANALYZE.getTermGenes === "function"
      ) {
        return window.RICE2NET_STATIC_ANALYZE.getTermGenes(
          getDemoBase(),
          payload || {}
        );
      }
      return { genes: [] };
    }

    return fetchJson(`${getApiBase()}/api/analyze/term-genes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {}),
    });
  }

  // =========================================================================
  // Desktop-Only Pack Management, Bundled Sample & Native File Export Helpers
  // =========================================================================

  async function getPackStatus() {
    if (getMode() !== "tauri") return null;
    return tauriInvoke("get_pack_status");
  }

  async function ensureBundledMotifsReady() {
    if (getMode() !== "tauri") return null;
    return tauriInvoke("ensure_bundled_motifs_ready");
  }

  async function importPackFromFile(packId) {
    if (getMode() !== "tauri") return null;
    return tauriInvoke("import_pack_from_file", { packId: String(packId) });
  }

  async function downloadPack(packId, urlOverride = null) {
    if (getMode() !== "tauri") return null;
    return tauriInvoke("download_pack", {
      packId: String(packId),
      urlOverride: urlOverride ? String(urlOverride) : null,
    });
  }

  async function removePack(packId) {
    if (getMode() !== "tauri") return null;
    return tauriInvoke("remove_pack", { packId: String(packId) });
  }

  function onPackProgress(cb) {
    if (getMode() !== "tauri" || typeof cb !== "function") {
      return Promise.resolve(() => {});
    }
    return tauriListen("pack-progress", cb);
  }

  async function loadBundledSampleNetwork() {
    const raw = await fetchJson(`${getDemoBase()}/network.json`);
    return unpackCompactNetwork(raw);
  }

  async function openTextFile(options = {}) {
    if (getMode() !== "tauri") return { canceled: true, name: null, path: null, content: null };
    const title = String(options.title || "Open File");
    const filterName = String(options.filterName || "Files");
    const extensions = Array.isArray(options.extensions) ? options.extensions.map(String) : [];
    return tauriInvoke("open_text_file", {
      title,
      filterName,
      extensions,
    });
  }

  async function openExternalUrl(url) {
    if (!url) return;
    if (getMode() === "tauri") {
      return tauriInvoke("open_external_url", { url: String(url) });
    }
    window.open(url, "_blank", "noopener,noreferrer");
  }

  function bytesToBase64(uint8) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < uint8.length; i += chunk) {
      binary += String.fromCharCode.apply(null, uint8.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function inferSaveFilter(filename) {
    const ext = String(filename || "")
      .split(".")
      .pop()
      .toLowerCase();
    const map = {
      png: { name: "PNG Image", exts: ["png"] },
      svg: { name: "SVG Vector Image", exts: ["svg"] },
      tsv: { name: "TSV Table", exts: ["tsv"] },
      txt: { name: "Text File", exts: ["txt"] },
      json: { name: "JSON File", exts: ["json"] },
      csv: { name: "CSV Table", exts: ["csv"] },
    };
    return map[ext] || { name: "File", exts: ext ? [ext] : [] };
  }

  /**
   * Unified file saver: uses Tauri's native OS Save dialog in Desktop mode and
   * standard browser `<a download>` on Web / GitHub Pages Demo.
   * Accepts a string, Data URL (`data:image/png;base64,...`), Blob, or Uint8Array.
   */
  async function saveExportFile(contentOrBlob, defaultFilename, mimeType = "application/octet-stream") {
    const filename = String(defaultFilename || "rice2net_export");

    if (getMode() === "tauri") {
      let base64Str = "";
      if (typeof contentOrBlob === "string") {
        if (contentOrBlob.startsWith("data:") && contentOrBlob.includes(";base64,")) {
          base64Str = contentOrBlob.slice(contentOrBlob.indexOf(";base64,") + 8);
        } else {
          const encoded = new TextEncoder().encode(contentOrBlob);
          base64Str = bytesToBase64(encoded);
        }
      } else if (contentOrBlob instanceof Uint8Array) {
        base64Str = bytesToBase64(contentOrBlob);
      } else if (contentOrBlob instanceof Blob) {
        const buf = await contentOrBlob.arrayBuffer();
        base64Str = bytesToBase64(new Uint8Array(buf));
      } else {
        const encoded = new TextEncoder().encode(String(contentOrBlob ?? ""));
        base64Str = bytesToBase64(encoded);
      }

      const filter = inferSaveFilter(filename);
      return tauriInvoke("save_export_file", {
        defaultFilename: filename,
        contentBase64: base64Str,
        filterName: filter.name,
        extensions: filter.exts,
      });
    }

    // Standard web browser download
    let url = "";
    let shouldRevoke = false;
    if (typeof contentOrBlob === "string" && contentOrBlob.startsWith("data:")) {
      url = contentOrBlob;
    } else if (contentOrBlob instanceof Blob) {
      url = URL.createObjectURL(contentOrBlob);
      shouldRevoke = true;
    } else {
      const blob = new Blob([contentOrBlob], { type: mimeType });
      url = URL.createObjectURL(blob);
      shouldRevoke = true;
    }

    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    if (shouldRevoke) {
      setTimeout(() => URL.revokeObjectURL(url), 150);
    }
    return { saved: true, path: null };
  }

  window.rice2netSaveFile = saveExportFile;

  window.RICE2NET_API = {
    get isDemo() {
      return isDemoMode();
    },
    get isDesktop() {
      return isDesktopMode();
    },
    getMode,
    isDemoMode,
    isDesktopMode,
    initNetwork,
    getNetworkMeta,
    resolveNodes,
    getNodeNeighborCount,
    querySubnetwork,
    expandNode,
    getGlobalNetworkGenes,
    getClusters,
    getNodeMetadata,
    getNodesMetadataBatch,
    checkRegulates,
    getBinds,
    getBindsBatch,
    runCommunityDiscovery,
    runOra,
    getTermGenes,
    getPackStatus,
    ensureBundledMotifsReady,
    importPackFromFile,
    downloadPack,
    removePack,
    onPackProgress,
    loadBundledSampleNetwork,
    saveExportFile,
    openTextFile,
    openExternalUrl,
  };
})();

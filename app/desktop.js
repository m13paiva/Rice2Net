/**
 * desktop.js - Rice2Net Desktop (Tauri v2) Pack Manager, Offline Sample Loader & Native Shell Hooks
 *
 * Completely inactive on Web / Static Demo modes (`RICE2NET_API.isDesktopMode() === false`).
 * When running inside the Tauri Desktop app, manages:
 *  - First-launch background extraction progress for bundled `rice_motifs.db.gz`
 *  - Interactive Data Packs modal (view status, download / offline-import / remove `rice_coexpression.db.gz`)
 *  - Bundled sample subnetwork loader (`demo_data/network.json`) when the optional coexpression pack is not installed
 *  - Delegated external `<a target="_blank">` link interception via `tauri-plugin-opener`
 */

(function () {
  function isDesktop() {
    return Boolean(
      window.RICE2NET_API &&
        typeof window.RICE2NET_API.isDesktopMode === "function" &&
        window.RICE2NET_API.isDesktopMode()
    );
  }

  if (!isDesktop()) return;

  if (document.body && document.body.classList) {
    document.body.classList.add("desktop-mode");
  }

  let cachedPackStatus = null;
  let activePackBusy = false;
  let isPacksModalOpen = false;
  let lastProgressByPack = {};

  function fmtSize(bytes) {
    if (!Number.isFinite(Number(bytes)) || Number(bytes) <= 0) return "";
    const mb = Number(bytes) / (1024 * 1024);
    if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
    return `${mb.toFixed(1)} MB`;
  }

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // =========================================================================
  // 1. Floating Non-Blocking Pack Progress Toast
  // =========================================================================

  function ensureProgressToast() {
    let el = document.getElementById("desktop-pack-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "desktop-pack-toast";
      el.innerHTML = `
        <div class="dpt-header">
          <span class="dpt-title" id="dpt-title">Preparing offline database...</span>
          <span class="dpt-pct" id="dpt-pct">0%</span>
        </div>
        <div class="dpt-bar-track"><div class="dpt-bar-fill" id="dpt-bar-fill"></div></div>
        <div class="dpt-msg" id="dpt-msg"></div>
      `;
      document.body.appendChild(el);
    }
    return el;
  }

  let toastHideTimer = null;

  function showProgressToast(ev) {
    if (!ev) return;
    clearTimeout(toastHideTimer);
    const toast = ensureProgressToast();
    const titleEl = document.getElementById("dpt-title");
    const pctEl = document.getElementById("dpt-pct");
    const fillEl = document.getElementById("dpt-bar-fill");
    const msgEl = document.getElementById("dpt-msg");

    const pct = Math.max(0, Math.min(100, Math.round(Number(ev.percent) || 0)));
    const packLabel =
      ev.packId === "motifs"
        ? "Promoter-Binding Motifs"
        : ev.packId === "coexpression"
        ? "Reference Coexpression Pack"
        : "Rice2Net Data Pack";

    toast.classList.remove("dpt-error", "dpt-ready");
    if (ev.phase === "error") toast.classList.add("dpt-error");
    if (ev.phase === "ready") toast.classList.add("dpt-ready");

    if (titleEl) titleEl.textContent = packLabel;
    if (pctEl) pctEl.textContent = ev.phase === "error" ? "Error" : `${pct}%`;
    if (fillEl) fillEl.style.width = `${ev.phase === "ready" ? 100 : pct}%`;
    if (msgEl) msgEl.textContent = ev.message || "";

    toast.style.display = "block";

    if (ev.phase === "ready") {
      toastHideTimer = setTimeout(() => {
        toast.style.display = "none";
      }, 3200);
    } else if (ev.phase === "error") {
      toastHideTimer = setTimeout(() => {
        toast.style.display = "none";
      }, 8000);
    }
  }

  // =========================================================================
  // 2. Refresh Desktop Network Meta & Pack Status
  // =========================================================================

  async function refreshDesktopState() {
    try {
      const [status, meta] = await Promise.all([
        window.RICE2NET_API.getPackStatus(),
        window.RICE2NET_API.getNetworkMeta(),
      ]);
      cachedPackStatus = status;
      window.DESKTOP_PACK_STATUS = status;
      window.NETWORK_META = meta;
      window.NETWORK_META_ERROR = false;

      if (!window.HAS_LOADED_NETWORK && !window.IS_IMPORTED_NETWORK) {
        if (meta && meta.hasZScore && typeof window.configureZScoreBoundsFromMeta === "function") {
          window.configureZScoreBoundsFromMeta(meta);
        }
        if (typeof window.updateEmptyCanvasOverlayContent === "function") {
          window.updateEmptyCanvasOverlayContent();
        }
      }
      if (typeof window.syncDesktopHomepage === "function") {
        window.syncDesktopHomepage();
      }
      if (isPacksModalOpen) {
        renderPacksModal();
      }
    } catch (err) {
      console.error("[Desktop] Failed refreshing pack status:", err);
    }
  }
  window.refreshDesktopPackStatus = refreshDesktopState;

  // Subscribe to backend Rust `pack-progress` events
  window.RICE2NET_API.onPackProgress((ev) => {
    if (!ev || !ev.packId) return;
    lastProgressByPack[ev.packId] = ev;
    showProgressToast(ev);
    if (isPacksModalOpen) {
      renderPacksModal();
    }
    if (ev.phase === "ready" || ev.phase === "error") {
      activePackBusy = false;
      refreshDesktopState();
    }
  });

  // =========================================================================
  // 3. Data Packs Management Modal
  // =========================================================================

  function closePacksModal() {
    isPacksModalOpen = false;
    const ov = document.getElementById("desktop-packs-overlay");
    const mod = document.getElementById("desktop-packs-modal");
    if (ov) ov.style.display = "none";
    if (mod) mod.style.display = "none";
  }
  window.closeDesktopPacksModal = closePacksModal;

  function renderPackCard(pack) {
    if (!pack) return "";
    const prog = lastProgressByPack[pack.id];
    const isWorking =
      pack.busy ||
      (prog && (prog.phase === "downloading" || prog.phase === "extracting" || prog.phase === "verifying"));

    let badgeClass = "dp-badge-optional";
    let badgeText = "Not Installed";
    if (pack.installed) {
      badgeClass = "dp-badge-ready";
      badgeText = pack.bundled ? "Installed (Bundled)" : "Installed";
    } else if (isWorking) {
      badgeClass = "dp-badge-busy";
      badgeText = prog && prog.phase === "downloading" ? "Downloading..." : "Unpacking...";
    } else if (pack.error) {
      badgeClass = "dp-badge-error";
      badgeText = "Setup Error";
    }

    const sizeMeta = pack.installed
      ? `On disk: ${fmtSize(pack.installedBytes || pack.expectedRawBytes)}`
      : pack.expectedGzBytes
      ? `Download: ${fmtSize(pack.expectedGzBytes)} → ${fmtSize(pack.expectedRawBytes)} unpacked`
      : pack.expectedRawBytes
      ? `Size: ${fmtSize(pack.expectedRawBytes)}`
      : "";

    let progressHtml = "";
    if (isWorking && prog) {
      const pct = Math.max(0, Math.min(100, Math.round(Number(prog.percent) || 0)));
      progressHtml = `
        <div class="dp-card-progress">
          <div class="dpt-bar-track"><div class="dpt-bar-fill" style="width:${pct}%;"></div></div>
          <div class="dp-card-progress-msg">${escapeHtml(prog.message || "")} (${pct}%)</div>
        </div>
      `;
    } else if (pack.error) {
      progressHtml = `<div class="dp-card-error">${escapeHtml(pack.error)}</div>`;
    }

    let actionsHtml = "";
    if (pack.id === "coexpression") {
      if (pack.installed) {
        actionsHtml = `
          <div class="dp-card-actions">
            <button type="button" class="dp-btn dp-btn-secondary" ${activePackBusy ? "disabled" : ""} onclick="window.desktopImportPack('coexpression')">Replace from File...</button>
            <button type="button" class="dp-btn dp-btn-danger" ${activePackBusy ? "disabled" : ""} onclick="window.desktopRemovePack('coexpression')">Remove Pack</button>
          </div>
        `;
      } else {
        actionsHtml = `
          <div class="dp-card-actions">
            <button type="button" class="dp-btn dp-btn-primary" ${activePackBusy ? "disabled" : ""} onclick="window.desktopDownloadPack('coexpression')">Download Pack (${fmtSize(pack.expectedGzBytes || 56329184)})</button>
            <button type="button" class="dp-btn dp-btn-secondary" ${activePackBusy ? "disabled" : ""} onclick="window.desktopImportPack('coexpression')">Import Local File (.db / .db.gz)</button>
          </div>
        `;
      }
    } else if (pack.id === "motifs" && !pack.installed && !isWorking) {
      actionsHtml = `
        <div class="dp-card-actions">
          <button type="button" class="dp-btn dp-btn-primary" ${activePackBusy ? "disabled" : ""} onclick="window.desktopRetryBundledMotifs()">Unpack Bundled Motifs</button>
          <button type="button" class="dp-btn dp-btn-secondary" ${activePackBusy ? "disabled" : ""} onclick="window.desktopImportPack('motifs')">Import Local File...</button>
        </div>
      `;
    }

    return `
      <div class="dp-card">
        <div class="dp-card-top">
          <div class="dp-card-title">${escapeHtml(pack.name)}</div>
          <span class="dp-badge ${badgeClass}">${badgeText}</span>
        </div>
        <div class="dp-card-desc">${escapeHtml(pack.description)}</div>
        ${sizeMeta ? `<div class="dp-card-meta">${escapeHtml(sizeMeta)}</div>` : ""}
        ${progressHtml}
        ${actionsHtml}
      </div>
    `;
  }

  let modalBannerMessage = null;

  function renderPacksModal() {
    let overlay = document.getElementById("desktop-packs-overlay");
    let modal = document.getElementById("desktop-packs-modal");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "desktop-packs-overlay";
      overlay.addEventListener("click", closePacksModal);
      document.body.appendChild(overlay);
    }
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "desktop-packs-modal";
      document.body.appendChild(modal);
    }

    const st = cachedPackStatus;
    const bodyHtml = st
      ? `
        ${modalBannerMessage ? `<div class="dp-banner">${escapeHtml(modalBannerMessage)}</div>` : ""}
        ${renderPackCard(st.metadata)}
        ${renderPackCard(st.motifs)}
        ${renderPackCard(st.coexpression)}
        <div class="dp-storage-foot">Storage folder: <code>${escapeHtml(st.packsDir || "")}</code></div>
      `
      : `<div class="detail-status-msg">Loading offline data packs...</div>`;

    modal.innerHTML = `
      <div class="dp-modal-header">
        <div>
          <div class="dp-modal-title">Offline Data Packs</div>
          <div class="dp-modal-sub">Manage bundled and optional SQLite knowledge packs for Rice2Net Desktop</div>
        </div>
        <button type="button" class="ora-genes-modal-close" onclick="window.closeDesktopPacksModal()" title="Close">&times;</button>
      </div>
      <div class="dp-modal-body">${bodyHtml}</div>
    `;

    overlay.style.display = "block";
    modal.style.display = "flex";
  }

  window.openDesktopPacksModal = async function (bannerMessage = null) {
    modalBannerMessage = bannerMessage;
    isPacksModalOpen = true;
    renderPacksModal();
    await refreshDesktopState();
  };

  window.desktopDownloadPack = async function (packId) {
    if (activePackBusy) return;
    activePackBusy = true;
    modalBannerMessage = null;
    renderPacksModal();
    try {
      const status = await window.RICE2NET_API.downloadPack(packId);
      if (status) {
        cachedPackStatus = status;
        // Clear any stale cached reference network so next Show Global Network uses the newly installed DB
        if (typeof RAW_DATA !== "undefined") {
          RAW_DATA.embeddedNodes = null;
          RAW_DATA.embeddedLinks = null;
        }
        if (window.__NODE_NEIGHBOR_COUNT_CACHE__) {
          window.__NODE_NEIGHBOR_COUNT_CACHE__.clear();
        }
      }
      await refreshDesktopState();
    } catch (err) {
      console.error("[Desktop] Download pack failed:", err);
      const errMsg = String(err && err.message ? err.message : err);
      lastProgressByPack[packId] = {
        packId,
        phase: "error",
        percent: 0,
        bytesDone: 0,
        bytesTotal: 0,
        message: errMsg,
      };
      showProgressToast(lastProgressByPack[packId]);
      modalBannerMessage = errMsg;
      renderPacksModal();
    } finally {
      activePackBusy = false;
      renderPacksModal();
    }
  };

  window.desktopImportPack = async function (packId) {
    if (activePackBusy) return;
    activePackBusy = true;
    modalBannerMessage = null;
    renderPacksModal();
    try {
      const status = await window.RICE2NET_API.importPackFromFile(packId);
      if (status) {
        cachedPackStatus = status;
        if (typeof RAW_DATA !== "undefined") {
          RAW_DATA.embeddedNodes = null;
          RAW_DATA.embeddedLinks = null;
        }
        if (window.__NODE_NEIGHBOR_COUNT_CACHE__) {
          window.__NODE_NEIGHBOR_COUNT_CACHE__.clear();
        }
        await refreshDesktopState();
      }
    } catch (err) {
      console.error("[Desktop] Import pack failed:", err);
      modalBannerMessage = String(err && err.message ? err.message : err);
      renderPacksModal();
    } finally {
      activePackBusy = false;
      renderPacksModal();
    }
  };

  window.desktopRetryBundledMotifs = async function () {
    if (activePackBusy) return;
    activePackBusy = true;
    modalBannerMessage = null;
    renderPacksModal();
    try {
      await window.RICE2NET_API.ensureBundledMotifsReady();
      await refreshDesktopState();
    } catch (err) {
      modalBannerMessage = String(err && err.message ? err.message : err);
      renderPacksModal();
    } finally {
      activePackBusy = false;
      renderPacksModal();
    }
  };

  window.desktopRemovePack = async function (packId) {
    if (activePackBusy) return;
    if (!confirm("Remove the optional Reference Coexpression Network & Clusters pack from disk?\nYou can re-download or re-import it anytime.")) {
      return;
    }
    activePackBusy = true;
    try {
      const status = await window.RICE2NET_API.removePack(packId);
      if (status) cachedPackStatus = status;
      if (typeof RAW_DATA !== "undefined") {
        RAW_DATA.embeddedNodes = null;
        RAW_DATA.embeddedLinks = null;
      }
      if (window.__NODE_NEIGHBOR_COUNT_CACHE__) {
        window.__NODE_NEIGHBOR_COUNT_CACHE__.clear();
      }
      if (!window.IS_IMPORTED_NETWORK && !window.IS_SAMPLE_NETWORK && window.HAS_LOADED_NETWORK && typeof window.enterEmptyCanvas === "function") {
        window.enterEmptyCanvas({ clearTargets: true, preserveImport: false });
      }
      await refreshDesktopState();
    } catch (err) {
      modalBannerMessage = String(err && err.message ? err.message : err);
      renderPacksModal();
    } finally {
      activePackBusy = false;
      renderPacksModal();
    }
  };

  // =========================================================================
  // 4. Bundled Sample Subnetwork Loader (Works Even Without Extra Coexp Pack)
  // =========================================================================

  window.openDesktopSampleNetwork = async function () {
    const loader = document.getElementById("loader");
    const loaderText = document.getElementById("loader-text");
    const progressBar = document.getElementById("progress-bar");

    if (document.body && document.body.classList) document.body.classList.add("is-loading");
    if (loader) loader.style.display = "block";
    if (loaderText) loaderText.innerText = "LOADING BUNDLED SAMPLE SUBNETWORK...";
    if (progressBar) progressBar.style.width = "30%";

    try {
      const sample = await window.RICE2NET_API.loadBundledSampleNetwork();
      const rawNodes = Array.isArray(sample && sample.nodes) ? sample.nodes : [];
      const rawEdges = Array.isArray(sample && sample.edges) ? sample.edges : [];
      if (rawNodes.length === 0) throw new Error("Sample subnetwork file is empty.");

      if (typeof window.closeDetails === "function") window.closeDetails();
      if (typeof window.resetClustersState === "function") window.resetClustersState();
      if (typeof window.clearPromoterMotifAnalysis === "function") {
        window.clearPromoterMotifAnalysis(true);
      }
      if (typeof VISIBILITY_STATE !== "undefined") {
        VISIBILITY_STATE.Rogue = 0;
        VISIBILITY_STATE.EdgeBoth = 0;
      }

      window.IS_IMPORTED_NETWORK = false;
      window.IS_SAMPLE_NETWORK = true;
      window.IS_GLOBAL_LOADED = true;
      window.IS_FILTERED_NETWORK = false;
      window.HAS_LOADED_NETWORK = true;
      window.CLUSTERS_ENABLED = false;
      if (typeof window.setEmptyCanvasVisible === "function") {
        window.setEmptyCanvasVisible(false);
      }

      const infoDisplay = document.getElementById("import-json-info");
      if (infoDisplay) infoDisplay.style.display = "none";
      const edgesInfo = document.getElementById("import-edges-info");
      if (edgesInfo) edgesInfo.style.display = "none";
      RAW_DATA.dbNodes = null;

      nodes = rawNodes.map((n) => {
        const obj = {
          ...n,
          id: String(n.id),
          originalType: n.originalType || n.type || "Gene",
          identifier: n.identifier || "",
          symbol: n.symbol || "",
          msu_id: n.msu_id || "",
          deg: n.deg ?? 0,
          _hasLayoutPos: n.x !== null && n.x !== undefined && n.y !== null && n.y !== undefined,
        };
        if (typeof window.applyNodeTypeStyling === "function") {
          window.applyNodeTypeStyling(obj);
        }
        return obj;
      });

      const nodeMap = new Map(nodes.map((n) => [n.id, n]));
      links = rawEdges
        .map((e) => {
          const s = nodeMap.get(String(e.source?.id || e.source));
          const t = nodeMap.get(String(e.target?.id || e.target));
          if (!s || !t) return null;
          return {
            source: s,
            target: t,
            weight: e.weight ?? 1,
            z_score: e.z_score ?? null,
            sign: e.sign || null,
            has_interacts: e.has_interacts !== false,
            has_regulates: false,
            directions: null,
            reg_matched: false,
          };
        })
        .filter(Boolean);

      if (progressBar) progressBar.style.width = "70%";
      if (window.__APP_CORE__ && typeof window.__APP_CORE__.hydrateMetadata === "function") {
        await window.__APP_CORE__.hydrateMetadata();
      }

      RAW_DATA.nodes = nodes;
      RAW_DATA.links = links;
      RAW_DATA.workingNodes = nodes;
      RAW_DATA.workingLinks = null;
      RAW_DATA.importedClusterBundle = null;
      if (window.__APP_CORE__ && typeof window.__APP_CORE__.cacheMetaSnapshot === "function") {
        window.__APP_CORE__.cacheMetaSnapshot();
      }
      if (window.__APP_CORE__ && typeof window.__APP_CORE__.buildAdjacency === "function") {
        RAW_DATA.adjacency = window.__APP_CORE__.buildAdjacency(nodes, links);
        RAW_DATA.fullAdjacency = RAW_DATA.adjacency;
        RAW_DATA._fullAdjacencyLinksRef = RAW_DATA.links;
      }

      if (typeof window.configureZScoreBounds === "function") {
        const hasZ = window.configureZScoreBounds(RAW_DATA.links);
        if (hasZ && typeof window.applyEdgeFilter === "function") {
          window.applyEdgeFilter();
        }
      }

      if (progressBar) progressBar.style.width = "100%";
      if (loader) loader.style.display = "none";
      if (document.body && document.body.classList) document.body.classList.remove("is-loading");

      if (typeof finishSetup === "function") finishSetup(true);
    } catch (err) {
      console.error("[Desktop] Failed opening sample network:", err);
      if (loader) loader.style.display = "none";
      if (document.body && document.body.classList) document.body.classList.remove("is-loading");
      alert("Failed to load bundled sample network: " + (err && err.message ? err.message : err));
    }
  };

  // =========================================================================
  // 5. Native Desktop Import File Pickers (Desktop first -> last import dir)
  // =========================================================================

  const NATIVE_FILE_INPUTS = {
    "import-json-file": {
      title: "Import Rice2Net Layout JSON",
      filterName: "JSON Layout",
      extensions: ["json"],
      mime: "application/json",
      handler: (input) => typeof window.importJSON === "function" && window.importJSON(input),
    },
    "import-edges-file": {
      title: "Import Edges Table",
      filterName: "Edge Table (.tsv, .csv, .txt)",
      extensions: ["tsv", "csv", "txt"],
      mime: "text/plain",
      handler: (input) => typeof window.importEdges === "function" && window.importEdges(input),
    },
    "target-file": {
      title: "Load Target Genes File",
      filterName: "Gene List (.txt, .tsv, .csv)",
      extensions: ["txt", "tsv", "csv"],
      mime: "text/plain",
      handler: (input) => typeof window.loadTargetFile === "function" && window.loadTargetFile(input),
    },
    "cd-bg-file": {
      title: "Load Custom Background Genes",
      filterName: "Gene List (.txt, .tsv, .csv)",
      extensions: ["txt", "tsv", "csv"],
      mime: "text/plain",
      handler: (input) => typeof window.loadBackgroundFile === "function" && window.loadBackgroundFile(input),
    },
  };

  let isNativeFileDialogOpen = false;

  document.addEventListener(
    "click",
    (e) => {
      const target = e.target;
      if (!target || target.tagName !== "INPUT" || target.type !== "file") return;
      const spec = NATIVE_FILE_INPUTS[target.id];
      if (!spec) return;

      e.preventDefault();
      e.stopPropagation();

      if (isNativeFileDialogOpen) return;
      isNativeFileDialogOpen = true;

      window.RICE2NET_API.openTextFile({
        title: spec.title,
        filterName: spec.filterName,
        extensions: spec.extensions,
      })
        .then((res) => {
          if (!res || res.canceled || typeof res.content !== "string") return;
          const fileName = res.name || "imported_file.txt";
          const fileObj = new File([res.content], fileName, { type: spec.mime });
          let inputPayload = { files: [fileObj], value: "" };
          try {
            const dt = new DataTransfer();
            dt.items.add(fileObj);
            target.files = dt.files;
            inputPayload = target;
          } catch (_) {
            // Synthetic payload fallback if DataTransfer assignment is unavailable
          }
          spec.handler(inputPayload);
        })
        .catch((err) => {
          console.error("[Desktop] Native file open failed:", err);
          alert("Failed to open file: " + (err && err.message ? err.message : err));
        })
        .finally(() => {
          isNativeFileDialogOpen = false;
        });
    },
    true
  );

  // =========================================================================
  // 6. External Link Interceptor (`target="_blank"` -> OS Default Browser)
  // =========================================================================

  document.addEventListener(
    "click",
    (e) => {
      const anchor = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!anchor) return;
      const href = anchor.getAttribute("href") || "";
      if (/^https?:\/\//i.test(href)) {
        e.preventDefault();
        window.RICE2NET_API.openExternalUrl(href).catch((err) => {
          console.warn("[Desktop] Failed opening external URL:", href, err);
        });
      }
    },
    true
  );

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isPacksModalOpen) {
      closePacksModal();
    }
  });

  window.syncDesktopHomepage = function () {
    const hasCoexp = Boolean(
      (cachedPackStatus &&
        cachedPackStatus.coexpression &&
        cachedPackStatus.coexpression.installed) ||
        (window.NETWORK_META && window.NETWORK_META.coexpressionInstalled === true)
    );
    if (document.body && document.body.classList) {
      document.body.classList.add("desktop-mode");
      document.body.classList.toggle("desktop-has-coexp", hasCoexp);
    }
  };

  // Initial pack status check on startup
  refreshDesktopState();
})();

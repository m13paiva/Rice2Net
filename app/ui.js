/**
 * ui.js - User Interface & Active Stats Synchronization Module
 * 
 * Manages active node/edge counter displays and target gene match statistics.
 */

window.__APP_CORE__ = window.__APP_CORE__ || {};

/**
 * Updates the visible node and link count displays in the sidebar UI.
 */
window.updateActiveCounts = function () {
  let vNodes = 0;
  let vEdges = 0;
  const visibleSet = new Set();

  nodes.forEach((n) => {
    if (n.isDummy || String(n.id).startsWith("__dummy")) return;
    if (n.isRogue && !VISIBILITY_STATE.Rogue) return;
    if (n.color === CONFIG.visuals.colors.Transparent) return;
    vNodes++;
    visibleSet.add(n.id);
  });

  links.forEach((l) => {
    const s = l.source?.id || l.source;
    const t = l.target?.id || l.target;
    if (visibleSet.has(s) && visibleSet.has(t)) {
      if (window.isEdgeVisible ? window.isEdgeVisible(l) : true) vEdges++;
    }
  });

  const nEl = document.getElementById("val-nodes");
  const eEl = document.getElementById("val-edges");
  if (nEl) nEl.innerText = vNodes.toLocaleString();
  if (eEl) eEl.innerText = vEdges.toLocaleString();
};

/**
 * Renders target gene match statistics in the sidebar UI.
 * @param {number} found - Number of target genes matched in active view.
 * @param {number} total - Total target genes specified.
 */
function updateTargetStats(found, total) {
  const statsContainer = document.getElementById("stats");
  if (!statsContainer) return;

  let targetStat = document.getElementById("val-targets");
  if (!targetStat) {
    targetStat = document.createElement("div");
    targetStat.id = "val-targets";
    targetStat.style.marginTop = "4px";
    targetStat.style.fontSize = "0.85rem";
    targetStat.style.opacity = "0.9";
    statsContainer.appendChild(targetStat);
  }

  if (total > 0) {
    targetStat.style.display = "block";
    targetStat.innerHTML = `<span style="color:${CONFIG.visuals.colors.Green}; font-weight:bold;">${found}</span> / ${total} targets found`;
  } else {
    targetStat.style.display = "none";
  }
}

/**
 * Evaluates active target gene inputs and updates sidebar match counts.
 */
window.updateTargetCounts = function () {
  if (!window.HAS_LOADED_NETWORK) {
    updateTargetStats(0, 0);
    return;
  }

  const text = document.getElementById("target-input")?.value || "";
  if (!text.trim()) {
    updateTargetStats(0, 0);
    return;
  }

  const rawTargets = window.parseRawTargets
    ? window.parseRawTargets(text)
    : text.split(/[\r\n,\t]+/).map((s) => s.trim()).filter(Boolean);
  const targetSet = window.resolveTargetIds
    ? window.resolveTargetIds(rawTargets)
    : new Set(rawTargets);

  let found = 0;
  const counted = new Set();
  const searchPool = (RAW_DATA && Array.isArray(RAW_DATA.nodes) && RAW_DATA.nodes.length > 0) ? RAW_DATA.nodes : nodes;
  searchPool.forEach((n) => {
    if (!n || n.isDummy) return;
    const id = String(n.id);
    if (id.startsWith("__dummy")) return;
    if (targetSet.has(id) && !counted.has(id)) {
      counted.add(id);
      found++;
    }
  });

  updateTargetStats(found, rawTargets.length);
};

/**
 * Initializes the non-intrusive Web Demo Mode badge and custom import notice helpers.
 */
function initDemoModeUI() {
  if (!window.RICE2NET_API || !window.RICE2NET_API.isDemoMode || !window.RICE2NET_API.isDemoMode()) {
    return;
  }

  if (!document.getElementById("demo-badge")) {
    const topLeft = document.getElementById("canvas-top-left");
    const container = topLeft || document.getElementById("container") || document.body;
    const badge = document.createElement("div");
    badge.id = "demo-badge";
    badge.innerHTML = `
      <span class="demo-badge-dot"></span>
      <span class="demo-badge-text">Web Demo</span>
    `;
    container.appendChild(badge);
  }
}

window.showDemoImportNotice = function () {
  if (!window.RICE2NET_API || !window.RICE2NET_API.isDemoMode || !window.RICE2NET_API.isDemoMode()) {
    return;
  }
  const container = document.getElementById("container") || document.body;
  let toast = document.getElementById("demo-import-notice");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "demo-import-notice";
    toast.innerHTML = `
      <span>
        <strong>Web Demo Import:</strong> Gene annotation lookup and motif causality are limited to the curated demo genes in Web Demo mode.
      </span>
      <button type="button" class="demo-notice-close" onclick="window.hideDemoImportNotice()" data-tooltip="Dismiss notice." data-tooltip-hint="false">&times;</button>
    `;
    container.appendChild(toast);
  }
  toast.style.display = "flex";
};

window.hideDemoImportNotice = function () {
  const toast = document.getElementById("demo-import-notice");
  if (toast) toast.style.display = "none";
};

/**
 * Initializes floating hover descriptions for all UI controls carrying `data-tooltip`.
 * Uses document-level event delegation so both static and dynamically rendered controls
 * display responsive, viewport-clamped tooltips without clipping inside scrollable panels.
 */
function initUiHoverTooltips() {
  if (window.__UI_HOVER_TOOLTIPS_INIT__) return;
  window.__UI_HOVER_TOOLTIPS_INIT__ = true;

  let tip = document.getElementById("ui-hover-tooltip");
  if (!tip) {
    tip = document.createElement("div");
    tip.id = "ui-hover-tooltip";
    tip.setAttribute("role", "tooltip");
    document.body.appendChild(tip);
  }

  let activeEl = null;
  let showTimer = null;
  let isVisible = false;

  function findTooltipTarget(node) {
    if (!node || node.nodeType !== 1) return null;
    if (node.closest && node.closest("#homepage-overlay")) return null;
    const el = node.closest ? node.closest("[data-tooltip]") : null;
    if (!el) return null;
    const text = (el.getAttribute("data-tooltip") || "").trim();
    return text ? el : null;
  }

  function hideTooltip() {
    clearTimeout(showTimer);
    showTimer = null;
    activeEl = null;
    isVisible = false;
    tip.classList.remove("visible");
  }

  function renderAndPosition(el) {
    if (!el || !document.body.contains(el)) {
      hideTooltip();
      return;
    }
    const text = (el.getAttribute("data-tooltip") || "").trim();
    if (!text) {
      hideTooltip();
      return;
    }

    const showHint = el.getAttribute("data-tooltip-hint") !== "false";
    tip.textContent = "";
    const mainDiv = document.createElement("div");
    mainDiv.textContent = text;
    tip.appendChild(mainDiv);

    if (showHint) {
      const hintDiv = document.createElement("div");
      hintDiv.className = "ui-tt-hint";
      hintDiv.textContent = "See About Rice2Net for full details.";
      tip.appendChild(hintDiv);
    }

    // Measure after rendering content
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      hideTooltip();
      return;
    }
    const tipRect = tip.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 8;
    const gap = 10;

    let left;
    let top;

    const sidebar = el.closest("#sidebar");
    const legend = el.closest("#legend");
    const toolbar = el.closest("#toolbar") || el.closest("#canvas-top-left");

    if (sidebar) {
      const sbRect = sidebar.getBoundingClientRect();
      if (sbRect.right + gap + tipRect.width <= vw - pad) {
        left = sbRect.right + gap;
        top = rect.top + (rect.height - tipRect.height) / 2;
      } else {
        left = rect.left + (rect.width - tipRect.width) / 2;
        top = rect.top - gap - tipRect.height >= pad ? rect.top - gap - tipRect.height : rect.bottom + gap;
      }
    } else if (legend) {
      if (rect.left - gap - tipRect.width >= pad) {
        left = rect.left - gap - tipRect.width;
        top = rect.top + (rect.height - tipRect.height) / 2;
      } else {
        left = rect.left + (rect.width - tipRect.width) / 2;
        top = rect.top - gap - tipRect.height >= pad ? rect.top - gap - tipRect.height : rect.bottom + gap;
      }
    } else if (toolbar) {
      left = rect.left + (rect.width - tipRect.width) / 2;
      top = rect.bottom + gap;
    } else {
      left = rect.left + (rect.width - tipRect.width) / 2;
      top = rect.top - gap - tipRect.height >= pad ? rect.top - gap - tipRect.height : rect.bottom + gap;
    }

    left = Math.max(pad, Math.min(vw - tipRect.width - pad, left));
    top = Math.max(pad, Math.min(vh - tipRect.height - pad, top));

    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
    tip.classList.add("visible");
    isVisible = true;
  }

  function scheduleShow(el) {
    if (el === activeEl && (isVisible || showTimer)) return;
    clearTimeout(showTimer);
    activeEl = el;
    const delay = isVisible ? 70 : 200;
    showTimer = setTimeout(() => {
      showTimer = null;
      if (activeEl === el) renderAndPosition(el);
    }, delay);
  }

  document.addEventListener("pointerover", (e) => {
    const el = findTooltipTarget(e.target);
    if (!el) {
      if (activeEl || isVisible) hideTooltip();
      return;
    }
    scheduleShow(el);
  });

  document.addEventListener("pointerout", (e) => {
    const nextEl = findTooltipTarget(e.relatedTarget);
    if (!nextEl) {
      hideTooltip();
    } else if (nextEl !== activeEl) {
      scheduleShow(nextEl);
    }
  });

  document.addEventListener("focusin", (e) => {
    try {
      if (e.target && e.target.matches && e.target.matches(":focus-visible")) {
        const el = findTooltipTarget(e.target);
        if (el) scheduleShow(el);
      }
    } catch (_) {
      // Ignore environments without :focus-visible
    }
  });

  document.addEventListener("focusout", hideTooltip);
  document.addEventListener("pointerdown", hideTooltip, true);
  window.addEventListener("scroll", hideTooltip, true);
  window.addEventListener("resize", hideTooltip);
  window.addEventListener("blur", hideTooltip);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hideTooltip();
  });

  window.hideUiHoverTooltip = hideTooltip;
}

function pulseSidebarSection(el) {
  if (!el || !el.classList) return;
  el.classList.remove("sidebar-section-pulse");
  void el.offsetWidth;
  el.classList.add("sidebar-section-pulse");
}

function openExclusiveSidebarSection(sectionId) {
  const sidebar = document.getElementById("sidebar");
  if (sidebar) {
    sidebar.querySelectorAll("details").forEach((det) => {
      if (det.id !== sectionId) {
        det.open = false;
      }
    });
  }
  const section = document.getElementById(sectionId);
  if (section) {
    section.open = true;
    section.scrollIntoView({ behavior: "smooth", block: "nearest" });
    pulseSidebarSection(section);
  }
}

window.openTargetExplorerFromEmpty = function () {
  openExclusiveSidebarSection("target-explorer-section");
  const input = document.getElementById("target-input");
  if (input) {
    setTimeout(() => input.focus(), 60);
  }
};

window.openImportFromEmpty = function () {
  openExclusiveSidebarSection("import-section");
};

initDemoModeUI();
initUiHoverTooltips();

if (typeof window.__APP_CORE__.initEmptyApp === "function") {
  window.__APP_CORE__.initEmptyApp();
} else if (typeof window.__APP_CORE__.main === "function") {
  window.__APP_CORE__.main();
}

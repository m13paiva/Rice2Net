/**
 * controls.js - UI Event Listeners & Control Handlers Module
 * 
 * Configures dynamic Z-Score threshold sliders, target gene input parsing, target file upload listeners,
 * theme toggles, physics control bindings, and layout recalculation triggers.
 */

/**
 * Dynamically initializes the Z-Score threshold slider and number input elements inside Target Explorer.
 * Hidden automatically when the active network does not contain z_score edge attributes.
 */
function initZScoreControls() {
  const targetInput = document.getElementById("target-input");
  if (targetInput && !document.getElementById("zscore-control-container")) {
    const container = document.createElement("div");
    container.id = "zscore-control-container";
    container.setAttribute(
      "data-tooltip",
      "Minimum edge Z-score kept in the network and used when filtering or expanding."
    );
    container.style.display = ZSCORE_STATE.enabled ? "block" : "none";

    const initMin = ZSCORE_STATE.min;
    const initMax = ZSCORE_STATE.max;
    const initVal = ZSCORE_STATE.enabled ? ZSCORE_STATE.threshold : DEFAULT_ZSCORE_THRESHOLD;

    container.innerHTML = `
      <div class="zscore-header">
        <span>Z-SCORE THRESHOLD</span>
        <span id="zscore-val-display">${Number(initVal).toFixed(2)}</span>
      </div>
      <div class="zscore-inputs-row">
        <input type="range" id="zscore-slider" min="${initMin}" max="${initMax}" step="0.01" value="${initVal}" style="flex:1;">
        <input type="number" id="zscore-number" min="${initMin}" max="${initMax}" step="0.01" value="${initVal}">
      </div>
    `;

    targetInput.parentNode.appendChild(container);

    const slider = document.getElementById("zscore-slider");
    const number = document.getElementById("zscore-number");
    const display = document.getElementById("zscore-val-display");
    let zscoreDebounceTimer = null;

    function clampThreshold(val) {
      let v = parseFloat(val);
      if (!Number.isFinite(v)) v = ZSCORE_STATE.defaultThreshold;
      if (v > ZSCORE_STATE.max) v = ZSCORE_STATE.max;
      if (v < ZSCORE_STATE.min) v = ZSCORE_STATE.min;
      return v;
    }

    function applyThreshold(v) {
      ZSCORE_STATE.threshold = v;
      if (window.HAS_LOADED_NETWORK && typeof window.applyEdgeFilter === "function") {
        window.applyEdgeFilter();
      }
    }

    function updateUI(val) {
      const v = clampThreshold(val);
      slider.value = v;
      number.value = v;
      display.innerText = v.toFixed(2);
      return v;
    }

    function isLargeZScoreNetwork() {
      const srcNodes = (RAW_DATA && (RAW_DATA.workingNodes || RAW_DATA.nodes)) || nodes;
      const srcLinks = (RAW_DATA && (RAW_DATA.workingLinks || RAW_DATA.links)) || links;
      return (
        (srcNodes && srcNodes.length > PERFORMANCE_LIMIT) ||
        (srcLinks && srcLinks.length > PERFORMANCE_LIMIT_EDGES)
      );
    }

    slider.addEventListener("input", (e) => {
      const v = updateUI(e.target.value);
      clearTimeout(zscoreDebounceTimer);
      if (isLargeZScoreNetwork()) {
        zscoreDebounceTimer = setTimeout(() => applyThreshold(v), 1000);
      } else {
        applyThreshold(v);
      }
    });
    number.addEventListener("change", (e) => {
      clearTimeout(zscoreDebounceTimer);
      const v = updateUI(e.target.value);
      applyThreshold(v);
    });
  }
}

/**
 * Inspects edges of the active master network to compute min/max Z-Score bounds
 * and show or hide the Z-Score slider UI accordingly.
 * @param {Array<Object>} edgeList - Master edge array (e.g., RAW_DATA.links).
 * @param {number|null} preferredThreshold - Optional threshold override (defaults to 1.00 clamped to [min, max]).
 * @returns {boolean} True if Z-Score filtering is enabled for this network.
 */
window.configureZScoreBounds = function (edgeList, preferredThreshold = null) {
  initZScoreControls();

  let minZ = Infinity;
  let maxZ = -Infinity;
  let countWithZ = 0;

  if (Array.isArray(edgeList)) {
    for (let i = 0; i < edgeList.length; i++) {
      const e = edgeList[i];
      if (!e || e.z_score === null || e.z_score === undefined || e.z_score === "") continue;
      const z = Number(e.z_score);
      if (!Number.isFinite(z)) continue;
      countWithZ++;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }

  const container = document.getElementById("zscore-control-container");
  const slider = document.getElementById("zscore-slider");
  const number = document.getElementById("zscore-number");
  const display = document.getElementById("zscore-val-display");

  if (countWithZ === 0) {
    ZSCORE_STATE.enabled = false;
    ZSCORE_STATE.min = 0;
    ZSCORE_STATE.max = 1;
    ZSCORE_STATE.defaultThreshold = DEFAULT_ZSCORE_THRESHOLD;
    ZSCORE_STATE.threshold = -Infinity;
    if (container) container.style.display = "none";
    return false;
  }

  const roundedMin = Math.floor(minZ * 100) / 100;
  const roundedMax = Math.ceil(maxZ * 100) / 100;
  const effectiveMax = roundedMax > roundedMin ? roundedMax : roundedMin + 0.01;

  const baseDefault = Math.min(effectiveMax, Math.max(roundedMin, DEFAULT_ZSCORE_THRESHOLD));
  const targetVal =
    preferredThreshold !== null && Number.isFinite(Number(preferredThreshold))
      ? Math.min(effectiveMax, Math.max(roundedMin, Number(preferredThreshold)))
      : baseDefault;

  ZSCORE_STATE.enabled = true;
  ZSCORE_STATE.min = roundedMin;
  ZSCORE_STATE.max = effectiveMax;
  ZSCORE_STATE.defaultThreshold = baseDefault;
  ZSCORE_STATE.threshold = targetVal;

  if (container) container.style.display = "block";
  if (slider) {
    slider.min = String(roundedMin);
    slider.max = String(effectiveMax);
    slider.value = String(targetVal);
  }
  if (number) {
    number.min = String(roundedMin);
    number.max = String(effectiveMax);
    number.value = String(targetVal);
  }
  if (display) {
    display.innerText = targetVal.toFixed(2);
  }

  return true;
};

/**
 * Configures the Z-Score slider bounds directly from lightweight backend metadata
 * (used on empty-canvas startup before any network edges are loaded).
 * @param {Object|null} meta - Metadata from /api/network/meta.
 * @param {number|null} preferredThreshold - Optional threshold override.
 * @returns {boolean} True if Z-Score filtering is enabled.
 */
window.configureZScoreBoundsFromMeta = function (meta, preferredThreshold = null) {
  initZScoreControls();

  const container = document.getElementById("zscore-control-container");
  const slider = document.getElementById("zscore-slider");
  const number = document.getElementById("zscore-number");
  const display = document.getElementById("zscore-val-display");

  if (!meta || !meta.hasZScore) {
    ZSCORE_STATE.enabled = false;
    ZSCORE_STATE.min = 0;
    ZSCORE_STATE.max = 1;
    ZSCORE_STATE.defaultThreshold = DEFAULT_ZSCORE_THRESHOLD;
    ZSCORE_STATE.threshold = -Infinity;
    if (container) container.style.display = "none";
    return false;
  }

  const roundedMin = Number.isFinite(Number(meta.minZ)) ? Number(meta.minZ) : 0;
  const rawMax = Number.isFinite(Number(meta.maxZ)) ? Number(meta.maxZ) : roundedMin + 1;
  const effectiveMax = rawMax > roundedMin ? rawMax : roundedMin + 0.01;
  const baseDefault = Number.isFinite(Number(meta.defaultThreshold))
    ? Math.min(effectiveMax, Math.max(roundedMin, Number(meta.defaultThreshold)))
    : Math.min(effectiveMax, Math.max(roundedMin, DEFAULT_ZSCORE_THRESHOLD));
  const targetVal =
    preferredThreshold !== null && Number.isFinite(Number(preferredThreshold))
      ? Math.min(effectiveMax, Math.max(roundedMin, Number(preferredThreshold)))
      : baseDefault;

  ZSCORE_STATE.enabled = true;
  ZSCORE_STATE.min = roundedMin;
  ZSCORE_STATE.max = effectiveMax;
  ZSCORE_STATE.defaultThreshold = baseDefault;
  ZSCORE_STATE.threshold = targetVal;

  if (container) container.style.display = "block";
  if (slider) {
    slider.min = String(roundedMin);
    slider.max = String(effectiveMax);
    slider.value = String(targetVal);
  }
  if (number) {
    number.min = String(roundedMin);
    number.max = String(effectiveMax);
    number.value = String(targetVal);
  }
  if (display) {
    display.innerText = targetVal.toFixed(2);
  }

  return true;
};

/**
 * Updates Z-Score threshold control values programmatically.
 * @param {number|string} val - Threshold score value.
 */
window.updateZScoreControlUI = function (val) {
  if (!ZSCORE_STATE.enabled) return;

  const slider = document.getElementById("zscore-slider");
  const number = document.getElementById("zscore-number");
  const display = document.getElementById("zscore-val-display");

  let v = parseFloat(val);
  if (!Number.isFinite(v)) v = ZSCORE_STATE.defaultThreshold;
  if (v < ZSCORE_STATE.min) v = ZSCORE_STATE.min;
  if (v > ZSCORE_STATE.max) v = ZSCORE_STATE.max;

  ZSCORE_STATE.threshold = v;
  if (slider) slider.value = String(v);
  if (number) number.value = String(v);
  if (display) display.innerText = v.toFixed(2);
};

/**
 * Loads and populates target gene text area from a user-uploaded text file.
 * @param {HTMLInputElement} input - File input element.
 */
window.loadTargetFile = function (input) {
  if (input.files && input.files[0]) {
    const reader = new FileReader();
    reader.onload = function (e) {
      document.getElementById("target-input").value = e.target.result;
      if (window.HAS_LOADED_NETWORK && typeof window.reapplyColors === "function") {
        window.reapplyColors();
      }
    };
    reader.readAsText(input.files[0]);
  }
};

document.getElementById("target-input").addEventListener("input", () => {
  if (!window.HAS_LOADED_NETWORK) return;
  clearTimeout(highlightDebounce);
  highlightDebounce = setTimeout(window.reapplyColors, 500);
});

/**
 * Clears the active canvas and returns immediately to the start menu
 * (Reference DB start menu normally, or Imported Network start menu when working with imports).
 */
window.clearCanvas = function () {
  if (typeof window.enterEmptyCanvas === "function") {
    window.enterEmptyCanvas({
      clearTargets: true,
      preserveImport: Boolean(window.IS_IMPORTED_NETWORK),
    });
  }
};

// Keep legacy alias pointing to clearCanvas so no path forces a heavy global network reload
window.clearTargets = window.clearCanvas;

/**
 * Toggles application theme between dark and light modes, adapting UI chrome,
 * homepage overlay, canvas, node types, and all cluster palettes.
 * @param {boolean} isLight - True if light mode selected.
 * @param {Object} [options] - Optional flags ({ manual: boolean }).
 */
window.toggleTheme = function (isLight, options = {}) {
  const manual = Boolean(options && options.manual);
  THEME = isLight ? "light" : "dark";

  if (manual) {
    window.RICE2NET_THEME_MANUAL = true;
    try {
      sessionStorage.setItem("rice2net-theme-override", THEME);
      if (
        window.RICE2NET_API &&
        typeof window.RICE2NET_API.isDesktopMode === "function" &&
        window.RICE2NET_API.isDesktopMode()
      ) {
        localStorage.setItem("rice2net-theme-override", THEME);
      }
    } catch (_) {}
  }

  if (typeof window.applyThemeClasses === "function") {
    window.applyThemeClasses(THEME);
  } else {
    document.documentElement.classList.toggle("light-mode", isLight);
    document.body.classList.toggle("light-mode", isLight);
    const themeCheck = document.getElementById("theme-check");
    if (themeCheck && themeCheck.checked !== isLight) {
      themeCheck.checked = isLight;
    }
  }

  // Clear any legacy inline color overrides so CSS tokens drive floating panels
  const statsEl = document.getElementById("stats");
  if (statsEl) statsEl.style.color = "";
  const legendEl = document.getElementById("legend");
  if (legendEl) legendEl.style.color = "";
  const lbl = document.getElementById("tt-label");
  if (lbl) lbl.style.color = "";

  CONFIG.visuals.colors = isLight ? { ...LIGHT_PALETTE } : { ...DARK_PALETTE };

  if (
    typeof CLUSTER_STATE !== "undefined" &&
    Array.isArray(CLUSTER_STATE.legend)
  ) {
    CLUSTER_STATE.legend.forEach((cluster, index) => {
      if (typeof window.resolveClusterColorForTheme === "function") {
        cluster.color = window.resolveClusterColorForTheme(cluster, index, THEME);
      } else if (!cluster.userPickedColor) {
        cluster.color =
          CONFIG.visuals.colors.Clusters[
            index % CONFIG.visuals.colors.Clusters.length
          ];
      }
    });
  }

  if (window.HAS_LOADED_NETWORK && typeof window.reapplyColors === "function") {
    window.reapplyColors();
  } else if (typeof window.draw === "function") {
    requestAnimationFrame(window.draw);
  }

  if (typeof window.refreshOraModalForTheme === "function") {
    window.refreshOraModalForTheme();
  }
  if (typeof window.refreshDetailModalForTheme === "function") {
    window.refreshDetailModalForTheme();
  }
};

// Sync initial theme checkbox and subscribe to live OS/browser theme changes
(function initSystemThemeSync() {
  const themeCheck = document.getElementById("theme-check");
  if (themeCheck) {
    themeCheck.checked = THEME === "light";
  }
  if (typeof window.applyThemeClasses === "function") {
    window.applyThemeClasses(THEME);
  }

  if (window.matchMedia) {
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const onSchemeChange = (e) => {
      if (window.RICE2NET_THEME_MANUAL) return;
      window.toggleTheme(Boolean(e.matches), { manual: false });
    };
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onSchemeChange);
    } else if (typeof mq.addListener === "function") {
      mq.addListener(onSchemeChange);
    }
  }
})();

/**
 * Triggers a fresh layout recalculation from initial node positions.
 */
window.recalculateStatic = function () {
  if (!nodes || nodes.length === 0) return;
  rng = mulberry32(_seed);
  nodes.forEach((n) => {
    n.x = undefined;
    n.y = undefined;
    n.vx = 0;
    n.vy = 0;
    n._hasLayoutPos = false;
  });
  if (window.__APP_CORE__.startCalculation) {
    window.__APP_CORE__.startCalculation(false);
  } else if (typeof startCalculation === "function") {
    startCalculation(false);
  }
};

const updateViz = () => {
  if (typeof updateVisualProps === "function") updateVisualProps();
  requestAnimationFrame(window.draw);
};

document.getElementById("viz-base-size").addEventListener("input", updateViz);
document.getElementById("viz-size-mult").addEventListener("input", updateViz);
document
  .getElementById("viz-edge-width")
  .addEventListener("input", () => requestAnimationFrame(window.draw));
document
  .getElementById("viz-edge-alpha")
  .addEventListener("input", () => requestAnimationFrame(window.draw));

const updatePhys = () => {
  if (typeof updatePhysicsParams === "function") updatePhysicsParams();
};

document.getElementById("phys-repulsion").addEventListener("input", updatePhys);
document.getElementById("phys-link-dist").addEventListener("input", updatePhys);
document.getElementById("phys-collision").addEventListener("input", updatePhys);
document.getElementById("phys-radial").addEventListener("input", updatePhys);

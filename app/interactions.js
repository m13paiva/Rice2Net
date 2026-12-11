/**
 * interactions.js - User Mouse/Pointer Interaction & Detail View Module
 * 
 * Manages spatial edge hover detection, mouseover tooltips, click selection handlers,
 * node details panel, edge details panel (with TF-promoter binding events), and context menus.
 */

/**
 * Finds the closest visible edge near the target canvas coordinates.
 * Uses an allocation-free AABB-first scan so even 885k+ edge graphs resolve in a few milliseconds
 * without missing long edges whose endpoints lie outside the current viewport.
 * @param {number} wx - World X coordinate.
 * @param {number} wy - World Y coordinate.
 * @param {number} threshold - Hit test distance threshold.
 * @returns {Object|null} Closest hovered edge or null.
 */
function getHoveredEdge(wx, wy, threshold) {
  if (!links || links.length === 0) return null;

  let closestEdge = null;
  let minDistSq = threshold * threshold;

  const isRegActive = window.isRegulationActive ? window.isRegulationActive() : (VISIBILITY_STATE.EdgeBoth ?? 0) > 0;
  const hasCustomVisibility = typeof window.isEdgeVisible === "function";
  const transparentColor = CONFIG.visuals.colors.Transparent;
  const showRogue = !!VISIBILITY_STATE.Rogue;

  const margin = threshold + 10;
  const wxMin = wx - margin;
  const wxMax = wx + margin;
  const wyMin = wy - margin;
  const wyMax = wy + margin;

  for (let i = 0; i < links.length; i++) {
    const l = links[i];
    const s = l.source;
    const t = l.target;
    if (!s || !t) continue;

    const sx = s.x, sy = s.y;
    const tx = t.x, ty = t.y;
    if (sx == null || sy == null || tx == null || ty == null) continue;

    // Fast branch-only AABB rejection before visibility/distance checks
    if ((sx < wxMin && tx < wxMin) || (sx > wxMax && tx > wxMax)) continue;
    if ((sy < wyMin && ty < wyMin) || (sy > wyMax && ty > wyMax)) continue;

    if (s.color === transparentColor || t.color === transparentColor) continue;
    if ((s.isRogue || t.isRogue) && !showRogue) continue;
    if (hasCustomVisibility && !window.isEdgeVisible(l)) continue;

    const l2 = (sx - tx) ** 2 + (sy - ty) ** 2;
    let dSq = Infinity;
    let tempClickedSrc = null;
    let tempClickedTgt = null;

    const isThisRegActive = isRegActive && !!(l.has_regulates && l.directions && l.directions.length > 0);

    if (isThisRegActive && l.directions.length > 1) {
        const offsetDist = 6 / transform.k;
        const dx = tx - sx;
        const dy = ty - sy;
        const len = Math.sqrt(l2);

        if (len > 0) {
            const nx = (-dy / len) * offsetDist;
            const ny = (dx / len) * offsetDist;

            const s1x = sx + nx, s1y = sy + ny;
            const t1x = tx + nx, t1y = ty + ny;
            let t1 = ((wx - s1x) * (t1x - s1x) + (wy - s1y) * (t1y - s1y)) / l2;
            t1 = Math.max(0, Math.min(1, t1));
            const dSq1 = (wx - (s1x + t1 * (t1x - s1x))) ** 2 + (wy - (s1y + t1 * (t1y - s1y))) ** 2;

            const s2x = sx - nx, s2y = sy - ny;
            const t2x = tx - nx, t2y = ty - ny;
            let t2 = ((wx - s2x) * (t2x - s2x) + (wy - s2y) * (t2y - s2y)) / l2;
            t2 = Math.max(0, Math.min(1, t2));
            const dSq2 = (wx - (s2x + t2 * (t2x - s2x))) ** 2 + (wy - (s2y + t2 * (t2y - s2y))) ** 2;

            if (dSq1 < dSq2) {
                dSq = dSq1;
                tempClickedSrc = String(l.source.id);
                tempClickedTgt = String(l.target.id);
            } else {
                dSq = dSq2;
                tempClickedSrc = String(l.target.id);
                tempClickedTgt = String(l.source.id);
            }
        }
    } else {
        if (l2 === 0) {
            dSq = (wx - sx) ** 2 + (wy - sy) ** 2;
        } else {
            let tProj = ((wx - sx) * (tx - sx) + (wy - sy) * (ty - sy)) / l2;
            tProj = Math.max(0, Math.min(1, tProj));
            dSq = (wx - (sx + tProj * (tx - sx))) ** 2 + (wy - (sy + tProj * (ty - sy))) ** 2;
        }

        if (isThisRegActive && l.directions.length === 1) {
            tempClickedSrc = l.directions[0].src;
            tempClickedTgt = l.directions[0].tgt;
        }
    }

    if (dSq < minDistSq) {
        minDistSq = dSq;
        closestEdge = l;
        closestEdge.clicked_src = tempClickedSrc;
        closestEdge.clicked_tgt = tempClickedTgt;
    }
  }
  return closestEdge;
}

let edgeHoverTimer = null;

/**
 * Handles mouse movement events in select mode, displaying node/edge tooltips.
 * @param {MouseEvent} event - Mouse movement event.
 */
function onMouseMoveSelect(event) {
  if (!quadtree) return;
  const [mx, my] = d3.pointer(event);
  const wx = (mx - transform.x) / transform.k;
  const wy = (my - transform.y) / transform.k;

  clearTimeout(edgeHoverTimer);
  const tooltip = document.getElementById("tooltip");
  const node = quadtree.find(wx, wy, 10 / transform.k + 5);
  const isInteractiveNode =
    node &&
    (typeof window.isNodeInteractive === "function"
      ? window.isNodeInteractive(node)
      : node.color !== CONFIG.visuals.colors.Transparent &&
        (!node.isRogue || VISIBILITY_STATE.Rogue));
  let needsRedraw = false;

  if (isInteractiveNode) {
    if (typeof HOVERED_EDGE !== "undefined" && HOVERED_EDGE !== null) {
      HOVERED_EDGE = null;
      needsRedraw = true;
    }
    canvas.classList.add("hovering");
    tooltip.style.display = "flex";
    tooltip.style.left = mx + "px";
    tooltip.style.top = my + "px";
    const shapeClass = node.shape === "diamond" ? "tt-diamond" : "tt-circle";
    const ttBorder = `${node.hollow ? 2 : 1}px ${node.dashed ? "dashed" : "solid"} ${node.strokeColor || node.color}`;
    const ttBg = node.hollow ? "transparent" : node.color;
    tooltip.innerHTML = `
      <div class="tt-icon ${shapeClass}" style="background-color: ${ttBg}; border:${ttBorder};"></div>
      <span>${getNodeDisplayText(node)}</span>
    `;
    if (needsRedraw) requestAnimationFrame(window.draw);
  } else {
    if (typeof HOVERED_EDGE !== "undefined" && HOVERED_EDGE !== null) {
      HOVERED_EDGE = null;
      needsRedraw = true;
    }
    if (tooltip.style.display !== "none") {
      tooltip.style.display = "none";
      canvas.classList.remove("hovering");
    }
    if (needsRedraw) requestAnimationFrame(window.draw);

    const triggerEdgeHover = () => {
      const edgeThreshold = 10 / transform.k + 5;
      const edge = getHoveredEdge(wx, wy, edgeThreshold);
      if (edge) {
        HOVERED_EDGE = edge;

        const isRegActive = window.isRegulationActive ? window.isRegulationActive() : (VISIBILITY_STATE.EdgeBoth ?? 0) > 0;
        let ttext = `${getNodeDisplayText(edge.source)} &mdash; ${getNodeDisplayText(edge.target)}`;
        if (isRegActive && edge.has_regulates && edge.clicked_src && edge.clicked_tgt) {
            const srcNodeObj = String(edge.source.id) === String(edge.clicked_src) ? edge.source : edge.target;
            const tgtNodeObj = String(edge.target.id) === String(edge.clicked_tgt) ? edge.target : edge.source;
            ttext = `${getNodeDisplayText(srcNodeObj)} &rarr; ${getNodeDisplayText(tgtNodeObj)}`;
        }
        if (edge.sign) {
          ttext += ` [${edge.sign}]`;
        }

        canvas.classList.add("hovering");
        tooltip.style.display = "flex";
        tooltip.style.left = mx + "px";
        tooltip.style.top = my + "px";
        tooltip.innerHTML = `
          <div class="tt-icon" style="background-color: #888; border-radius: 2px; width: 12px; height: 4px; margin-right: 8px;"></div>
          <span>${ttext}</span>
        `;
        requestAnimationFrame(window.draw);
      }
    };

    if (window.isHeavyGraph && window.isHeavyGraph()) {
      edgeHoverTimer = setTimeout(triggerEdgeHover, 1000);
    } else {
      triggerEdgeHover();
    }
  }
}

/**
 * Returns formatted display text for a node (symbol and ID).
 * @param {Object} node - Node object.
 * @returns {string} Formatted node display string.
 */
function getNodeDisplayText(node) {
  const identifier = node && (node.identifier || (node.metadata && (node.metadata.Identifier || node.metadata.identifier)));
  if (identifier && identifier.trim() !== "" && identifier !== "." && identifier !== "-" && identifier.toLowerCase() !== "null") return identifier;

  const rawSymbol = (node && (node.symbol || (node.metadata && (node.metadata.Symbol || node.metadata.symbol)))) || "";
  const symbol = String(rawSymbol).trim();
  if (!symbol || symbol === "." || symbol === "-" || symbol === node.id || symbol.toLowerCase() === "null") return node.id;
  return `${symbol} (${node.id})`;
}

/**
 * Handles click events on the canvas in select mode to show node/edge detail panels.
 * @param {MouseEvent} event - Click event object.
 */
function onClickSelect(event) {
  if (!quadtree) return;
  const [mx, my] = d3.pointer(event);
  const wx = (mx - transform.x) / transform.k;
  const wy = (my - transform.y) / transform.k;
  const node = quadtree.find(wx, wy, 10 / transform.k + 5);
  const isInteractiveNode =
    node &&
    (typeof window.isNodeInteractive === "function"
      ? window.isNodeInteractive(node)
      : node.color !== CONFIG.visuals.colors.Transparent &&
        (!node.isRogue || VISIBILITY_STATE.Rogue));

  if (isInteractiveNode) {
    showNodeDetails(node);
  } else {
    const edgeThreshold = 10 / transform.k + 5;
    const edge =
      (typeof HOVERED_EDGE !== "undefined" &&
        HOVERED_EDGE &&
        (!window.isEdgeVisible || window.isEdgeVisible(HOVERED_EDGE)) &&
        HOVERED_EDGE) ||
      getHoveredEdge(wx, wy, edgeThreshold);
    if (edge) showEdgeDetails(edge);
  }
}

/**
 * Programmatically selects a node by ID and opens its detail panel.
 * @param {string} id - Target node ID.
 */
window.selectNode = function (id, fallbackInfo = null) {
  const strId = String(id);
  let node = nodes.find((n) => String(n.id) === strId);
  if (!node && typeof RAW_DATA !== "undefined" && Array.isArray(RAW_DATA.nodes)) {
    node = RAW_DATA.nodes.find((n) => String(n.id) === strId);
  }
  if (!node) {
    const info = fallbackInfo && typeof fallbackInfo === "object" ? fallbackInfo : {};
    const origType = info.originalType || info.type || "Gene";
    const stub = {
      id: strId,
      rap_id: info.rap_id || strId,
      identifier: info.identifier || "",
      symbol: info.symbol || "",
      msu_id: info.msu_id || "",
      originalType: origType,
      deg: 0,
      isRogue: true,
      metadata: {},
      keggDetail: [],
      tfDetail: [],
    };
    if (typeof window.applyNodeTypeStyling === "function") {
      window.applyNodeTypeStyling(stub);
    }
    node = stub;
  }
  if (node) showNodeDetails(node);
};

/**
 * Closes active detail modal boxes and overlays.
 */
window.closeDetails = function () {
  if (typeof window.closeMotifLogoModal === "function") {
    window.closeMotifLogoModal();
  }
  document.getElementById("detail-box").style.display = "none";
  document.getElementById("detail-overlay").style.display = "none";
};

window.getNodeDisplayText = getNodeDisplayText;

function applyDynamicDetailBoxStyles() {
  if (!document.getElementById("dynamic-detail-style")) {
    const style = document.createElement("style");
    style.id = "dynamic-detail-style";
    style.innerHTML = `#detail-box { height: fit-content !important; max-height: 85vh !important; }`;
    document.head.appendChild(style);
  }
}

/**
 * DNA Sequence Logo rendering utilities (Information Content in bits, Schneider & Stephens 1990).
 * Uses exact 0..100 x 0..100 vector paths for A, C, G, T so stacked base heights are
 * pixel-accurate across all browsers and operating systems with zero font-metric drift.
 */
const DNA_LOGO_BASES = ["A", "C", "G", "T"];
const DNA_LOGO_COLORS = {
  A: "#16a34a",
  C: "#3b82f6",
  G: "#f59e0b",
  T: "#ef4444",
};
const DNA_LOGO_GLYPHS = {
  A: {
    d: "M 41,0 L 59,0 L 96,100 L 75,100 L 66,73 L 34,73 L 25,100 L 4,100 Z M 50,21 L 39,58 L 61,58 Z",
    fillRule: "evenodd",
  },
  C: {
    d: "M 90.7,19 A 48,50 0 1,0 90.7,81 L 74.9,70 A 28,32 0 1,1 74.9,30 Z",
  },
  G: {
    d: "M 89.6,20 A 47,50 0 1,0 95,70.2 L 95,48 L 52,48 L 52,63 L 76.2,63 A 27,32 0 1,1 73.6,30.8 Z",
  },
  T: {
    d: "M 4,0 L 96,0 L 96,15 L 60,15 L 60,100 L 40,100 L 40,15 L 4,15 Z",
  },
};

function escapeMotifHtml(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parsePwmMatrix(rawPwm) {
  if (!rawPwm) return null;
  let parsed = rawPwm;
  if (typeof rawPwm === "string") {
    try {
      parsed = JSON.parse(rawPwm);
    } catch (_) {
      return null;
    }
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;

  const matrix = [];
  for (let i = 0; i < parsed.length; i++) {
    const row = parsed[i];
    if (!Array.isArray(row) || row.length !== 4) return null;
    const vals = row.map((v) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    });
    const sum = vals[0] + vals[1] + vals[2] + vals[3];
    if (sum <= 0) {
      matrix.push([0.25, 0.25, 0.25, 0.25]);
    } else {
      matrix.push([vals[0] / sum, vals[1] / sum, vals[2] / sum, vals[3] / sum]);
    }
  }
  return matrix;
}

function getPwmConsensus(matrix) {
  if (!Array.isArray(matrix) || matrix.length === 0) return "";
  return matrix
    .map((row) => {
      let bestIdx = 0;
      for (let j = 1; j < 4; j++) {
        if (row[j] > row[bestIdx]) bestIdx = j;
      }
      return DNA_LOGO_BASES[bestIdx];
    })
    .join("");
}

function buildMotifLogoSvg(matrix, options = {}) {
  if (!Array.isArray(matrix) || matrix.length === 0) return "";

  const large = Boolean(options.large);
  const standalone = Boolean(options.standalone);
  const isLight = typeof THEME !== "undefined" && THEME === "light";
  const axisColor = standalone
    ? "#666"
    : isLight
    ? "rgba(0, 0, 0, 0.42)"
    : "rgba(255, 255, 255, 0.35)";
  const gridColor = standalone
    ? "rgba(0, 0, 0, 0.12)"
    : isLight
    ? "rgba(0, 0, 0, 0.12)"
    : "rgba(255, 255, 255, 0.12)";
  const labelColor = standalone
    ? "#333"
    : isLight
    ? "#444"
    : "rgba(255, 255, 255, 0.65)";

  const len = matrix.length;
  const colW = large ? 28 : 15;
  const plotH = large ? 116 : 36;
  const padLeft = large ? 38 : 15;
  const padRight = large ? 12 : 2;
  const padTop = large ? 10 : 4;
  const padBottom = large ? 22 : 10;

  const width = padLeft + len * colW + padRight;
  const height = padTop + plotH + padBottom;
  const baseY = padTop + plotH;
  const midY = padTop + plotH / 2;

  const parts = [];
  const nsAttr = standalone ? ` xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"` : "";
  const aspectAttr = standalone ? "" : ` preserveAspectRatio="xMinYMid meet"`;
  const styleAttr = standalone
    ? ""
    : large
    ? ` style="width:100%; max-width:${Math.max(360, width)}px; height:auto; display:block;"`
    : "";

  parts.push(
    `<svg${nsAttr} class="motif-logo-svg${large ? " motif-logo-svg-large" : ""}" viewBox="0 0 ${width} ${height}"${aspectAttr}${styleAttr} role="img" aria-label="Sequence logo (${len} bp)">`
  );

  if (standalone) {
    parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`);
  }

  // Subtle 1-bit & 2-bit horizontal reference lines + axes
  parts.push(
    `<line x1="${padLeft}" y1="${padTop}" x2="${padLeft + len * colW}" y2="${padTop}" stroke="${gridColor}" stroke-width="0.75" stroke-dasharray="2,2"/>`
  );
  parts.push(
    `<line x1="${padLeft}" y1="${midY}" x2="${padLeft + len * colW}" y2="${midY}" stroke="${gridColor}" stroke-width="0.75" stroke-dasharray="2,2"/>`
  );
  parts.push(
    `<line x1="${padLeft - 1}" y1="${padTop}" x2="${padLeft - 1}" y2="${baseY}" stroke="${axisColor}" stroke-width="1"/>`
  );
  parts.push(
    `<line x1="${padLeft - 1}" y1="${baseY}" x2="${padLeft + len * colW}" y2="${baseY}" stroke="${axisColor}" stroke-width="1"/>`
  );

  // Y-axis ticks & labels (0, 1, 2 bits)
  const yFontSize = large ? 10 : 7.5;
  const yTicks = large
    ? [
        { val: "2", y: padTop },
        { val: "1", y: midY },
        { val: "0", y: baseY },
      ]
    : [
        { val: "2", y: padTop },
        { val: "0", y: baseY },
      ];
  yTicks.forEach((tk) => {
    parts.push(
      `<line x1="${padLeft - 4}" y1="${tk.y}" x2="${padLeft - 1}" y2="${tk.y}" stroke="${axisColor}" stroke-width="1"/>`
    );
    parts.push(
      `<text x="${padLeft - 6}" y="${tk.y + (large ? 3.5 : 2.5)}" text-anchor="end" font-size="${yFontSize}" font-family="sans-serif" fill="${labelColor}">${tk.val}</text>`
    );
  });

  if (large) {
    const labelY = padTop + plotH / 2;
    parts.push(
      `<text x="11" y="${labelY}" text-anchor="middle" font-size="10.5" font-weight="600" font-family="sans-serif" fill="${labelColor}" transform="rotate(-90 11 ${labelY})">Bits</text>`
    );
  }

  // Render stacked nucleotide glyphs for every position
  const xFontSize = large ? 10 : 7;
  for (let i = 0; i < len; i++) {
    const probs = matrix[i];
    let entropy = 0;
    for (let j = 0; j < 4; j++) {
      if (probs[j] > 0) entropy -= probs[j] * Math.log2(probs[j]);
    }
    const ic = Math.max(0, 2 - entropy);

    const stack = [];
    for (let j = 0; j < 4; j++) {
      const hBits = probs[j] * ic;
      if (hBits >= 0.004) {
        stack.push({ base: DNA_LOGO_BASES[j], hBits, prob: probs[j] });
      }
    }
    stack.sort((a, b) => a.hBits - b.hBits);

    const x = padLeft + i * colW;
    let curY = baseY;

    if (large) {
      const posTitle = `Pos ${i + 1}: A ${(probs[0] * 100).toFixed(1)}%, C ${(probs[1] * 100).toFixed(1)}%, G ${(probs[2] * 100).toFixed(1)}%, T ${(probs[3] * 100).toFixed(1)}% (${ic.toFixed(2)} bits)`;
      parts.push(`<g><title>${posTitle}</title>`);
      if (!standalone) {
        parts.push(
          `<rect x="${x.toFixed(2)}" y="${padTop}" width="${colW}" height="${plotH}" fill="#000000" fill-opacity="0"/>`
        );
      }
    }

    for (let k = 0; k < stack.length; k++) {
      const item = stack[k];
      const letterH = (item.hBits / 2) * plotH;
      const yTop = curY - letterH;
      const glyph = DNA_LOGO_GLYPHS[item.base];
      const frAttr = glyph.fillRule ? ` fill-rule="${glyph.fillRule}"` : "";
      parts.push(
        `<path d="${glyph.d}"${frAttr} fill="${DNA_LOGO_COLORS[item.base]}" transform="translate(${x.toFixed(2)},${yTop.toFixed(2)}) scale(${(colW / 100).toFixed(4)},${(letterH / 100).toFixed(4)})"/>`
      );
      curY = yTop;
    }

    if (large) {
      parts.push(`</g>`);
    }

    // X-axis position labels
    const posNum = i + 1;
    const showLabel =
      large ||
      posNum === 1 ||
      posNum === len ||
      (posNum % 5 === 0 && len - posNum >= 2);
    if (showLabel) {
      const cx = x + colW / 2;
      parts.push(
        `<text x="${cx.toFixed(2)}" y="${baseY + (large ? 14 : 9)}" text-anchor="middle" font-size="${xFontSize}" font-family="monospace" fill="${labelColor}">${posNum}</text>`
      );
    }
  }

  parts.push(`</svg>`);
  return parts.join("");
}

window.parsePwmMatrix = parsePwmMatrix;
window.buildMotifLogoSvg = buildMotifLogoSvg;

window.closeMotifLogoModal = function () {
  const overlay = document.getElementById("motif-logo-overlay");
  const modal = document.getElementById("motif-logo-modal");
  if (overlay) overlay.style.display = "none";
  if (modal) modal.style.display = "none";
};

function openMotifLogoModal(motifInfo) {
  if (!motifInfo || !motifInfo.matrix) return;

  let overlay = document.getElementById("motif-logo-overlay");
  let modal = document.getElementById("motif-logo-modal");
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.id = "motif-logo-overlay";
    overlay.addEventListener("click", window.closeMotifLogoModal);
    document.body.appendChild(overlay);
  }
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "motif-logo-modal";
    document.body.appendChild(modal);
  }

  const consensus = getPwmConsensus(motifInfo.matrix);
  const largeSvg = buildMotifLogoSvg(motifInfo.matrix, { large: true });
  const safeId = escapeMotifHtml(motifInfo.motif_id || "Motif");
  const safeSource = escapeMotifHtml(motifInfo.source || "Unknown");

  modal.innerHTML = `
    <div class="motif-logo-modal-header">
      <div>
        <div class="motif-logo-modal-title">${safeId} <span class="ora-source-badge" style="margin-left:6px;">${safeSource}</span></div>
        <div class="motif-logo-modal-sub">${motifInfo.matrix.length} bp &middot; Consensus: <span style="font-family:monospace; font-weight:600;">${escapeMotifHtml(consensus)}</span></div>
      </div>
      <button type="button" class="ora-genes-modal-close" id="motif-logo-close-btn" data-tooltip="Close sequence logo preview." data-tooltip-hint="false">&times;</button>
    </div>
    <div class="motif-logo-modal-body">${largeSvg}</div>
    <div class="motif-logo-modal-actions">
      <button type="button" class="ora-small-btn" id="motif-logo-dl-svg" data-tooltip="Download this sequence logo as a vector SVG file." data-tooltip-hint="false">Download Logo (.svg)</button>
      <button type="button" class="ora-small-btn" id="motif-logo-dl-pwm" data-tooltip="Download the nucleotide probability matrix (A, C, G, T) for this motif as TSV." data-tooltip-hint="false">Download PWM (.tsv)</button>
    </div>
  `;

  overlay.style.display = "block";
  modal.style.display = "flex";

  const closeBtn = document.getElementById("motif-logo-close-btn");
  if (closeBtn) closeBtn.addEventListener("click", window.closeMotifLogoModal);

  const safeFileBase =
    String(motifInfo.motif_id || "motif")
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "motif";

  const dlSvgBtn = document.getElementById("motif-logo-dl-svg");
  if (dlSvgBtn) {
    dlSvgBtn.addEventListener("click", () => {
      const svgContent = buildMotifLogoSvg(motifInfo.matrix, { large: true, standalone: true });
      const blob = new Blob([svgContent], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${safeFileBase}_logo.svg`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 100);
    });
  }

  const dlPwmBtn = document.getElementById("motif-logo-dl-pwm");
  if (dlPwmBtn) {
    dlPwmBtn.addEventListener("click", () => {
      const lines = ["Position\tA\tC\tG\tT"];
      motifInfo.matrix.forEach((row, idx) => {
        lines.push(`${idx + 1}\t${row[0]}\t${row[1]}\t${row[2]}\t${row[3]}`);
      });
      const blob = new Blob([lines.join("\n")], { type: "text/tab-separated-values;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${safeFileBase}_pwm.tsv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 100);
    });
  }
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    const modal = document.getElementById("motif-logo-modal");
    if (modal && modal.style.display === "flex") {
      window.closeMotifLogoModal();
    }
  }
});

let edgeDetailsRequestSeq = 0;

/**
 * Displays details for a selected edge link, fetching TF-promoter binding events when regulation mode is active.
 * @param {Object} edge - Selected edge link object.
 */
window.showEdgeDetails = async function (edge) {
  const reqSeq = ++edgeDetailsRequestSeq;
  SELECTED_NODE = null;
  const detailBox = document.getElementById("detail-box");
  const detailContent = document.getElementById("detail-content");
  applyDynamicDetailBoxStyles();
  detailBox.style.display = "flex";
  document.getElementById("detail-overlay").style.display = "block";
  document.getElementById("tooltip").style.display = "none";

  const sNode = edge.source;
  const tNode = edge.target;

  const isRegActive = window.isRegulationActive ? window.isRegulationActive() : (VISIBILITY_STATE.EdgeBoth ?? 0) > 0;
  const isThisRegActive = isRegActive && !!(edge.has_regulates && edge.directions && edge.directions.length > 0);

  const reqSource = isThisRegActive ? (edge.clicked_src || (edge.directions && edge.directions.length > 0 ? edge.directions[0].src : sNode.id)) : sNode.id;
  const reqTarget = isThisRegActive ? (edge.clicked_tgt || (edge.directions && edge.directions.length > 0 ? edge.directions[0].tgt : tNode.id)) : tNode.id;

  const sourceObj = String(sNode.id) === String(reqSource) ? sNode : tNode;
  const targetObj = String(tNode.id) === String(reqTarget) ? tNode : sNode;

  const getIconHtml = (n) => {
    const bg = n.hollow ? "transparent" : n.fillColor || n.color;
    const border = n.strokeColor || n.color || "#fff";
    let style = `display:inline-block; width:12px; height:12px; background-color:${bg}; border: 2px ${n.dashed ? "dashed" : "solid"} ${border}; vertical-align:middle;`;
    if (n.shape === "diamond") style += ` transform: rotate(45deg); margin: 0 4px;`;
    else style += ` border-radius:50%; margin: 0 4px;`;
    return `<div style="${style}"></div>`;
  };

  let directionMarker = `
    <svg width="60" height="12" style="vertical-align: middle; margin: 0 5px;">
      <line x1="0" y1="6" x2="60" y2="6" stroke="#888" stroke-width="2"/>
    </svg>
  `;

  if (isThisRegActive) {
      directionMarker = `
        <svg width="60" height="12" style="vertical-align: middle; margin: 0 5px;">
          <defs>
            <marker id="detail-arrowhead" markerWidth="6" markerHeight="4" refX="5" refY="2" orient="auto">
              <polygon points="0 0, 6 2, 0 4" fill="#888" />
            </marker>
          </defs>
          <line x1="0" y1="6" x2="54" y2="6" stroke="#888" stroke-width="2" marker-end="url(#detail-arrowhead)"/>
        </svg>
      `;
  }

  document.getElementById("d-id").innerHTML = `
    <div style="display:flex; align-items:center; justify-content:center; gap:8px; font-size:1.1rem; width: 100%; flex-wrap:wrap;">
      <span style="font-weight:bold; margin-right:5px;">Edge</span>
      <span style="cursor:pointer; color:#4db8ff; text-decoration:none;" title="${sourceObj.id}" onclick="window.selectNode('${sourceObj.id}')" onmouseover="this.style.textDecoration='underline'" onmouseout="this.style.textDecoration='none'">${getIconHtml(sourceObj)} ${getNodeDisplayText(sourceObj)}</span>
      <span>${directionMarker}</span>
      <span style="cursor:pointer; color:#4db8ff; text-decoration:none;" title="${targetObj.id}" onclick="window.selectNode('${targetObj.id}')" onmouseover="this.style.textDecoration='underline'" onmouseout="this.style.textDecoration='none'">${getIconHtml(targetObj)} ${getNodeDisplayText(targetObj)}</span>
    </div>`;

  const weight = edge.weight !== undefined ? edge.weight : "1";
  const hasZScore = edge.z_score !== undefined && edge.z_score !== null && edge.z_score !== "";
  const zScoreRow = hasZScore
    ? `<div class="detail-row"><div class="detail-label">Z-Score</div><div class="detail-value">${edge.z_score}</div></div>`
    : "";
  const signRow = edge.sign
    ? `<div class="detail-row"><div class="detail-label">Sign</div><div class="detail-value">${edge.sign === "+" ? "+ (Positive)" : edge.sign === "-" ? "- (Negative)" : edge.sign}</div></div>`
    : "";

  if (isThisRegActive) {
    detailContent.innerHTML = `
      <div class="detail-row" style="margin-top: 15px;"><div class="detail-label">Weight</div><div class="detail-value">${weight}</div></div>
      ${zScoreRow}
      ${signRow}
      <div id="binds-container" style="margin-top: 15px;"></div>
    `;

    const bindsContainer = document.getElementById("binds-container");
    bindsContainer.innerHTML = `<div style="text-align:center; padding:10px; color:#aaa;">Loading promoter-binding motif occurrences...</div>`;

    try {
      const lookupSource = sourceObj.rap_id || reqSource;
      const lookupTarget = targetObj.rap_id || reqTarget;
      const activeSources =
        window.REGULATION_STATE && Array.isArray(window.REGULATION_STATE.sources) && window.REGULATION_STATE.sources.length > 0
          ? window.REGULATION_STATE.sources
          : null;
      const data = await window.RICE2NET_API.getBinds(lookupSource, lookupTarget, activeSources);
      if (reqSeq !== edgeDetailsRequestSeq) return;
      const binds = (data && data.binds) || [];

      if (binds && binds.length > 0) {

        const getInt = (val) => {
            if (val === null || val === undefined) return null;
            if (typeof val === 'object' && 'low' in val) return val.low;
            const parsed = parseInt(val, 10);
            return isNaN(parsed) ? null : parsed;
        };

        const sourcePriority = {
            "PlantTFDB": 1,
            "JASPAR Core": 2,
            "JASPAR Unvalidated": 3,
            "CIS-BP": 4
        };
        const getPriority = (src) => sourcePriority[src] || 99;

        const grouped = {};
        binds.forEach(m => {
            const mId = m.motif_id || "Unknown";
            if (!grouped[mId]) {
                grouped[mId] = {
                    motif_id: mId,
                    source: m.motif_source || "Unknown",
                    pwm: m.pwm ?? null,
                    entries: []
                };
            } else if (grouped[mId].pwm == null && m.pwm != null) {
                grouped[mId].pwm = m.pwm;
            }
            grouped[mId].entries.push(m);
        });

        const groupArray = Object.values(grouped).sort((a, b) => {
            const pA = getPriority(a.source);
            const pB = getPriority(b.source);
            if (pA !== pB) return pA - pB;
            return a.motif_id.localeCompare(b.motif_id);
        });

        groupArray.forEach(g => {
            g.entries.sort((a, b) => {
                const pA = parseFloat(a.p_value) || 0;
                const pB = parseFloat(b.p_value) || 0;
                return pA - pB;
            });
            g.matrix = parsePwmMatrix(g.pwm);
        });

        const motifCount = groupArray.length;
        let tableHtml = `
          <div class="edge-binds-toolbar">
            <div class="edge-binds-toolbar-title">
              <span class="edge-binds-heading">TF-Promoter Binding Events</span>
              <span class="edge-binds-meta">${motifCount} motif${motifCount === 1 ? "" : "s"} &middot; ${binds.length} unique occurrence${binds.length === 1 ? "" : "s"}</span>
            </div>
            <button type="button" id="edge-binds-export-btn" class="ora-small-btn" data-tooltip="Download the TF–promoter binding events table (including PWMs) for this edge as TSV.">Download (.tsv)</button>
          </div>
          <div class="edge-binds-wrap">
            <table class="edge-binds-table">
              <thead>
                <tr>
                  <th class="motif-col-header">Motif</th>
                  <th>Source</th>
                  <th>Matched Sequence</th>
                  <th style="text-align:center;">Strand</th>
                  <th>Position</th>
                  <th>P value</th>
                  <th>Q value</th>
                  <th style="text-align:right;">Occurrence</th>
                </tr>
              </thead>
              <tbody>
        `;

        const formatSci = (v) => {
          if (v === null || v === undefined) return "-";
          const num = parseFloat(v);
          if (num === 0) return "0";
          const exp = Math.floor(Math.log10(num));
          if (exp <= -2) {
            const base = (num / Math.pow(10, exp)).toFixed(2);
            const superscripts = {
                '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴',
                '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹', '-': '⁻'
            };
            const expStr = String(exp).split('').map(c => superscripts[c] || c).join('');
            return `${base}x10${expStr}`;
          }
          return num.toString();
        };

        groupArray.forEach((g, groupIdx) => {
            const rowCount = g.entries.length;
            const consensus = g.matrix ? getPwmConsensus(g.matrix) : "";
            const logoBlockHtml = g.matrix
                ? `<button type="button" class="motif-logo-btn" data-motif-group-idx="${groupIdx}" data-tooltip="Motif ${escapeMotifHtml(g.motif_id)} (${g.matrix.length} bp, consensus: ${escapeMotifHtml(consensus)}). Click to enlarge or download." data-tooltip-hint="false">${buildMotifLogoSvg(g.matrix, { large: false })}</button>`
                : "";

            g.entries.forEach((m, idx) => {
                const sLow = getInt(m.start);
                const eLow = getInt(m.stop);

                const startPos = sLow !== null ? sLow - 2000 : null;
                const stopPos = eLow !== null ? eLow - 2000 : null;
                const pos = (startPos !== null && stopPos !== null) ? `[${startPos}, ${stopPos}]` : "-";
                const isGroupEnd = idx === rowCount - 1;
                const strandStr = m.strand || "-";
                const strandClass =
                  strandStr === "+"
                    ? "strand-badge strand-plus"
                    : strandStr === "-"
                    ? "strand-badge strand-minus"
                    : "strand-badge";

                tableHtml += `<tr class="edge-bind-row${isGroupEnd ? " motif-group-end" : ""}">`;

                if (idx === 0) {
                    tableHtml += `
                        <td rowspan="${rowCount}" class="motif-cell">
                          <div class="motif-id-label">${escapeMotifHtml(m.motif_id || "-")}</div>
                          ${logoBlockHtml}
                        </td>
                        <td rowspan="${rowCount}" class="motif-source-cell">
                          <span class="ora-source-badge">${escapeMotifHtml(m.motif_source || "-")}</span>
                        </td>
                    `;
                }

                tableHtml += `
                  <td class="motif-seq-cell">${escapeMotifHtml(m.matched_sequence || "-")}</td>
                  <td style="text-align:center;"><span class="${strandClass}">${escapeMotifHtml(strandStr)}</span></td>
                  <td class="edge-bind-mono">${pos}</td>
                  <td class="edge-bind-mono edge-bind-pval">${formatSci(m.p_value)}</td>
                  <td class="edge-bind-mono">${formatSci(m.q_value)}</td>
                  <td class="edge-bind-mono" style="text-align:right;">${m.occurrence !== undefined && m.occurrence !== null ? m.occurrence : "-"}</td>
                </tr>`;
            });
        });

        tableHtml += `</tbody></table></div>`;
        bindsContainer.innerHTML = tableHtml;

        bindsContainer.querySelectorAll(".motif-logo-btn").forEach((btn) => {
          btn.addEventListener("click", () => {
            const idx = parseInt(btn.getAttribute("data-motif-group-idx"), 10);
            const grp = Number.isInteger(idx) ? groupArray[idx] : null;
            if (grp && grp.matrix) {
              openMotifLogoModal(grp);
            }
          });
        });

        const edgeExportBtn = document.getElementById("edge-binds-export-btn");
        if (edgeExportBtn) {
          edgeExportBtn.addEventListener("click", () => {
            if (typeof window.exportEdgeBindsTSV === "function") {
              window.exportEdgeBindsTSV(
                {
                  sourceNode: sourceObj,
                  targetNode: targetObj,
                  sourceId: reqSource,
                  targetId: reqTarget,
                  weight,
                  z_score: hasZScore ? edge.z_score : "",
                  sign: edge.sign || "",
                },
                binds
              );
            }
          });
        }
      } else {
        bindsContainer.innerHTML = `<div style="text-align:center; padding:10px; color:#888;">No detailed binding events found.</div>`;
      }
    } catch (err) {
      if (reqSeq !== edgeDetailsRequestSeq) return;
      console.error(err);
      bindsContainer.innerHTML = `<div style="text-align:center; padding:10px; color:#d9534f;">Failed to load binding data.</div>`;
    }
  } else {
    detailContent.innerHTML = `
      <div class="detail-row" style="margin-top: 15px;"><div class="detail-label">Weight</div><div class="detail-value">${weight}</div></div>
      ${zScoreRow}
      ${signRow}
    `;
  }
};

/**
 * Displays details modal panel for a selected node, fetching full attributes from the Neo4j API.
 * @param {Object} node - Selected node object.
 */
async function showNodeDetails(node) {
  SELECTED_NODE = node;
  const detailBox = document.getElementById("detail-box");
  const detailContent = document.getElementById("detail-content");
  applyDynamicDetailBoxStyles();
  detailBox.style.display = "flex";
  document.getElementById("detail-overlay").style.display = "block";

  const headerBg = node.hollow ? "transparent" : node.fillColor || node.color;
  const headerBorderColor = node.strokeColor || node.color || "#fff";
  let iconStyle = `display:inline-block; width:24px; height:24px; margin-right:15px; background-color:${headerBg}; border: 2px ${node.dashed ? "dashed" : "solid"} ${headerBorderColor};`;
  if (node.shape === "diamond") iconStyle += ` transform: rotate(45deg); margin-left:5px;`;
  else iconStyle += ` border-radius:50%;`;

  document.getElementById("d-id").innerHTML = `<div style="${iconStyle}"></div>${getNodeDisplayText(node)} <span style="font-size:0.8rem; color:#888;">(Loading annotations...)</span>`;
  detailContent.innerHTML = `<div style="text-align:center; padding:20px; color:#aaa;">Loading gene annotations...</div>`;
  document.getElementById("tooltip").style.display = "none";

  try {
    const dbData = await window.RICE2NET_API.getNodeMetadata(node.rap_id || node.id);
    if (dbData) {
      if (!node.metadata) node.metadata = {};
      node.metadata["RAP_ID"] = dbData.id || node.rap_id || node.id;
      if (dbData.msu_id) node.metadata["MSU_ID"] = dbData.msu_id;
      if (dbData.identifier) {
        node.identifier = dbData.identifier;
        node.metadata["Identifier"] = dbData.identifier;
      }
      if (dbData.kegg_gene) node.kegg_gene = dbData.kegg_gene;
      if (dbData.full_name) node.metadata["Description"] = dbData.full_name;

      if (dbData.attributes) {
        Object.keys(dbData.attributes).forEach((k) => {
          if (k === "GO") {
            node.goDetail = (dbData.attributes.GO || []).filter((g) => g && g.id && String(g.id).toLowerCase() !== "null");
          } else if (dbData.attributes[k] && dbData.attributes[k].length > 0) {
            const cleanValues = dbData.attributes[k].filter((v) => v && String(v).trim() !== "" && String(v).toLowerCase() !== "null" && String(v).toLowerCase() !== "none");
            if (cleanValues.length > 0) node.metadata[k] = cleanValues.join(", ");
          }
        });
      }
      node.keggDetail = (dbData.keggDetail || []).filter((k) => k && k.code && String(k.code).toLowerCase() !== "null");
      node.tfDetail = (dbData.tfDetail || []).filter((tf) => tf && tf.id && String(tf.id).toLowerCase() !== "null");
      node.mapmanPaths = dbData.mapmanPaths || [];
      if (dbData.uniprotDetail) {
        node.uniprotDetail = (dbData.uniprotDetail || []).filter(u => u && u.entry);
      }
    }
  } catch (error) {
    console.error("API Error:", error);
  }

  document.getElementById("d-id").innerHTML = `<div style="${iconStyle}"></div>${getNodeDisplayText(node)}`;

  let html = "";
  const fallbackSpec = window.getTypeVisualSpec ? window.getTypeVisualSpec(node.originalType || "Gene") : { label: node.originalType === "TF" ? "Transcription Factor" : "Gene" };

  const typeDisplayLabel = node.isRogue ? `${fallbackSpec.label} (Rogue)` : fallbackSpec.label;
  html += `<div class="detail-row"><div class="detail-label">Type</div><div class="detail-value">${typeDisplayLabel}</div></div>`;

  if (window.CLUSTERS_ENABLED && typeof CLUSTER_STATE !== "undefined" && CLUSTER_STATE.isAvailable !== false && CLUSTER_STATE.data.has(String(node.id))) {
    const clusterId = CLUSTER_STATE.data.get(String(node.id));
    if (CLUSTER_STATE.active.has(clusterId)) {
      const cMeta =
        (CLUSTER_STATE.byId && CLUSTER_STATE.byId.get(clusterId)) ||
        CLUSTER_STATE.legend.find((x) => x.id === clusterId || x.name === clusterId);
      if (cMeta) {
        const safeClusterName = String(cMeta.name || clusterId)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");
        const oraLink =
          Array.isArray(cMeta.terms) && cMeta.terms.length > 0 && typeof window.openClusterOraModal === "function"
            ? ` <button type="button" class="ora-small-btn" style="margin-left:8px; padding:2px 8px; font-size:0.75rem;" data-tooltip="Open the ORA enrichment report for this gene's cluster." onclick="window.openClusterOraModal('${cMeta.id}')">ORA (${cMeta.terms.length})</button>`
            : "";
        html += `<div class="detail-row"><div class="detail-label">Cluster</div><div class="detail-value" style="display:flex; align-items:center;"><span style="display:inline-block; width:12px; height:12px; border-radius:2px; background:${cMeta.color}; margin-right:8px; flex-shrink:0;"></span>${safeClusterName}${oraLink}</div></div>`;
      }
    }
  }

  const geneIdentifier = node.identifier || (node.metadata && (node.metadata["Identifier"] || node.metadata["identifier"])) || "-";
  if (geneIdentifier !== "-" && geneIdentifier !== node.id) {
    html += `<div class="detail-row"><div class="detail-label">Identifier</div><div class="detail-value">${geneIdentifier}</div></div>`;
  }

  const msuId = node.msu_id || (node.metadata && node.metadata["MSU_ID"]) || "-";
  html += `<div class="detail-row"><div class="detail-label">MSU ID</div><div class="detail-value">${msuId}</div></div>`;
  html += `<div class="detail-row"><div class="detail-label">RAP-DB ID</div><div class="detail-value">${node.id}</div></div>`;

  html += `<div style="width: 100%; height: 1px; background-color: #444; margin: 15px 0;"></div>`;

  if (Array.isArray(node.tfDetail) && node.tfDetail.length > 0) {
    const tfIds = node.tfDetail.map(tf => tf.id).join("<br>");
    const tfFamilies = Array.from(new Set(node.tfDetail.map(tf => tf.family || "Unknown"))).join("<br>");

    html += `<div class="detail-row" style="align-items:flex-start;"><div class="detail-label">TF Transcripts</div><div class="detail-value" style="font-size:1rem;">${tfIds}</div></div>`;
    html += `<div class="detail-row" style="align-items:flex-start; margin-top:5px;"><div class="detail-label">TF Family</div><div class="detail-value" style="font-size:1rem;">${tfFamilies}</div></div>`;
  }

  if (node.symbol && typeof node.symbol === "string" && node.symbol.trim() !== "-" && node.symbol.toLowerCase() !== "null") {
    const cleanedGenBank = node.symbol.replace(/\(?GenBank\)?/gi, "").trim();
    if (cleanedGenBank) {
      if (!node.metadata) node.metadata = {};
      node.metadata["GenBank"] = cleanedGenBank;
    }
  }

  const rawNeighbors = (RAW_DATA.adjacency && RAW_DATA.adjacency.get(String(node.id))) || [];
  const neighbors = rawNeighbors.filter((entry) => {
    const edge = links[entry.idx];
    if (!edge) return false;
    return typeof window.isEdgeVisible === "function" ? window.isEdgeVisible(edge) : true;
  });
  if (neighbors.length > 0) {
    const nodeById = new Map();
    for (let i = 0; i < nodes.length; i++) {
      nodeById.set(String(nodes[i].id), nodes[i]);
    }
    const hasAnyZScore = neighbors.some((entry) => {
      const edge = links[entry.idx];
      return edge && edge.z_score !== undefined && edge.z_score !== null && edge.z_score !== "";
    });
    const hasAnySign = neighbors.some((entry) => {
      const edge = links[entry.idx];
      return edge && edge.sign;
    });
    html += `
      <details style="margin-top:10px; border-bottom:1px solid #444; padding-bottom:10px; margin-bottom:15px;">
        <summary style="font-size:0.9rem; margin-bottom:5px; color:#bbb; cursor:pointer; outline:none;">CONNECTIONS (${node.deg || 0})</summary>
        <div style="max-height:150px; overflow-y:auto; border:1px solid #333; border-radius:4px; background:rgba(0,0,0,0.2);">
          <table style="width:100%; border-collapse:collapse; font-size:0.85rem; color:#eee;">
            <thead><tr style="border-bottom:1px solid #555; background:rgba(255,255,255,0.05);"><th style="text-align:left; padding:4px;">Node</th><th style="text-align:right; padding:4px;">Wgt</th>${hasAnyZScore ? '<th style="text-align:right; padding:4px;">Z-Score</th>' : ''}${hasAnySign ? '<th style="text-align:center; padding:4px;">Sign</th>' : ''}</tr></thead>
            <tbody>`;
    neighbors.forEach((entry) => {
      const neighbor = nodeById.get(String(entry.n));
      if (!neighbor) return;
      const neighborBg = neighbor.hollow ? "transparent" : neighbor.fillColor || neighbor.color;
      let iconStyle2 = `display:inline-block; width:10px; height:10px; margin-right:6px; background-color:${neighborBg}; border:1px ${neighbor.dashed ? "dashed" : "solid"} ${neighbor.strokeColor || neighbor.color}; box-sizing:border-box;`;
      if (neighbor.shape === "diamond") iconStyle2 += ` transform: rotate(45deg); margin-left:2px; margin-right:8px;`;
      else iconStyle2 += ` border-radius:50%;`;
      const edge = links[entry.idx];
      const weight = edge && edge.weight !== undefined && edge.weight !== null ? edge.weight : (edge ? edge.value || edge.w || "1" : "1");
      const zScoreCell = hasAnyZScore
        ? `<td style="padding:6px 4px; text-align:right; opacity:0.7;">${edge && edge.z_score !== undefined && edge.z_score !== null ? edge.z_score : "-"}</td>`
        : "";
      const signCell = hasAnySign
        ? `<td style="padding:6px 4px; text-align:center; opacity:0.85;">${edge && edge.sign ? edge.sign : "-"}</td>`
        : "";
      html += `
        <tr style="border-bottom:1px solid #333; cursor:pointer;" onclick="window.selectNode('${neighbor.id}')" onmouseover="this.style.background='rgba(255,255,255,0.1)'" onmouseout="this.style.background='transparent'">
          <td style="padding:6px 4px;" title="${neighbor.id}"><div style="${iconStyle2}"></div><span>${getNodeDisplayText(neighbor)}</span></td>
          <td style="padding:6px 4px; text-align:right; opacity:0.7;">${weight}</td>
          ${zScoreCell}
          ${signCell}
        </tr>`;
    });
    html += `</tbody></table></div></details>`;
  }

  if (node.metadata) {
    Object.keys(node.metadata).sort().forEach((k) => {
      if (["TF_ID", "Family", "GO", "RAP_ID", "MSU_ID", "Symbol", "Identifier", "Description"].includes(k) || k.toUpperCase() === "GENE_ID" || k.toUpperCase() === "GENE ID") return;
      const val = String(node.metadata[k]).trim();
      if (!val || val === "" || val === "." || val.toLowerCase() === "null" || val.toLowerCase() === "none" || k.includes("Pathway") || k.startsWith("KEGG")) return;
      html += `<div class="detail-row"><div class="detail-label">${k.replace(/_/g, " ")}</div><div class="detail-value" style="font-size:1rem;">${val}</div></div>`;
    });
  }

  if (Array.isArray(node.goDetail) && node.goDetail.length > 0) {
    html += `
      <details open style="margin-top:15px; border-top:1px solid #444; padding-top:10px;">
        <summary style="font-size:0.9rem; margin-bottom:10px; color:#bbb; cursor:pointer; outline:none;">GO TERMS</summary>
        <table style="width:100%; border-collapse:collapse; font-size:0.9rem; color:#eee;">
          <thead><tr style="border-bottom:1px solid #555;"><th style="text-align:left; padding:4px; color:#bbb;">ID</th><th style="text-align:left; padding:4px; color:#bbb;">Domain</th><th style="text-align:left; padding:4px; color:#bbb;">Description</th><th style="text-align:center; padding:4px; color:#bbb;">Actions</th></tr></thead>
          <tbody>`;
    node.goDetail.forEach((go) => {
      html += `
        <tr style="border-bottom:1px solid #333;">
          <td style="padding:6px 4px; font-family:monospace; color:#4db8ff; vertical-align:top;">${go.id || "-"}</td>
          <td style="padding:6px 4px; vertical-align:top;">${go.domain || "-"}</td>
          <td style="padding:6px 4px; vertical-align:top;">${go.name || "-"}</td>
          <td style="padding:6px 4px; text-align:center; vertical-align:top;"><a href="https://www.ebi.ac.uk/QuickGO/term/${go.id}" target="_blank" style="color:#eee; text-decoration:none;"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg></a></td>
        </tr>`;
    });
    html += `</tbody></table></details>`;
  }

  if (Array.isArray(node.mapmanPaths) && node.mapmanPaths.length > 0) {
    const mapmanTree = {};
    node.mapmanPaths.filter((path) => path && path.length > 0).forEach((path) => {
      let currentLevel = mapmanTree;
      [...path].reverse().forEach((step) => {
        if (!step || !step.bincode) return;
        if (!currentLevel[step.bincode]) currentLevel[step.bincode] = { ...step, children: {} };
        currentLevel = currentLevel[step.bincode].children;
      });
    });

    const buildTreeHTML = (treeNode) => {
      let innerHtml = "";
      Object.keys(treeNode).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).forEach((k) => {
        const item = treeNode[k];
        const safeName = String(item.name || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        const nodeStyle = "margin-left: 12px; border-left: 1px solid rgba(255,255,255,0.15); padding-left: 10px; margin-top: 4px;";
        if (Object.keys(item.children).length > 0) {
          innerHtml += `
            <details open style="${nodeStyle}">
              <summary style="cursor:pointer; outline:none; color:#bbb; font-size:0.85rem; padding: 2px 0; transition: color 0.2s;" onmouseover="this.style.color='#fff'" onmouseout="this.style.color='#bbb'">
                  <span style="color:#4db8ff; font-family:monospace; margin-right:4px;">${item.bincode}</span><span style="font-family:sans-serif;">${safeName}</span>
              </summary>
              <div style="margin-top: 2px;">${buildTreeHTML(item.children)}</div>
            </details>`;
        } else {
          innerHtml += `<div style="${nodeStyle} font-size:0.85rem; color:#eee; padding: 2px 0; display:flex; align-items:flex-start;"><span style="color:#4db8ff; font-family:monospace; margin-right:4px;">${item.bincode}</span><span style="font-family:sans-serif;">${safeName}</span></div>`;
        }
      });
      return innerHtml;
    };
    html += `<details open style="margin-top:15px; border-top:1px solid #444; padding-top:10px;"><summary style="font-size:0.9rem; margin-bottom:10px; color:#bbb; cursor:pointer; outline:none;">MAPMAN ANNOTATIONS</summary><div style="background:rgba(0,0,0,0.2); border:1px solid #333; border-radius:4px; padding:8px; max-height:300px; overflow-y:auto; overflow-x:hidden;">${buildTreeHTML(mapmanTree)}</div></details>`;
  }

  if (window.KEGG && typeof window.KEGG.renderSection === "function" && Array.isArray(node.keggDetail) && node.keggDetail.length > 0) {
    html += window.KEGG.renderSection(node);
  }

  if (Array.isArray(node.uniprotDetail) && node.uniprotDetail.length > 0) {
    html += `
      <details open style="margin-top:15px; border-top:1px solid #444; padding-top:10px;">
        <summary style="font-size:0.9rem; margin-bottom:10px; color:#bbb; cursor:pointer; outline:none;">UNIPROT ENTRIES</summary>
        <div style="max-height:250px; overflow-y:auto; border:1px solid #333; border-radius:4px; background:rgba(0,0,0,0.2);">
        <table style="width:100%; border-collapse:collapse; font-size:0.85rem; color:#eee; text-align:left;">
          <thead>
            <tr style="border-bottom:1px solid #555; background:rgba(255,255,255,0.05);">
              <th style="padding:4px;">Entry</th>
              <th style="padding:4px;">Entry Name</th>
              <th style="padding:4px;">Gene Names</th>
              <th style="padding:4px;">Protein Names</th>
              <th style="padding:4px; text-align:center;">Reviewed</th>
            </tr>
          </thead>
          <tbody>`;
    node.uniprotDetail.forEach((u) => {
      const geneNames = u.gene_names ? String(u.gene_names).split(" ").join(", ") : "-";
      const proteinNames = u.protein_names ? String(u.protein_names).split(" ").join(", ") : "-";
      const reviewIcon = u.reviewed === "reviewed" ? "✔️" : "❌";
      html += `
        <tr style="border-bottom:1px solid #333;">
          <td style="padding:6px 4px;">${u.entry || "-"}</td>
          <td style="padding:6px 4px;">${u.entry_name || "-"}</td>
          <td style="padding:6px 4px;">${geneNames}</td>
          <td style="padding:6px 4px;">${proteinNames}</td>
          <td style="padding:6px 4px; text-align:center;">${reviewIcon}</td>
        </tr>`;
    });
    html += `</tbody></table></div></details>`;
  }

  detailContent.innerHTML = html;
}
window.showNodeDetails = showNodeDetails;

let contextMenuReqSeq = 0;

/**
 * Context menu handler for right-clicking nodes in select mode.
 */
canvas.addEventListener('contextmenu', async (e) => {
    e.preventDefault();
    const reqSeq = ++contextMenuReqSeq;
    const menu = document.getElementById('context-menu');
    if (!menu) return;

    if (window.IS_IMPORTED_NETWORK || CURRENT_MODE !== 'select' || !quadtree) {
        menu.style.display = 'none';
        return;
    }

    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const pageX = e.pageX;
    const pageY = e.pageY;

    const wx = (mx - transform.x) / transform.k;
    const wy = (my - transform.y) / transform.k;
    const node = quadtree.find(wx, wy, 10 / transform.k + 5);

    if (node && node.color !== CONFIG.visuals.colors.Transparent && (!node.isRogue || VISIBILITY_STATE.Rogue)) {
        const myId = String(node.id);
        const curAdj = RAW_DATA && RAW_DATA.adjacency ? RAW_DATA.adjacency : null;

        const getUniqueNeighbors = (adjMap, id) => {
            const set = new Set();
            const entries = adjMap ? adjMap.get(id) : null;
            if (entries) {
                for (let i = 0; i < entries.length; i++) {
                    if (entries[i].n !== id) set.add(entries[i].n);
                }
            }
            return set;
        };

        const myNeighbors = getUniqueNeighbors(curAdj, myId);
        const isLeaf = myNeighbors.size <= 1;

        let hasRemovableLeaves = false;
        myNeighbors.forEach((neighborId) => {
            if (!hasRemovableLeaves && getUniqueNeighbors(curAdj, neighborId).size === 1) {
                hasRemovableLeaves = true;
            }
        });

        const zEnabled = typeof ZSCORE_STATE !== "undefined" && ZSCORE_STATE.enabled;
        const zThresh = zEnabled ? ZSCORE_STATE.threshold : -Infinity;
        let canExpand = false;

        if (window.IS_GLOBAL_LOADED) {
            const fullAdj =
                window.__APP_CORE__ && typeof window.__APP_CORE__.getFullAdjacency === "function"
                    ? window.__APP_CORE__.getFullAdjacency()
                    : curAdj;
            const fullNeighbors = new Set();
            const fullEntries = fullAdj ? fullAdj.get(myId) : null;
            if (fullEntries) {
                for (let i = 0; i < fullEntries.length; i++) {
                    const entry = fullEntries[i];
                    if (entry.n === myId) continue;
                    if (zEnabled && RAW_DATA && Array.isArray(RAW_DATA.links)) {
                        const edgeObj = RAW_DATA.links[entry.idx];
                        if (!edgeObj || edgeObj.z_score === null || edgeObj.z_score === undefined || edgeObj.z_score === "") continue;
                        const zVal = Number(edgeObj.z_score);
                        if (!Number.isFinite(zVal) || zVal < zThresh) continue;
                    }
                    fullNeighbors.add(entry.n);
                }
            }
            canExpand = fullNeighbors.size > myNeighbors.size;
        } else {
            const minZParam = zEnabled && Number.isFinite(Number(zThresh)) ? Number(zThresh) : null;
            const cacheKey = `${myId}|${minZParam !== null ? minZParam.toFixed(4) : "ALL"}`;
            const countCache = window.__NODE_NEIGHBOR_COUNT_CACHE__;
            let totalDbNeighbors = countCache && countCache.has(cacheKey) ? countCache.get(cacheKey) : null;

            if (totalDbNeighbors === null && window.RICE2NET_API && typeof window.RICE2NET_API.getNodeNeighborCount === "function") {
                try {
                    const res = await window.RICE2NET_API.getNodeNeighborCount(myId, minZParam);
                    totalDbNeighbors = Number(res && res.count) || 0;
                    if (countCache) countCache.set(cacheKey, totalDbNeighbors);
                } catch (err) {
                    console.warn("Neighbor count check failed for context menu:", err);
                    totalDbNeighbors = myNeighbors.size + 1; // Allow user to attempt expand if check fails
                }
            }

            if (reqSeq !== contextMenuReqSeq) return;
            canExpand = (totalDbNeighbors || 0) > myNeighbors.size;
        }

        const expandBtn = document.getElementById('cm-expand');
        const contractBtn = document.getElementById('cm-contract');
        const popBtn = document.getElementById('cm-pop');

        if (expandBtn) expandBtn.style.display = canExpand ? "block" : "none";
        if (contractBtn) contractBtn.style.display = (!isLeaf && hasRemovableLeaves) ? "block" : "none";
        if (popBtn) popBtn.style.display = "block";

        menu.style.left = pageX + 'px';
        menu.style.top = pageY + 'px';
        menu.style.display = 'block';
        menu.dataset.nodeId = node.id;
    } else {
        menu.style.display = 'none';
    }
});

document.addEventListener('click', (e) => {
    contextMenuReqSeq++;
    const menu = document.getElementById('context-menu');
    if (menu) menu.style.display = 'none';
});

/**
 * Handles context menu actions (expand, contract, pop).
 * @param {string} action - Context menu action identifier.
 */
window.handleContextMenuClick = function(action) {
    const menu = document.getElementById('context-menu');
    if (!menu) return;
    const nodeId = menu.dataset.nodeId;
    menu.style.display = 'none';

    if (!nodeId) return;

    if (action === 'contract' && typeof window.contractNode === "function") window.contractNode(nodeId);
    else if (action === 'expand' && typeof window.expandNode === "function") window.expandNode(nodeId);
    else if (action === 'pop' && typeof window.popNode === "function") window.popNode(nodeId);
};

/**
 * sim.js - Force-Directed Layout Simulation & Canvas Rendering Module
 * 
 * Manages D3 force simulation physics, node degree calculation, dynamic visual sizing,
 * canvas element drawing (nodes, standard edges, directional regulation arrows), and auto-positioning.
 */

window.__APP_CORE__ = window.__APP_CORE__ || {};

/**
 * Calculates connected degrees and synchronizes rogue status for all active nodes.
 */
function calculateDegrees() {
  const nodeById = new Map();
  for (let i = 0; i < nodes.length; i++) {
    nodes[i].deg = 0;
    nodeById.set(String(nodes[i].id), nodes[i]);
  }
  for (let i = 0; i < links.length; i++) {
    const l = links[i];
    const s = typeof l.source === "object" ? l.source : nodeById.get(String(l.source));
    const t = typeof l.target === "object" ? l.target : nodeById.get(String(l.target));
    if (s) s.deg++;
    if (t) t.deg++;
  }
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.isDummy || String(n.id).startsWith("__dummy")) continue;
    n.isRogue = n.deg === 0;
    n.dashed = n.isRogue;
  }
}

/**
 * Updates dynamic node radii based on node degree and base sizing parameters.
 */
function updateVisualProps() {
  const base = parseFloat(document.getElementById("viz-base-size").value);
  const mult = parseFloat(document.getElementById("viz-size-mult").value);
  nodes.forEach((n) => {
    const degVal = Math.sqrt(n.deg || 0);
    n.r = base + degVal * mult;
  });
}

/**
 * Updates D3 force simulation parameters (repulsion, link distance, collision, radial force).
 */
function updatePhysicsParams() {
  const rep = -parseInt(document.getElementById("phys-repulsion").value);
  const dist = parseInt(document.getElementById("phys-link-dist").value);
  const colMult = parseFloat(document.getElementById("phys-collision").value);
  const radStr = parseFloat(document.getElementById("phys-radial").value);

  const w = typeof width !== "undefined" ? width : window.innerWidth || 1000;
  const h = typeof height !== "undefined" ? height : window.innerHeight || 1000;

  if (simulation) {
    simulation
      .force("charge")
      .strength((d) => (!d.deg || d.deg <= 1 ? -1 : rep));
    simulation.force("link").distance(dist);
    simulation
      .force("radial")
      .x(w / 2)
      .y(h / 2)
      .strength(radStr);
    simulation.force("collide").radius((d) => d.r * colMult);
  }
}

/**
 * Starts layout calculation using D3 force simulation over a fixed frame step.
 * @param {boolean} resetParams - Whether to reset physics controls based on network size.
 */
function startCalculation(resetParams = true) {
  if (typeof window.invalidateEdgeLayerCache === "function") {
    window.invalidateEdgeLayerCache();
  }
  rng = mulberry32(_seed);

  const w = typeof width !== "undefined" ? width : window.innerWidth || 1000;
  const h = typeof height !== "undefined" ? height : window.innerHeight || 1000;

  nodes.forEach((n) => {
    n._hasLayoutPos = false;
    if (n.x == null) n.x = random() * w;
    if (n.y == null) n.y = random() * h;
    n.vx = 0;
    n.vy = 0;
  });

  const loader = document.getElementById("loader");
  loader.style.display = "block";
  document.getElementById("loader-text").innerText = "CALCULATING LAYOUT...";
  document.getElementById("progress-bar").style.width = "0%";

  if (simulation) simulation.stop();

  if (resetParams) {
    if (window.isHeavyGraph()) {
      document.getElementById("phys-radial").value = "0.05";
      document.getElementById("phys-repulsion").value = "50";
      document.getElementById("viz-base-size").value = "0.5";
      document.getElementById("viz-size-mult").value = "0.8";
      document.getElementById("viz-edge-width").value = "0.1";
      document.getElementById("viz-edge-alpha").value = "0.15";
    } else {
      document.getElementById("phys-radial").value = "0.1";
      document.getElementById("phys-repulsion").value = "300";
      document.getElementById("viz-base-size").value = "2";
      document.getElementById("viz-size-mult").value = "2.5";
      document.getElementById("viz-edge-width").value = "0.3";
      document.getElementById("viz-edge-alpha").value = "0.5";
    }
  }

  calculateDegrees();
  updateVisualProps();

  nodes.forEach((n) => {
    if (n.isRogue) {
      n.fx = w / 2;
      n.fy = h / 2;
    } else {
      n.fx = null;
      n.fy = null;
    }
  });

  simulation = d3
    .forceSimulation(nodes.filter((n) => !n.isRogue))
    .randomSource(random)
    .force("charge", d3.forceManyBody())
    .force(
      "link",
      d3.forceLink(links).id((d) => d.id),
    )
    .force("collide", d3.forceCollide())
    .force("radial", d3.forceRadial(0, w / 2, h / 2));

  updatePhysicsParams();

  ticksDone = 0;
  function step() {
    for (let i = 0; i < ticksPerFrame; i++) {
      simulation.tick();
      ticksDone++;
    }
    const pct = Math.min(100, (ticksDone / totalTicks) * 100);
    document.getElementById("progress-bar").style.width = pct + "%";

    if (ticksDone < totalTicks) requestAnimationFrame(step);
    else {
      simulation.stop();
      loader.style.display = "none";
      finishSetup(resetParams);
    }
  }
  step();
}

/**
 * Draws a directional regulation arrow between source and target coordinates.
 * @param {CanvasRenderingContext2D} ctx - Canvas context.
 * @param {number} sx - Source X coordinate.
 * @param {number} sy - Source Y coordinate.
 * @param {number} tx - Target X coordinate.
 * @param {number} ty - Target Y coordinate.
 * @param {number} tr - Target node radius.
 * @param {boolean} isDashed - Whether to draw a dashed line.
 * @param {number} alpha - Opacity value.
 */
window.drawArrow = function (ctx, sx, sy, tx, ty, tr, isDashed, alpha) {
  ctx.save();
  const dx = tx - sx,
    dy = ty - sy;
  const dist = Math.sqrt(dx * dx + dy * dy);
  if (dist < tr) {
    ctx.restore();
    return;
  }

  const angle = Math.atan2(dy, dx);
  const targetX = tx - Math.cos(angle) * (tr + 2);
  const targetY = ty - Math.sin(angle) * (tr + 2);

  ctx.globalAlpha = alpha;
  ctx.beginPath();
  ctx.moveTo(sx, sy);
  ctx.lineTo(targetX, targetY);
  if (isDashed) ctx.setLineDash([6 / transform.k, 4 / transform.k]);
  ctx.stroke();
  ctx.setLineDash([]);

  const headlen = Math.max(10 / transform.k, 6);
  ctx.beginPath();
  ctx.moveTo(targetX, targetY);
  ctx.lineTo(
    targetX - headlen * Math.cos(angle - Math.PI / 7),
    targetY - headlen * Math.sin(angle - Math.PI / 7),
  );
  ctx.lineTo(
    targetX - headlen * Math.cos(angle + Math.PI / 7),
    targetY - headlen * Math.sin(angle + Math.PI / 7),
  );
  ctx.lineTo(targetX, targetY);
  ctx.fillStyle = ctx.strokeStyle;
  ctx.fill();
  ctx.restore();
};

/**
 * Progressive GPU-safe offscreen edge layer cache.
 * Prevents single-frame GPU command-buffer timeouts (e.g. amdgpu CS hard resets on
 * 1.5M+ edge graphs) by slicing heavy edge passes across small animation-frame budgets
 * while caching the finished edge bitmap for instant 60-FPS hover & UI updates.
 */
window.__EDGE_LAYER_VERSION__ = 0;

let _edgeLayerCanvas = null;
let _edgeLayerCtx = null;
let _edgeLayerKey = "";
let _edgeLayerRegEdges = null;
let _edgeJobId = 0;
let _edgeJobRafId = null;
let _visCoordsBuf = new Float32Array(0);

function cancelProgressiveEdgeRender() {
  _edgeJobId++;
  if (_edgeJobRafId !== null) {
    cancelAnimationFrame(_edgeJobRafId);
    _edgeJobRafId = null;
  }
}
window.cancelProgressiveEdgeRender = cancelProgressiveEdgeRender;

window.invalidateEdgeLayerCache = function () {
  window.__EDGE_LAYER_VERSION__ = (window.__EDGE_LAYER_VERSION__ || 0) + 1;
  _edgeLayerKey = "";
  _edgeLayerRegEdges = null;
  cancelProgressiveEdgeRender();
};

function ensureEdgeLayerCanvas(w, h) {
  if (!_edgeLayerCanvas) {
    _edgeLayerCanvas = document.createElement("canvas");
  }
  if (_edgeLayerCanvas.width !== w || _edgeLayerCanvas.height !== h) {
    _edgeLayerCanvas.width = w;
    _edgeLayerCanvas.height = h;
    _edgeLayerCtx = null;
  }
  if (!_edgeLayerCtx) {
    _edgeLayerCtx =
      _edgeLayerCanvas.getContext("2d", { alpha: false }) ||
      _edgeLayerCanvas.getContext("2d");
  }
  return _edgeLayerCtx;
}

function ensureVisCoordsCapacity(requiredFloats) {
  if (_visCoordsBuf.length >= requiredFloats) return _visCoordsBuf;
  let nextCap = Math.max(65536, _visCoordsBuf.length || 65536);
  while (nextCap < requiredFloats) nextCap *= 2;
  _visCoordsBuf = new Float32Array(nextCap);
  return _visCoordsBuf;
}

function strokeCoordSlice(targetCtx, coords, coordLen, passIdx, numPasses, startIndex, maxEdges, strokeChunkSize) {
  const strideInts = numPasses * 4;
  let j = startIndex >= 0 ? startIndex : passIdx * 4;
  let drawn = 0;
  let batch = 0;
  targetCtx.beginPath();
  while (j < coordLen && drawn < maxEdges) {
    targetCtx.moveTo(coords[j], coords[j + 1]);
    targetCtx.lineTo(coords[j + 2], coords[j + 3]);
    j += strideInts;
    drawn++;
    batch++;
    if (batch >= strokeChunkSize) {
      targetCtx.stroke();
      targetCtx.beginPath();
      batch = 0;
    }
  }
  if (batch > 0) {
    targetCtx.stroke();
  }
  return { nextIndex: j, drawn, passDone: j >= coordLen };
}

/**
 * Master HTML5 Canvas drawing loop for nodes, links, and hover highlights.
 */
window.draw = function () {
  const w = typeof width !== "undefined" ? width : window.innerWidth || 1000;
  const h = typeof height !== "undefined" ? height : window.innerHeight || 1000;
  const bgColor = THEME === "dark" ? "#1a1a1a" : "#ffffff";

  // Visible world-space bounds for viewport culling
  const invK = 1 / transform.k;
  const viewPad = 24 * invK;
  const minX = -transform.x * invK - viewPad;
  const maxX = (w - transform.x) * invK + viewPad;
  const minY = -transform.y * invK - viewPad;
  const maxY = (h - transform.y) * invK + viewPad;

  const isHeavy = window.isHeavyGraph();
  const simplify = CURRENT_MODE === "pan" && isHeavy && isInteracting;
  const interactiveEdgePreview =
    !simplify && CURRENT_MODE === "pan" && isInteracting && links.length > 3500;
  const transparentColor = CONFIG.visuals.colors.Transparent;
  const showRogue = !!VISIBILITY_STATE.Rogue;

  ctx.save();

  if (simplify || interactiveEdgePreview) {
    cancelProgressiveEdgeRender();
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, w, h);
    ctx.translate(transform.x, transform.y);
    ctx.scale(transform.k, transform.k);

    if (interactiveEdgePreview) {
      const edgeW = parseFloat(document.getElementById("viz-edge-width").value);
      const edgeA = parseFloat(document.getElementById("viz-edge-alpha").value);
      const finalAlpha =
        THEME === "light"
          ? isHeavy
            ? Math.min(0.45, edgeA * 0.7)
            : Math.min(0.9, edgeA * 1.4)
          : edgeA;
      const isRegActive = window.isRegulationActive
        ? window.isRegulationActive()
        : (VISIBILITY_STATE.EdgeBoth ?? 0) > 0;
      const hasCustomVisibility = typeof window.isEdgeVisible === "function";
      const screenW = Math.max(edgeW, edgeW * transform.k);
      const drawScreenW = Math.max(1.0, screenW);
      const normalAlpha = isRegActive ? finalAlpha * 0.4 : finalAlpha;

      // Fast 60-FPS pan/zoom preview: draw at most ~1,800 strided visible edges in a single stroke
      const stride = Math.max(1, Math.ceil(links.length / 1800));
      const previewAlpha = Math.max(
        0.08,
        Math.min(0.45, normalAlpha * Math.min(1, Math.pow(Math.min(1, screenW), 0.85)))
      );
      ctx.lineWidth = drawScreenW * invK;
      ctx.strokeStyle = `rgba(${CONFIG.visuals.colors.EdgeRGB}, ${previewAlpha})`;
      ctx.beginPath();
      for (let i = 0; i < links.length; i += stride) {
        const l = links[i];
        const s = l.source;
        const t = l.target;
        if (!s || !t || s.x == null || s.y == null || t.x == null || t.y == null) continue;
        if (s.color === transparentColor || t.color === transparentColor) continue;
        if ((s.isRogue || t.isRogue) && !showRogue) continue;
        const sx = s.x, sy = s.y, tx = t.x, ty = t.y;
        if (
          (sx < minX && tx < minX) ||
          (sx > maxX && tx > maxX) ||
          (sy < minY && ty < minY) ||
          (sy > maxY && ty > maxY)
        ) {
          continue;
        }
        if (hasCustomVisibility && !window.isEdgeVisible(l)) continue;
        ctx.moveTo(sx, sy);
        ctx.lineTo(tx, ty);
      }
      ctx.stroke();
    }
  } else {
    const edgeW = parseFloat(document.getElementById("viz-edge-width").value);
    const edgeA = parseFloat(document.getElementById("viz-edge-alpha").value);
    const finalAlpha =
      THEME === "light"
        ? isHeavy
          ? Math.min(0.45, edgeA * 0.7)
          : Math.min(0.9, edgeA * 1.4)
        : edgeA;
    const isRegActive = window.isRegulationActive
      ? window.isRegulationActive()
      : (VISIBILITY_STATE.EdgeBoth ?? 0) > 0;
    const hasCustomVisibility = typeof window.isEdgeVisible === "function";
    const hoveredEdge = typeof HOVERED_EDGE !== "undefined" ? HOVERED_EDGE : null;

    const screenW = Math.max(edgeW, edgeW * transform.k);
    const drawScreenW = Math.max(1.0, screenW);
    const normalAlpha = isRegActive ? finalAlpha * 0.4 : finalAlpha;
    const edgeCacheKey = `${w}|${h}|${transform.x.toFixed(2)}|${transform.y.toFixed(2)}|${transform.k.toFixed(5)}|${THEME}|${edgeW}|${edgeA}|${isRegActive ? 1 : 0}|${showRogue ? 1 : 0}|${VISIBILITY_STATE.EdgeCoexp ?? 2}|${VISIBILITY_STATE.EdgeReg ?? 0}|${links.length}|${window.__EDGE_LAYER_VERSION__ || 0}`;

    let regEdges = null;

    if (edgeCacheKey === _edgeLayerKey && _edgeLayerCanvas) {
      // Cache hit (progressive refinement frame or hover redraw): blit cached edge layer in <1ms
      ctx.drawImage(_edgeLayerCanvas, 0, 0);
      regEdges = _edgeLayerRegEdges;
    } else {
      cancelProgressiveEdgeRender();
      regEdges = isRegActive ? [] : null;

      // Single tight linear pass into reusable Float32Array (zero GC pressure on 1.5M+ edges)
      const coords = ensureVisCoordsCapacity(links.length * 4);
      let coordLen = 0;

      for (let i = 0; i < links.length; i++) {
        const l = links[i];
        const s = l.source;
        const t = l.target;
        if (
          !s ||
          !t ||
          s.x == null ||
          s.y == null ||
          t.x == null ||
          t.y == null
        ) {
          continue;
        }

        if (s.color === transparentColor || t.color === transparentColor) continue;
        if ((s.isRogue || t.isRogue) && !showRogue) continue;

        const sx = s.x;
        const sy = s.y;
        const tx = t.x;
        const ty = t.y;
        if (
          (sx < minX && tx < minX) ||
          (sx > maxX && tx > maxX) ||
          (sy < minY && ty < minY) ||
          (sy > maxY && ty > maxY)
        ) {
          continue;
        }

        if (hasCustomVisibility && !window.isEdgeVisible(l)) continue;

        const hasReg = !!(
          isRegActive &&
          l.has_regulates &&
          Array.isArray(l.directions) &&
          l.directions.length > 0
        );

        if (hasReg) {
          regEdges.push(l);
        } else {
          coords[coordLen++] = sx;
          coords[coordLen++] = sy;
          coords[coordLen++] = tx;
          coords[coordLen++] = ty;
        }
      }

      const visEdgeCount = coordLen >>> 2;
      const eCtx = ensureEdgeLayerCanvas(w, h);
      eCtx.save();
      eCtx.setTransform(1, 0, 0, 1, 0, 0);
      eCtx.fillStyle = bgColor;
      eCtx.fillRect(0, 0, w, h);

      _edgeLayerKey = edgeCacheKey;
      _edgeLayerRegEdges = regEdges;

      if (visEdgeCount > 0) {
        const coverage = Math.min(1.0, Math.max(0.05, screenW));
        const attenuated =
          coverage < 1.0
            ? normalAlpha * Math.max(isHeavy ? 0.22 : 0.12, Math.pow(coverage, 1.3))
            : normalAlpha;
        const passAlpha = Math.max(isHeavy ? 0.032 : 0.04, Math.min(0.95, attenuated));
        const numPasses =
          visEdgeCount <= 16
            ? visEdgeCount
            : visEdgeCount <= 500
            ? 16
            : visEdgeCount <= 150000
            ? 32
            : 48;
        const strokeChunkSize = 3500;
        const strokeStyleStr = `rgba(${CONFIG.visuals.colors.EdgeRGB}, ${passAlpha})`;

        eCtx.translate(transform.x, transform.y);
        eCtx.scale(transform.k, transform.k);
        eCtx.lineWidth = drawScreenW * invK;
        eCtx.strokeStyle = strokeStyleStr;

        if (visEdgeCount <= 45000) {
          // Small/medium graphs (<= 45k visible edges): finish synchronously in small GPU-safe chunks
          for (let p = 0; p < numPasses; p++) {
            strokeCoordSlice(eCtx, coords, coordLen, p, numPasses, -1, visEdgeCount, strokeChunkSize);
          }
          eCtx.restore();
        } else {
          // Heavy graphs (> 45k visible edges, e.g. 1.55M global network):
          // Render initial uniform preview slice immediately (~5ms) and progressively refine
          // across short <=12ms rAF slices so integrated GPUs (e.g. amdgpu) never hang/reset.
          const MAX_EDGES_PER_FRAME = 14000;
          let curPass = 0;
          let curIdx = 0;

          const first = strokeCoordSlice(
            eCtx,
            coords,
            coordLen,
            curPass,
            numPasses,
            curIdx,
            MAX_EDGES_PER_FRAME,
            strokeChunkSize
          );
          if (first.passDone) {
            curPass++;
            curIdx = curPass * 4;
          } else {
            curIdx = first.nextIndex;
          }
          eCtx.restore();

          if (curPass < numPasses) {
            const jobId = ++_edgeJobId;
            const jobTx = transform.x;
            const jobTy = transform.y;
            const jobK = transform.k;
            const jobLineWidth = drawScreenW * invK;

            const stepProgressive = () => {
              if (jobId !== _edgeJobId || _edgeLayerKey !== edgeCacheKey) {
                _edgeJobRafId = null;
                return;
              }
              const stepCtx = ensureEdgeLayerCanvas(w, h);
              stepCtx.save();
              stepCtx.setTransform(1, 0, 0, 1, 0, 0);
              stepCtx.translate(jobTx, jobTy);
              stepCtx.scale(jobK, jobK);
              stepCtx.lineWidth = jobLineWidth;
              stepCtx.strokeStyle = strokeStyleStr;

              const t0 = performance.now();
              let frameDrawn = 0;
              while (curPass < numPasses && frameDrawn < MAX_EDGES_PER_FRAME) {
                const remain = MAX_EDGES_PER_FRAME - frameDrawn;
                const stepRes = strokeCoordSlice(
                  stepCtx,
                  coords,
                  coordLen,
                  curPass,
                  numPasses,
                  curIdx,
                  remain,
                  strokeChunkSize
                );
                frameDrawn += stepRes.drawn;
                if (stepRes.passDone) {
                  curPass++;
                  curIdx = curPass * 4;
                } else {
                  curIdx = stepRes.nextIndex;
                }
                if (performance.now() - t0 >= 12) break;
              }
              stepCtx.restore();

              if (typeof window.draw === "function") {
                window.draw();
              }

              if (curPass < numPasses && jobId === _edgeJobId) {
                _edgeJobRafId = requestAnimationFrame(stepProgressive);
              } else {
                _edgeJobRafId = null;
              }
            };

            _edgeJobRafId = requestAnimationFrame(stepProgressive);
          }
        }
      } else {
        eCtx.restore();
      }

      ctx.drawImage(_edgeLayerCanvas, 0, 0);
    }

    ctx.translate(transform.x, transform.y);
    ctx.scale(transform.k, transform.k);

    // 2. Render visible regulatory arrows on top of normal edges
    if (regEdges && regEdges.length > 0) {
      ctx.lineWidth = Math.max(edgeW * invK, edgeW);
      const offsetDist = 6 * invK;
      ctx.strokeStyle = `rgba(${CONFIG.visuals.colors.EdgeRGB}, 1.0)`;

      for (let i = 0; i < regEdges.length; i++) {
        const l = regEdges[i];
        const hasInt = l.has_interacts !== false;
        const isBidirectional = l.directions.length > 1;
        const isDashed = !hasInt;
        const sId = String(l.source.id);
        const tId = String(l.target.id);

        for (let d = 0; d < l.directions.length; d++) {
          const dir = l.directions[d];
          let srcNode, tgtNode;
          if (sId === dir.src && tId === dir.tgt) {
            srcNode = l.source;
            tgtNode = l.target;
          } else if (tId === dir.src && sId === dir.tgt) {
            srcNode = l.target;
            tgtNode = l.source;
          } else {
            continue;
          }

          let sx = srcNode.x, sy = srcNode.y;
          let tx = tgtNode.x, ty = tgtNode.y;

          if (isBidirectional) {
            const dx = tx - sx;
            const dy = ty - sy;
            const len = Math.sqrt(dx * dx + dy * dy);
            if (len > 0) {
              const nx = (-dy / len) * offsetDist;
              const ny = (dx / len) * offsetDist;
              sx += nx; sy += ny;
              tx += nx; ty += ny;
            }
          }
          window.drawArrow(ctx, sx, sy, tx, ty, tgtNode.r || 5, isDashed, 1.0);
        }
      }
    }

    if (hoveredEdge) {
      ctx.save();
      const edgeStroke = THEME === "dark" ? "#ffffff" : "#000000";
      ctx.strokeStyle = edgeStroke;
      ctx.fillStyle = edgeStroke;
      ctx.lineWidth = Math.max((edgeW * 3) * invK, edgeW * 3);
      ctx.globalAlpha = 1.0;

      const l = hoveredEdge;
      const hasInt = l.has_interacts !== false;
      const hasReg = !!(l.has_regulates && Array.isArray(l.directions) && l.directions.length > 0);
      const isThisRegActive = isRegActive && hasReg;

      if (isThisRegActive) {
        const isBidirectional = l.directions.length > 1;
        const offsetDist = 6 * invK;

        l.directions.forEach((dir) => {
          let srcNode, tgtNode;
          if (String(l.source.id) === dir.src && String(l.target.id) === dir.tgt) {
            srcNode = l.source; tgtNode = l.target;
          } else if (String(l.target.id) === dir.src && String(l.source.id) === dir.tgt) {
            srcNode = l.target; tgtNode = l.source;
          } else return;

          let sx = srcNode.x, sy = srcNode.y;
          let tx = tgtNode.x, ty = tgtNode.y;

          if (isBidirectional) {
            const dx = tx - sx;
            const dy = ty - sy;
            const len = Math.sqrt(dx * dx + dy * dy);
            if (len > 0) {
              const nx = (-dy / len) * offsetDist;
              const ny = (dx / len) * offsetDist;
              sx += nx; sy += ny;
              tx += nx; ty += ny;
            }
          }

          const isHoveredDir = (l.clicked_src === dir.src && l.clicked_tgt === dir.tgt);
          if (isHoveredDir) {
            ctx.strokeStyle = edgeStroke;
            ctx.fillStyle = edgeStroke;
            ctx.lineWidth = Math.max((edgeW * 3) * invK, edgeW * 3);
          } else {
            ctx.strokeStyle = `rgba(${CONFIG.visuals.colors.EdgeRGB}, 1.0)`;
            ctx.fillStyle = `rgba(${CONFIG.visuals.colors.EdgeRGB}, 1.0)`;
            ctx.lineWidth = Math.max(edgeW * invK, edgeW);
          }

          window.drawArrow(ctx, sx, sy, tx, ty, tgtNode.r || 5, !hasInt, 1.0);
        });
      } else if (l.source && l.target && l.source.x != null && l.target.x != null) {
        ctx.beginPath();
        ctx.moveTo(l.source.x, l.source.y);
        ctx.lineTo(l.target.x, l.target.y);
        ctx.stroke();
      }

      ctx.restore();
    }
  }

  const rogueOpacity = CONFIG.visuals.rogueOpacity;
  const minTargetR = 4 * invK;
  const dashPattern = [4 * invK, 3 * invK];
  const TWO_PI = Math.PI * 2;

  const drawNodePass = (isTargetPass) => {
    if (simplify) {
      const buckets = new Map();
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n.isDummy || String(n.id).startsWith("__dummy")) continue;
        if (!!n.isTarget !== isTargetPass) continue;
        if (n.isRogue && !showRogue) continue;
        if (n.color === transparentColor) continue;
        if (n.x == null || n.y == null) continue;

        const r = n.isTarget ? Math.max(n.r, minTargetR) : n.r;
        if (n.x + r < minX || n.x - r > maxX || n.y + r < minY || n.y - r > maxY) continue;

        const alpha = n.isRogue ? rogueOpacity : 1.0;
        const key = `${n.color}|${alpha}`;
        let list = buckets.get(key);
        if (!list) {
          list = { color: n.color, alpha, items: [] };
          buckets.set(key, list);
        }
        list.items.push(n, r);
      }

      buckets.forEach((b) => {
        ctx.globalAlpha = b.alpha;
        ctx.fillStyle = b.color;
        const items = b.items;
        for (let i = 0; i < items.length; i += 2) {
          const n = items[i];
          const r = items[i + 1];
          ctx.fillRect(n.x - r, n.y - r, r * 2, r * 2);
        }
      });
      ctx.globalAlpha = 1.0;
      return;
    }

    // Group visible nodes by visual style so we batch fills & strokes without per-node save/restore
    const buckets = new Map();
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.isDummy || String(n.id).startsWith("__dummy")) continue;
      if (!!n.isTarget !== isTargetPass) continue;
      if (n.isRogue && !showRogue) continue;
      if (n.color === transparentColor) continue;
      if (n.x == null || n.y == null) continue;

      const baseR = n.isTarget ? Math.max(n.r, minTargetR) : n.r;
      const isDiamond = n.shape === "diamond";
      const cullR = isDiamond ? baseR * 1.25 : baseR;
      if (
        n.x + cullR < minX ||
        n.x - cullR > maxX ||
        n.y + cullR < minY ||
        n.y - cullR > maxY
      ) {
        continue;
      }

      const isHollow = !!n.hollow;
      const isDashed = n.isRogue ? true : !!n.dashed;
      const fillColor = n.fillColor !== undefined ? n.fillColor : n.color;
      const hasFill = !isHollow && !!fillColor && fillColor !== transparentColor;
      const strokeColor = n.strokeColor || n.color || "#000";
      const fillAlpha = hasFill && n.isRogue ? rogueOpacity : 1.0;

      const key = `${isDiamond ? "d" : "c"}|${isHollow ? 1 : 0}|${isDashed ? 1 : 0}|${hasFill ? fillColor : ""}|${fillAlpha}|${strokeColor}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          isDiamond,
          isHollow,
          isDashed,
          hasFill,
          fillColor,
          fillAlpha,
          strokeColor,
          items: [],
        };
        buckets.set(key, bucket);
      }
      bucket.items.push(n.x, n.y, baseR);
    }

    let currentDashed = false;
    ctx.setLineDash([]);
    const NODE_PATH_CHUNK = 500;

    buckets.forEach((b) => {
      if (b.isDashed !== currentDashed) {
        ctx.setLineDash(b.isDashed ? dashPattern : []);
        currentDashed = b.isDashed;
      }

      ctx.lineWidth = (b.isHollow || b.isDashed ? 1.6 : 1) * invK;
      ctx.strokeStyle = b.strokeColor;
      if (b.hasFill) ctx.fillStyle = b.fillColor;

      const items = b.items;
      const chunkFloats = NODE_PATH_CHUNK * 3;
      for (let start = 0; start < items.length; start += chunkFloats) {
        const end = Math.min(items.length, start + chunkFloats);
        ctx.beginPath();
        if (b.isDiamond) {
          for (let i = start; i < end; i += 3) {
            const x = items[i];
            const y = items[i + 1];
            const r = items[i + 2] * 1.2;
            ctx.moveTo(x, y - r);
            ctx.lineTo(x + r, y);
            ctx.lineTo(x, y + r);
            ctx.lineTo(x - r, y);
            ctx.closePath();
          }
        } else {
          for (let i = start; i < end; i += 3) {
            const x = items[i];
            const y = items[i + 1];
            const r = items[i + 2];
            ctx.moveTo(x + r, y);
            ctx.arc(x, y, r, 0, TWO_PI);
          }
        }

        if (b.hasFill) {
          ctx.globalAlpha = b.fillAlpha;
          ctx.fill();
          ctx.globalAlpha = 1.0;
        }
        ctx.stroke();
      }
    });

    if (currentDashed) {
      ctx.setLineDash([]);
    }
    ctx.globalAlpha = 1.0;
  };

  drawNodePass(false);
  drawNodePass(true);

  ctx.restore();
};

/**
 * Positions rogue nodes that do not already have a precomputed graph layout coordinate
 * into compact concentric peripheral rings around the connected graph so they remain
 * cleanly visible and never overwrite precomputed coordinates of Z-Score-disconnected nodes.
 */
window.positionUnplacedRogueNodes = function () {
  const w = typeof width !== "undefined" ? width : window.innerWidth || 1000;
  const h = typeof height !== "undefined" ? height : window.innerHeight || 1000;

  const connectedNodes = [];
  const rogueToPlace = [];

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n || n.isDummy || String(n.id).startsWith("__dummy")) continue;
    if (!n.isRogue) {
      if (n.x != null && n.y != null) connectedNodes.push(n);
    } else if (!n._hasLayoutPos || n.x == null || n.y == null) {
      rogueToPlace.push(n);
    }
  }

  if (rogueToPlace.length === 0) return;

  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (let i = 0; i < connectedNodes.length; i++) {
    const n = connectedNodes[i];
    if (n.x < minX) minX = n.x;
    if (n.x > maxX) maxX = n.x;
    if (n.y < minY) minY = n.y;
    if (n.y > maxY) maxY = n.y;
  }

  if (minX === Infinity) {
    minX = w / 2;
    maxX = w / 2;
    minY = h / 2;
    maxY = h / 2;
  }

  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const isHeavy = window.isHeavyGraph ? window.isHeavyGraph() : false;
  const padding = isHeavy ? 250 : 120;
  const baseRadius = Math.max((maxX - minX) / 2, (maxY - minY) / 2) + padding;

  // Arrange into compact concentric rings so even ~25k rogue genes form a tight halo around the graph
  const spacing = isHeavy ? 18 : 16;
  let placed = 0;
  let ringIdx = 0;

  while (placed < rogueToPlace.length) {
    const radius = baseRadius + ringIdx * spacing;
    const capacity = Math.max(8, Math.floor((2 * Math.PI * radius) / spacing));
    const countOnRing = Math.min(capacity, rogueToPlace.length - placed);
    const angleOffset = (ringIdx % 2) * (Math.PI / countOnRing);

    for (let j = 0; j < countOnRing; j++) {
      const n = rogueToPlace[placed + j];
      const angle = (j / countOnRing) * Math.PI * 2 + angleOffset;
      n.x = centerX + Math.cos(angle) * radius;
      n.y = centerY + Math.sin(angle) * radius;
      n.fx = n.x;
      n.fy = n.y;
    }

    placed += countOnRing;
    ringIdx++;
  }
};

/**
 * Finalizes post-calculation setup, positioning unplaced rogue nodes along concentric peripheral rings.
 * @param {boolean} resetParams - Whether physics parameters were reset.
 */
function finishSetup(resetParams) {
  if (typeof window.updateActiveCounts === "function") {
    window.updateActiveCounts();
  } else {
    document.getElementById("val-nodes").innerText =
      nodes.length.toLocaleString();
    document.getElementById("val-edges").innerText =
      links.length.toLocaleString();
  }

  if (resetParams && window.isHeavyGraph()) {
    document.getElementById("phys-radial").value = "0.05";
    document.getElementById("phys-repulsion").value = "50";
    document.getElementById("viz-base-size").value = "0.5";
    document.getElementById("viz-size-mult").value = "0.8";
    document.getElementById("viz-edge-width").value = "0.1";
    document.getElementById("viz-edge-alpha").value = "0.15";
  } else if (resetParams) {
    document.getElementById("phys-radial").value = "0.1";
    document.getElementById("phys-repulsion").value = "300";
    document.getElementById("viz-base-size").value = "2";
    document.getElementById("viz-size-mult").value = "2.5";
    document.getElementById("viz-edge-width").value = "0.3";
    document.getElementById("viz-edge-alpha").value = "0.5";
  }

  calculateDegrees();
  updateVisualProps();
  updatePhysicsParams();

  // Preserve computed/loaded layout coordinates on connected nodes so toggling Z-Score
  // does not relocate nodes that temporarily lose all edges onto the peripheral halo.
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n || n.isDummy || String(n.id).startsWith("__dummy")) continue;
    if (!n.isRogue && n.x != null && n.y != null) {
      n._hasLayoutPos = true;
    }
  }

  window.positionUnplacedRogueNodes();

  let dummiesAdded = false;
  if (nodes.length === 1) {
    const transColor =
      typeof CONFIG !== "undefined" && CONFIG.visuals
        ? CONFIG.visuals.colors.Transparent
        : "transparent";
    nodes.push({
      id: "__dummy1",
      isDummy: true,
      x: nodes[0].x - 150,
      y: nodes[0].y - 150,
      r: 1,
      color: transColor,
      isRogue: true,
    });
    nodes.push({
      id: "__dummy2",
      isDummy: true,
      x: nodes[0].x + 150,
      y: nodes[0].y + 150,
      r: 1,
      color: transColor,
      isRogue: true,
    });
    dummiesAdded = true;
  }

  quadtree = d3
    .quadtree()
    .x((d) => d.x)
    .y((d) => d.y)
    .addAll(nodes.filter((n) => !n.isDummy && !String(n.id).startsWith("__dummy")));

  if (typeof window.setMode === "function") window.setMode("pan");
  if (typeof window.highlightCurrentView === "function")
    window.highlightCurrentView();

  setTimeout(() => {
    if (window.autoFit) window.autoFit();
    if (dummiesAdded) {
      nodes = nodes.filter((n) => !n.isDummy && !String(n.id).startsWith("__dummy"));
      if (typeof window.rebuildInteractiveQuadtree === "function") {
        window.rebuildInteractiveQuadtree();
      } else {
        quadtree = d3
          .quadtree()
          .x((d) => d.x)
          .y((d) => d.y)
          .addAll(nodes);
      }
      if (typeof window.updateActiveCounts === "function") window.updateActiveCounts();
      if (typeof window.updateTargetCounts === "function") window.updateTargetCounts();
    }
  }, 100);
}

window.__APP_CORE__.startCalculation = startCalculation;

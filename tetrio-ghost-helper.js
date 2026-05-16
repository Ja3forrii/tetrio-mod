// ==UserScript==
// @name         TETR.IO Ghost-Piece Helper (Ja3farr)
// @namespace    https://ja3farr.dev/
// @version      1.2.0
// @description  Pixel-perfect ghost overlay showing the AI's best placement for the current piece, styled to fit tetr.io. Mod made by @Ja3farr.
// @author       @Ja3farr
// @match        https://tetr.io/*
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

/**
 * TETR.IO Ghost-Piece Helper — v1.2.0 "pixel-perfect"
 *   Mod made by @Ja3farr
 *
 * What it does:
 *   Watches the tetr.io playfield + NEXT queue + HOLD slot in real time and
 *   draws a ghost piece overlay showing the best place to drop the current
 *   piece (with 1-piece lookahead). The user still does all the moving and
 *   rotating themselves — this is a visual hint only.
 *
 * v1.2.0 design notes:
 *   The original plan was to read game state directly from tetr.io's
 *   in-memory JS — but tetr.io's bundle is heavily minified and the
 *   gameplay state lives entirely inside closures. The only globals it
 *   exposes are a handful of `DEVHOOK_*` feature-toggle functions
 *   (`DEVHOOK_FAST_JOIN_ROOM`, `DEVHOOK_OPEN_DEBUG_SCOREBOARD_VIEW`, etc.)
 *   which are useless for reading the playfield. So we still derive state
 *   from canvas pixels — but everything else has been overhauled for
 *   pixel-perfect alignment and a game-native look:
 *
 *     - Sub-pixel-accurate playfield border detection (centroid weighting,
 *       float-only coordinates internally). The overlay sits exactly on the
 *       cell grid instead of drifting by a pixel or two each frame.
 *     - Game-styled ghost cells (translucent piece-colour fill, matching
 *       border, soft inset/outset shadow) that visually integrate with
 *       tetr.io's cell rendering instead of clashing.
 *     - ResizeObserver on the canvas so the overlay snaps back into
 *       alignment immediately when the window is resized.
 *     - Best-effort `tryReadGameState()` probe that future-proofs the
 *       script: the moment tetr.io (or another mod) exposes the live
 *       playfield/queue/hold on the page, we'll pick it up automatically
 *       and bypass pixel reading.
 *
 * How it works (high level):
 *   1. tetr.io renders on a WebGL canvas (#pixi) with preserveDrawingBuffer:false,
 *      so pixels are gone the moment the frame is composited. To get around
 *      this we wrap requestAnimationFrame and copy the canvas to a 2D buffer
 *      from INSIDE the rAF callback (after PIXI rendered, before browser
 *      composites + clears).
 *   2. From the captured ImageData we detect the playfield rectangle at
 *      sub-pixel precision, decode every cell into a piece colour, read the
 *      NEXT queue and HOLD slot.
 *   3. A standard four-weight Tetris heuristic (height / holes / bumpiness /
 *      lines cleared, à la Dellacherie) scores every (rotation × column) for
 *      the current piece, then for the first piece in the queue. We pick the
 *      placement that maximises score with 1-piece lookahead.
 *   4. The chosen placement is rendered as a piece-coloured ghost overlay
 *      (position:fixed divs aligned to the canvas's sub-pixel cell grid)
 *      on top of the playfield.
 *
 *   Installation:
 *     - Easiest: install in Tampermonkey / Violentmonkey. The metadata block
 *       above tells them everything (matches only tetr.io, ignores iframes,
 *       runs in the page's main world so the rAF wrap is visible to PIXI).
 *     - Manual: paste the whole file into the DevTools console while on
 *       tetr.io (Zen is easiest to test on). NOTE: tetr.io triggers an anti-
 *       devtools check if DevTools opens during gameplay — close DevTools
 *       again after pasting.
 */
(() => {
  'use strict';

  // Only run in the top frame. tetr.io embeds a bunch of ad iframes that
  // also @match https://tetr.io/* — without this guard the script would
  // run in every one of them and the console fills with redundant logs.
  // (@noframes in the metadata block handles this for userscript managers,
  // but we keep this defensive check in case the script is pasted manually
  // or injected via a method that ignores metadata.)
  try { if (window.top !== window.self) return; } catch (_) { return; }

  if (window.__JA3FARR_TETRIO_MOD__) {
    try { window.__JA3FARR_TETRIO_MOD__.destroy(); } catch (_) {}
  }
 
  // -----------------------------------------------------------------------
  //  Capture pipeline — wraps requestAnimationFrame and stores the latest
  //  pixel snapshot of #pixi on window.__ja3farrFrame.
  // -----------------------------------------------------------------------
 
  const CAPTURE_FLAG = '__ja3farr_raf_hook_v1__';
  function installCaptureHook() {
    if (window[CAPTURE_FLAG]) return;
    const origRaf = window.requestAnimationFrame.bind(window);
    window[CAPTURE_FLAG] = origRaf;
    let lastCapture = 0;
    const MIN_INTERVAL = 60; // capture at most ~16 fps (60ms apart)
 
    window.requestAnimationFrame = function (cb) {
      return origRaf((t) => {
        try { cb(t); } catch (e) { throw e; }
        // Throttle so we don't pay the getImageData cost every frame.
        if (t - lastCapture < MIN_INTERVAL) return;
        lastCapture = t;
        try {
          const c = document.getElementById('pixi');
          if (!c) return;
          const aux = window.__ja3farrAux || (window.__ja3farrAux = document.createElement('canvas'));
          if (aux.width !== c.width) aux.width = c.width;
          if (aux.height !== c.height) aux.height = c.height;
          const ctx2d = aux.getContext('2d', { willReadFrequently: true });
          ctx2d.drawImage(c, 0, 0);
          window.__ja3farrFrame = ctx2d.getImageData(0, 0, c.width, c.height);
          window.__ja3farrFrameTime = t;
        } catch (_) { /* swallow */ }
      });
    };
  }
 
  function latestFrame() {
    return window.__ja3farrFrame || null;
  }

  // -----------------------------------------------------------------------
  //  Best-effort game-state probe (forward-compat)
  //
  //  We would love to read the live playfield / current piece / queue / hold
  //  directly from tetr.io's JS state instead of decoding canvas pixels —
  //  that would be both pixel-perfect and zero-latency. Unfortunately
  //  tetr.io's bundle is heavily minified and the entire game runs inside
  //  closures: the only globals exposed on `window` (as of writing) are a
  //  handful of `DEVHOOK_*` feature-toggle functions and a few ad/analytics
  //  helpers. None expose the live game state.
  //
  //  This function probes the most plausible attachment points anyway, so
  //  that if a future tetr.io update — or a companion userscript — does
  //  expose state, we automatically prefer it over pixel reading. A "good"
  //  return is { board:[20×10 of piece|null], current:{piece,cells,rotation},
  //  queue:[5×piece|null], hold:piece|null } with the same shape that the
  //  pixel pipeline produces. Anything else returns null and we fall back.
  //
  //  If you find game state in a future build, plumb it in here and the
  //  rest of the script will use it transparently.
  // -----------------------------------------------------------------------

  // Canonical attachment paths we look at. Add more here if you find any.
  const STATE_PROBE_PATHS = [
    () => window.__JA3FARR_LIVE_STATE__,            // companion mod / test override
    () => window.tetraStandard && window.tetraStandard.engine,
    () => window.client && window.client.classic,
    () => window.Game && window.Game.state,
    () => window.gameState,
    () => window.__INTERNAL_GAME_STATE__,
  ];

  // Shape-validate a candidate state object. We accept anything that looks
  // like { board, current, queue, hold } even if extra fields are present.
  function looksLikeGameState(s) {
    if (!s || typeof s !== 'object') return false;
    if (!Array.isArray(s.board) || s.board.length !== 20) return false;
    for (const row of s.board) {
      if (!Array.isArray(row) || row.length !== 10) return false;
    }
    if (!Array.isArray(s.queue)) return false;
    return true;
  }

  function tryReadGameState() {
    for (const get of STATE_PROBE_PATHS) {
      let s = null;
      try { s = get(); } catch (_) {}
      if (looksLikeGameState(s)) return s;
    }
    return null;
  }

  // -----------------------------------------------------------------------
  //  Pixel utilities + colour classifier
  // -----------------------------------------------------------------------
 
  function pxAt(img, x, y) {
    const W = img.width;
    const i = (y * W + x) * 4;
    const d = img.data;
    return [d[i], d[i + 1], d[i + 2], d[i + 3]];
  }
 
  // -----------------------------------------------------------------------
  //  Piece classifier — HUE based
  //
  //  Every tetromino has a UNIQUE vibrant hue in the default tetr.io skin.
  //  RGB Euclidean distance is unreliable: the cell highlight bevel pushes
  //  the centre-pixel brightness up while the edges shade darker, and any
  //  custom skin tints can shift the channel values significantly. Hue,
  //  however, is invariant to brightness changes and rotates only slightly
  //  with skin tints, so hue-distance is a much more stable classifier
  //  (provided the pixel is vibrant enough — saturation > 0.30, value > 0.18).
  // -----------------------------------------------------------------------

  const PIECES = ['I', 'O', 'T', 'S', 'Z', 'J', 'L'];

  // Reference RGBs (kept for back-compat / external probes).
  const PIECE_COLORS = {
    I: [64, 207, 224],   // cyan
    O: [232, 200, 64],   // yellow
    T: [200, 100, 200],  // pink/magenta
    S: [120, 207, 90],   // green
    Z: [220, 70, 90],    // red
    J: [70, 110, 220],   // blue
    L: [220, 130, 50],   // orange
  };
  // Hue of each piece in degrees (0..360), derived from the canonical RGBs.
  const PIECE_HUE = {
    I: 186,   // cyan
    O:  49,   // yellow
    T: 300,   // pink/magenta
    S: 105,   // green
    Z: 352,   // red
    J: 224,   // blue
    L:  28,   // orange
  };
  const PIECE_LIST = Object.keys(PIECE_COLORS);

  // RGB (0..255) -> HSV (h in 0..360, s/v in 0..1).
  function rgbToHsv(r, g, b) {
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const d = max - min;
    let h;
    if (d === 0) h = 0;
    else if (max === r) h = (((g - b) / d) + 6) % 6;
    else if (max === g) h = ((b - r) / d) + 2;
    else h = ((r - g) / d) + 4;
    return [h * 60, max === 0 ? 0 : d / max, max / 255];
  }

  // Shortest distance between two hues, accounting for the 360-degree wrap.
  function hueDist(a, b) {
    const d = Math.abs(a - b);
    return d > 180 ? 360 - d : d;
  }

  // Backwards-compat helper used by older diagnostic probes.
  function colourDistance(a, b) {
    const dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
    return dr * dr + dg * dg + db * db;
  }

  // Returns one of PIECE_LIST or null if the pixel doesn't look like a piece.
  // The 38-degree tolerance is intentionally generous: tetr.io can be
  // played with custom skins that shift piece hues by 20-30 degrees from
  // the defaults (e.g., a mint-coloured I piece at hue 158 instead of
  // 186, or a violet J piece at hue 250 instead of 224). A tighter
  // threshold rejects those.
  function classifyColour(rgb) {
    const [r, g, b] = rgb;
    const [h, s, v] = rgbToHsv(r, g, b);
    // Empty playfield cells: dark (low V) and/or desaturated (low S).
    if (v < 0.20 || s < 0.32) return null;
    let bestP = null, bestD = Infinity;
    for (const p of PIECE_LIST) {
      const d = hueDist(h, PIECE_HUE[p]);
      if (d < bestD) { bestD = d; bestP = p; }
    }
    return bestD < 38 ? bestP : null;
  }

  // Median of a numeric array (returns a single channel value).
  function _median(arr) {
    const a = arr.slice().sort((x, y) => x - y);
    return a[a.length >> 1];
  }

  // Sample a square `size`×`size` patch centred on (cx, cy) and return the
  // per-channel median R, G, B. The median (not mean) makes the result
  // robust to outliers like the cell highlight bevel, grid-line antialiasing,
  // and shine details — those affect a minority of pixels but skew the mean.
  function sampleMedianPatch(img, cx, cy, size) {
    const half = size >> 1;
    const W = img.width, H = img.height, data = img.data;
    const rs = [], gs = [], bs = [];
    for (let dy = -half; dy <= half; dy++) {
      const yy = cy + dy;
      if (yy < 0 || yy >= H) continue;
      for (let dx = -half; dx <= half; dx++) {
        const xx = cx + dx;
        if (xx < 0 || xx >= W) continue;
        const i = (yy * W + xx) * 4;
        rs.push(data[i]);
        gs.push(data[i + 1]);
        bs.push(data[i + 2]);
      }
    }
    if (!rs.length) return [0, 0, 0];
    return [_median(rs), _median(gs), _median(bs)];
  }
 
  // -----------------------------------------------------------------------
  //  Playfield detection (sub-pixel accurate)
  //
  //  Strategy: tetr.io draws a thin white outline around the playfield,
  //  HOLD, and NEXT panels. The playfield outline is the TALLEST vertical
  //  white line on the canvas (~20 cells tall). NEXT is shorter (~15 cells),
  //  HOLD is short (~3 cells), and the rest of the scene is forest/lake
  //  scenery with no long white verticals. So we find columns whose longest
  //  consecutive run of bright (near-white) pixels is close to the maximum,
  //  cluster those columns, and take the two leftmost clusters as the
  //  playfield's left and right edges.
  //
  //  v1.2.0 sub-pixel refinement:
  //    The white border is 2–3 pixels wide and anti-aliased on the inside
  //    edge. Snapping the edge to the integer column where bright pixels
  //    first appear leaves us ~0.5–1px off the true cell-grid origin,
  //    which then drifts the overlay by the same amount every frame. We
  //    fix this by:
  //      1. Computing a brightness-weighted centroid x for each border
  //         cluster (sub-pixel x).
  //      2. Computing a centroid y for the top + bottom edges by scanning
  //         the rows just inside the detected band for the brightness
  //         peak (sub-pixel y).
  //      3. Keeping x, y, cellSize as floats — never rounding until the
  //         render layer translates to CSS pixels.
  //    The renderer rounds *once* at the end, so the overlay can drift by
  //    at most 0.5 device pixels — visually indistinguishable from being
  //    exactly on the grid.
  // -----------------------------------------------------------------------
 
  function isBrightPx(r, g, b) {
    return r > 200 && g > 200 && b > 200 &&
           Math.abs(r - g) < 30 && Math.abs(g - b) < 30 && Math.abs(r - b) < 30;
  }

  // Per-pixel "border-ness" in [0..1]: 1 = perfectly bright white, 0 = no
  // contribution. We use a smooth ramp instead of a hard threshold so the
  // anti-aliased pixels at the edge of the border actually weight in to
  // the centroid (giving us sub-pixel accuracy).
  function brightWeight(r, g, b) {
    const lum = (r + g + b) / 3;
    if (lum < 160) return 0;
    const sat = Math.max(Math.abs(r - g), Math.abs(g - b), Math.abs(r - b));
    if (sat > 40) return 0; // coloured pixel — not part of a white border
    // Smooth ramp 160..240 -> 0..1.
    return Math.min(1, (lum - 160) / 80);
  }

  // Weighted centroid of x positions weighted by `weights[x]`. Returns a
  // sub-pixel x. Returns NaN if total weight is zero.
  function centroid(xs, weights) {
    let sumW = 0, sumX = 0;
    for (let i = 0; i < xs.length; i++) {
      const w = weights[i];
      sumW += w;
      sumX += w * xs[i];
    }
    return sumW > 0 ? sumX / sumW : NaN;
  }

  function findPlayfield(img) {
    const W = img.width, H = img.height, data = img.data;
    // For each column, find the longest consecutive run of bright pixels
    // and the y where that run starts.
    const colRun = new Int32Array(W);
    const colStart = new Int32Array(W);
    for (let x = 0; x < W; x++) {
      let best = 0, bestStart = 0, cur = 0, curStart = -1;
      for (let y = 0; y < H; y++) {
        const i = (y * W + x) * 4;
        if (isBrightPx(data[i], data[i + 1], data[i + 2])) {
          if (curStart < 0) curStart = y;
          cur++;
          if (cur > best) { best = cur; bestStart = curStart; }
        } else {
          cur = 0;
          curStart = -1;
        }
      }
      colRun[x] = best;
      colStart[x] = bestStart;
    }
    // Find the global maximum run length.
    let maxRun = 0;
    for (let x = 0; x < W; x++) if (colRun[x] > maxRun) maxRun = colRun[x];
    if (maxRun < 80) return null; // playfield is at least ~80px tall
    // Collect all columns whose run is within 90% of the max (playfield height).
    const thresh = maxRun * 0.9;
    const tall = [];
    for (let x = 0; x < W; x++) if (colRun[x] >= thresh) tall.push(x);
    if (tall.length < 2) return null;
    // Cluster consecutive columns (adjacent x values belong to the same edge).
    const clusters = [];
    let cur = [tall[0]];
    for (let i = 1; i < tall.length; i++) {
      if (tall[i] - tall[i - 1] <= 4) cur.push(tall[i]);
      else { clusters.push(cur); cur = [tall[i]]; }
    }
    clusters.push(cur);
    // We expect at least 2 clusters: playfield-left, playfield-right (and
    // optionally NEXT-left further to the right). Take the two LEFTMOST.
    if (clusters.length < 2) return null;
    const leftC = clusters[0];
    const rightC = clusters[1];

    // Compute a sub-pixel x for each border cluster. We sweep a few extra
    // columns on either side of the integer cluster bounds and use
    // brightness-weighted centroids on the middle row of the border to
    // get true sub-pixel positions.
    const yMid = colStart[leftC[Math.floor(leftC.length / 2)]] + (maxRun >> 1);
    function subPixelX(cluster) {
      const lo = Math.max(0, cluster[0] - 2);
      const hi = Math.min(W - 1, cluster[cluster.length - 1] + 2);
      const xs = [];
      const ws = [];
      for (let x = lo; x <= hi; x++) {
        const i = (yMid * W + x) * 4;
        xs.push(x + 0.5); // pixel centre
        ws.push(brightWeight(data[i], data[i + 1], data[i + 2]));
      }
      const c = centroid(xs, ws);
      // Fall back to integer mid if centroid is degenerate.
      return Number.isFinite(c) ? c : (cluster[0] + cluster[cluster.length - 1]) / 2 + 0.5;
    }

    const xLeftCenter = subPixelX(leftC);
    const xRightCenter = subPixelX(rightC);

    // Inside edges of the border lines (we want the cell grid, which sits
    // just inside the border). Border line is ~1.0–1.5 px wide on the
    // inside; nudge inwards from the line's centre by 0.5 of typical
    // half-width plus a 0.5 pixel anti-aliasing margin.
    const borderHalfWidth = Math.max(0.5, (leftC.length + rightC.length) / 4);
    const xL = xLeftCenter + borderHalfWidth;
    const xR = xRightCenter - borderHalfWidth;

    // Sub-pixel y for the top + bottom edges: scan the rows just inside
    // the detected band for the brightness peak in the centre column.
    const xMidCanvas = Math.round((xLeftCenter + xRightCenter) / 2);
    function subPixelEdgeY(yCenter, halfWindow) {
      const lo = Math.max(0, Math.floor(yCenter - halfWindow));
      const hi = Math.min(H - 1, Math.ceil(yCenter + halfWindow));
      const ys = [];
      const ws = [];
      for (let y = lo; y <= hi; y++) {
        // Sample across the horizontal border of the playfield: average
        // weights across a few columns inside the box for stability.
        let w = 0, n = 0;
        for (let xs = -3; xs <= 3; xs++) {
          const x = xMidCanvas + xs;
          if (x < 0 || x >= W) continue;
          const i = (y * W + x) * 4;
          w += brightWeight(data[i], data[i + 1], data[i + 2]);
          n++;
        }
        ys.push(y + 0.5);
        ws.push(n ? w / n : 0);
      }
      const c = centroid(ys, ws);
      return Number.isFinite(c) ? c : yCenter;
    }

    // Integer-coord starting hints from the column scan.
    const yTopHint = colStart[leftC[leftC.length - 1]];
    const yBotHint = yTopHint + maxRun;
    const yTopCenter = subPixelEdgeY(yTopHint, 4);
    const yBotCenter = subPixelEdgeY(yBotHint, 4);
    const yT = yTopCenter + borderHalfWidth;
    const yB = yBotCenter - borderHalfWidth;

    const wInner = xR - xL;
    const hInner = yB - yT;
    if (wInner < 60 || hInner < 120) return null;
    // Sanity: playfield aspect should be roughly 1:2 (10 cells × 20 cells).
    if (hInner / wInner < 1.5 || hInner / wInner > 2.5) return null;

    // Derive cellSize from the bigger dimension (h has more cells, less
    // relative noise). Then re-fit a perfect 10×20 grid centred on the
    // detected centre.
    const cellByH = hInner / 20;
    const cellByW = wInner / 10;
    const cellSize = (cellByH * 2 + cellByW) / 3; // weight h-derived more

    const pfW = cellSize * 10;
    const pfH = cellSize * 20;
    const cx = (xL + xR) / 2;
    const cy = (yT + yB) / 2;

    return {
      // Sub-pixel float coords. Renderers must use these as-is and round
      // only at the final pixel translation step.
      x: cx - pfW / 2,
      y: cy - pfH / 2,
      w: pfW,
      h: pfH,
      cellSize,
    };
  }
 
  // Back-compat alias for external callers (debug tools poke this).
  const findRectByDensity = findPlayfield;
 
  // -----------------------------------------------------------------------
  //  Cell decoding
  // -----------------------------------------------------------------------
 
  function readPlayfield(img, pf) {
    const cs = pf.cellSize;
    // Sample a square patch ~20% of the cell area, centred on the cell. That
    // dodges the highlight bevel on the cell border and the grid-line
    // antialiasing on the cell edges. Patch size must be odd so it has a
    // well-defined centre.
    let patch = Math.max(3, Math.round(cs * 0.22));
    if ((patch & 1) === 0) patch++;
    const grid = [];
    for (let r = 0; r < 20; r++) {
      const row = new Array(10);
      for (let c = 0; c < 10; c++) {
        const cx = (pf.x + (c + 0.5) * cs) | 0;
        const cy = (pf.y + (r + 0.5) * cs) | 0;
        row[c] = classifyColour(sampleMedianPatch(img, cx, cy, patch));
      }
      grid.push(row);
    }
    return grid;
  }
 
  // -----------------------------------------------------------------------
  //  Current-piece detection
  //
  //  The current (falling) piece is rendered slightly brighter than locked
  //  cells in tetr.io — but the simplest robust approach is:
  //   - Find the TOP-most filled cells in the playfield (rows 0..4).
  //   - If there are exactly 4 connected cells of the same colour with a
  //     contiguous (mostly-empty) row directly above them, treat that as the
  //     current piece. We use shape-matching to determine the piece type and
  //     orientation.
  // -----------------------------------------------------------------------
 
  const PIECE_SHAPES = {
    // Each entry: list of rotations; each rotation is a list of [r,c] offsets
    // relative to the piece's bounding box (top-left).
    I: [
      [[1,0],[1,1],[1,2],[1,3]], // horizontal
      [[0,2],[1,2],[2,2],[3,2]], // vertical
      [[2,0],[2,1],[2,2],[2,3]], // horizontal (alt)
      [[0,1],[1,1],[2,1],[3,1]], // vertical (alt)
    ],
    O: [
      [[0,1],[0,2],[1,1],[1,2]],
    ],
    T: [
      [[0,1],[1,0],[1,1],[1,2]],
      [[0,1],[1,1],[1,2],[2,1]],
      [[1,0],[1,1],[1,2],[2,1]],
      [[0,1],[1,0],[1,1],[2,1]],
    ],
    S: [
      [[0,1],[0,2],[1,0],[1,1]],
      [[0,1],[1,1],[1,2],[2,2]],
      [[1,1],[1,2],[2,0],[2,1]],
      [[0,0],[1,0],[1,1],[2,1]],
    ],
    Z: [
      [[0,0],[0,1],[1,1],[1,2]],
      [[0,2],[1,1],[1,2],[2,1]],
      [[1,0],[1,1],[2,1],[2,2]],
      [[0,1],[1,0],[1,1],[2,0]],
    ],
    J: [
      [[0,0],[1,0],[1,1],[1,2]],
      [[0,1],[0,2],[1,1],[2,1]],
      [[1,0],[1,1],[1,2],[2,2]],
      [[0,1],[1,1],[2,0],[2,1]],
    ],
    L: [
      [[0,2],[1,0],[1,1],[1,2]],
      [[0,1],[1,1],[2,1],[2,2]],
      [[1,0],[1,1],[1,2],[2,0]],
      [[0,0],[0,1],[1,1],[2,1]],
    ],
  };
 
  // Returns { piece, cells, rotation } where cells is [[r,c],...] in absolute
  // playfield coords, or null if no current piece can be detected.
  //
  // Strategy: scan the WHOLE playfield top-to-bottom for 4-cell tetromino-
  // shaped blobs. The current (falling) piece is the topmost such blob that
  // has no piece cells directly above any of its cells — i.e., nothing is
  // stacked on top of it. Locked pieces deeper in the stack have other
  // locked cells above them, so they're filtered out.
  function findCurrentPiece(grid) {
    const visited = Array.from({ length: 20 }, () => new Array(10).fill(false));
    const candidates = [];
    for (let r = 0; r < 20; r++) {
      for (let c = 0; c < 10; c++) {
        if (visited[r][c]) continue;
        const colour = grid[r][c];
        if (!colour) continue;
        // BFS the connected blob (4-connectivity) of the same colour
        const blob = [];
        const stack = [[r, c]];
        while (stack.length) {
          const [cr, cc] = stack.pop();
          if (cr < 0 || cr >= 20 || cc < 0 || cc >= 10) continue;
          if (visited[cr][cc]) continue;
          if (grid[cr][cc] !== colour) continue;
          visited[cr][cc] = true;
          blob.push([cr, cc]);
          stack.push([cr + 1, cc], [cr - 1, cc], [cr, cc + 1], [cr, cc - 1]);
        }
        if (blob.length !== 4) continue;
        // Validate shape matches one of PIECE_SHAPES[colour] orientations.
        const minR = Math.min(...blob.map(b => b[0]));
        const minC = Math.min(...blob.map(b => b[1]));
        const norm = blob.map(([rr, cc]) => [rr - minR, cc - minC])
                         .sort(([a, b], [d, e]) => a - d || b - e);
        const shapeKey = JSON.stringify(norm);
        const rotations = PIECE_SHAPES[colour] || [];
        let rotation = -1;
        for (let i = 0; i < rotations.length; i++) {
          const rotNorm = rotations[i].slice().sort(([a, b], [d, e]) => a - d || b - e);
          if (JSON.stringify(rotNorm) === shapeKey) { rotation = i; break; }
        }
        if (rotation < 0) continue; // wrong shape -> not a valid tetromino
        // The falling piece has empty cells directly above EVERY one of its
        // cells (no other piece is stacked on top of it). For each column the
        // piece occupies, check that the row above the highest cell in that
        // column is empty (or outside the board).
        const colTop = {};
        for (const [rr, cc] of blob) {
          if (colTop[cc] === undefined || rr < colTop[cc]) colTop[cc] = rr;
        }
        let canBeFalling = true;
        for (const ccStr of Object.keys(colTop)) {
          const cc = +ccStr;
          const rr = colTop[cc];
          if (rr > 0 && grid[rr - 1][cc]) { canBeFalling = false; break; }
        }
        if (!canBeFalling) continue;
        candidates.push({ piece: colour, cells: blob, rotation, originR: minR, originC: minC });
      }
    }
    if (!candidates.length) return null;
    // Topmost candidate wins (smallest originR). Tiebreak: leftmost.
    candidates.sort((a, b) => a.originR - b.originR || a.originC - b.originC);
    return candidates[0];
  }
 
  // -----------------------------------------------------------------------
  //  NEXT queue + HOLD slot
  //
  //  In the tetr.io UI, NEXT shows up to 5 upcoming pieces stacked vertically
  //  in a panel to the right of the playfield; HOLD shows a single piece in
  //  a panel to the left. Their positions are reliably proportional to the
  //  playfield position + cell size.
  // -----------------------------------------------------------------------
 
  // Multi-point voting classifier for a rectangular region (a NEXT slot or
  // the HOLD slot). 49 sample sites in a 7x7 grid, each site is a small
  // median patch classified by hue. The winning piece is the one with the
  // most votes; we require at least 35% consensus and >=4 votes to commit
  // (otherwise the slot is too ambiguous and we return null — temporal
  // smoothing in the caller will hold the previous value instead of
  // flickering).
  function dominantColour(img, x, y, w, h) {
    const counts = {};
    let total = 0;
    const COLS = 7, ROWS = 7;
    const stepX = w / (COLS + 1);
    const stepY = h / (ROWS + 1);
    let patch = Math.max(3, Math.round(Math.min(stepX, stepY) * 0.5));
    if ((patch & 1) === 0) patch++;
    for (let ry = 1; ry <= ROWS; ry++) {
      for (let rx = 1; rx <= COLS; rx++) {
        const sx = Math.round(x + rx * stepX);
        const sy = Math.round(y + ry * stepY);
        const cls = classifyColour(sampleMedianPatch(img, sx, sy, patch));
        if (cls) {
          counts[cls] = (counts[cls] || 0) + 1;
          total++;
        }
      }
    }
    if (!total) return null;
    let best = null, bestN = 0;
    for (const k of Object.keys(counts)) if (counts[k] > bestN) { best = k; bestN = counts[k]; }
    if (bestN < 4 || bestN / Math.max(1, total) < 0.35) return null;
    return best;
  }
 
  // Read the NEXT queue by scanning the panel area and detecting horizontal
  // bands of pixels that share a piece colour. This is much more robust than
  // hard-coded slot rectangles: it adapts to any panel layout, any piece-cell
  // size, and any custom skin so long as the pieces remain visually distinct.
  //
  // Algorithm:
  //   1. For each row y in the panel rectangle, vote on the dominant piece
  //      colour across all x columns of the row.
  //   2. Group consecutive rows that share the same dominant piece (allowing
  //      small null gaps within a band) into "bands". Each band ~= one piece.
  //   3. Sort bands top-to-bottom and return the first 5.
  // Locate the NEXT panel's left and right edges dynamically by scanning
  // for two tall white vertical lines to the right of the playfield. This
  // makes the queue reader robust to custom skins where the panel sits at
  // a different offset, and prevents the scan from bleeding into the
  // wallpaper / scenery (which can be brightly coloured autumn foliage,
  // sky, etc., and would otherwise be misclassified as L/O/Z pieces).
  function findNextPanelBounds(img, pf) {
    const W = img.width, H = img.height, data = img.data;
    const cs = pf.cellSize;
    // Sweep x from just right of the playfield's right border out to
    // ~7 cells away. For each column count bright (near-white) pixels
    // within the panel's vertical extent.
    const yT = Math.max(0, Math.round(pf.y));
    const yB = Math.min(H - 1, Math.round(pf.y + cs * 18));
    const sweepStart = Math.round(pf.x + pf.w + cs * 0.2);
    const sweepEnd = Math.min(W - 1, Math.round(pf.x + pf.w + cs * 8));
    const brightCount = new Int32Array(sweepEnd - sweepStart + 1);
    for (let x = sweepStart; x <= sweepEnd; x++) {
      let n = 0;
      for (let y = yT; y <= yB; y++) {
        const i = (y * W + x) * 4;
        if (isBrightPx(data[i], data[i + 1], data[i + 2])) n++;
      }
      brightCount[x - sweepStart] = n;
    }
    // A panel border column has many bright pixels (~the panel height).
    // We need to find the LEFT and RIGHT borders. Use peaks above 30% of
    // the panel height and group consecutive bright columns into clusters.
    const minHits = Math.max(15, Math.round((yB - yT) * 0.25));
    const tall = [];
    for (let i = 0; i < brightCount.length; i++) {
      if (brightCount[i] >= minHits) tall.push(sweepStart + i);
    }
    if (tall.length < 2) return null;
    const clusters = [];
    let cur = [tall[0]];
    for (let i = 1; i < tall.length; i++) {
      if (tall[i] - tall[i - 1] <= 3) cur.push(tall[i]);
      else { clusters.push(cur); cur = [tall[i]]; }
    }
    clusters.push(cur);
    if (clusters.length < 2) return null;
    // Leftmost = NEXT panel's left border. Rightmost cluster within ~6 cells
    // of it is the right border (the next cluster after that would be a
    // different panel like leaderboard / ads / scenery).
    const left = clusters[0];
    let right = null;
    const lx = left[left.length - 1];
    for (let k = 1; k < clusters.length; k++) {
      const rx = clusters[k][0];
      if (rx - lx >= cs * 2 && rx - lx <= cs * 7) { right = clusters[k]; break; }
    }
    if (!right) return null;
    // Inside edges (one pixel inside the border to skip the border itself).
    return { xL: lx + 2, xR: right[0] - 2 };
  }

  function readNextQueue(img, pf) {
    const cs = pf.cellSize;
    // Prefer dynamically-located panel bounds (works with custom skins,
    // doesn't bleed into scenery). Fall back to a tighter heuristic if
    // the panel can't be located, since the OLD generous range was
    // catching wallpaper pixels and misclassifying foliage as L pieces.
    const bounds = findNextPanelBounds(img, pf);
    const xL = bounds ? bounds.xL : Math.round(pf.x + pf.w + cs * 1.3);
    const xR = bounds ? bounds.xR : Math.min(img.width - 1, Math.round(pf.x + pf.w + cs * 5.2));
    const yTop = Math.round(pf.y);
    const yBot = Math.min(img.height - 1, Math.round(pf.y + cs * 18));

    const yPiece = new Array(yBot - yTop).fill(null);
    const data = img.data, W = img.width;
    for (let y = yTop; y < yBot; y++) {
      const counts = {};
      let total = 0;
      for (let x = xL; x < xR; x += 3) {
        const i = (y * W + x) * 4;
        const cls = classifyColour([data[i], data[i + 1], data[i + 2]]);
        if (cls) { counts[cls] = (counts[cls] || 0) + 1; total++; }
      }
      if (total < 4) continue;
      let best = null, bestN = 0;
      for (const k of Object.keys(counts)) if (counts[k] > bestN) { best = k; bestN = counts[k]; }
      // Require majority of non-null votes go to one piece so anti-aliased
      // edges (which can drift through several hues) don't create false bands.
      if (bestN / total >= 0.55) yPiece[y - yTop] = best;
    }

    const minHeight = Math.max(8, Math.round(cs * 0.7));
    const gapAllowed = Math.round(cs * 0.5);
    const bands = [];
    let i = 0;
    while (i < yPiece.length) {
      if (!yPiece[i]) { i++; continue; }
      const piece = yPiece[i];
      let j = i, lastSame = i;
      while (j < yPiece.length && (yPiece[j] === piece || (yPiece[j] === null && j - lastSame <= gapAllowed))) {
        if (yPiece[j] === piece) lastSame = j;
        j++;
      }
      if (lastSame - i + 1 >= minHeight) {
        bands.push({ piece, yStart: i + yTop, yEnd: lastSame + yTop });
      }
      i = lastSame + 1;
    }
    bands.sort((a, b) => a.yStart - b.yStart);
    const queue = [null, null, null, null, null];
    for (let k = 0; k < 5 && k < bands.length; k++) queue[k] = bands[k].piece;
    return queue;
  }

  // Mirror of findNextPanelBounds but to the LEFT of the playfield, used
  // for the HOLD slot. Same algorithm: find two bright vertical bands.
  function findHoldPanelBounds(img, pf) {
    const W = img.width, H = img.height, data = img.data;
    const cs = pf.cellSize;
    const yT = Math.max(0, Math.round(pf.y));
    const yB = Math.min(H - 1, Math.round(pf.y + cs * 5));
    const sweepStart = Math.max(0, Math.round(pf.x - cs * 8));
    const sweepEnd = Math.round(pf.x - cs * 0.2);
    if (sweepEnd <= sweepStart) return null;
    const brightCount = new Int32Array(sweepEnd - sweepStart + 1);
    for (let x = sweepStart; x <= sweepEnd; x++) {
      let n = 0;
      for (let y = yT; y <= yB; y++) {
        const i = (y * W + x) * 4;
        if (isBrightPx(data[i], data[i + 1], data[i + 2])) n++;
      }
      brightCount[x - sweepStart] = n;
    }
    const minHits = Math.max(8, Math.round((yB - yT) * 0.25));
    const tall = [];
    for (let i = 0; i < brightCount.length; i++) {
      if (brightCount[i] >= minHits) tall.push(sweepStart + i);
    }
    if (tall.length < 2) return null;
    const clusters = [];
    let cur = [tall[0]];
    for (let i = 1; i < tall.length; i++) {
      if (tall[i] - tall[i - 1] <= 3) cur.push(tall[i]);
      else { clusters.push(cur); cur = [tall[i]]; }
    }
    clusters.push(cur);
    if (clusters.length < 2) return null;
    // Rightmost cluster = panel's right border (the one closest to the
    // playfield); look back for the matching left border at distance
    // 2..7 cells.
    const right = clusters[clusters.length - 1];
    const rx = right[0];
    let left = null;
    for (let k = clusters.length - 2; k >= 0; k--) {
      const lx = clusters[k][clusters[k].length - 1];
      if (rx - lx >= cs * 2 && rx - lx <= cs * 7) { left = clusters[k]; break; }
    }
    if (!left) return null;
    return { xL: left[left.length - 1] + 2, xR: rx - 2 };
  }

  function readHold(img, pf) {
    const cs = pf.cellSize;
    // Try dynamic panel bounds first; fall back to a tight heuristic if
    // not located (so we don't accidentally swallow scenery to the left
    // of the playfield).
    const bounds = findHoldPanelBounds(img, pf);
    const xL = bounds ? bounds.xL : Math.max(0, Math.round(pf.x - cs * 4.8));
    const xR = bounds ? bounds.xR : Math.round(pf.x - cs * 0.8);
    const yTop = Math.round(pf.y + cs * 0.4);
    const yBot = Math.round(pf.y + cs * 4);
    return dominantColour(img, xL, yTop, xR - xL, yBot - yTop);
  }
 
  // -----------------------------------------------------------------------
  //  Tetris AI
  //
  //  We work on a compact 10x20 binary board (1 = filled, 0 = empty), and
  //  for each candidate placement: rotation r in 0..3, leftmost-column c.
  //  We hard-drop the piece, optionally clear completed lines, then score.
  //
  //  Heuristic: a = -0.51 * aggregate_height + 0.76 * lines_cleared
  //             -0.36 * holes -0.18 * bumpiness   (Pierre Dellacherie style)
  // -----------------------------------------------------------------------
 
  // Each piece described as 4 rotations, each rotation = list of [dr,dc]
  // offsets, normalised so min(dr) = min(dc) = 0.
  function normShape(shape) {
    const minR = Math.min(...shape.map(p => p[0]));
    const minC = Math.min(...shape.map(p => p[1]));
    return shape.map(([r, c]) => [r - minR, c - minC]);
  }
  const NORM_SHAPES = {};
  for (const p of PIECE_LIST) {
    NORM_SHAPES[p] = PIECE_SHAPES[p].map(normShape);
  }
 
  function shapeDims(shape) {
    let maxR = 0, maxC = 0;
    for (const [r, c] of shape) { if (r > maxR) maxR = r; if (c > maxC) maxC = c; }
    return [maxR + 1, maxC + 1];
  }
 
  function gridToBinary(grid) {
    const b = new Array(20);
    for (let r = 0; r < 20; r++) {
      b[r] = new Array(10);
      for (let c = 0; c < 10; c++) b[r][c] = grid[r][c] ? 1 : 0;
    }
    return b;
  }
 
  // Drop a piece (shape, column) on the binary board. Returns new board +
  // landingTopRow, or null if it doesn't fit.
  function dropPiece(board, shape, col) {
    const [h, w] = shapeDims(shape);
    if (col < 0 || col + w > 10) return null;
    // Find the highest row that contains a board cell in any of the piece's
    // occupied columns, accounting for the piece's profile.
    // Per-column bottom (max row) and top (min row) of the piece itself
    const colBottom = new Array(w).fill(-1);
    const colTop = new Array(w).fill(Infinity);
    for (const [r, c] of shape) {
      if (r > colBottom[c]) colBottom[c] = r;
      if (r < colTop[c]) colTop[c] = r;
    }
    // For each column, find the topmost filled row on the board (or 20 if empty).
    let landingTop = -1;
    for (let cc = 0; cc < w; cc++) {
      if (colBottom[cc] < 0) continue;
      let firstFilledRow = 20;
      for (let r = 0; r < 20; r++) {
        if (board[r][col + cc]) { firstFilledRow = r; break; }
      }
      // The piece's bottom row in column `cc` must rest on top of firstFilledRow.
      const candidateTop = firstFilledRow - 1 - colBottom[cc];
      if (candidateTop > landingTop) landingTop = candidateTop;
    }
    if (landingTop < 0) {
      // Piece sticks above the board top — only valid if no overlap with row 0.
      // Adjust if needed to allow the piece to extend into negative rows; we
      // clamp at 0 and check for overlap.
      landingTop = 0;
      // Validate piece fits without overlap at row 0.
      for (const [r, c] of shape) {
        const rr = landingTop + r, cc = col + c;
        if (rr < 0) return null; // piece can't be placed (game over)
        if (rr >= 20 || cc < 0 || cc >= 10) return null;
        if (board[rr][cc]) return null;
      }
    }
    // Validate landing position
    for (const [r, c] of shape) {
      const rr = landingTop + r, cc = col + c;
      if (rr < 0 || rr >= 20 || cc < 0 || cc >= 10) return null;
      if (board[rr][cc]) return null;
    }
    // Place piece
    const nb = board.map(row => row.slice());
    for (const [r, c] of shape) nb[landingTop + r][col + c] = 1;
    return { board: nb, top: landingTop };
  }
 
  function clearLines(board) {
    const kept = [];
    let cleared = 0;
    for (let r = 0; r < 20; r++) {
      if (board[r].every(v => v === 1)) { cleared++; continue; }
      kept.push(board[r]);
    }
    while (kept.length < 20) kept.unshift(new Array(10).fill(0));
    return { board: kept, cleared };
  }
 
  function columnHeights(board) {
    const h = new Array(10).fill(0);
    for (let c = 0; c < 10; c++) {
      for (let r = 0; r < 20; r++) {
        if (board[r][c]) { h[c] = 20 - r; break; }
      }
    }
    return h;
  }
  function countHoles(board) {
    let holes = 0;
    for (let c = 0; c < 10; c++) {
      let seen = false;
      for (let r = 0; r < 20; r++) {
        if (board[r][c]) seen = true;
        else if (seen) holes++;
      }
    }
    return holes;
  }
  function bumpiness(heights) {
    let b = 0;
    for (let i = 0; i < 9; i++) b += Math.abs(heights[i] - heights[i + 1]);
    return b;
  }
  function aggregate(heights) {
    let s = 0;
    for (const h of heights) s += h;
    return s;
  }
 
  function scoreBoard(board, cleared) {
    const h = columnHeights(board);
    return (
      -0.51 * aggregate(h)
      + 0.76 * cleared * cleared  // square so multi-line clears are rewarded
      - 0.36 * countHoles(board)
      - 0.18 * bumpiness(h)
    );
  }
 
  // Returns best placement {rotation, col, score, postBoard, cleared} or null.
  function bestPlacement(board, piece) {
    const rots = NORM_SHAPES[piece];
    if (!rots) return null;
    let best = null;
    for (let r = 0; r < rots.length; r++) {
      const shape = rots[r];
      const [_h, w] = shapeDims(shape);
      for (let col = 0; col + w <= 10; col++) {
        const dropped = dropPiece(board, shape, col);
        if (!dropped) continue;
        const after = clearLines(dropped.board);
        const sc = scoreBoard(after.board, after.cleared);
        if (!best || sc > best.score) {
          best = { rotation: r, col, score: sc, top: dropped.top, postBoard: after.board, cleared: after.cleared, shape };
        }
      }
    }
    return best;
  }
 
  // Joint best placement for (curPiece, nextPiece). Returns the placement
  // of the CURRENT piece AND the corresponding best placement of the NEXT
  // piece on the resulting board — both at once. This lets the renderer
  // draw two ghosts simultaneously instead of guessing the next piece's
  // location from a separate (potentially divergent) search.
  //
  // Returns:
  //   {
  //     current: { piece, rotation, col, top, shape, cleared },
  //     next:    { piece, rotation, col, top, shape, cleared } | null,
  //     score:   combined heuristic score (current + next sub-score)
  //   }
  function bestPlacementPair(board, curPiece, nextPiece) {
    const curRots = NORM_SHAPES[curPiece];
    if (!curRots) return null;
    let best = null;
    for (let r = 0; r < curRots.length; r++) {
      const shape = curRots[r];
      const [, w] = shapeDims(shape);
      for (let col = 0; col + w <= 10; col++) {
        const dropped = dropPiece(board, shape, col);
        if (!dropped) continue;
        const after = clearLines(dropped.board);
        const curScore = scoreBoard(after.board, after.cleared);
        let nextPlacement = null;
        let combined = curScore;
        if (nextPiece && NORM_SHAPES[nextPiece]) {
          nextPlacement = bestPlacement(after.board, nextPiece);
          if (nextPlacement) combined += nextPlacement.score;
        }
        if (!best || combined > best.score) {
          best = {
            current: {
              piece: curPiece,
              rotation: r,
              col,
              top: dropped.top,
              shape,
              cleared: after.cleared,
            },
            next: nextPlacement ? {
              piece: nextPiece,
              rotation: nextPlacement.rotation,
              col: nextPlacement.col,
              top: nextPlacement.top,
              shape: nextPlacement.shape,
              cleared: nextPlacement.cleared,
            } : null,
            score: combined,
          };
        }
      }
    }
    return best;
  }

  // Back-compat shim returning the same shape as the original lookahead.
  function bestPlacementWithLookahead(board, piece, nextPiece) {
    const pair = bestPlacementPair(board, piece, nextPiece);
    if (!pair) return null;
    return {
      rotation: pair.current.rotation,
      col: pair.current.col,
      top: pair.current.top,
      shape: pair.current.shape,
      cleared: pair.current.cleared,
      score: pair.score,
    };
  }
 
  // -----------------------------------------------------------------------
  //  Ghost overlay (DOM, on top of the canvas) — v1.2.0 game-native look
  //
  //  Instead of bright rainbow squares with thick white borders (which read
  //  as "foreign UI overlay"), we render each ghost cell to mimic how
  //  tetr.io draws an in-game ghost cell:
  //    - the piece's own color, at a translucent fill (~25% alpha so cells
  //      below remain visible)
  //    - a thin solid border in the same piece color at full alpha (this
  //      is the dominant visual element — same as the game's ghost piece)
  //    - a faint inner highlight on the top-left for the bevel effect
  //    - the same border-radius (3-4% of cell width) the game uses
  //
  //  The two ghost styles are now differentiated by line style + alpha,
  //  not by color, so the piece color is preserved (matches the actual
  //  piece in HOLD/NEXT/current — visually intuitive):
  //    - current: solid border, slightly higher fill alpha (the move you
  //      should make right now)
  //    - next:    dashed border, lower fill alpha + subtle pulse (the
  //      follow-up lookahead placement)
  // -----------------------------------------------------------------------

  const OVERLAY_ID = 'ja3farr-tetrio-overlay';
  const RAINBOW_GRADIENT = 'linear-gradient(45deg, #ff3b3b, #ffb347, #ffec3b, #61ff61, #3bd1ff, #b03bff, #ff3bbf)';

  function ensureOverlay() {
    let ov = document.getElementById(OVERLAY_ID);
    if (!ov) {
      ov = document.createElement('div');
      ov.id = OVERLAY_ID;
      ov.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:99998;';
      document.body.appendChild(ov);
    }
    return ov;
  }
  function clearOverlay() {
    const ov = document.getElementById(OVERLAY_ID);
    if (ov) ov.innerHTML = '';
  }

  // Style differences between current-piece ghost and lookahead-next ghost.
  // Color is taken from the piece (PIECE_COLORS[piece]) so the overlay
  // matches the piece visible in the HOLD/NEXT slots, not a generic rainbow.
  const GHOST_STYLES = {
    current: {
      fillAlpha: 0.28,
      borderAlpha: 1.00,
      borderStyle: 'solid',
      borderWidthFrac: 0.085,  // fraction of cell size
      pulseAnim: 'ja3farrCurrentPulse 1.8s ease-in-out infinite',
      highlightAlpha: 0.35,
    },
    next: {
      fillAlpha: 0.14,
      borderAlpha: 0.75,
      borderStyle: 'dashed',
      borderWidthFrac: 0.07,
      pulseAnim: 'ja3farrNextPulse 2.4s ease-in-out infinite',
      highlightAlpha: 0.18,
    },
  };

  function rgbaCss(rgb, a) {
    return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`;
  }

  function drawOneGhost(ov, pf, rect, scaleX, scaleY, piece, shape, gridRow, gridCol, styleKey) {
    const cs = pf.cellSize;
    const st = GHOST_STYLES[styleKey];
    const color = PIECE_COLORS[piece] || [255, 255, 255];
    // Final CSS-pixel cell size (post-canvas-scaling). Rounding is deferred
    // to the very last step so sub-pixel pf coords carry all the way through.
    const pwFloat = cs * scaleX;
    const phFloat = cs * scaleY;
    // Border width: ~8% of cell size for current, ~7% for next; minimum 2px
    // so it remains visible on small canvases.
    const bw = Math.max(2, Math.round(pwFloat * st.borderWidthFrac));
    const radius = Math.max(2, Math.round(pwFloat * 0.07));
    const fill = rgbaCss(color, st.fillAlpha);
    const stroke = rgbaCss(color, st.borderAlpha);
    const hi = rgbaCss([255, 255, 255], st.highlightAlpha);
    // Outer halo only for current; subtle to keep it integrated with the
    // game's existing glow on cells.
    const haloShadow = styleKey === 'current'
      ? `0 0 ${Math.max(4, Math.round(pwFloat * 0.18))}px ${rgbaCss(color, 0.55)},`
      : '';

    for (const [dr, dc] of shape) {
      // Sub-pixel canvas coords -> CSS pixels via canvas rect + scale.
      const pxFloat = rect.left + (pf.x + (gridCol + dc) * cs) * scaleX;
      const pyFloat = rect.top + (pf.y + (gridRow + dr) * cs) * scaleY;
      const px = pxFloat.toFixed(2);
      const py = pyFloat.toFixed(2);
      const pw = pwFloat.toFixed(2);
      const ph = phFloat.toFixed(2);
      const sq = document.createElement('div');
      sq.style.cssText =
        `position:fixed;left:${px}px;top:${py}px;width:${pw}px;height:${ph}px;` +
        // Translucent piece-color fill, with a soft top-left highlight so
        // each cell has a 3D-ish bevel like the real tetr.io pieces.
        `background:linear-gradient(135deg, ${hi}, transparent 55%), ${fill};` +
        `border:${bw}px ${st.borderStyle} ${stroke};` +
        `box-sizing:border-box;` +
        `border-radius:${radius}px;` +
        `animation:${st.pulseAnim};` +
        `box-shadow:${haloShadow}inset 0 1px 0 ${rgbaCss([255,255,255], st.highlightAlpha * 0.6)};` +
        `pointer-events:none;`;
      ov.appendChild(sq);
    }
  }

  // Render any number of ghosts in one pass. `ghosts` is an array of
  // { piece, shape, row, col, style }. Overlay is cleared and rebuilt each call.
  function drawGhosts(pf, ghosts) {
    const c = document.getElementById('pixi');
    if (!c) return;
    const rect = c.getBoundingClientRect();
    const scaleX = rect.width / c.width;
    const scaleY = rect.height / c.height;
    const ov = ensureOverlay();
    ov.innerHTML = '';
    for (const g of ghosts) {
      drawOneGhost(ov, pf, rect, scaleX, scaleY, g.piece, g.shape, g.row, g.col, g.style || 'current');
    }
  }

  // Back-compat: old API takes a single ghost (assumes the piece colour was
  // already painted into the shape itself, so falls back to white).
  function drawGhost(pf, shape, gridRow, gridCol, piece) {
    drawGhosts(pf, [{ piece: piece || 'I', shape, row: gridRow, col: gridCol, style: 'current' }]);
  }
 
  // -----------------------------------------------------------------------
  //  Floating GUI (rainbow, glassmorphism, draggable) + status
  // -----------------------------------------------------------------------
 
  const PANEL_ID = 'ja3farr-tetrio-panel';
  function buildPanel() {
    const existing = document.getElementById(PANEL_ID);
    if (existing) existing.remove();
 
    const style = document.createElement('style');
    style.textContent = `
      @keyframes ja3farrRainbow {
        0%   { background-position: 0% 50%; filter: hue-rotate(0deg); }
        50%  { background-position: 100% 50%; filter: hue-rotate(180deg); }
        100% { background-position: 0% 50%; filter: hue-rotate(360deg); }
      }
      @keyframes ja3farrBorder {
        0% { background-position: 0% 50%; }
        100% { background-position: 200% 50%; }
      }
      @keyframes ja3farrCurrentPulse {
        0%, 100% { opacity: 1.00; }
        50%      { opacity: 0.78; }
      }
      @keyframes ja3farrNextPulse {
        0%, 100% { opacity: 0.65; }
        50%      { opacity: 0.95; }
      }
      #${PANEL_ID} {
        position: fixed; top: 14px; right: 14px; z-index: 99999;
        width: 280px; padding: 1px; border-radius: 16px;
        background: ${RAINBOW_GRADIENT};
        background-size: 200% 200%;
        animation: ja3farrBorder 6s linear infinite;
        font-family: ui-monospace,SFMono-Regular,Menlo,monospace; color:#eaeaea;
        box-shadow: 0 12px 40px rgba(0,0,0,.55), 0 0 22px rgba(120,160,255,.18);
        user-select: none;
      }
      #${PANEL_ID} .inner {
        background: rgba(10,12,18,0.86);
        backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
        border-radius: 15px; padding: 12px 14px 10px;
      }
      #${PANEL_ID} h2 {
        margin: 0 0 8px; font-size: 13px; letter-spacing: 1px;
        display:flex; align-items:center; gap:8px;
        cursor: move;
      }
      #${PANEL_ID} h2 .dot {
        width:10px; height:10px; border-radius:50%;
        background: ${RAINBOW_GRADIENT};
        background-size: 200% 200%;
        animation: ja3farrRainbow 3s linear infinite;
      }
      #${PANEL_ID} h2 .title {
        background: ${RAINBOW_GRADIENT};
        background-size: 200% 200%;
        animation: ja3farrRainbow 4s linear infinite;
        -webkit-background-clip: text; background-clip: text;
        color: transparent; font-weight: 700;
      }
      #${PANEL_ID} .row { display:flex; align-items:center; justify-content:space-between; font-size:11px; margin:5px 0; }
      #${PANEL_ID} .row .v { color:#9ad4ff; font-weight:600; }
      #${PANEL_ID} button {
        background: rgba(255,255,255,0.06); color:#fff; border:1px solid rgba(255,255,255,0.18);
        padding: 5px 10px; border-radius: 9px; cursor:pointer; font-size:11px;
        transition: background .15s;
      }
      #${PANEL_ID} button:hover { background: rgba(255,255,255,0.12); }
      #${PANEL_ID} button.active {
        background: ${RAINBOW_GRADIENT}; background-size: 200% 200%;
        animation: ja3farrRainbow 5s linear infinite;
        border-color: transparent; color: #111; font-weight: 700;
      }
      #${PANEL_ID} .footer { font-size:10px; color:#9aa; margin-top: 8px; text-align:center; }
      #${PANEL_ID} .footer b {
        background: ${RAINBOW_GRADIENT}; background-size: 200% 200%;
        animation: ja3farrRainbow 4s linear infinite;
        -webkit-background-clip: text; background-clip: text; color:transparent;
        font-weight: 700;
      }
      #${PANEL_ID} .controls { display:flex; gap:6px; }
      #${PANEL_ID} .pill {
        font-size: 10px; padding:1px 6px; border-radius: 999px;
        background: rgba(255,255,255,0.08); color:#cfe;
        border: 1px solid rgba(120,255,200,0.25);
      }
      #${PANEL_ID} .pill.bad { color:#fcc; border-color: rgba(255,120,120,0.3); }
    `;
    document.head.appendChild(style);
 
    const panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.innerHTML = `
      <div class="inner">
        <h2 id="${PANEL_ID}-drag">
          <span class="dot"></span>
          <span class="title">TETR.IO GHOST · v1.2.0</span>
        </h2>
        <div class="row"><span>Status</span><span class="pill" id="${PANEL_ID}-status">waiting…</span></div>
        <div class="row"><span>Playfield</span><span class="v" id="${PANEL_ID}-pf">—</span></div>
        <div class="row"><span>Current</span><span class="v" id="${PANEL_ID}-cur">—</span></div>
        <div class="row"><span>Next</span><span class="v" id="${PANEL_ID}-next">—</span></div>
        <div class="row"><span>Hold</span><span class="v" id="${PANEL_ID}-hold">—</span></div>
        <div class="row"><span>Best move</span><span class="v" id="${PANEL_ID}-best">—</span></div>
        <div class="row" style="margin-top:8px;">
          <span class="controls">
            <button id="${PANEL_ID}-toggle" class="active">Ghost ON</button>
            <button id="${PANEL_ID}-look" class="active">+1 Look</button>
          </span>
          <button id="${PANEL_ID}-close">×</button>
        </div>
        <div class="footer">Mod made by <b>@Ja3farr</b></div>
      </div>
    `;
    document.body.appendChild(panel);
 
    // Draggable
    const dragHandle = document.getElementById(`${PANEL_ID}-drag`);
    let drag = null;
    dragHandle.addEventListener('mousedown', (e) => {
      drag = { x: e.clientX, y: e.clientY, r: parseFloat(panel.style.right || '14'), t: parseFloat(panel.style.top || '14') };
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      panel.style.right = (drag.r - dx) + 'px';
      panel.style.top = (drag.t + dy) + 'px';
    });
    window.addEventListener('mouseup', () => { drag = null; });
 
    return panel;
  }
 
  // -----------------------------------------------------------------------
  //  Main tick — read latest frame, classify, render ghost
  // -----------------------------------------------------------------------
 
  const state = {
    enabled: true,
    lookahead: true,
    pf: null,
    rafHandle: 0,
    // AI memoisation: keyed by (curPiece, nextPiece, board-without-current).
    // When the user just slides the piece left/right (no lock-down) the board
    // signature is identical — so we skip the 1×900-leaf search and reuse
    // last frame's plan. Hit-rate during normal play is ~95%.
    lastSig: null,
    lastPair: null,
    // Temporal smoothing for NEXT queue + HOLD. Each slot keeps a small
    // rolling history; a new value is only committed once it appears in K
    // consecutive reads. Stops flicker when one frame's colour sample is
    // noisy (mid-piece-shuffle, anti-aliased edges, panel transitions).
    queueHistory: [[], [], [], [], []],
    holdHistory: [],
    smoothedQueue: [null, null, null, null, null],
    smoothedHold: null,
  };

  const SMOOTH_K = 5;

  // Push a new raw queue read and update each slot's smoothed value using a
  // mode-vote over the last K reads (ignoring nulls). This is much more
  // robust than "require K-in-a-row agreement":
  //   - a single null read in the middle of a stable run doesn't reset the
  //     count, so we don't lock onto stale values when raw reads flicker
  //     between piece/null due to occasional misclassifications;
  //   - when the queue genuinely changes, the mode flips after a 2-frame lag
  //     (the new value out-votes the old one within K reads).
  function smoothQueue(raw) {
    for (let i = 0; i < 5; i++) {
      const hist = state.queueHistory[i];
      hist.push(raw[i] || null);
      if (hist.length > SMOOTH_K) hist.shift();
      const counts = {};
      let nonNull = 0;
      for (const v of hist) if (v) { counts[v] = (counts[v] || 0) + 1; nonNull++; }
      if (nonNull === 0) {
        // All recent reads agree the slot is empty.
        if (hist.length >= SMOOTH_K) state.smoothedQueue[i] = null;
      } else {
        let best = null, bestN = 0;
        for (const k of Object.keys(counts)) if (counts[k] > bestN) { best = k; bestN = counts[k]; }
        state.smoothedQueue[i] = best;
      }
    }
    return state.smoothedQueue.slice();
  }

  function smoothHold(raw) {
    state.holdHistory.push(raw || null);
    if (state.holdHistory.length > SMOOTH_K) state.holdHistory.shift();
    const counts = {};
    let nonNull = 0;
    for (const v of state.holdHistory) if (v) { counts[v] = (counts[v] || 0) + 1; nonNull++; }
    if (nonNull === 0) {
      if (state.holdHistory.length >= SMOOTH_K) state.smoothedHold = null;
    } else {
      let best = null, bestN = 0;
      for (const k of Object.keys(counts)) if (counts[k] > bestN) { best = k; bestN = counts[k]; }
      state.smoothedHold = best;
    }
    return state.smoothedHold;
  }
 
  function setStatus(label, bad) {
    const el = document.getElementById(`${PANEL_ID}-status`);
    if (!el) return;
    el.textContent = label;
    el.className = 'pill' + (bad ? ' bad' : '');
  }
  function setText(id, txt) {
    const el = document.getElementById(`${PANEL_ID}-${id}`);
    if (el) el.textContent = txt;
  }
 
  function processFrame() {
    if (!state.enabled) { clearOverlay(); setStatus('off', true); return; }
    const img = latestFrame();
    if (!img) {
      // Distinguish three reasons we have no frame so the user can debug:
      //  - the WebGL canvas hasn't been created yet (game hasn't booted)
      //  - the canvas exists but the rAF wrap never ran (Tampermonkey is in
      //    isolated world, or our wrap was overwritten)
      //  - first few frames haven't been captured yet (transient)
      const c = document.getElementById('pixi');
      if (!c) { setStatus('no canvas', true); return; }
      setStatus('no frame', true);
      return;
    }
    if (state.pfDirty || !state.pf || Math.random() < 0.04) {
      // Re-detect when explicitly invalidated (canvas resize, see ResizeObserver
      // below), or occasionally as cheap insurance against subtle drift after
      // window resize or DPR change.
      const pf = findRectByDensity(img);
      if (pf) { state.pf = pf; state.pfDirty = false; }
    }
    if (!state.pf) { setStatus('no playfield', true); return; }
    // Display integer dimensions for legibility (the float precision matters
    // internally but the user only cares about the integer cell size).
    setText('pf', `${Math.round(state.pf.w)}×${Math.round(state.pf.h)} cs=${state.pf.cellSize.toFixed(1)}`);
 
    const grid = readPlayfield(img, state.pf);
    const cur = findCurrentPiece(grid);
    const queueRaw = readNextQueue(img, state.pf);
    const holdRaw = readHold(img, state.pf);
    const queue = smoothQueue(queueRaw);
    const hold = smoothHold(holdRaw);
    setText('next', queue.map(p => p || '·').join(' '));
    setText('hold', hold || '·');
 
    if (!cur) {
      setText('cur', '—');
      setText('best', '—');
      clearOverlay();
      setStatus('searching…');
      return;
    }
    setText('cur', `${cur.piece}@r=${cur.rotation}`);
 
    // Build a binary board that EXCLUDES the current piece's cells (otherwise
    // the dropPiece simulator would collide with itself).
    const board = gridToBinary(grid);
    for (const [r, c] of cur.cells) board[r][c] = 0;
 
    const nextPiece = queue.find(p => p) || null;

    // Memoisation: build a compact signature of (piece, nextPiece, board).
    // 200 chars of '0'/'1' is fast to compare and tiny to store.
    let sig = cur.piece + '|' + (state.lookahead ? (nextPiece || '·') : '·') + '|';
    for (let r = 0; r < 20; r++) sig += board[r].join('');
    let pair;
    if (state.lastSig === sig && state.lastPair) {
      pair = state.lastPair;
    } else {
      pair = bestPlacementPair(board, cur.piece, state.lookahead ? nextPiece : null);
      state.lastSig = sig;
      state.lastPair = pair;
    }
 
    if (!pair) {
      setText('best', '—');
      clearOverlay();
      setStatus('topped out', true);
      return;
    }
    const curBest = pair.current;
    const nextBest = state.lookahead ? pair.next : null;
    setText(
      'best',
      `${cur.piece}@col=${curBest.col} r=${curBest.rotation}` +
      `${curBest.cleared ? ` · ${curBest.cleared}L` : ''}` +
      `${nextBest ? `   →   ${nextBest.piece}@col=${nextBest.col}` : ''}`
    );
    setStatus('tracking');

    const ghosts = [
      { piece: cur.piece, shape: curBest.shape, row: curBest.top, col: curBest.col, style: 'current' },
    ];
    if (nextBest) {
      ghosts.push({ piece: nextBest.piece, shape: nextBest.shape, row: nextBest.top, col: nextBest.col, style: 'next' });
    }
    drawGhosts(state.pf, ghosts);
  }
 
  function tickLoop() {
    try { processFrame(); } catch (e) { /* swallow */ }
    // ~30 fps. Tight enough that piece changes are picked up within ~33ms
    // (previously ~5× slower at 90ms / ~11 fps). Memoisation in processFrame
    // keeps the actual AI cost near-zero when the board hasn't changed.
    state.rafHandle = setTimeout(tickLoop, 33);
  }
 
  // -----------------------------------------------------------------------
  //  Wire up + public API
  // -----------------------------------------------------------------------

  // The rAF wrap is safe to install immediately (just touches `window`).
  // PIXI hasn't loaded yet at @run-at document-start, so wrapping now means
  // every rAF call PIXI ever makes goes through us — that's exactly what we
  // want.
  installCaptureHook();

  // Building the panel / overlay touches document.body, which may not exist
  // yet at document-start. Wait for the DOM to be parsed.
  function whenBodyReady(cb) {
    if (document.body) { cb(); return; }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', cb, { once: true });
    } else {
      // readyState is 'interactive' or 'complete' but body somehow null —
      // fall back to a microtask poll.
      const iv = setInterval(() => {
        if (document.body) { clearInterval(iv); cb(); }
      }, 50);
    }
  }

  // Watch the canvas for size / DPR / fullscreen changes. When the canvas
  // resizes the playfield geometry shifts in canvas-pixel space, so we
  // invalidate `state.pf` and force a re-detect on the next tick. We also
  // hook `window` resize as a secondary trigger since the canvas may keep
  // its internal resolution but its CSS bounding rect can change (which
  // affects the scaleX / scaleY mapping used at render time).
  function watchCanvasGeometry() {
    let ro = null;
    function attach() {
      const c = document.getElementById('pixi');
      if (!c) { setTimeout(attach, 250); return; }
      if (ro) try { ro.disconnect(); } catch (_) {}
      if (typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(() => { state.pfDirty = true; });
        ro.observe(c);
      }
    }
    attach();
    const invalidate = () => { state.pfDirty = true; };
    window.addEventListener('resize', invalidate, { passive: true });
    document.addEventListener('fullscreenchange', invalidate, { passive: true });
    document.addEventListener('visibilitychange', invalidate, { passive: true });
  }

  whenBodyReady(() => {
    buildPanel();
    tickLoop();
    watchCanvasGeometry();

    const toggleBtn = document.getElementById(`${PANEL_ID}-toggle`);
    const lookBtn = document.getElementById(`${PANEL_ID}-look`);
    const closeBtn = document.getElementById(`${PANEL_ID}-close`);
    if (toggleBtn) toggleBtn.addEventListener('click', (e) => {
      state.enabled = !state.enabled;
      e.target.textContent = state.enabled ? 'Ghost ON' : 'Ghost OFF';
      e.target.classList.toggle('active', state.enabled);
      if (!state.enabled) clearOverlay();
    });
    if (lookBtn) lookBtn.addEventListener('click', (e) => {
      state.lookahead = !state.lookahead;
      e.target.textContent = state.lookahead ? '+1 Look' : 'No Look';
      e.target.classList.toggle('active', state.lookahead);
    });
    if (closeBtn) closeBtn.addEventListener('click', () => {
      if (window.__JA3FARR_TETRIO_MOD__) window.__JA3FARR_TETRIO_MOD__.destroy();
    });
  });

  window.__JA3FARR_TETRIO_MOD__ = {
    state,
    PIECE_COLORS,
    PIECE_HUE,
    rgbToHsv,
    classifyColour,
    latestFrame,
    findPlayfield: findRectByDensity,
    readPlayfield,
    findCurrentPiece,
    readNextQueue,
    readHold,
    bestPlacement,
    bestPlacementWithLookahead,
    bestPlacementPair,
    findNextPanelBounds,
    findHoldPanelBounds,
    drawGhosts,
    destroy() {
      clearTimeout(state.rafHandle);
      clearOverlay();
      const ov = document.getElementById(OVERLAY_ID);
      if (ov) ov.remove();
      const panel = document.getElementById(PANEL_ID);
      if (panel) panel.remove();
      delete window.__JA3FARR_TETRIO_MOD__;
    },
  };
  console.log('%c[Ja3farr] tetr.io ghost helper loaded', 'background:linear-gradient(90deg,#f33,#fb0,#0f8,#0bf,#a3f);color:#000;padding:3px 8px;border-radius:6px;font-weight:bold;');
})();


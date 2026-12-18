'use strict';

// Dual-mode module: `require()` in Node (unit tests), `window.Phedit.<name>` in
// the renderer. The renderer is loaded as classic scripts (no build step), so
// each module is an IIFE that exports to a namespace. Load order lives in
// index.html. See docs/testing.md.

(function () {
  const IS_NODE = typeof module === 'object' && module.exports;
  const deps = IS_NODE
    ? {
      constants: require('./constants'),
      textRenderer: require('./text-renderer'),
      gridSource: require('./grid-source'),
    }
    : window.Phedit;
  const { FONT_FAMILY, BASE_FONT_PX, CARET_BLINK_MS, DEBUG } = deps.constants;
  const { TextRenderer, FLOATS_PER_INSTANCE } = deps.textRenderer;
  const { GridSource } = deps.gridSource;
  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------

  /**
   * The window title follows Neovim's own `set_title`, which is the same string
   * a terminal window gets over OSC 0 - so the titlebar says what Ghostty's says.
   */
  function syncTitle(source) {
    const state = source && source.state;
    if (!state) return;
    const title = state.title || '';
    if (title && document.title !== title) document.title = title;
  }

  /** Start headless nvim and hand the renderer a remote text source. */
  async function connectNvim(renderer) {
    renderer._ensureScene();
    const L = renderer.layout;
    // Grid mode draws Neovim's own statusline and command row, so the size we
    // hand it is the whole grid; the buffer mode reserves two chrome rows.
    const cols = Math.max(1, L.grid ? L.cols : L.maxCols);
    const rows = Math.max(1, L.grid ? L.rows : L.visibleRows);

    // Neovim's grid is the only nvim path: the line renderer is for the
    // built-in editor only.
    const src = new GridSource(window.nvimApi);

    // Handlers go in before the UI attaches: nvim's first redraw (and
    // `grid_resize`) can arrive the moment `nvim_ui_attach` runs, and a message
    // sent before the page is listening is lost.

    // The main process coalesces pushes per event-loop turn, so a burst of
    // terminal output arrives as an array of patches that must be applied in
    // order.
    window.nvimApi.onGrid((payload) => {
      for (const patch of (Array.isArray(payload) ? payload : [payload])) {
        renderer.perf.pushes.grid++;
        src.applyEvents(patch);
      }
      renderer.noteChange();
      syncTitle(src);
      renderer.invalidate();
      renderer.paintNow();
    });
    window.nvimApi.onExit((reason) => {
      src.exited = true;
      src.name = `nvim: ${reason && reason.message ? reason.message : (reason || 'exited')}`;
      renderer.invalidate();
    });

    const started = await window.nvimApi.start(cols, rows);
    if (!started || !started.ok) {
      throw new Error(started && started.reason ? started.reason : 'nvim:start failed');
    }
    src.gridCols = src.gridCols || cols;
    src.gridRows = src.gridRows || rows;

    renderer.source = src;
    renderer.setGridMode(Boolean(src.state));
    syncTitle(src);
    // Grid mode is a property of the source, which is attached after the
    // renderer exists: decide it here, not only in the constructor.
    renderer.invalidate();
    window.__boot = 'ready';
    if (DEBUG) console.log(`engine: ${started.engine}`);
    return src;
  }

  async function boot() {
    window.__boot = 'start';
    const canvas = document.getElementById('screen');
    // Make sure every face is decoded before measuring or rasterising. Only
    // loading the regular face is not enough: canvas silently substitutes the
    // regular face for `bold`/`italic` if that FontFace was never loaded, so the
    // grid would draw bold text with regular glyphs.
    await Promise.all([
      document.fonts.load(`${BASE_FONT_PX}px "${FONT_FAMILY}"`),
      document.fonts.load(`bold ${BASE_FONT_PX}px "${FONT_FAMILY}"`),
      document.fonts.load(`italic ${BASE_FONT_PX}px "${FONT_FAMILY}"`),
    ]);
    await document.fonts.ready;
    window.__boot = 'fonts-ready';

    const renderer = new TextRenderer(canvas);
    let lastDpr = window.devicePixelRatio || 1;

    window.__boot = 'renderer-ready';
    // Neovim is the engine. The built-in editor remains only as the fallback
    // source if the engine cannot be attached.
    await connectNvim(renderer).catch((err) => {
      // Surfaced by the test harness so a failed attach is a clear failure.
      window.__nvimError = err && err.message ? err.message : String(err);
      console.warn('nvim engine unavailable, using the built-in editor:', err && err.message);
    });

    const frame = () => {
      const dpr = window.devicePixelRatio || 1;
      if (dpr !== lastDpr) {
        lastDpr = dpr;
        renderer.fontPx = 0; // DPR changed: rebuild the atlas
        renderer.invalidate();
      }

      if (renderer.focused) {
        const now = performance.now();
        const phase = Math.floor((now - renderer.caretBase) / CARET_BLINK_MS) % 2;
        if (phase !== renderer.caretPhase) {
          renderer.caretPhase = phase;
          renderer.dirty = true;
        }
      }

      renderer.render();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);

    // Exposed for debugging from devtools only.
    window.__textRenderer = renderer;

    // The last settled buffer state read from the engine. A prefix key (`g`,
    // `r`, ...) leaves Neovim operator-pending, where it defers every request
    // except nvim_get_mode; the snapshot then keeps this state unchanged. Reset
    // on restart so a fresh document starts empty.
    let lastBuffer = { lines: [], bufferRow: 0, byteCol: 0, modified: false, name: '', mode: null };

    // Test surface (test/engine/harness.js). Two operations: assert on a frame,
    // and restart the engine so no test inherits the previous one's buffer.
    window.__phedit = {
      // The grid frame plus the engine's buffer state, read on demand. The app
      // itself only draws the grid; buffer text, cursor, 'modified' and name
      // exist for the frame snapshot and the oracle.
      async snapshot() {
        const frame = renderer.snapshot();
        if (!renderer.gridMode) return frame;
        try {
          const buf = await window.nvimApi.snapshot();
          if (buf) {
            if (buf.blocking) {
              // A prefix key is pending: the text, cursor and mode have not
              // settled (nvim_get_mode reports the half-entered command, e.g.
              // 'R' for a pending `r`), so keep the last settled state. The
              // oracle does the same: a deferred read is "no state yet".
            } else {
              lastBuffer = {
                lines: buf.lines,
                bufferRow: buf.state.row - 1,
                byteCol: buf.state.col,
                modified: buf.state.modified,
                name: buf.state.name,
                mode: buf.state.mode,
              };
            }
            Object.assign(frame, lastBuffer);
            if (frame.exited) frame.name = renderer.source.name || '';
          }
        } catch { /* engine gone: the grid frame is all there is */ }
        return frame;
      },

      // Grid-only frame: no RPC round trip, for latency polling (test/perf).
      gridSnapshot: () => renderer.snapshot(),

      // Render-tier hooks (test/render): what was pushed to the GPU, and pixels.
      instances() {
        renderer.invalidate();
        renderer.render();
        if (renderer.gridMode) {
          // Grid mode draws one pass per face; each pass must be non-empty only
          // for the faces actually on screen. A glyph drawn into the wrong pass
          // samples the wrong atlas (the italic-comment bug).
          const faces = {};
          for (const [face, batch] of renderer.batches) faces[face] = batch.count;
          return {
            grid: true,
            faces,
            atlasSize: renderer.atlas.size,
            cellW: renderer.cellW,
            lineH: renderer.lineH,
            dpr: renderer.dpr,
            marginX: renderer.layout.marginX,
            marginY: renderer.layout.marginY,
          };
        }
        const count = renderer.instanceCount;
        return {
          count,
          floats: FLOATS_PER_INSTANCE,
          data: Array.from(renderer.instanceData.subarray(0, count * FLOATS_PER_INSTANCE)),
          atlasSize: renderer.atlas.size,
          cellW: renderer.cellW,
          lineH: renderer.lineH,
          dpr: renderer.dpr,
          marginX: renderer.layout.marginX,
          marginY: renderer.layout.marginY,
        };
      },

      // Attribute and face inspection (test/engine grid_colour_spec): what a
      // highlight id resolves to, and which atlases exist.
      highlight: (id) => (renderer.source && renderer.source.state
        ? renderer.source.state.highlights.resolve(id) : null),
      atlasFaces: () => [...renderer.atlases.keys()],

      // Latency samples (test/perf): keystroke -> painted frame, frame CPU cost.
      perf: {
        reset: () => renderer.resetPerf(),
        read: () => ({
          key: renderer.perf.key.slice(),
          paint: renderer.perf.paint.slice(),
          push: renderer.perf.push.slice(),
          render: renderer.perf.render.slice(),
          pending: renderer.perf.pending.length,
          pushes: { ...renderer.perf.pushes },
        }),
      },

      /**
       * Reference rasterisation for the render tests: a whole cell drawn the way
       * the atlas draws it - at `atlas.ss` and downsampled in 2:1 steps - so the
       * comparison measures the pipeline (tiles, UVs, blending) and not the
       * rasteriser's choice of coverage. Returns RGBA, top-down.
       */
      referenceCell({ text, w, h, x, y, fg, bg, face, size }) {
        const atlas = renderer.atlasFor(face || 'regular');
        const ss = atlas.ss;
        // `size` pins the device-pixel font size: the ink a rasteriser deposits
        // depends on it (Chromium's boost is stronger at small sizes), so a gate
        // that must hold on any machine has to fix it rather than use the
        // window's dpr-derived size.
        const px = size || atlas.fontPx;
        const face_ = face || 'regular';
        const prefix = face_ === 'italic' ? 'italic ' : face_ === 'bold' ? 'bold ' : '';
        const font = `${prefix}${px * ss}px "${FONT_FAMILY}"`;
        let canvas = document.createElement('canvas');
        canvas.width = w * ss;
        canvas.height = h * ss;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.font = font;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = fg;
        ctx.fillText(text, x * ss, y * ss);
        while (canvas.width > w) {
          const next = document.createElement('canvas');
          next.width = canvas.width / 2;
          next.height = canvas.height / 2;
          const nextCtx = next.getContext('2d');
          nextCtx.imageSmoothingEnabled = true;
          nextCtx.imageSmoothingQuality = 'high';
          nextCtx.drawImage(canvas, 0, 0, next.width, next.height);
          canvas = next;
        }
        const ctx2 = canvas.getContext('2d');
        return { width: w, height: h, data: Array.from(ctx2.getImageData(0, 0, w, h).data) };
      },

      // Read back from the drawing buffer (origin bottom-left, as GL defines it).
      pixels(x, y, w, h) {
        const gl = renderer.gl;
        renderer.invalidate();
        renderer.render();
        const buf = new Uint8Array(w * h * 4);
        gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        return { width: w, height: h, data: Array.from(buf) };
      },

      async restart(file) {
        if (!window.nvimApi) return { ok: false, reason: 'no nvim engine attached' };
        renderer._ensureScene();
        const L = renderer.layout;
        const cols = L.grid ? L.cols : L.maxCols;
        const rows = L.grid ? L.rows : L.visibleRows;
        const started = await window.nvimApi.restart(cols, rows, file);
        if (!started || !started.ok) return { ok: false, reason: started && started.reason };
        const src = renderer.source;
        if (src.reset) src.reset();
        if (src instanceof GridSource) {
          // Grid mode: let the next render tell nvim the size it can draw.
          src.gridCols = L.grid ? 0 : L.maxCols;
          src.gridRows = L.grid ? 0 : L.visibleRows;
        }
        lastBuffer = { lines: [], bufferRow: 0, byteCol: 0, modified: false, name: '', mode: null };
        renderer.invalidate();
        return { ok: true };
      },
    };
  }

  boot().catch((err) => {
    console.error(err);
    document.body.style.cssText =
      'color:#c0caf5;font:14px monospace;padding:24px;background:#24283b';
    document.body.textContent = `renderer failed: ${err && err.message}`;
  });
  const api = { connectNvim };
  if (IS_NODE) module.exports = api;
  else (window.Phedit = window.Phedit || {}).boot = api;
})();

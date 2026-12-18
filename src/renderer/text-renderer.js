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
      shaders: require('./shaders'),
      atlas: require('./atlas'),
      editor: require('./editor'),
      layout: require('./layout'),
      highlights: require('./highlights'),
    }
    : window.Phedit;
  const {
    BG, FG, BG_COLOR,
    PLACEHOLDER_COLOR, PLACEHOLDER, BASE_FONT_PX, LINE_HEIGHT_EM, CARET_BLINK_MS,
    BOLD_FACE, TAB_SPACES, GRID_LEADING, GRID_MARGIN_X_CELLS,
    GRID_MARGIN_Y_CELLS, DEBUG,
  } = deps.constants;
  const { VERT_SRC, FRAG_SRC, compile } = deps.shaders;
  const { GlyphAtlas } = deps.atlas;
  const { Editor } = deps.editor;
  const {
    computeLayout, clampScroll, visualPos, setVisual, scrollToCursor,
    columnOf, codePointAt, cellsOf,
  } = deps.layout;
  const { rgb } = deps.highlights;

  // Cells per glyph needs the font, so the renderer supplies it to the pure
  // layout functions.
  const spanOf = (renderer) => (ch) => renderer._spanOf(ch);
  // ---------------------------------------------------------------------------
  // Renderer
  // ---------------------------------------------------------------------------

  const FLOATS_PER_INSTANCE = 12;

  class TextRenderer {
    /**
     * @param {HTMLCanvasElement} canvas
     * @param {Editor|GridSource} [source] text source; a local Editor by default
     */
    constructor(canvas, source) {
      this.canvas = canvas;
      const gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: false,
      });
      if (!gl) throw new Error('WebGL2 unavailable');
      this.gl = gl;

      const program = gl.createProgram();
      gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERT_SRC));
      gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAG_SRC));
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(program) || 'link failed');
      }
      this.program = program;
      this.uViewport = gl.getUniformLocation(program, 'uViewport');
      this.uAtlas = gl.getUniformLocation(program, 'uAtlas');

      // Unit quad.
      this.quadBuffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
        0, 0, 1, 0, 0, 1,
        0, 1, 1, 0, 1, 1,
      ]), gl.STATIC_DRAW);

      // Per-glyph instances, re-uploaded when the scene changes.
      this.instanceBuffer = gl.createBuffer();
      this.instanceCapacity = 0;
      this.instanceData = new Float32Array(0);
      this.instanceCount = 0;

      // Attribute state lives in one VAO and never changes.
      this.vao = gl.createVertexArray();
      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
      const stride = FLOATS_PER_INSTANCE * 4;
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, 0);
      gl.vertexAttribDivisor(1, 1);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, 16);
      gl.vertexAttribDivisor(2, 1);
      gl.enableVertexAttribArray(3);
      gl.vertexAttribPointer(3, 4, gl.FLOAT, false, stride, 32);
      gl.vertexAttribDivisor(3, 1);
      gl.bindVertexArray(null);

      const params = new URLSearchParams(location.search);
      // ?zoom=<n> is a dev knob (also handy for screenshots).
      const zoomParam = Number(params.get('zoom'));
      this.zoom = Number.isFinite(zoomParam) && zoomParam > 0 ? zoomParam : 1;
      // Bold is regular weight unless asked for (PHEDIT_BOLD=1 -> ?bold=1).
      const boldParam = params.get('bold');
      this.boldFace = boldParam === null ? BOLD_FACE : boldParam === '1';

      this.source = source || new Editor();
      // Grid mode: the source carries a cell grid (GridSource). Everything the
      // renderer draws then comes from cells, not from lines + our own layout.
      this.gridMode = Boolean(this.source && this.source.state);
      this.dpr = 0;
      this.fontPx = 0;
      this.cellW = 0;
      this.lineH = 0;
      this.atlas = null;
      // One atlas per face (regular/bold/italic) per font size. `this.atlas` is
      // the regular one: it defines the metrics every face is drawn against.
      this.atlases = new Map();
      // Grid mode draws one pass per face, because each face has its own atlas
      // texture: a quad's UVs are meaningless against another atlas. (Binding
      // one texture for the whole frame is what garbled italic comments - the
      // tiles were sampled from the regular atlas.)
      this.batches = new Map();
      this.layout = null;
      this.dirty = true;

      this.caretBase = performance.now();
      this.caretPhase = 0;
      this.focused = document.hasFocus();

      // Latency instrumentation (test/perf): time from a keydown to the frame
      // that first reflects it, and the CPU cost of drawing a frame. Two numbers
      // per frame, so measuring cannot be "optimised away".
      // A key's latency is resolved by the first painted frame that *shows*
      // the change, not the first frame after the key: a terminal echo arrives
      // later, and counting the frame that still shows the old text would
      // flatter the number. `rev` bumps whenever the source's content or state
      // actually changed (delta, state push, cmdline patch), so a sample can
      // wait for it, and be split into "push" (engine -> page) and "draw".
      this.rev = 0;
      this.perf = {
        key: [], paint: [], push: [], render: [], pending: [],
        pushes: { grid: 0 },
      };

      window.addEventListener('resize', () => this.invalidate());
      window.addEventListener('keydown', (e) => this._onKeyDown(e));
      window.addEventListener('paste', (e) => this._onPaste(e));
      window.addEventListener('compositionstart', () => { this.composing = true; });
      window.addEventListener('compositionend', (e) => {
        this.composing = false;
        if (!e.data) return;
        this._ensureScene();
        if (this.source.insertText) this.source.insertText(e.data);
        this.invalidate();
      });
      window.addEventListener('focus', () => { this.focused = true; this.invalidate(); });
      window.addEventListener('blur', () => { this.focused = false; this.invalidate(); });
      canvas.addEventListener('pointerdown', (e) => this._onPointerDown(e));
      // Grid mode forwards mouse to Neovim, so press/drag/release and the wheel
      // all have to be reported; the built-in editor still uses pointerdown only.
      window.addEventListener('pointerup', (e) => this._onPointerUp(e));
      canvas.addEventListener('pointermove', (e) => this._onPointerMove(e));
      canvas.addEventListener('wheel', (e) => this._onWheel(e), { passive: false });

      canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
      // All GPU state is gone; the cheapest correct recovery is a reload.
      canvas.addEventListener('webglcontextrestored', () => location.reload());
    }

    /** Content or state changed: keys older than this rev have their echo. */
    noteChange() {
      this.rev++;
      const now = performance.now();
      for (const entry of this.perf.pending) {
        if (!entry.firstChangeAt) entry.firstChangeAt = now;
      }
    }

    /**
     * Draw as soon as the engine's update has been applied, instead of waiting
     * for the next animation frame. The rAF loop is still what drives caret
     * blinking, but an update that arrives just after a frame callback would
     * otherwise sit for up to 16 ms before being drawn.
     */
    paintNow() {
      if (!this.dirty) return;
      this.render();
    }

    resetPerf() {
      this.perf.key.length = 0;
      this.perf.paint.length = 0;
      this.perf.push.length = 0;
      this.perf.render.length = 0;
      this.perf.pending.length = 0;
      this.perf.pushes = { grid: 0 };
    }

    invalidate() {
      this.layout = null;
      this.dirty = true;
      this.caretBase = performance.now();
      this.caretPhase = 0;
    }

    /**
     * Grid mode is known before the source is attached (the engine flag decides
     * it), but the metrics are computed when the surface is first sized. Setting
     * the flag has to invalidate them, or the first frame keeps the text
     * editor's line height and the grid's rows are wrong until a resize.
     */
    setGridMode(on) {
      if (this.gridMode === Boolean(on)) return;
      this.gridMode = Boolean(on);
      this.fontPx = 0; // force re-derivation of cellW / lineH from the font
      this.invalidate();
    }

    setZoom(z) {
      this.zoom = Math.min(4, Math.max(0.5, z));
      this.fontPx = 0; // force re-rasterisation
      this.invalidate();
    }

    // -- metrics ------------------------------------------------------------

    /** Recreate canvas backing store + atlas when DPR or zoom changed. */
    _syncSurface() {
      const dpr = window.devicePixelRatio || 1;
      const cssW = this.canvas.clientWidth || window.innerWidth;
      const cssH = this.canvas.clientHeight || window.innerHeight;
      const w = Math.max(1, Math.round(cssW * dpr));
      const h = Math.max(1, Math.round(cssH * dpr));

      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
        this.dirty = true;
      }

      const fontPx = Math.max(6, Math.round(BASE_FONT_PX * dpr * this.zoom));
      if (fontPx === this.fontPx && this.atlas) return;

      this.dpr = dpr;
      this.fontPx = fontPx;
      for (const atlas of this.atlases.values()) atlas.dispose();
      this.atlases.clear();
      this.atlas = this.atlasFor('regular');
      this.cellW = this.atlas.advance;
      // Grid mode: the font's own line height, like a terminal emulator. The
      // font says what it wants (Monofur: ascent + descent = 1.002 em); a
      // multiplier only exists so the text editor can ask for more air.
      const metrics = this.atlas.ascent + this.atlas.descent;
      this.lineH = Math.round(this.gridMode ? metrics * GRID_LEADING
        : fontPx * LINE_HEIGHT_EM);
      if (DEBUG) {
        console.log(
          `dpr=${dpr} fontPx=${fontPx} advance=${this.cellW.toFixed(3)} ` +
          `ascent=${this.atlas.ascent.toFixed(2)} descent=${this.atlas.descent.toFixed(2)} ` +
          `lineH=${this.lineH}`);
      }
      // Rasterising a glyph costs a few hundred microseconds at ss=8, which is
      // a visible share of a keystroke's echo the first time each character is
      // typed. Printable ASCII is the set typing needs, so warm it once per
      // font size, before the first frame.
      this._warmAtlas('regular');

      this.invalidate();
    }

    /** @param {'regular'|'bold'|'italic'} face */
    _warmAtlas(face) {
      const atlas = this.atlasFor(face);
      for (let code = 0x20; code <= 0x7e; code++) atlas.get(String.fromCharCode(code), 0);
    }

    /** Grid geometry: cells are drawn 1:1, no wrap, no scroll of our own. */
    _computeGridLayout() {
      // In cells, and zero by default: the grid is the whole window, like a
      // terminal. Anything else costs columns and rows of text.
      const marginX = Math.round(GRID_MARGIN_X_CELLS * this.cellW);
      const marginY = Math.round(GRID_MARGIN_Y_CELLS * this.lineH);
      const marginBottom = marginY;
      // `|| 0` guards a NaN from a bad constant: `Math.max(1, NaN)` is NaN, and a
      // NaN row count is silently clamped to the previous grid size by nvim,
      // which looks like "the layout did not update" rather than a bug.
      const cols = Math.max(1, Math.floor((this.canvas.width - marginX * 2) / this.cellW) || 0);
      const rows = Math.max(1, Math.floor(
        (this.canvas.height - marginY - marginBottom) / this.lineH) || 0);
      const baselineOffset = Math.round(this.atlas.ascent
        + (this.lineH - (this.atlas.ascent + this.atlas.descent)) / 2);
      this.layout = {
        grid: true, cols, rows, marginX, marginY,
        cellW: this.cellW, lineH: this.lineH, baselineOffset,
        firstBaseline: marginY + baselineOffset,
      };
    }

    /** The atlas for a highlight face, created on first use. */
    atlasFor(face) {
      let atlas = this.atlases.get(face);
      if (!atlas) {
        atlas = new GlyphAtlas(this.gl, this.fontPx, face);
        this.atlases.set(face, atlas);
      }
      return atlas;
    }

    /**
     * Which face an attribute needs. With bold disabled (the default) bold text
     * is drawn with the regular face and bold+italic with the italic face; with
     * it enabled, bold+italic is drawn bold, because there is no bold-italic TTF
     * in `fonts/` (a documented approximation, not an invented slant).
     */
    _faceOf(attrs) {
      if (attrs.bold && this.boldFace) return 'bold';
      if (attrs.italic) return 'italic';
      return 'regular';
    }

    /** Test hook: switch the bold face on or off at runtime. */
    setBoldFace(on) {
      this.boldFace = Boolean(on);
      this.invalidate();
    }

    /** Soft-wrap the buffer into visual lines. Cheap enough to do eagerly. */
    _computeLayout() {
      if (this.gridMode) return this._computeGridLayout();
      const baselineOffset = Math.round(this.atlas.ascent +
        (this.lineH - (this.atlas.ascent + this.atlas.descent)) / 2);

      this.layout = computeLayout(this.source.lines, {
        width: this.canvas.width,
        height: this.canvas.height,
        cellW: this.cellW,
        lineH: this.lineH,
        fontPx: this.fontPx,
        baselineOffset,
      });

      this.source.scroll = clampScroll(this.source.scroll, this.layout);
      this.source.scroll = scrollToCursor(this.layout.segs, this.layout.visibleRows,
        this.source.scroll, this.source.row, this.source.col);
    }

    _ensureScene() {
      this._syncSurface();
      if (!this.layout) this._computeLayout();
    }

    // -- cursor <-> visual line mapping -------------------------------------

    _visualPos() {
      return visualPos(this.layout.segs, this.source.row, this.source.col);
    }

    _setVisual(vrow, vcol) {
      const { row, col } = setVisual(this.layout.segs, vrow, vcol);
      this.source.row = row;
      this.source.col = col;
    }

    // -- input --------------------------------------------------------------

    _onKeyDown(e) {
      if (this.composing) return; // the IME owns the keyboard until it commits

      // The only local shortcuts are font size, and only on the app modifier
      // (Cmd on macOS, Super elsewhere). Ctrl belongs to Neovim: `<C-r>`,
      // `<C-w>`, `<C-v>`, `<C-f>`, `<C-=>`, ... all reach the engine, so
      // `nvim.keymap`/`noremap` behave exactly as in Neovim (AGENTS.md rule 1).
      if (e.metaKey && !e.ctrlKey) {
        switch (e.key) {
          case '=': case '+': this.setZoom(this.zoom * 1.1); e.preventDefault(); return;
          case '-': case '_': this.setZoom(this.zoom / 1.1); e.preventDefault(); return;
          case '0': this.setZoom(1); e.preventDefault(); return;
          default: break;
        }
      }

      this._ensureScene();
      const ed = this.source;

      if (!ed.insertText) {
        // Remote source (Neovim): forward the key and let the engine decide.
        if (!ed.handleKey(e)) return;
        this.perf.pending.push({ at: performance.now(), rev: this.rev, firstChangeAt: 0 });
        e.preventDefault();
        this.invalidate();
        return;
      }

      let handled = true;

      switch (e.key) {
        case 'ArrowLeft': ed.moveLeft(); break;
        case 'ArrowRight': ed.moveRight(); break;
        case 'ArrowUp': {
          const vp = this._visualPos();
          const want = ed.wantVCol >= 0 ? ed.wantVCol : vp.vcol;
          ed.wantVCol = want;
          this._setVisual(vp.vrow - 1, want);
          break;
        }
        case 'ArrowDown': {
          const vp = this._visualPos();
          const want = ed.wantVCol >= 0 ? ed.wantVCol : vp.vcol;
          ed.wantVCol = want;
          this._setVisual(vp.vrow + 1, want);
          break;
        }
        case 'Home': ed.moveToLineStart(); break;
        case 'End': ed.moveToLineEnd(); break;
        case 'Backspace': ed.backspace(); break;
        case 'Delete': ed.deleteForward(); break;
        case 'Enter': ed.insertText('\n'); break;
        case 'Tab': ed.insertText(' '.repeat(TAB_SPACES)); break;
        default: {
          // Printable characters. e.key is one *code point*, which may be two
          // UTF-16 units (emoji, nerd font icons).
          if (Array.from(e.key).length === 1) ed.insertText(e.key);
          else handled = false;
          break;
        }
      }

      if (!handled) return;
      e.preventDefault();
      this.invalidate();
    }

    _onPointerUp(e) {
      if (!this.gridMode || !this._pressed) return;
      this._ensureScene();
      const cell = this._cellAt(e);
      this.source.mouse(cell.row, cell.col, this._pressed.button, 'release');
      this._pressed = null;
    }

    _onPointerMove(e) {
      if (!this.gridMode || !this._pressed) return;
      this._ensureScene();
      const cell = this._cellAt(e);
      this.source.mouse(cell.row, cell.col, this._pressed.button, 'drag');
    }

    _onWheel(e) {
      if (!this.gridMode) return;
      this._ensureScene();
      const cell = this._cellAt(e);
      const direction = e.deltaY < 0 ? 'up' : 'down';
      this.source.mouse(cell.row, cell.col, 'wheel', direction);
      e.preventDefault();
    }

    _onPaste(e) {
      const text = e.clipboardData && e.clipboardData.getData('text/plain');
      if (!text) return;
      this._ensureScene();
      // Neovim pastes through `nvim_paste`, which is a bracketed paste: it
      // handles multiline text, CRLF and insert/normal mode itself. The built-in
      // editor normalises and inserts locally.
      if (this.source.paste) this.source.paste(text);
      else if (this.source.insertText) this.source.insertText(text);
      this.invalidate();
      e.preventDefault();
    }

    /** Device-pixel position of a pointer event, in cells of the grid. */
    _cellAt(e) {
      const rect = this.canvas.getBoundingClientRect();
      const scale = rect.width ? this.canvas.width / rect.width : 1;
      const x = (e.clientX - rect.left) * scale;
      const y = (e.clientY - rect.top) * scale;
      const { marginX, marginY, lineH } = this.layout;
      return {
        row: Math.max(0, Math.floor((y - marginY) / lineH)),
        col: Math.max(0, Math.round((x - marginX) / this.cellW)),
      };
    }

    static _buttonName(button) {
      if (button === 1) return 'middle';
      if (button === 2) return 'right';
      return 'left';
    }

    _onPointerDown(e) {
      this._ensureScene();
      if (this.gridMode) {
        const cell = this._cellAt(e);
        this._pressed = { ...cell, button: TextRenderer._buttonName(e.button) };
        this.source.mouse(cell.row, cell.col, this._pressed.button, 'press');
        return;
      }
      const rect = this.canvas.getBoundingClientRect();
      const scale = rect.width ? this.canvas.width / rect.width : 1;
      const x = (e.clientX - rect.left) * scale;
      const y = (e.clientY - rect.top) * scale;
      const { marginX, marginY, lineH, segs } = this.layout;

      const vrow = Math.min(Math.max(0, this.source.scroll + Math.floor((y - marginY) / lineH)),
                            segs.length - 1);
      const cells = Math.max(0, Math.round((x - marginX) / this.cellW));
      const seg = segs[vrow];
      const col = this._codePointAt(seg, cells);
      this.source.row = seg.row;
      this.source.col = col;
      this.source.wantVCol = -1;
      if (this.source.setCursorAt) this.source.setCursorAt(seg.row, col);
      this.invalidate();
    }

    // -- draw ---------------------------------------------------------------

    _pushGlyph(x, y, g, color) {
      if (this.instanceCount >= this.instanceCapacity) return; // defensive
      const d = this.instanceData;
      let i = this.instanceCount * FLOATS_PER_INSTANCE;
      d[i++] = x + g.x0;
      d[i++] = y + g.y0;
      d[i++] = g.w;
      d[i++] = g.h;
      d[i++] = g.u0;
      d[i++] = g.v0;
      d[i++] = g.u1;
      d[i++] = g.v1;
      d[i++] = color[0];
      d[i++] = color[1];
      d[i++] = color[2];
      d[i++] = color[3];
      this.instanceCount++;
    }

    /** Solid rectangle, sourced from the atlas's reserved white texel. */
    _pushRect(x, y, w, h, color) {
      if (this.instanceCount >= this.instanceCapacity) return;
      const d = this.instanceData;
      const u = this.atlas.whiteUV;
      let i = this.instanceCount * FLOATS_PER_INSTANCE;
      d[i++] = x;
      d[i++] = y;
      d[i++] = w;
      d[i++] = h;
      d[i++] = u; d[i++] = u; d[i++] = u; d[i++] = u;
      d[i++] = color[0];
      d[i++] = color[1];
      d[i++] = color[2];
      d[i++] = color[3];
      this.instanceCount++;
    }

    /** How many cells a code point occupies (1 for monofur, 2 for wide CJK). */
    _spanOf(ch) {
      return Math.max(1, Math.round(this.atlas.advanceOf(ch) / this.cellW));
    }

    /** Visual column (in cells) of code-point index `col` inside `seg`. */
    _columnOf(seg, col) {
      return columnOf(spanOf(this), seg, col);
    }

    /** Inverse of _columnOf: code-point index under a visual column. */
    _codePointAt(seg, cells) {
      return codePointAt(spanOf(this), seg, cells);
    }

    /** The draw batch for a face: instances sharing one atlas texture. */
    gridBatch(face) {
      let batch = this.batches.get(face);
      if (!batch) {
        batch = { data: new Float32Array(1024 * FLOATS_PER_INSTANCE), count: 0 };
        this.batches.set(face, batch);
      }
      return batch;
    }

    _resetBatches() {
      for (const batch of this.batches.values()) batch.count = 0;
    }

    _growBatch(batch, needed) {
      if (needed * FLOATS_PER_INSTANCE <= batch.data.length) return;
      const next = new Float32Array(Math.max(needed, batch.data.length / FLOATS_PER_INSTANCE) * 2 * FLOATS_PER_INSTANCE);
      next.set(batch.data.subarray(0, batch.count * FLOATS_PER_INSTANCE));
      batch.data = next;
    }

    _pushBatchGlyph(batch, x, y, g, color) {
      this._growBatch(batch, batch.count + 1);
      const d = batch.data;
      let i = batch.count * FLOATS_PER_INSTANCE;
      d[i++] = x + g.x0;
      d[i++] = y + g.y0;
      d[i++] = g.w;
      d[i++] = g.h;
      d[i++] = g.u0; d[i++] = g.v0; d[i++] = g.u1; d[i++] = g.v1;
      d[i++] = color[0]; d[i++] = color[1]; d[i++] = color[2]; d[i++] = color[3];
      batch.count++;
    }

    _pushBatchRect(batch, x, y, w, h, color) {
      this._growBatch(batch, batch.count + 1);
      const d = batch.data;
      const u = this.atlas.whiteUV;
      let i = batch.count * FLOATS_PER_INSTANCE;
      d[i++] = x; d[i++] = y; d[i++] = w; d[i++] = h;
      d[i++] = u; d[i++] = u; d[i++] = u; d[i++] = u;
      d[i++] = color[0]; d[i++] = color[1]; d[i++] = color[2]; d[i++] = color[3];
      batch.count++;
    }

    /** Grid glyph: the face's atlas, into that face's batch. */
    _drawBatchChar(char, penX, baseline, color, face) {
      if (char === ' ') return;
      let origin = Math.floor(penX);
      let sub = Math.round((penX - origin) * 4);
      if (sub === 4) { sub = 0; origin += 1; }
      const g = this.atlasFor(face).get(char, sub);
      if (g) this._pushBatchGlyph(this.gridBatch(face), origin, baseline, g, color);
    }

    /** One glyph at an exact pen position, placed by quarter-pixel phase. */
    _drawChar(ch, penX, baseline, color, atlas = this.atlas) {
      if (ch === ' ') return;
      let origin = Math.floor(penX);
      let sub = Math.round((penX - origin) * 4);
      if (sub === 4) { sub = 0; origin += 1; }
      const g = atlas.get(ch, sub);
      if (g) this._pushGlyph(origin, baseline, g, color);
    }

    /** Draw code points starting at an absolute device-pixel x. */
    _drawRun(x, baseline, cps, color) {
      let cells = 0;
      for (let i = 0; i < cps.length; i++) {
        const ch = cps[i];
        this._drawChar(ch, x + cells * this.cellW, baseline, color);
        cells += this._spanOf(ch);
      }
    }

    _drawLine(y, cps, colOffset, color) {
      this._drawRun(this.layout.marginX + colOffset * this.cellW, y, cps, color);
    }

    /** Cells occupied by a string (wide characters count double). */
    _cellsOf(cps) {
      return cellsOf(spanOf(this), cps);
    }

    /**
     * Draw the cell grid: one pass over the cells, background rects where the
     * cell is not the default, glyphs at the exact pen position, underlines as
     * thin rects, then the caret from Neovim's mode info. The invariants the
     * render tier checks (integral quads, 1:1 texels, palette-only pixels) hold
     * exactly as they do for the line path.
     */
    _renderGrid(frameStart) {
      const ed = this.source;
      const L = this.layout;
      ed.noteGrid(L.cols, L.rows);
      if (!this.dirty) return;
      this.dirty = false;

      const gl = this.gl;
      const atlas = this.atlas;
      const state = ed.state;
      const grid = state.grid;
      const hl = state.highlights;
      const defaults = hl.defaults();
      const normalBg = defaults.bg >= 0 ? defaults.bg : 0x24283b;
      const normalFg = defaults.fg >= 0 ? defaults.fg : 0xc0caf5;
      const bgColor = rgb(normalBg);
      const width = this.canvas.width;
      const height = this.canvas.height;

      gl.viewport(0, 0, width, height);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.clearColor(bgColor[0], bgColor[1], bgColor[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const cols = Math.min(L.cols, grid.width);
      const rows = Math.min(L.rows, grid.height);
      // One quad per cell at most, plus backgrounds/underlines and the caret.
      const maxPerBatch = cols * rows * 3 + 64;
      this._resetBatches();
      const rects = this.gridBatch('regular');
      // One allocation for the largest batch; each pass uploads only its own.
      // `instanceData` is allocated here too: the line renderer shares the
      // capacity counter and writes into `instanceData`, so growing one without
      // the other leaves it pushing into a zero-length array (a grid -> line
      // switch, which the render spec does).
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
      if (this.instanceCapacity < maxPerBatch) {
        this.instanceCapacity = maxPerBatch;
        this.instanceData = new Float32Array(maxPerBatch * FLOATS_PER_INSTANCE);
        gl.bufferData(gl.ARRAY_BUFFER, this.instanceData.byteLength, gl.DYNAMIC_DRAW);
      }

      const yOf = (row) => L.firstBaseline + row * L.lineH;
      const xOf = (col) => L.marginX + col * L.cellW;

      for (let row = 0; row < rows; row++) {
        const cells = grid.cells(row);
        const baseline = yOf(row);
        for (let col = 0; col < cols; col++) {
          const cell = cells[col];
          if (!cell) continue;
          const attrs = hl.resolve(cell.hlId);
          const bg = attrs.bg >= 0 ? attrs.bg : normalBg;

          if (bg !== normalBg) {
            this._pushBatchRect(rects, Math.round(xOf(col)), Math.round(baseline - L.baselineOffset),
              Math.round(this.cellW), Math.round(this.lineH), rgb(bg));
          }

          const fg = attrs.fg >= 0 ? attrs.fg : normalFg;
          if (cell.text && cell.text !== ' ') {
            this._drawBatchChar(cell.text, xOf(col), baseline, rgb(fg), this._faceOf(attrs));
          }
          if (attrs.underline) {
            // `special` colours an underline/undercurl when Neovim sets it.
            const line = attrs.sp >= 0 ? attrs.sp : fg;
            const h = Math.max(1, Math.round(this.dpr));
            const x = Math.round(xOf(col));
            const w = Math.max(1, Math.round(this.cellW));
            const y = Math.round(baseline + 1);
            this._pushBatchRect(rects, x, y, w, h, rgb(line));
            // underdouble: a second line one pixel lower.
            if (attrs.underdouble) this._pushBatchRect(rects, x, y + h, w, h, rgb(line));
            // underdotted: a dashed line.
            if (attrs.underdotted) {
              for (let dx = 0; dx < w; dx += Math.max(2, Math.round(this.dpr * 2))) {
                this._pushBatchRect(rects, x + dx, y, Math.max(1, Math.round(this.dpr)), h, rgb(line));
              }
            }
          }
        }
      }

      // Caret: position and shape from Neovim's mode info, never guessed.
      const cursor = state.cursor;
      const style = ed.style;
      if (this.focused && this.caretPhase === 0 && cursor.row < rows && cursor.col < cols) {
        const penX = xOf(cursor.col);
        const baseline = yOf(cursor.row);
        const top = Math.round(baseline - atlas.capHeight);
        const barH = Math.round(atlas.capHeight + atlas.descent);
        const cell = grid.cells(cursor.row)[cursor.col] || { text: ' ', hlId: 0 };
        const cellAttrs = hl.resolve(cell.hlId);
        const attr = style.attrId ? hl.resolve(style.attrId) : null;
        // `mode_info.attr_id` is the cursor's own attribute: paint the block in
        // its background and the glyph in its foreground. (Inverted, a terminal
        // cursor - TermCursor is `reverse` - painted a dark block on the dark
        // background, i.e. no caret at all.) attr_id 0 means "swap the cell".
        let blockColour;
        let glyphColour;
        if (attr) {
          blockColour = rgb(attr.bg >= 0 ? attr.bg : normalBg);
          glyphColour = rgb(attr.fg >= 0 ? attr.fg : normalFg);
        } else {
          blockColour = rgb(cellAttrs.fg >= 0 ? cellAttrs.fg : normalFg);
          glyphColour = rgb(cellAttrs.bg >= 0 ? cellAttrs.bg : normalBg);
        }

        if (style.shape === 'vertical') {
          const pct = style.percentage || 25;
          this._pushBatchRect(rects, Math.round(penX), top,
            Math.max(1, Math.round(this.cellW * pct / 100)), barH, blockColour);
        } else if (style.shape === 'horizontal') {
          const pct = style.percentage || 20;
          const h = Math.max(1, Math.round(this.lineH * pct / 100));
          this._pushBatchRect(rects, Math.round(penX), Math.round(top + barH - h),
            Math.round(this.cellW), h, blockColour);
        } else {
          this._pushBatchRect(rects, Math.round(penX), top, Math.round(this.cellW), barH, blockColour);
          if (cell.text && cell.text !== ' ') {
            this._drawBatchChar(cell.text, penX, baseline, glyphColour, this._faceOf(cellAttrs));
          }
        }
      }

      if (this.perf.pending.length) {
        const painted = performance.now();
        const waiting = [];
        for (const entry of this.perf.pending) {
          if (entry.rev < this.rev) {
            this.perf.key.push(painted - entry.at);
            this.perf.paint.push(painted - entry.at);
            this.perf.push.push((entry.firstChangeAt || entry.at) - entry.at);
            if (this.perf.key.length > 500) this.perf.key.shift();
            if (this.perf.paint.length > 500) this.perf.paint.shift();
            if (this.perf.push.length > 500) this.perf.push.shift();
          } else if (painted - entry.at < 2000) {
            waiting.push(entry);
          }
        }
        this.perf.pending = waiting;
      }
      this.perf.render.push(performance.now() - frameStart);
      if (this.perf.render.length > 2000) this.perf.render.shift();

      gl.useProgram(this.program);
      gl.bindVertexArray(this.vao);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(this.uAtlas, 0);
      gl.uniform2f(this.uViewport, width, height);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);

      for (const [face, batch] of this.batches) {
        if (!batch.count) continue;
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, batch.data, 0, batch.count * FLOATS_PER_INSTANCE);
        // Each face's tiles live in its own texture; binding it per pass is the
        // whole point.
        gl.bindTexture(gl.TEXTURE_2D, this.atlasFor(face).texture);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, batch.count);
      }
      gl.bindVertexArray(null);
    }

    render() {
      const frameStart = performance.now();
      this._ensureScene();
      if (this.gridMode) {
        this._renderGrid(frameStart);
        return;
      }
      const L = this.layout;
      const ed = this.source;
      // Keep a remote engine's idea of the grid in sync with what we draw.
      if (ed.noteGrid) ed.noteGrid(L.maxCols, L.visibleRows);
      if (!this.dirty) return;
      this.dirty = false;

      const gl = this.gl;
      const atlas = this.atlas;
      const width = this.canvas.width;
      const height = this.canvas.height;

      gl.viewport(0, 0, width, height);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.clearColor(BG[0], BG[1], BG[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);

      // Capacity: every code point plus caret and the bottom chrome (a message
      // block can be many rows of text).
      let maxInstances = 96 + (L.maxCols + 8) * 12;
      for (const s of L.segs) maxInstances += s.cps.length;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
      if (this.instanceCapacity < maxInstances) {
        this.instanceCapacity = maxInstances;
        this.instanceData = new Float32Array(maxInstances * FLOATS_PER_INSTANCE);
        gl.bufferData(gl.ARRAY_BUFFER, this.instanceData.byteLength, gl.DYNAMIC_DRAW);
      }
      this.instanceCount = 0;

      for (let k = 0; k < L.visibleRows && ed.scroll + k < L.segs.length; k++) {
        const y = L.firstBaseline + k * L.lineH;
        this._drawLine(y, L.segs[ed.scroll + k].cps, 0, FG);
      }

      if (ed.isEmpty && ed.isEmpty()) {
        this._drawLine(L.firstBaseline, Array.from(PLACEHOLDER), 0, PLACEHOLDER_COLOR);
      }

      // No bottom chrome here any more: Neovim draws the command line, the
      // message area, the statusline and the mode line as grid cells. This path
      // is the built-in editor's, and it has none of those.

      // Caret: thin bar (insert-like) or a block, from the editor's own state.
      if (this.focused && this.caretPhase === 0) {
        const { vrow } = this._visualPos();
        const baseline = L.firstBaseline + (vrow - ed.scroll) * L.lineH;
        const cells = this._columnOf(L.segs[vrow], ed.col);
        const penX = L.marginX + cells * this.cellW;
        const x = Math.round(penX);
        const top = Math.round(baseline - atlas.capHeight);
        const barH = Math.round(atlas.capHeight + atlas.descent);

        if (ed.cursorStyle === 'block') {
          this._pushRect(x, top, Math.round(this.cellW), barH, FG);
          const seg = L.segs[vrow];
          const idx = ed.col - seg.from;
          if (idx >= 0 && idx < seg.cps.length) {
            this._drawChar(seg.cps[idx], penX, baseline, BG_COLOR);
          }
        } else {
          this._pushRect(x, top, Math.max(1, Math.round(this.dpr)), barH, FG);
        }
      }

      if (this.perf.pending.length) {
        const painted = performance.now();
        const waiting = [];
        for (const entry of this.perf.pending) {
          if (entry.rev < this.rev) {
            this.perf.key.push(painted - entry.at);
            this.perf.paint.push(painted - entry.at);
            this.perf.push.push((entry.firstChangeAt || entry.at) - entry.at);
            if (this.perf.key.length > 500) this.perf.key.shift();
            if (this.perf.paint.length > 500) this.perf.paint.shift();
            if (this.perf.push.length > 500) this.perf.push.shift();
          } else if (painted - entry.at < 2000) {
            waiting.push(entry);
          }
        }
        this.perf.pending = waiting;
      }
      this.perf.render.push(performance.now() - frameStart);
      if (this.perf.render.length > 2000) this.perf.render.shift();
      if (this.perf.key.length > 500) this.perf.key.shift();

      if (this.instanceCount > 0) {
        gl.useProgram(this.program);
        gl.bindVertexArray(this.vao);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, atlas.texture);
        gl.uniform1i(this.uAtlas, 0);
        gl.uniform2f(this.uViewport, width, height);

        gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.instanceData, 0,
                         this.instanceCount * FLOATS_PER_INSTANCE);

        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.instanceCount);
        gl.bindVertexArray(null);
      }
    }

    /**
     * Textual snapshot of the frame: the surface tests assert against.
     *
     * This mirrors what Neovim's functional tests do with Screen:expect(): the
     * drawn state is compared as text rather than pixels, so a failure message
     * shows the frame that was drawn instead of "two PNGs differ". Everything
     * here is derived from the same layout the renderer uses, so a snapshot
     * cannot disagree with what is on screen. See docs/testing.md.
     */
    /**
     * The frame as cells. `grid` is Neovim's screen (numbers, `~`, statusline,
     * mode line, messages) and `cells` carries the highlight ids for attribute
     * assertions. Buffer text, buffer cursor, `mode`, `modified` and `name` are
     * filled in by the renderer's async snapshot, which reads them on demand.
     */
    _gridSnapshot() {
      const ed = this.source;
      const grid = ed.grid;
      const rows = [];
      for (let r = 0; r < grid.height; r++) rows.push(grid.rowText(r));

      return {
        grid: rows,
        cells: grid.rows.map((row) => row.cells.map((cell) => ({ text: cell.text, hl: cell.hlId }))),
        caret: {
          row: ed.cursor.row,
          col: ed.cursor.col,
          style: ed.cursorStyle,
          shape: ed.style.shape,
        },
        lines: [],
        mode: null,
        gridMode: ed.gridMode,
        status: null,
        showcmd: '',
        cmdline: null,
        messages: [],
        exited: Boolean(ed.exited),
        bufferRow: 0,
        byteCol: 0,
        scroll: 0,
        visibleRows: grid.height,
        gridCols: grid.width,
        name: ed.name || '',
        modified: false,
        metrics: {
          dpr: this.dpr,
          fontPx: this.fontPx,
          cellW: this.cellW,
          lineH: this.lineH,
          marginX: this.layout.marginX,
          marginY: this.layout.marginY,
          width: this.canvas.width,
          height: this.canvas.height,
        },
      };
    }

    snapshot() {
      this._ensureScene();
      if (this.gridMode) return this._gridSnapshot();
      const L = this.layout;
      const ed = this.source;

      const cells = (str) => this._cellsOf(Array.from(str));
      const pad = (str) => {
        const missing = L.maxCols - cells(str);
        return missing > 0 ? str + ' '.repeat(missing) : str;
      };

      // Visible text rows, one entry per drawn row (top to bottom).
      const grid = [];
      for (let k = 0; k < L.visibleRows; k++) {
        const seg = L.segs[ed.scroll + k];
        grid.push(seg ? pad(seg.cps.join('')) : ' '.repeat(L.maxCols));
      }

      // Caret in drawn coordinates (cells, not code points). `row` is relative to
      // the visible band, so scrolling does not move it.
      let caret = null;
      if (L.segs.length) {
        const { vrow } = this._visualPos();
        const screenRow = vrow - ed.scroll;
        if (screenRow >= 0 && screenRow < L.visibleRows) {
          caret = {
            row: screenRow,
            col: this._columnOf(L.segs[vrow], ed.col),
            style: ed.cursorStyle || 'bar',
          };
        }
      }

      return {
        grid,
        lines: ed.lines.slice(),
        caret,
        mode: typeof ed.mode === 'string' ? ed.mode : null,
        status: ed.statusLabel || null,
        // What the status row actually draws: pending keys are suppressed while
        // the cmdline owns that row (render() skips them in that case).
        showcmd: ed.cmdline ? '' : (ed.showcmd || ''),
        cmdline: ed.cmdline ? {
          prompt: `${ed.cmdline.firstc || ''}${ed.cmdline.prompt || ''}`,
          text: ed.cmdline.text || '',
          pos: ed.cmdline.cpPos || 0,
        } : null,
        messages: (ed.messages || []).map((m) => ({ kind: m.kind, text: m.text })),
        exited: Boolean(ed.exited),
        // Buffer coordinates, for differential tests against plain nvim: the
        // caret above is a *screen* position; these are what nvim reports.
        bufferRow: typeof ed.row === 'number' ? ed.row : 0,
        byteCol: typeof ed.byteCol === 'number' ? ed.byteCol : 0,
        scroll: ed.scroll,
        visibleRows: L.visibleRows,
        // Rows reserved at the bottom for the engine's cmdline/messages + status.
        gridCols: L.maxCols,
        name: ed.name || '',
        modified: Boolean(ed.modified),
        metrics: {
          dpr: this.dpr,
          fontPx: this.fontPx,
          cellW: this.cellW,
          lineH: this.lineH,
          marginX: L.marginX,
          marginY: L.marginY,
        },
      };
    }
  }
  const api = { TextRenderer, FLOATS_PER_INSTANCE };
  if (IS_NODE) module.exports = api;
  else (window.Phedit = window.Phedit || {}).textRenderer = api;
})();

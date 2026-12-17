'use strict';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const FONT_FAMILY = 'Monofur NFM';

// Tokyo Night "storm".
const BG = [0x24 / 255, 0x28 / 255, 0x3b / 255];       // #24283b
const FG = [0xc0 / 255, 0xca / 255, 0xf5 / 255, 1.0];  // #c0caf5
const PLACEHOLDER_COLOR = [FG[0], FG[1], FG[2], 0.35];

const BASE_FONT_PX = 16;   // CSS px at zoom 1
const LINE_HEIGHT_EM = 1.45;
const MARGIN_X_EM = 1.75;
const MARGIN_Y_EM = 2.2;
const ATLAS_SIZE = 2048;
const CARET_BLINK_MS = 530;
const TAB_SPACES = 4;
const PLACEHOLDER = 'type something...';

const DEBUG = new URLSearchParams(location.search).has('debug');

// ---------------------------------------------------------------------------
// Shaders
// ---------------------------------------------------------------------------

const VERT_SRC = `#version 300 es
layout(location = 0) in vec2 aCorner;   // unit quad
layout(location = 1) in vec4 aRect;     // x, y, w, h  in device pixels
layout(location = 2) in vec4 aUV;       // u0, v0, u1, v1
layout(location = 3) in vec4 aColor;    // straight alpha

uniform vec2 uViewport;

out vec2 vUV;
out vec4 vColor;

void main() {
  vec2 p = aRect.xy + aCorner * aRect.zw;
  vec2 ndc = (p / uViewport) * 2.0 - 1.0;
  gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);
  vUV = mix(aUV.xy, aUV.zw, aCorner);
  vColor = aColor;
}`;

const FRAG_SRC = `#version 300 es
precision mediump float;

uniform sampler2D uAtlas;

in vec2 vUV;
in vec4 vColor;
out vec4 outColor;

void main() {
  // Coverage comes from Chromium's own rasteriser, so the result matches
  // DOM text exactly. Composite premultiplied, in sRGB, like the compositor.
  float a = texture(uAtlas, vUV).a * vColor.a;
  outColor = vec4(vColor.rgb * a, a);
}`;

function compile(gl, type, src) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(shader) || 'shader compile failed');
  }
  return shader;
}

// ---------------------------------------------------------------------------
// Glyph atlas: Canvas2D rasterisation -> RGBA8 texture, shelf packed
// ---------------------------------------------------------------------------

class GlyphAtlas {
  /**
   * @param {WebGL2RenderingContext} gl
   * @param {number} fontPx exact device-pixel font size
   */
  constructor(gl, fontPx) {
    this.gl = gl;
    this.fontPx = fontPx;
    this.font = `${fontPx}px "${FONT_FAMILY}"`;

    const measureCtx = document.createElement('canvas').getContext('2d');
    measureCtx.font = this.font;
    measureCtx.textBaseline = 'alphabetic';
    measureCtx.textAlign = 'left';
    this.measureCtx = measureCtx;

    // Monospace advance derived from the font itself, not a CSS guess.
    this.advance = measureCtx.measureText('M').width;
    this.capHeight = measureCtx.measureText('H').actualBoundingBoxAscent;

    const fm = measureCtx.measureText('Mg\u00c5|');
    this.ascent = fm.fontBoundingBoxAscent;
    this.descent = fm.fontBoundingBoxDescent;

    this.size = ATLAS_SIZE;
    this.glyphs = new Map();
    this.advances = new Map();

    this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, this.size, this.size, 0,
                  gl.RGBA, gl.UNSIGNED_BYTE, null);
    // 1:1 blitting everywhere -> nearest is exactly right, and never blurs.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);

    // One reserved opaque texel serves as the source for solid fills (caret).
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE,
                     new Uint8Array([255, 255, 255, 255]));
    this.whiteUV = 0.5 / this.size;

    // Shelf packer state; x starts past the reserved texel.
    this._shelfX = 2;
    this._shelfY = 0;
    this._shelfH = 1;
  }

  dispose() {
    this.gl.deleteTexture(this.texture);
    this.glyphs.clear();
    this.advances.clear();
  }

  /** Horizontal advance of one code point, in device pixels. */
  advanceOf(ch) {
    let a = this.advances.get(ch);
    if (a === undefined) {
      a = this.measureCtx.measureText(ch).width;
      this.advances.set(ch, a);
    }
    return a;
  }

  _alloc(w, h) {
    if (this._shelfX + w > this.size) {
      this._shelfY += this._shelfH + 1;
      this._shelfX = 0;
      this._shelfH = 0;
    }
    if (this._shelfY + h > this.size) return null;
    const x = this._shelfX;
    const y = this._shelfY;
    this._shelfX += w + 1;
    if (h > this._shelfH) this._shelfH = h;
    return { x, y };
  }

  /**
   * Subpixel phases: each glyph is rasterised at the exact quarter-pixel
   * offset it is drawn at, so columns keep an even advance without any
   * resampling: each glyph is painted once, at the position it ends up in.
   * @param {string} ch
   * @param {0|1|2|3} sub quarter-pixel phase
   * @returns {{x0:number,y0:number,w:number,h:number,u0:number,v0:number,u1:number,v1:number}|null}
   */
  get(ch, sub) {
    const key = sub === 0 ? ch : `${ch}\u0000${sub}`;
    const cached = this.glyphs.get(key);
    if (cached !== undefined) return cached;

    const glyph = this._rasterise(ch, sub);
    this.glyphs.set(key, glyph);
    return glyph;
  }

  _rasterise(ch, sub) {
    const gl = this.gl;
    const phase = sub / 4;
    const m = this.measureCtx.measureText(ch);
    const inkLeft = -m.actualBoundingBoxLeft + phase;
    const inkRight = m.actualBoundingBoxRight + phase;
    const inkTop = -m.actualBoundingBoxAscent;
    const inkBottom = m.actualBoundingBoxDescent;

    // Whitespace or a tofu-less empty glyph: nothing to draw.
    if (!(inkRight > inkLeft) && !(inkBottom > inkTop)) return null;

    // One device pixel of guard band absorbs AA spill past the reported box.
    const PAD = 1;
    const x0 = Math.floor(inkLeft) - PAD;
    const x1 = Math.ceil(inkRight) + PAD;
    const y0 = Math.floor(inkTop) - PAD;
    const y1 = Math.ceil(inkBottom) + PAD;
    const w = x1 - x0;
    const h = y1 - y0;

    const slot = this._alloc(w, h);
    if (!slot) {
      console.warn('glyph atlas full, dropping', JSON.stringify(ch));
      return null;
    }

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.font = this.font;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#ffffff';
    // Pen lands exactly on its subpixel phase; nothing is resampled later.
    ctx.fillText(ch, -x0 + phase, -y0);

    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, slot.x, slot.y, gl.RGBA, gl.UNSIGNED_BYTE, canvas);

    const inv = 1 / this.size;
    return {
      x0, y0, w, h,
      u0: slot.x * inv,
      v0: slot.y * inv,
      u1: (slot.x + w) * inv,
      v1: (slot.y + h) * inv,
    };
  }
}

// ---------------------------------------------------------------------------
// Editor state (pure data, all indices are code points, not UTF-16 units)
// ---------------------------------------------------------------------------

class Editor {
  constructor() {
    this.lines = [''];
    this.row = 0;
    this.col = 0;
    this.scroll = 0;   // first visible *visual* line
    this.wantVCol = -1; // preferred visual column while moving up/down
  }

  codePoints(row = this.row) {
    return Array.from(this.lines[row]);
  }

  insertText(text) {
    // Tabs are expanded on the way in: the buffer stays a plain character
    // grid, so the soft-wrap and cursor mappings need no tab special cases.
    const parts = text.replace(/\r\n?/g, '\n').replace(/\t/g, ' '.repeat(TAB_SPACES)).split('\n');
    const cps = this.codePoints();
    const head = cps.slice(0, this.col);
    const tail = cps.slice(this.col);
    const first = Array.from(parts[0]);

    if (parts.length === 1) {
      this.lines[this.row] = head.concat(first, tail).join('');
      this.col = head.length + first.length;
    } else {
      const merged = [head.concat(first).join('')];
      for (let i = 1; i < parts.length - 1; i++) merged.push(parts[i]);
      merged.push(Array.from(parts[parts.length - 1]).concat(tail).join(''));
      this.lines.splice(this.row, 1, ...merged);
      this.row += parts.length - 1;
      this.col = Array.from(parts[parts.length - 1]).length;
    }
    this.wantVCol = -1;
  }

  backspace() {
    if (this.col > 0) {
      const cps = this.codePoints();
      cps.splice(this.col - 1, 1);
      this.lines[this.row] = cps.join('');
      this.col -= 1;
    } else if (this.row > 0) {
      const prev = this.codePoints(this.row - 1);
      this.lines.splice(this.row - 1, 2, this.lines[this.row - 1] + this.lines[this.row]);
      this.row -= 1;
      this.col = prev.length;
    }
    this.wantVCol = -1;
  }

  deleteForward() {
    const cps = this.codePoints();
    if (this.col < cps.length) {
      cps.splice(this.col, 1);
      this.lines[this.row] = cps.join('');
    } else if (this.row < this.lines.length - 1) {
      this.lines.splice(this.row, 2, this.lines[this.row] + this.lines[this.row + 1]);
    }
    this.wantVCol = -1;
  }

  moveLeft() {
    if (this.col > 0) this.col -= 1;
    else if (this.row > 0) { this.row -= 1; this.col = this.codePoints().length; }
    this.wantVCol = -1;
  }

  moveRight() {
    if (this.col < this.codePoints().length) this.col += 1;
    else if (this.row < this.lines.length - 1) { this.row += 1; this.col = 0; }
    this.wantVCol = -1;
  }

  moveToLineStart() { this.col = 0; this.wantVCol = -1; }
  moveToLineEnd() { this.col = this.codePoints().length; this.wantVCol = -1; }

  isEmpty() {
    return this.lines.length === 1 && this.lines[0].length === 0;
  }
}

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

const FLOATS_PER_INSTANCE = 12;

class TextRenderer {
  constructor(canvas) {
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

    // ?zoom=<n> is a dev knob (also handy for screenshots).
    const zoomParam = Number(new URLSearchParams(location.search).get('zoom'));
    this.zoom = Number.isFinite(zoomParam) && zoomParam > 0 ? zoomParam : 1;

    this.editor = new Editor();
    this.dpr = 0;
    this.fontPx = 0;
    this.cellW = 0;
    this.lineH = 0;
    this.atlas = null;
    this.layout = null;
    this.dirty = true;

    this.caretBase = performance.now();
    this.caretPhase = 0;
    this.focused = document.hasFocus();

    window.addEventListener('resize', () => this.invalidate());
    window.addEventListener('keydown', (e) => this._onKeyDown(e));
    window.addEventListener('paste', (e) => this._onPaste(e));
    window.addEventListener('compositionstart', () => { this.composing = true; });
    window.addEventListener('compositionend', (e) => {
      this.composing = false;
      if (!e.data) return;
      this._ensureScene();
      this.editor.insertText(e.data);
      this.invalidate();
    });
    window.addEventListener('focus', () => { this.focused = true; this.invalidate(); });
    window.addEventListener('blur', () => { this.focused = false; this.invalidate(); });
    canvas.addEventListener('pointerdown', (e) => this._onPointerDown(e));

    canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
    // All GPU state is gone; the cheapest correct recovery is a reload.
    canvas.addEventListener('webglcontextrestored', () => location.reload());
  }

  invalidate() {
    this.layout = null;
    this.dirty = true;
    this.caretBase = performance.now();
    this.caretPhase = 0;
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
    if (this.atlas) this.atlas.dispose();
    this.atlas = new GlyphAtlas(this.gl, fontPx);
    this.cellW = this.atlas.advance;
    this.lineH = Math.round(fontPx * LINE_HEIGHT_EM);
    if (DEBUG) {
      console.log(
        `dpr=${dpr} fontPx=${fontPx} advance=${this.cellW.toFixed(3)} ` +
        `ascent=${this.atlas.ascent.toFixed(2)} descent=${this.atlas.descent.toFixed(2)} ` +
        `lineH=${this.lineH}`);
    }
    this.invalidate();
  }

  /** Soft-wrap the buffer into visual lines. Cheap enough to do eagerly. */
  _computeLayout() {
    const width = this.canvas.width;
    const height = this.canvas.height;
    const marginX = Math.round(this.fontPx * MARGIN_X_EM);
    const marginY = Math.round(this.fontPx * MARGIN_Y_EM);
    const maxCols = Math.max(1, Math.floor((width - marginX * 2) / this.cellW));
    const lineH = this.lineH;

    // Centre the glyph band inside each line box.
    const baselineOffset = Math.round(this.atlas.ascent +
      (lineH - (this.atlas.ascent + this.atlas.descent)) / 2);

    const segs = [];
    let totalCodePoints = 0;
    const all = this.editor.lines;
    for (let row = 0; row < all.length; row++) {
      const cps = Array.from(all[row]);
      totalCodePoints += cps.length;
      if (cps.length === 0) {
        segs.push({ row, from: 0, to: 0, cps: [] });
        continue;
      }
      let from = 0;
      while (from < cps.length) {
        if (cps.length - from <= maxCols) {
          segs.push({ row, from, to: cps.length, cps: cps.slice(from) });
          break;
        }
        // Break at the last space/tab inside the line, else hard break.
        let cut = from + maxCols;
        for (let i = from + maxCols - 1; i > from; i--) {
          if (cps[i] === ' ' || cps[i] === '\t') { cut = i + 1; break; }
        }
        segs.push({ row, from, to: cut, cps: cps.slice(from, cut) });
        from = cut;
      }
    }

    // Only rows whose whole line box fits are shown, so nothing is clipped and
    // the caret can never be drawn past the bottom edge.
    const firstBaseline = marginY + baselineOffset;
    const visibleRows = Math.max(1, Math.floor((height - marginY * 2) / lineH));

    const maxScroll = Math.max(0, segs.length - visibleRows);
    this.editor.scroll = Math.min(Math.max(0, this.editor.scroll), maxScroll);

    this.layout = {
      segs, maxCols, marginX, marginY, lineH, baselineOffset,
      visibleRows, firstBaseline, totalCodePoints,
    };

    this._scrollCursorIntoView();
  }

  _ensureScene() {
    this._syncSurface();
    if (!this.layout) this._computeLayout();
  }

  // -- cursor <-> visual line mapping -------------------------------------

  _visualPos() {
    const { segs } = this.layout;
    const { row, col } = this.editor;
    let found = -1;
    let lastOfRow = -1;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (s.row !== row) continue;
      lastOfRow = i;
      if (found < 0 && col < s.to) found = i;
      if (s.to === s.from && col === s.from && found < 0) found = i;
    }
    if (found < 0) found = lastOfRow < 0 ? 0 : lastOfRow;
    return { vrow: found, vcol: col - segs[found].from };
  }

  _setVisual(vrow, vcol) {
    const { segs } = this.layout;
    const i = Math.min(Math.max(0, vrow), segs.length - 1);
    const s = segs[i];
    this.editor.row = s.row;
    this.editor.col = s.from + Math.min(Math.max(0, vcol), s.to - s.from);
  }

  _scrollCursorIntoView() {
    const { visibleRows } = this.layout;
    const { vrow } = this._visualPos();
    const maxScroll = Math.max(0, this.layout.segs.length - visibleRows);
    let scroll = this.editor.scroll;
    if (vrow < scroll) scroll = vrow;
    if (vrow >= scroll + visibleRows) scroll = vrow - visibleRows + 1;
    this.editor.scroll = Math.min(Math.max(0, scroll), maxScroll);
  }

  // -- input --------------------------------------------------------------

  _onKeyDown(e) {
    const meta = e.metaKey || e.ctrlKey;
    if (this.composing) return; // the IME owns the keyboard until it commits

    // Our own font-size shortcuts win over the (removed) default menu.
    switch (meta ? e.key : '') {
      case '=': case '+': this.setZoom(this.zoom * 1.1); e.preventDefault(); return;
      case '-': case '_': this.setZoom(this.zoom / 1.1); e.preventDefault(); return;
      case '0': this.setZoom(1); e.preventDefault(); return;
      default: break;
    }
    if (meta) return; // copy/cut/paste are handled by the paste event

    this._ensureScene();
    const ed = this.editor;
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

  _onPaste(e) {
    const text = e.clipboardData && e.clipboardData.getData('text/plain');
    if (!text) return;
    this._ensureScene();
    this.editor.insertText(text);
    this.invalidate();
    e.preventDefault();
  }

  _onPointerDown(e) {
    this._ensureScene();
    const rect = this.canvas.getBoundingClientRect();
    const scale = rect.width ? this.canvas.width / rect.width : 1;
    const x = (e.clientX - rect.left) * scale;
    const y = (e.clientY - rect.top) * scale;
    const { marginX, marginY, lineH, segs } = this.layout;

    const vrow = Math.min(Math.max(0, this.editor.scroll + Math.floor((y - marginY) / lineH)),
                          segs.length - 1);
    const cells = Math.max(0, Math.round((x - marginX) / this.cellW));
    const seg = segs[vrow];
    this.editor.row = seg.row;
    this.editor.col = this._codePointAt(seg, cells);
    this.editor.wantVCol = -1;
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
    const n = Math.min(Math.max(col - seg.from, 0), seg.cps.length);
    let cells = 0;
    for (let i = 0; i < n; i++) cells += this._spanOf(seg.cps[i]);
    return cells;
  }

  /** Inverse of _columnOf: code-point index under a visual column. */
  _codePointAt(seg, cells) {
    if (cells <= 0) return seg.from;
    let acc = 0;
    for (let i = 0; i < seg.cps.length; i++) {
      const span = this._spanOf(seg.cps[i]);
      if (cells < acc + span) return seg.from + i;
      acc += span;
    }
    return seg.to;
  }

  _drawLine(y, cps, colOffset, color) {
    const atlas = this.atlas;
    const marginX = this.layout.marginX;
    let cells = colOffset;
    for (let i = 0; i < cps.length; i++) {
      const ch = cps[i];
      const span = this._spanOf(ch);
      const penX = marginX + cells * this.cellW;

      // True pen position, split into an integer origin plus a quarter-pixel
      // phase: even spacing, no blur, no glyph squeezed into a rounded cell.
      let origin = Math.floor(penX);
      let sub = Math.round((penX - origin) * 4);
      if (sub === 4) { sub = 0; origin += 1; }

      if (ch !== ' ') {
        const g = atlas.get(ch, sub);
        if (g) this._pushGlyph(origin, y, g, color);
      }
      cells += span;
    }
  }

  render() {
    this._ensureScene();
    if (!this.dirty) return;
    this.dirty = false;

    const gl = this.gl;
    const atlas = this.atlas;
    const L = this.layout;
    const ed = this.editor;
    const width = this.canvas.width;
    const height = this.canvas.height;

    gl.viewport(0, 0, width, height);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.clearColor(BG[0], BG[1], BG[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    // Capacity: every visible code point plus the caret and placeholder.
    let maxInstances = 8;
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

    if (ed.isEmpty()) {
      this._drawLine(L.firstBaseline, Array.from(PLACEHOLDER), 0, PLACEHOLDER_COLOR);
    }

    // Caret: 1 CSS px bar, blinking, only while the window has focus.
    if (this.focused && this.caretPhase === 0) {
      const { vrow } = this._visualPos();
      const baseline = L.firstBaseline + (vrow - ed.scroll) * L.lineH;
      const barW = Math.max(1, Math.round(this.dpr));
      const top = Math.round(baseline - atlas.capHeight);
      const barH = Math.round(atlas.capHeight + atlas.descent);
      const cells = this._columnOf(L.segs[vrow], ed.col);
      const x = Math.round(L.marginX + cells * this.cellW);
      this._pushRect(x, top, barW, barH, FG);
    }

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
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  const canvas = document.getElementById('screen');
  // Make sure the webfont is decoded before measuring or rasterising.
  await document.fonts.load(`${BASE_FONT_PX}px "${FONT_FAMILY}"`);
  await document.fonts.ready;

  const renderer = new TextRenderer(canvas);
  let lastDpr = window.devicePixelRatio || 1;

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
}

boot().catch((err) => {
  console.error(err);
  document.body.style.cssText =
    'color:#c0caf5;font:14px monospace;padding:24px;background:#24283b';
  document.body.textContent = `renderer failed: ${err && err.message}`;
});

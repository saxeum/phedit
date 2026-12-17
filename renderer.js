'use strict';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const FONT_FAMILY = 'Monofur NFM';

// Tokyo Night "storm".
const BG = [0x24 / 255, 0x28 / 255, 0x3b / 255];       // #24283b
const FG = [0xc0 / 255, 0xca / 255, 0xf5 / 255, 1.0];  // #c0caf5
const PLACEHOLDER_COLOR = [FG[0], FG[1], FG[2], 0.35];
const STATUS_COLOR = [FG[0], FG[1], FG[2], 0.55];
// Tokyo Night storm red, used for error messages (:h message colours are nvim's
// job, but the message row still needs to look like an error).
const MESSAGE_ERROR_COLOR = [0xf7 / 255, 0x76 / 255, 0x8e / 255, 1.0];
// `msg_show` kinds that are errors (:h ui-messages).
const ERROR_MESSAGE_KINDS = new Set(['emsg', 'echoerr', 'lua_error', 'rpc_error']);
const BG_COLOR = [BG[0], BG[1], BG[2], 1.0];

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
// Neovim source: the same view interface, backed by msgpack-rpc
// docs/nvim-rpc.md explains the protocol details.
// ---------------------------------------------------------------------------

const SPECIAL_KEYS = {
  Enter: 'CR', Tab: 'Tab', Backspace: 'BS', Escape: 'Esc', Delete: 'Del',
  ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  Insert: 'Insert',
};

const MODE_LABELS = {
  n: 'NORMAL', no: 'NORMAL', nov: 'NORMAL', noV: 'NORMAL', niI: 'NORMAL', niR: 'NORMAL',
  i: 'INSERT', ic: 'INSERT', ix: 'INSERT',
  R: 'REPLACE', Rc: 'REPLACE', Rx: 'REPLACE',
  v: 'VISUAL', V: 'V-LINE', '\u0016': 'V-BLOCK',
  s: 'SELECT', S: 'S-LINE', '\u0013': 'S-BLOCK',
  c: 'COMMAND', cv: 'COMMAND', ce: 'COMMAND',
  t: 'TERMINAL',
};

/** Translate a DOM keydown into Nvim's key notation. */
function toNvimKeys(e) {
  const mods = [];
  if (e.metaKey) mods.push('D');
  if (e.ctrlKey) mods.push('C');
  if (e.altKey) mods.push('A');

  const special = SPECIAL_KEYS[e.key];
  if (special) {
    if (e.shiftKey) mods.push('S');
    return `<${mods.map((m) => `${m}-`).join('')}${special}>`;
  }
  if (Array.from(e.key).length !== 1) return null;

  const ch = e.key === '<' ? '<lt>' : e.key;
  if (mods.length === 0) return ch;
  // Ctrl/Cmd/Alt + printable: the shift is already baked into e.key.
  const base = e.key.length === 1 ? e.key : e.key;
  return `<${mods.map((m) => `${m}-`).join('')}${base}>`;
}

class NvimSource {
  /** @param {{input:Function,setCursor:Function,reload:Function,resize:Function,onLines:Function,onState:Function,onReset:Function}} api */
  constructor(api) {
    this.api = api;
    this.lines = [''];
    this.row = 0;          // 0-based, our own coordinates (code points)
    this.col = 0;
    this.byteCol = 0;
    this.mode = 'n';
    this.name = '';
    this.modified = false;
    this.scroll = 0;
    this.wantVCol = -1;
    this.encoder = new TextEncoder();
    this.decoder = new TextDecoder();

    // Bottom chrome, fed by ext_cmdline / ext_messages / msg_showcmd.
    this.chromeRows = 2;      // message/cmdline area, then the status row
    this.cmdline = null;      // { text, pos (bytes), firstc, prompt }
    // Vim's message area is a *list*: msg_show appends (or replaces the last
    // entry when replace_last is set) and msg_clear empties it. Long output
    // such as `:lua for i=1,30 do print(i) end` must keep its earlier lines.
    this.messages = [];       // [{ kind, text }]
    this.showcmd = '';        // pending keys, e.g. "d" or "3x"
  }

  get isEmpty() { return false; }

  /** Insert-like modes get a thin bar, the rest a terminal-style block. */
  get cursorStyle() {
    const m = this.mode;
    return m === 'i' || m === 'ic' || m === 'ix' || m === 'R' || m === 'Rc' || m === 'Rx'
      ? 'bar' : 'block';
  }

  get statusLabel() {
    const label = MODE_LABELS[this.mode] || this.mode.toUpperCase();
    const name = this.name ? this.name.replace(/.*\//, '') : '[No Name]';
    return ` ${label} ${this.modified ? '+' : ''} ${name} `;
  }

  /** Apply a cmdline/message/showcmd patch from the engine. */
  applyUi(patch) {
    if (!patch) return;
    if ('cmdline' in patch) {
      if (patch.cmdline === null) {
        this.cmdline = null;
      } else if (this.cmdline) {
        this.cmdline = { ...this.cmdline, ...patch.cmdline };
      } else {
        this.cmdline = { text: '', pos: 0, firstc: ':', prompt: '', ...patch.cmdline };
      }
      // `pos` is a byte offset into the cmdline text; the grid needs code points.
      this.cmdline.cpPos = this.cpIndex(this.cmdline.text || '', this.cmdline.pos || 0);
    }
    if ('message' in patch) {
      const msg = patch.message;
      if (msg === null) {
        this.messages = [];
      } else if (msg.text) {
        if (msg.replaceLast && this.messages.length) {
          this.messages[this.messages.length - 1] = { kind: msg.kind, text: msg.text };
        } else {
          this.messages.push({ kind: msg.kind, text: msg.text });
        }
      }
    }
    if ('showcmd' in patch) this.showcmd = patch.showcmd || '';
  }

  /** Code-unit prefix of `line` holding `byteCol` bytes -> code point count. */
  cpIndex(line, byteCol) {
    if (!byteCol) return 0;
    const bytes = this.encoder.encode(line);
    if (byteCol >= bytes.length) return Array.from(line).length;
    return Array.from(this.decoder.decode(bytes.subarray(0, byteCol))).length;
  }

  byteOffset(line, cpCol) {
    if (!cpCol) return 0;
    return this.encoder.encode(Array.from(line).slice(0, cpCol).join('')).length;
  }

  handleKey(e) {
    const keys = toNvimKeys(e);
    if (!keys) return false;
    this.api.input(keys);
    return true;
  }

  /** Renderer tells us the visible grid; nvim uses it for wrap/textwidth. */
  noteGrid(cols, rows) {
    if (cols === this.gridCols && rows === this.gridRows) return;
    this.gridCols = cols;
    this.gridRows = rows;
    this.api.resize(cols, rows);
  }

  setCursorAt(row, cpCol) {
    const line = this.lines[row] || '';
    this.api.setCursor(row, this.byteOffset(line, cpCol));
  }

  applyDelta(delta) {
    if (!delta || !Array.isArray(delta.data)) return; // nothing usable: keep view
    // nvim's on_lines reports the *old* range [first, last) plus the new lines
    // that replace it, so the delete count is last - first (new_last is the end
    // of the new range and must not be used here).
    const { first, last, data } = delta;
    const next = this.lines.slice();
    next.splice(first, Math.max(0, last - first), ...data);
    if (next.length === 0) next.push('');
    this.lines = next;
  }

  applyState(state) {
    if (!state) return;
    if (typeof state.mode === 'string') this.mode = state.mode;
    if (typeof state.name === 'string') this.name = state.name;
    if (typeof state.modified === 'boolean') this.modified = state.modified;
    if (typeof state.row === 'number' && state.row >= 1) {
      this.row = Math.min(state.row - 1, this.lines.length - 1);
    }
    if (typeof state.col === 'number') {
      this.byteCol = state.col;
      this.col = this.cpIndex(this.lines[this.row] || '', state.col);
    }
  }
}

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

const FLOATS_PER_INSTANCE = 12;

class TextRenderer {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {Editor|NvimSource} [source] text source; a local Editor by default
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

    // ?zoom=<n> is a dev knob (also handy for screenshots).
    const zoomParam = Number(new URLSearchParams(location.search).get('zoom'));
    this.zoom = Number.isFinite(zoomParam) && zoomParam > 0 ? zoomParam : 1;

    this.source = source || new Editor();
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
      if (this.source.insertText) this.source.insertText(e.data);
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
    const all = this.source.lines;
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
    // the caret can never be drawn past the bottom edge. `chromeRows` reserves
    // space for the engine's cmdline/message row and status row.
    const chromeRows = this.source.chromeRows || 0;
    const firstBaseline = marginY + baselineOffset;
    const visibleRows = Math.max(1, Math.floor(
      (height - marginY * 2 - chromeRows * this.lineH) / lineH));

    const maxScroll = Math.max(0, segs.length - visibleRows);
    this.source.scroll = Math.min(Math.max(0, this.source.scroll), maxScroll);

    this.layout = {
      segs, maxCols, marginX, marginY, lineH, baselineOffset,
      visibleRows, firstBaseline, totalCodePoints, chromeRows,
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
    const { row, col } = this.source;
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
    this.source.row = s.row;
    this.source.col = s.from + Math.min(Math.max(0, vcol), s.to - s.from);
  }

  _scrollCursorIntoView() {
    const { visibleRows } = this.layout;
    const { vrow } = this._visualPos();
    const maxScroll = Math.max(0, this.layout.segs.length - visibleRows);
    let scroll = this.source.scroll;
    if (vrow < scroll) scroll = vrow;
    if (vrow >= scroll + visibleRows) scroll = vrow - visibleRows + 1;
    this.source.scroll = Math.min(Math.max(0, scroll), maxScroll);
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
    const ed = this.source;

    if (!ed.insertText) {
      // Remote source (Neovim): forward the key and let the engine decide.
      if (!ed.handleKey(e)) return;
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

  _onPaste(e) {
    const text = e.clipboardData && e.clipboardData.getData('text/plain');
    if (!text) return;
    this._ensureScene();
    if (this.source.insertText) this.source.insertText(text);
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

  /** One glyph at an exact pen position, placed by quarter-pixel phase. */
  _drawChar(ch, penX, baseline, color) {
    if (ch === ' ') return;
    let origin = Math.floor(penX);
    let sub = Math.round((penX - origin) * 4);
    if (sub === 4) { sub = 0; origin += 1; }
    const g = this.atlas.get(ch, sub);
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
    let cells = 0;
    for (const ch of cps) cells += this._spanOf(ch);
    return cells;
  }

  render() {
    this._ensureScene();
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

    // ---- bottom chrome: cmdline / messages / status (engine sources only)
    let cmdlineCaretX = -1;
    if (L.chromeRows) {
      const statusBaseline = height - Math.round(this.fontPx * 0.45);
      // The row above the status row holds either the cmdline or messages.
      const msgBaseline = statusBaseline - L.lineH;
      const rowTop = (baseline) => Math.round(baseline - L.baselineOffset);
      const fullRow = (baseline) =>
        this._pushRect(0, rowTop(baseline), width, L.lineH, BG_COLOR);

      if (ed.cmdline) {
        // `:`, `/`, `?` prompt with the text typed so far, like a TUI cmdline.
        fullRow(msgBaseline);
        const promptCps = Array.from(`${ed.cmdline.firstc || ''}${ed.cmdline.prompt || ''}`);
        const textCps = Array.from(ed.cmdline.text || '');
        const promptX = L.marginX;
        this._drawRun(promptX, msgBaseline, promptCps, STATUS_COLOR);
        this._drawRun(promptX + this._cellsOf(promptCps) * this.cellW, msgBaseline, textCps, FG);
        const caretCell = this._cellsOf(promptCps) +
          this._cellsOf(textCps.slice(0, ed.cmdline.cpPos || 0));
        cmdlineCaretX = Math.round(promptX + caretCell * this.cellW);
      } else if (ed.messages && ed.messages.length) {
        // Message area: vim draws these in the command area and lets them grow
        // upward; we do the same, painting the background so they stay legible.
        const all = [];
        for (const msg of ed.messages) {
          const color = ERROR_MESSAGE_KINDS.has(msg.kind) ? MESSAGE_ERROR_COLOR
            : (msg.kind === 'return_prompt' ? STATUS_COLOR : FG);
          for (const line of msg.text.replace(/\n+$/, '').split('\n')) all.push({ line, color });
        }
        const maxLines = Math.max(1, Math.floor((msgBaseline - L.marginY) / L.lineH));
        const shown = all.slice(-maxLines);
        const topBaseline = msgBaseline - (shown.length - 1) * L.lineH;
        for (let i = 0; i < shown.length; i++) fullRow(topBaseline + i * L.lineH);
        for (let i = 0; i < shown.length; i++) {
          this._drawLine(topBaseline + i * L.lineH, Array.from(shown[i].line), 0, shown[i].color);
        }
      }

      // Status row: mode + buffer on the left, pending keys on the right.
      if (ed.statusLabel) {
        this._drawLine(statusBaseline, Array.from(ed.statusLabel), 0, STATUS_COLOR);
      }
      // `showcmd` (pending keys) goes on the right, but not while the cmdline
      // is open: nvim reports the ':' there and the cmdline already shows it.
      if (ed.showcmd && !ed.cmdline) {
        const cps = Array.from(ed.showcmd);
        const x = width - L.marginX - this._cellsOf(cps) * this.cellW;
        this._drawRun(x, statusBaseline, cps, FG);
      }
    }

    // Caret: cmdline caret wins; otherwise thin bar (insert-like) or block.
    if (cmdlineCaretX >= 0 && this.focused && this.caretPhase === 0) {
      const statusBaseline = height - Math.round(this.fontPx * 0.45);
      const baseline = statusBaseline - L.lineH;
      this._pushRect(cmdlineCaretX,
        Math.round(baseline - atlas.capHeight),
        Math.max(1, Math.round(this.dpr)),
        Math.round(atlas.capHeight + atlas.descent), FG);
    } else if (!ed.cmdline && this.focused && this.caretPhase === 0) {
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

/** Start headless nvim and hand the renderer a remote text source. */
async function connectNvim(renderer) {
  renderer._ensureScene();
  const L = renderer.layout;
  const cols = Math.max(1, L.maxCols);
  const rows = Math.max(1, L.visibleRows);

  const started = await window.nvimApi.start(cols, rows);
  if (!started || !started.ok) {
    throw new Error(started && started.reason ? started.reason : 'nvim:start failed');
  }

  const src = new NvimSource(window.nvimApi);
  src.lines = started.lines && started.lines.length ? started.lines : [''];
  src.gridCols = cols;
  src.gridRows = rows;
  src.applyState(started.state);

  window.nvimApi.onLines((delta) => {
    src.applyDelta(delta);
    renderer.invalidate();
  });
  window.nvimApi.onState((state) => {
    src.applyState(state);
    renderer.invalidate();
  });
  window.nvimApi.onUi((patch) => {
    src.applyUi(patch);
    renderer.invalidate();
  });
  window.nvimApi.onReset((payload) => {
    if (!payload) return;
    src.lines = payload.lines && payload.lines.length ? payload.lines : [''];
    src.applyState(payload.state);
    renderer.invalidate();
  });
  window.nvimApi.onExit((reason) => {
    src.name = `nvim: ${reason || 'exited'}`;
    renderer.invalidate();
  });

  renderer.source = src;
  renderer.invalidate();
  window.__boot = 'ready';
  console.log(`engine: ${started.engine}`);
  return src;
}

async function boot() {
  window.__boot = 'start';
  const canvas = document.getElementById('screen');
  // Make sure the webfont is decoded before measuring or rasterising.
  await document.fonts.load(`${BASE_FONT_PX}px "${FONT_FAMILY}"`);
  await document.fonts.ready;
  window.__boot = 'fonts-ready';

  const renderer = new TextRenderer(canvas);
  let lastDpr = window.devicePixelRatio || 1;

  window.__boot = 'renderer-ready';
  const engine = new URLSearchParams(location.search).get('engine');
  if (engine === 'nvim' && window.nvimApi) {
    await connectNvim(renderer).catch((err) => {
      console.warn('nvim engine unavailable, using the built-in editor:', err && err.message);
    });
  }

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

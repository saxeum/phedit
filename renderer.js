'use strict';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const FONT_FAMILY = 'Monofur NFM';

// Tokyo Night "storm".
const BG = [0x24 / 255, 0x28 / 255, 0x3b / 255];       // #24283b
const FG = [0xc0 / 255, 0xca / 255, 0xf5 / 255, 1.0];  // #c0caf5

const BASE_FONT_PX = 16;   // CSS px at zoom 1
const LINE_HEIGHT_EM = 1.45;
const MARGIN_LEFT_EM = 1.75;
const MARGIN_TOP_EM = 2.2;
const ATLAS_SIZE = 2048;

const DEBUG = new URLSearchParams(location.search).has('debug');

const CONTENT = [
  'monofur nerd font mono / webgl2 / tokyo night storm',
  '',
  'The quick brown fox jumps over the lazy dog.',
  'THE QUICK BROWN FOX JUMPS OVER THE LAZY DOG 0123456789',
  '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~',
  '',
  'fn render(gl: &Gl, dpr: f32) -> Result<(), Error> {',
  '    // glyphs are rasterised once at device resolution, packed',
  '    // into an atlas, then blitted 1:1 at the exact pen position',
  '    let atlas = Atlas::build(FONT, dpr)?;',
  '    for line in &self.lines { atlas.draw(line)?; }',
  '    Ok(())',
  '}',
  '',
  '\u2501\u2501\u2501 \u2581\u2582\u2583\u2584\u2585\u2586\u2587\u2588 \u2591\u2592\u2593\u2588 \u250c\u2500\u252c\u2500\u2510 \u2713 \u2717 \u2192 \u2190 \u2191 \u2193',
  '\u2801\u2802\u2804\u2830\u2880\u2820\u2810\u2808 \u{f0219} \u{f0622} \u{f0105} \u{f06e8} \u{f121} \u{f1617}',
  '',
  'cmd +/- to change size, cmd 0 to reset',
];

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

    const fm = measureCtx.measureText('Mg\u00c5|');
    this.ascent = fm.fontBoundingBoxAscent;
    this.descent = fm.fontBoundingBoxDescent;

    this.size = ATLAS_SIZE;
    this.glyphs = new Map();
    this.advances = new Map();

    // Shelf packer state.
    this._shelfX = 0;
    this._shelfY = 0;
    this._shelfH = 0;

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

    // Base attribute state (the VAO is created once and never changes).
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
    this.dpr = 0;
    this.fontPx = 0;
    this.cellW = 0;
    this.lineH = 0;
    this.atlas = null;
    this.dirty = true;

    this._onResize = () => { this.dirty = true; };
    window.addEventListener('resize', this._onResize);
    window.addEventListener('keydown', (e) => this._onKey(e));

    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
    });
    // All GPU state is gone; the cheapest correct recovery is a reload.
    canvas.addEventListener('webglcontextrestored', () => location.reload());
  }

  _onKey(e) {
    if (!(e.metaKey || e.ctrlKey)) return;
    const key = e.key;
    if (key === '=' || key === '+') this.setZoom(this.zoom * 1.1);
    else if (key === '-' || key === '_') this.setZoom(this.zoom / 1.1);
    else if (key === '0') this.setZoom(1);
    else return;
    e.preventDefault();
  }

  setZoom(z) {
    this.zoom = Math.min(4, Math.max(0.5, z));
    this.fontPx = 0; // force re-rasterisation
    this.dirty = true;
  }

  /** Recreate canvas backing store + metrics when DPR or zoom changed. */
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
    this.dirty = true;
  }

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

  _wrap(maxCols) {
    // Everything is counted in code points, never UTF-16 units: nerd font
    // icons live in the supplementary plane and are two units wide as JS
    // strings but exactly one cell wide on screen.
    const cols = (s) => Array.from(s).length;
    const out = [];
    for (const raw of CONTENT) {
      if (cols(raw) <= maxCols) { out.push(raw); continue; }
      // Greedy word wrap, preserving the original indentation.
      let indent = raw.match(/^ */)[0].length;
      indent = Math.min(indent, Math.floor(maxCols / 4));
      let line = '';
      for (const word of raw.slice(indent).split(' ')) {
        const candidate = line ? `${line} ${word}` : word;
        if (indent + cols(candidate) <= maxCols) {
          line = candidate;
        } else {
          if (line) out.push(' '.repeat(indent) + line);
          line = word;
        }
      }
      out.push(' '.repeat(indent) + line);
    }
    return out;
  }

  _layout() {
    const gl = this.gl;
    const atlas = this.atlas;
    const width = this.canvas.width;
    const height = this.canvas.height;

    const marginX = Math.round(this.fontPx * MARGIN_LEFT_EM);
    const marginY = Math.round(this.fontPx * MARGIN_TOP_EM);
    const maxCols = Math.max(1, Math.floor((width - marginX * 2) / this.cellW));
    const lines = this._wrap(maxCols);

    // Centre the baseline band inside each line box.
    const baselineOffset = Math.round(this.atlas.ascent +
      (this.lineH - (atlas.ascent + atlas.descent)) / 2);

    this.instanceCount = 0;
    // Exact upper bound: one instance per code point on screen.
    let maxInstances = 1;
    for (const l of lines) maxInstances += Array.from(l).length;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    if (this.instanceCapacity < maxInstances) {
      this.instanceCapacity = maxInstances;
      this.instanceData = new Float32Array(maxInstances * FLOATS_PER_INSTANCE);
      gl.bufferData(gl.ARRAY_BUFFER, this.instanceData.byteLength, gl.DYNAMIC_DRAW);
    }

    for (let row = 0; row < lines.length; row++) {
      const baseline = marginY + row * this.lineH + baselineOffset;
      if (baseline > height) break;
      const line = lines[row];
      let col = 0;
      for (const ch of line) {
        const span = Math.max(1, Math.round(atlas.advanceOf(ch) / this.cellW));
        if (ch === ' ') { col += span; continue; }

        // True pen position, then split into an integer origin plus a
        // quarter-pixel phase. Even spacing, no blur, no glyph is squeezed
        // into a rounded cell.
        const penX = marginX + col * this.cellW;
        let origin = Math.floor(penX);
        let sub = Math.round((penX - origin) * 4);
        if (sub === 4) { sub = 0; origin += 1; }

        const g = atlas.get(ch, sub);
        if (g) this._pushGlyph(origin, baseline, g, FG);
        col += span;
      }
    }

    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.instanceData, 0,
                     this.instanceCount * FLOATS_PER_INSTANCE);
  }

  render() {
    this._syncSurface();
    if (!this.dirty) return;
    this.dirty = false;

    const gl = this.gl;
    const w = this.canvas.width;
    const h = this.canvas.height;
    gl.viewport(0, 0, w, h);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.clearColor(BG[0], BG[1], BG[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    this._layout();
    if (this.instanceCount === 0) return;

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.atlas.texture);
    gl.uniform1i(this.uAtlas, 0);
    gl.uniform2f(this.uViewport, w, h);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.instanceCount);
    gl.bindVertexArray(null);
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
      renderer.dirty = true;
    }
    renderer.render();
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  // Expose for debugging from devtools only.
  window.__textRenderer = renderer;
}

boot().catch((err) => {
  console.error(err);
  document.body.style.cssText =
    'color:#c0caf5;font:14px monospace;padding:24px;background:#24283b';
  document.body.textContent = `renderer failed: ${err && err.message}`;
});

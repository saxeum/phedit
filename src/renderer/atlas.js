'use strict';

// Dual-mode module: `require()` in Node (unit tests), `window.Phedit.<name>` in
// the renderer. The renderer is loaded as classic scripts (no build step, and
// ES modules do not work over file://), so each module is an IIFE that exports
// to a namespace. Load order lives in index.html. See docs/testing.md.

(function () {
  const IS_NODE = typeof module === 'object' && module.exports;
  const deps = IS_NODE
    ? { constants: require('./constants') }
    : window.Phedit;
  const { FONT_FAMILY, ATLAS_SIZE } = deps.constants;
  // ---------------------------------------------------------------------------
  // Glyph atlas: Canvas2D rasterisation -> RGBA8 texture, shelf packed
  // ---------------------------------------------------------------------------

  class GlyphAtlas {
    /**
     * @param {WebGL2RenderingContext} gl
     * @param {number} fontPx exact device-pixel font size
     * @param {'regular'|'bold'|'italic'} face highlight face to rasterise
     */
    constructor(gl, fontPx, face = 'regular') {
      this.gl = gl;
      this.fontPx = fontPx;
      this.face = face;
      // Same font family, different CSS weight/style: the face is part of the
      // cache key, so one atlas per face per size (docs/grid-ui.md phase 3).
      const style = face === 'italic' ? 'italic ' : '';
      const weight = face === 'bold' ? 'bold ' : '';
      this.font = `${style}${weight}${fontPx}px "${FONT_FAMILY}"`;
      // Supersampling factor: glyphs are rasterised at this multiple and box
      // downsampled into the tile in 2:1 steps (see _rasterise). Chromium's
      // canvas text deposits 38% more ink than the glyph outline at 1x; 8x with
      // chained 2:1 steps lands within 3% of it and matches the native
      // rasteriser's edge profile (measured on 'o': mass 199.3 against
      // FreeType's 193.3, core 60% against 63%, AA 31% against 28%). Boot to
      // first frame is unchanged at 53 tiles (375-440 ms either way).
      // Must be a power of two: drawImage is only a true box filter at 2:1.
      this.ss = 8;
      this.bigFont = `${style}${weight}${fontPx * this.ss}px "${FONT_FAMILY}"`;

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

      const ss = this.ss;
      let canvas = document.createElement('canvas');
      canvas.width = w * ss;
      canvas.height = h * ss;
      const ctx = canvas.getContext('2d');
      ctx.font = this.bigFont;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = '#ffffff';
      // Pen lands exactly on its subpixel phase at the supersampled scale.
      ctx.fillText(ch, (-x0 + phase) * ss, -y0 * ss);

      // Downsample in 2:1 steps, because that is the only ratio where
      // drawImage is an exact box filter. A single 3:1 or 4:1 downscale aliases
      // instead: measured on 'o', one 4:1 step gives a *harder* image than 2:1
      // (90% and 79% fully-opaque ink against 67%), while chaining 2:1 steps
      // converges on the true coverage (61% at 4x, against FreeType's 63%).
      // The tile stays one device pixel per texel, so quads blit 1:1.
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
  const api = { GlyphAtlas };
  if (IS_NODE) module.exports = api;
  else (window.Phedit = window.Phedit || {}).atlas = api;
})();

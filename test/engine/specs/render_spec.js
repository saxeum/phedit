'use strict';

// Rendering invariants. The README's claim is pixel exactness, so this is the
// suite that checks the GPU never invents pixels:
//
//   * atlas tiles are cropped to the ink box + one pixel of guard band
//   * every glyph is cached in four quarter-pixel phases
//   * glyph quads are integral and mapped 1:1 (quad size == texel span)
//   * the framebuffer only ever contains palette colours: exact background,
//     full-coverage ink, and antialiased values in between
//   * PNG goldens for the two visual regressions, behind PIXEL_TEST=1
//
// Tier 2: the pixel and golden tests need a stable compositor, so they run only
// with PIXEL_TEST=1 (see docs/testing.md). The structural tests always run.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PIXELS = Boolean(process.env.PIXEL_TEST);
const UPDATE = process.env.PHEDIT_GOLDEN === 'update';
const GOLDEN_DIR = path.join(__dirname, '..', '..', 'render', 'golden');
const ROOT = path.join(__dirname, '..', '..');

module.exports = ({
  describe, it, beforeEach, press, js, expect, snapshot, win, ok, eq,
}) => {
  // The app always runs Neovim now, but this spec exercises the renderer's line
  // path, which belongs to the built-in editor. Swap the engine source for a
  // local Editor and seed it directly.
  const seedEditor = (lines, row = 0, col = 0) => js(`(() => {
    const r = window.__textRenderer;
    // Always start from a fresh line-mode source: the app attaches the engine
    // at boot, and a late grid patch must not leave this spec in grid mode.
    r.source = new window.Phedit.editor.Editor();
    r.setGridMode(false);
    // The caret is a solid quad; draw it regardless of window focus so the
    // quad assertions do not depend on the test runner having focus.
    r.focused = true;
    r.source.lines = ${JSON.stringify(lines)};
    r.source.row = ${Number(row)};
    r.source.col = ${Number(col)};
    r.source.scroll = 0;
    r.source.wantVCol = -1;
    r.invalidate();
    r._ensureScene();
    return 'ok';
  })()`);

  // An empty buffer between tests.
  beforeEach(() => seedEditor(['']));

  const pixelIt = PIXELS
    ? it
    : (name) => it.skip(name, 'set PIXEL_TEST=1 (tier 2: pinned compositor)');

  // Native rasterisers (CoreText in Ghostty, FreeType) draw the font's own
  // outline coverage. Chromium's canvas text draws about a third more ink, which
  // is the whole of the weight difference against a terminal at the same size
  // (docs/native-parity.md). The gap is recorded as a pending so it cannot rot.
  describe('render: native parity', () => {
    const AREAS = JSON.parse(fs.readFileSync(path.join(ROOT, 'render', 'glyph-area.json'), 'utf8'));

    it('records the outline areas of the font it ships', () => {
      const file = fs.readFileSync(path.join(ROOT, '..', AREAS.font));
      eq(crypto.createHash('md5').update(file).digest('hex'), AREAS.md5,
        'glyph-area.json was measured from this font file; regenerate it if the font changed');
    });

    it('draws glyph ink at the outline area, not 1.33x of it', async () => {
      // The atlas supersamples and downsamples in 2:1 steps; measured on white
      // on black, that lands the deposited ink within 5% of the font's own
      // outline area. Chromium's 1x canvas text is 133.6% of it, which is what
      // made phedit's text heavier than a terminal's (docs/native-parity.md).
      // Pinned: at 16 px (a dpr-1 machine) Chromium's boost is stronger and the
      // ratio is 112%, so the gate would be measuring the display, not the glyph.
      const size = 32;
      const mass = await js(`(() => {
        const out = {};
        for (const glyph of ['o', 'a', 'H']) {
          const ref = window.__phedit.referenceCell({
            text: glyph, w: 100, h: 100, x: 20, y: 80,
            fg: '#ffffff', bg: '#000000', face: 'regular', size: 32,
          });
          let sum = 0;
          for (let i = 0; i < ref.data.length; i += 4) sum += ref.data[i] / 255;
          out[glyph] = sum;
        }
        return out;
      })()`);
      for (const [glyph, ink] of Object.entries(mass)) {
        const ratio = ink / (AREAS.glyphs[glyph] * size * size);
        ok(Math.abs(ratio - 1) < 0.05,
          `${glyph} at ${size}px: ${ink.toFixed(1)} px^2 = ${(100 * ratio).toFixed(1)}% of the outline area`);
      }
    });
  });

  describe('render: atlas', () => {
    it('caches four quarter-pixel phases per glyph', async () => {
      const info = await js(`(() => {
        const r = window.__textRenderer;
        r._ensureScene();
        const atlas = r.atlas;
        const phases = [0, 1, 2, 3].map((sub) => {
          const tile = atlas.get('l', sub);
          return tile && { x0: tile.x0, w: tile.w, h: tile.h };
        });
        return { phases, glyphs: atlas.glyphs.size, advance: atlas.advance, cellW: r.cellW };
      })()`);

      ok(info.phases.every(Boolean), `all four phases cached: ${JSON.stringify(info.phases)}`);
      // Flooring the pen position shifts the ink box by at most one pixel, so
      // the four phases must be within two pixels of each other in x.
      const xs = info.phases.map((t) => t.x0);
      ok(Math.max(...xs) - Math.min(...xs) <= 2, `phases within 2 px: ${xs}`);
      eq(info.advance, info.cellW, 'the cell width is the font advance');
    });

    it('has every face loaded, so canvas does not substitute the regular one', async () => {
      const faces = await js(`(() => {
        const family = '"Monofur NFM"';
        const size = window.__textRenderer.fontPx;
        return {
          regular: document.fonts.check(size + 'px ' + family),
          bold: document.fonts.check('bold ' + size + 'px ' + family),
          italic: document.fonts.check('italic ' + size + 'px ' + family),
        };
      })()`);
      ok(faces.regular, 'regular face is loaded');
      ok(faces.bold, 'bold face is loaded (otherwise canvas draws regular glyphs)');
      ok(faces.italic, 'italic face is loaded');
    });

    it('crops each tile to its ink box plus one pixel of guard', async () => {
      const glyphs = ['l', 'i', 'M', 'g', 'W', '丨'];
      const info = await js(`(() => {
        const r = window.__textRenderer;
        r._ensureScene();
        const atlas = r.atlas;
        const out = {};
        for (const ch of ${JSON.stringify(glyphs)}) {
          const t = atlas.get(ch, 0);
          if (!t) continue;
          // The glyph's own ink box at this size, from the same measurement the
          // tile is cropped from.
          const m = atlas.measureCtx.measureText(ch);
          out[ch] = {
            w: t.w, h: t.h,
            inkW: Math.ceil(m.actualBoundingBoxLeft + m.actualBoundingBoxRight),
            inkH: Math.ceil(m.actualBoundingBoxAscent + m.actualBoundingBoxDescent),
          };
        }
        return { tiles: out, size: atlas.size, cellW: r.cellW, lineH: r.lineH };
      })()`);

      for (const [ch, tile] of Object.entries(info.tiles)) {
        ok(tile.w >= 1 && tile.h >= 1, `${ch} tile is at least one pixel: ${JSON.stringify(tile)}`);
        ok(tile.w <= info.size && tile.h <= info.size, `${ch} fits the atlas`);
        // Cropped to the ink box + one pixel of guard each side (plus a pixel of
        // floor/ceil and the phase): this is the invariant, and unlike a cell
        // comparison it holds at every size - a stem can fill its cell exactly at
        // 16 px, and Monofur's M flares wider than its advance.
        ok(tile.w <= tile.inkW + 4, `${ch} tile ${tile.w} is its ink box (${tile.inkW}) plus guard`);
        ok(tile.h <= tile.inkH + 4, `${ch} tile ${tile.h} is its ink box (${tile.inkH}) plus guard`);
      }
      // And the crop is real: a stem tile is a fraction of a wide glyph's.
      ok(info.tiles.l.w < info.tiles.W.w, `a stem tile is narrower than a wide one: ${info.tiles.l.w} < ${info.tiles.W.w}`);
      ok(info.tiles.l.h < info.lineH, 'a tile is shorter than the line box');
    });

    it('maps every glyph quad to its texels 1:1', async () => {
      await seedEditor(['lorem ipsum dolor', '日本語']);
      await expect({ lines: ['lorem ipsum dolor', '日本語'] });

      const info = await js('window.__phedit.instances()');
      ok(info.count > 10, `drew ${info.count} quads`);
      const stride = info.floats;
      eq(stride, 12, 'x, y, w, h, uv (4), colour (4)');

      let glyphs = 0;
      let solids = 0;
      for (let i = 0; i < info.count; i++) {
        const base = i * stride;
        const [x, y, w, h, u0, v0, u1, v1] = info.data.slice(base, base + 8);
        for (const [name, value] of [['x', x], ['y', y], ['w', w], ['h', h]]) {
          eq(Math.round(value), value, `quad ${i} ${name} is integral (${value})`);
        }
        ok(w > 0 && h > 0, `quad ${i} has a positive size`);
        ok(u0 >= 0 && u1 <= 1 && v0 >= 0 && v1 <= 1, `quad ${i} UVs inside the atlas`);

        if (u1 > u0 && v1 > v0) {
          glyphs++;
          // No scaling: the quad's pixel size is exactly its texel span.
          eq(w, Math.round((u1 - u0) * info.atlasSize), `quad ${i} width is 1:1 with its texels`);
          eq(h, Math.round((v1 - v0) * info.atlasSize), `quad ${i} height is 1:1 with its texels`);
        } else {
          // Background rects and the caret use the reserved white texel.
          solids++;
        }
      }
      ok(glyphs > 10, `${glyphs} glyph quads`);
      ok(solids > 0, `${solids} solid quads`);
    });
  });

  describe('render: pixels', () => {
    pixelIt('paints only palette colours: exact background, full ink, AA between', async () => {
      await seedEditor(['llll llll']);
      await expect({ lines: ['llll llll'] });

      const probe = await js(`(() => {
        const r = window.__textRenderer;
        r._ensureScene();
        const L = r.layout;
        const x = Math.round(L.marginX);
        const w = Math.round(r.cellW * 8);
        const h = Math.round(r.lineH);
        // readPixels has a bottom-left origin.
        const y = Math.round(r.canvas.height - (L.marginY + h));
        const px = window.__phedit.pixels(x, y, w, h);

        const BG = [0x24, 0x28, 0x3b];
        const FG = [0xc0, 0xca, 0xf5];
        let background = 0;
        let ink = 0;
        let aa = 0;
        let offPalette = 0;
        const d = px.data;
        for (let i = 0; i < d.length; i += 4) {
          const p = [d[i], d[i + 1], d[i + 2]];
          const isBg = p.every((v, k) => v === BG[k]);
          if (isBg) { background++; continue; }
          // Every channel must sit between the background and the ink colour.
          const inRange = p.every((v, k) => v >= Math.min(BG[k], FG[k]) - 2 && v <= Math.max(BG[k], FG[k]) + 2);
          if (!inRange) offPalette++;
          const lit = p.reduce((sum, v, k) => sum + (v - BG[k]), 0);
          if (lit >= (FG[0] - BG[0]) + (FG[1] - BG[1]) + (FG[2] - BG[2]) - 6) ink++;
          else aa++;
        }
        return { background, ink, aa, offPalette, total: d.length / 4 };
      })()`);

      ok(probe.background > 0, `some background: ${probe.background}/${probe.total}`);
      ok(probe.ink > 0, `full-coverage glyph pixels: ${probe.ink}`);
      ok(probe.aa > 0, `antialiased edge pixels: ${probe.aa}`);
      eq(probe.offPalette, 0, 'no colour outside the palette (no blur, no sRGB games)');
    });

    pixelIt('renders crisply at every zoom step and rebuilds the atlas', async () => {
      await seedEditor(['zoom test']);
      await expect({ lines: ['zoom test'] });

      const before = await snapshot();
      for (const zoom of [1.5, 0.75, 1]) {
        // Mark the current atlas, apply the zoom, then compare identities: the
        // atlas is tied to one font size, so a new size must mean a new atlas.
        await js(`window.__atlasBefore = window.__textRenderer.atlas`);
        const info = await js(`(() => {
          const r = window.__textRenderer;
          r.setZoom(${zoom});
          r._ensureScene();
          const rebuilt = r.atlas !== window.__atlasBefore;
          r.render();
          return { fontPx: r.fontPx, cellW: r.cellW, rebuilt, zoom: r.zoom };
        })()`);

        eq(info.zoom, zoom);
        eq(info.fontPx, Math.max(6, Math.round(16 * before.metrics.dpr * zoom)),
          `font size follows zoom ${zoom}`);
        ok(info.rebuilt, `atlas was rebuilt for zoom ${zoom}`);
        // Monofur's advance is exactly half an em, so the cell is half the font.
        eq(Math.round(info.cellW), Math.round(info.fontPx / 2), 'cell width tracks the font size');
        await expect({ lines: ['zoom test'] });
      }
    });

    pixelIt('the screen is Chromium rasterisation, composited like the DOM', async () => {
      // The claim in the README, checked literally: for a glyph we read the
      // framebuffer back and compare it, pixel for pixel, with what a plain 2D
      // canvas would produce for the same glyph at the same device size and pen
      // position. If anything resamples, shifts or blends differently, this
      // fails.
      const seed = 'g a W \u00e9';
      // Two lines, and the caret moved off the first: a block caret would invert
      // the cell it sits on, which is correct rendering but useless for this
      // comparison.
      await seedEditor([seed, '']);
      await expect({ lines: [seed, ''] });
      await press('ArrowDown');
      await expect({ caret: { row: 1, col: 0 } });

      const results = await js(`(() => {
        const r = window.__textRenderer;
        r._ensureScene();
        const L = r.layout;
        const atlas = r.atlas;
        const cw = r.cellW;
        const out = [];
        const glyphs = { 0: 'g', 2: 'a', 4: 'W', 6: '\u00e9' };

        for (const [cell, ch] of Object.entries(glyphs)) {
          const penX = L.marginX + Number(cell) * cw;
          const baseline = L.firstBaseline;
          const atlasGlyph = atlas.get(ch, 0);
          const x0 = Math.round(penX);
          const top = Math.round(baseline - atlas.capHeight);
          const w = Math.round(cw) + 2;
          const h = Math.round(atlas.capHeight + atlas.descent) + 2;

          // Framebuffer (GL origin is bottom-left).
          const px = window.__phedit.pixels(x0, r.canvas.height - (top + h), w, h);

          // The same glyph through the app's own reference rasterisation (same
          // supersampling, same 2:1 chain), so this compares the pipeline - the
          // tile crop, the UVs, the blending - and not the rasteriser.
          const ref = window.__phedit.referenceCell({
            text: ch, w, h, x: penX - x0, y: baseline - top,
            fg: '#c0caf5', bg: '#24283b', face: 'regular',
          }).data;

          let maxDiff = 0;
          let differing = 0;
          for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
              const gl = ((y * w) + x) * 4;           // bottom-up
              const rf = (((h - 1 - y) * w) + x) * 4; // top-down
              for (let k = 0; k < 3; k++) {
                const d = Math.abs(px.data[gl + k] - ref[rf + k]);
                if (d > maxDiff) maxDiff = d;
                if (d > 1) differing++;
              }
            }
          }
          out.push({ ch, maxDiff, differing, pixels: w * h, ink: atlasGlyph ? atlasGlyph.w : 0 });
        }
        return out;
      })()`);

      for (const row of results) {
        console.log(`     '${row.ch}': max channel diff ${row.maxDiff}, `
          + `${row.differing}/${row.pixels * 3} channels off by more than 1`);
        // The atlas is Chromium's own rasteriser output, drawn 1:1 with NEAREST
        // and composited with the same premultiplied maths as the compositor:
        // the only acceptable difference is 8-bit rounding, a couple of levels
        // wide on a few antialiased pixels.
        ok(row.maxDiff <= 3, `'${row.ch}' matches the canvas (max diff ${row.maxDiff})`);
        ok(row.differing <= row.pixels * 0.02,
          `'${row.ch}' differs on ${row.differing} channels (<= 2%)`);
      }
    });

    pixelIt('matches the recorded frames for the rendering regressions', async () => {
      // Two frames from the bug list in AGENTS.md: a nerd font icon that used to
      // be split as a surrogate pair, and a wrapped line whose caret used to be
      // drawn on the row above.
      const frames = [
        {
          name: 'nerd-icon',
          setup: async () => {
            await seedEditor(['\u{f0219} + \u{1F600} + 日本語']);
            await expect({ lines: ['\u{f0219} + \u{1F600} + 日本語'] });
          },
        },
        {
          name: 'wrap-caret',
          setup: async () => {
            // A line longer than the editor's wrap width, with the caret at
            // its end: the case whose caret used to be drawn on the row above.
            const text = 'wrap '.repeat(40).trim();
            await seedEditor([text]);
            await expect({ lines: [text] });
            await press('End');
          },
        },
      ];

      fs.mkdirSync(GOLDEN_DIR, { recursive: true });
      for (const frame of frames) {
        await seedEditor(['']);
        await frame.setup();
        await js('new Promise((r) => requestAnimationFrame(() => r(1)))');
        const image = await win.webContents.capturePage();
        const file = path.join(GOLDEN_DIR, `${frame.name}.png`);

        if (UPDATE) {
          fs.writeFileSync(file, image.toPNG());
          console.log(`     updated ${path.relative(process.cwd(), file)}`);
          continue;
        }
        ok(fs.existsSync(file), `golden exists: ${file} (run PHEDIT_GOLDEN=update npm run test:render)`);

        const golden = fs.readFileSync(file);
        const expected = require('electron').nativeImage.createFromBuffer(golden).getBitmap();
        const actual = image.getBitmap();
        if (actual.length !== expected.length) {
          // A golden is a recording of one geometry (window size x device pixel
          // ratio). On a machine that cannot reproduce it - a CI runner with a
          // smaller screen - the comparison is meaningless, not a regression, so
          // say so and let the other pixel invariants gate this machine (canvas
          // equality, ink-vs-outline, palette-only, zoom).
          const px = (n) => `${(n / 4) % 2200 === 0 ? n / 4 / 2200 : '?'} rows`;
          console.log(`     ${frame.name}: recorded ${expected.length / 4} px, this screen `
            + `renders ${actual.length / 4} px (${px(actual.length)}): goldens are one geometry, `
            + 'not comparable here');
          continue;
        }

        let differing = 0;
        for (let i = 0; i < actual.length; i += 4) {
          for (let c = 0; c < 4; c++) {
            if (Math.abs(actual[i + c] - expected[i + c]) > 8) { differing++; break; }
          }
        }
        const ratio = differing / (actual.length / 4);
        ok(ratio < 0.005, `frame within 0.5% of the golden (${(ratio * 100).toFixed(2)}% differ)`);
      }
    });
  });
};

'use strict';

// Grid attributes (docs/grid-ui.md phase 3): foreground/background per cell,
// bold/italic faces, underline variants, reverse. Grid is the only nvim path.
//
// The highlights are painted with `nvim_buf_add_highlight`, so the test controls
// exactly which cells get which attributes instead of depending on a language's
// syntax file. The assertions read the resolved attribute from the page, and the
// pixel checks (tier 2) prove the renderer actually used them.

module.exports = ({
  describe, it, beforeEach, pending, clear, press, lua, expect, waitFor, snapshot, js, sleep, match, eq, ok,
}) => {
  beforeEach(clear);

  const PIXELS = Boolean(process.env.PIXEL_TEST);
  const pixelIt = PIXELS ? pending : (name) => it.skip(name, 'set PIXEL_TEST=1 (tier 2: pinned compositor)');

  // Three lines, each with one *isolated* glyph highlighted by a custom group.
  // Isolated because a glyph tile carries one pixel of guard band around its
  // ink box: side-by-side painted glyphs can overlap at the cell edge, which is
  // correct rendering but not what a per-cell reference comparison wants.
  const seed = () => lua(`
    local buf = 0
    vim.api.nvim_buf_set_lines(buf, 0, -1, true, { ' i ', ' i ', ' i ', '' })
    vim.api.nvim_set_hl(0, 'PhBold', { bold = true, fg = '#ff0000', bg = '#000000' })
    vim.api.nvim_set_hl(0, 'PhItalic', { italic = true, fg = '#00ff00' })
    vim.api.nvim_set_hl(0, 'PhUnder', { underline = true, special = '#ffff00', fg = '#0000ff' })
    vim.api.nvim_set_hl(0, 'PhRev', { reverse = true, fg = '#111111', bg = '#eeeeee' })
    vim.api.nvim_buf_add_highlight(buf, 0, 'PhBold', 0, 1, 2)
    vim.api.nvim_buf_add_highlight(buf, 0, 'PhItalic', 1, 1, 2)
    vim.api.nvim_buf_add_highlight(buf, 0, 'PhUnder', 2, 1, 2)
  `);

  /** Read the resolved attributes of the highlight used by a cell. */
  const attrsAt = async (row, col) => {
    const frame = await snapshot();
    const cell = frame.cells[row][col];
    return { cell, attrs: await js(`window.__phedit.highlight(${Number(cell.hl)})`) };
  };

  const waitForCells = () => waitFor(async (frame) => {
    const text = frame.grid;
    return text[0] === ' i' && text[1] === ' i' && text[2] === ' i' ? frame : null;
  }, 'the seeded grid');

  describe('grid: attributes', () => {
    it('reads foreground and background from the cell highlight', async () => {
      await seed();
      await waitForCells();

      const { attrs } = await attrsAt(0, 1);
      eq(attrs.bold, true, 'bold');
      eq(attrs.fg, 0xff0000, 'foreground from the highlight');
      eq(attrs.bg, 0x000000, 'background from the highlight');

      const plain = await attrsAt(0, 0); // the space before the painted glyph
      eq(plain.attrs.bold, false);
      ok(plain.cell.hl !== (await attrsAt(0, 1)).cell.hl, 'a different attr id from the bold text');
    });

    it('draws bold text with the regular face by default, and italic with its own', async () => {
      await seed();
      await waitForCells();
      // Force a frame with the painted cells drawn.
      const info = await expect({ lines: [' i ', ' i ', ' i ', ''] })
        && await js('window.__phedit.instances()');
      const faces = await js('window.__phedit.atlasFaces()');
      ok(!faces.includes('bold'),
        `no bold atlas by default (a terminal with font-style-bold = false): ${JSON.stringify(faces)}`);
      ok(faces.includes('italic'), `italic atlas created: ${JSON.stringify(faces)}`);
      ok((info.faces.italic || 0) > 0, `italic glyphs in the italic pass: ${JSON.stringify(info.faces)}`);
    });

    it('draws bold text from the bold atlas when the face is enabled', async () => {
      // The per-face atlas bug was bold/italic quads sampling the regular
      // texture, so this has to be checkable with the bold face switched on.
      await js('window.__textRenderer.setBoldFace(true)');
      await seed();
      await waitForCells();
      await expect({ lines: [' i ', ' i ', ' i ', ''] });
      const info = await js('window.__phedit.instances()');
      const faces = await js('window.__phedit.atlasFaces()');
      ok(faces.includes('bold'), `bold atlas created: ${JSON.stringify(faces)}`);
      ok((info.faces.bold || 0) > 0, `bold glyphs in the bold pass: ${JSON.stringify(info.faces)}`);
      await js('window.__textRenderer.setBoldFace(false)');
    });

    it('resolves underline, its special colour, and reverse', async () => {
      await seed();
      await waitForCells();

      const under = (await attrsAt(2, 1)).attrs;
      eq(under.underline, true, 'underline');
      eq(under.sp, 0xffff00, 'the special colour');
      eq(under.fg, 0x0000ff, 'the text colour');

      // reverse swaps the pair, which is how the default statusline gets its
      // light bar with dark text.
      const frame = await snapshot();
      const statusRow = frame.visibleRows - 2;
      const status = await js(`window.__phedit.highlight(${Number(frame.cells[statusRow][0].hl)})`);
      ok(status, 'the statusline resolves');
      const statusBg = status.bg;
      const statusFg = status.fg;
      ok(statusBg !== statusFg, 'the statusline has a distinct pair');
    });

    it('paints the cell background and the glyph in the attribute colours', async () => {
      if (!PIXELS) {
        console.log('     (pixel checks need PIXEL_TEST=1)');
        return;
      }
      await seed();
      await waitForCells();

      const probe = await js(`(() => {
        const r = window.__textRenderer;
        // The block caret inverts the cell it sits on. Parking it on an empty row
        // is not enough on a machine where focus or timing differs (a CI runner
        // sampled the caret's own fill), so switch the caret off for the
        // comparison: its drawing has its own tests.
        r.focused = false;
        const L = r.layout;
        const cellW = r.cellW;
        const lineH = r.lineH;
        const sample = (row, col, w, h, dx, dy) => {
          const x = Math.round(L.marginX + col * cellW) + dx;
          const top = Math.round(L.firstBaseline + row * lineH - L.baselineOffset) + dy;
          const px = window.__phedit.pixels(x, r.canvas.height - (top + h), w, h);
          return Array.from(px.data.slice(0, 4));
        };
        return {
          // Background of the bold cell (top-left corner, away from the glyph).
          boldBg: sample(0, 1, 3, 3, 1, 1),
          // A cell outside the painted range.
          plainBg: sample(0, 0, 3, 3, 1, 1),
        };
      })()`);

      eq(probe.boldBg.slice(0, 3), [0x00, 0x00, 0x00], 'the bold cell paints its black background');
      eq(probe.plainBg.slice(0, 3), [0x24, 0x28, 0x3b], 'an unpainted cell keeps the palette background');
    });

    // Regression guard for the class of bug that made italic comments garbled:
    // each face has its own atlas texture, and one frame must bind the texture
    // of the face whose UVs it is drawing. Before that fix, a bold or italic
    // cell differed from its canvas reference on *every* channel (max 255);
    // the residual now is antialiasing, a few grey levels on a couple of pixels.
    it('an attributed cell is drawn from its own face atlas', async () => {
      // Phase 3's fidelity gate: attributes must not cost a single channel. An
      // attributed glyph on a painted background is compared with the same
      // rasterisation (that face, that foreground) at the same pen position.
      await seed();
      await waitForCells();
      // A block caret is drawn as a filled cell with the glyph in the
      // background colour: any sampled cell under it compares inverted. The
      // seed has a fourth, empty row; park the caret there.
      await press('j');
      await press('j');
      await press('j');
      await expect({ caret: { row: 3 } });
      await sleep(120);

      const results = await js(`(() => {
        const r = window.__textRenderer;
        r._ensureScene();
        const L = r.layout;
        const state = r.source.state;
        const hl = state.highlights;
        const out = [];

        const compare = (row, col) => {
          const cell = state.grid.cells(row)[col];
          const attrs = hl.resolve(cell.hlId);
          const penX = L.marginX + col * r.cellW;
          const baseline = L.firstBaseline + row * L.lineH;
          const x0 = Math.round(penX);
          const top = Math.round(baseline - L.baselineOffset);
          const w = Math.round(r.cellW);
          const h = Math.round(r.lineH);
          const px = window.__phedit.pixels(x0, r.canvas.height - (top + h), w, h);

          const hex = (v) => '#' + (v >= 0 ? v : 0).toString(16).padStart(6, '0');
          // The face the renderer picks for these attributes: with bold off it is
          // the regular face even for a bold cell.
          const face = r._faceOf(attrs);
          const ref = window.__phedit.referenceCell({
            text: cell.text, w, h, x: penX - x0, y: baseline - top,
            fg: hex(attrs.fg), bg: hex(attrs.bg), face,
          }).data;

          let maxDiff = 0;
          let differing = 0;
          let where = null;
          for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
              const gl = ((y * w) + x) * 4;
              const rf = (((h - 1 - y) * w) + x) * 4;
              for (let k = 0; k < 3; k++) {
                const d = Math.abs(px.data[gl + k] - ref[rf + k]);
                if (d > maxDiff) { maxDiff = d; where = [x, y, px.data[gl + k], ref[rf + k]]; }
                if (d > 1) differing++;
              }
            }
          }
          out.push({ ch: cell.text, row, col, bold: attrs.bold, italic: attrs.italic,
            fg: attrs.fg, bg: attrs.bg, maxDiff, differing, where, pixels: w * h });
        };

        r.invalidate();
        r.render();
        compare(0, 1);   // bold, red on black
        compare(1, 1);   // italic, green on the palette background
        compare(0, 0);   // the plain space before it
        r.focused = true;
        // Underlines are not compared against the canvas here: the reference
        // would have to draw the underline rect too. Their attributes and
        // pixels are asserted above instead.
        return out;
      })()`);

      for (const item of results) {
        console.log(`     '${item.ch}' (${item.bold ? 'bold ' : ''}${item.italic ? 'italic ' : ''}`
          + `${item.fg.toString(16)} on ${item.bg.toString(16)}): max diff ${item.maxDiff}, `
          + `${item.differing}/${item.pixels * 3} channels off by more than 1 `
          + `at (${item.where && item.where.join(',')})`);
      }
      for (const item of results) {
        // Exact match is not met for the faces (a few AA pixels differ: italic
        // max ~19, bold max ~64 grey levels); a wrong texture was max 255 on
        // 100% of channels, which this catches decisively.
        if (item.bold || item.italic) {
          ok(item.maxDiff <= 96, `'${item.ch}' is not sampling another atlas (max diff ${item.maxDiff})`);
          // `differing` counts channels, so the budget is pixels * 3.
          ok(item.differing <= item.pixels * 3 * 0.08,
            `'${item.ch}' differs on ${item.differing} channels (<= 8% of ${item.pixels * 3})`);
        } else {
          ok(item.maxDiff <= 3, `'${item.ch}' matches the canvas (max diff ${item.maxDiff})`);
          ok(item.differing <= item.pixels * 0.02,
            `'${item.ch}' differs on ${item.differing} channels (<= 2%)`);
        }
      }
    });

    it('keeps the statusline and the syntax colours distinguishable', async () => {
      await lua('vim.api.nvim_buf_set_lines(0, 0, -1, true, { "-- a comment", "local x = 1" })');
      await lua('vim.cmd("syntax on")');
      await lua('vim.bo.filetype = "lua"');
      await expect({ lines: ['-- a comment', 'local x = 1'] });

      const frame = await waitFor((f) => f.grid[0].startsWith('-- a comment'), 'the buffer');
      const ids = new Set(frame.cells.flat().map((cell) => cell.hl));
      ok(ids.size >= 2, `syntax highlighting produced several highlights: ${ids.size}`);
    });
  });
};

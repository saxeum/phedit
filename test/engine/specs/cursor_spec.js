'use strict';

// Caret placement: code points vs bytes vs cells, wide characters, mouse
// clicks. Analogous to Neovim's test/functional/editor/mcursor_spec.lua.

module.exports = ({
  describe, it, beforeEach, clear, press, type, ex, click, expect, waitFor, snapshot, eq, ok,
}) => {
  beforeEach(clear);

  describe('caret', () => {
    it('tracks the caret while typing', async () => {
      await press('i');
      await type('abc');
      await expect({ caret: { row: 0, col: 3, style: 'bar' } });
      await press('Escape');
      await expect({ caret: { row: 0, col: 2, style: 'block' } });
    });

    it('uses code points, never bytes, for the column', async () => {
      // 'héllo 世界!': the last character is at code point 8, byte offset 13,
      // and drawn cell 10 (CJK is two cells wide).
      await ex('call setline(1, ["héllo 世界!"])');
      await press('$');
      const frame = await expect({ lines: ['héllo 世界!'], caret: { row: 0, col: 10 } });
      const bytes = Buffer.byteLength(frame.lines[0]);
      ok(frame.caret.col !== bytes, `caret is not a byte offset (${frame.caret.col} vs ${bytes})`);
    });

    it('counts one caret step per code point, and two cells per wide glyph', async () => {
      await press('i');
      await type('日本語');
      await expect({ lines: ['日本語'], caret: { col: 6, style: 'bar' } });
    });

    it('treats a nerd font icon as one code point and one cell', async () => {
      // Regression: surrogate pairs were split, so the caret drifted a cell.
      await press('i');
      await press('\u{f0219}');
      await expect({ lines: ['\u{f0219}'], caret: { col: 1, style: 'bar' } });
    });

    it('places the caret by cell on a click', async () => {
      await ex('call setline(1, ["abcdef"])');
      await click(3, 0);
      await expect({ caret: { row: 0, col: 3 } });

      await click(0, 0);
      await expect({ caret: { row: 0, col: 0 } });
    });

    it('clamps a click past the end of the line', async () => {
      await ex('call setline(1, ["ab"])');
      await click(40, 0);
      // Neovim clamps a click past the end of a line to its *last character*
      // (byte col 1 for "ab"), and the screen caret sits on that cell.
      await waitFor((f) => f.byteCol === 1, 'the clamped column');
    });

    it('keeps the caret inside the view after a long scroll jump', async () => {
      await ex('call setline(1, map(range(1,300), {i,v -> "line " .. v}))');
      await press('G');
      const frame = await waitFor((f) => f.grid.includes('line 300'), 'the last line on screen');
      ok(frame.caret, 'caret is still on screen');
      ok(frame.caret.row >= 0 && frame.caret.row < frame.visibleRows,
        `caret row ${frame.caret.row} inside ${frame.visibleRows} rows`);
    });
  });
};

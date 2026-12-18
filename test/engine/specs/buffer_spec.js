'use strict';

// Buffer text: typing, line operations, undo, yank/put, and a whole-buffer
// replacement. The text is read back from the engine on demand; the grid is
// what is drawn. Analogous to Neovim's test/functional/api/buffer_spec.lua.

module.exports = ({
  describe, it, beforeEach, clear, press, type, ex, expect, snapshot, waitFor, eq, ok,
}) => {
  beforeEach(clear);

  describe('buffer text', () => {
    it('insert mode typing reaches the engine', async () => {
      await press('i');
      await expect({ mode: 'i', caret: { row: 0, col: 0, style: 'bar' } });

      await type('hello from neovim');
      await expect({
        grid: ['hello from neovim'],
        lines: ['hello from neovim'],
        caret: { row: 0, col: 17, style: 'bar' },
        modified: true,
      });
    });

    it('o opens a line, dd deletes it, u restores it', async () => {
      await ex('call setline(1, ["one", "two"])');
      await expect({ lines: ['one', 'two'], lineCount: 2, caret: { row: 0, col: 0 } });

      await press('j');
      await expect({ caret: { row: 1, col: 0 } });

      await press('o');
      await type('three');
      await press('Escape');
      await expect({
        lines: ['one', 'two', 'three'],
        caret: { row: 2, col: 4, style: 'block' },
      });

      await press('d');
      await press('d');
      await expect({ lines: ['one', 'two'], lineCount: 2 });

      await press('u');
      await expect({ lines: ['one', 'two', 'three'], lineCount: 3 });
    });

    it('yy and p round-trip through the engine registers', async () => {
      await ex('call setline(1, ["alpha", "beta"])');
      await press('g');
      await press('g');
      await press('y');
      await press('y');
      await press('p');
      await expect({ lines: ['alpha', 'alpha', 'beta'], lineCount: 3 });
    });

    it('replaces the whole buffer without leaving a stale line', async () => {
      // The old script only checked that 200 lines arrived, which a stale
      // 201st line would have passed.
      await ex('call setline(1, map(range(1,200), {i,v -> "line " .. v .. " " .. repeat("x", v % 40)}))');
      const frame = await expect({ lineCount: 200, modified: true });
      eq(frame.lines[0], 'line 1 x', 'first line');
      eq(frame.lines[39], 'line 40 ', 'line with an empty suffix');
      eq(frame.lines[199], 'line 200 ', 'last line');
      eq(frame.lines.length, 200, 'no stale line after the replacement');
    });

    it('G scrolls to the end and keeps the caret in view', async () => {
      await ex('call setline(1, map(range(1,200), {i,v -> "line " .. v}))');
      await press('G');
      // Neovim owns the viewport: the last line arriving on screen *is* the
      // scroll. There is no local scroll offset to assert any more.
      const frame = await waitFor((f) => f.grid.includes('line 200'), 'the last line on screen');
      ok(frame.caret, 'caret is on screen');
      ok(frame.caret.row >= 0 && frame.caret.row < frame.visibleRows,
        `caret row ${frame.caret.row} inside ${frame.visibleRows} rows`);

      await press('g');
      await press('g');
      await waitFor((f) => f.grid[0] === 'line 1', 'the view to return to the top');
    });

    it('does not silently drop a deletion of the last line', async () => {
      // Regression: a wrong delete count in the old on_lines delta made
      // deletions no-ops. The text is read back on demand now.
      await ex('call setline(1, ["a", "b", "c"])');
      await press('G');
      await press('d');
      await press('d');
      await expect({ lines: ['a', 'b'], lineCount: 2 });
    });
  });
};

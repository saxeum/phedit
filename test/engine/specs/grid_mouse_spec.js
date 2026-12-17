'use strict';

// Grid mouse, scrolling and sizing (docs/grid-ui.md phase 4). In grid mode phedit
// forwards mouse events to Neovim (`nvim_input_mouse`) and Neovim owns the
// viewport, so these are assertions about Neovim's behaviour being reachable, not
// about our own scroll maths.

const path = require('node:path');

module.exports = ({
  describe, it, beforeEach, clear, press, type, lua, click, drag, wheel, expect,
  waitFor, snapshot, win, sleep, match, eq, ok,
}) => {
  let size;

  const settleSize = async () => {
    for (let i = 0; i < 200; i++) {
      const [w, h] = win.getContentSize();
      if (w === size[0] && h === size[1]) return;
      await sleep(10);
    }
  };

  beforeEach(async () => {
    if (!size) size = win.getContentSize();
    win.setContentSize(size[0], size[1]);
    await settleSize();
    await clear();
    // A user's config would set this; the app must not.
    await lua("vim.o.mouse = 'a'");
  });

  const seed = (n) => lua(`vim.api.nvim_buf_set_lines(0, 0, -1, true,
    vim.tbl_map(function(i) return 'line ' .. i end, vim.fn.range(1, ${n})))`);

  describe('grid: mouse', () => {
    it('a click moves the cursor to the clicked cell', async () => {
      await seed(5);
      await expect({ grid: ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'] });

      await click(3, 2);
      const frame = await expect({ caret: { row: 2, col: 3 } });
      eq(frame.bufferRow, 2, 'the buffer row Neovim reports');
      eq(frame.byteCol, 3, 'the byte column Neovim reports');
    });

    it('a click past the end of a line clamps, as Neovim does', async () => {
      await seed(2);
      await expect({ grid: ['line 1', 'line 2'] });

      // The expectation has to include the column, or `expect` matches the
      // pre-click caret at (0,0) and returns immediately.
      await click(40, 0);
      const frame = await expect({ caret: { row: 0, col: 5 } });
      eq(frame.byteCol, 5, 'clamped to the end of "line 1"');
    });

    it('dragging selects visually', async () => {
      await seed(3);
      await expect({ grid: ['line 1', 'line 2', 'line 3'] });

      await drag(0, 0, 3, 1);
      const frame = await waitFor((f) => f.gridMode === 'visual', 'a visual selection');
      match(frame.grid[frame.visibleRows - 1], /^-- VISUAL --/, 'the mode line says so');
      eq(frame.caret.shape, 'block');
    });

    it('the wheel scrolls the view', async () => {
      await seed(300);
      await expect({ lines: 300 });
      const first = (await snapshot()).grid[0];
      ok(first === 'line 1', `starts at the top: ${first}`);

      await wheel(5, 5, 'down');
      await waitFor((f) => f.grid[0] !== first, 'the wheel to scroll', 2000);
      const scrolled = await snapshot();
      ok(scrolled.grid.join('\n').includes('line 1'), 'line 1 is still somewhere on screen, or scrolled past');
    });
  });

  describe('grid: scrolling', () => {
    it('G and gg move the viewport', async () => {
      await seed(300);
      await expect({ lines: 300 });

      await press('G');
      const bottom = await waitFor((f) => f.grid.some((line) => line === 'line 300'), 'the last line');
      eq(bottom.gridMode, 'normal');

      await press('g');
      await press('g');
      const top = await waitFor((f) => f.grid[0] === 'line 1', 'back to the top');
      eq(top.caret.row, 0);
    });

    it('zz centres the caret line', async () => {
      await seed(300);
      await expect({ lines: 300 });
      await press('G');
      await waitFor((f) => f.grid.some((line) => line === 'line 300'), 'the last line');

      await press('z');
      await press('z');
      const frame = await waitFor((f) => {
        const row = f.grid.findIndex((line) => line === 'line 300');
        return row >= 0 && row < f.visibleRows - 3 ? f : null;
      }, 'zz to centre the line');
      // Centred, not at the bottom: the caret row is around half the text band.
      ok(frame.caret.row > 1, `caret row ${frame.caret.row}`);
      ok(frame.caret.row <= frame.visibleRows - 2, 'inside the text band');

      // The buffer did not change: zz moved the view, not the text.
      eq(frame.bufferRow, 299);
    });

    // Paging needs ctrl-modified keys, which the app still drops (milestone 8
    // item 1). Recorded here so it turns into a pass when the input fix lands.
    it('Ctrl-f and Ctrl-b page the view', async () => {
      await seed(300);
      await expect({ lines: 300 });

      await press({ key: 'f', ctrl: true });
      const down = await waitFor((f) => f.grid[0] !== 'line 1', 'a page down', 3000);
      ok(down.grid[0] !== 'line 1', `paged down to ${down.grid[0]}`);

      await press({ key: 'b', ctrl: true });
      await waitFor((f) => f.grid[0] === 'line 1', 'a page back up', 3000);
    });
  });

  describe('grid: sizing', () => {
    it('tells Neovim the total rows, statusline included', async () => {
      const frame = await snapshot();
      eq(await lua('return vim.o.lines'), frame.visibleRows, 'lines == the grid height');
      eq(await lua('return vim.o.columns'), frame.gridCols, 'columns == the grid width');
      // The statusline is the second-to-last row, the mode line the last.
      match(frame.grid[frame.visibleRows - 2], /All$|Top$|Bot$/, 'statusline at the bottom');
    });

    it('fills the window: no wasted band under the command line', async () => {
      // The last grid row is Neovim's command line, so the space below it must
      // be a small stop, not a second margin. A symmetric margin left a visible
      // band of empty pixels there.
      const frame = await waitFor((f) => f.visibleRows > 5, 'a sized grid');
      const { height, marginY, lineH, fontPx } = frame.metrics;
      const gridBottom = marginY + frame.visibleRows * lineH;
      const gap = height - gridBottom;

      ok(gap >= 0, `the grid fits the window (${gridBottom} <= ${height})`);
      ok(gap < lineH, `the gap under the command line is under one row: ${gap}px of ${lineH}`);
      ok(gap <= fontPx, `and within the bottom stop + a rounding row: ${gap}px of ${fontPx}`);
    });

    it('re-wraps a long line when the width changes', async () => {
      const sized = await waitFor((f) => f.gridCols > 10 && f.visibleRows > 5, 'a sized grid');
      const text = 'word '.repeat(Math.ceil((sized.gridCols * 1.4) / 5)).trim();
      await lua('local s = ...; vim.api.nvim_buf_set_lines(0, 0, -1, true, { s })', [text]);
      await expect({ lines: [text] });

      const rowsAt = async () => {
        const f = await snapshot();
        return f.grid.filter((line, i) => i < f.visibleRows - 2 && line !== '' && line !== '~').length;
      };
      const before = await rowsAt();

      win.setContentSize(Math.floor(size[0] * 0.6), size[1]);
      for (let i = 0; i < 200; i++) {
        if (win.getContentSize()[0] !== size[0]) break;
        await sleep(10);
      }
      const narrower = await waitFor((f) => f.gridCols < sized.gridCols, 'a narrower grid');
      const after = await rowsAt();

      ok(narrower.gridCols < sized.gridCols, 'the grid got narrower');
      ok(after >= before, `at least as many wrapped rows: ${after} >= ${before}`);
      // Nothing lost or duplicated: the drawn text is the buffer text plus the
      // spaces Neovim kept at the breaks.
      eq(narrower.grid.slice(0, after).join('').replace(/ /g, ''),
        text.replace(/ /g, ''), 'the same characters, re-wrapped');

      win.setContentSize(size[0], size[1]);
    });

    it('rebuilds the grid on resize and keeps the statusline at the bottom', async () => {
      const before = await waitFor((f) => f.visibleRows > 5 && f.gridCols > 10, 'a sized grid');
      win.setContentSize(size[0] - 240, size[1] - 200);
      for (let i = 0; i < 200; i++) {
        const [w] = win.getContentSize();
        if (w !== size[0]) break;
        await sleep(10);
      }

      const after = await waitFor((f) => f.visibleRows < before.visibleRows, 'fewer rows');
      ok(after.gridCols < before.gridCols, `narrower: ${after.gridCols} < ${before.gridCols}`);
      eq(await lua('return vim.o.lines'), after.visibleRows, 'nvim agrees on lines');
      eq(await lua('return vim.o.columns'), after.gridCols, 'nvim agrees on columns');
      match(after.grid[after.visibleRows - 2], /All$|Top$|Bot$/, 'the statusline is still the second-to-last row');

      // Restore for the next test.
      win.setContentSize(size[0], size[1]);
    });
  });
};

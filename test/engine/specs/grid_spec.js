'use strict';

// The grid UI (docs/grid-ui.md phase 2): phedit draws Neovim's own screen, so
// the assertions are the screenshots in docs/ - line numbers, `~`, the
// statusline with its ruler, `-- INSERT --` / `-- VISUAL --`, the cmdline row,
// the message area (Neovim draws them; phedit no longer has chrome of its own).
//
// The buffer-state channel still runs alongside (lines, mode, name), which is
// why the oracle tier and the older specs keep working unchanged.

module.exports = ({
  describe, it, beforeEach, clear, press, type, cmd, ex, lua, expect, snapshot, waitFor,
  match, eq, ok, js,
}) => {
  beforeEach(clear);

  const DOC = ['this is very interesting.', '', '', '', '', '', '', '', '', '', '', ''];

  describe('grid: the screenshot elements', () => {
    it('draws line numbers, `~` filler and the statusline with its ruler', async () => {
      await lua('local l = ...; vim.api.nvim_buf_set_lines(0, 0, -1, true, l)', [DOC]);
      await expect({ lines: DOC });
      await cmd('set number');
      await waitFor((f) => f.grid[0].trim().startsWith('1 this'), 'numbers');

      const frame = await snapshot();
      const text = frame.grid;

      // The gutter: right-aligned numbers in the LineNr highlight, dimmer than
      // the text itself.
      match(text[0], /^\s+1 this is very interesting\.$/, 'line 1 with its number');
      match(text[1], /^\s+2$/, 'line 2 with its number');
      const cells = frame.cells[0];
      const numberCol = text[0].indexOf('1');
      ok(numberCol >= 0, 'the number is in the row');
      ok(cells[numberCol].hl !== cells[numberCol + 2].hl,
        'the number has a different highlight than the text');

      // `~` past the end of the buffer, on every remaining text row.
      const last = frame.visibleRows - 3; // statusline + mode line take the last two
      ok(text[last].trim() === '~' || text[last - 1].trim() === '~', `filler: ${text[last]}`);

      // The statusline: filename, ruler, and the Top/All column.
      const status = text[frame.visibleRows - 2];
      match(status, /grid_spec|\.txt/, 'filename in the statusline');
      match(status, /\d+,\d+(-\d+)?/, 'ruler');
      match(status, /\s(All|Top|Bot)$/, 'position flag');

      // In normal mode the last row is not a mode message; after a command it
      // keeps the command, exactly as the TUI (and the screenshot) does.
      match(text[frame.visibleRows - 1], /^:set number$/, 'the cmdline keeps the command');
    });

    it('lets Neovim draw the mode line and the caret shape', async () => {
      await lua('vim.api.nvim_buf_set_lines(0, 0, -1, true, {"one", ""})');
      await expect({ lines: ['one', ''] });

      await press('i');
      let frame = await waitFor((f) => f.grid[f.visibleRows - 1].startsWith('-- INSERT --')
        && f.gridMode === 'insert', '-- INSERT -- and insert mode');

      eq(frame.gridMode, 'insert');
      eq(frame.caret.shape, 'vertical', 'a bar in insert mode');
      match(frame.grid[frame.visibleRows - 2], /\[\+\]/, 'modified flag');

      await press('Escape');
      frame = await expect({ gridMode: 'normal', caret: { shape: 'block' } });
      eq(frame.grid[frame.visibleRows - 1], '', 'the mode line clears');
    });

    it('draws the cmdline row and a message row itself', async () => {
      await press(':');
      const cmdFrame = await waitFor((f) => f.grid[f.visibleRows - 1] === ':'
        && f.caret.row === f.visibleRows - 1, 'the cmdline prompt and its caret');
      eq(cmdFrame.caret.row, cmdFrame.visibleRows - 1, 'caret in the cmdline row');

      await type('boguscommand');
      await press('Enter');
      // A short error fits the command row, so Neovim shows it there without a
      // hit-enter prompt (the prompt only appears when messages do not fit).
      const errorFrame = await waitFor((f) => f.grid.some((line) => line.startsWith('E492')),
        'the error row');
      const errorRow = errorFrame.grid.findIndex((line) => line.startsWith('E492'));
      const errorCell = errorFrame.cells[errorRow][0];
      ok(errorCell.hl !== 0, `the error has its own highlight: ${errorCell.hl}`);
      ok(errorCell.hl !== errorFrame.cells[0][0].hl, 'not the normal background highlight');
    });

    it('draws VISUAL mode and the pending count', async () => {
      await lua('vim.api.nvim_buf_set_lines(0, 0, -1, true, {"one", "two"})');
      await expect({ lines: ['one', 'two'] });

      await press('v');
      // Wait for visual mode before extending, or a slow machine can have both
      // keys in flight when the first frame lands.
      await expect({ gridMode: 'visual' });
      await press('l');
      // And wait for the *count*, which is what `l` changes: a wait on the mode
      // line alone matches the frame from before the key (learned the hard way
      // in CI, where the count was read as 1).
      const frame = await waitFor((f) => /^-- VISUAL --.*\s2$/.test(f.grid[f.visibleRows - 1]),
        'the selection count');

      match(frame.grid[frame.visibleRows - 1], /^-- VISUAL --/, 'the mode line');
      match(frame.grid[frame.visibleRows - 1], /2$/, 'the pending count');
      eq(frame.caret.shape, 'block', 'visual mode uses a block caret');
    });

    it('draws a soft-wrapped line as two rows', async () => {
      const { gridCols } = await waitFor((f) => f.gridCols > 10, 'a sized grid');
      const long = 'word '.repeat(Math.ceil((gridCols * 1.5) / 5)).trim();
      await lua('local s = ...; vim.api.nvim_buf_set_lines(0, 0, -1, true, { s })', [long]);
      await expect({ lines: [long] });

      // Two visible rows of text, no `~` between them.
      const frame = await waitFor((f) => f.grid[0].length > 10 && f.grid[1] !== ''
        && !f.grid[1].startsWith('~'), 'the wrapped rows');
      ok(frame.grid[0].length <= frame.gridCols, 'the first row fits the width');
      ok(frame.grid[1].length > 1, `the second row has text: ${frame.grid[1]}`);
    });

    it("wraps the way Neovim's 'linebreak' setting says", async () => {
      // With 'wrap' alone Neovim breaks at the last character that fits, even
      // inside a word. 'linebreak' moves the break to whitespace. Both are
      // Neovim's decisions, drawn from cells.
      const { gridCols } = await waitFor((f) => f.gridCols > 10, 'a sized grid');

      // Unbreakable text: the break must land at the margin, mid-word.
      const solid = 'x'.repeat(gridCols * 2 + 7);
      await lua('local s = ...; vim.api.nvim_buf_set_lines(0, 0, -1, true, { s })', [solid]);
      await expect({ lines: [solid] });
      const hard = await waitFor((f) => f.grid[0].length === f.gridCols && f.grid[1] !== '',
        'a hard break at the margin');
      eq(hard.grid[0], solid.slice(0, gridCols), 'the row is exactly the margin');

      // One space early, then a long word: with 'linebreak' the break moves to
      // that space, leaving a short first row.
      const words = `${'x'.repeat(10)} ${'y'.repeat(gridCols * 2)}`;
      await lua('local s = ...; vim.api.nvim_buf_set_lines(0, 0, -1, true, { s })', [words]);
      await lua('vim.wo.linebreak = true');
      await expect({ lines: [words] });
      const spaced = await waitFor((f) => f.grid[0] === 'x'.repeat(10), 'the break at the space');
      ok(spaced.grid[1].startsWith('y'), `the long word continues: ${spaced.grid[1]}`);
    });

    it('paints the statusline with its own background, not ours', async () => {
      // Tier 2: needs the compositor. The statusline is default `StatusLine`
      // (reverse), which is a light bar with dark text.
      // The grid is sized by a round trip after a restart, so wait for a real
      // frame before indexing into it.
      const frame = await waitFor((f) => f.visibleRows > 5
        && f.cells.length === f.visibleRows
        && /(All|Top|Bot)$/.test(f.grid[f.visibleRows - 2] || ''), 'a sized frame');
      const row = frame.visibleRows - 2;
      const cells = frame.cells[row];
      const ids = new Set(cells.map((cell) => cell.hl));
      eq(ids.size, 1, 'the statusline uses a single highlight across the row');
      const statusId = [...ids][0];
      ok(statusId !== cells[0] && statusId !== 0, 'not the default highlight');

      if (!process.env.PIXEL_TEST) return;
      const probe = await js(`(() => {
        const r = window.__textRenderer;
        const L = r.layout;
        const top = Math.round(L.firstBaseline + ${Number(row)} * L.lineH - L.baselineOffset);
        const px = window.__phedit.pixels(Math.round(r.canvas.width / 2), r.canvas.height - (top + Math.round(L.lineH)), 8, 4);
        let light = 0;
        for (let i = 0; i < px.data.length; i += 4) {
          if (px.data[i] + px.data[i + 1] + px.data[i + 2] > 600) light++;
        }
        return { light, total: px.data.length / 4 };
      })()`);
      ok(probe.light > 0, `the statusline bar is light: ${JSON.stringify(probe)}`);
    });
  });
};

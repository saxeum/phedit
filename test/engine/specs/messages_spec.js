'use strict';

// Messages in grid mode: Neovim draws them itself (message area above the
// command line), so the assertions are cells. A short message fits the last row
// without a hit-enter prompt; long output grows upward and asks for Enter.

module.exports = ({
  describe, it, beforeEach, clear, press, type, cmd, expect, waitFor, snapshot, match, eq, ok,
}) => {
  beforeEach(clear);

  const lastRow = (frame) => frame.grid[frame.visibleRows - 1];
  const rowWith = (frame, pattern) => frame.grid.findIndex((line) => pattern.test(line));

  describe('messages', () => {
    it('draws an error in the last row, in its own highlight', async () => {
      await cmd('boguscommand');
      const frame = await waitFor((f) => /^E492/.test(lastRow(f)), 'the error row');
      eq(frame.gridMode, 'normal');
      const cell = frame.cells[frame.visibleRows - 1][0];
      ok(cell.hl !== 0, `the error has a highlight: ${cell.hl}`);
    });

    it('shows :echo output', async () => {
      await cmd('echo "hello there"');
      await waitFor((f) => lastRow(f) === 'hello there', ':echo output');
    });

    it('replaces the previous echo', async () => {
      await cmd('echo "first"');
      await waitFor((f) => lastRow(f) === 'first', 'the first echo');
      await cmd('echo "second"');
      await waitFor((f) => lastRow(f) === 'second', 'the second echo');
      const frame = await snapshot();
      ok(!frame.grid.some((line) => line === 'first'), 'the first echo is gone');
    });

    it('grows upward, keeps every printed line and asks for Enter', async () => {
      await cmd('lua for i=1,8 do print("line " .. i) end');
      const frame = await waitFor((f) => f.grid.some((line) => line === 'line 1')
        && f.grid.some((line) => line === 'line 8'), 'all eight lines');
      // `print()` output always ends with the hit-enter prompt, even when it fits.
      ok(frame.grid.some((line) => /^Press ENTER/.test(line)), 'the prompt is in the last row');
      const first = rowWith(frame, /^line 1$/);
      const last = rowWith(frame, /^line 8$/);
      ok(first >= 0 && last > first, `in order, growing downward: ${first}..${last}`);

      await press('Enter');
      await waitFor((f) => !f.grid.some((line) => /^Press ENTER/.test(line)), 'the prompt to clear');
    });

    it('pages overflowing output with -- More --, then clears', async () => {
      // Overflow the screen it actually has, not a guessed 40 lines: the grid
      // is as tall as the font's own line height allows.
      const rows = (await snapshot()).visibleRows;
      await cmd(`lua for i=1,${rows + 8} do print("line " .. i) end`);
      const frame = await waitFor((f) => f.grid.some((line) => /^-- More --/.test(line)),
        'the -- More -- pager');
      ok(frame.grid.some((line) => line === 'line 1'), 'the first page starts at line 1');

      // Space pages through `-- More --` (Enter scrolls a line at a time). When
      // the output ends, Neovim clears the message area. Some versions end at
      // the hit-enter prompt instead (0.13 does; 0.11 cleared it), so dismiss
      // that if it is there before waiting for the empty area.
      for (let i = 0; i < 8; i++) {
        const current = await snapshot();
        if (!current.grid.some((line) => /^(-- More --|line 1)$/.test(line))) break;
        await press(' ');
      }
      if ((await snapshot()).grid.some((line) => /^Press ENTER/.test(line))) await press('Enter');
      await waitFor((f) => !f.grid.some((line) => /^(Press ENTER|-- More --)/.test(line)),
        'the message area to clear after paging');
    });

    it('an error replaces earlier output, as Neovim does', async () => {
      await cmd('lua print("before")');
      await waitFor((f) => f.grid.some((line) => line === 'before'), 'the print');
      await cmd('boguscommand');
      await waitFor((f) => /^E492/.test(lastRow(f)), 'the error');
      const frame = await snapshot();
      ok(!frame.grid.some((line) => line === 'before'), 'the print is gone');
      match(frame.grid.join('\n'), /E492: Not an editor command: boguscommand/);
    });
  });
};

'use strict';

// The command line in grid mode: Neovim draws it on the last row itself (no
// ext_cmdline), so these are assertions about *cells*, not about a cmdline
// object we own. The eventual state is polled by `expect`/`waitFor`.

module.exports = ({
  describe, it, beforeEach, clear, press, type, lua, expect, waitFor, snapshot, eq, ok,
}) => {
  beforeEach(clear);

  const lastRow = (frame) => frame.grid[frame.visibleRows - 1];

  describe('cmdline', () => {
    it('opens with the ":" prompt on the last row, caret inside it', async () => {
      await press(':');
      const frame = await waitFor((f) => lastRow(f) === ':', 'the ":" prompt');
      eq(frame.gridMode, 'cmdline_normal');
      eq(frame.caret.row, frame.visibleRows - 1, 'caret moved into the cmdline row');
      eq(frame.caret.col, 1, 'just after the prompt');
    });

    it('shows the typed text and moves the caret with the arrows', async () => {
      await press(':');
      await type('set number');
      // Wait for the row *and* the caret: the row can land a frame before the
      // caret does, and reading the caret off the row's frame flaked.
      const end = 1 + 'set number'.length;
      const typed = await waitFor((f) => lastRow(f) === ':set number' && f.caret.col === end,
        'the typed command and its caret');
      eq(typed.caret.col, end, 'caret at the end');

      await press('ArrowLeft');
      await press('ArrowLeft');
      const moved = await waitFor((f) => f.caret.col === 0 + 1 + 'set numb'.length,
        'the caret to move left');
      eq(lastRow(moved), ':set number', 'the text is unchanged');

      await press('ArrowRight');
      await waitFor((f) => f.caret.col === 1 + 'set numbe'.length, 'the caret to move right');
    });

    it('executes on Enter and keeps the command visible, as the TUI does', async () => {
      await press(':');
      await type('set number');
      await press('Enter');
      // The command must have run, which Neovim can answer directly.
      eq(await lua('return vim.o.number'), true, ':set number ran');
      // The message row's end state is redraw-dependent and differs by platform
      // (verified: macOS 0.11.3 keeps the command, the Linux runner clears it to
      // the bare prompt). Both are Neovim's; stale text from before is not.
      const frame = await waitFor((f) => [':set number', ':'].includes(lastRow(f)),
        'the message row to settle');
      eq(frame.gridMode, 'normal');
      // It ran: line numbers are now drawn.
      ok(frame.grid[0].trim().startsWith('1'), `numbers are on: ${frame.grid[0]}`);
    });

    it('aborts on Escape without executing', async () => {
      await press(':');
      await type('set number');
      await press('Escape');
      await expect({ gridMode: 'normal' });
      // The command did not run, so there are still no line numbers.
      const frame = await snapshot();
      ok(!/^\s+1 /.test(frame.grid[0]), `no numbers: ${frame.grid[0]}`);
    });

    it('uses "/" and "?" prompts for search', async () => {
      await press('/');
      await waitFor((f) => lastRow(f) === '/', 'the search prompt');
      await type('needle');
      await waitFor((f) => lastRow(f) === '/needle', 'the search pattern');
      await press('Escape');
      await expect({ gridMode: 'normal' });

      await press('?');
      await waitFor((f) => lastRow(f) === '?', 'the backwards search prompt');
      await press('Escape');
      await expect({ gridMode: 'normal' });
    });
  });
};

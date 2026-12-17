'use strict';

// Pending keys ('showcmd') in grid mode. Neovim draws them at the right of the
// command row itself, so the assertion is cells: "d", "3", "y" on the last row.

module.exports = ({
  describe, it, beforeEach, clear, press, ex, expect, waitFor, snapshot, eq, ok,
}) => {
  beforeEach(clear);

  const lastRow = (frame) => frame.grid[frame.visibleRows - 1];

  describe('showcmd', () => {
    it('shows a pending operator', async () => {
      await press('d');
      const frame = await waitFor((f) => lastRow(f).trim() === 'd', 'the pending "d"');
      eq(frame.mode, 'no');
    });

    it('shows a pending count', async () => {
      await press('3');
      await waitFor((f) => lastRow(f).trim() === '3', 'the pending count');
      await press('Escape');
      await waitFor((f) => lastRow(f) === '', 'the count to clear');
    });

    it('shows a pending yank and a pending g', async () => {
      await press('y');
      await waitFor((f) => lastRow(f).trim() === 'y', 'the pending "y"');
      await press('Escape');

      await press('g');
      await waitFor((f) => lastRow(f).trim() === 'g', 'the pending "g"');
      await press('Escape');
      await waitFor((f) => lastRow(f) === '', 'a clean row');
    });

    it('clears when the operation completes', async () => {
      await ex('call setline(1, ["one", "two"])');
      await press('d');
      await waitFor((f) => lastRow(f).trim() === 'd', 'the pending "d"');
      await press('d');
      const frame = await waitFor((f) => lastRow(f) === '' && f.grid[0] === 'two',
        'the operator to run and the row to clear');
      eq(frame.gridMode !== 'cmdline_normal', true);
    });

    it('does not draw pending keys while the command line owns the row', async () => {
      // Neovim reports ':' in showcmd while the cmdline is open, but the row is
      // the cmdline, so the visible text is the prompt and the typed command.
      await press(':');
      const frame = await waitFor((f) => lastRow(f) === ':', 'the cmdline prompt');
      eq(frame.showcmd, '', 'the snapshot reports what is drawn');
      ok(!lastRow(frame).includes('d'), 'no pending key text next to the prompt');
      await press('Escape');
    });
  });
};

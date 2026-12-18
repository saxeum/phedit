'use strict';

// Modes in grid mode: the one-letter mode comes from Neovim's `nvim_get_mode`
// (our state channel), the caret shape from `mode_info_set`, and the mode
// message is a row of cells Neovim draws. No local mode table decides anything.

module.exports = ({
  describe, it, beforeEach, clear, press, type, ex, cmd, expect, waitFor,
  snapshot, match, eq, ok,
}) => {
  beforeEach(clear);

  const lastRow = (frame) => frame.grid[frame.visibleRows - 1];

  describe('modes', () => {
    it('normal mode: block caret, no mode message', async () => {
      const frame = await expect({ mode: 'n', caret: { shape: 'block' } });
      eq(lastRow(frame), '', 'the last row is the command line, not a mode message');
    });

    it('insert mode: bar caret and -- INSERT --', async () => {
      await press('i');
      const frame = await waitFor((f) => lastRow(f).startsWith('-- INSERT --') && f.mode === 'i',
        'insert mode');
      ok(['vertical', 'bar'].includes(frame.caret.shape) || frame.caret.style === 'bar',
        `a bar caret: ${JSON.stringify(frame.caret)}`);

      await press('Escape');
      await expect({ mode: 'n', caret: { shape: 'block' } });
      const back = await waitFor((f) => lastRow(f) === '', 'the mode message to clear');
      eq(back.mode, 'n');
    });

    it('replace mode: its own message', async () => {
      await ex('call setline(1, ["abc"])');
      await press('R');
      const frame = await waitFor((f) => lastRow(f).startsWith('-- REPLACE --') && f.mode === 'R',
        'replace mode');
      ok(frame.caret.style !== 'block', `not a block caret in replace mode: ${frame.caret.style}`);
      await press('Escape');
      await expect({ mode: 'n' });
    });

    it('visual and visual-line modes: block caret and a count', async () => {
      await ex('call setline(1, ["one", "two"])');
      await press('v');
      let frame = await waitFor((f) => f.mode === 'v' && f.caret.shape === 'block', 'visual mode');
      ok(/\d/.test(lastRow(frame)), `a count on the mode line: ${lastRow(frame)}`);

      await press('l');
      frame = await waitFor((f) => /-- VISUAL --/.test(f.grid[f.visibleRows - 1])
        && /\s2$/.test(f.grid[f.visibleRows - 1]), 'the VISUAL message and the count');
      eq(frame.mode, 'v');

      await press('Escape');
      await press('V');
      await expect({ mode: 'V' });
      await press('y');
      await expect({ mode: 'n' });
    });

    it('select mode is reachable with gh', async () => {
      await ex('call setline(1, ["abc"])');
      await press('g');
      await press('h');
      const frame = await waitFor((f) => f.mode === 's', 'select mode');
      eq(frame.caret.shape, 'block');
      ok(/\d/.test(lastRow(frame)), `a count on the mode line: ${lastRow(frame)}`);
      await press('Escape');
      await expect({ mode: 'n' });
    });

    it('operator-pending mode shows the pending operator', async () => {
      await ex('call setline(1, ["one", "two"])');
      await press('d');
      // The mode comes from the engine and the caret from the grid; wait for
      // both, or the caret can still be the normal-mode block.
      const frame = await waitFor((f) => f.mode === 'no' && f.gridMode === 'operator',
        'operator-pending');
      eq(lastRow(frame).trim(), 'd', 'the pending operator on the last row');
      ok(frame.caret.style !== 'block', 'the caret reflects the pending operator');

      await press('d');
      await expect({ mode: 'n' });
      const after = await waitFor((f) => lastRow(f) === '', 'the pending key to clear');
      eq(after.grid[0], 'two', 'the operator ran');
    });

    it('command-line mode puts the caret on the last row', async () => {
      await press(':');
      // The mode comes from the engine and the caret from the grid; wait for
      // both, or the mode can be 'c' before the grid has moved the caret.
      const frame = await waitFor((f) => f.mode === 'c' && f.caret.row === f.visibleRows - 1,
        'command-line mode');
      eq(frame.caret.row, frame.visibleRows - 1);
      await press('Escape');
      await expect({ mode: 'n' });
    });

    it('a terminal starts in Terminal-Normal mode and `i` enters Terminal-Job', async () => {
      // Verified against Neovim's own tests: :terminal leaves you in 'nt'.
      await cmd('terminal');
      await waitFor((f) => f.name.startsWith('term://'), 'the terminal buffer');
      await expect({ mode: 'nt' });

      await press('i');
      const frame = await waitFor((f) => f.mode === 't', 'terminal-job mode');
      match(lastRow(frame), /-- TERMINAL --/, 'the mode line');
      match(frame.grid[frame.visibleRows - 2], /term:\/\//, 'the statusline names the terminal');
    });

    it('blockwise visual mode (Ctrl-V) is reachable', async () => {
      await ex('call setline(1, ["abc", "def"])');
      await press({ key: 'v', ctrl: true });
      const frame = await waitFor((f) => f.mode === '\u0016', 'visual-block mode');
      eq(frame.caret.shape, 'block');
      match(frame.grid[frame.visibleRows - 1], /-- VISUAL BLOCK --/,
        'the mode line names the block');
    });
  });
};

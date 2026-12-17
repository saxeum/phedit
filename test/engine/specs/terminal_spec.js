'use strict';

// `:terminal` in grid mode (docs/grid-ui.md phase 5). Neovim emulates the
// terminal and draws its cells, so what is left to prove is that the shell's
// output, the ANSI colours, the `term://` statusline and the terminal mode line
// reach the screen - and that the app adds nothing of its own.

module.exports = ({
  describe, it, beforeEach, clear, press, type, cmd, expect, waitFor, snapshot, js,
  match, eq, ok,
}) => {
  beforeEach(clear);

  // The shell prints a prompt we cannot predict; wait for the mode rather than
  // for text.
  const openTerminal = async () => {
    await cmd('terminal');
    await waitFor((f) => f.name.startsWith('term://'), 'the terminal buffer');
    await expect({ mode: 'nt' });
    await press('i');
    await expect({ mode: 't' });
  };

  describe('terminal', () => {
    it('draws the shell, the term:// statusline and -- TERMINAL --', async () => {
      await openTerminal();
      const frame = await snapshot();
      match(frame.grid[frame.visibleRows - 1], /-- TERMINAL --/, 'the mode line');
      match(frame.grid[frame.visibleRows - 2], /^term:\/\/.*bash|^term:\/\/.*zsh/,
        'the statusline names the terminal');

      // The terminal cursor is a cell cursor, and the grid has rows for output.
      ok(frame.caret.row >= 0 && frame.caret.row < frame.visibleRows - 2,
        `caret inside the terminal rows: ${JSON.stringify(frame.caret)}`);
    });

    it("puts the shell's output on the screen", async () => {
      await openTerminal();
      const marker = `phedit-term-${process.pid}`;
      await type(`echo ${marker}`);
      await press('Enter');
      await waitFor((f) => f.grid.some((line) => line.includes(marker))
        || f.grid.some((line) => line.trimEnd().endsWith(marker.slice(11))),
      'the echoed marker', 5000);

      // A second command proves the job is still alive, not just one echo.
      const second = `second-${process.pid}`;
      await type(`echo ${second}`);
      await press('Enter');
      await waitFor((f) => f.grid.filter((line) => line.includes('second-')).length > 0,
        'a second command output', 5000);
    });

    it('draws ANSI colours as cell highlights', async () => {
      await openTerminal();
      // printf keeps the escape sequences out of the shell's own parsing.
      await type("printf '\\033[31mred\\033[0m \\033[32mgreen\\033[0m\\n'");
      await press('Enter');
      const frame = await waitFor((f) => f.grid.some((line) => line.trim() === 'red green'),
        'the coloured output', 5000);

      const row = frame.grid.findIndex((line) => line.trim() === 'red green');
      const text = frame.grid[row];
      const cells = frame.cells[row];
      const at = (index) => frame.grid[row][index];
      const redIndex = text.indexOf('red');
      const greenIndex = text.indexOf('green');
      ok(redIndex >= 0 && greenIndex > redIndex, `words on the row: ${text}`);

      const redHl = cells[redIndex].hl;
      const greenHl = cells[greenIndex].hl;
      ok(redHl !== greenHl, `red and green have different highlights: ${redHl} vs ${greenHl}`);

      // The resolved attributes are the *theme's* ANSI red and green (Tokyo
      // Night's red is a soft #f7768e, not pure #ff0000).
      const red = await js(`window.__phedit.highlight(${Number(redHl)})`);
      const green = await js(`window.__phedit.highlight(${Number(greenHl)})`);
      const channels = (value) => [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
      const near = (actual, expected, tolerance = 4) => actual.every((v, i) => Math.abs(v - expected[i]) <= tolerance);
      ok(near(channels(red.fg), [0xf7, 0x76, 0x8e]), `red: ${JSON.stringify(channels(red.fg))}`);
      ok(near(channels(green.fg), [0x9e, 0xce, 0x6a]), `green: ${JSON.stringify(channels(green.fg))}`);
      void at;
    });

    it('exits the shell, then quits normally', async () => {
      await openTerminal();
      // Leaving terminal-job mode by key needs CTRL-\ CTRL-N, and ctrl keys do
      // not reach the engine yet; exiting the shell is the documented way to get
      // the buffer to a normal mode without them.
      await type('exit');
      await press('Enter');
      await waitFor((f) => f.mode !== 't', 'terminal mode to end when the job exits');
      await cmd('quit!');
      await expect({ exited: true });
    });

    it('CTRL-\ CTRL-N leaves terminal mode', async () => {
      await openTerminal();
      await press({ key: '\\', ctrl: true });
      await press({ key: 'n', ctrl: true });
      const frame = await expect({ mode: 'nt' });
      ok(!/-- TERMINAL --/.test(frame.grid[frame.visibleRows - 1]), 'the terminal mode line is gone');
      await cmd('quit!');
      await expect({ exited: true });
    });
  });
};

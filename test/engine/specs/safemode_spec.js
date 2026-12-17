'use strict';

// Safe mode (docs/customization.md item 2). This spec runs with
// PHEDIT_NVIM_ARGS pointing at test/fixtures/init/heavy.lua, a config that
// blocks startup, and a short PHEDIT_STARTUP_TIMEOUT_MS.
//
// The app must still start: a broken or slow config is the user's choice, but a
// blank window is not acceptable. It falls back to a stock instance and says so
// in Neovim's own message area.

module.exports = ({
  describe, it, beforeEach, clear, lua, expect, waitFor, snapshot, eq, ok,
}) => {
  beforeEach(clear);

  describe('safe mode', () => {
    it('started anyway, with a stock instance', async () => {
      const frame = await snapshot();
      ok(frame.visibleRows > 5, `the grid is drawn (${frame.gridCols}x${frame.visibleRows})`);
      ok(frame.grid[frame.visibleRows - 2].endsWith('All'), 'the statusline is there');

      const stock = await lua('return { vim.g.phedit_fixture, vim.g.colors_name }');
      // Lua nil arrives as undefined through msgpack.
      eq(stock[0], undefined, 'the heavy fixture never finished loading');
      eq(stock[1], undefined, 'no colorscheme, so this is the stock instance');
    });

    it('says why it fell back, in the message area', async () => {
      // The notice is a transient Neovim message (`nvim_echo`), drawn in the
      // command area. It arrives once the renderer's UI attach has settled.
      const frame = await waitFor((f) => f.grid.some((line) => /^phedit: .*did not start/.test(line)),
        'the fallback notice', 6000);
      const notice = frame.grid.find((line) => /^phedit: .*did not start/.test(line));
      ok(notice, `notice: ${notice}`);
    });

    it('applies the app theme when it falls back', async () => {
      const bg = await lua("return vim.api.nvim_get_hl(0, { name = 'Normal' }).bg");
      eq(bg, 0x24283b, 'the safe instance gets Tokyo Night');
      const syntax = await lua("return vim.fn.exists('##Syntax') > 0");
      eq(syntax, true, 'and syntax is enabled');
    });
  });
};

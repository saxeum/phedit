'use strict';

// A user's own Neovim configuration (docs/customization.md item 2). This spec
// runs with PHEDIT_NVIM_ARGS pointing at test/fixtures/init/light.lua, so the
// engine is launched exactly as a configured user would launch it.
//
// What matters: the config is really loaded (option, mapping, colorscheme), the
// screen reflects it, and the app does not paint its own palette over a
// colorscheme the user chose.

module.exports = ({
  describe, it, beforeEach, clear, press, lua, expect, waitFor, snapshot, eq, ok,
}) => {
  beforeEach(clear);

  describe('user configuration', () => {
    it('loads the fixture init.lua', async () => {
      const loaded = await lua('return { vim.o.number, vim.g.phedit_fixture, vim.g.colors_name }');
      eq(loaded[1], 'light', 'the fixture marker is set');
      eq(loaded[0], true, "'number' is on");
      eq(loaded[2], 'default', 'the colorscheme was applied');
    });

    it('draws what the config asked for (line numbers)', async () => {
      await lua('vim.api.nvim_buf_set_lines(0, 0, -1, true, { "one", "two" })');
      const frame = await waitFor((f) => f.grid[0].trim().startsWith('1 one'), 'line numbers');
      eq(frame.grid[0].trim(), '1 one');
      eq(frame.grid[1].trim(), '2 two');
    });

    it('registers the config mapping and it runs', async () => {
      const mapped = await lua("return vim.fn.maparg('Q', 'n')");
      eq(mapped, ':q!<CR>', 'the mapping is registered');

      // `Q` is mapped to :q! in the fixture, so pressing it ends the engine.
      await press('Q');
      await expect({ exited: true });
    });

    it('a colorscheme wins over the app palette', async () => {
      // Tokyo Night is applied only when g:colors_name is nil; here the config
      // chose one, so Normal must be the colorscheme's colours.
      const bg = await lua("return vim.api.nvim_get_hl(0, { name = 'Normal' }).bg");
      ok(bg !== 0x24283b, `the app palette was not applied (bg ${bg.toString(16)})`);
    });

    it('reports nothing in the message area, i.e. did not fall back', async () => {
      const frame = await snapshot();
      ok(!frame.grid.some((line) => /phedit: the config did not start/.test(line)),
        'no fallback notice');
    });
  });
};

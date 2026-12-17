'use strict';

// A user's own Neovim configuration (docs/customization.md item 2). This spec
// runs with PHEDIT_NVIM_ARGS pointing at test/fixtures/init/light.lua, so the
// engine is launched exactly as a configured user would launch it.
//
// What matters: the config is really loaded (option, mapping, colorscheme), the
// screen reflects it, and the app does not paint its own palette over a
// colorscheme the user chose.

module.exports = ({
  describe, it, beforeEach, clear, press, type, cmd, lua, js, expect, waitFor, snapshot,
  eq, ok, fs, path, dir,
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

    it('loads the bundled runtime plugins, so :Explore has a file navigator', async () => {
      // `-u NONE` also turns plugins off, so netrw never loaded and there was no
      // navigator at all. `--clean` semantics: runtime plugins, no user config.
      const plugins = await lua("return { vim.o.loadplugins, vim.fn.exists(':Explore'), vim.g.loaded_netrwPlugin }");
      eq(plugins[0], true, 'plugins load');
      eq(plugins[1], 2, ':Explore exists');
      ok(plugins[2], `netrw is loaded: ${JSON.stringify(plugins)}`);

      // Browse a directory we control, so the assertion is about netrw, not
      // about whatever happens to be in the app's working directory.
      fs.writeFileSync(path.join(dir, 'alpha.txt'), 'a');
      fs.writeFileSync(path.join(dir, 'beta.txt'), 'b');
      await cmd(`Explore ${dir}`);
      const frame = await waitFor((f) => f.grid.some((line) => /alpha\.txt/.test(line)),
        'the directory listing', 6000);
      const text = frame.grid.join('\n');
      ok(/Netrw Directory Listing/.test(text), 'netrw drew its header');
      ok(/alpha\.txt/.test(text) && /beta\.txt/.test(text), `both entries are listed: ${text.slice(0, 200)}`);
      eq(await lua('return vim.bo.filetype'), 'netrw');
    });

    it(':e <Tab> completes file names in the cmdline', async () => {
      await press(':');
      await type('e ');
      await waitFor((f) => f.grid[f.visibleRows - 1] === ':e', 'the cmdline prompt');

      await press('Tab');
      // Completion expands the command line and shows candidates in the
      // wildmenu row above it.
      const frame = await waitFor((f) => {
        const last = f.grid[f.visibleRows - 1];
        return last.startsWith(':e ') && last.length > 3 ? f : null;
      }, 'completion to expand');
      ok(frame.grid.slice(-2)[0].length > 1, `the wildmenu row lists candidates: ${JSON.stringify(frame.grid.slice(-2))}`);
      await press('Escape');
      await expect({ mode: 'n' });
    });

    it('reports nothing in the message area, i.e. did not fall back', async () => {
      const frame = await snapshot();
      ok(!frame.grid.some((line) => /phedit: the config did not start/.test(line)),
        'no fallback notice');
    });
  });
};

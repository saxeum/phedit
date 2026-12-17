'use strict';

// Startup contract: a fresh engine, on a named document, idle in normal mode.
// Analogous to Neovim's test/functional/core/startup_spec.lua.

module.exports = ({
  describe, it, beforeEach, clear, cmd, expect, waitFor, snapshot, lua, eq, ok, path,
}) => {
  beforeEach(clear);

  describe('startup', () => {
    it('starts with one empty line, normal mode, block caret', async () => {
      const frame = await expect({
        grid: [''],
        lines: [''],
        lineCount: 1,
        caret: { row: 0, col: 0, style: 'block' },
        mode: 'n',
        modified: false,
        cmdline: null,
        messages: [],
        exited: false,
      });
      eq(frame.scroll, 0, 'starts scrolled to the top');
    });

    it('opens a named document, so :w and :wq behave as in Neovim', async () => {
      const frame = await snapshot();
      ok(frame.name.length > 0, 'document has a name');
      ok(path.basename(frame.name).startsWith('buf-'), `name is the test document: ${frame.name}`);
      ok(frame.gridCols > 1 && frame.visibleRows > 1,
        `grid is usable: ${frame.gridCols}x${frame.visibleRows}`);
      eq(frame.metrics.fontPx, Math.round(16 * frame.metrics.dpr), 'font size follows DPR');
    });

    it('is factory-default Neovim: builtin plugins load, so :e . browses', async () => {
      // `--clean` loads the builtin plugins (netrw); `-u NONE -i NONE` does not,
      // which is why `:e .` used to give an empty buffer. Verified against a
      // plain `nvim --clean`: same listing, same filetype.
      eq(await lua('return vim.o.loadplugins'), true, 'plugins load');
      eq(await lua("return vim.fn.exists(':Explore')"), 2, ':Explore exists');

      await cmd('edit .');
      const frame = await waitFor((f) => f.grid.some((line) => /Netrw Directory Listing/.test(line)),
        'the directory listing', 6000);
      ok(frame.grid.some((line) => /^"   \//.test(line)), `the header names the directory: ${frame.grid[1]}`);
      eq(await lua('return vim.bo.filetype'), 'netrw');
    });

    it('does not carry state over from a previous test', async () => {
      // clear() must give a genuinely fresh engine, not reset the view of an
      // old buffer (that was a real failure mode: /tmp/phedit-nvimtest.txt).
      await clear();
      await expect({ lines: [''], lineCount: 1, modified: false, messages: [] });
    });
  });
};

'use strict';

// Startup contract: a fresh engine, on a named document, idle in normal mode.
// Analogous to Neovim's test/functional/core/startup_spec.lua.

module.exports = ({
  describe, it, beforeEach, clear, expect, snapshot, eq, ok, path,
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

    it('does not carry state over from a previous test', async () => {
      // clear() must give a genuinely fresh engine, not reset the view of an
      // old buffer (that was a real failure mode: /tmp/phedit-nvimtest.txt).
      await clear();
      await expect({ lines: [''], lineCount: 1, modified: false, messages: [] });
    });
  });
};

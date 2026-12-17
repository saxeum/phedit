'use strict';

// Document lifecycle: the name a buffer needs for :w to work, what :w writes,
// and what the write reports. Analogous to Neovim's
// test/functional/ex_cmds/write_spec.lua.

module.exports = ({
  describe, it, beforeEach, clear, press, type, ex, expect, waitFor, snapshot, eq, ok, fs,
}) => {
  beforeEach(clear);

  describe('write', () => {
    it('writes the buffer to the named document and reports it', async () => {
      await ex('call setline(1, ["written line"])');
      await expect({ modified: true });

      await press(':');
      await type('w');
      await press('Enter');

      const frame = await waitFor((f) => f.modified === false
        && f.grid.some((line) => /written/.test(line)), 'the write to land and be reported');
      eq(fs.readFileSync(frame.name, 'utf8'), 'written line\n', 'file contents');
      ok(frame.name.length > 0, 'document is named');
    });

    it('writes only the current buffer text, with a trailing newline', async () => {
      await ex('call setline(1, ["one", "two", "three"])');
      await ex('write');
      const frame = await snapshot();
      eq(fs.readFileSync(frame.name, 'utf8'), 'one\ntwo\nthree\n');
    });

    it('refuses to write an unnamed buffer', async () => {
      // E32 is Neovim's own text; the app must not invent a save prompt or an
      // auto-dismissed error (see AGENTS.md rule 1).
      await ex('enew');
      await press(':');
      await type('w');
      await press('Enter');
      await waitFor((f) => f.grid.some((line) => /^E32: No file name/.test(line)),
        'the E32 error row');
    });
  });
};

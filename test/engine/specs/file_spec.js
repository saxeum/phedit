'use strict';

// Document lifecycle beyond the first :w: writing to a new name, reloading
// another file through BufEnter, discarding changes, and the engine ending.
// Analogous to Neovim's ex_cmds/write_spec.lua and core/startup_spec.lua.

module.exports = ({
  describe, it, beforeEach, clear, press, type, cmd, ex, expect, waitFor, snapshot,
  eq, match, fs, path, dir,
}) => {
  beforeEach(clear);

  describe('file lifecycle', () => {
    it(':w <path> writes a copy and leaves the buffer name and modified flag', async () => {
      // Neovim behaviour (verified in a plain nvim): `:w {file}` writes the
      // copy but does not rename the buffer, and 'modified' stays set.
      const other = path.join(dir, 'copy.txt');
      const before = await snapshot();

      await ex('call setline(1, ["one", "two"])');
      await cmd(`write ${other}`);

      const frame = await waitFor((f) => f.grid.some((line) => /copy\.txt.*written/.test(line)),
        'the write message row');
      eq(frame.name, before.name, 'buffer name unchanged');
      eq(frame.modified, true, 'still modified: the buffer was not saved to its own file');
      eq(frame.lines, ['one', 'two']);
      eq(fs.readFileSync(other, 'utf8'), 'one\ntwo\n');
    });

    it(':saveas <path> renames the buffer and clears modified', async () => {
      const other = path.join(dir, 'renamed.txt');

      await ex('call setline(1, ["one", "two"])');
      await cmd(`saveas ${other}`);

      const frame = await expect({ name: other, modified: false, mode: 'n' });
      eq(frame.lines, ['one', 'two']);
      eq(fs.readFileSync(other, 'utf8'), 'one\ntwo\n');
    });

    it(':e <path> reloads another file and re-attaches to it', async () => {
      const other = path.join(dir, 'other.txt');
      fs.writeFileSync(other, 'disk one\ndisk two\n');

      await cmd(`edit ${other}`);
      const frame = await expect({
        lines: ['disk one', 'disk two'],
        name: other,
        modified: false,
      });
      // The fresh buffer must still be live: typing reaches it.
      await press('G');
      await press('A');
      await type('!');
      await press('Escape');
      await expect({ lines: ['disk one', 'disk two!'], modified: true });
    });

    it(':e! reloads the same file from disk, discarding changes', async () => {
      // The document is opened empty, then known content appears on disk, so
      // the buffer and the file differ and the reload is observable.
      const frame0 = await snapshot();
      fs.writeFileSync(frame0.name, 'from disk\n');

      await press('i');
      await type('edited ');
      await press('Escape');
      await expect({ lines: ['edited '], modified: true });

      await cmd('edit!');
      await expect({ lines: ['from disk'], modified: false, name: frame0.name });
    });

    it(':q! discards changes and ends the engine without writing', async () => {
      const frame0 = await snapshot();
      await press('i');
      await type('never written');
      await press('Escape');
      await expect({ modified: true });

      await cmd('q!');
      const frame = await expect({ exited: true });
      match(frame.name, /^nvim: /, 'the status row says the engine ended');
      eq(fs.existsSync(frame0.name) ? fs.readFileSync(frame0.name, 'utf8') : '',
        '', 'nothing was written');
    });
  });
};

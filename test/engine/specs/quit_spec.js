'use strict';

// Quitting is driven by the engine: :q refuses, :wq writes and ends the app.
// This file runs in its own Electron process because the last test exits it.

module.exports = ({
  it, beforeEach, clear, press, type, expect, waitFor, snapshot, expectAppQuit, eq, fs,
}) => {
  beforeEach(clear);

  it(':q refuses to quit when the buffer has unsaved changes', async () => {
    await press('i');
    await type('unsaved');
    await press('Escape');
    await press(':');
    await type('q');
    await press('Enter');

    await waitFor((f) => f.exited === false
      && f.grid.some((line) => /^E37: No write since last change/.test(line)), 'the E37 refusal row');
  });

  it(':wq writes the document and quits the app', async () => {
    await press('i');
    await type('quit test');
    await press('Escape');
    // Eventual state: the modified flag arrives on the state push, so poll it
    // rather than reading one snapshot after the keystrokes.
    const frame = await expect({ modified: true });

    await expectAppQuit(
      async () => {
        await press(':');
        await type('wq');
        await press('Enter');
      },
      () => {
        // Synchronous: this runs inside the quit handler.
        eq(fs.readFileSync(frame.name, 'utf8'), 'quit test\n', 'file written by :wq');
      },
    );
  });
};

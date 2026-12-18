'use strict';

// Key forwarding: DOM keydown -> Nvim key notation. Every editing key goes to
// Neovim, so `nvim.keymap`/`noremap`/`langmap` behave exactly as in Neovim.
// The only local shortcut is font size, on the app modifier (Cmd).

module.exports = ({
  describe, it, beforeEach, clear, press, type, ex, expect, waitFor, snapshot, js, eq, ok,
}) => {
  beforeEach(clear);

  describe('key forwarding', () => {
    it('forwards printable keys, Escape, Enter and arrows', async () => {
      await press('i');
      await type('ab');
      await press('Enter');
      await type('cd');
      await press('Escape');
      await expect({ lines: ['ab', 'cd'] });

      await press('ArrowUp');
      await expect({ caret: { row: 0 } });
      await press('ArrowDown');
      await expect({ caret: { row: 1 } });
    });

    it('forwards Delete and Backspace to the engine, not the view', async () => {
      await ex('call setline(1, ["abc"])');
      await press('A');
      await press('Backspace');
      await expect({ lines: ['ab'], mode: 'i' });

      await press('Home');
      await press('Delete');
      await expect({ lines: ['b'] });
    });

    it('forwards Ctrl keys as <C-key> (e.g. <C-r> redo)', async () => {
      await press('i');
      await type('one');
      await press('Escape');
      await press('u');
      await expect({ lines: [''] });
      await press({ key: 'r', ctrl: true });
      await expect({ lines: ['one'] });
    });

    it('forwards Ctrl-W inside the cmdline', async () => {
      await press(':');
      await type('set number');
      // Let the typed text land before sending the editing key: typing without
      // a settle is fine, but the assertion below is about a *later* effect of
      // an earlier keystroke.
      await waitFor((f) => f.grid[f.visibleRows - 1] === ':set number', 'the typed command');
      await press({ key: 'w', ctrl: true });
      // Wait for the *text*, not the mode: the mode was already 'c', so an
      // `expect({ mode: 'c' })` would match the pre-key frame (learnings 17a).
      // The row is rstripped, so "set " arrives as ":set".
      const frame = await waitFor((f) => f.grid[f.visibleRows - 1] === ':set',
        'the word to be deleted from the cmdline');
      eq(frame.mode, 'c');
      await press('Escape');
      await expect({ mode: 'n' });
    });

    it('forwards pasted text to the engine as a bracketed paste', async () => {
      // Neovim pastes through nvim_paste: multiline text, CRLF and the current
      // mode are its business, not ours.
      await press('i');
      await js(`(() => {
        const data = new DataTransfer();
        data.setData('text/plain', 'pasted\\r\\nsecond line');
        window.dispatchEvent(new ClipboardEvent('paste', {
          clipboardData: data, bubbles: true, cancelable: true,
        }));
        return 'ok';
      })()`);
      await expect({ lines: ['pasted', 'second line'] });
      await press('Escape');
    });

    it('keeps font zoom on the app modifier and Ctrl out of it', async () => {
      const before = await snapshot();
      // Ctrl belongs to Neovim: it must not zoom. (What Neovim does with
      // <C-=> is its business; forwarding is asserted in the test above.)
      await press({ key: '=', ctrl: true });
      await expect({ lines: [''] });
      eq((await snapshot()).metrics.fontPx, before.metrics.fontPx, 'Ctrl-= did not zoom');

      // Cmd (meta) is ours.
      await press({ key: '=', meta: true });
      ok((await snapshot()).metrics.fontPx > before.metrics.fontPx, 'Cmd-= zoomed');
      await press({ key: '0', meta: true });
      await waitFor((f) => f.metrics.fontPx === before.metrics.fontPx, 'zoom reset');
    });
  });
};

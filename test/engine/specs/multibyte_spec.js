'use strict';

// Multibyte text: code points vs UTF-16 units vs bytes vs cells. This is where
// the documented regressions live (a surrogate pair split by a delete, a caret
// column computed from bytes).
//
// Analogous to Neovim's api/buffer_spec.lua multibyte cases plus the bug list in
// AGENTS.md.

module.exports = ({
  describe, it, beforeEach, clear, press, type, click, cmd, ex, expect, waitFor, eq,
}) => {
  beforeEach(clear);

  describe('multibyte', () => {
    it('deletes a nerd font icon as one code point, not half a surrogate pair', async () => {
      // U+F0219 is one code point in two UTF-16 units; a UTF-16 based delete
      // used to leave a lone surrogate behind.
      await press('i');
      await type('a\u{f0219}b');
      await press('Escape');
      await expect({ lines: ['a\u{f0219}b'] });

      await press('0');
      await press('l');
      await press('x');
      const frame = await expect({ lines: ['ab'] });
      eq(Array.from(frame.lines[0]).length, 2, 'exactly the icon was removed');
    });

    it('counts one caret step per wide glyph and two cells per glyph', async () => {
      await press('i');
      await type('日本語');
      await expect({ lines: ['日本語'], caret: { col: 6, style: 'bar' } });

      await press('Escape');
      await press('0');
      await press('x');
      await expect({ lines: ['本語'], caret: { col: 0 } });

      // One wide glyph is still two cells, and the caret sits on its first cell.
      await press('$');
      await expect({ caret: { col: 2 } });
    });

    it('inserts an emoji as a single code point and deletes it whole', async () => {
      await press('i');
      await press('\u{1F600}');
      await press('Escape');
      // The caret has to be part of the expectation: the insert-mode frame and
      // the post-Escape frame both have the same text but different carets.
      const frame = await expect({ lines: ['\u{1F600}'], caret: { col: 0 } });
      eq(Array.from(frame.lines[0]).length, 1, 'one code point');
      // Escape put the cursor *on* the emoji, and in grid mode the caret is a
      // screen cell: the emoji occupies two cells, so the caret is at cell 0 and
      // spans two cells (the glyph draws both).
      eq(frame.caret.col, 0, 'the caret is on the emoji');

      await press('x');
      await expect({ lines: [''] });
    });

    it('substitutes multibyte text through the cmdline', async () => {
      await ex('call setline(1, ["日本語 and 世界"])');
      await cmd('s/世界/world/g');
      await expect({ lines: ['日本語 and world'] });
    });

    it('searches multibyte text through the cmdline', async () => {
      await ex('call setline(1, ["one", "日本語"])');
      await press('/');
      // Wait for the prompt before typing into it: a keystroke that arrives
      // before the cmdline exists is interpreted as normal-mode input.
      await waitFor((f) => f.grid[f.visibleRows - 1] === '/', 'the search prompt');
      await type('日本');
      await press('Enter');
      const frame = await expect({ caret: { row: 1, col: 0 } });
      eq(frame.lines[1], '日本語');
    });

    it('a click after wide glyphs lands on a glyph boundary, not inside one', async () => {
      await ex('call setline(1, ["日本語"])');
      // Cell 1 is the right half of the first glyph: the caret goes to its
      // start. Cell 2 is the start of the second glyph.
      await click(1, 0);
      await expect({ caret: { row: 0, col: 0 } });

      await click(2, 0);
      await expect({ caret: { row: 0, col: 2 } });

      await click(5, 0);
      await expect({ caret: { row: 0, col: 4 } });
    });

    // Known gaps.
    it('a combining mark shares the cell of the letter it combines with', async () => {
      // The grid draws what Neovim sends, and Neovim sends the composed cell:
      // "e" + U+0301 is one cell, not two. (The buffer-former _spanOf() maths
      // counted two, which is why this was pending.)
      await press('i');
      await type('e\u0301');
      await expect({ lines: ['e\u0301'], caret: { col: 1, style: 'bar' } });
    });

    it('Ctrl-V inserts the next character literally', async () => {
      await press('i');
      await press({ key: 'v', ctrl: true });
      await press('Tab');
      // Vim's literal insert: a real tab in the buffer, not expanded spaces.
      await expect({ lines: ['\t'], mode: 'i' });
      await press('Escape');
    });
  });
};

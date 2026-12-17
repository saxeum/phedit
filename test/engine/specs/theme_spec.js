'use strict';

// The Tokyo Night Storm theme and syntax highlighting. The palette used to reach
// the screen through the renderer; now the screen is Neovim's cells, so the
// theme is a highlight set applied by the engine - and a stock instance has
// `syntax` and `filetype` off, so both are enabled too.
//
// Attribute checks are structural; the pixel checks (tier 2) prove the renderer
// actually draws those colours rather than merely resolving them.

module.exports = ({
  describe, it, beforeEach, clear, lua, expect, waitFor, snapshot, js, sleep, eq, ok,
}) => {
  beforeEach(clear);

  const PIXELS = Boolean(process.env.PIXEL_TEST);
  const pixelIt = PIXELS ? it : (name) => it.skip(name, 'set PIXEL_TEST=1 (tier 2: pinned compositor)');

  const hex = (name) => lua(`local hl = vim.api.nvim_get_hl(0, { name = '${name}' })
    return { fg = hl.fg, bg = hl.bg, italic = hl.italic or false, bold = hl.bold or false }`);

  describe('theme', () => {
    it('applies Tokyo Night Storm to the default groups', async () => {
      eq(await lua('return vim.g.colors_name'), null, 'no colorscheme was set');
      const normal = await hex('Normal');
      eq(normal.fg, 0xc0caf5, 'Normal foreground');
      eq(normal.bg, 0x24283b, 'Normal background');

      const comment = await hex('Comment');
      eq(comment.fg, 0x565f89, 'Comment foreground');
      eq(comment.italic, true, 'Comment is italic');

      const string = await hex('String');
      eq(string.fg, 0x9ece6a, 'String green');
      const statement = await hex('Statement');
      eq(statement.fg, 0xbb9af7, 'Statement magenta');
      const type = await hex('Type');
      eq(type.fg, 0x2ac3de, 'Type teal');
      const err = await hex('ErrorMsg');
      eq(err.fg, 0xf7768e, 'errors are the palette red');

      const status = await hex('StatusLine');
      eq(status.bg, 0x1b1e2d, 'the statusline has its own darker bar');
    });

    it('enables syntax and filetype detection, off on a stock instance', async () => {
      // A stock instance has no Syntax/FileType hooks at all, so nothing would
      // ever highlight; enabling them is part of the theme setup.
      ok(await lua("return vim.fn.exists('##Syntax') > 0"), 'the Syntax autocmds are registered');
      ok(await lua("return vim.fn.exists('##FileType') > 0"), 'the FileType autocmds are registered');

      await lua(`
        vim.api.nvim_buf_set_lines(0, 0, -1, true, { '-- a comment', 'local x = "str"' })
        vim.bo.filetype = 'lua'
      `);
      // `synID()` is not a usable oracle here (it reports 0 even when the screen
      // is highlighted); the cells are. Syntax loads on a screen update, so wait.
      const frame = await waitFor((f) => f.cells[0] && f.cells[0][0].hl !== 0,
        'the comment cell to get a syntax highlight');
      const comment = await js(`window.__phedit.highlight(${Number(frame.cells[0][0].hl)})`);
      eq(comment.fg, 0x565f89, 'the syntax highlight is the palette comment colour');
      eq(comment.italic, true, 'and italic');

      // Two tokens, two different highlights: it is not one blanket colour.
      const ids = new Set(frame.cells.slice(0, 2).flat().map((cell) => cell.hl));
      ok(ids.size >= 3, `several syntax highlights on screen: ${ids.size}`);
    });

    it('draws a Lua comment, string and keyword in the palette colours', async () => {
      if (!PIXELS) {
        console.log('     (pixel checks need PIXEL_TEST=1)');
        return;
      }
      await lua(`
        vim.api.nvim_buf_set_lines(0, 0, -1, true, { '-- a comment line here', 'local x = "str"' })
        vim.bo.filetype = 'lua'
      `);
      await waitFor((f) => f.grid[0].startsWith('-- a comment'), 'the lua buffer');
      await sleep(150);

      const probe = await js(`(() => {
        const r = window.__textRenderer, L = r.layout;
        const ink = (row) => {
          const top = Math.round(L.firstBaseline + row * L.lineH - L.baselineOffset);
          const w = Math.round(r.cellW * 22);
          const h = Math.round(L.lineH);
          const px = window.__phedit.pixels(Math.round(L.marginX), r.canvas.height - (top + h), w, h);
          const counts = new Map();
          for (let i = 0; i < px.data.length; i += 4) {
            if (px.data[i + 3] < 200) continue;
            const key = [px.data[i], px.data[i + 1], px.data[i + 2]].join(',');
            counts.set(key, (counts.get(key) || 0) + 1);
          }
          // The most common non-background colour is the text colour.
          return [...counts.entries()].sort((a, b) => b[1] - a[1])
            .map(([colour, n]) => { const [rr, gg, bb] = colour.split(',').map(Number); return { colour: [rr, gg, bb], n }; })
            .filter((c) => c.colour.join(',') !== '36,40,59');
        };
        return { comment: ink(0), code: ink(1) };
      })()`);

      // The comment is #565f89; it used to be drawn in the plain foreground.
      const commentInk = probe.comment[0];
      ok(commentInk, 'the comment row has ink');
      const near = (actual, expected, tolerance = 6) => actual.every((v, i) => Math.abs(v - expected[i]) <= tolerance);
      ok(near(commentInk.colour, [0x56, 0x5f, 0x89]),
        `the comment is the palette comment colour: ${JSON.stringify(commentInk.colour)}`);

      // The code row uses at least two distinct syntax colours (keyword + string).
      const distinct = probe.code.map((c) => c.colour.join(','));
      ok(distinct.length >= 2, `the code row has ${distinct.length} distinct colours: ${JSON.stringify(distinct)}`);
      ok(probe.code.some((c) => near(c.colour, [0x9e, 0xce, 0x6a])), 'a string in palette green');
      ok(probe.code.some((c) => near(c.colour, [0xbb, 0x9a, 0xf7])), 'a keyword in palette magenta');
    });

    it('themes the terminal ANSI colours too', async () => {
      // `:terminal` output goes through the 0-15 palette, so a shell prompt is in
      // the theme rather than the terminal's own colours.
      // ANSI order: 0 black, 1 red, 2 green, 3 yellow, 8 bright black.
      eq(await lua('return vim.g.terminal_color_1'), '#f7768e', 'ANSI 1 is the palette red');
      eq(await lua('return vim.g.terminal_color_2'), '#9ece6a', 'ANSI 2 is the palette green');
      eq(await lua('return vim.g.terminal_color_3'), '#e0af68', 'ANSI 3 is the palette yellow');
      eq(await lua('return vim.g.terminal_color_8'), '#414868', 'ANSI 8 (bright black) is the dark grey');
      eq(await lua('return vim.g.terminal_color_0'), '#1d202f', 'ANSI 0 is the palette black');
    });
  });
};

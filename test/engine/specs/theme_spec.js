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

    it('themes markdown the way tokyonight-storm does', async () => {
      // Measured from the colorscheme's own table: a stock instance links these
      // to other groups, so without them a heading delimiter draws in the wrong
      // colour (the screenshot that started this: a white '#' next to a purple
      // heading, where Ghostty shows teal).
      const delim = await hex('markdownHeadingDelimiter');
      eq(delim.fg, 0x2ac3de, 'heading delimiter teal');
      const delimiter = await hex('Delimiter');
      eq(delimiter.fg, 0x2ac3de, 'Delimiter teal');
      const h1 = await hex('markdownH1');
      eq(h1.fg, 0xbb9af7, 'H1 magenta');
      eq(h1.bold, true, 'H1 bold');
      const h2 = await hex('markdownH2');
      eq(h2.fg, 0x7aa2f7, 'H2 blue');
      const url = await hex('markdownUrl');
      eq(url.fg, 0xff9e64, 'urls orange');
      const rule = await hex('markdownRule');
      eq(rule.fg, 0x7dcfff, 'rules cyan');
      const title = await hex('Title');
      eq(title.fg, 0x7aa2f7, 'Title blue');
      const strong = await hex('@markup.strong');
      eq(strong.bold, true, 'treesitter strong is bold');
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
      await lua(`
        vim.api.nvim_buf_set_lines(0, 0, -1, true, { '-- a comment line here', 'local x = "str"' })
        vim.bo.filetype = 'lua'
      `);
      // Syntax loads on a screen update: wait for the *highlight*, not the text.
      const frame = await waitFor((f) => f.grid[0].startsWith('-- a comment')
        && f.cells[0] && f.cells[0][0].hl !== 0, 'the highlighted lua buffer');

      const comment = await js(`window.__phedit.highlight(${Number(frame.cells[0][0].hl)})`);
      eq(comment.fg, 0x565f89, 'the comment colour');
      eq(comment.italic, true, 'the comment face is italic');

      if (PIXELS) {
        // The rendered ink is that colour, not the plain foreground.
        const probe = await js(`(() => {
          const r = window.__textRenderer, L = r.layout;
          const top = Math.round(L.firstBaseline - L.baselineOffset);
          const w = Math.round(r.cellW * 22), h = Math.round(L.lineH);
          const px = window.__phedit.pixels(Math.round(L.marginX), r.canvas.height - (top + h), w, h);
          const counts = new Map();
          for (let i = 0; i < px.data.length; i += 4) {
            if (px.data[i + 3] < 200) continue;
            const key = [px.data[i], px.data[i + 1], px.data[i + 2]].join(',');
            counts.set(key, (counts.get(key) || 0) + 1);
          }
          return [...counts.entries()].sort((a, b) => b[1] - a[1])
            .map(([colour]) => colour.split(',').map(Number))
            .filter((c) => c.join(',') !== '36,40,59');
        })()`);
        const near = (actual, expected, tolerance = 6) => actual.every((v, i) => Math.abs(v - expected[i]) <= tolerance);
        ok(probe.length > 0 && near(probe[0], [0x56, 0x5f, 0x89]),
          `the comment ink is the palette colour: ${JSON.stringify(probe[0])}`);
      }

      // The bug's fingerprint, structurally: italic glyphs must be drawn in the
      // italic pass (its own atlas texture), not the regular one. Before the
      // fix the frame bound the regular atlas for every quad, so italic text
      // sampled the wrong tiles and comments came out as garbage.
      const info = await js('window.__phedit.instances()');
      ok(info.grid, 'grid mode reports per-face batches');
      ok((info.faces.italic || 0) > 10,
        `italic glyphs in the italic pass: ${JSON.stringify(info.faces)}`);
      ok((info.faces.regular || 0) > 0,
        `the code row is in the regular pass: ${JSON.stringify(info.faces)}`);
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

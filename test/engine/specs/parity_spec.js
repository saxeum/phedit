'use strict';

// The geometry contract, derived from the font and the window rather than from
// magic numbers, and checked against the Neovim that is drawing the grid.
//
// This is the first gate of docs/parity-harness.md: before any pixel comparison
// can mean anything, both sides have to agree on how big a cell is, where the
// grid starts and how many cells fit. Every value here is what a terminal
// emulator (Ghostty) or a native rasteriser would also compute.

module.exports = ({
  describe, it, beforeEach, clear, js, lua, eq, ok, win,
}) => {
  beforeEach(clear);

  const metrics = () => js(`(() => {
    const r = window.__textRenderer;
    r._ensureScene();
    r.invalidate();
    r.render();
    const L = r.layout;
    return {
      cellW: r.cellW,
      advance: r.atlas.advance,
      lineH: r.lineH,
      fontAscent: r.atlas.ascent,
      fontDescent: r.atlas.descent,
      fontPx: r.fontPx,
      dpr: r.dpr,
      marginX: L.marginX,
      marginY: L.marginY,
      cols: L.cols,
      rows: L.rows,
      canvasW: r.canvas.width,
      canvasH: r.canvas.height,
      firstBaseline: L.firstBaseline,
    };
  })()`);

  describe('parity: geometry', () => {
    it('uses the font advance as the cell width, with no horizontal padding', async () => {
      const m = await metrics();
      eq(m.cellW, m.advance, 'cell width is the font advance');
      ok(Number.isInteger(m.cellW), `cell width is a whole device pixel: ${m.cellW}`);
      eq(m.marginX, 0, 'no left margin: every column is text, like a terminal');
      eq(m.cols, Math.floor(m.canvasW / m.cellW), 'columns fill the window');
    });

    it('uses the font line height, not a leading multiplier', async () => {
      // Monofur's hhea gives ascent 1952, descent 452, gap 0 per 2400 units:
      // 1.002 em. A terminal uses exactly that, so the rows line up.
      const m = await metrics();
      const metricsH = Math.round(m.fontAscent + m.fontDescent);
      eq(m.lineH, metricsH, 'line height is ascent + descent');
      eq(m.marginY, 0, 'no top margin: the title bar is outside the content');
      eq(m.rows, Math.floor(m.canvasH / m.lineH), 'rows fill the window');
      ok(m.firstBaseline >= Math.round(m.fontAscent) - 1, 'the first baseline clears the ascent');
    });

    it('hands Neovim exactly the grid it thinks it has', async () => {
      const m = await metrics();
      const columns = await lua('return vim.o.columns');
      const lines = await lua('return vim.o.lines');
      eq(m.cols, columns, 'nvim columns == our columns');
      eq(m.rows, lines, 'nvim lines == our rows (the cmdline row is a row)');
    });

    it('carries the window title Neovim set', async () => {
      // A terminal's window title is the string Neovim sends over OSC 0/2; ours
      // has to be the same string, not a guess at the file name.
      const state = await js('window.__textRenderer.source.state.title');
      const doc = await js('document.title');
      const windowTitle = win.getTitle();
      ok(state.length > 0, `nvim sent a title: ${JSON.stringify(state)}`);
      eq(doc, state, 'document.title mirrors the set_title event');
      eq(windowTitle, state, 'the OS window title follows it');
      ok(state.includes('buf-'), `and it names the buffer: ${state}`);
    });
  });
};

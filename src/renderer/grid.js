'use strict';

// Dual-mode module: `require()` in Node (unit tests), `window.Phedit.grid` in
// the renderer. Load order lives in index.html. See docs/testing.md.
//
// The cell model behind the grid UI. It knows nothing about WebGL or Neovim's
// protocol: `ui-events.js` translates events into these calls, the renderer
// draws `cells()`, and both are unit tested against recorded batches
// (test/fixtures/ui).
//
// A cell is `{ text, hlId }`. `text` is a short string (normally one code
// point); the right half of a double-width glyph is the empty string.

(function () {
  const IS_NODE = typeof module === 'object' && module.exports;

  function createGrid(width = 0, height = 0) {
    const grid = {
      width: 0,
      height: 0,
      rows: [],
    };

    const blank = () => ({ text: ' ', hlId: 0 });

    grid.resize = (w, h) => {
      grid.width = w;
      grid.height = h;
      grid.rows = Array.from({ length: h }, () => ({
        cells: Array.from({ length: w }, blank),
        wrap: false,
      }));
    };

    // grid_resize: Neovim follows a resize with a full redraw, so clearing is
    // correct and keeps the model simple.
    grid.clear = () => {
      for (const row of grid.rows) {
        for (let c = 0; c < row.cells.length; c++) row.cells[c] = blank();
      }
    };

    /**
     * grid_line. `cells` is `[text(, hl_id(, repeat))]`; an omitted `hl_id`
     * means "same as the previous cell in this call"; `repeat` repeats the
     * cell that many times; a short array leaves the rest of the row unchanged.
     */
    grid.line = (row, colStart, cells, wrap) => {
      const target = grid.rows[row];
      if (!target) return;
      let col = colStart;
      let lastHl = 0;
      for (const cell of cells) {
        const text = cell[0];
        if (cell.length > 1) lastHl = cell[1];
        const repeat = cell.length > 2 ? cell[2] : 1;
        for (let i = 0; i < repeat; i++) {
          if (col >= target.cells.length) break;
          target.cells[col] = { text, hlId: lastHl };
          col++;
        }
      }
      if (typeof wrap === 'boolean') target.wrap = wrap;
    };

    /**
     * grid_scroll: move `[top,bot)` rows up by `rows` (negative: down) and
     * `[left,right)` cells left by `cols`, blanking what is uncovered.
     */
    grid.scroll = (top, bot, left, right, rows, cols) => {
      if (rows) {
        if (rows > 0) {
          for (let r = top; r < bot - rows; r++) grid.rows[r] = grid.rows[r + rows];
          for (let r = Math.max(top, bot - rows); r < bot; r++) {
            grid.rows[r] = { cells: Array.from({ length: grid.width }, blank), wrap: false };
          }
        } else {
          for (let r = bot - 1; r >= top - rows; r--) grid.rows[r] = grid.rows[r + rows];
          for (let r = top; r < Math.min(bot, top - rows); r++) {
            grid.rows[r] = { cells: Array.from({ length: grid.width }, blank), wrap: false };
          }
        }
      }
      if (cols) {
        for (let r = top; r < bot; r++) {
          const cells = grid.rows[r].cells;
          if (cols > 0) {
            for (let c = left; c < right - cols; c++) cells[c] = cells[c + cols];
            for (let c = Math.max(left, right - cols); c < right; c++) cells[c] = blank();
          } else {
            for (let c = right - 1; c >= left - cols; c--) cells[c] = cells[c + cols];
            for (let c = left; c < Math.min(right, left - cols); c++) cells[c] = blank();
          }
        }
      }
    };

    /** A row's text, trailing blanks trimmed (what a test wants to assert). */
    grid.rowText = (row) => {
      const target = grid.rows[row];
      if (!target) return '';
      return target.cells.map((cell) => cell.text).join('').replace(/\s+$/, '');
    };

    grid.cells = (row) => (grid.rows[row] ? grid.rows[row].cells : []);

    /** Does the row wrap into the next one (grid_line's `wrap` flag)? */
    grid.wraps = (row) => Boolean(grid.rows[row] && grid.rows[row].wrap);

    grid.resize(width, height);
    return grid;
  }

  const api = { createGrid };
  if (IS_NODE) module.exports = api;
  else (window.Phedit = window.Phedit || {}).grid = api;
})();

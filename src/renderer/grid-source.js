'use strict';

// Dual-mode module: `require()` in Node, `window.Phedit.gridSource` in the
// renderer. See docs/testing.md.
//
// The nvim text source for the grid UI: the `ext_linegrid` cell model.
//
//   * `rows`, `cells`, caret from `grid_cursor_goto`, shape from `mode_info_set`
//     - this is what is drawn;
//   * the engine's buffer text, buffer cursor, `mode`, name and `modified` are
//     read on demand for the test surface (see renderer.js `snapshot()`), not
//     pushed on every edit.
//
// Nothing here talks to WebGL; the renderer draws `state.grid`.

(function () {
  const IS_NODE = typeof module === 'object' && module.exports;
  const deps = IS_NODE
    ? {
      uiEvents: require('./ui-events'),
      keys: require('./keys'),
    }
    : window.Phedit;
  const { createState, applyBatch, cursorStyle } = deps.uiEvents;
  const { toNvimKeys } = deps.keys;

  class GridSource {
    /** @param {{input:Function, resize:Function, mouse:Function}} api */
    constructor(api) {
      this.api = api;
      this.state = createState();
      this.gridCols = 0;
      this.gridRows = 0;
      // The engine ended (VimLeavePre, :wq, :q). The status row says why.
      this.exited = false;
      this.name = '';
    }

    // -- grid channel --------------------------------------------------------
    /** Fresh engine: a new grid, and a cleared exit state. */
    reset() {
      // The highlight table and mode info must survive: a new engine sends them
      // once at startup, and those patches can be applied *before* the restart
      // completes. Dropping them here would leave the app drawing everything in
      // the default colour (found by sampling pixels: a lua comment was palette
      // fg instead of #565f89).
      const prev = this.state;
      this.state = createState();
      this.state.highlights = prev.highlights;
      this.state.modeInfo = prev.modeInfo;
      this.state.cursorStyleEnabled = prev.cursorStyleEnabled;
      // Same reasoning for the window title: it arrives once, with the startup
      // patch, which can land before this reset.
      this.state.title = prev.title;
      this.gridCols = 0;
      this.gridRows = 0;
      this.exited = false;
      this.name = '';
    }

    /** Apply one redraw batch (all events of one `flush`). */
    applyEvents(events) {
      applyBatch(this.state, events);
      const resize = this.state.requests.resize;
      if (resize) {
        this.gridCols = resize[0];
        this.gridRows = resize[1];
        this.state.requests.resize = null;
      }
    }

    get grid() { return this.state.grid; }
    get cursor() { return this.state.cursor; }
    /** Descriptive mode name ('normal', 'insert', 'cmdline_normal', ...). */
    get gridMode() { return this.state.mode; }
    get style() { return cursorStyle(this.state); }

    /** `bar` and `underline` for the snapshot; the renderer does not guess. */
    get cursorStyle() {
      const shape = this.style.shape;
      if (shape === 'vertical') return 'bar';
      if (shape === 'horizontal') return 'underline';
      return 'block';
    }

    /** The renderer tells us the size it can draw; nvim owns the grid. */
    noteGrid(cols, rows) {
      if (cols === this.gridCols && rows === this.gridRows) return;
      this.gridCols = cols;
      this.gridRows = rows;
      this.api.resize(cols, rows);
    }

    /** DOM keydown -> Nvim key notation; the engine decides what it means. */
    handleKey(e) {
      const keys = toNvimKeys(e);
      if (!keys) return false;
      this.api.input(keys);
      return true;
    }

    /** A bracketed paste, handled by Neovim (CRLF, multiline, mode). */
    paste(text) {
      if (this.api.paste) this.api.paste(text);
    }

    /** Grid coordinates, in cells: no byte conversion in the input path. */
    mouse(row, col, button = 'left', action = 'press', modifier = '') {
      if (!this.api.mouse) return;
      this.api.mouse(button, action, modifier, row, col);
    }
  }

  const api = { GridSource };
  if (IS_NODE) module.exports = api;
  else (window.Phedit = window.Phedit || {}).gridSource = api;
})();

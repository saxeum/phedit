'use strict';

// Dual-mode module: `require()` in Node (unit tests), `window.Phedit.<name>` in
// the renderer. The renderer is loaded as classic scripts (no build step, and
// ES modules do not work over file://), so each module is an IIFE that exports
// to a namespace. Load order lives in index.html. See docs/testing.md.

(function () {
  const IS_NODE = typeof module === 'object' && module.exports;
  const deps = IS_NODE
    ? { constants: require('./constants') }
    : window.Phedit;
  const { TAB_SPACES } = deps.constants;
  // ---------------------------------------------------------------------------
  // Editor state (pure data, all indices are code points, not UTF-16 units)
  // ---------------------------------------------------------------------------

  class Editor {
    constructor() {
      this.lines = [''];
      this.row = 0;
      this.col = 0;
      this.scroll = 0;   // first visible *visual* line
      this.wantVCol = -1; // preferred visual column while moving up/down
    }

    codePoints(row = this.row) {
      return Array.from(this.lines[row]);
    }

    insertText(text) {
      // Tabs are expanded on the way in: the buffer stays a plain character
      // grid, so the soft-wrap and cursor mappings need no tab special cases.
      const parts = text.replace(/\r\n?/g, '\n').replace(/\t/g, ' '.repeat(TAB_SPACES)).split('\n');
      const cps = this.codePoints();
      const head = cps.slice(0, this.col);
      const tail = cps.slice(this.col);
      const first = Array.from(parts[0]);

      if (parts.length === 1) {
        this.lines[this.row] = head.concat(first, tail).join('');
        this.col = head.length + first.length;
      } else {
        const merged = [head.concat(first).join('')];
        for (let i = 1; i < parts.length - 1; i++) merged.push(parts[i]);
        merged.push(Array.from(parts[parts.length - 1]).concat(tail).join(''));
        this.lines.splice(this.row, 1, ...merged);
        this.row += parts.length - 1;
        this.col = Array.from(parts[parts.length - 1]).length;
      }
      this.wantVCol = -1;
    }

    backspace() {
      if (this.col > 0) {
        const cps = this.codePoints();
        cps.splice(this.col - 1, 1);
        this.lines[this.row] = cps.join('');
        this.col -= 1;
      } else if (this.row > 0) {
        const prev = this.codePoints(this.row - 1);
        this.lines.splice(this.row - 1, 2, this.lines[this.row - 1] + this.lines[this.row]);
        this.row -= 1;
        this.col = prev.length;
      }
      this.wantVCol = -1;
    }

    deleteForward() {
      const cps = this.codePoints();
      if (this.col < cps.length) {
        cps.splice(this.col, 1);
        this.lines[this.row] = cps.join('');
      } else if (this.row < this.lines.length - 1) {
        this.lines.splice(this.row, 2, this.lines[this.row] + this.lines[this.row + 1]);
      }
      this.wantVCol = -1;
    }

    moveLeft() {
      if (this.col > 0) this.col -= 1;
      else if (this.row > 0) { this.row -= 1; this.col = this.codePoints().length; }
      this.wantVCol = -1;
    }

    moveRight() {
      if (this.col < this.codePoints().length) this.col += 1;
      else if (this.row < this.lines.length - 1) { this.row += 1; this.col = 0; }
      this.wantVCol = -1;
    }

    moveToLineStart() { this.col = 0; this.wantVCol = -1; }
    moveToLineEnd() { this.col = this.codePoints().length; this.wantVCol = -1; }

    isEmpty() {
      return this.lines.length === 1 && this.lines[0].length === 0;
    }
  }
  const api = { Editor };
  if (IS_NODE) module.exports = api;
  else (window.Phedit = window.Phedit || {}).editor = api;
})();

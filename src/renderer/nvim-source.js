'use strict';

// Dual-mode module: `require()` in Node (unit tests), `window.Phedit.<name>` in
// the renderer. The renderer is loaded as classic scripts (no build step, and
// ES modules do not work over file://), so each module is an IIFE that exports
// to a namespace. Load order lives in index.html. See docs/testing.md.

(function () {
  const IS_NODE = typeof module === 'object' && module.exports;
  const deps = IS_NODE
    ? { keys: require('./keys') }
    : window.Phedit;
  const { MODE_LABELS, toNvimKeys } = deps.keys;
  class NvimSource {
    /** @param {{input:Function,setCursor:Function,reload:Function,resize:Function,onLines:Function,onState:Function,onReset:Function}} api */
    constructor(api) {
      this.api = api;
      this.lines = [''];
      this.row = 0;          // 0-based, our own coordinates (code points)
      this.col = 0;
      this.byteCol = 0;
      this.mode = 'n';
      this.name = '';
      this.modified = false;
      this.scroll = 0;
      this.wantVCol = -1;
      this.encoder = new TextEncoder();
      this.decoder = new TextDecoder();

      // Bottom chrome, fed by ext_cmdline / ext_messages / msg_showcmd.
      this.cmdline = null;      // { text, pos (bytes), firstc, prompt }
      // Vim's message area is a *list*: msg_show appends (or replaces the last
      // entry when replace_last is set) and msg_clear empties it. Long output
      // such as `:lua for i=1,30 do print(i) end` must keep its earlier lines.
      this.messages = [];       // [{ kind, text }]
      this.showcmd = '';        // pending keys, e.g. "d" or "3x"
      this.exited = false;      // the engine ended (VimLeavePre, :wq, :q)
    }

    get isEmpty() { return false; }

    /** Insert-like modes get a thin bar, the rest a terminal-style block. */
    get cursorStyle() {
      const m = this.mode;
      return m === 'i' || m === 'ic' || m === 'ix' || m === 'R' || m === 'Rc' || m === 'Rx'
        ? 'bar' : 'block';
    }

    get statusLabel() {
      const label = MODE_LABELS[this.mode] || this.mode.toUpperCase();
      const name = this.name ? this.name.replace(/.*\//, '') : '[No Name]';
      return ` ${label} ${this.modified ? '+' : ''} ${name} `;
    }

    /** Apply a cmdline/message/showcmd patch from the engine. */
    applyUi(patch) {
      if (!patch) return;
      if ('cmdline' in patch) {
        if (patch.cmdline === null) {
          this.cmdline = null;
        } else {
          this.cmdline = this.cmdline
            ? { ...this.cmdline, ...patch.cmdline }
            : { text: '', pos: 0, firstc: ':', prompt: '', ...patch.cmdline };
          // `pos` is a byte offset into the cmdline text; the grid needs code
          // points. Only meaningful while a cmdline exists: cmdline_hide sends
          // { cmdline: null } and used to throw here, killing the invalidate().
          this.cmdline.cpPos = this.cpIndex(this.cmdline.text || '', this.cmdline.pos || 0);
        }
      }
      if ('message' in patch) {
        const msg = patch.message;
        if (msg === null) {
          this.messages = [];
        } else if (msg.text) {
          if (msg.replaceLast && this.messages.length) {
            this.messages[this.messages.length - 1] = { kind: msg.kind, text: msg.text };
          } else {
            this.messages.push({ kind: msg.kind, text: msg.text });
          }
        }
      }
      if ('showcmd' in patch) this.showcmd = patch.showcmd || '';
    }

    /** Code-unit prefix of `line` holding `byteCol` bytes -> code point count. */
    cpIndex(line, byteCol) {
      if (!byteCol) return 0;
      const bytes = this.encoder.encode(line);
      if (byteCol >= bytes.length) return Array.from(line).length;
      return Array.from(this.decoder.decode(bytes.subarray(0, byteCol))).length;
    }

    byteOffset(line, cpCol) {
      if (!cpCol) return 0;
      return this.encoder.encode(Array.from(line).slice(0, cpCol).join('')).length;
    }

    handleKey(e) {
      const keys = toNvimKeys(e);
      if (!keys) return false;
      this.api.input(keys);
      return true;
    }

    /** Renderer tells us the visible grid; nvim uses it for wrap/textwidth. */
    noteGrid(cols, rows) {
      if (cols === this.gridCols && rows === this.gridRows) return;
      this.gridCols = cols;
      this.gridRows = rows;
      this.api.resize(cols, rows);
    }

    setCursorAt(row, cpCol) {
      const line = this.lines[row] || '';
      this.api.setCursor(row, this.byteOffset(line, cpCol));
    }

    applyDelta(delta) {
      if (!delta || !Array.isArray(delta.data)) return; // nothing usable: keep view
      // nvim's on_lines reports the *old* range [first, last) plus the new lines
      // that replace it, so the delete count is last - first (new_last is the end
      // of the new range and must not be used here).
      const { first, last, data } = delta;
      const next = this.lines.slice();
      next.splice(first, Math.max(0, last - first), ...data);
      if (next.length === 0) next.push('');
      this.lines = next;
    }

    applyState(state) {
      if (!state) return;
      if (typeof state.mode === 'string') this.mode = state.mode;
      if (typeof state.name === 'string') this.name = state.name;
      if (typeof state.modified === 'boolean') this.modified = state.modified;
      if (typeof state.row === 'number' && state.row >= 1) {
        this.row = Math.min(state.row - 1, this.lines.length - 1);
      }
      if (typeof state.col === 'number') {
        this.byteCol = state.col;
        this.col = this.cpIndex(this.lines[this.row] || '', state.col);
      }
    }
  }
  const api = { NvimSource };
  if (IS_NODE) module.exports = api;
  else (window.Phedit = window.Phedit || {}).nvimSource = api;
})();

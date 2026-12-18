'use strict';

// Dual-mode module: `require()` in Node (unit tests), `window.Phedit.<name>` in
// the renderer. The renderer is loaded as classic scripts (no build step, and
// ES modules do not work over file://), so each module is an IIFE that exports
// to a namespace. Load order lives in index.html. See docs/testing.md.

(function () {
  const IS_NODE = typeof module === 'object' && module.exports;
  // ---------------------------------------------------------------------------
  // Neovim source: the same view interface, backed by msgpack-rpc
  // docs/nvim-rpc.md explains the protocol details.
  // ---------------------------------------------------------------------------

  const SPECIAL_KEYS = {
    Enter: 'CR', Tab: 'Tab', Backspace: 'BS', Escape: 'Esc', Delete: 'Del',
    ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down',
    Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
    Insert: 'Insert',
  };

  const MODE_LABELS = {
    n: 'NORMAL', no: 'NORMAL', nov: 'NORMAL', noV: 'NORMAL', niI: 'NORMAL', niR: 'NORMAL',
    i: 'INSERT', ic: 'INSERT', ix: 'INSERT',
    R: 'REPLACE', Rc: 'REPLACE', Rx: 'REPLACE',
    v: 'VISUAL', V: 'V-LINE', '\u0016': 'V-BLOCK',
    s: 'SELECT', S: 'S-LINE', '\u0013': 'S-BLOCK',
    c: 'COMMAND', cv: 'COMMAND', ce: 'COMMAND',
    t: 'TERMINAL',
  };

  /** Translate a DOM keydown into Nvim's key notation. */
  function toNvimKeys(e) {
    const mods = [];
    if (e.metaKey) mods.push('D');
    if (e.ctrlKey) mods.push('C');
    if (e.altKey) mods.push('A');

    const special = SPECIAL_KEYS[e.key];
    if (special) {
      if (e.shiftKey) mods.push('S');
      return `<${mods.map((m) => `${m}-`).join('')}${special}>`;
    }
    if (Array.from(e.key).length !== 1) return null;

    // '<' has to be escaped in key notation, with or without modifiers.
    const base = e.key === '<' ? '<lt>' : e.key;
    if (mods.length === 0) return base;
    // Ctrl/Cmd/Alt + printable: the shift is already baked into e.key.
    return `<${mods.map((m) => `${m}-`).join('')}${base}>`;
  }
  const api = { SPECIAL_KEYS, MODE_LABELS, toNvimKeys };
  if (IS_NODE) module.exports = api;
  else (window.Phedit = window.Phedit || {}).keys = api;
})();

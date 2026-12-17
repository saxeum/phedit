'use strict';

// Dual-mode module: `require()` in Node (unit tests), `window.Phedit.<name>` in
// the renderer. The renderer is loaded as classic scripts (no build step, and
// ES modules do not work over file://), so each module is an IIFE that exports
// to a namespace. Load order lives in index.html. See docs/testing.md.

(function () {
  const IS_NODE = typeof module === 'object' && module.exports;
  // ---------------------------------------------------------------------------
  // Config
  // ---------------------------------------------------------------------------

  const FONT_FAMILY = 'Monofur NFM';

  // Tokyo Night "storm".
  const BG = [0x24 / 255, 0x28 / 255, 0x3b / 255];       // #24283b
  const FG = [0xc0 / 255, 0xca / 255, 0xf5 / 255, 1.0];  // #c0caf5
  const PLACEHOLDER_COLOR = [FG[0], FG[1], FG[2], 0.35];
  const BG_COLOR = [BG[0], BG[1], BG[2], 1.0];

  const BASE_FONT_PX = 16;   // CSS px at zoom 1
  const LINE_HEIGHT_EM = 1.45;
  const MARGIN_X_EM = 1.75;
  // Top margin: keeps text clear of the hidden-inset title bar.
  const MARGIN_Y_EM = 2.2;
  // Grid mode: the bottom margin only needs to be a visual stop, because the
  // last grid row is Neovim's command line. A symmetric margin there leaves a
  // band of empty pixels under the command line.
  const GRID_MARGIN_BOTTOM_EM = 0.5;
  const ATLAS_SIZE = 2048;
  const CARET_BLINK_MS = 530;
  const TAB_SPACES = 4;
  const PLACEHOLDER = 'type something...';

  // `location` only exists in the renderer.
  const DEBUG = typeof location !== 'undefined'
    && new URLSearchParams(location.search).has('debug');
  const api = { FONT_FAMILY, BG, FG, PLACEHOLDER_COLOR,
    BG_COLOR, BASE_FONT_PX,
    LINE_HEIGHT_EM, MARGIN_X_EM, MARGIN_Y_EM, GRID_MARGIN_BOTTOM_EM, ATLAS_SIZE,
    CARET_BLINK_MS, TAB_SPACES, PLACEHOLDER, DEBUG };
  if (IS_NODE) module.exports = api;
  else (window.Phedit = window.Phedit || {}).constants = api;
})();

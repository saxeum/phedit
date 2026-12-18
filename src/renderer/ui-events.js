'use strict';

// Dual-mode module: `require()` in Node (unit tests), `window.Phedit.uiEvents`
// in the renderer. See docs/testing.md.
//
// Translates a redraw batch into model updates: grid cells, highlights, cursor,
// mode. It is the only place that knows the wire format, and it is unit tested
// against recorded batches (test/fixtures/ui) so the rules are pinned before
// anything draws.
//
// Events arrive as `[name, args, args, ...]`: repeated events of the same kind
// share one name and are followed by several argument tuples (`grid_line` does
// exactly this), so each event's payloads are `event.slice(1)`.

(function () {
  const IS_NODE = typeof module === 'object' && module.exports;
  const deps = IS_NODE
    ? { grid: require('./grid'), highlights: require('./highlights') }
    : window.Phedit;
  const { createGrid } = deps.grid;
  const { createHighlights } = deps.highlights;

  function createState(cols = 0, rows = 0) {
    return {
      grid: createGrid(cols, rows),
      highlights: createHighlights(),
      cursor: { row: 0, col: 0 },
      mode: 'n',
      modeIndex: 0,
      modeInfo: [],
      cursorStyleEnabled: false,
      // Window title as Neovim set it (the string a terminal gets over OSC 0),
      // so phedit's window can carry the same title a terminal window does.
      title: '',
      requests: { resize: null },
      flushed: false,
      unknown: new Map(), // name -> count, for forward-compatibility diagnostics
    };
  }

  function applyOne(state, name, args) {
    switch (name) {
      case 'grid_resize': {
        const [, width, height] = args;
        state.grid.resize(width, height);
        state.requests.resize = [width, height];
        break;
      }
      case 'grid_clear':
        state.grid.clear();
        break;
      case 'grid_line': {
        // [grid, row, col_start, cells, wrap]
        const [, row, colStart, cells, wrap] = args;
        state.grid.line(row, colStart, cells, wrap);
        break;
      }
      case 'grid_scroll': {
        // [grid, top, bot, left, right, rows, cols]
        const [, top, bot, left, right, rows, cols] = args;
        state.grid.scroll(top, bot, left, right, rows, cols);
        break;
      }
      case 'grid_cursor_goto': {
        const [, row, col] = args;
        state.cursor = { row, col };
        break;
      }
      case 'hl_attr_define': {
        const [id, rgb] = args;
        state.highlights.define(id, rgb);
        break;
      }
      case 'hl_group_set': {
        const [groupName, id] = args;
        state.highlights.group(groupName, id);
        break;
      }
      case 'default_colors_set': {
        const [fg, bg, sp] = args;
        state.highlights.setDefaults(fg, bg, sp);
        break;
      }
      case 'mode_info_set': {
        const [enabled, modeInfo] = args;
        state.cursorStyleEnabled = Boolean(enabled);
        state.modeInfo = modeInfo || [];
        break;
      }
      case 'mode_change': {
        const [mode, modeIndex] = args;
        state.mode = mode;
        state.modeIndex = modeIndex;
        break;
      }
      case 'set_title':
        state.title = typeof args[0] === 'string' ? args[0] : '';
        break;
      case 'set_icon':
        // Only windowing systems that separate icon from title need this.
        break;
      case 'flush':
        state.flushed = true;
        break;
      default:
        state.unknown.set(name, (state.unknown.get(name) || 0) + 1);
        break;
    }
    return state;
  }

  /** Apply one `redraw` notification payload (an array of events). */
  function applyBatch(state, events) {
    for (const event of events) {
      if (!Array.isArray(event) || typeof event[0] !== 'string') continue;
      for (const args of event.slice(1)) {
        if (Array.isArray(args)) applyOne(state, event[0], args);
      }
    }
    return state;
  }

  /** The cursor shape for the current mode, from `mode_info_set`. */
  function cursorStyle(state) {
    const info = state.modeInfo[state.modeIndex] || {};
    const shape = info.cursor_shape || 'block';
    return {
      shape,
      percentage: typeof info.cell_percentage === 'number' ? info.cell_percentage : 0,
      blinkwait: info.blinkwait || 0,
      blinkon: info.blinkon || 0,
      blinkoff: info.blinkoff || 0,
      attrId: info.attr_id || 0,
      name: info.name || state.mode,
    };
  }

  const api = { createState, applyBatch, applyOne, cursorStyle };
  if (IS_NODE) module.exports = api;
  else (window.Phedit = window.Phedit || {}).uiEvents = api;
})();

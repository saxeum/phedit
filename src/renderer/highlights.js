'use strict';

// Dual-mode module: `require()` in Node (unit tests), `window.Phedit.highlights`
// in the renderer. See docs/testing.md.
//
// The highlight table behind the grid UI: `hl_attr_define`, `default_colors_set`
// and `hl_group_set`, resolved to what the renderer needs (foreground,
// background, bold, italic, underline, reverse). Colours stay as Neovim's
// integers here; `rgb()` converts.
//
// Neovim sends `-1` for "use the default", which is why `resolve()` starts from
// the defaults and only overrides what the attribute actually sets.

(function () {
  const IS_NODE = typeof module === 'object' && module.exports;

  const FLAGS = ['bold', 'italic', 'underline', 'undercurl', 'underdouble',
    'underdotted', 'underdashed', 'strikethrough', 'reverse', 'standout', 'nocombine'];

  function createHighlights() {
    const defaults = { fg: -1, bg: -1, sp: -1 };
    const attrs = new Map();     // id -> raw rgb attribute map
    const groups = new Map();    // name -> id
    const names = new Map();     // id -> name
    // Resolving allocates an object and walks the flag list; a full-screen frame
    // asks for the same handful of ids thousands of times, so cache the result
    // until the table changes.
    const resolved = new Map();  // id -> resolved attribute

    const hl = {
      /** default_colors_set */
      setDefaults: (fg, bg, sp) => {
        defaults.fg = fg;
        defaults.bg = bg;
        defaults.sp = sp;
        resolved.clear();
      },

      /** hl_attr_define: `rgb` is Neovim's `rgb_attr` map. */
      define: (id, rgb) => {
        attrs.set(id, rgb || {});
        resolved.clear();
      },

      /** hl_group_set */
      group: (name, id) => {
        groups.set(name, id);
        if (name) names.set(id, name);
      },

      /** The id of a named group, or 0 (Normal) when unknown. */
      id: (name) => (groups.has(name) ? groups.get(name) : 0),

      /** The name of an id, or '' when Neovim did not name it. */
      name: (id) => names.get(id) || '',

      defaults: () => ({ ...defaults }),

      /**
       * Resolve a cell's highlight id. Unknown ids and 0 mean "the defaults":
       * that is what happens before any `hl_attr_define`, and it is what a cell
       * with no attributes should look like.
       */
      resolve: (id) => {
        const cached = resolved.get(id);
        if (cached !== undefined) return cached;
        const attr = attrs.get(id) || {};
        const out = {
          fg: typeof attr.foreground === 'number' && attr.foreground >= 0
            ? attr.foreground : defaults.fg,
          bg: typeof attr.background === 'number' && attr.background >= 0
            ? attr.background : defaults.bg,
          sp: typeof attr.special === 'number' && attr.special >= 0
            ? attr.special : defaults.sp,
          bold: false,
          italic: false,
          underline: false,
          undercurl: false,
          underdouble: false,
          underdotted: false,
          underdashed: false,
          strikethrough: false,
          reverse: false,
          standout: false,
          nocombine: false,
        };

        for (const flag of FLAGS) {
          if (attr[flag] === true || attr[flag] === 1) out[flag] = true;
        }
        // The renderer draws all four underline styles as an underline for now.
        for (const flag of ['undercurl', 'underdouble', 'underdotted', 'underdashed']) {
          if (out[flag]) out.underline = true;
        }
        if (out.reverse) {
          const fg = out.fg;
          out.fg = out.bg;
          out.bg = fg;
        }
        resolved.set(id, out);
        return out;
      },
    };

    return hl;
  }

  /**
   * Neovim's 0xRRGGBB (or -1) to a GL colour array: RGBA with alpha 1, because
   * the shader multiplies the glyph's coverage by `colour.a`. A 3-component
   * array here silently makes every quad transparent (alpha = undefined -> NaN).
   */
  function rgb(value, fallback = [0, 0, 0]) {
    if (typeof value !== 'number' || value < 0) return [...fallback.slice(0, 3), 1];
    return [((value >> 16) & 0xff) / 255, ((value >> 8) & 0xff) / 255, (value & 0xff) / 255, 1];
  }

  const api = { createHighlights, rgb };
  if (IS_NODE) module.exports = api;
  else (window.Phedit = window.Phedit || {}).highlights = api;
})();

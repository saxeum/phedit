# phedit

A minimal Electron app: an editable text box rendered with **WebGL 2** in
**Monofur Nerd Font Mono**, using the **Tokyo Night Storm** palette (`#24283b`
background, `#c0caf5` foreground).

With Neovim as the engine the palette is a **highlight set** applied by the
engine (Normal, Comment, String, Statement, Type, StatusLine, LineNr, Pmenu,
Diff*, plus the ANSI terminal colours) together with `syntax on` and
`filetype plugin indent on`, which a stock instance does not enable. It is only
applied when you have no `colorscheme`: your own theme wins.

```bash
npm install
npm start          # built-in editor
npm run nvim       # Neovim's screen, drawn as a cell grid (msgpack-rpc)
```

## Engines

Two interchangeable text sources sit behind the same renderer:

| | built-in editor | Neovim engine (`npm run nvim`) |
| --- | --- | --- |
| Text, undo, registers, ex commands | `Editor` in `renderer.js` | `nvim --embed`, driven over msgpack-rpc |
| Wrap, scroll, caret, drawing | phedit | phedit |
| Needs | nothing | an `nvim` binary (`NVIM_BIN=/path/to/nvim` to override) |

The Neovim path gives real modal editing — operators, counts, macros, registers,
undo trees, `:%s`, `:e`/`:w`, search, plugins — while keeping this renderer's
pixel-exact output.

It behaves like Neovim, because the UI text comes from Neovim (`ext_cmdline`,
`ext_messages`, `msg_showcmd`) rather than being reimplemented:

- the command line appears on the second-to-last row: `:`/`/`/`?` prompt, the text
  you typed, and the cursor where Neovim says it is;
- messages and errors (`E492: Not an editor command`, `E32: No file name`,
  `"untitled.txt" 3L, 42B written`) appear there in red, and longer output grows
  upward over the text like Vim's message area, including the
  "Press ENTER or type command to continue" prompt;
- pending keys (`d`, `3x`, `y`) show at the right of the status row;
- the caret is a bar in insert-like modes and a block otherwise;
- `:w` writes the document and `:wq` / `:q` / `:qa` quit the app, because Neovim
  exiting is what quits it. `:q` with unsaved changes still refuses, as it should.

The document is `PHEDIT_FILE`, else the first CLI argument, else a scratch file in
Electron's `userData` directory (`untitled.txt`) — a named buffer is what makes
`:w`/`:wq` work, exactly as in Neovim:

```bash
npm run nvim -- ~/notes.md
PHEDIT_FILE=~/notes.md npm run nvim
```

How it is wired (and the traps involved: `--embed` silently not processing input
without an attached UI, the 0.11 Lua `on_lines` signature, byte-vs-cell columns,
the `neovim` JS client swallowing `console`) is written up in
[docs/nvim-rpc.md](docs/nvim-rpc.md), with measurements.

## Controls

Just start typing; there is no DOM text field, the canvas *is* the text box.

| Keys | Action |
| --- | --- |
| printable keys | insert (emoji and nerd font icons included) |
| `Enter` | new line |
| `Tab` | indent (4 spaces) |
| `Backspace` / `Delete` | delete backwards / forwards, joining lines at the edges |
| `Left` / `Right` | move, crossing line boundaries |
| `Up` / `Down` | move by visual line, keeping the column (soft wrap aware) |
| `Home` / `End` | start / end of line |
| click | place the caret |
| `Cmd/Ctrl` `V` | paste (tabs expanded, CRLF normalised) |
| `Cmd/Ctrl` `+` / `-` / `0` | font size / reset |

With `npm run nvim` the same keys go to Neovim instead (so `:` commands, `dd`,
`ciw`, macros, `u`/`Ctrl-r`, … all work), and only the font-size shortcuts stay
local.

The caret blinks at 530 ms and only while the window has focus.

## How the quality is achieved

The naive way to draw text in WebGL is to bake a glyph atlas once and then
scale quads, which always resamples: letters get soft and spacing drifts. This
app does the opposite — it treats the GPU as a compositor for text that was
rasterised at the exact size and position it appears on screen:

1. **Coverage-faithful glyph rasterisation.** Glyphs are drawn with Chromium's
   own font engine (Skia) into a small offscreen canvas at *eight times* the
   device pixel size, then box-downsampled in 2:1 steps. Chromium deposits 38%
   more ink than the font's outline at 1:1, which is why its text looks heavier
   than a terminal's; supersampling lands it within 5% of the outline and matches
   a native rasteriser's edge profile (core 61% against FreeType's 63%,
   antialiased 32% against 28%). The app forces grayscale antialiasing
   (`--disable-lcd-text`) so the canvas alpha channel is pure coverage.
2. **Device-resolution atlas.** Every glyph tile is uploaded into one 2048x2048
   RGBA8 atlas with a shelf packer. Tiles are cropped to their true ink
   bounding box plus one pixel of guard band, so nothing clips and neighbouring
   tiles cannot bleed in.
3. **Subpixel positioning, no resampling.** A monospace cell is rarely a whole
   number of device pixels (Monofur's advance is exactly `0.5em`, so a 17 px
   font has an 8.5 px cell). Each glyph is cached in up to four quarter-pixel
   phases and painted at the phase matching its true pen position. Columns keep
   an even advance, and every glyph is still rasterised once, in place.
4. **1:1 texel mapping.** Quads are snapped to whole device pixels, the atlas
   is sampled with `NEAREST`, and the interpolated UVs land exactly on texel
   centres. The final image contains the rasteriser's pixels verbatim.
5. **Correct compositing.** The fragment shader premultiplies by coverage and
   blends with `ONE, ONE_MINUS_SRC_ALPHA` in sRGB space, which is what
   Chromium's compositor does for DOM text. The render test compares the
   framebuffer against the app's own rasterisation (same supersampling), so the
   pipeline is checked to add nothing, pixel for pixel.
6. **No MSAA, no sRGB conversion, no scaling.** The WebGL context is created
   with `antialias: false` and an sRGB colour profile is forced, so nothing
   blurs or shifts the finished pixels.
7. **DPI aware.** The backing store, font size and atlas are rebuilt when
   `devicePixelRatio` changes, so moving the window between a Retina and a
   non-Retina display stays sharp.

Trade-off: the atlas is tied to one font size (that is what makes it sharp).
Changing the size discards it and re-rasterises lazily; a document with many
thousands of distinct glyphs at many sizes would want an LRU instead.

## Editing model

The buffer is a list of lines, all positions counted in **code points**, never
UTF-16 units: nerd font icons in the supplementary private use area (e.g.
`U+F0219`) are one character and one cell, not a pair of lone surrogates.
Layout soft-wraps into visual lines (breaking at spaces, preserving leading
whitespace), and the caret maps between buffer coordinates and wrapped rows, so
`Up`/`Down`, clicking and scrolling all agree with what is on screen. Tabs are
expanded to four spaces on the way in, which keeps the buffer a plain character
grid. New lines scroll the view; only whole lines are drawn, so nothing is ever
clipped.

Not implemented (deliberately, this is a renderer demo rather than an editor):
selection, undo/redo, and colour emoji (the atlas stores coverage only, so emoji
appear as monochrome silhouettes from the fallback font).

## Files

| Path | Purpose |
| --- | --- |
| `main.js` | window, colour profile / LCD-text switches, menu, IPC bridge |
| `renderer.js` | boot: fonts, engine attach, animation loop, test surface |
| `src/` | modules: constants, keys, editor, nvim source, layout, shaders, atlas, renderer, document |
| `nvim-rpc.js` | ~100-line msgpack-rpc client (requests/notifications) |
| `nvim-backend.js` | spawns `nvim --embed`, Lua push wiring, input/resize/cursor |
| `preload.js` | sandboxed `contextBridge` API for the Neovim engine |
| `docs/nvim-rpc.md` | investigation notes and measurements for the Neovim engine |
| `index.html` | `@font-face` for the bundled TTF, canvas |
| `fonts/` | Monofur Nerd Font Mono (bold is off by default; `PHEDIT_BOLD=1`) |
| `tools/zoom.js` | crop + nearest-neighbour upscale a screenshot, for pixel inspection |
| `tools/cmap.js` | dump the font's cmap / check codepoint coverage |
| `tools/shotpage.js` | screenshot an arbitrary HTML page |
| `tools/editortest.js` | assertion checks for editing and navigation |
| `tools/typetest.js` | type a script by synthetic key events, then screenshot |
| `tools/scrolltest.js` | long buffer: scroll, wrap and caret placement |
| `tools/nvim-probe.js` | standalone probes of the RPC protocol (no Electron) |
| `test/fixtures/ui/` | real `ext_linegrid` redraw batches (`npm run fixtures`) |
| `tools/capture-ui.js` | records those batches from a real nvim, deterministically |
| `tools/lint.js` | project rules: no emoji, DEBUG-gated logs, dual-mode modules |
| `test/render/golden/` | recorded frames for the rendering regressions |
| `.github/workflows/test.yml` | lint, unit, rpc (nvim matrix), engine (xvfb), render |
| `test/unit/` | pure-logic tests (keys, editor, nvim source, layout), `node --test` |
| `test/rpc/` | msgpack-rpc framing (fake child) and the nvim backend lifecycle |
| `test/oracle/` | `record.js`: print what a plain nvim does with a key sequence |
| `test/engine/` | functional spec harness: frame snapshots, `describe`/`it`, `expect` |
| `test/engine/specs/` | 17 specs (incl. oracle and render): buffer, caret, cmdline, messages, modes, wrap, scroll, file, resize, multibyte, keys, quit |
| `docs/testing.md` | how the tests work and how to add one |
| `docs/plan.md` | milestones, status, and what has been learned so far |
| `docs/learnings.md` | every hard-won protocol, latency and test lesson, in one place |
| `docs/grid-ui.md` | the grid UI: phases, protocol, findings (`PHEDIT_UI=grid`) |
| `docs/customization.md` | user config, plugins and the keybinding policy |
| `docs/native-parity.md` | measured phedit vs `nvim` in Ghostty: leading, margins, glyph weight |
| `docs/parity-harness.md` | the plan for a comparison harness, and the ranked fixes it gates |
| `test/render/glyph-area.json` | outline ink area per glyph, the native reference for weight |
| `tools/measure-glyphs.py` | regenerates that file from the bundled TTF (needs fontTools) |
| `docs/*.png` | screenshots of real Neovim: the acceptance reference |

Dev knobs: `DEBUG=1 npm start` forwards renderer console output and prints font
metrics; `SHOT=/tmp/x.png npm start` renders, captures a screenshot and quits.
`ZOOM=0.75` overrides the starting font size.

Tests: `npm test` runs lint, unit, protocol and the functional suite (the app
with Neovim as the engine, driven with synthetic keys and asserted on frame
text); `npm run test:render` adds the GPU/pixel invariants and goldens;
`npm run test:editor` covers the built-in editor. Tiers, conventions and how to
add a spec are in [docs/testing.md](docs/testing.md).

## Changing the palette or typeface

- Palette: `BG` / `FG` at the top of `renderer.js` (also `backgroundColor` in
  `main.js` and `index.html`, so the window does not flash white on launch).
- Typeface: drop a TTF into `fonts/`, then update the `@font-face` in
  `index.html` and `FONT_FAMILY` in `renderer.js`.

## Licence

Proprietary, all rights reserved. Copyright (c) 2026 George Treacy; see
[LICENSE](LICENSE). The bundled fonts remain under the SIL Open Font License.

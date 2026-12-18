# phedit

![test](https://github.com/saxeum/phedit/actions/workflows/test.yml/badge.svg)

An Electron app that draws **Neovim's screen** with **WebGL 2**, and tries to be
indistinguishable from a terminal: the same cell grid, the same colours, the same
glyph weight. Neovim is the engine, over msgpack-rpc, rendering into an
`ext_linegrid` UI — so the statusline, the command line, messages, wrapping,
scrolling, `:terminal`, plugins and your own config all come from Neovim itself.

The typeface is **Monofur Nerd Font Mono** and the palette is **Tokyo Night
Storm** (`#24283b` background, `#c0caf5` foreground). Colours are a **highlight
set** applied by the engine (Normal, Comment, String, Statement, Type, StatusLine,
LineNr, Pmenu, Diff*, plus the ANSI terminal colours) with `syntax on` and
`filetype plugin indent on`, which a stock instance does not enable. Your own
`colorscheme` wins.

```bash
npm install
npm run nvim       # the product: Neovim's screen, drawn as a cell grid
npm start          # built-in editor: a renderer test bed, no Neovim needed
```

## Parity with a terminal

`docs/native-parity.md` measures phedit against the same file in `nvim` inside
Ghostty, and every number below is a test:

| | phedit | native terminal |
| --- | --- | --- |
| cell | `advance` x font metrics (Monofur: 26 x 52 device px) | the same |
| grid | `cols x rows == vim.o.columns x vim.o.lines` | the same |
| margins | 0 (the grid is the window) | ~0 |
| window title | Neovim's own `set_title` string | the same string |
| glyph ink | within 5% of the font's outline area | FreeType: 96.8% of it |
| edge profile | 61% opaque / 32% antialiased | 63% / 28% |
| framebuffer | 0 channel difference vs its own rasterisation | - |

Layout parity is gated by `parity_spec`; weight by `render_spec`, which measures
inked area against `test/render/glyph-area.json` (fontTools outline areas of the
bundled TTF, keyed to its MD5). What is left is written down in
[docs/parity-harness.md](docs/parity-harness.md) - the harness that turns the
hand measurements into `npm run parity`, and the fixes it gates.

**Bold is not drawn by default.** Bold text uses the regular face, matching a
terminal configured with `font-style-bold = false`; Monofur's bold is very heavy
and the difference is glaring side by side. `PHEDIT_BOLD=1` switches it on.
Italic is unaffected.

## What Neovim gives you, because it draws the screen

- the statusline, ruler, `~` filler, mode line (`-- INSERT --`, `-- VISUAL --`)
  and the command line with `:`/`/`/`?` prompts and completion candidates;
- messages and errors (`E492: Not an editor command`), the message area growing
  upward over the text, `-- More --` paging and the hit-enter prompt;
- wrapping (`'wrap'`, `'linebreak'`, `'breakindent'`), scrolling, mouse clicks,
  drags and the wheel, all through `nvim_input` / `nvim_input_mouse`;
- `:terminal` (a real PTY drawn as cells, ANSI colours included), `:Explore`
  (netrw is loaded), file arguments, `:w`/`:wq`/`:q` and the errors they refuse
  with;
- your configuration: `PHEDIT_USER_CONFIG=1` runs your `init.lua` and plugins,
  probed headlessly first, with a visible, explained fallback to a safe instance
  if it does not come up. `PHEDIT_NVIM_ARGS=...` pins explicit arguments.

The default launch is `nvim --embed --clean -n` - factory defaults: builtin
plugins, no user config, no shada, no swap files.

## Controls

With `npm run nvim` every key goes to Neovim (only Cmd is intercepted, for font
size). Clicking and dragging are forwarded as mouse events. Paste is a bracketed
`nvim_paste`.

`npm start` is the built-in editor: arrows/Home/End/Tab/Enter/Backspace, click to
place the caret, Cmd/Ctrl+V to paste, `Cmd/Ctrl + - 0` for font size. It exists to
exercise the renderer without Neovim.

## How the quality is achieved

The naive way to draw text in WebGL is to bake a glyph atlas once and then scale
quads, which always resamples: letters get soft and spacing drifts. This app does
the opposite - it treats the GPU as a compositor for text that was rasterised at
the exact size and position it appears on screen:

1. **Coverage-faithful glyph rasterisation.** Glyphs are drawn with Chromium's
   own font engine (Skia) into a small offscreen canvas at *eight times* the
   device pixel size, then box-downsampled in 2:1 steps. Chromium deposits 38%
   more ink than the font's outline at 1:1, which is why its text looks heavier
   than a terminal's; supersampling lands it within 5% of the outline and matches
   a native rasteriser's edge profile. Grayscale antialiasing is forced
   (`--disable-lcd-text`) so the canvas alpha channel is pure coverage.
2. **Device-resolution atlas.** Every glyph tile is uploaded into one 2048x2048
   RGBA8 atlas with a shelf packer. Tiles are cropped to their true ink bounding
   box plus one pixel of guard band, so nothing clips and neighbours cannot bleed
   in. One texture per face (regular, italic, and bold when enabled): a quad's UVs
   are meaningless against another atlas.
3. **Subpixel positioning, no resampling.** A monospace cell is rarely a whole
   number of device pixels. Each glyph is cached in up to four quarter-pixel
   phases and painted at the phase matching its true pen position. Every glyph is
   rasterised once, in place.
4. **1:1 texel mapping.** Quads are snapped to whole device pixels, the atlas is
   sampled with `NEAREST`, and the interpolated UVs land exactly on texel centres.
5. **Correct compositing.** The fragment shader premultiplies by coverage and
   blends with `ONE, ONE_MINUS_SRC_ALPHA` in sRGB space, which is what Chromium's
   compositor does for DOM text. The render test compares the framebuffer with the
   app's own rasterisation, so the pipeline is checked to add nothing.
6. **No MSAA, no sRGB conversion, no scaling,** and an sRGB colour profile is
   forced.
7. **DPI aware.** Backing store, font size and atlas are rebuilt when
   `devicePixelRatio` changes.

## Latency

The other half of the product. One key in flight at a time, measured from the
keydown to the frame that first reflects it (`npm run test:perf`, compared with
`test/perf/baseline.json`):

| | |
| --- | --- |
| typing echo (buffer) | p50 ~2 ms, p95 ~4 ms |
| `:terminal` echo | ~19 ms, which is Neovim's own `REFRESH_DELAY` plus the pty |
| full-screen frame | 0.33 ms for a 6165-cell grid (0.054 ms per 1000 cells) |

Two things that made it fast: paint on arrival instead of on the next animation
frame, and a per-frame cache of resolved highlight attributes - resolving one per
cell per frame was 4.4x of the whole frame budget.

## Files

| Path | Purpose |
| --- | --- |
| `src/main/` | Electron main process: `main.js` (window, GPU switches, menu, IPC, engine spawn), `nvim-rpc.js` (msgpack-rpc client), `nvim-backend.js` (spawns `nvim --embed`, Lua push wiring, input/resize/paste), `document.js`, `theme.js` |
| `src/preload/preload.js` | sandboxed `contextBridge` API for the Neovim engine |
| `src/renderer/` | the page: `index.html`, `renderer.js` (boot), `fonts/` (Monofur Nerd Font Mono), and the dual-mode modules below |
| `src/renderer/` modules | grid model, ui-events, highlights, atlas, text renderer, layout, keys |
| `test/unit/` | pure-logic tests (`node --test`) |
| `test/rpc/` | msgpack-rpc framing (fake child) and the nvim backend lifecycle |
| `test/engine/` | functional specs: 23 files, frame snapshots, `expect`/`waitFor` |
| `test/engine/specs/` | including `parity_spec` (geometry), `render_spec` (pixels), `perf_spec` |
| `test/oracle/` | `record.js`: print what a plain nvim does with a key sequence |
| `test/fixtures/ui/` | real `ext_linegrid` redraw batches (`npm run fixtures`) |
| `test/render/golden/` | recorded frames for the rendering regressions |
| `test/render/glyph-area.json` | outline ink area per glyph: the native weight reference |
| `tools/` | `capture-ui.js`, `lint.js`, `editortest.js`, probes, `measure-glyphs.py` |
| `docs/native-parity.md` | measured phedit vs `nvim` in Ghostty |
| `docs/parity-harness.md` | the comparison harness and the fixes it gates |
| `docs/grid-ui.md` | the grid UI: protocol, phases, findings |
| `docs/nvim-rpc.md` | the engine: wiring, traps, measurements |
| `docs/customization.md` | user config, plugins, key policy |
| `docs/testing.md` | tiers, conventions, how to add a spec |
| `docs/learnings.md` | every hard-won protocol, latency and test lesson |
| `docs/plan.md` | milestones, status, what is next |

Dev knobs: `DEBUG=1 npm start` forwards renderer console output and prints font
metrics; `SHOT=/tmp/x.png npm start` renders, captures and quits; `ZOOM=0.75`
overrides the font size; `PHEDIT_WINDOW=1100x728` pins the content size;
`PHEDIT_DSF=2` pins the device pixel ratio; `PHEDIT_BOLD=1` enables the bold face.

## Tests

```
npm test            # lint, unit, rpc and the engine suite (Neovim as the engine)
npm run test:render # GPU/pixel invariants and goldens (PIXEL_TEST=1)
npm run test:perf   # latency against the recorded baseline
npm run test:editor # the built-in editor's checks
```

23 engine specs assert on frame text and cells rather than pixels; the render
tier reads the framebuffer back with `gl.readPixels` and compares it with the
app's own rasterisation; the oracle tier replays key sequences in a plain
`nvim --embed`.

CI is six jobs - changes, lint, rpc, engine on Ubuntu and macOS, render - all
against the Neovim the fixtures were recorded with (0.11.3), plus a `test` job
that exists so branch protection has one status check to name. A pull request
that changes only markdown skips the three expensive tiers (prose cannot move a
pixel or the protocol), but `lint` still runs because it is what checks the docs.
Newer Neovim is tracked by a weekly `upstream` workflow instead of extra jobs on
every push.

Tiers, conventions and how to add a spec are in [docs/testing.md](docs/testing.md).

## Changing the palette or typeface

- Palette: `COLORS` in `src/main/theme.js` (and `backgroundColor` in `src/main/main.js` and
  `src/renderer/index.html`, so the window does not flash white on launch).
- Typeface: drop a TTF into `src/renderer/fonts/`, then update the `@font-face` blocks in
  `src/renderer/index.html`, `FONT_FAMILY` in `src/renderer/constants.js`, and re-record
  `test/render/glyph-area.json` with `tools/measure-glyphs.py`.

## Licence

Proprietary, all rights reserved. Copyright (c) 2026 George Treacy; see
[LICENSE](LICENSE). The bundled fonts remain under the SIL Open Font License.

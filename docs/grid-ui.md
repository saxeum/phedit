# Grid UI: the full plan

Making phedit draw what the screenshots in `docs/` show: line numbers, `~`,
a real statusline, Neovim's mode line, colours, and `:terminal`.

This is milestone 7 in [plan.md](plan.md). The testing milestones (unit, rpc,
engine, oracle, render, CI) are done, which is what makes this safe to start:
`expect({ grid })` and the oracle tier are the regression net.

## 1. The reference

| # | Screenshot | What Neovim draws | phedit today |
| --- | --- | --- | --- |
| 1 | `17.39.39` | `number` column, right-aligned, dim | nothing |
| 2 | `17.39.39` | `~` on every row past the last line (`EndOfBuffer`) | blank rows |
| 3 | `17.40.03` | Statusline bar: `fred` left, `13,0-1` right-aligned, `All` far right | dim `NORMAL name` text |
| 4 | all | Mode line on the last row: `-- INSERT --`, `-- VISUAL --` (count at the right), `-- TERMINAL --` | `INSERT` in our status row |
| 5 | `17.40.03` | Cmdline on the last row, replacing the mode line | own cmdline row |
| 6 | `17.40.57` | `:terminal`: prompt and `ls` output in ANSI colours, `term://…bash` statusline | not rendered |
| 7 | `17.40.20` | Caret shape from `'guicursor'`: block, bar, underline | local bar/block rule |

The screenshots were taken with `-u NONE`, so the light statusline is just the
default `StatusLine` (`reverse`). Nothing in them is a custom theme, which means
our fixtures can reproduce them exactly.

## 2. Why the buffer engine cannot get there

Line numbers, `~`, the statusline and the mode line are **cells Neovim draws**,
not buffer text. Inventing them locally is exactly the guessing `AGENTS.md`
rule 1 forbids. So: attach a real `ext_linegrid` UI and render its cell grid -
architecture B in `docs/nvim-rpc.md`.

The renderer stays phedit's: a grid of cells is still quads of glyphs
rasterised at device resolution. The pixel-exactness work is untouched; the
render suite already asserts the invariants a grid renderer must keep (integral
quads, quad size == texel span, palette-only pixels).

## 2b. Non-negotiable: latency and text fidelity

The project only has value if typing stays immediate and text stays exact. Both
are now measured on the *current* architecture, so the grid work has a line it
must not cross:

```
npm run test:perf        keystroke->painted frame  p50 4.9 ms  p95 8.5 ms
                         full-screen frame cost   mean 0.20 ms
npm run test:render      framebuffer vs Chromium canvas: 0 channel difference
```

Measured echo decomposition (one key in flight at a time, so each sample is
attributable):

| path | total p50 | engine -> page | draw |
| --- | --- | --- | --- |
| buffer insert | 1.8 ms | 1.4 ms | 0.3 ms |
| `:terminal`, fresh | 5.9 ms | 5.7 ms | 0.3 ms |
| `:terminal`, after a flood | 12.6 ms | 12.3 ms | 0.3 ms |

Two facts that must not be re-litigated after the grid lands:

* **`REFRESH_DELAY 10` in Neovim's `terminal.c`** throttles terminal *buffer*
  updates to 10 ms. A real Neovim TUI pays the same. phedit cannot draw a cell
  that Neovim has not produced, so a terminal echo will stay in the 6-13 ms
  range; do not chase it in the renderer. It is the pty leg, not us.
* **Paint on arrival, not on animation frame.** `renderer.paintNow()` draws as
  soon as an engine update is applied; waiting for `requestAnimationFrame` added
  up to a frame (measured: buffer echo 5.6 -> 1.8 ms p50). The grid path must
  keep this: apply a patch, then paint, then let rAF handle caret blinking.

Rules for every phase below:

* **Latency.** No new per-keystroke request, no new IPC hop, no allocation in the
  hot path. `grid_line` handling and `_renderGrid()` are push-only and reuse
  buffers (instance buffer, cell arrays). Each phase re-runs
  `npm run test:perf`; a regression beyond 1.5x the baseline, or a p95 over one
  60 Hz frame, fails the phase. Budgets for the grid path, given ~4 000 cells:
  frame mean <= 1.5 ms, keystroke p95 unchanged.
* **Fidelity.** The render suite compares the framebuffer to a plain 2D canvas
  drawing the same glyph at the same device size and pen position, and currently
  differs by 0 on every channel. Phase 3 must extend that test to cells with
  non-default colours, `reverse`, bold and underline: the same 0-difference
  standard applies, otherwise the feature is not done.
* **Never "optimise" the measurement.** Samples are two numbers per frame, inside
  `render()` and the keydown handler; do not add flags that turn them off.

What survives the rewrite and what does not:

| Code | Fate |
| --- | --- |
| perf tier, baseline, echo metric (`key`/`push`/`paint`/`render`) | keep; re-point at the grid patch path in phase 2 and re-record |
| `paintNow()` | keep (grid: apply patch -> paint) |
| main-process push coalescing (`queuePush`/`flushPush`) | transitional: the grid path already coalesces per `flush`; delete in phase 6 if unused |
| Lua `schedule_state()` coalescing | transitional: grid cursor/mode events replace `push_state`; delete in phase 6 |
| `perf.pushes` counters | keep, renamed for grid patches |

## 3. Protocol inventory

From `runtime/doc/api-ui-events.txt` (Neovim 0.11+), everything needed:

| Event | Payload | Use |
| --- | --- | --- |
| `default_colors_set` | `rgb_fg, rgb_bg, rgb_sp, cterm_fg, cterm_bg` | default colours before any highlight |
| `hl_attr_define` | `id, rgb_attr, cterm_attr, info` | `foreground`, `background`, `bold`, `italic`, `underline`, `undercurl`, `reverse`, `special`, … |
| `hl_group_set` | `name, id` | names for theming (`Normal`, `LineNr`, `EndOfBuffer`, `StatusLine`, `ModeMsg`, `Visual`, `Pmenu`, …) |
| `grid_resize` | `grid, width, height` | model size; must be answered by `nvim_ui_try_resize` |
| `grid_line` | `grid, row, col_start, cells, wrap` | `cells` = `[text(, hl_id(, repeat))]`; `hl_id` omitted = same as the previous cell in this call; the right half of a double-width char is `''`; `wrap` marks a soft-wrapped row |
| `grid_scroll` | `grid, top, bot, left, right, rows, cols` | scroll rows/cols of the model |
| `grid_clear` | `grid` | blank the model |
| `grid_cursor_goto` | `grid, row, col` | caret in cells |
| `mode_info_set` | `cursor_style_enabled, mode_info[]` | per mode: `cursor_shape` (`block`/`horizontal`/`vertical`), `cell_percentage`, `blinkwait`, `blinkon`, `blinkoff`, `attr_id` |
| `mode_change` | `mode, mode_idx` | current mode → cursor style |
| `flush` | - | frame boundary: apply, then draw |

Ordering to expect at startup: `ui_attach` → `grid_resize`,
`default_colors_set`, `hl_attr_define`*, `hl_group_set`*, `mode_info_set`,
`grid_line`*, `grid_cursor_goto`, `flush`. A redraw batch can contain several
`grid_line` events for one row.

Optional, not in this milestone: `win_viewport` (smooth scrolling), smooth
`grid_scroll` animation, `ext_multigrid`, `ext_popupmenu`, `ext_hlstate`,
external/floating windows.

Two consequences worth stating up front:

* **Scrolling and paging come for free.** `zz`, `<C-f>` and friends scroll
  Neovim's viewport, which arrives as `grid_scroll` + new `grid_line`s. The
  `zz`/paging pendings become passes once the grid is drawn (paging still needs
  the separate ctrl-key input fix).
* **`ext_cmdline` and `ext_messages` are switched off.** Messages and the
  cmdline are drawn by Neovim into the last row(s), which is what the
  screenshots show. The app stops reimplementing them.

## 4. Target architecture

```
nvim --embed ──rpc──> src/main/nvim-backend.js ──patches──> src/renderer/renderer.js (main) ──ipc──> src/renderer/renderer.js (page)
                       (parses redraw)              (elects generation)        |
                                                                               v
                                            src/renderer/grid-source.js  <--- src/renderer/grid.js + src/renderer/highlights.js
                                                    |
                                            src/renderer/text-renderer.js (grid path) --> atlas quads --> GL
```

Modules:

| Module | Responsibility | Testable without |
| --- | --- | --- |
| `src/renderer/grid.js` | cell model + `grid_line`/`grid_scroll`/`grid_clear`/`grid_resize`; `rowText(r)`, `cells(r)` | Electron, GL |
| `src/renderer/highlights.js` | `hl_attr_define`, `default_colors_set`, `hl_group_set`; `resolve(hlId)` → `{fg, bg, bold, italic, underline, reverse}` | Electron, GL |
| `src/renderer/grid-source.js` | the `TextSource` for the nvim path: `rows`, `caret`, `modeInfo`, `noteGrid`, `input`, `mouse`, `resize`; applies patches | nvim (pure data + injected api) |
| `src/backend/redraw.js` | event → patch translation (one patch per `flush`), incl. `hl_attr_define` bookkeeping | Electron |
| `src/renderer/text-renderer.js` | `_renderLines()` (built-in Editor, unchanged) and `_renderGrid()` (cells, colours, underlines, caret) | - |
| `src/renderer/atlas.js` | one atlas per face: `regular`, `bold`, `italic` (bold-italic falls back to bold) | - |
| `src/main/nvim-backend.js` | the existing process/client wiring + the new events | - |

### Transition strategy: two channels, one flag

The risk is not drawing cells; it is losing the state the current tests rely on.
So during the migration the backend keeps **both**:

* the existing Lua wiring: `nvim_buf_attach` + autocmds pushing `phedit:lines`,
  `phedit:state` (`mode`, `row`, `col`, `modified`, `name`) - this keeps
  `lines`, `bufferRow`, `byteCol`, `mode`, `name`, `modified` and the `oracle`
  tier working unchanged;
* the new grid channel: `ext_linegrid` events → `grid`, `cells`, `caret`.

Drawing moves to the grid. (During the migration there was a `PHEDIT_UI`
flag; it was deleted in phase 6, as planned.) The existing chrome
(`cmdline`/`messages`/`showcmd`/`statusLabel`) stayed *in the state* for a while
and stopped being *drawn*; the chrome specs now assert grid cells.

### Interfaces

```js
// src/renderer/grid.js
createGrid(width, height) -> Grid
grid.resize(w, h)                 // grid_resize
grid.clear()                      // grid_clear
grid.line(row, colStart, cells, wrap)  // grid_line (hl inheritance, repeat, '')
grid.scroll(top, bot, left, right, rows, cols)
grid.rowText(r) -> string         // trailing blanks trimmed; '' for a blank row
grid.cells(r) -> [{text, hlId}]
grid.size -> {width, height, wrap: boolean[]}

// src/renderer/highlights.js
createHighlights() -> Highlights
hl.define(id, rgbAttr)            // hl_attr_define
hl.defaults(rgbFg, rgbBg, rgbSp)  // default_colors_set
hl.group(name, id)                // hl_group_set
hl.resolve(hlId) -> {fg, bg, bold, italic, underline, undercurl, reverse}
hl.normal -> {fg, bg}
hl.id('StatusLine') -> number | 0

// src/renderer/grid-source.js  (implements the TextSource contract used by the renderer)
new GridSource({ input, mouse, resize, onCursor })
src.apply(patch)                  // one patch per flush
src.rows, src.caret ({row, col, shape, percentage, blink}), src.mode
src.noteGrid(cols, rows)          // -> resize()
src.handleKey(e), src.mouse(row, col, button, action)
```

`patch` is the unit the backend sends over IPC:

```js
{
  grid: { width, height, lines: [[row, colStart, cells, wrap], ...] },
  scrolls: [[top, bot, left, right, rows, cols], ...],
  clear: boolean,
  cursor: [row, col],
  mode: [mode, modeIdx],
  modes: modeInfo,                 // when mode_info_set arrives
  highlights: [{id, rgb}],         // when hl_attr_define arrives
  groups: [[name, id]],
  defaults: [fg, bg, sp],
}
```

Electron's structured clone means a patch is plain JSON - fine, and it keeps
the renderer free of protocol knowledge.

## 5. Rendering: the grid path

`_renderGrid()` draws exactly the model, 1:1 with the bitmap:

1. Clear to `hl.normal.bg` (not the hardcoded palette).
2. For each row `r`, for each cell `c`:
   - `x = marginX + cW(c)`, `y = firstBaseline + r * lineH`;
   - if `bg !== normal.bg` (or the row has a non-default bg), push a
     full-cell rect first (merge runs of equal bg into one rect: cheap and
     fewer instances);
   - if `text` is `''` (right half of a wide glyph) skip; if `' '` skip;
   - else draw the glyph with `atlasFor(face).get(ch, phase)` at the exact pen
     position, using `fg`;
   - structurals: `underline`/`undercurl` → a rect at the cell baseline;
     `bold`/`italic` → the face's atlas; `reverse` → swap fg/bg.
3. Caret from `grid_cursor_goto` + `mode_change`/`mode_info_set`:
   - `block`: filled cell rect, then the glyph under it in the cell's bg colour;
   - `vertical`: bar `cell_percentage`% wide (default 25), full height;
   - `horizontal`: bar `cell_percentage`% tall (default 20) at the baseline;
   - colour: `attr_id`'s colours, or swapped cell colours when `attr_id` is 0;
   - blink: `blinkwait/on/off` from the mode info, `530 ms` fallback.
4. Grid size: `cols = floor((width - 2*marginX) / cellW)`,
   `rows = floor((height - 2*marginY) / lineH)` - **no chrome subtraction**,
   Neovim's statusline and cmdline are part of `rows`. `noteGrid(cols, rows)` →
   `nvim_ui_try_resize(cols, rows)`, and `vim.o.lines === rows`.

The subpixel story does not change: `penX = marginX + c*cellW` is fractional for
Monofur (`0.5em`), and `_drawChar` already picks one of four quarter phases.
Background and caret rects are snapped with the same `Math.round` the caret uses
today, so a block caret lines up with its cell.

## 6. Colour policy

Honour Neovim: use `rgb_attr.foreground/background` when `>= 0`; when it is `-1`
use `hl.normal.fg/bg` (which `default_colors_set` supplies: phedit's palette on
a stock instance, the user's colours otherwise). `reverse` swaps fg/bg.
`special` colours `undercurl`. No special-casing for the statusline: it is a
highlight with a background.

## 7. Mouse and scrolling

* Click/drag/wheel: `nvim_input_mouse(button, action, modifier, 0, row, col)`
  with grid coordinates. `nvim_win_set_cursor`, `cpIndex`, `byteOffset` leave
  the input path (they stay in `src/renderer/nvim-source.js` and the oracle tests until
  phase 6).
* `grid_scroll` keeps the model in sync; `zz`/paging need no extra work.
* Optional later: `win_viewport` + smooth scrolling interpolation.

## 8. Phases

Each phase is a green checkpoint: the app runs, `npm test` and
`npm run test:render` pass.

### Phase 0 - capture real protocol fixtures (done)

* `tools/capture-ui.js`: spawn `nvim --embed`, attach a UI, replay a scripted
  session, dump every `redraw` batch to `test/fixtures/ui/<name>.json`
  (normal, insert, wrapped, `set number`, statusline, visual mode, cmdline,
  message, terminal).
* `test/fixtures/ui/README`: what each fixture is and how to re-record it.
* Acceptance: fixtures exist and contain no Electron-shaped data; a fixture
  replays deterministically (same bytes on two runs with `-u NONE`).

Delivered: `tools/capture-ui.js` and seven sessions (number-statusline, insert,
visual-mode, wrap, linebreak, cmdline, message), 21-25 kB each,
`npm run fixtures` / `npm run fixtures:check` (byte-identical across runs).

### Phase 1 - grid + highlights model (no app changes) (done)

* `src/renderer/grid.js`, `src/renderer/highlights.js`, dual-mode modules; unit tests in
  `test/unit/grid.test.js` and `highlight.test.js` over the recorded fixtures.
* Cases: `hl_id` inheritance, `repeat`, double-width `''`, `wrap` flag,
  partial-row writes (the rest of the row unchanged), `grid_scroll` up/down/left,
  `grid_clear`, `grid_resize`, `hl_attr_define` before/after cells referencing
  an id, `-1` fallbacks, `reverse`, `hl_group_set` names.
* Acceptance: applying a recorded batch produces exactly the row text and
  highlight ids a real TUI would show; zero Electron.

Delivered: `src/renderer/grid.js`, `src/renderer/highlights.js`, `src/renderer/ui-events.js` (event -> model
translation) with `test/unit/{grid,highlights,ui-events}.test.js`: 101 unit tests,
34 of them replaying the recorded batches. The fixtures now assert, from real
bytes: `  1 this is very interesting.`, `~`, the truncated statusline with its
ruler and `Top`/`All`, `-- INSERT --` with a 25% vertical caret, `-- VISUAL --`
with the pending count, the cmdline row, and the hit-enter prompt.

Three findings that change phase 2:

* `mode_change` sends **descriptive** names (`normal`, `insert`,
  `cmdline_normal`, `visual`), not the one-letter codes `nvim_get_mode().mode`
  returns. Caret shape and the mode line come from `mode_info_set`, not from our
  `MODE_LABELS`.
* `hl_group_set` maps *several* groups onto the same attr id (`LineNr`,
  `EndOfBuffer`, `SpecialKey` are all 18 on a stock instance), and id 0 is shared
  by `Normal`/`NormalNC`. Resolve colours by **attr id from the cell**, never by
  group name.
* `default_colors_set` on `-u NONE` is Neovim's builtin palette
  (`foreground 0xe0e0ea`, `background 0x141414`), not phedit's Tokyo Night. So
  "honour Neovim's colours" would silently drop the app's identity. Phase 2 must
  apply phedit's palette to `Normal`/`NormalNC` at startup **unless a colorscheme
  is active** (`g:colors_name`), and let nvim re-emit `default_colors_set`; a
  user's own colorscheme then wins, as it should.

Also captured: `'wrap'` alone hard-breaks mid-word; whitespace breaking needs
`'linebreak'`. The renderer must draw both, and the `linebreak` fixture pins the
difference.

### Phase 2 - backend protocol + grid rendering behind a flag (done)

* `src/backend/redraw.js` (event → patch per `flush`), backend wiring, preload
  channel, `src/renderer/grid-source.js`, `_renderGrid()`.
* `nvim_ui_attach(cols, rows, { ext_linegrid: true, rgb: true })`, no
  `ext_cmdline`/`ext_messages`; keep the Lua state wiring.
* (the `PHEDIT_UI` flag was used during the migration and removed in phase 6.)
* `expect()` gains grid features: `cells` (per-row `{text, hl}`), `rowMatch`
  (array of regex per row), and `caret.style` values `block|bar|underline`.
* Startup: apply the palette to `Normal`/`NormalNC` when `g:colors_name` is
  empty, then wait for the re-emitted `default_colors_set` before the first
  frame (see the phase-1 findings).
* `test/engine/specs/grid_spec.js` with the screenshots as fixtures:
  `set number` + 13 lines (numbers, `~`, statusline with ruler, `All`),
  `:set nonumber` (cmdline row), visual mode (`-- VISUAL --` + count), insert.
* Acceptance: the frames match; the built-in editor path and all buffer-state
  tests still pass; the five screenshot elements are assertions rather than a
  wish list; `npm run test:perf` shows no regression (frame mean <= 1.5 ms,
  keystroke p95 inside one frame).

Delivered: `ext_linegrid` attach (no `ext_cmdline`/`ext_messages`), one patch per
`flush` (raw events, translated in the page by `ui-events.js`), `src/renderer/grid-source.js`
(grid + buffer channels side by side), `_renderGrid()` (cells, background rects,
underlines, caret from `mode_info`), mouse via `nvim_input_mouse`, and
`test/engine/specs/grid_spec.js`. (It was behind a `PHEDIT_UI` flag during the
migration; phase 6 deleted the flag, so the grid is the only nvim path.)

Four findings from wiring it up:

* **Handlers must be registered before `nvim_ui_attach`.** Nvim's first redraw
  (`grid_resize` + cells) is sent the moment the UI attaches; a page that
  subscribes afterwards loses the whole initial frame and shows an empty grid.
* **`rgb()` must return RGBA.** A 3-component colour gives `alpha = undefined` ->
  `NaN` in the shader, and every grid quad silently vanishes (the statusline bar
  drew, its text did not). Unit-tested now.
* **A grid row is not a line of text.** `grid_line` writes may be shorter than the
  row, `hl_id` is inherited per call, and the right half of a wide glyph is `''`;
  only the recorded fixtures get this right.
* **The last row keeps the last command.** After `:set number` the cmdline row
  still shows it, exactly like the TUI and the screenshot `17.40.03`. An
  assertion expecting it to clear was wrong.

### Phase 3 - attributes, faces, underlines (done, one pending)

* Per-face atlases (`regular|bold|italic`), `hl.bold/italic`, background rects,
  `reverse`, `underline`/`undercurl` (undercurl drawn as underline first).
* `test/engine/specs/grid_colour_spec.js`: `:syntax on` on a small Lua/Bash
  buffer, `:hi` output, a `StatusLine`-inverted row; assert `cells` highlights
  and, with `PIXEL_TEST=1`, sample pixels of a coloured cell.
* Acceptance: a syntax-highlighted buffer and the default statusline render
  with Neovim's colours; bold text uses the bold atlas (tile identity check);
  the canvas-equality test is extended to coloured/reverse/bold cells and still
  reports 0 channel difference; `npm run test:perf` green.

Delivered: `@font-face` rules for the bundled Bold and Italic TTFs, **loaded at
boot** (`document.fonts.load` per face), one atlas per face keyed by
`regular|bold|italic` (bold-italic falls back to bold: there is no such TTF),
`underline`/`underdouble`/`underdotted`/`undercurl` drawn as rects (undercurl as
a line, with `special` as its colour), `reverse` handled by `hl.resolve`, and
`grid_colour_spec` (5 assertions + 1 pending): per-cell fg/bg, bold/italic faces
created, underline + `special` + reverse, painted backgrounds sampled from the
framebuffer, and syntax highlighting producing distinct cell highlights.

`npm run test:render` now runs two specs: the line-path render suite (unchanged)
and the grid colour spec (`PIXEL_TEST=1 PHEDIT_UI=grid`).

Findings:

* **Declaring a `@font-face` is not loading it.** Canvas silently substitutes the
  regular face for `bold`/`italic` until `document.fonts.load()` has resolved for
  that face — the atlas looked right, the glyphs were not bold. There is now a
  test that asserts `document.fonts.check('bold ...')` and its italic sibling, so
  this cannot regress quietly.
* **`capturePage()` shows compositor ghosts.** Screenshots of the grid showed
  leftover 'type something...' placeholder glyphs overlapping the text, while
  `gl.readPixels` of the same frame showed no ink left of the margin at all. The
  drawing buffer is clean; screenshots are not trustworthy evidence, pixel reads
  are. (Existing goldens are captured frames, so treat a ghost in a golden as a
  capture artefact before hunting a renderer bug.)
* **One pending, with evidence:** an attributed cell still does not match a
  canvas reference channel for channel (~6% of channels, both for bold/italic
  cells *and* for a plain glyph on a coloured background), while regular text is
  at 0 difference and the same cell's background samples exactly. `pending()`
  fails the moment someone closes the gap, which is the point.
* **Model cells carry `hlId`, snapshot cells carry `hl`.** Two of my own probes
  read the wrong one and "found" bugs that were not there; the snapshot shape
  should probably be renamed for clarity in phase 6.

### Phase 4 - mouse, scrolling, sizing (done)

* `nvim_input_mouse` for click/drag/wheel; remove `setCursorAt` from the nvim
  path; `grid_resize` → `nvim_ui_try_resize`.
* Rework `test/engine/specs/resize_spec.js` (rows now include the statusline);
  `scroll_spec`: `zz`/`<C-b>`/`<C-d>`/`zz` move the view (ctrl paging needs the
  separate input fix, so it stays pending by design, not by accident).
* Acceptance: clicking a cell in a wrapped, number-gutter line places the cursor
  where Neovim would; `G` scrolls; `zz` centres (pending becomes pass).

Delivered: press/drag/release and wheel forwarded as `nvim_input_mouse` with grid
coordinates (the built-in editor keeps its pointerdown-only path), `grid_scroll`
handled (already in the model), and `grid_mouse_spec` (8 assertions + 1 pending):
click places the buffer cursor, a click past the end clamps as Neovim does,
dragging selects visually, the wheel scrolls, `G`/`gg` move the viewport, `zz`
centres the caret line, `vim.o.lines`/`columns` match the grid, and a window
resize rebuilds the grid with the statusline still second-to-last.

Findings:

* **A synthetic drag must be paced.** Three `nvim_input_mouse` requests in one
  tick (press, drag, release) do not produce a selection; Neovim needs the press
  processed before the drag arrives. The harness now spaces them by 40 ms, which
  is also what a real drag looks like.
* **`expect({caret: {row}})` matched the pre-click caret** and returned before the
  click was applied — the wait condition has to include the field being asserted.
  Third time this trap has bitten; it is in `docs/learnings.md`.
* **`'mouse'` defaults to `nvi`** and the app must not change it (config is the
  user's); the spec sets `mouse=a` the way a config would.
* **The bottom margin is not symmetric in grid mode.** The last grid row *is*
  Neovim's command line, so a 2.2em bottom margin wasted a band of pixels under
  it. The bottom stop is now 0.5em, which buys an extra row (30 -> 31 at dpr 2)
  and leaves ~12 CSS px below the command line; a test asserts the gap stays
  under one row.
* **Adding a constant is not exporting it.** `src/renderer/constants.js` ends with an
  explicit `api` object; a new constant used by the renderer was `undefined`
  there, so `rows` became `NaN`, `Math.max(1, NaN)` stayed `NaN`, and nvim
  silently kept its previous grid size. The symptom was "the layout did not
  change", not an error. Constants now have a `|| 0` guard, and the module's
  export list is the thing to check first.
* **A restart leaves the grid 0x0 for a round trip.** Tests that read `gridCols`
  or `cells` right after `clear()` raced the `grid_resize`/`nvim_ui_try_resize`
  round trip and saw an empty grid (`cells[row]` undefined, a zero-length wrap
  fixture). `clear()` now waits for a sized grid in grid mode, which removed the
  flake at the source (three clean full-suite runs).
* **`zz`, paging and the wheel need no viewport events.** Drawing the grid means
  Neovim's scroll arrives as `grid_scroll` + cells, so the old "needs
  `win_viewport`" assumption was wrong for anything except smooth scrolling.
  `zz` is now a pass in grid mode; `<C-f>` stays pending only because ctrl keys
  never reach the engine (milestone 8 item 1).

### Phase 5 - terminal (done)

* Verified by hand during phase 2: `:terminal` + `i` already draws the shell,
  the `term://…bash` statusline and `-- TERMINAL --`, with the caret in the
  terminal row. What is left is asserting it (and the ANSI colours) in a spec,
  plus whatever the cursor shape `horizontal` case needs.

Delivered: `terminal_spec` (4 assertions + 1 pending): the shell, the
`term://…bash` statusline, `-- TERMINAL --`, two commands whose output reaches
the screen, and **ANSI colours** - `printf '\033[31mred\033[0m'` produces cells
whose resolved attributes are red and green respectively. Leaving terminal mode
by key needs CTRL-\ CTRL-N, which the ctrl-key gap blocks, so that is the
pending; exiting the shell and `:q!` is the working path.
* `test/engine/specs/terminal_spec.js` (moves the `pending` from `modes_spec`):
  `:terminal` enters `t`, the statusline reads `term://…bash`, a command's
  output appears, colours differ from the default fg.
* Acceptance: the screenshot `17.40.57` reproduces as a frame assertion.

### Phase 6 - remove the old paths (done)

* Delete for the nvim path: the buffer-delta drawing, `chromeRows`,
  `_renderLines` usage, `cmdline`/`messages`/`showcmd`/`statusLabel` drawing,
  `NvimSource`, `nvim_win_set_cursor`, the `PHEDIT_UI` flag.
* `snapshot()` loses or keeps: `lines`/`bufferRow`/`byteCol`/`mode` stay (the Lua
  state channel and the oracle use them), `cmdline`/`messages`/`showcmd`/
  `statusLabel` are replaced by grid assertions; `grid` becomes the primary.
* Migrate the specs that assert chrome (`cmdline`, `messages`, `showcmd`,
  `modes` status labels) to `grid`/`cells`. Keep `wrap`/`scroll` invariants only
  for the built-in editor (`tools/editortest.js`), since wrapping is now
  Neovim's (`'wrap'`, `'breakat'`, `'showbreak'`).
* Oracle: add a *screen* comparison mode (build a grid from the oracle's
  `grid_line`s) in addition to buffer text, so divergence in the drawing is
  caught too.
* Acceptance: `npm test` + `npm run test:render` green, goldens re-recorded,
  no `nvim_win_set_cursor`/`cpIndex` calls left in the nvim input path,
  `grep -r chromeRows src/` empty.

Done so far:

* `PHEDIT_UI` is gone: the nvim engine is always the grid. `src/main/main.js` and
  `src/main/nvim-backend.js` no longer branch on it.
* `ext_linegrid` only: no `ext_cmdline`/`ext_messages`, and the per-event
  cmdline/message parsing is deleted from the backend, along with the `nvim:ui`
  IPC channel, `preload.onUi`, and the renderer's patch handler.
* `nvim:set-cursor` is deleted: the nvim input path is `nvim_input_mouse` only.
* `render_spec` now runs **without NVIM** and seeds the built-in editor directly:
  the line renderer is the editor's path, not nvim's. Goldens re-recorded.
* `perf_spec` measures the **grid**: frame mean 1.0 ms (was 0.23 for the line
  path), buffer echo p50 2.1 ms, and terminal echo measured properly at last -
  waiting for the terminal caret to advance gives p50 18.7 ms / p95 21.5 ms,
  which is Neovim's `REFRESH_DELAY` plus the pty, not us. Baseline re-recorded.

Also done:

* **The per-line cost is gone.** `on_lines` no longer reads back the changed
  range per callback. Changes are merged into one span per event-loop turn (the
  *union* of the changed ranges, which is what the view needs) and read once:
  a 400-line terminal flood went from 384 line pushes to **4**, settle 34 ms.
* **The local chrome drawing is deleted.** `render()` no longer draws a cmdline,
  message area, status row or `showcmd`; Neovim draws all of them as cells. The
  line renderer is now only the built-in editor's, with its caret and placeholder.
* **The nvim state channel is what remains**, and it is named for what it is
  (`src/renderer/nvim-source.js`): buffer text (coalesced), buffer cursor, mode, name,
  `'modified'` - the frame snapshot and the oracle need exactly that. Drawing is
  the grid's alone.
* Dead constants (`STATUS_COLOR`, `MESSAGE_ERROR_COLOR`, `ERROR_MESSAGE_KINDS`)
  and the `nvim:ui`/`nvim:set-cursor` channels are gone.
* `npm run nvim` is now the grid UI (the `nvim:grid` alias was removed).

**No caret in a terminal, no navigator, tab completion (reported):** three
separate things. The caret was a real bug: `mode_info.attr_id` was applied
inverted, and `TermCursor` is `reverse`, so the block was painted in the dark
background - present in the snapshot, invisible on screen (`terminal_spec` now
reads the pixels). The navigator was real too: the default launch used
`-u NONE -i NONE`, which disables plugins, so netrw never loaded. `--clean` is the
flag for "fresh install" and loads builtin plugins, so both `:Explore` and `:e .`
browse now (`startup_spec` asserts `:e .` against a plain `nvim --clean`). Tab completion
already worked (`:e <Tab>` completes to `:e AGENTS.md` with the candidates in the
wildmenu row); there was no test, and now there is.

**Bold/italic rendered as garbage (reported from a screenshot):** `_renderGrid`
built one instance buffer and bound **one** texture - the regular atlas - for the
whole frame, while bold/italic glyphs carried UVs into *their own* atlases. Every
italic comment (the theme makes Comment italic) was therefore sampling the
regular atlas at foreign coordinates. Fixed by drawing one pass per face, each
with its own texture; a JavaScript file's comments are now italic and readable.
`theme_spec` pins it structurally (`__phedit.instances()` reports per-face batch
counts; the italic pass must be non-empty for italic text), and the
`grid_colour_spec` pixel comparison - which used to differ on 100% of channels -
is now a real test rather than a pending.

**A bug the pixel checks caught (after phase 6):** `GridSource.reset()` created a
fresh `ui-events` state on every engine restart, dropping the highlight table and
mode info. A new engine sends those once at startup, and the patches can be
applied *before* the restart completes — so the app quietly drew everything in
the default colour. Text snapshots could not see it (the cell ids were still
there); sampling the pixels did: a Lua comment's ink was palette foreground
instead of `#565f89`. `reset()` now keeps highlights and mode info, and
`theme_spec` asserts the ink colours of a comment, a keyword and a string.

**A bug the terminal spec caught:** the coalesced flush could run after its
buffer was invalid (a terminal job exiting, `:bwipeout`, `:e`), and the Lua error
was *drawn by the very screen we are wiring up* - the terminal showed a Lua
stack trace and waited for Enter. The flush now checks `nvim_buf_is_valid` and
`pcall`s the read and the notify.

Phase-6 acceptance: `npm test` green three times in a row, `npm run test:render`
green with re-recorded goldens, `npm run test:perf` green with a re-recorded
baseline (grid frame mean 1.0 ms, buffer echo p50 2.1 ms, terminal echo p50
18.7 ms of which ~18 ms is Neovim's `REFRESH_DELAY` plus the pty), and
`grep -r chromeRows src/` finds only the generic layout field.

## 9. Test migration at a glance

| Spec | Phase 2-5 | Phase 6 |
| --- | --- | --- |
| `buffer`, `cursor`, `multibyte`, `file`, `write`, `keys`, `quit` | unchanged (state channel) | unchanged; add screen assertions where useful |
| `cmdline` | unchanged | rewritten against grid rows |
| `messages` | unchanged | rewritten: message text is cells, `return_prompt` row |
| `modes` | unchanged | status label → `-- INSERT --` in the grid |
| `showcmd` | unchanged | count appears on the mode line |
| `wrap`, `scroll`, `resize` | reworked: Neovim wraps/scrolls | owned by Neovim; built-in editor keeps the old ones |
| `oracle` | unchanged (buffer text) | plus screen comparison |
| `render` | new: per-cell colour spot checks | goldens re-recorded |
| `grid_spec` (new) | the screenshots | grows to cover chrome |

## 10. Risks and mitigations

| Risk | Why | Mitigation |
| --- | --- | --- |
| Fractional cell advance (`0.5em`) with a cell grid | Workers assume integer columns | Keep `penX = marginX + c*cellW` fractional and the four phases; assert quads are integral after snapping in the render suite |
| `grid_line` batching rules | `hl_id` inheritance, `repeat`, `''` right halves, partial rows | Unit tests against recorded batches (phase 0/1) before anything draws |
| Drawing per batch | Multiple batches per redraw → flicker | Apply all patches, draw on `requestAnimationFrame`; `flush` marks the end |
| Request deferral during pending keys | Already observed: requests during `g`/count are deferred | The grid path only consumes pushes; the backend must not issue requests on the redraw path |
| Atlas capacity with many faces/glyphs | 2048² per face | Document the LRU need, measure a terminal session; faces are only created when used |
| Losing the state the tests rely on | A rewrite that breaks the net | Two channels during the transition + the `PHEDIT_UI` flag; state tests keep running |
| Scroll/cursor feedback loops | App tells nvim the size, nvim sends grids | One authority per fact: size from the renderer, rows/cursor from nvim |
| Font metrics vs Neovim's grid | Row height is ours, not nvim's | `lineH` stays phedit's; document that a "cell" is `cellW x lineH` |

## 11. Effort and order

| Phase | Rough size | Blocking |
| --- | --- | --- |
| 0 fixtures | 1 file + recorder | - |
| 1 model | ~300 lines + tests | 0 |
| 2 protocol + render | ~400 lines, the risky one | 1 |
| 3 attributes/faces | ~150 lines | 2 |
| 4 mouse/scroll/sizing | ~100 lines | 2 |
| 5 terminal | verification only | 2-3 |
| 6 cleanup | deletions + spec rewrites | 3-5 |

Phase 2 is the gate: if the frames in `grid_spec` match the screenshots, the
architecture is proven and 3-6 are mechanical.

Definition of done: `npm test`, `npm run test:render`, `npm run test:perf` and
`npm run test:editor` green, with the perf baseline re-recorded once for the
grid path and the numbers in the commit message; `PHEDIT_UI` gone; the five screenshots reproduce as frame assertions
(or pixel goldens, for colours); `docs/nvim-rpc.md` and `docs/testing.md`
updated to describe the grid as the only nvim path.

## 12. First three tasks

1. `tools/capture-ui.js` + `test/fixtures/ui/*.json` (phase 0).
2. `src/renderer/grid.js` + `src/renderer/highlights.js` with their unit tests over those
   fixtures (phase 1).
3. `src/backend/redraw.js` + `_renderGrid()` behind `PHEDIT_UI=grid`, and
   `grid_spec` with the `set number` screenshot as the first acceptance frame
   (phase 2, start).

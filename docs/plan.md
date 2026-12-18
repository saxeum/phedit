# Development plan

A living plan: the milestones, where each one stands, and what has already been
learned the hard way. Update it when a milestone moves — the status column is
the point.

Status: `done` / `active` / `next` / `later`.

## Where we have been

| Step | What was done | What it found |
| --- | --- | --- |
| Survey | Read phedit and Neovim's test framework (`test/functional/ui/screen.lua`, `ui/cmdline_spec.lua`, `ui/messages_spec.lua`, `test/harness.lua`, `dev_test.txt`, CI matrix) | Neovim asserts UI as text via `Screen:expect()`, not pixels; four test tiers with different requirements |
| Baseline | Ran both existing suites | `test:editor` green; `nvimtest` passed once, then failed 7/26 on a rerun |
| Diagnosis | Traced the failure | The suite was not hermetic: `/tmp/phedit-nvimtest.txt` survived, so "empty buffer" got a 200-line buffer |
| Design | Mapped Neovim's mechanisms onto phedit; wrote the plan | Frame-as-text is the core idea; `pending()` is where known gaps go |
| Milestone 1 | Renderer `snapshot()`, `window.__phedit.restart()`, engine generation guard, `PHEDIT_QUIT_ON_EXIT`, child cleanup on exit, harness, 8 specs, one Electron process per spec file | `applyUi()` threw on `cmdline_hide` (`cpPos` on `null`), killing `invalidate()`; Esc only repainted by luck |
| Protocol verification | Probed nvim 0.11.3 directly: raw `redraw` events, a grid-attached UI, `nvim_get_api_info` UI metadata, Neovim's own screen tests | A typed command sends `msg_clear` then `msg_show` with `replace_last=false`; the same command through `nvim_exec_lua` sends `replace_last=true`. The TUI shows every printed line, so message assertions must type the command |
| Suite fixes | Corrected expectations to the verified behaviour; recorded 3 gaps as pendings | Ctrl keys never reach the engine; paste never reaches it; the message area is not cleared after the hit-enter prompt |
| Split | Extracted `src/renderer/constants.js`, `keys.js`, `editor.js`, `nvim-source.js`, `layout.js`, `shaders.js`, `atlas.js`, `text-renderer.js`; `src/renderer/renderer.js` is boot only | `Ctrl+<` emitted the invalid `<C-<>`; `editortest` had a fixed-800 ms race; a missing import was invisible until page exceptions were reported |
| Unit suite | 67 tests over keys, editor, nvim source, layout, document precedence | Byte/code-point round trips, `on_lines` delete count, the `cmdline_hide` regression, wide-glyph cell maths |
| Protocol tier | 33 tests: fake child for framing/dispatch/failure, real nvim for lifecycle, the UI-attach requirement, and the `on_lines`/`on_state` push contract | `startNvim()` awaited `nvim_get_api_info` forever when the binary was missing (spawn emits `error`, never `exit`), so the app hung instead of falling back |
| Engine suite | 7 more spec files (`modes`, `showcmd`, `wrap`, `file`, `resize`, `scroll`, `multibyte`), 15 files / 88 assertions in total | `:e!` reloads the buffer, which makes nvim **detach** the buffer callbacks; the app only re-attached when the buffer changed, so after a reload every delta was dropped and the view kept stale text. Also: `:w {file}` does not rename or clear 'modified' (verified, not assumed), and `electron . notes.md` silently opened the scratch document instead of the file |
| Oracle tier | 30 differential fixtures x every keystroke, replayed in a plain `nvim --embed` | `nvim_get_mode` and *all* requests are deferred while a prefix key (`g`, `r`, `m`, `"`, a count, a text object) is pending, so a per-keystroke oracle cannot poll state; it races the read against a timeout and treats a pending key as "nothing changed yet". Zero divergence found in 30 sequences |
| Render tier | 6 assertions: four phases, ink-box tiles, 1:1 quads, palette-only pixels, zoom/atlas rebuild, two PNG goldens | The atlas is one face and one size; a tile for `l` at 32 px is 14 px wide (Monofur's stems flare), so "thin" is a cell comparison, not a pixel count |
| CI + lint | `tools/lint.js` (no new deps), GitHub Actions: lint/unit, rpc matrix (2 OS x stable+nightly nvim), engine (xvfb on Linux), render on a pinned macOS runner | No CI existed at all; two permanent `console.log`s violated the project's own rule and are now behind `DEBUG` |
| Perf + fidelity gates | `test/perf/baseline.json` (keystroke p50 4.9 / p95 8.5 ms, frame mean 0.20 ms) and a test that reads the framebuffer back and compares it to Chromium's own canvas rasterisation | The listener measuring an inverted cell: a block caret is drawn as a filled cell with the glyph in the background colour, so the comparison must keep the caret off the sampled row. Result: **0 channel difference** for `g a W e` |
| Grid phases 0-1 | `tools/capture-ui.js` (7 deterministic sessions from a real nvim), `src/renderer/grid.js`, `src/renderer/highlights.js`, `src/renderer/ui-events.js`, 34 fixture-driven unit tests | `mode_change` sends descriptive names, attr ids are shared across groups, `-u NONE` defaults are Neovim's palette (so the app must apply its own unless a colorscheme is set), and `'wrap'` without `'linebreak'` hard-breaks mid-word |
| Grid phase 2 | `ext_linegrid` behind `PHEDIT_UI=grid`, one patch per `flush`, `src/renderer/grid-source.js`, `_renderGrid()`, `grid_spec` (6 assertions) | Handlers must be registered before `nvim_ui_attach` or the first frame is lost; a 3-component colour means `alpha = NaN` and every quad vanishes; the last row keeps the last command (as the TUI does), so an assertion expecting it to clear was wrong |
| Grid phase 3 | Face atlases (bold/italic), underline variants, `special` colours, `grid_colour_spec` | A declared `@font-face` is not a loaded one: canvas substituted the regular face until `document.fonts.load('bold ...')` resolved, so "bold" text was not bold. `capturePage()` also invents ghost glyphs (compositor), while `readPixels` is clean — screenshots are not evidence, pixels are |
| Grid is the default | `run-all.js` runs every engine spec with `PHEDIT_UI=grid`; the chrome specs assert cells; `wrap`/`scroll`/`resize` specs deleted (Neovim owns those) and their coverage moved into the grid specs | Two specs that "passed" in buffer mode were asserting state the grid path no longer produces (`statusLabel`, `cmdline.pos`, local `scroll`): the suite had been validating the path we intend to delete. `render`/`perf` now pin line mode explicitly, and the perf tier needs re-pointing at the grid in phase 6 |
| Config and safe mode | `PHEDIT_USER_CONFIG` / `PHEDIT_NVIM_ARGS` / `PHEDIT_STARTUP_TIMEOUT_MS`; a non-default config is probed headless before the real engine spawns; `customization_spec` + `safemode_spec` | A second engine spawned into Electron right after a SIGKILLed one exited with code 1 and no stderr (twice, and not in Node), so the fallback became a pre-flight probe instead of spawn-kill-spawn. Also: `:echomsg` through `nvim_command` does not redraw, and a displayed message is cleared by the next redraw - so the notice is `nvim_echo` after the UI has settled |
| Theme and syntax | `src/main/theme.js`: Tokyo Night Storm as a highlight set plus `syntax on`/`filetype on`, applied when `g:colors_name` is nil; `theme_spec` asserts group colours, the terminal ANSI palette, and the ink pixels of a comment/keyword/string | A stock instance has `syntax` and `filetype` off, so the grid looked like plain text; and the palette only reached `Normal`, so everything else was stock Neovim. The pixel check then found that `reset()` dropped the highlight table on restart - invisible to text snapshots |
| Keys and paste | Ctrl goes to Neovim (only Cmd is intercepted for font size); paste is a bracketed `nvim_paste`; six pendings promoted to passing tests | The pending machinery paid for itself: it reported "marked pending but now passes" for every one of them the moment the fix landed, so the promotion was mechanical rather than a memory test. Two of my own new assertions were wrong in the usual way: `expect({mode:'c'})` matched the pre-key frame, and the grid row is rstripped (`:set ` arrives as `:set`) |
| Grid phase 5 | `terminal_spec`: shell output, `term://` statusline, `-- TERMINAL --`, ANSI colours resolved to red/green cells | Leaving terminal mode by key needs CTRL-\ CTRL-N, so the ctrl-key gap also strands you in a terminal (the working exit is `exit` + `:q!`) |
| Grid phase 6 | `PHEDIT_UI` removed (nvim is always the grid), `ext_cmdline`/`ext_messages` and the `nvim:ui` channel deleted, `nvim:set-cursor` deleted, `render_spec` on the built-in editor, `perf_spec` re-pointed at the grid | The instrumented "echo" metric silently changed meaning: in grid mode a key resolves on the first patch that bumps the revision, which in a terminal can be the prompt redraw. Terminal echo is now measured by watching the terminal caret: p50 18.7 ms, which is Neovim's `REFRESH_DELAY` plus the pty |
| Grid phase 4 | Mouse via `nvim_input_mouse` (press/drag/release/wheel), `grid_scroll`, `grid_mouse_spec` | A drag needs its events paced: three mouse requests in one tick do not select. `zz`/wheel work through `grid_scroll`, so the "needs `win_viewport`" assumption was wrong except for smooth scrolling |
| Latency investigation | Real echo measurement (one key in flight, split into engine->page and draw) plus paint-on-arrival | `:terminal` echo was not a phedit problem: Neovim throttles terminal *buffer* updates with `REFRESH_DELAY 10` (`src/nvim/terminal.c`), so the TUI pays it too. What *was* ours: drawing waited for the next animation frame, costing up to 16 ms. Painting on arrival took buffer echo from 5.6 to 1.8 ms p50 and terminal echo from 12.6 to 5.9 ms |
| Layout and weight parity (round 1) | Leading from the font metrics (1.002 em), zero grid margins in cells, a native title bar carrying Neovim's `set_title`, and an atlas rasterised at 8x and box-downsampled in 2:1 steps; `parity_spec` gates the geometry against `vim.o.columns`/`lines` | The screens now have the same grid (58x35 against 58x36), the same wrap and the same stem width. Two surprises: `drawImage` is a box filter only at 2:1 (3:1 and 4:1 alias, and made text *harder* than 1:1), and `'title'` is off by default with the startup title computed before any UI attaches, so a GUI has to `:set title` after the wiring to receive `set_title`. The larger grid then exposed a per-cell cost: `hl.resolve()` allocated an object 6165 times per frame, and caching it made frames 4.4x cheaper (1.49 -> 0.34 ms) and keystroke echo p50 4.2 -> 1.9 ms |
| Native parity measurement | Compared a screenshot of the same README in phedit and in `nvim` in Ghostty, then reproduced phedit's half from its own framebuffer to validate the method: geometry, leading, margins, colours, and the ink area of glyphs against the font outlines ([native-parity.md](native-parity.md)) | Leading was 1.45 em where the font asks for 1.00 em (23 rows against 36 in the same window), margins cost 7 columns and 1.5 rows, and the glyphs carry 35% more ink. The last one is Chromium's canvas text, measured at 133% of the outline area against FreeType's 97%; no Chromium switch changes it, so canvas equality and native equality are different goals |
| Flake hunt | Six clean full runs after fixing the mechanism, not the symptom | Failures that only appeared under the full suite were input leaking into the *next* test's engine: every push is now gated on the engine generation (not just the exit), and `clear()` drains renderer-to-main IPC with a ping round trip before and after the restart. Page-error capture was added, because an exception inside a keydown handler drops the key and looks like "the engine ignored it". The oracle retry policy was validated by mutation (re-introducing the `new_last` delete count fails both attempts) |
Bugs fixed so far: non-hermetic isolation, the `cmdline_hide` crash,
`<C-<lt>>` notation, the `editortest` race and swallowed page errors, missing
`TAB_SPACES` after the split, hung `nvim:start` when the binary is missing,
`:e!` dropping the buffer attachment (stale view), and `electron . notes.md`
opening the scratch document instead of the file, late pushes from a superseded
engine corrupting the fresh view, and input leaking across a test's engine
restart.

## Where we are

```
npm test                       # lint + unit + rpc + engine
  lint         63 files                                          PASS
  test/unit   102 tests   ~150 ms    no Electron, no nvim        PASS
  test/rpc     18 tests    ~4 s      real nvim, no Electron      PASS
                                    (client suite moved to nvim-lib)
  test/engine  23 files   150 pass, 0 pending, 9 tier-gated      PASS
npm run test:render  (PIXEL_TEST=1)   8 + 5 assertions, 2 goldens, 1 pending   PASS
npm run test:perf    (PERF_TEST=1)    echo p50 1.8 ms / p95 2.9 ms PASS
npm run test:editor                   13 checks                 PASS
```

Engine specs present (all in grid mode): `startup`, `buffer`, `cursor`, `cmdline`, `messages`,
`write`, `keys`, `quit`, `modes`, `showcmd`, `wrap`, `file`, `resize`,
`multibyte`, `oracle` (30 fixtures), `render` (4 + 3 tier-gated, line mode),
`perf` (line mode), `grid` (7), `grid-colour` (5 + 1 pending), `grid-mouse` (10 + 1 pending).

Known gaps, each a `pending()` that fails once it starts passing:

- Ctrl/Meta keys never reach the engine (`_onKeyDown` returns early for every
  modified key that is not a font-size shortcut) — so `<C-r>`, `<C-w>`, `<C-f>`,
  `<C-d>`, `<C-v>`, visual-block mode and `<C-v>`-literal all fail.
- Pasted text never reaches the engine (`NvimSource` has no `insertText()`).
- The message area is not cleared after the hit-enter prompt is dismissed
  (Nvim sends no `msg_clear`; the TUI clears its rows).
- Nvim's own viewport commands (`zz`, `zt`, `zb`) do not move our view: the
  renderer owns scrolling and does not read `win_viewport`.
- Terminal mode is not rendered.
- A combining mark takes its own cell instead of sharing the letter's.

Not yet asserted at all: mouse selection, DPR != 1, and the `ext_linegrid`
architecture (architecture B in docs/nvim-rpc.md) does not exist yet.

## Milestones

| # | Milestone | Status |
| --- | --- | --- |
| 0 | Hermetic harness: fresh engine and document per test, eventual-state polling | done |
| 1 | Frame surface (`snapshot()`, `expect()`, `pending()`, restart IPC) and first specs | done |
| 1b | Split `src/renderer/renderer.js` so pure logic is `require()`-able | done |
| 2 | `test/unit` — pure JS | done |
| 2b | `test/rpc` — protocol layer without Electron | done |
| 3 | `test/engine` — full spec suite | done (15 files, 88 assertions) |
| 4 | `test/oracle` — differential against plain nvim | done (30 fixtures) |
| 5 | `test/render` — atlas/quad/pixel invariants, goldens | done (6 assertions) |
| 6 | CI + lint + remaining docs | done |
| 7 | Grid UI (`ext_linegrid`): line numbers, `~`, statusline, mode line, colours, terminal | done (see [grid-ui.md](grid-ui.md)) |
| 8 | Customisation: forward every key, mouse through Neovim, user config + safe mode, plugin surfaces | active: keys, mouse, config + safe mode done; plugin surfaces next (see [customization.md](customization.md)) |

### 2b. `test/rpc`

`src/main/nvim-backend.js` against real nvim (the client itself is now
[nvim-lib](https://github.com/saxeum/nvim-lib), with its own suite):

- msgid pairing with out-of-order pipelined responses, error responses,
  notification dispatch, unknown methods and malformed frames ignored.
- Reject on exit, reject after `close()`, multi-frame and multi-message chunks,
  no unhandled rejections.
- Handles: ext types 0/1/2 (Buffer/Window/Tabpage) decode to plain integers, so
  one window compares `===` to itself and keys a Map; the payload is `decode`d
  (a fixed-width read throws), a decode failure is fatal to the channel rather
  than a hang, and an unregistered ext type stays `ExtData`.
- Lifecycle: `--embed` without a UI queues input forever (the reason the app
  attaches one), `:enew` only when there is no file, `setCursor`, `resize`,
  `execLua`, `command`, `stop()`.
- Failure: a missing/broken `NVIM_BIN` rejects start instead of hanging.
- Version gate from `nvim_get_api_info`; skip with a reason when nvim is absent.

### 3. Engine suite — done

15 files, 88 assertions (77 passing, 11 pendings). What each file pins:

| Spec | Cases |
| --- | --- |
| `startup_spec` | empty buffer, named document, grid/font metrics, no state carried over |
| `buffer_spec` | insert/`o`/`dd`/`u`, `yy`/`p`, 200-line replacement without a stale line, `G` scroll, deletion of the last line |
| `cursor_spec` | caret tracking, code points vs bytes vs cells, wide glyphs, nerd-font icon, click placement and clamping |
| `cmdline_spec` | `:`/`/`/`?` prompts, typed text and caret position, Enter, Esc, Left/Right/Home |
| `messages_spec` | `E492`, `:echo`, replace-on-new-command, every printed line, hit-enter prompt |
| `write_spec` | `:w` contents and report, unnamed buffer `E32` |
| `file_spec` | `:w {file}` (no rename), `:saveas`, `:e {file}`, `:e!`, `:q!` |
| `modes_spec` | `n i R v V s no c` and their status labels and caret shapes |
| `showcmd_spec` | `d`, `3`, `y`, `g`, `"a`, count + motion, clears on completion, hidden under the cmdline |
| `wrap_spec` | space breaks, hard breaks, indentation, caret past the end, click on a wrapped row, chrome accounting |
| `scroll_spec` | `G`/`gg`, one-row follow at the bottom edge, scroll clamp, caret follows an ex range delete |
| `multibyte_spec` | nerd-font icon delete, CJK caret/cells, emoji, `:%s`, multibyte search, click on glyph boundaries |
| `resize_spec` | grid rebuild, `columns`/`lines` agreement, caret stays visible, re-wrap on width change |
| `keys_spec` | printable/special keys, Backspace/Delete in insert mode, local font-size shortcuts |
| `quit_spec` | `E37` refusal, `:wq` writes and quits |

### 4. `test/oracle` — differential

For ~60 key sequences, replay in `nvim --headless --embed` and in phedit and
require identical `lines`, row, byte column and mode **after every step**, not
just at the end. `test/oracle/record.js '<keys>'` prints a ready-to-paste
expectation (phedit's `Screen:snapshot_util()`).

### 5. `test/render` — quality gate (tier 2)

Structural first, pixels second: atlas tile cropped to the ink box plus one
pixel of guard band, four quarter phases, `advanceOf('i') === cellW / 2`; every
quad integral and drawn 1:1; UVs inside their tile. Then `gl.readPixels` spot
checks (background exactly `#24283b`, a stem at full foreground, an AA edge
strictly between). PNG goldens only for the three historical rendering bugs,
behind `PIXEL_TEST=1`. DPR 1/2, zoom 0.75/1/1.5.

### 6. CI and lint

`test.yml`: xvfb on Linux, macOS, Windows; nvim version matrix (installed
minimum, latest, nightly); `test:render` on one pinned runner. ESLint
(CommonJS, 2-space, semicolons, single quotes), `node --check` on every file,
and a grep for emoji and stray `console.log`.

### 7. Grid UI

The five screenshots in `docs/` are the acceptance reference: line numbers, `~`
filler, a real statusline with a ruler, Neovim's own mode line, ANSI colours in
`:terminal`, and caret shapes from `'guicursor'`. None of that is buffer text,
so it cannot be produced by the buffer-engine architecture; it needs
`ext_linegrid`.

The full plan is [grid-ui.md](grid-ui.md): protocol inventory, target modules,
interfaces, the grid rendering path, colour policy, mouse/scroll ownership,
seven phases each with acceptance tests, a test-migration table, risks, and the
first three tasks. Key decisions:

* **Two channels during the migration.** `ext_linegrid` draws the screen; the
  existing Lua buffer/autocmd wiring keeps `lines`, `mode`, `name` and the whole
  oracle tier working. A `PHEDIT_UI` flag selects the drawing path until the
  cleanup phase deletes the old one.
* **Sizing becomes honest.** The app tells Neovim the total grid (statusline and
  cmdline included) and draws all of it. `chromeRows` goes away.
* **Scrolling and paging come free.** `zz`/`<C-f>` are `grid_scroll` plus cells;
  the current pendings become passes without extra work.
* **Phase 2 is the gate.** If the screenshots reproduce as frame assertions,
  the rest is mechanical.
* **Latency and fidelity are gates, not goals.** `npm run test:perf` (keystroke
  p50/p95 and frame cost against a recorded baseline, ceiling one 60 Hz frame)
  and the canvas-equality test in `npm run test:render` (0 channel difference
  today) must both stay green through every phase. Numbers and per-phase budgets
  are in [grid-ui.md](grid-ui.md#2b-non-negotiable-latency-and-text-fidelity).

`test/oracle/record.js` prints a ready-to-paste fixture (phedit's
`Screen:snapshot_util()`), and `nvim_get_mode`'s pending-key behaviour is
documented in the module so the next person does not rediscover it.

## Next three tasks

1. **The parity harness proper** ([parity-harness.md](parity-harness.md)).
   Geometry is now gated by `parity_spec` and weight by `render_spec`; what is
   missing is the tooling around them: `npm run parity` with the `coretext`
   driver, the `file:<png>` driver (a screenshot, cell-aligned), the Ghostty
   driver behind the Screen Recording permission, and `report.json` marking up
   the `native-parity.md` tables. Acceptance: `npm run parity` reproduces those
   tables on its own, and a cell-aligned SSIM replaces the hand alignment.

2. **Remaining pixel gaps** (findings in the harness plan, items 6-10): caret
   attribute colour, per-cell backgrounds for trailing cells, underline
   thickness and position, bold+italic (no BoldItalic TTF is bundled), and wide
   glyph coverage. Acceptance: one fixture row each, P2 gates.

3. **Plugin surfaces** ([customization.md](customization.md) item 3).
   `ext_popupmenu` for completion, then `ext_multigrid` for floats and splits
   (`telescope`, `fzf-lua`, `noice`, LSP floats, `vim.ui.select`). Acceptance: a
   fixture completion menu and a floating window render with correct colours and
   geometry, asserted from cells.

Startup measurement ([customization.md](customization.md) item 2) follows: time a
config's startup separately from keystroke latency, so a plugin-heavy config does
not look like phedit being slow.

A separate track now runs alongside these: extracting the Neovim RPC client and
grid decoder into a library shared with gryce. phedit needs nothing done first --
the `src/{main,preload,renderer}/` reorg (a688e14) was its prerequisite -- and
phase 1 (the RPC client) does not touch the renderer or the latency path. The
plan, the measured duplication, and the one fork that blocks the grid half are in
[nvim-lib.md](nvim-lib.md).

Known debt after that, in order: the `hl`/`hlId` naming mismatch between the
model and the snapshot (and `hl.name(0)` reporting "NormalNC"), the attributed-cell
pixel comparison that was a pending and is now exact (drop the stale note when the
plan is next revised), and the parity harness's remaining drivers.

CI now runs on GitHub (six jobs, and a prose-only PR skips three of them, plus a
weekly upstream-drift workflow) and the
first real runs paid for themselves: `node --test <dir>` is a module path on
Node 22, Electron's packaged `chrome-sandbox` is not root-owned, `macos-14` never
acquired a runner, a GPU-less runner needs the SwiftShader fallback, and one CI
flake was a spec reading a frame one step early.

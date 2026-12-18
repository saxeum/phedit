# Testing phedit

phedit is a front end for Neovim, so its tests are modelled on Neovim's own
functional test framework (`test/functional/ui/screen.lua`): a spec declares
`describe`/`it` blocks, every test starts from a clean engine, and the frame is
asserted **as text** — the grid rows, the caret, the cmdline, the messages,
the status row — not as a screenshot. A failure prints the frame that was
drawn, which is why there is no `golden.png` to squint at.

```
                 unit        rpc         engine        oracle      render      perf
scope            pure JS    RPC layer   app + nvim    differential visual     latency
needs Electron   no         no          yes           no          yes         yes
needs nvim       no         yes         yes           yes         yes         yes
status           done       done        done          done        done        done
```

All six tiers exist. `PIXEL_TEST=1` gates the tier-2 pixel and golden tests;
`PERF_TEST=1` gates the latency tier because the numbers belong to the machine.

## Running

```bash
npm test                       # unit + engine, the whole suite
npm run test:unit              # pure logic, no Electron, no nvim, ~100 ms
npm run test:rpc               # protocol layer, real nvim, no Electron, ~4 s
npm run test:engine            # functional specs against the real app
npm run test:editor            # built-in editor (no nvim), legacy checks
node --test test/unit/layout.test.js            # one unit file

PHEDIT_FILTER='cmdline' npm run test:engine      # JS regex over the full name
PHEDIT_SPEC=test/engine/specs/buffer_spec.js \
  PHEDIT_TEST=test/engine/run.js NVIM=1 npx electron .   # one spec, one process
```

Env vars:

| Variable | Meaning |
| --- | --- |
| `PHEDIT_FILTER` | Regex; only tests whose full name matches run. |
| `PHEDIT_TIMEOUT` | Per-test timeout, ms (default 15000). |
| `PHEDIT_WAIT` | How long `expect()` keeps polling, ms (default 3000). |
| `PHEDIT_DUMP` | Print the frame on every `expect()`, not only on failure. |
| `PHEDIT_DEBUG` | Print the stack of a failing test. |
| `PHEDIT_SPEC` | Spec file to run (used by `run-all.js`). |
| `PHEDIT_QUIT_ON_EXIT` | Let the engine's exit quit the app (only `quit_spec`). |
| `PIXEL_TEST` | Enable the tier-2 pixel and golden tests. |
| `PHEDIT_GOLDEN=update` | Re-record the PNG goldens instead of comparing. |
| `PERF_TEST` | Enable the latency tier. |
| `PERF_UPDATE=update` | Re-record `test/perf/baseline.json`. |

## Protocol tier

`test/rpc/` drives `src/main/nvim-rpc.js` and `src/main/nvim-backend.js` with no Electron:

* `client.test.js` uses a **fake child process** (two `PassThrough` streams) so
  framing can be tested exactly: msgid pairing with out-of-order responses,
  error responses, notification dispatch, malformed and unknown frames ignored,
  multi-message chunks and messages split across chunks, ext handles decoded to
  integers (`Number`-typed, `===` for one window, keyable in a Map, decoded not
  read at a fixed width), and every failure mode (spawn error, exit, stream end,
  `close()`, `EPIPE` on stdin). This is where the "a missing `nvim` must reject
  instead of hanging" guarantee lives.
* `backend.test.js` drives a **real `nvim --embed`**: version and snapshot, a
  named file is not discarded, `:enew` only without a file, input only runs
  with a UI attached (both halves asserted), `on_lines` / `on_state` push
  contract, `setCursor`, `resize`, `execLua`, `command`, `stop()`, and the
  missing-binary path. Real handles are asserted to decode to integers too, since
  the ext ids come from `nvim_get_api_info` rather than from us.

Every test in that file is `skip`ped with a reason when nvim is unavailable, so
`npm run test:rpc` exits 0 on a machine without Neovim (verified with
`NVIM_BIN=/nonexistent/nvim`: 17 pass, 16 skipped, exit 0).

## Engine specs run in grid mode

Neovim always runs the grid UI now: there is no flag, and every engine spec
exercises it. `render_spec` runs **without NVIM** and seeds the built-in editor,
which is the only user of the line renderer. `perf_spec` measures the grid path
(keystroke to painted frame, terminal echo by watching the terminal caret, and
full-screen frame cost).

Three specs that tested phedit's own layout were deleted rather than ported,
because Neovim owns those behaviours now: `wrap_spec` (Neovim wraps; covered by
`grid_spec`'s `wrap`/`linebreak` cases), `scroll_spec` (Neovim scrolls; covered by
`grid_mouse_spec`), and `resize_spec` (sizing is `grid_mouse_spec`'s). The specs
that asserted phedit's chrome (`cmdline`, `messages`, `showcmd`, `modes`) were
rewritten to assert the cells Neovim draws.

## Oracle tier

`test/engine/specs/oracle_spec.js` replays the same keys in a plain
`nvim --embed` (`test/engine/oracle.js`, its own transport use, not
`src/main/nvim-backend.js`) and in the app, and requires the buffer, the cursor and the
mode to agree **after every key**. Keys are DOM-shaped, so both sides go through
`src/renderer/keys.js`; no expectations are hand-written.

One protocol fact makes this subtle and is documented in `oracle.js`: while a
prefix key (`g`, `r`, `m`, `"`, a count, a text object) is pending, Neovim
defers *all* requests, including `nvim_get_mode`. A read is therefore raced
against a timeout, and a pending key means "unchanged so far" - which is exactly
true, and exactly why the app (which only ever consumes pushes) never blocks.
Add a fixture with `node test/oracle/record.js`.

A fixture that diverges is retried once from scratch and the retry is logged
(`RETRY <fixture>: ...`). Real divergence is deterministic and fails both
attempts; a keystroke still in flight is not. That behaviour is verified by
mutation: re-introducing the historical `new_last` delete count makes `dd` and
`3dd` fail on both attempts.

## Render tier

`test/engine/specs/render_spec.js` asserts the pixel-exactness claim:

* four quarter-pixel phases cached per glyph, tiles inked to their box;
* every glyph quad integral, and its pixel size equal to its texel span (1:1);
* the framebuffer contains only palette colours: exact `#24283b` background,
  full-coverage ink, antialiased values in between, nothing outside the range;
* the atlas is rebuilt when the zoom changes, and the cell width tracks the
  font size;
* two PNG goldens for the historical rendering bugs (`nerd-icon`, `wrap-caret`),
  compared with a 0.5% tolerance.

Two specs, because one needs the grid path: `test:render:line` (the renderer
without the grid) and `test:render:grid` (`grid_colour_spec` with
`PHEDIT_UI=grid`). Both are behind `PIXEL_TEST=1`.

Pixel checks read the **drawing buffer** (`gl.readPixels`), never
`capturePage()`: the compositor invents ghost glyphs in screenshots (see
`docs/learnings.md`), so a screenshot is not evidence. Goldens are the one
exception and are recorded with that in mind.
Goldens were recorded on macOS with Chromium 39, at device pixel ratio 2 (the
render job pins that with `PHEDIT_DSF=2`). They are a recording of **one
geometry**, so on a machine whose window or dpr cannot reproduce it - a CI runner
with a smaller screen - the comparison reports that instead of failing: the
other pixel invariants (canvas equality, ink-vs-outline, palette-only, zoom) are
what gate such a machine. Re-record with `npm run test:golden` if the renderer
changes on purpose.

## CI

`.github/workflows/test.yml` runs six jobs, cheap to expensive: `changes`
(detects a prose-only diff), `lint` (lint and the pure-JS unit tests), `rpc`
(msgpack framing and the engine lifecycle against a real Neovim, no Electron, one
OS because the framing is pure JS), `engine` (the real app on Ubuntu and macOS
against the Neovim the fixtures were recorded with), `render` (framebuffer vs the
app's own rasterisation, glyph ink against the font outlines, the PNG goldens at
a pinned dpr), and `test`, which needs them all and exists only because branch
protection names a status check and a matrix cell is not a stable name.

A pull request that changes only `*.md` skips `rpc`, `engine` and `render`: prose
cannot move a pixel or the protocol. Two jobs are not gated. `lint` still runs
because it is the only tier that reads the docs (emoji, tabs, trailing
whitespace). `test` still runs because branch protection names it as the required
check and `enforce_admins` is on, so a `paths:` filter that skipped the whole
workflow would leave the required check unreported and the PR unmergeable -- the
jobs are skipped while the aggregate reports. `test` uses `if: always()` with an
explicit result check for the same reason: a job whose `needs` were skipped is
itself skipped, and a skipped required check never reports.

The `changes` job uses `fetch-depth: 0`: the detection is a `base...HEAD` diff and
a shallow clone has no merge base, so with the default depth the diff fails and
the filter reads it as "changed nothing". It also fails *open* -- anything it
cannot determine counts as a code change, so an unexpected error runs the tiers
rather than skipping them.

Neovim is pinned (`NVIM_PINNED`) for the same reason the goldens are: fixtures
recorded with 0.11.3 describe the engine we test, not "whatever latest is" -
which turned out to be 0.13, where `nvim_get_mode` without an attached UI is
answered instead of blocked. `test/perf` runs on the render job but is
`continue-on-error`: a shared virtualised runner is an order of magnitude slower
than a development machine, so its numbers are a report, not a gate.

Tracking newer Neovim is a *scheduled* workflow (`upstream.yml`, weekly) rather
than extra per-push jobs: drift is worth knowing about weekly, and a
non-blocking job on every push teaches people to ignore red. When it fails,
reproduce with that version, fix or record the difference, then move
`NVIM_PINNED` and re-record the fixtures and goldens.

## Perf tier

`test/engine/specs/perf_spec.js` measures what the project is for:

* **keystroke to painted frame** - the renderer timestamps every keydown and
  every frame that reflects it, so each key that lands in a frame gets its own
  sample (a burst is not one sample). Measured through the real IPC path:
  page -> main -> `nvim_input` -> push -> page -> `requestAnimationFrame`.
* **frame CPU cost** - `render()` duration over a deterministic burst of 60
  explicit full-screen frames, so vsync and rAF coalescing do not flatter it.

Echo is measured with **one key in flight at a time** (a pipelined burst cannot
attribute an echo to a key) and split into the engine leg and the draw:

| path | total p50 | engine -> page | draw |
| --- | --- | --- | --- |
| buffer insert | 1.8 ms | 1.4 ms | 0.3 ms |
| `:terminal`, fresh | 5.9 ms | 5.7 ms | 0.3 ms |
| `:terminal`, after 400 lines | 12.6 ms | 12.3 ms | 0.3 ms |
| full-screen frame | - | - | 0.23 ms mean |

`REFRESH_DELAY 10` in Neovim's `terminal.c` throttles terminal buffer updates, so
the terminal numbers are the engine's floor, not the renderer's. Drawing happens
as soon as an update is applied (`paintNow()`); waiting for the next animation
frame used to add up to 16 ms.

The budget is one 60 Hz frame (16.7 ms) for keystroke p95, plus "no worse than
1.5x the recorded baseline". A change that pushes the grid path over these fails
`npm run test:perf`, which is the point.

## Recorded protocol fixtures

`test/fixtures/ui/*.json` are real `ext_linegrid` redraw batches recorded by
`npm run fixtures` (`tools/capture-ui.js`) from a `-u NONE` instance, one file
per session: number+statusline, insert, visual, wrap, linebreak, cmdline,
message. They are the substrate for the grid model's unit tests and the future
frame assertions.

The recorder is deterministic by construction - fixed size, fixed document,
input through `nvim_input`, no timers - and `npm run fixtures:check` proves it by
re-recording and diffing byte for byte. Re-record after an intentional change to
a session; a Neovim upgrade may change them (that is information, not noise).

## Modules

`src/renderer/renderer.js` used to be one 1287-line file, which made most of its logic
impossible to test without a GPU. It is now split, with the pure parts
`require()`-able from Node:

| Module | Used for |
| --- | --- |
| `src/renderer/constants.js` | palette, metrics, `TAB_SPACES`, `DEBUG` |
| `src/renderer/keys.js` | `toNvimKeys`, `SPECIAL_KEYS`, `MODE_LABELS` |
| `src/renderer/editor.js` | the built-in editor |
| `src/renderer/nvim-source.js` | byte/code-point conversion, `on_lines` deltas, cmdline/message patches |
| `src/renderer/layout.js` | soft wrap, caret <-> visual line, scrolling, cell columns |
| `src/renderer/shaders.js`, `src/renderer/atlas.js` | GLSL, glyph rasterisation |
| `src/main/document.js` | which file to open (PHEDIT_FILE > argv > scratch); main process only |
| `src/renderer/grid.js` | the cell model behind the grid UI (`grid_line`/scroll/clear) |
| `src/renderer/highlights.js` | `hl_attr_define`/`default_colors_set`/`hl_group_set` resolved for drawing |
| `src/renderer/ui-events.js` | redraw batch -> grid/highlight/cursor/mode (the only wire-format code) |
| `src/renderer/grid-source.js` | the nvim source for the grid UI: cell grid plus the buffer-state channel |
| `src/renderer/text-renderer.js` | `TextRenderer` (draws, owns the atlas and layout) |
| `src/renderer/renderer.js` | boot: fonts, engine attach, animation loop, test surface |

The renderer loads them as **classic scripts, in dependency order** (see
`src/renderer/index.html`), because there is no build step and ES modules do not load over
`file://`. Each module is an IIFE that exports to `window.Phedit`, and falls
back to `module.exports` when `typeof module === 'object'` — which is how Node
tests import it:

```js
const { computeLayout } = require('../../src/renderer/layout');   // Node
const { layout } = window.Phedit;                        // renderer
```

Rules for a new module: no DOM or GL work at load time (only inside functions),
take dependencies from `deps` (`window.Phedit` / `require`), and keep the
renderer-specific parts (atlas, GL, `requestAnimationFrame`) out of anything a
unit test needs.

## Isolation

This is the part that matters more than any single assertion.

* Every spec file runs in its own Electron process (`test/engine/run-all.js`).
  A spec that ends the app (`:wq`) therefore cannot take the suite with it.
* Every test calls `clear()` in `beforeEach`: the nvim child is replaced with a
  new one on a **freshly created, uniquely named document** in a temp dir that
  the harness creates and deletes per process.
* `clear()` restarts the *engine*, not the renderer. The renderer keeps its
  atlas and layout; the source is re-seeded from the new engine's snapshot.
* `clear()` also **drains** renderer-to-main IPC with a ping round trip before
  and after the restart, and waits for the fresh one-line document. Without
  that, a keystroke or click still queued for the old engine can land in the new
  one - the failure looks like "the engine ignored a key" in an unrelated test.
  For the same reason every push from a superseded engine is dropped in
  `src/main/main.js` (generation gate), not just its exit.

Why this matters, concretely: the first version of this suite (`tools/nvimtest.js`)
opened `/tmp/phedit-nvimtest.txt`, so the second run inherited the first run's
200-line buffer and 7 of its 26 assertions failed. A test that cannot be run
twice in a row is not a test.

## Asserting a frame

`expect()` compares only the keys you provide, so a test pins the one thing it
is about:

```js
await press(':');
await type('set number');
await expect({
  mode: 'c',
  cmdline: { prompt: ':', text: 'set number', pos: 10 },
  showcmd: '',
});
```

Supported keys:

| Key | Meaning |
| --- | --- |
| `grid` | Visible text rows, top to bottom. Trailing whitespace is ignored, and only the rows you list are compared; add `full: true` to also pin the height. |
| `lines` | Full buffer text (prefix compared). |
| `lineCount` | Buffer line count. |
| `caret` | `{ row, col, style }`; `row` is relative to the visible band, `col` is in **cells**, `style` is `bar` or `block`. `caret: null` means "no caret on screen". |
| `cmdline` | `{ prompt, text, pos }` (any subset); `null` means "no cmdline". `pos` is in code points. |
| `messages` | Ordered subsequence of `{ kind?, text }`; `text` may be a RegExp. |
| `mode` | Raw Neovim mode string (`n`, `i`, `c`, `v`, ...). |
| `status` | Drawn status label, e.g. `" NORMAL + buf-3.txt "`. |
| `showcmd` | Pending keys **as drawn** (empty while the cmdline is open). |
| `gridMode` | Neovim's descriptive mode name in grid mode (`normal`, `insert`, `cmdline_normal`, `visual`). |
| `cells` | (grid mode) per-row `{text, hl}` for attribute assertions. |
| `name`, `modified`, `exited`, `scroll`, `gridCols`, `visibleRows` | Engine/view state. |

`expect()` polls: it re-reads the frame every 20 ms until it matches or the
timeout expires. That is Neovim's "the expected state is the *eventual* state",
and it removes the `await sleep(120)` guessing that every UI test otherwise
needs.

Also useful:

* `expectUnchanged(ms)` — nothing changed. Catches input that is accepted and
  silently ignored.
* `waitFor(predicate, label)` — poll a condition that is not a frame assertion
  (e.g. `frame.scroll > 0`).
* `expectAppQuit(trigger, check)` — the app quits; `check` runs synchronously
  inside the quit handler and must be the last test in its file.

Plain assertions (`eq`, `ok`, `match`) are for everything that is not a frame.

## Writing a spec

```js
'use strict';
module.exports = ({ describe, it, beforeEach, clear, press, type, cmd, expect, eq }) => {
  beforeEach(clear);

  describe('my feature', () => {
    it('does the thing', async () => {
      await press('i');
      await type('hello');
      await expect({ lines: ['hello'], caret: { col: 5, style: 'bar' } });
    });
  });
};
```

Add the file as `test/engine/specs/<topic>_spec.js`. Helpers:

| Helper | Purpose |
| --- | --- |
| `press(keys)` | Dispatch `keydown` events. A string, or `{ key, ctrl, meta, alt, shift }`. |
| `type(text)` | One keydown per character (`\n` -> Enter, `\t` -> Tab). |
| `click(cell, row)` | Pointer down at a cell in the visible grid. |
| `cmd(text)` | Type `:text<CR>`, exactly like a user. |
| `search(text)` | Type `/text<CR>`. |
| `ex(command)` | Run an ex command through `nvim_exec_lua` (setup only, see below). |
| `lua(code, args)` | Run Lua in the engine (setup/fixture state). |

### Drive commands the way a user does

`ex()` runs `vim.cmd()` from an RPC request; `cmd()` types the same command on
the cmdline. **Nvim emits different UI events for the two paths.** Measured on
nvim 0.11.3:

| Path | Events for `:lua for i=1,3 do print(i) end` |
| --- | --- |
| `nvim_input`/`feedkeys` (a user) | `msg_show` x3 with `replace_last=false`, then `msg_clear`, then the hit-enter prompt |
| `nvim_exec_lua` + `vim.cmd()` | `msg_show` x3 with `replace_last=true` — a UI that honours the flag shows only the last line |
| `:echo` typed twice | `msg_clear` before the second `msg_show`, so only the newest echo is visible |

So: use `ex()`/`lua()` to *seed* state (setline, cursor, options) and `cmd()`
for anything whose rendering you assert. The TUI shows every printed line
(verified against a real grid-attached nvim), and so must phedit.

## pending()

`pending()` records known-broken behaviour. The test still runs: if it fails the
result is `PEND` and the suite stays green; if it *passes* the result is `FAIL`
with "remove pending()". That is deliberately stricter than Neovim's `pending`
(which never runs the test) — a pending assertion that starts passing must not
rot.

Current pendings (11), each with the reason in the spec:

* Ctrl keys never reach the engine (`<C-r>`, `<C-w>`, `<C-f>`, `<C-d>`, `<C-v>`):
  `_onKeyDown()` returns early for any ctrl/meta key that is not a font-size
  shortcut. That is one bug with several visible faces: no redo, no paging, no
  visual-block mode, no literal `<C-v>` insert, no `<C-w>` in the cmdline.
* Paste never reaches the engine: `NvimSource` has no `insertText()`.
* The message area is not cleared after the hit-enter prompt is dismissed
  (Nvim sends no `msg_clear`; the TUI clears its rows).
* Nvim's viewport commands (`zz`, `zt`, `zb`) do not move our view: the renderer
  owns scrolling and does not read `win_viewport`.
* Terminal mode is not rendered.
* A combining mark takes its own cell instead of sharing the letter's.

## What is not covered yet

The `engine` suite asserts text, caret and chrome. These are missing and are
the next milestones (see [plan.md](plan.md)):

What is left is not a test gap but an architecture gap: the screenshots in
`docs/` (line numbers, `~`, statusline, mode line, colours, `:terminal`) need a
real `ext_linegrid` UI, which is milestone 7 in [plan.md](plan.md) and specified
in [grid-ui.md](grid-ui.md). The oracle and render tiers are the net that makes
that rewrite safe: `expect({ grid })` survives it, and becomes stronger.

Smaller gaps, recorded as pendings rather than hidden:

* ctrl-modified keys never reach the engine (one input bug with five faces);
* paste, hit-enter clearing, `zz`/paging, terminal mode, combining marks;
* DPR 2 is exercised only by the machine the suite runs on - the render tier
  records goldens on one runner instead of pretending portability.

# Project rules

## 1. If in doubt, test how it works in normal Neovim

phedit's Neovim engine is not a reimplementation of an editor, it is a *front end*
for Neovim. Before guessing at behaviour, run it in a real `nvim` and match it.

```bash
nvim --clean                     # interactive reference
nvim --headless -u NONE -c '...' # scripted reference
node tools/nvim-probe.js         # drives --embed over msgpack-rpc
```

The principle of least surprise: if `:wq`, `:q`, `u`, `dd`, `:e`, `<C-w>`, a
message like `E32: No file name`, or a cmdline prompt behaves in some way in
Neovim, it must behave that way here. Never invent a shortcut that "feels nicer";
no hidden auto-save, no auto-dismissed errors, no remapped keys.

That principle also covers the GUI parts of editing: the cmdline, messages,
pending-operator `showcmd`, mode names and error text all come from Neovim
(`ext_cmdline`/`ext_messages`/`msg_showcmd`), not from local guessing.

## 2. Verify, don't assume

Every behaviour change gets an assertion in the harness that drives the real app
with real key events:

```bash
npm test              # lint + unit + protocol + functional (frame snapshots)
npm run nvim          # Neovim's own grid: numbers, ~, statusline, mode line
npm run test:render   # GPU/pixel invariants and the recorded frames
npm run test:editor   # built-in editor: editing + navigation
node tools/nvim-probe.js
```

The tests assert on the frame as text (the grid rows, the caret, the cmdline,
the message area) rather than on screenshots; `docs/testing.md` explains the
harness and the rules for adding a spec.

Every bug found through a screenshot or manual poke becomes a test case. Bugs
already caught this way: surrogate-pair splitting of nerd font icons, a wrong
delete count in `on_lines` deltas (deletions silently became no-ops), a draw
bound that clipped the wrapped line under the caret.

## 3. Do not break rendering quality

The renderer is the point of this project. Keep these invariants:

- Glyphs are rasterised by Chromium at the exact device-pixel size and drawn 1:1
  with `GL_NEAREST`; never scale, blur, or resample a glyph quad.
  `npm run test:render` asserts this (quad size == texel span) and compares two
  recorded frames.
- One glyph per cached tile, cropped to its ink box plus a 1px guard band; up to
  four quarter-pixel phases, no fractional-pen rounding of columns.
- Premultiplied compositing in sRGB with `ONE, ONE_MINUS_SRC_ALPHA`; no MSAA, no
  sRGB framebuffer conversion, no dithering, no post-processing.
- Quads stay snapped to whole device pixels and to texel centres.

If a visual change cannot be shown correct in a zoomed screenshot
(`tools/zoom.js`), it is not done.

## 4. Both engines keep working

`src/renderer/renderer.js` has two interchangeable text sources with the same contract:
the built-in `Editor` and `NvimSource` (`lines`, `row`, `col`, `scroll`, plus
optional `handleKey`, `insertText`, `setCursorAt`, `noteGrid`, `cursorStyle`,
`statusLabel`). Changes to layout, caret or scrolling must be exercised against
both (`npm run test:editor` and `npm test`).

## 5. Architecture constraints

- The renderer is split into `src/renderer/` modules, loaded as classic scripts
  in dependency order (`src/renderer/index.html`) and exported to `window.Phedit`;
  Node tests `require()` the same files. `src/main/` is the Electron main process
  (plain CommonJS), `src/preload/` the sandboxed bridge. Pure logic (keys,
  editor, layout, nvim source) must stay free of DOM and GL access at load time
  so `npm run test:unit` can use it. Details in `docs/testing.md`.

- Renderer is sandboxed with context isolation: no Node, no `ipcRenderer`
  directly. New channels go through `src/preload/preload.js` and are small and
  explicit.
- Neovim specifics (input processing, `on_lines` signature, byte vs cell
  columns, blocking requests) are documented in `docs/nvim-rpc.md`; update it
  when the protocol handling changes.
- No user config and no files touched without the user asking: `nvim --embed -n
  --clean -n`, read-only except on an explicit `:w`.

## 6. Latency and text fidelity are the product

The project is pointless if typing feels slow or text is not exact. Both are
measured, not asserted by hand:

- `npm run test:perf` - keydown to the first frame that *shows* the change
  (p50/p95), split into the engine leg and the draw, plus the CPU cost of a
  full-screen frame, compared with `test/perf/baseline.json`. Current p50:
  1.8 ms buffer insert, 5.9 ms `:terminal` (Neovim's `REFRESH_DELAY 10` is the
  floor there). The ceiling is one 60 Hz frame. Re-record with
  `npm run test:perf:update` only when a change is meant to move the numbers,
  and say why in the commit.
- Draw on arrival (`paintNow()`), never on the next animation frame: that alone
  was 4 ms of buffer echo latency.
- `npm run test:render` - includes a test that reads the framebuffer back and
  compares it, pixel for pixel, with a plain 2D canvas drawing the same glyph at
  the same device size and pen position. It currently differs by **0** on every
  channel for `g a W e`. Anything that resamples, shifts, re-blends or rounds
  differently fails there.

No new feature is done until both are green. When in doubt, measure first:
`PERF_TEST=1 npm run test:perf` and `PHEDIT_DUMP=1 npm run test:render`. Pixel
checks read the drawing buffer, not screenshots: `capturePage()` invents ghosts.

The protocol, latency and harness lessons that cost real time are collected in
`docs/learnings.md`; read it before changing the engine or the renderer. The
short version: verify in Neovim first, measure then attribute then fix, and say
what will happen to any code you write for the architecture we are leaving.

## 7. Recorded protocol fixtures

The grid UI is built against batches recorded from a real Neovim
(`npm run fixtures`, byte-identical check with `npm run fixtures:check`), not
against assumptions. When a session's expected screen changes on purpose,
re-record it; when it changes on its own, that is information about Neovim.

## 8. Style

- No emojis anywhere (code, comments, docs, commits).
- CommonJS, 2-space indent, semicolons, single quotes; no new dependencies
  without a reason (the RPC client and its msgpack dependency live in nvim-lib;
  phedit pulls it by git tag).
- No permanent `console.log` noise: log behind `DEBUG=1`.
- Comments explain *why* (protocol quirks, measured trade-offs), not *what*.
- Keep commits focused, with a body that records surprising findings.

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
npm run test:editor   # built-in editor: editing + navigation
npm run nvimtest      # Neovim engine: end-to-end, synthetic keys
node tools/nvim-probe.js
```

Every bug found through a screenshot or manual poke becomes a test case. Bugs
already caught this way: surrogate-pair splitting of nerd font icons, a wrong
delete count in `on_lines` deltas (deletions silently became no-ops), a draw
bound that clipped the wrapped line under the caret.

## 3. Do not break rendering quality

The renderer is the point of this project. Keep these invariants:

- Glyphs are rasterised by Chromium at the exact device-pixel size and drawn 1:1
  with `GL_NEAREST`; never scale, blur, or resample a glyph quad.
- One glyph per cached tile, cropped to its ink box plus a 1px guard band; up to
  four quarter-pixel phases, no fractional-pen rounding of columns.
- Premultiplied compositing in sRGB with `ONE, ONE_MINUS_SRC_ALPHA`; no MSAA, no
  sRGB framebuffer conversion, no dithering, no post-processing.
- Quads stay snapped to whole device pixels and to texel centres.

If a visual change cannot be shown correct in a zoomed screenshot
(`tools/zoom.js`), it is not done.

## 4. Both engines keep working

`renderer.js` has two interchangeable text sources with the same contract:
the built-in `Editor` and `NvimSource` (`lines`, `row`, `col`, `scroll`, plus
optional `handleKey`, `insertText`, `setCursorAt`, `noteGrid`, `cursorStyle`,
`statusLabel`). Changes to layout, caret or scrolling must be exercised against
both (`npm run test:editor` and `npm run nvimtest`).

## 5. Architecture constraints

- Renderer is sandboxed with context isolation: no Node, no `ipcRenderer`
  directly. New channels go through `preload.js` and are small and explicit.
- Neovim specifics (input processing, `on_lines` signature, byte vs cell
  columns, blocking requests) are documented in `docs/nvim-rpc.md`; update it
  when the protocol handling changes.
- No user config and no files touched without the user asking: `nvim --embed -n
  -u NONE -i NONE`, read-only except on an explicit `:w`.

## 6. Style

- No emojis anywhere (code, comments, docs, commits).
- CommonJS, 2-space indent, semicolons, single quotes; no new dependencies
  without a reason (Electron main only needs `@msgpack/msgpack` for RPC).
- No permanent `console.log` noise: log behind `DEBUG=1`.
- Comments explain *why* (protocol quirks, measured trade-offs), not *what*.
- Keep commits focused, with a body that records surprising findings.

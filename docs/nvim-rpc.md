# Using Neovim as the editing engine over msgpack-rpc

Investigation notes, measured on macOS 26 / Electron 39 / Neovim 0.11.3
(`/opt/homebrew/bin/nvim`) with [neovim/node-client](https://github.com/neovim/node-client)
`neovim@5.5.0` (the open source Node client for the RPC interface).

## TL;DR

It works, and it is fast. Two viable architectures:

| | A. Buffer engine (implemented, `NVIM=1 npm start`) | B. External UI (`ext_linegrid`) |
| --- | --- | --- |
| Who owns text, modes, undo, registers, ex commands | Nvim | Nvim |
| Who owns wrapping, scrolling, caret, drawing | phedit | Nvim (phedit becomes a cell-grid renderer) |
| Data to phedit | line deltas + cursor/mode pushes | `grid_line` cell runs + `hl_attr_define` + `grid_scroll` |
| Effort | ~250 lines, reuses the existing renderer | 500-1000 lines, new protocol layer |
| Gets you | real vim editing now | real vim *look*: syntax colours, cmdline, popupmenu, statusline |

Recommended path: **A now, B later** if you want nvim's visual output. A is what is
wired up in this repo.

## Getting a headless nvim to actually process keys

This is the single most important gotcha, and it is not obvious from the docs:

| Launch | `nvim_input()` | `nvim_feedkeys(keys, 'x')` | `nvim_get_mode()` |
| --- | --- | --- | --- |
| `nvim --embed`, no UI attached | **silently queued forever** | works | **hangs forever** |
| `nvim --embed` + `nvim_ui_attach` | works | works | works |
| `nvim --headless --listen <socket>` | works | works | works |

With `--embed` and no UI, Nvim's main loop never consumes the typeahead, so the
buffer never changes and the channel looks fine (other requests still answer —
the channel is not dead, input just never runs). `--headless --listen` and any
attached UI both drive the loop properly.

Consequences:

- Attach a UI even if you never read a single redraw event. The app attaches a
  full `ext_linegrid` UI sized to the visible grid: it unblocks input *and* makes
  `columns`/`lines` match what we render (so `wrap`, `textwidth`, statuslines and
  plugin layout behave sanely), and `nvim_ui_try_resize` on window resize just works.
- `nvim_ui_detach` puts you back in the broken state. Do not detach.
- Fallback if you really cannot attach a UI: drive keys with
  `nvim_feedkeys(keys, 'x', false)` (mode `x` = execute until typeahead is empty).

Other findings:

- A fresh `--embed` instance starts with an **unloaded** buffer: `nvim_get_current_buf`
  reports the buffer, but `nvim_buf_get_lines` returns `[]` and `nvim_buf_attach`
  does nothing useful. Run `:enew` (or open a file) first.
- `nvim_get_mode` is a blocking request. It only works when Nvim is idle waiting for
  input, which is why it hangs in the no-UI case above. Prefer push events
  (`ModeChanged` autocmd) over polling.

## Measured cost

| Operation | Time |
| --- | --- |
| `--embed` spawn → `nvim_get_api_info` resolved | 13 ms |
| round-trip (`nvim_eval '1+1'`), sequential | 0.031 ms |
| 500 pipelined requests | 2.5 ms |
| `nvim_input` round trip | 54 µs |
| keystroke → first redraw batch (UI path) | 0.19 ms avg, 1.06 ms max |
| keystroke → `CursorMoved` push (autocmd → rpcnotify) | 0.12 ms avg, 0.45 ms max |
| full `nvim_buf_get_lines` of 2000 lines | 2.7 ms |
| one-time Lua wiring (attach + autocmds) | 1.2 ms |

Everything an editor does per keystroke costs well under a millisecond; the
renderer remains the slow part.

## How deltas reach phedit

`nvim_buf_attach` from Lua is the only way to get callbacks (the RPC API rejects
`on_lines`/`on_detach`), and the Lua signature in 0.11 is **not** the documented
"linedata" one:

```
on_lines("lines", buf, changedtick, firstline, lastline, new_lastline, old_byte_size)
```

The new text is *not* passed; fetch it inside the callback:
`nvim_buf_get_lines(buf, firstline, new_lastline, false)`. (Getting this wrong is
easy: `linedata` is a number, so `#linedata` errors with
"attempt to get length of local 'linedata' (a number value)".)

Then `vim.rpcnotify(chan, 'phedit:lines', {...})` pushes it to us:

```lua
local function on_lines(_, b, tick, first, last, new_last)
  local data = vim.api.nvim_buf_get_lines(b, first, new_last, false)
  vim.rpcnotify(chan, 'phedit:lines',
    { tick = tick, first = first, last = last, new_last = new_last, data = data })
end
vim.api.nvim_buf_attach(buf, false, { on_lines = on_lines })
```

Cursor, mode, modified flag and file name have no push API, so install autocmds
(`CursorMoved`, `CursorMovedI`, `ModeChanged`, `TextChanged`, `TextChangedI`,
`BufEnter`) that `rpcnotify` a state object. `BufEnter` also re-attaches when the
user opens another file (`:e other.txt`).

One trap in applying the delta: the old range is `[firstline, lastline)` and the
**delete count is `lastline - firstline`**. `new_lastline` is the end of the *new*
range, not a count — using it as the delete count makes deletions no-ops (the app
had exactly that bug for an afternoon; the engine specs caught it because `dd`
left the buffer unchanged (`test/engine/specs/buffer_spec.js`).

## Client library notes (and why this app ships its own 100-line client)

`neovim` (node-client, `neovim@5.5.0`) is the reference client and everything in
this document was first verified through it (see `tools/nvim-probe.js`). It has
three sharp edges for an embedded app:

1. **It replaces the global `console`.** `require('neovim')` routes `console.*`
   into a winston logger whose default transport is silent — every log in the
   Electron main process vanishes after the import, and a program that "hangs" is
   often just a program that stopped talking. Saving the original console methods
   and re-assigning them works, **but** the patch is re-applied later: `Base.js`
   does `this.logger = logger || getLogger()`, so constructing any typed API
   object (Buffer, Window, …) re-runs the setup. Restoring once is not enough.
2. **`attach()` ignores a top-level `logger`.** It reads `options.logger`
   (`attach({ proc })` + `{ options: { logger } }`), and the fallback is the
   global-patching winston logger above. This cost an hour of chasing a phantom
   deadlock.
3. **Buffer events are intercepted.** `nvim_buf_lines_event` notifications are
   routed to per-`Buffer` emitters, never to `client.on('notification')`, so a
   generic listener sees nothing. Pushing from Lua with a custom method name
   (`phedit:lines`) sidesteps it and gives one uniform push path for lines and
   state.
4. It pulls in `winston` (plus deps) for logging we do not want in a GUI app.

The wire protocol is small enough that dropping the dependency was cheaper than
working around the above:

```
[0, msgid, method, params]   request
[1, msgid, error, result]    response
[2, method, params]          notification
```

with `@msgpack/msgpack`'s `encode` and `decodeMultiStream` doing the framing, and
`nvim_get_api_info` used only to learn the channel id. The client itself now
lives in [nvim-lib](https://github.com/saxeum/nvim-lib), shared with gryce;
`src/main/nvim-backend.js` wires it up and owns the child process.

Handles leave as plain integers but come back as msgpack **ext** types: the reply
to `nvim_get_current_win` is `c7 03 01 cd 03 e8` -- ext type 1, whose payload is
itself a msgpack integer (`cd 03 e8` = 1000). Without a codec a client gets
`ExtData`, so two calls for one window are not `===`, `Number(win)` is `NaN`, and
a `win -> grid` Map misses. The client registers a codec for types 0/1/2
(Buffer/Window/Tabpage, the ids `nvim_get_api_info` reports) whose `decode` is
`decode(data)` -- *decode the payload*, not read it as a fixed 32-bit word, which
throws on the two- and three-byte integer encodings nvim actually uses (`cd 03 e8`
is three bytes). That throw is fatal, not local: it propagates out of the decode
stream, `_readLoop`'s catch rejects **every** pending request and closes the
channel, so the symptom is "everything stopped", not a hang on one call.

The codec is decoder-only in the app: requests send the integer handles the
decoder produced, and `request()`/`notify()` call `encode()` with the default
codec. Its `encode` returns `null` (declines) rather than throwing so a codec
could survive an encoder that did use it -- msgpack's encoder offers *arrays and
maps* to every registered encoder first, so a throwing `encode` would reject any
request carrying a table. Numbers never reach the codec (the encoder writes them
before trying extensions), so a literal `0` is not a hazard. A type that is not
registered stays `ExtData` -- the codec does not silently integerise it.

Cursor columns come back as **byte offsets**, not cells or code points: on the line
`héllo 世界!` the byte column after `Héllo` is 7 while the cell column is 5. Convert
before drawing, and convert back when placing the cursor by mouse click
(`nvim_win_set_cursor`).

## The bottom rows: cmdline, messages, pending keys

Nvim will not draw these for us in a grid we ignore, and guessing at them locally
would break rule 1 (least surprise). Enable the structured UI extensions instead:

```
nvim_ui_attach(cols, rows, {
  ext_linegrid: true, rgb: true,
  ext_cmdline: true, ext_messages: true,
})
```

Then the same `redraw` notifications that carry `grid_line` also carry:

| event | payload | used for |
| --- | --- | --- |
| `cmdline_show` | `content, pos, firstc, prompt, indent, level, hl_id` | `:`, `/`, `?` prompt + typed text |
| `cmdline_pos` | `pos, level` | cursor moves inside the cmdline (arrows, `<C-w>`) |
| `cmdline_hide` | `abort` | leaving the cmdline |
| `msg_show` | `kind, content, replace_last, history` | `:echo`, `E492: ...`, `"file" 12L, 240B written`, hit-enter prompt |
| `msg_clear` | - | message area cleared |
| `msg_showcmd` | `content` | pending keys (`d`, `3x`, `y`) |

Two traps:

1. **Event framing.** A `redraw` notification carries *one* array of events, and
   each event is `[name, args, args, ...]` — repeated events of the same kind
   share the name and are followed by several argument tuples (`grid_line` does
   exactly this). The payload is `event[1]` (or each of `event.slice(1)`), not
   `event[1..n]` flattened. Getting this wrong yields a `kind` that is the whole
   event array and an empty message text.
2. **Messages are a list, not a line.** `msg_show` appends; `replace_last`
   replaces only the most recent entry; `msg_clear` empties the list. Rendering
   just the latest `msg_show` loses everything before it, so
   `:lua for i=1,8 do print("line "..i) end` shows only the final
   "Press ENTER or type command to continue" instead of the eight lines above it.

`return_prompt` arrives as a normal `msg_show` whose content already contains
"Press ENTER or type command to continue", so the prompt text is Nvim's, not ours.
`cmdline_show`'s `pos` is a **byte** offset into the cmdline text, converted to
code points before drawing the caret.

## Quitting, and why the buffer needs a name

`:wq` on an unnamed buffer fails in Neovim (`E32: No file name`), and that is the
correct behaviour to reproduce. For `:wq` to mean what users expect, the document
must be a *named* buffer, so the app opens a file: `PHEDIT_FILE`, else the first
CLI argument, else a scratch document in Electron's `userData` directory.

A subtle bug worth recording: spawning `nvim --embed <file>` loads the file, but
the backend then ran `:enew` (needed only for the *unloaded* buffer you get with no
file argument), which silently discarded the file and its name. `enew` is now
conditional on there being no file.

Quit is driven by the engine, not by a key map: `VimLeavePre` notifies us and the
child process exit handler quits the app, so `:q`, `:wq`, `:qa` and `:q!` all end
the app exactly when Neovim ends. `:q` with unsaved changes still refuses with
`E37: No write since last change`, and that error lands in the message area.

## What the buffer-engine approach does and does not give you

Free, because Nvim owns the buffer: modes, operators and motions, counts, macros,
registers, undo/redo (a proper tree), marks, `:%s`, ex commands, `:e`/`:w`,
search, and any plugin you configure.

Not free: soft wrap, scrolling, caret style, selection highlighting, syntax colours
(all ours/Nvim's grid), the statusline (we draw our own mode/buffer row), popupmenu
/ completion UI, diagnostics, folds, virtual text, and mouse selection. The cmdline
and message area *are* covered, via `ext_cmdline`/`ext_messages` (above).
Those are exactly what architecture B (`ext_linegrid`) provides — the UI protocol
sends `grid_line` runs (`[text, hl_id, repeat]`), a `hl_attr_define` table mapping
ids to RGB attributes plus `hl_group_set` names (`Normal`, `Comment`, `Visual`, …),
`grid_scroll` for cheap scrolling, `grid_cursor_goto`, `mode_info_set`, `flush`
frame boundaries. Our renderer already draws per-glyph coloured quads, so a cell
grid is a natural fit if/when we go that way.

## What is wired up in this repo

- `NVIM=1 npm start` (`npm run nvim`) starts the engine; without it the built-in
  editor is used, so the app has no hard dependency on Neovim being installed.
- `src/main/main.js` spawns Nvim, forwards renderer input, and pushes `nvim:lines` /
  `nvim:state` to the window; `src/preload/preload.js` exposes a six-method bridge.
- `src/renderer/renderer.js` has two interchangeable text sources: the local `Editor` and
  `NvimSource` (same `lines`/`row`/`col`/`scroll` interface). The renderer keeps
  ownership of wrap, scroll, caret placement and quality; the caret is a thin bar
  in insert-like modes and a terminal-style block otherwise.
- The bottom two rows belong to the engine: the cmdline (or the message area,
  which grows upward over the text like Vim's) and a status row with
  `MODE + buffer` on the left and pending keys on the right.
- Mouse clicks are translated into `nvim_win_set_cursor` (code points → byte
  offsets first).
- Grid size (columns/rows) follows the window via `nvim_ui_try_resize`, so nvim's
  idea of the window matches what is drawn.
- `npm test` drives the real app with synthetic key events and asserts the drawn
  frame as text (`test/engine/`, see `docs/testing.md`); `npm run test:editor`
  does the same for the built-in editor.
- A command typed on the cmdline and the same command sent through
  `nvim_exec_lua` produce *different* `msg_show` events: the typed one sends
  `msg_clear` first and `replace_last=false`, the RPC one sends
  `replace_last=true`. Assertions about the message area must type the command.

## Configuration used

```
nvim --embed --clean -n
```

`-n` (no swapfile), `--clean` (no user config, shada or user runtime dirs, but
builtin plugins load) keep startup at ~13 ms
and avoid the user's plugins changing behaviour underneath the app. Drop them if you
want the user's real configuration; then also expect startup to be 10-100x slower
and to need UI callbacks for plugin prompts.

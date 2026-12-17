# Customisation: user config, plugins, and keys

Two questions this answers:

1. Today phedit runs Neovim with **no configuration**. Later, will a user's own
   `init.lua`, options, mappings and plugins work against the embedded engine?
2. Will the only keybindings be Neovim's?

Short answers: yes, once the UI implements the surfaces those configs draw
through (the grid milestone is the prerequisite), and **yes** for editing keys -
with a deliberately small set of app-level shortcuts on top, outside Neovim's
namespace.

## Where we are

```
nvim --embed --clean -n <file>
```

* `--clean`: no `init.lua`/`init.vim`, no shada, no user `'runtimepath'` entries -
  but the **builtin plugins load** (netrw, matchit), which is what a fresh
  Neovim install is. (`-u NONE -i NONE` was the old default; it also turns
  plugins off, so `:e .` and `:Explore` did nothing.)
* `-n`: no swap files.
* Appended by the wiring: `syntax on`, `filetype plugin indent on`, `:set title`
  (so the window title is Neovim's own), and the Tokyo Night Storm highlight set
  when no colorscheme is set - including the markdown groups tokyonight uses
  (teal heading delimiters, magenta H1, blue `Title`), because a stock instance
  links them to groups that draw differently.

**Bold is not drawn by default.** Bold text uses the regular face, matching a
terminal with `font-style-bold = false`; Monofur's bold is very heavy and the
difference is glaring side by side. `PHEDIT_BOLD=1` switches to the real bold
face. Italic is unaffected, and bold+italic draws italic while bold is off.
* `--embed`: does **not** disable config in general; it only pauses startup until
  a UI attaches. Startup is ~13 ms measured (`docs/nvim-rpc.md`).

This is deliberate: deterministic startup, deterministic tests, and no plugin can
block the engine before the app has drawn anything.

## What "enable the user's config" requires

`--embed` loads `init.lua` and plugins exactly like any Neovim, so the engine
side already works. The UI side is what has to catch up, because configs and
plugins *draw*:

| Config/plugin uses | Needs from the UI | Status |
| --- | --- | --- |
| options, mappings, `colorscheme`, `termguicolors`, syntax | cell grid + highlight attributes | milestone 7, phases 1-3 |
| statusline, `'number'`, `~`, cmdline, messages, `-- INSERT --` | grid (Neovim draws them itself) | milestone 7, phase 2 |
| completion menu (`nvim-cmp`, `omnifunc`) | `ext_popupmenu` | milestone 7+ |
| splits, popups, `telescope`, `fzf-lua`, `noice`, diagnostics floats | `ext_multigrid` (`win_pos`, `win_float_pos`, per-grid cells) | milestone 7+ |
| `:terminal`, LSP virtual text, folds, `'signcolumn'` | grid (already cells) | milestone 7, phase 5 |
| `:confirm`, `input()`, `vim.ui.input` | grid cmdline; Neovim handles the prompt in the last row | milestone 7, phase 2 |
| `vim.ui.select` (LSP rename, code actions) | a UI plugin, which needs floats | after multigrid |
| progress/diagnostics messaging, hit-enter prompts | grid messages | milestone 7, phase 2 |

Failure modes to design for, not discover:

* **A slow or broken config must not hang the app.** Attach the UI first (already
  done), keep a startup timeout (e.g. 3 s to first `flush`), and fall back to
  `-u NONE` with a visible message instead of a blank window. This is the same
  rule as `nvim:start` rejecting on a failed spawn: never wait forever.
* **Startup latency budget.** A plugin-heavy config will take 100-500 ms; that is
  the user's choice, but it must be *measured* and reported, not silently
  mistaken for phedit being slow. Add a startup measurement to the perf tier
  (`nvim_get_api_info` -> first flush) with and without a fixture config.
* **Determinism in tests.** The suite keeps `-u NONE`. Config support gets its own
  spec that runs a fixture `init.lua` (option + mapping + colorscheme + a
  plugin-free float) and asserts the drawn result.

## Keybindings policy

**Editing keys: only Neovim's.** Every keydown goes to `nvim_input`, so
`vim.keymap.set`, `noremap`, `langmap`, `'insertmode'`, macros and plugin
mappings behave exactly as in Neovim. Nothing is interpreted locally.

App-level shortcuts are the exception and must stay out of Neovim's namespace:

| Shortcut | Why it exists | Should be |
| --- | --- | --- |
| Cmd/Ctrl `+` `-` `0` | font size / zoom | configurable, disable-able |
| Cmd/Ctrl `V` | paste (built-in editor path) | forwarded to Neovim as `"*p`/`"+p` once paste works |
| Cmd/Ctrl `C`/`X`/`A`/`Z`... | **currently swallowed** | forwarded (bug: only the two above should be app-level) |

Both defects are fixed:

* **Ctrl keys reach the engine.** `_onKeyDown` intercepts only the app modifier
  (Cmd) for font size; everything else becomes Nvim key notation (`<C-w>`,
  `<C-r>`, `<C-v>`, `<D-a>`). Six pendings turned into passing tests.
* **Mouse goes through Neovim.** `nvim_input_mouse` for press/drag/release and
  the wheel, so `'mouse'`, `'mousemodel'`, `'scroll'` and mappings are respected.
  `nvim_win_set_cursor` is gone from the input path.

After that, the answer is: yes, the only keybindings are Neovim's, except zoom.

## Milestone 8 (after the grid UI)

1. **Forward every key. (done)** Ctrl now belongs to Neovim and only the *app*
   modifier (Cmd) is intercepted, for font size. `_onKeyDown` no longer returns
   early on ctrl, and paste is a real bracketed paste (`nvim_paste`), not a local
   insert. Every pending that existed for this bug became a passing test:
   `<C-r>` redo, `<C-w>` in the cmdline, `<C-v>` blockwise visual, `<C-v><Tab>`
   literal insert, `<C-f>`/`<C-b>` paging, `CTRL-\ CTRL-N` out of a terminal,
   and multiline paste. `keys_spec` asserts Ctrl-= does *not* zoom while Cmd-=
   does.
2. **Mouse through Neovim.** `nvim_input_mouse` for click/drag/wheel; delete
   `nvim_win_set_cursor` from the input path. Acceptance: `'mouse'=`
   respected, `mousemodel=extend` selects, wheel scrolls by `'scroll'`.
3. **Config switch + safe mode.** `PHEDIT_NVIM_ARGS` (or a settings file) to drop
   `-u NONE`; UI-first attach; startup timeout with fallback and a visible
   message. Acceptance: a fixture `init.lua` with options, a mapping, a
   colorscheme and `set number` renders correctly; a config that sleeps 10 s
   still lets the app start and says why it fell back.
4. **Plugin surfaces.** `ext_popupmenu`, then `ext_multigrid` for floats/splits.
   Acceptance: the completion menu and a floating window (from a fixture plugin,
   no network) render with correct colours and geometry.
5. **Startup perf.** Measure config startup in the perf tier, separate from
   keystroke latency. Acceptance: numbers reported for `-u NONE` and for the
   fixture config, with a documented budget for the app's own share.

## Non-goals

* Shipping a default configuration or a plugin manager. phedit stays a renderer
  and a front end; the user's Neovim config is the user's.
* Intercepting keys for app features. If a shortcut cannot be expressed as a
  Neovim mapping, it should be a menu item or a setting, not a swallowed key.

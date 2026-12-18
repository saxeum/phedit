# Plan: a shared Neovim RPC/grid library for phedit and gryce

phedit and gryce are two Electron apps that embed the same Neovim over the same
msgpack-rpc protocol, decode the same `ext_linegrid` redraw stream, and draw it
with WebGL. The protocol layer and the cell model are written twice. This
document records the measurement of that duplication, the packaging decision,
and the one architectural fork that has to be settled before any grid code moves.

Status: proposed. Phase 1 (the RPC client) is ready to start. Phase 3 (the grid)
is blocked on a decision in "The fork" below.

The layout reorganise in phedit (`src/{main,preload,renderer}/`, commit a688e14)
was done so this could happen without a second reorganise; it is merged. This is
the plan that uses it.

## 1. What is actually duplicated

Measured, not assumed: neither repo shares a single byte-identical file. Only
four basenames collide (`atlas.js`, `grid.js`, `grid.test.js`, `main.js`) and
every one is a different module. The genuine overlap is the **protocol layer plus
the cell model** -- a few hundred lines -- not the renderer.

| Concern | phedit | gryce |
| --- | --- | --- |
| RPC client | `src/main/nvim-rpc.js` (127 L, CJS) | `src/main/nvim.js` (174 L, ESM) |
| ext codec | types 0/1/2, declining `encode` | types 0/1/2, non-declining `encode` |
| grid decode | `src/renderer/grid.js` (117 L) + `ui-events.js` (141 L) | `src/main/grid.js` (459 L) + `gridsession.js` (131 L) |
| grid tests | `test/unit/grid.test.js` (115 L) | `test/grid.test.js` (262 L) |
| rpc tests | `test/rpc/client.test.js` + `backend.test.js` (749 L, 41 tests) | `test/nvim.test.js`, `test/gridsession.test.js` |
| renderer | `text-renderer.js` (1071 L), flat grid | `gryce.js` (1781 L), sphere |

The renderer is **not** duplicated and is not a candidate. phedit's pixel
invariants (AGENTS rules 2-3) and gryce's spherical mapping pull in different
directions; sharing it would be a different, much larger project.

## 2. The two RPC clients

Same protocol, same concerns (framing, msgid correlation, notification demux,
process lifetime, the ext codec), different APIs. gryce's is a feature superset:

| | phedit `NvimRpc` | gryce `createClient` |
| --- | --- | --- |
| framing | `decodeMultiStream(proc.stdout)` | hand-rolled tail buffer + `Decoder.decodeMulti` |
| handles nvim -> us (type 0) | no | yes |
| notification handlers | one, overwrites | many |
| exit callbacks | no | yes |
| request API | `request(method, params[])` | `request(method, ...params)` |
| spawns the process | no (takes a proc) | yes |
| spawn args | `--embed --clean -n` | `--embed --headless -u NONE` |
| `close()` | kill | stdin end, SIGTERM, 8 s SIGKILL fallback |

Each has something the other wants: phedit's stream framing is cleaner, gryce's
lifecycle and request handling are fuller. The merged client is the union, about
200 lines, with `spawn` made optional so phedit can inject a fake child (its rpc
tests depend on that).

The API choice matters: phedit calls `request(method, [a, b, c])`, gryce calls
`request(method, a, b, c)`. Pick one and port the other's call sites -- both are
small and both have tests.

## 3. The two grid decoders

Not the same module at different stages; two designs. gryce's is a superset of
phedit's.

| | phedit `grid.js` | gryce `grid.js` |
| --- | --- | --- |
| grids | one | a set (`ext_multigrid`) |
| rows | dense arrays, fixed width | sparse `Map`s |
| cells | `{ text, hlId }` | `{ ch, hl, ...resolved attrs }` |
| scroll | moves rows | moves a rectangle |
| message grid | not modelled | yes (`msg_set_pos`, `msg_clear`) |
| window -> grid | n/a | `gridIdForWindow` |
| on resize | clears | preserves (trusts `grid_clear`) |

Both are pure: no DOM, no GL, no Electron (verified by grep). Either can run in
either process, which is what makes sharing possible at all -- and what forces
the fork in section 5.

## 4. Packaging

**A new repository, `saxeum/nvim-lib`.** Not a monorepo: phedit and gryce are
separate repos and moving one into the other's tree is a larger change than a
dependency. Both are `private` / `UNLICENSED`, so npm is out; consume it as a git
dependency pinned to a tag:

```
"nvim-lib": "github:saxeum/nvim-lib#v0.1.0"
```

**CommonJS, no build step, no bundler.** The apps' module systems differ --
phedit is `"type": "commonjs"`, gryce is `"type": "module"` -- and this was
tested rather than assumed. A CJS lib is consumable by both with no tooling:

```
ESM app:  import lib from "nvim-lib"                      -> works
ESM app:  createRequire(import.meta.url)("nvim-lib")      -> works
CJS app:  require("nvim-lib")                             -> works
```

So the module-format split between the apps, which looked like a blocker, is not
one. CJS keeps phedit's renderer on classic scripts and gryce's ESM main
importing via Node's interop.

### Why not just make everything ESM

Because "everything" is not available. Measured against Electron 39 in this repo
(the same version the app ships), not read off the docs:

| Capability | Result |
| --- | --- |
| ESM main process (`"type": "module"` + `.mjs`) | works |
| `<script type="module">` over `file://`, relative imports | works |
| ... the same, with the app's real CSP (`script-src 'self'`) | works |
| ESM preload with `sandbox: true` | **fails**: `Cannot use import statement outside a module` |
| ESM preload with `sandbox: false` | works |

The blocker is the preload, and the only workaround is turning off `sandbox:
true` -- the boundary AGENTS rule 5 keeps -- to gain module syntax. Not a trade
worth making. gryce is the test of "ESM like everything else" and it lands in the
same place: `"type": "module"` and a `<script type="module">` renderer, but a
**`src/preload/preload.cjs`** that is sandboxed and CommonJS. A migration here
would reproduce that shape, so it would not reach "ESM everywhere" either.

One correction that came out of measuring this: nine renderer modules claimed
"ES modules do not work over `file://`". They do; that clause has been removed.
Classic scripts are a defensible choice (no build step, `window.Phedit` shared
with the Node tests) but not the one that comment gave.

If phedit does move, it moves with this library, not before it: the lib is CJS
precisely so both apps can consume it, and converting phedit to ESM first would
make it the odd consumer of its own dependency.

## 5. Two correctness findings the merge must carry

Both were measured against a real Neovim (0.11.3, `--embed`), because both differ
from what one of the two repos currently does.

### 5a. The ext codec's `encode` must decline

gryce's codec is `encode: (v) => mpm.encode(v)`. That is harmless today because
gryce sends with the default codec, but the messagepack encoder offers **arrays
and maps** to every registered encoder before handling them, so passing this codec
to `encode()` wraps the whole request as an ext type:

```
request [0, 1, "nvim_get_current_buf", []]
  default codec    940001b4 6e76696d5f... 90        (array, correct)
  gryce's codec    c71900940001b4 6e...    90        -> {type:0, data:Buffer}
  declining encode 940001b4 6e76696d5f... 90        (array, correct)
```

A shared lib will pass its codec to `encode()`, so take phedit's declining
`encode: () => null`. (Numbers never reach the encoder's ext path, so a literal
`0` in a request is not the hazard; tables are.) The `decode` halves agree and are
correct: `decode(data)`, not a fixed-width read -- see `docs/learnings.md` 10b.

### 5b. `grid_resize` does not clear (gryce is right)

phedit's `grid.clear()`-on-resize is safe only because single-grid mode always
follows a resize with `grid_clear`. In multigrid the window grid is resized with
**no** clear:

```
single grid:  grid_resize [1,60,10] -> grid_clear [1] -> grid_line ...
multigrid:    grid_resize [1,60,10] -> grid_clear [1] -> grid_resize [2,60,8] -> grid_line ...
```

`grid_resize` changes dimensions and preserves cells; `grid_clear` is a separate
event Neovim sends when it means it. The shared decoder must take gryce's rule
(trust the events). phedit's 23 engine specs already cover the behaviour change,
which is a one-line deletion.

## 6. The fork: which process decodes the grid

The two apps decode the redraw stream in **opposite processes**:

* **phedit**: the main process forwards raw `redraw` patches over IPC
  (`nvim:grid`); the **renderer** decodes them (`ui-events.js` -> `grid.js`),
  because the renderer is classic scripts under `window.Phedit`.
* **gryce**: the **main process** decodes (`grid.js` + `gridsession.js`) and
  sends resolved cells (`ch`, `fg`, `bg`, ...) to the renderer over IPC.

A single shared grid module can only be *used* by both if they agree on where it
runs. Three options:

* **(A) Both decode in main.** Unifies architecture and lib. But phedit then
  serialises resolved cells (with attributes) instead of raw patches per `flush`
  -- more bytes per frame, on the app whose keystroke latency is a gated product
  metric (AGENTS rule 6, p50 1.8 ms buffer echo). Not to be moved without
  measuring first.
* **(B) The lib ships dual-mode.** phedit uses it from the renderer, gryce from
  main. No architecture change; costs a little elegance. phedit's renderer
  modules already do exactly this (`window.Phedit` + `module.exports`), so it is
  a known pattern here.
* **(C) Share only the RPC client.** Leave each grid where it is. Smallest
  change; the grid stays duplicated by design.

Recommendation: **(B) for the client now** (it is process-agnostic either way) and
**(B) or (C) for the grid, to be decided before phase 3**. (A) is only worth it
with a latency measurement in hand.

## 7. Phases

1. **`nvim-lib`, RPC client only. DONE.** <https://github.com/saxeum/nvim-lib>,
   at `v0.1.2` after the phase-2 fixes below. The merged client (spawn-or-inject,
   all three message types, multi-handler notify, `callFunction`, exit callbacks,
   `close()` with SIGKILL fallback) plus
   the ext codec with the declining `encode` from 5a. phedit's 23 client tests
   moved over 1:1 and a real-nvim suite (13 cases) was added; that suite found a
   bug present in neither original client -- `close()` left the client accepting
   requests until the child really exited, so a request issued after `close()`
   hung on a dead pipe. State is now two flags (`closed`, `settled`).
2. **Both apps switch to it. DONE.** phedit: `src/main/nvim-rpc.js` and
   `test/rpc/client.test.js` deleted, `nvim-backend.js` uses
   `createClient({ proc })`, merged in phedit#10 and phedit#11 (v0.1.2). gryce:
   `src/main/nvim.js` deleted, its 72 request call sites converted to the array
   form (checked: no call with more than two top-level arguments remains),
   merged in gryce#26. Both suites are at their pre-port numbers
   (phedit: 23/23 engine specs; gryce: 283 tests, 281 pass, the one failure
   pre-existing and unrelated).

   The port found a real bug in the shared client, caught by gryce's own test:
   the lib delivered `onExit` and resolved `close()` on **stdout stream end**,
   which happens before the process is reaped. `close()` therefore returned while
   the child was alive, and `onExit` reported `code: null` instead of the real
   exit code -- gryce uses that code to tell an ordinary SIGTERM shutdown from a
   crash, so every exit was mislabelled. Fixed in v0.1.2 by separating
   `transportClosed()` (pipe done) from `finish()` (process gone); both orderings
   are pinned in the lib's fake-child suite. Worth keeping in mind for phase 3:
   the shared code is exercised by two apps' tests, and that is what found this.
3. **The grid, per the section 6 decision.** If (B): move gryce's `grid.js`,
   add phedit's `set_title` / `hl_group_set` / highlight cases and its
   `{ text, hlId }` shape behind an adapter, make it dual-mode, and both consume
   it. The `grid_resize` rule from 5b lands with it.

## 7a. git dependencies need `allow-git`

Not in the plan, and worth knowing before assuming a git tag "just works".
**npm 11+ refuses git dependencies by default**, so on the local npm (12.2.3)
`"nvim-lib": "github:saxeum/nvim-lib#v0.1.0"` fails out of the box:

```
npm error code EALLOWGIT
npm error Fetching packages of type "git" have been disabled
```

phedit carries a one-line `.npmrc`, `allow-git=all`, which fixes npm 11+ and is
harmless on npm 10.

CI is **not** affected, and the reason is worth recording because the lockfile is
misleading. It records the dependency as
`git+ssh://git@github.com/saxeum/nvim-lib.git#<sha>`, which reads as though a
runner would need an SSH key. It does not. npm resolves a `github:` shorthand to
an HTTPS tarball at `codeload.github.com` and **never invokes `git` at all** --
proven by running `npm ci` with `git` replaced on `PATH` by a shim that always
exits 1: the install succeeds (npm 10).

| npm | without `.npmrc` | with `allow-git=all` |
| --- | --- | --- |
| 10 (CI, Node 22) | installs (HTTPS codeload, no git) | installs |
| 12 (local) | `EALLOWGIT` | installs |

So the `.npmrc` is for local development, not for CI. Verified from clean
directories with an isolated `HOME` and npm cache, on both versions.

## 8. Open questions

1. **Which grid option -- (A), (B) or (C)?** This is the only thing blocking
   phase 3, and the wrong choice is expensive to undo.
2. **The repo name.** `nvim-lib` is descriptive of what it now is (RPC + grid);
   the earlier phrase "webgl-nvim library" named the renderer, which this is not.
3. **Versioning.** A tag per release, or track a branch? A tag keeps each app's
   upgrade a deliberate act.

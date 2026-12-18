# Learnings

Everything below cost time to find, was verified against a real Neovim rather
than guessed, and is now enforced by a test or written into a plan. Read this
before touching the engine, the renderer or the test harness.

## Verify in Neovim first

1. `:terminal` leaves you in **Terminal-Normal (`nt`)**, not Terminal-Job. `i`
   enters `t`. Neovim's own `test/functional/terminal/buffer_spec.lua` says so.
   A "slow terminal" report turned out to be a missing `i` plus the throttle
   below, not phedit.
2. `:w {file}` writes a copy but does **not** rename the buffer and does **not**
   clear `'modified'`. `:saveas` does both. Both were asserted wrongly at first.
3. `-n` leaves `'swapfile'` at its default; it only stops swap files being
   written. `-i NONE` *does* show up in `'shadafile'`.
4. `:e` / `:e!` **detach** buffer callbacks (`on_detach` fires), then fire
   `BufReadPost`/`BufEnter` for the same buffer. Code that only re-attaches when
   the buffer *changes* silently loses every later edit.
5. `nvim_win_set_cursor` clamps to the end of the line; a click past the end of a
   short line lands on the last character, not "past" it.

## Protocol facts that shaped the design

6. `--embed` without an attached UI **never consumes input**: `nvim_input` queues
   forever and blocking requests such as `nvim_get_mode` hang. Attach a UI
   before sending a key.
7. **Requests are deferred while a prefix key is pending.** `g`, `r`, `m`, `"`,
   a count and a text object all leave nvim inside its command loop, where
   `nvim_get_mode` and even `nvim_exec_lua` are not answered until the command
   completes. A per-keystroke oracle therefore cannot poll state; it races the
   read against a timeout and treats a pending key as "nothing changed yet".
   This is also why the app must never issue a request on the redraw path.
8. A command **typed on the cmdline** sends `msg_clear` then `msg_show` with
   `replace_last=false`; the same command through `nvim_exec_lua` sends
   `replace_last=true`. Message assertions must type the command.
9. Neovim throttles terminal **buffer** updates: `REFRESH_DELAY 10` in
   `terminal.c`, applied by `refresh_timer_cb`. A TUI pays the same 10 ms, so
   `:terminal` echo has a floor of roughly 6-13 ms. The renderer cannot draw a
   cell that nvim has not produced yet.
10. `grid_line` cells are `[text(, hl_id(, repeat))]`: an omitted `hl_id` means
    "same as the previous cell **in this call**", `repeat` repeats the cell, the
    right half of a double-width glyph is `''`, and a short array leaves the rest
    of the row untouched.
10b. API handles come back as msgpack **ext** types whose payload is itself a
    msgpack integer (`c7 03 01 cd 03 e8` for window 1000; type 0/1/2 =
    Buffer/Window/Tabpage in `nvim_get_api_info`). A client without an
    `ExtensionCodec` gets `ExtData`, so two calls for one window are not `===`,
    `Number(win)` is `NaN`, and a `win -> grid` Map misses -- that is what would
    break gryce's `gridIdForWindow`. Decoding the payload must be `decode(data)`,
    not a `DataView` 32-bit read: nvim uses two- and three-byte integer
    encodings, so the read itself throws. What a throw costs was measured, not
    guessed (the tempting guess -- a hung request -- is wrong): it propagates out
    of `decodeMultiStream`, `_readLoop`'s catch rejects **every** pending request
    and closes the channel, so the symptom is "everything stopped", loud and
    total, not one call that never answers.
    (Sending is the easy half: nvim accepts the integer handle directly, and the
    app never sends ext data.) The codec's `encode` declines (returns `null`)
    merely for symmetry; msgpack's encoder offers *arrays and maps* to every
    registered encoder first, so a throwing one would reject any request with a
    table in it -- but it offers *numbers* nowhere near the codec, so a literal
    `0` in a request is no hazard, and an unregistered ext type stays `ExtData`
    rather than silently becoming an integer.

## Latency: measure, attribute, then fix

11. A latency metric must measure the frame that **shows** the change, not the
    first frame after the key. The first version did the latter and reported a
    flat ~4 ms for everything, including a terminal that felt slow.
12. Measure **one key in flight at a time**. With pipelined typing an echo can be
    caused by the previous key, which makes per-key attribution meaningless.
    Split the sample into the engine leg (`keydown -> update arrives`) and the
    draw (`update -> painted`); that is what tells you which layer to fix.
13. Waiting for the next `requestAnimationFrame` to draw cost up to 16 ms.
    Painting as soon as an update arrives (`paintNow()`) took buffer echo from
    5.6 to 1.8 ms p50 and terminal echo from 12.6 to 5.9 ms. Draw on arrival;
    let rAF handle caret blinking.
14. Optimise only what the measurement implicates. I started coalescing the
    buffer-delta push path before attributing the terminal cost; it turned out
    the throttle and the rAF wait were the causes. That coalescing is now labelled
    transitional in `grid-ui.md` and will be deleted with the buffer path.
15. A full-screen frame (28 rows of text, ~4 000 cells) costs ~0.2-0.3 ms of CPU.
    Rendering is not the bottleneck; do not "optimise" the renderer to fix
    perceived input lag.

## Tests and harness

16. A test that cannot run twice is not a test: the first version reused
    `/tmp/phedit-nvimtest.txt` and failed 7 of 26 checks on the second run.
    Fresh engine, fresh document, per test.
17. Compare the *eventual* state, not a guessed delay. Every `await sleep(120)`
    is a flake waiting to happen.
17a. An `expect()` whose condition does not include the field under test matches
    the pre-action state and returns immediately. Three separate tests "failed"
    because the wait said `caret: {row}` while the assertion was about `col`.
17b. Synthetic mouse events need pacing. Press, drag and release in a single
    event-loop turn do not select in Neovim; it needs the press processed before
    the drag. Space them like a real drag (40 ms is plenty).
18. Input can leak across a `clear()`: a keystroke or click queued for the old
    engine could be handed to the new one, and a late push from a superseded
    engine could overwrite the fresh view. Gate every push on the engine
    generation and drain renderer->main IPC (a ping round trip) around the
    restart. The symptom was "the engine ignored a key" in an unrelated test.
19. Capture page-side errors in the harness. An exception inside a keydown
    handler silently drops the key and looks like an engine bug.
20. A pending test that never runs rots. `pending()` here runs the test and
    *fails if it passes*, so it is a real reminder. Validate retry logic with
    mutation: re-introducing the `new_last` delete count must fail the oracle
    twice, so retries cannot hide a real divergence.
21. A renderer test must keep the caret off the sampled row: a block caret is
    drawn as a filled cell with the glyph in the background colour, so sampling
    under it compares an inverted image and reports a max diff of 186.

## Rendering fidelity

21a. Declaring a `@font-face` does not load it. Canvas silently substitutes the
    regular face for `bold`/`italic` until `document.fonts.load('bold …')` has
    resolved, so an atlas built earlier looks fine but is not bold. Load every
    face at boot and assert `document.fonts.check` for each.
21b. `capturePage()` shows compositor ghosts: stale glyphs from earlier frames
    overlap the current text in screenshots, while `gl.readPixels` of the same
    frame is clean. Trust pixel reads; treat a ghost in a screenshot (or a
    golden) as a capture artefact before hunting a renderer bug.
22. The claim is literal and now tested: read the framebuffer back and compare
    it, pixel for pixel, with a plain 2D canvas drawing the same glyph at the
    same device size and pen position. It differs by **0** on every channel for
    `g a W e`. Anything that resamples, shifts or re-blends fails there.
23. Monofur's advance is exactly `0.5em`, so cells are fractional at many sizes.
    Four quarter-pixel phases plus snapping to whole pixels is what keeps the
    result identical to Chromium's rasteriser. A tile is an ink box plus one
    pixel of guard, never a scaled cell: `l` at 32 px is 14 px wide.
24. Palette-only pixels are a useful invariant: background exactly `#24283b`,
    full-coverage ink, antialiased values strictly between. It catches sRGB and
    blending mistakes that a "looks fine" screenshot cannot.

17c. A grid row is rstripped: `:set ` is read back as `:set`, and a trailing
    space typed on a shell prompt is invisible. Assert on visible content
    (`:set`), or observe something else that moves (the terminal caret).

## One atlas per face

26c. Each face (regular/bold/italic) has its **own atlas texture**, so a frame
    cannot bind one texture and draw every quad: UVs into the italic atlas
    sampled the regular one, and italic comments rendered as garbage glyphs.
    Draw one pass per face, binding that face's texture. The fingerprint is
    visible in pixels (max diff 255 on 100% of channels) and structural (glyphs
    landed in the regular batch even though their highlight was italic); the
    test now asserts the per-face batch counts.

## Constants and layout

26a. `src/renderer/constants.js` exports an explicit `api` object. Adding a constant to
    the module but not to that object gives `undefined` at the point of use; with
    arithmetic that becomes `NaN`, and `Math.max(1, NaN)` is `NaN`. Symptoms are
    silent: nvim keeps the old grid size, nothing throws. Check the export list
    first, and guard arithmetic with `|| 0`.
26b. Layout is cached, not recomputed per frame. A stale layout (a NaN row count,
    a missed size change) looks like "the feature does nothing" rather than a
    crash; expose the geometry in `snapshot().metrics` so a test can assert it.

## Startup-only protocol data

27. Highlight definitions and mode info are sent **once at startup**. Anything
    that resets the UI model (an engine restart, a reload) must carry them over,
    or the app draws in the default colour with no error anywhere. Text
    snapshots cannot see it because the cell ids are unchanged; sample pixels.
27b. `vim.fn.synID()` is not an oracle for "is syntax active": it returned 0 on a
    buffer whose cells clearly carried syntax highlights. The cells are the truth.

## Engine callbacks and coalescing

27a. A Lua error inside an nvim callback is **drawn by the screen you are wiring
    up**: a coalesced flush that read a buffer after a terminal job exited raised,
    and the terminal showed the Lua stack trace plus "Press ENTER", which looks
    like a terminal bug. Guard callbacks with `nvim_buf_is_valid` and `pcall`.
27b. Coalescing deltas per event-loop turn is safe if you merge the *union* of the
    changed ranges and read the current content once: the view transitions from
    the pre-turn state to the post-turn state. It took a terminal flood from 384
    line pushes to 4.

## Caret and runtime plugins

28c. `mode_info.attr_id` is the cursor's *own* attribute: the block is its
    `background` and the glyph its `foreground`. Inverted, terminal mode
    (TermCursor is `reverse`) painted a dark block on the dark background - a
    caret that was present in the snapshot and invisible on screen. Pixel reads
    are the only way to see that.
28d. `-u NONE` disables *plugins* as well as config, so the builtin plugins
    (netrw, matchit, ...) never load and `:Explore` does not exist. `--clean` is
    the argument that means "fresh install": no user config, shada or user
    runtime dirs, but builtin plugins loaded. Loading plugins by hand afterwards
    is not equivalent - `:e .` still did not browse, while `--clean` does. If you
    find yourself writing `runtime! plugin/**/*.vim`, you want `--clean`.
28e. `:e .` **does** open netrw - verified in a plain UI-attached `nvim --clean`
    (`:e .` -> filetype netrw, 36 lines; `:e /tmp` likewise) while the same nvim
    with `-u NONE` + hand-loaded plugins gave an empty buffer. So "no file
    navigator" was our launch arguments, and the fix was one flag, not a plugin
    of our own. Check the reference nvim's *arguments* before its behaviour.

## Rendering against a native terminal

29. Chromium's canvas text draws about **1.33x the outline area** of a glyph, at
    every size: Skia boosts the coverage mask. Measured against fontTools'
    AreaPen for `o`, `a` and `H` at 52 px: canvas 133.6/131.1/130.7%,
    FreeType 96.8/96.9/99.9% ([native-parity.md](native-parity.md)). No Chromium
    switch changes it (`--disable-lcd-text`, `--font-render-hinting=none`,
    `--force-color-profile=srgb`, `--disable-font-subpixel-positioning`), a gamma
    curve cannot undo it (74% of the ink is already at 1.0), and 2x supersampling
    only recovers to 115%. So "the framebuffer equals Chromium's rasterisation"
    is a pipeline regression test, not a fidelity claim: the terminal in the next
    window is drawing the outline, and we are drawing a third more ink.
29b. Geometry is worth more than weight. The same window (1505x1912 device px at
    52 px Monofur, cell 26) holds 23 rows and 50 columns in phedit against 36 and
    58 in Ghostty, because `LINE_HEIGHT_EM = 1.45` against the font's own 1.002 em
    and 1.75 em margins. Fixing two constants and one `titleBarStyle` changes more
    of the screen than any rasteriser work.
29d. Driving Ghostty from a script, verified: on macOS `ghostty` cannot be run as
    a terminal from the shell ("launching the terminal emulator from the CLI is
    not supported"), but `open -na Ghostty.app --args --config-default-files=false
    --font-size=22 --window-width=58 --window-height=36 --window-padding-x=0
    --window-decoration=none --command=/tmp/run.sh` does deliver every flag (the
    process command line shows them). Two traps: `window-width/height` are in
    *cells* and the app **restored five saved windows** from state, ignoring the
    requested geometry until `--window-save-state=never`; and `screencapture -l
    <id>` answers `could not create image from window` until the *harness process*
    holds Screen Recording permission. Window ids come from
    `CGWindowListCopyWindowInfo` (a 20-line Swift helper, no Accessibility
    permission needed) - listing works, capturing needs the permission. The `rex`
    CLI would drive panes more cleanly but is not installed here (`rex` not on
    `PATH`; the app is built on `swift-ghostty`, the same renderer).
29c. Measure the reference's *arguments*, then its pixels. The 22 px font size in
    Ghostty and the 52 px in phedit turned out to be the same em; comparing the
    screenshots without first solving `cellW = 0.5 em`, `x-height = 0.4375 em`
    (from `hhea` and `OS/2`) made a size difference look like a rendering one.

30. `ctx.drawImage` downscaling is an exact box filter **only at 2:1**. Measured on
    Monofur 'o' at 52 px: one 4:1 step gives 79% fully-opaque ink (and 90% at
    3:1), *harder* than 1:1's 73%, because the sampler aliases; chaining 2:1 steps
    converges on true coverage (67% at 2x, 61% at 4x, 60% at 8x, against
    FreeType's 63%). So supersample by a power of two and downscale in steps.
    With that, canvas text goes from 133.6% of the glyph outline to 99.8%, which
    is where a native rasteriser sits (FreeType 96.8%).
30b. Renderer metrics depend on the mode, and the mode is known *after*
    construction (the source is attached later). Setting `renderer.gridMode = ...`
    by hand left `lineH` at the editor's 1.45 em until the next surface change;
    a `setGridMode()` that invalidates `fontPx` is what makes the first frame
    correct. Any property that feeds `_syncSurface` needs the same treatment.
30c. `'title'` is off by default in Neovim, and the startup title is computed
    before any UI attaches, so a GUI gets `set_title ""` and nothing else. Running
    `vim.cmd('set title')` *after* the wiring makes Neovim send the current title
    ("README.md (~/dir) - Nvim"), which is the exact string a terminal window
    gets. Mirror it to `document.title` and Electron puts it in the title bar.

30d. `hl.resolve(id)` allocated a fresh object (14 fields plus a flag loop) for
    **every cell of every frame**. A full grid is ~6000 cells, so a frame spent
    1.15 ms of its 1.49 ms building identical objects for a handful of ids.
    Caching per id, invalidated in `define`/`setDefaults`, took the frame to
    0.34 ms and keystroke echo from p50 4.2 to 1.9 ms. Profile the per-cell path
    before optimising the GPU: the JSON's allocating accessor was the cost.
30e. A bigger viewport costs frames, linearly: 4247 cells -> 1.17 ms, 6165 cells
    -> 1.49 ms (both before the cache), so the perf gate now records the cell
    count and asserts the cost per 1000 cells. Otherwise a geometry change that
    renders *correctly* looks like a performance regression.

31. "The command line persists after Enter" is Neovim's behaviour, not ours.
    Verified in a real TUI (`tmux new-session -d ...`, `send-keys ':e README.md'
    Enter`, `capture-pane`): the last row still shows `:e README.md` afterwards,
    and the next screen update clears it. Stock Neovim emits **no** `grid_line`
    for that row on `<CR>` (only `grid_cursor_goto`, `mode_change`, ...), so a UI
    that renders cells faithfully shows it too. The setups where it looks
    cleared have `noice.nvim` or similar moving messages out of the grid.
    Check the TUI before "fixing" it.
31b. Bold is a *terminal configuration* difference, not a rendering one: this
    machine's Ghostty has `font-style-bold = false`, so its nvim draws bold text
    with the regular face and phedit's real Bold TTF looked "blown out" next to
    it. phedit now matches: bold off by default, `PHEDIT_BOLD=1` to opt in. The
    same class of difference covers `macos-titlebar-style` and colorschemes:
    compare like-for-like configs before calling it a bug.

32. Waiting for the mode is not waiting for the effect. Two CI flakes, one
    pattern: `waitFor(f => f.gridMode !== 'cmdline_normal')` matched the frame
    where Neovim had left the cmdline but the message row was still `:` (1 run in
    3), and `waitFor(f => f.gridMode === 'visual')` matched the frame from before
    `l` (count 1 instead of 2). Both are fixed by waiting for the *field being
    asserted* - the message row's text, the mode line's count - and 10
    consecutive runs then agreed with a real TUI (`tmux capture-pane` shows the
    executed command persisting in the message row).
32b. Electron in CI: the packaged `chrome-sandbox` is not root-owned, so it
    aborts with "The SUID sandbox helper binary was found, but is not configured
    correctly". `sudo chown root:root node_modules/electron/dist/chrome-sandbox &&
    sudo chmod 4755` is the fix; disabling the sandbox is the other option.
32c. Chromium's text boost is size-dependent: the same glyph is 99.8% of its
    outline at 52 px and 112% at 16 px (dpr 1, e.g. a GitHub macOS runner), even
    at 8x supersampling. A gate on glyph weight has to pin the rasterisation
    size, or it is measuring the display.

## Config, probes and messages

28. A second engine spawned into Electron right after a SIGKILLed one exited on
    its own with code 1 and no stderr (reproduced; the same sequence in Node is
    fine). Prefer one spawn: probe the configuration headless first.
28b. `:echomsg` executed through `nvim_command` does not redraw, and a displayed
    message is cleared by the next redraw (the renderer's UI attach/resize). To
    show a notice reliably, use `nvim_echo` once the UI has settled.

## Process

25. State the fate of transitional code the moment you write it (keep / delete in
    phase N). Otherwise an optimisation for the old architecture quietly becomes
    a permanent liability.
26. When a requirement is a product requirement (latency, fidelity), make it a
    measured gate with a recorded baseline, not a sentence in a README.

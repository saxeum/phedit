# Plan: a parity harness, and the items that close the gap

The goal: open the same file in phedit and in nvim inside Ghostty (or Rex, which
is Ghostty's renderer) and be able to say, from a test, how far apart they are,
in a way that gets monotonically better as the fixes land. Today that judgement
is a screenshot and a Python script in one afternoon ([native-parity.md](native-parity.md)).
This document turns it into a harness and a ranked fix list.

## What "indistinguishable" has to mean

Pixel equality with a terminal is not a reachable gate: the reference rasteriser
draws the font's outline and Chromium draws 33% more ink (measured, see below),
so two identical grids cannot be byte identical. So the gate is three levels,
each checkable:

| Gate | What it asserts | Tolerance |
| --- | --- | --- |
| **P1 grid** | same screen text per cell, same cell colours, same `cellW`, `lineH`, grid origin, `cols x rows` | exact (green: `parity_spec`) |
| **P2 weight** | per-glyph ink mass against the font outline; stem width; antialiased-pixel share; 10-90% edge width | ±5% / ±1 px / ±10 pp |
| **P3 look** | downscaled, luminance-only SSIM between the two captures | >= 0.99, judged per fixture |

P1 is what a user notices first (wrong leading, wrong wrapping, missing columns).
P2 is the "our text looks chunky" difference. P3 catches everything nobody
thought to measure, without demanding pixel equality.

## What already exists, and where the numbers come from

* `test/render/glyph-area.json` - outline ink area per glyph from fontTools,
  keyed to the font's MD5. The native reference for weight.
* `render_spec` `pending` - asserts ink within 5% of the outline; fails today at
  `o: 133.6%`, so the gap is recorded and cannot rot.
* `__phedit.pixels(x, y, w, h)` - reads the framebuffer, exact and without
  compositor ghosts. This is the phedit capture, already in the test harness.
* `__phedit.instances()` - `cellW`, `lineH`, `dpr`, `marginX`, `marginY`.
* `src/main/theme.js` `THEME_LUA` - the exact highlight set both sides must run.
* `docs/native-parity.md` - the measured starting point:

        ------------------------------------------------ phedit   Ghostty
        cell        26 x 75 device px @52 px font          26 x 52
        grid in 1505x1912 device px                       50 x 23   58 x 36
        ink mass per x-height glyph                       254.0     187.7
        ink vs the font outline                           122%      90%
        fully opaque ink pixels                           74.3%     55.7%
        stem width (median)                                 4 px     3 px
        10-90% edge transition                              1 px     2 px

## Architecture

One harness, `tools/parity.js`, with the reference side pluggable. Every driver
produces the same thing: a cropped PNG of the terminal grid at device pixel
ratio 2, plus the cell metrics it was drawn with.

    phedit side                          reference side (one of)
    -----------                          ----------------------
    Electron, ZOOM pinned,      <---->   coretext   Swift + CoreText rasteriser (default)
    window pinned to cols x rows         ghostty    real Ghostty window, captured
    __phedit.pixels() readback           file:...   a screenshot someone captured
            |                                    |
            +----------- Align: cell metrics ----+
                        Compare: P1, P2, P3
                        Report: test/parity/out/report.json + *.png

### Why three reference drivers

Feasibility was tested before writing this plan:

* **`coretext`** - a small Swift tool that lays out the same cells with CoreText
  at 52 px, fills the same backgrounds and underlines, and writes a PNG. No GUI,
  no permissions, runs in CI on a macOS runner. It is the rasteriser Ghostty
  uses, so it is the *mechanism* under the reference, and the only driver that can
  be automated today. This should be the default.
* **`ghostty`** - the real thing. Verified: `open -na Ghostty.app --args ...`
  delivers flags (`--config-default-files=false`, `--font-family`, `--font-size`,
  `--window-width/height`, `--window-padding-x/y`, `--window-decoration=none`,
  `--command=/tmp/run-nvim.sh`, `--quit-after-last-window-closed=true`) and the
  process command line shows them. Two problems found:
  - Ghostty restored **five saved windows** from state instead of our requested
    geometry, so the driver must pass `--window-save-state=never` and check the
    captured window's bounds before comparing.
  - `screencapture -l <window-id>` failed with `could not create image from
    window`: window capture needs the **Screen Recording** permission for the
    process that runs the harness. Without it the driver reports "skipped:
    permission" (the existing tier-gating pattern), it does not fail the suite.
  Window ids come from `CGWindowListCopyWindowInfo` through a 20-line Swift
  helper (no Accessibility permission needed for listing).
* **`file:<png>`** - bring your own capture. This is how the first comparison was
  done: a macOS screenshot of both windows. The harness aligns it by finding the
  cell pitch with autocorrelation and the grid origin from the first ink row, so
  a plain screenshot is usable evidence. This makes the harness useful today,
  before any driver work is done.

**Rex.** The `rex` CLI is not installed in this environment (`rex` is not on
`PATH`; `/Applications/Rex.app` exists and is built on `swift-ghostty`, i.e. the
same renderer). If it is installed later (`rex whoami --json`, then
`rex __internal skill`), a `rex` driver would be the nicest way to place a pane at
a known size and re-capture it, and its session layer avoids the window-state
problem above. It does not remove the Screen Recording requirement for pixels,
so `coretext` stays the CI default either way. Leave a `PARITY_DRIVER=rex` slot
in the code now, implement it when the CLI exists.

### Determinism

Every comparison runs under a pinned state, on both sides:

* the same file (`test/fixtures/parity/cells.txt`, a torture fixture covering
  ASCII, box drawing, Nerd icons, CJK and emoji, bold/italic/bold+italic,
  underline/undercurl/strikethrough, all 16 ANSI colours as backgrounds, a tab,
  trailing spaces, `Visual` selection, `CursorLine`, the statusline and a
  cmdline), and it fits in 58 x 34 cells (58 * 26 by 34 * 52 device px = 754x884
  CSS, plus a title bar, which fits a 949-point screen) so nothing scrolls;
* `nvim --clean -n -c 'luafile theme.lua'` where `theme.lua` is written from the
  exported `THEME_LUA`, so the reference runs the same highlight set the app runs;
* `font-size` pinned so the em is 52 device px on both sides (Ghostty:
  `--font-size=22`; phedit: `ZOOM=1.625`, which makes `fontPx = round(16*2*1.625)
  = 52`);
* phedit's window pinned to the exact pixel size of `cols * cellW` by
  `rows * lineH` (needs a new `PHEDIT_WINDOW=<WxH>` knob in `src/main/main.js`; today the
  size is hardcoded to 1100x760);
* no compositor in the phedit path (`gl.readPixels`), and `window-decoration=none`
  plus zero padding on the Ghostty path, so the grid origin is the image origin.

## P1: the geometry contract, no pixels needed

This part can land first and is most of the visible gap. A new
`test/engine/specs/parity_spec.js` asserts the *contract*, derived from the font
and the window, rather than hardcoded magic:

    cellW  == advance            (Monofur: 0.5 em)
    lineH  == round(ascent + descent)          (1.002 em, today 1.45 em)
    marginX == 0, marginY == 0                 (today 1.75 em / 2.2 em)
    cols   == floor(windowWidth / cellW)       (today 7 fewer)
    rows   == floor(windowHeight / lineH)      (today 13 fewer)

and then compares `cols x rows` and every cell's text and colour against a
reference `nvim --clean` attached to the same `COLS`/`LINES` over RPC (the oracle
pattern already in `test/engine/specs/oracle_spec.js`). That last part is the
strong one: it proves the two grids are the same *content*, which the current
suite never checks because it only ever looks at phedit's own grid.

Until the fixes land, these assertions go in as `pending`, so the harness reports
the gap instead of failing the build.

## P2/P3: the pixel comparison

`npm run parity` (default driver `coretext`):

1. render the fixture in phedit at the pinned size, read the framebuffer;
2. render the same cells through the reference driver;
3. align: assert `cellW`/`lineH` match by autocorrelation, otherwise stop with a
   P1 verdict instead of a meaningless pixel diff;
4. compare:
   * **P1**: per-cell background colour must match exactly (the grid is text, so
     read the cell matrix from phedit's snapshot rather than OCR);
   * **P2**: segment **by cell**, using the grid Neovim sent, not by connected
     components (heavier antialiasing merges glyphs, so pixel components are not
     a stable unit). Per cell compare ink mass against `glyph-area.json`, stem
     width, AA share and the 10-90% edge width; report distributions, not means;
   * **P3**: luminance SSIM at full resolution against a lightly blurred
     reference (sigma 0.6), which forgives coverage differences but keeps
     position, plus a phase check per row (cross-correlation peak within 0.25
     px). Downscaling before the SSIM would forgive exactly the defect that ink
     cannot see, see "What ink can and cannot see";
5. write `test/parity/out/{phedit,reference,diff}.png` and `report.json`, print a
   table like the one in native-parity.md.

Tiers, following the existing conventions:

| Command | Driver | Needs | Runs in CI |
| --- | --- | --- | --- |
| `npm run parity:geometry` | none (RPC oracle) | nothing | yes, everywhere |
| `npm run parity` | `coretext` | macOS + swiftc | macOS runner only |
| `PARITY_DRIVER=ghostty npm run parity` | real Ghostty | Screen Recording permission | no, manual |
| `PARITY_DRIVER=file:/tmp/shot.png npm run parity` | a screenshot | nothing | manual |

## What ink can and cannot see

Ink is the metric the weight gate is built on, so it is worth being explicit
about its limits, with measurements.

**What it is.** For each pixel, coverage `alpha = (L - L_bg) / (L_fg - L_bg)` from
Rec.709 luminance, clipped to 0..1; the glyph's ink is `sum(alpha)` over its box,
in square device pixels. The denominator is the glyph's designed area from
fontTools, `outline_em2 * fontPx^2`. The denominator is trustworthy: at 10x, where
antialiasing error is ~0.1%, rasterisation of `o/a/e/n/H` matches the signed
AreaPen area within 0.2-0.8%.

**Where it is solid.** The phedit/Ghostty ratio is 1.39-1.42 across alpha
thresholds from 0.05 to 0.5, so the cut-off is not what drives the number. It is
cheap, comparable across sessions and it found a real 35% difference at a glance.

**Where it is blind.**

* **It cannot localise.** 1.40x is equally consistent with wider stems, darker
  edges (gamma), a slightly larger glyph, a different face, or a broken
  rasteriser. Telling those apart needed the other three numbers (stem width,
  opaque share, AA share) and single-glyph rasterisation. A gate on ink alone
  would pass a "fix" that thinned the edges and fattened the stems.
* **It is blind to position, which is what sharpness is.** Measured: moving `o`
  by half a pixel changes ~150 pixel values by up to 0.9 alpha while the ink
  changes by 0.9% (`l`: 2.3%). A +-5% ink gate therefore accepts stems sitting
  half a pixel off the grid, i.e. crisp versus mushy text, which is exactly what
  the atlas' quarter-pixel phases exist to prevent.
* **It assumes one foreground and one background per pixel.** Over a
  syntax-highlighted line, summing luminance mixes colours, and "ink" becomes a
  hue-weighted quantity. It is only comparable because both palettes are byte
  identical; a terminal running a different colorscheme (the normal case) makes
  the number meaningless. The first attempt at this measurement, taken over
  multi-colour text, produced nonsense.
* **It assumes sRGB compositing.** For the same true coverage, blending in
  another space gives a different sRGB alpha (0.5 linear is about 0.73 in sRGB).
  So part of the 1.40 may be blend space rather than ink, which is why the gate
  is "match the reference's measured profile", not "reach 100% of the outline":
  the reference itself measures 90%.
* **It is physical, not perceptual.** Light text on a dark background optically
  spreads (irradiation), and macOS has always added stem darkening on purpose.
  A renderer faithful to the outline can look *thinner* than the terminal, so
  matching ink is a choice, not a law.
* **It is a mean.** 254 per glyph can be every glyph at +35%, or half at +70% and
  half at 0. Two measurement runs of the same image gave 254.0 and 241.6 with
  different component filters, so the aggregate also depends on how glyphs are
  segmented, which is why the harness segments by cell.
* **It cannot see wrongness that conserves mass**: a wrong glyph shape, the
  wrong face at a compensating weight, colour fringing, a clipped atlas tile, a
  double-drawn quad, a glyph on the wrong baseline. All of those keep `sum(alpha)`
  intact.

So ink is a weight diagnostic, one of four numbers that must move together, not a
fidelity gate.

## The fix list, in the order that buys the most parity

Each item names the gate it turns green and the expected number, so it is
obvious when it is done. Ordered by pixels-changed per unit of work.

| # | Fix | Where | Today -> target | Gate |
| --- | --- | --- | --- | --- |
| 1 | **done**: line height from the font metrics, `GRID_LEADING` 1.0, `LINE_HEIGHT_EM` kept for the built-in editor | `src/renderer/constants.js`, `src/renderer/text-renderer.js:_syncSurface` | 75 px -> 52 px, 23 -> 35 rows | `parity_spec`: `lineH == round(ascent+descent)` |
| 2 | **done**: margins in cells, default 0 (`GRID_MARGIN_X_CELLS`/`GRID_MARGIN_Y_CELLS`) | `src/renderer/constants.js`, `_computeGridLayout` | 50 cols -> 58, wrap parity | `parity_spec`: cols == `vim.o.columns` |
| 3 | **done**: native title bar, and the window title mirrors Neovim's `set_title` (`title` is enabled in the wiring, and each `set_title` event updates `document.title`) | `src/main/main.js`, `src/main/nvim-backend.js`, `src/renderer/ui-events.js`, `src/renderer/renderer.js` | no title -> Neovim's own title string | `parity_spec`: `document.title`, `win.getTitle()`, and it names the buffer |
| 4 | **done**: atlas tiles rasterised at `ss = 8` and box-downsampled in **2:1 steps**, quad blit still 1:1 | `src/renderer/atlas.js` | 133.6% of the outline -> 99.8% (single glyph), app aggregate 122% -> 90% | `render_spec` gates ink within 5% of the outline at the app's font size |
| 5 | Not needed as a separate step: the supersampling converged. Recorded here because a single 3:1 or 4:1 downscale is *not* a box filter (measured: 3:1 aliases to 90% opaque ink, 4:1 to 79%, against 60-63% for native), which is why the chain exists | `src/renderer/atlas.js` | - | - |
| 6 | Caret: it already follows `lineH` after (1); then make the block colour come from the `Cursor` attribute when Neovim sends one, so a themed cursor looks the same | `src/renderer/text-renderer.js` caret block | 26x75 -> 26x52, colour parity | P2: caret cell identical in size, colour relation identical |
| 7 | Cell backgrounds: paint every cell rect including trailing spaces, the pad after the last column, and the last row when it is the cmdline | `_renderGrid` background pass | full-width `StatusLine`, `Visual`, `CursorLine` bands | P1: per-cell background equality on the fixture |
| 8 | Underline family: underline/undercurl/strikethrough thickness and position from the cell metrics instead of a guessed fraction | `src/renderer/text-renderer.js` (`_pushBatchRect` uses) | 1 px line at the right offset | P2: the underline row's pixel profile |
| 9 | Bold+italic: no BoldItalic TTF exists in `src/renderer/fonts/`; make the currently documented "bold wins" fallback explicit in the fixture and assert what both sides do | `_faceOf`, `src/renderer/fonts/` | documented approximation, now measured | P2: ink mass within tolerance of whichever face the reference picks |
| 10 | Wide glyphs (CJK, emoji, Nerd icons): the grid says `doublewidth`; assert the ink lands in two cells and the atlas tile is not clipped | `src/renderer/grid.js` cell model, atlas | correct cell coverage | P1 cells, P2 ink |

After 1-3 the screens will have the same grid, the same wrapping and the same
number of rows, which is most of "looks identical". 4-5 are the only items that
need new rendering machinery, and 4 is a contained change.

## Work breakdown

1. **Geometry contract** (`parity_spec`, `PHEDIT_WINDOW`, pending assertions,
   the RPC reference grid). No rendering change. Commit on its own: it makes the
   gap visible in `npm test`.
2. **Fixes 1-3** (leading, margins, title). Expect P1 green, and the
   `native-parity.md` numbers to be reproduced by the harness rather than by hand.
3. **`coretext` driver + `tools/parity.js`** (`npm run parity`), P2/P3 report,
   artifacts. Assert against the *current* build so the report starts red with
   known numbers.
4. **Fix 4** (2x supersampled atlas), measured by the report from step 3; then
   decide on 5 with numbers in hand.
5. **`ghostty` and `file:` drivers** behind the permission gate, plus a manual
   capture documented in `docs/testing.md`.
6. **Fixes 6-10**, each with a fixture row that exercises it.

## Risks and how to settle them

* **Screen Recording permission** blocks automated Ghostty capture (verified
  here: `could not create image from window`). Mitigation: `coretext` is the
  default driver, `file:` accepts a screenshot, and the Ghostty driver skips with
  a reason instead of failing.
* **Ghostty window state** restored five windows from a previous session and
  ignored the requested cell size (verified). Mitigation: `--window-save-state=never`,
  and assert the captured window's bounds equal `cols*cellW x rows*lineH` before
  comparing anything.
* **Rex CLI not installed** (verified: not on `PATH`). Mitigation: leave the driver
  slot; the reference renderer is the same `swift-ghostty` code, so `coretext`
  covers the mechanism.
* **Colour management.** Window captures are colour-managed (P3 vs sRGB); the
  framebuffer is not. Mitigation: compare *per-cell* colours from the model (P1)
  and use luminance-only SSIM for P3, never raw RGB distance on captures.
* **Integer cell metrics only.** Both sides need an integer advance and line
  height, or the alignment drifts. The harness asserts integral `cellW`/`lineH`
  and refuses to compare otherwise; fractional zoom levels are out of scope.
* **Ghostty's own gamma.** Ghostty's shader applies its own correction on top of
  CoreText coverage, so `coretext` will not match Ghostty exactly either. The
  P2 tolerances are set from what Ghostty actually measured (90% of the outline),
  not from theory, and the `ghostty` driver is what re-calibrates them.

## Definition of done

`npm run parity` on the fixture prints all three gates green, `npm test` carries
the geometry contract as real assertions (no pendings left in `render_spec`'s
native-parity block), and `docs/native-parity.md`'s tables are generated by
`report.json` rather than typed by hand.

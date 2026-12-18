# Native parity: phedit next to `nvim` in Ghostty

A screenshot of the same README open twice, phedit on the left and Neovim in
Ghostty on the right, is the best reference we have for "does this look like a
terminal". This document measures that screenshot, separates what is ours from
what the engine does, and lists what to change.

Everything below is measured, not estimated. The numbers come from the PNG
(3022x1912, both windows captured at device pixel ratio 2), from a framebuffer
readback of phedit itself, and from the font file.

**Short version.** Two things are already at parity: the colours (byte
identical) and the text content (Neovim owns it). Three things are not:

1. Leading: phedit draws lines 44% further apart than the font asks for, so the
   same window holds 23 rows where the terminal holds 36.
2. Margins: 3.5 cells of horizontal padding and 1.5 rows of top padding, so the
   same window holds 50 columns where the terminal holds 58, and text wraps
   earlier. The top padding exists because the window uses an inset title bar.
3. Glyph weight: phedit's ink is 35% heavier per glyph than Ghostty's, at the
   same font, the same font file and the same size. That one is Chromium's text
   rasteriser, not our pipeline, and it is the only finding that is expensive to
   fix.

## What was compared

| | left (phedit) | right (Neovim in Ghostty) |
| --- | --- | --- |
| font | Monofur Nerd Font Mono | Monofur Nerd Font Mono |
| font file | `src/renderer/fonts/MonofurNerdFontMono-Regular.ttf` | `~/Library/Fonts/...` (same MD5) |
| font size | `fontPx = 52` device px (`zoom 1.6105`, dpr 2) | `font-size = 22` in Ghostty, 52 device px |
| cell | 26 x 75 device px | 26 x 52 device px |
| grid in this window (1505x1912) | 50 x 23 | 58 x 36 |
| colours | Tokyo Night Storm, `--clean` + our theme | the user's own colorscheme (also storm) |

The two halves are comparable because the *font* and the *size* are the same:
advance 0.5 em = 26 px in both, x-height 0.4375 em measured at 24 and 23 px
(the difference is antialiasing bleed, see below). The line height is the only
metric that differs.

To make sure the screenshot was not lying, phedit was re-run at the same zoom
(`ZOOM=1.6105`) and its framebuffer read back with `gl.readPixels`. The readback
reproduces the screenshot's left half to within measurement noise:

| metric | screenshot (left) | framebuffer readback |
| --- | --- | --- |
| ink mass per x-height glyph | 253.7 | 254.0 |
| full-coverage ink pixels | 73.5% | 74.3% |
| antialiased ink pixels (0.15-0.85) | 21.2% | 21.4% |
| stem width (median) | 4 px | 4 px |

So the numbers below are properties of the app, not of the capture.

## Finding 1: the leading is 1.45 em, the font asks for 1.00 em

`src/renderer/constants.js` sets `LINE_HEIGHT_EM = 1.45`, and `_syncSurface()` multiplies
the font size by it: `lineH = round(fontPx * 1.45)` = 75 px at 52 px.

The font's own metrics, from `hhea` (`ascent 1952`, `descent 452`, `lineGap 0`
per 2400 units), are 1.002 em = 52 px. That is what Ghostty uses, and it is
what every terminal emulator that trusts the font uses.

        phedit   lineH 75 px = 1.442 em   (75 / 52)
        ghostty  lineH 52 px = 1.000 em

Consequences, all visible in the screenshot:

* 23 rows instead of 36 in the same window: 36% fewer lines of text. Scrolling
  feels shorter and <C-d> moves less text than in the terminal.
* The gap between lines is visibly airy. In the screenshot, the baselines of
  "A minimal Electron app..." and "red with **WebGL 2** in" are 75 px apart,
  while the glyphs are only 52 px tall.
* The block caret is 26 x 75 instead of 26 x 52: a tall bar, not a cell.
* The extra leading is split above and below the glyphs: `baselineOffset =
  ascent + (lineH - ascent - descent) / 2`, so half of the 23 px surplus (11
  px) is added *above* every line, which is why the text block looks centered
  in each row rather than sitting on the row.

Nothing depends on 1.45. It is a text-box constant from the built-in editor
that survived into grid mode.

## Finding 2: margins of 3.5 cells, and a title bar to justify them

`MARGIN_X_EM = 1.75` and `MARGIN_Y_EM = 2.2` are applied in device pixels:
91 px left and right, 114 px at the top, so 7 columns and 1.5 rows of the grid
are spent on padding. Ghostty draws from the window edge: about 0-2 px.

        phedit   cols = floor((1505 - 2*91) / 26) = 50   rows = 23
        ghostty  cols = floor(1505 / 26)           = 58   rows = 36

That is why the same README wraps differently: the left pane breaks "rende|red",
the right pane fits "rendered with". It also means the two windows show
different parts of the file, which is the most visible difference in the
screenshot after the leading.

The top margin is not arbitrary: `src/main/main.js` creates the window with
`titleBarStyle: 'hiddenInset'` (line 231), so the traffic lights float over the
content and the text has to start below them. Ghostty instead has a real title
bar above the terminal, which is where its "nvim README.md" title comes from.

So parity here is a window-chrome decision, not just two constants:

* `titleBarStyle: 'default'` (or `'hidden'` plus our own bar) and a window title
  from the buffer name gives the native layout, and the top margin can go to 0
  or to a few pixels.
* The horizontal margin is pure loss in grid mode: Neovim already draws its own
  statusline, `~` filler and cmdline to the edges.

## Finding 3: glyphs are 35% heavier, and Chromium is the reason

Same font, same file (identical MD5), same size, same colours. Measured over
every x-height glyph in each half:

| metric | phedit | Ghostty | |
| --- | --- | --- | --- |
| ink mass per glyph | 254.0 | 187.7 | +35% |
| of the font's outline area (o,a,c,e,n = 208.1 px^2) | 122% | 90% | |
| fully opaque ink pixels | 74.3% | 55.7% | |
| antialiased ink pixels | 21.4% | 37.1% | |
| mean ink coverage | 0.859 | 0.737 | |
| vertical stem (median) | 4 px | 3 px | |
| glyph bbox width | 22.65 px | 21.99 px | |
| 10-90% edge transition | 1 px | 2 px | |

At a glance the left side is bolder: stems are a full device pixel wider, the
edges reach full opacity sooner, and the glyph bounding boxes are a pixel
larger. It is not a gamma-curve artefact either; the ink *area* is larger, which
a per-pixel curve cannot undo, because 74% of the ink pixels are already at
1.0.

Where it comes from, measured directly by rasterising single glyphs and
comparing the integrated alpha against the outline area computed by fontTools
(`test/render/glyph-area.json`):

| rasteriser | o | a | H |
| --- | --- | --- | --- |
| font outline (truth) | 199.6 px^2 | 249.1 | 246.5 |
| Chromium canvas 2D, 52 px | 133.6% | 131.1% | 130.7% |
| FreeType (PIL), 52 px | 96.8% | 96.9% | 99.9% |
| Ghostty, from the screenshot | ~90-100% | | |
| phedit framebuffer | 122% of the mean x-height glyph | | |

So a native rasteriser draws the outline; Chromium's canvas text draws a third
more ink, at any size. That is Skia's text contrast/gamma boost, applied when
it builds the glyph mask. It is not something our atlas or shader does: the
render-tier test that compares the framebuffer with Chromium's own rasterisation
reports **0 channel difference**, which means we reproduce Chromium exactly.

Four Chromium switches were tried and none of them changed the number:
`--disable-lcd-text`, `--font-render-hinting=none`, `--force-color-profile=srgb`
and `--disable-font-subpixel-positioning` all reported 133.6%.

Supersampling is the lever that works, because it averages the boosted subpixels
back towards geometry:

| `o` at 52 px, supersampled then box-downsampled | ink | of the outline |
| --- | --- | --- |
| 1x (today) | 266.7 | 133.6% |
| 2x | 230.0 | 115.3% |
| 3x | 217.6 | 109.0% |
| 4x | 213.9 | 107.1% |

A gamma on top of 2x only helps a little (109.4% at gamma 1.5): the leftover is
saturated pixels, not mid-tones. Getting to 100% needs coverage we control, i.e.
rasterising the outlines ourselves (a scanline filler over the glyph paths), or
accepting about 7-15% with 2x-4x supersampling.

This is the one place where "match the terminal" and "match Chromium" pull in
opposite directions, and our current render tests are pinned to the second. The
test suite now records the first as a `pending` in `render_spec`, so the gap
cannot be forgotten.

## Fix round 1: what changed (and what is left)

The three findings above were fixed in one pass; the numbers are from the
harness the plan describes, run by hand:

| metric | before | now | native reference |
| --- | --- | --- | --- |
| cell | 26 x 75 device px | 26 x 52 | 26 x 52 |
| grid in a 1508 px window | 50 x 23 | 58 x 35 | 58 x 36 |
| margins | 91 px x 114 px | 0 x 0 | ~0 |
| line height | 1.442 em (`LINE_HEIGHT_EM`) | 1.002 em (font metrics) | 1.002 em |
| window title | none, inset title bar | Neovim's `set_title` string | the same string |
| ink, app aggregate (one pipeline for both) | 254.0 | 188.0 | Ghostty 172.2 |
| fully opaque ink | 73.5% | 61.3% | Ghostty 55.7%, FreeType 62.9% |
| antialiased ink | 21.2% | 32.3% | Ghostty 37.1%, FreeType 28.1% |
| stem width | 4 px | 3 px | 3 px |
| single glyph vs outline (`o`, the gate) | 133.6% | 99.8% | FreeType 96.8% |

What the last row means: a glyph rasterised by the app is now within a few
percent of the ink the font's outline actually contains, which is what a native
rasteriser deposits. `render_spec` gates it at 5% at the app's own font size,
and `parity_spec` gates the geometry.

The layout work paid for itself twice: the grid is 63% larger in cells (the
terminal's line height), and the frame got **4.4x cheaper** anyway, because
resolving a highlight per cell per frame was allocating an object 6165 times a
frame. Caching it took the frame from 1.49 to 0.34 ms and keystroke echo from
p50 4.2 to 1.9 ms (`test/perf/baseline.json`).

Against the Ghostty half of the original screenshot, ink-mask aligned (the
reference sits at +82, +4 within its window) the remaining difference is:

| | full resolution |
| --- | --- |
| mean channel difference | 5.2% of full scale |
| pixels within 8 levels | 86.8% |
| SSIM (luminance) | 0.74 |

Most of that is antialiasing on glyph edges plus the caret cell and the
statusline row (a full-resolution SSIM between two different rasterisers is
harsh by construction: a half-pixel shift alone tanks it). The aggregate
"188 against Ghostty's 172" is partly the multi-colour normalisation described
in
[parity-harness.md](parity-harness.md#what-ink-can-and-cannot-see) (the Ghostty
half mixes grey comments into a measurement that assumes one foreground colour),
so the single-glyph row is the trustworthy one.

After that comparison: bold is off by default (the terminal in the reference
had `font-style-bold = false`, so a real Bold TTF was the most obvious remaining
difference), the title bar is dark (`nativeTheme.themeSource = 'dark'`; a light
bar above a dark grid was the one jarring rectangle), and the markdown groups
match tokyonight-storm (teal heading delimiters, magenta H1, blue `Title`). The
executed command staying in the message row after `<CR>` is Neovim's own
behaviour, verified in a real TUI (learnings 31).

Still open, from the harness plan: underline thickness and position, wide glyph
coverage, bold+italic (no BoldItalic TTF is bundled), and the cell-aligned
SSIM gate that would replace the hand alignment above.

## What is already at parity

Worth recording, because it is most of the screen:

* **Colours.** Background `#24283b` (`37,40,58`) and foreground `#c0caf5`
  (luminance 203.1) are byte identical in both halves. Syntax groups match:
  comment grey italic, string green, keyword purple, the statusline band, the
  ruler.
* **Text content.** Neovim owns the grid: statusline text, `<C-g>` style ruler
  (`14,11  Top`), wrapping, `~` filler, the cmdline row, messages, the
  `-- TERMINAL --` line. The screenshot's difference in path
  (`~/soper/phedit/README.md` vs `README.md`) is only how the file was opened.
* **Cursor behaviour.** Both draw a block caret over the character
  (`1,1` over the `#` on the right, `14,11` after `npm install` on the left).
* **Syntax colours under italics and bold.** The markdown emphasis renders in
  both, including the bold `**WebGL 2**`.

## Recommendations, in order

1. **Line height from font metrics.** `lineH = round((ascent + descent) *
   leading)` with `leading = 1.0` by default, and `LINE_HEIGHT_EM` kept as an
   option for the built-in editor. Acceptance: at 52 px, `lineH === 52`; at
   `1505x1912`, `rows === 36` (same as the reference nvim); a `line-height`
   unit test covers a 1.15 setting.
2. **Margins in cells, not ems, defaulting to 0.** A terminal with padding is a
   preference, not a default. Acceptance: at `1505x1912`, `cols === 58` and the
   same README wraps on the same words as the reference.
3. **Native window chrome.** `titleBarStyle: 'default'` (drops the reason for
   the 2.2 em top margin) and a window title from the buffer name, so the
   titlebar reads `README.md` like Ghostty's `nvim README.md`. Acceptance: a
   spec reads `win.getTitle()` after opening a file.
4. **Glyph weight.** Start with 2x supersampled atlas tiles (115%, and a much
   better quarter-pixel phase table), then decide whether to go to an exact
   coverage rasteriser. Cost: 4x atlas area, so expect more atlas resets at
   large sizes; keystroke latency must not move (it is measured independently).
   Acceptance: the new `pending` in `render_spec` (ink within 5% of the outline
   area) is promoted and passes; the canvas-equality test stays as a regression
   test for the pipeline.
5. **Caret.** Nothing to do: it is drawn as one cell, so it follows (1).

Everything in 1-3 is a handful of constants plus one `BrowserWindow` option, and
it is worth doing first: it changes 13 rows and 8 columns of what the user sees,
which is more than the weight difference.

## How to reproduce

```bash
# phedit's own numbers at the zoom in the screenshot
ZOOM=1.6105 npm start          # then read __textRenderer.cellW/lineH/marginX.. in devtools

# the ink-mass experiment (Chromium canvas vs the font outline)
npm run test:lint              # tests/render/glyph-area.json is recorded truth
node --version && python3 -m pip install fonttools
python3 tools/measure-glyphs.py

# the reference rasteriser, for the same glyph at the same size
python3 - <<'PY'
from PIL import Image, ImageDraw, ImageFont
import numpy as np
font = ImageFont.truetype("src/renderer/fonts/MonofurNerdFontMono-Regular.ttf", 52)
img = Image.new("L", (120, 120), 0)
ImageDraw.Draw(img).text((30, 70), "o", font=font, fill=255, anchor="ls")
print("free type ink:", np.asarray(img).sum() / 255)   # 193.3 of the 199.6 outline
PY
```

## Caveats

* The screenshot is a lossless PNG but a *window server* capture: colours can be
  colour-managed and rounded by a unit in P3, and phedit's half cannot be
  compared pixel-for-pixel with our framebuffer readback for that reason. The
  aggregate glyph statistics were used instead, and they agree to ~1%.
* The two halves show different parts of the file (different wrap width, and the
  right one is at line 1 while the left is at line 14), so only aggregate
  measurements are used, never per-line diffs.
* The right half runs the user's own Neovim configuration, phedit runs
  `--clean` plus our theme. Their colours happen to agree because the user's
  colorscheme is also Tokyo Night Storm. A user with a different colorscheme
  will see different colours in the terminal, and that is a configuration
  question, not a rendering one.

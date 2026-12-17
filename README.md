# phedit

A minimal Electron app that renders text with **WebGL 2** in **Monofur Nerd Font
Mono**, using the **Tokyo Night Storm** palette (`#24283b` background, `#c0caf5`
foreground).

```bash
npm install
npm start
```

## Controls

| Keys | Action |
| --- | --- |
| `Cmd/Ctrl` `+` / `-` | font size |
| `Cmd/Ctrl` `0` | reset to 16 px |

## How the quality is achieved

The naive way to draw text in WebGL is to bake a glyph atlas once and then
scale quads, which always resamples: letters get soft and spacing drifts. This
app does the opposite — it treats the GPU as a compositor for text that was
rasterised at the exact size and position it appears on screen:

1. **Native glyph rasterisation.** Glyphs are drawn with Chromium's own font
   engine (Skia) into a small offscreen canvas, at the *device* pixel size.
   The GPU never invents pixels: what you see is Chromium's rasteriser output,
   the same one the DOM would produce. The app forces grayscale antialiasing
   (`--disable-lcd-text`) so the canvas alpha channel is pure coverage.
2. **Device-resolution atlas.** Every glyph tile is uploaded into one 2048x2048
   RGBA8 atlas with a shelf packer. Tiles are cropped to their true ink
   bounding box plus one pixel of guard band, so nothing clips and neighbouring
   tiles cannot bleed in.
3. **Subpixel positioning, no resampling.** A monospace cell is rarely a whole
   number of device pixels (Monofur's advance is exactly `0.5em`, so a 17 px
   font has an 8.5 px cell). Each glyph is cached in up to four quarter-pixel
   phases and painted at the phase matching its true pen position. Columns keep
   an even advance, and every glyph is still rasterised once, in place.
4. **1:1 texel mapping.** Quads are snapped to whole device pixels, the atlas
   is sampled with `NEAREST`, and the interpolated UVs land exactly on texel
   centres. The final image contains the rasteriser's pixels verbatim.
5. **Correct compositing.** The fragment shader premultiplies by coverage and
   blends with `ONE, ONE_MINUS_SRC_ALPHA` in sRGB space, which is what
   Chromium's compositor does for DOM text. Blending is visually identical to
   the reference renderer, including for thin stems and single-pixel AA edges.
6. **No MSAA, no sRGB conversion, no scaling.** The WebGL context is created
   with `antialias: false` and an sRGB colour profile is forced, so nothing
   blurs or shifts the finished pixels.
7. **DPI aware.** The backing store, font size and atlas are rebuilt when
   `devicePixelRatio` changes, so moving the window between a Retina and a
   non-Retina display stays sharp.

Trade-off: the atlas is tied to one font size (that is what makes it sharp).
Changing the size discards it and re-rasterises lazily; a document with many
thousands of distinct glyphs at many sizes would want an LRU instead.

## Layout model

Text is laid out on a character grid: advance from the font itself
(`measureText('M')`), line height `1.45em`, baselines snapped to whole device
pixels, one quad per glyph. Grapheme iteration is by code point, so Nerd Font
icons in the supplementary private use area (e.g. `U+F0219`) occupy exactly one
cell instead of being split into lone surrogates.

## Files

| Path | Purpose |
| --- | --- |
| `main.js` | window, colour profile / LCD-text switches, menu |
| `renderer.js` | glyph atlas, layout, WebGL 2 instanced renderer |
| `index.html` | `@font-face` for the bundled TTF, canvas |
| `fonts/` | Monofur Nerd Font Mono (regular, bold, italic) |
| `tools/zoom.js` | crop + nearest-neighbour upscale a screenshot, for pixel inspection |
| `tools/cmap.js` | dump the font's cmap / check codepoint coverage |
| `tools/shotpage.js` | screenshot an arbitrary HTML page |

Dev knobs: `DEBUG=1 npm start` forwards renderer console output and prints font
metrics; `SHOT=/tmp/x.png npm start` renders, captures a screenshot and quits.
`ZOOM=0.75` overrides the starting font size.

## Changing the content or palette

- Text: `CONTENT` in `renderer.js`.
- Palette: `BG` / `FG` at the top of `renderer.js` (also `backgroundColor` in
  `main.js` and `index.html`, so the window does not flash white on launch).
- Typeface: drop a TTF into `fonts/`, then update the `@font-face` in
  `index.html` and `FONT_FAMILY` in `renderer.js`.

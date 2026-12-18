'use strict';

// Dual-mode module: `require()` in Node (unit tests), `window.Phedit.layout` in
// the renderer. The renderer is loaded as classic scripts (no build step, and
// ES modules do not work over file://), so each module is an IIFE that exports
// to a namespace. Load order lives in index.html. See docs/testing.md.
//
// Layout maths: soft wrap, caret <-> visual line mapping, scrolling. No DOM, no
// GPU and no renderer state, so every function here is unit testable. The
// renderer supplies cells per glyph (`spanOf`) because that needs font metrics.

(function () {
  const IS_NODE = typeof module === 'object' && module.exports;
  const deps = IS_NODE
    ? { constants: require('./constants') }
    : window.Phedit;
  const { MARGIN_X_EM, MARGIN_Y_EM } = deps.constants;

  /**
   * Soft-wrap buffer lines into visual lines and derive the view geometry.
   *
   * @param {string[]} lines buffer text
   * @param {{width:number, height:number, cellW:number, lineH:number,
   *          fontPx:number, baselineOffset:number}} opts
   *   width/height are device pixels of the canvas
   * @returns {{segs:Array, maxCols:number, marginX:number, marginY:number,
   *            lineH:number, baselineOffset:number, visibleRows:number,
   *            firstBaseline:number, totalCodePoints:number, maxScroll:number}}
   */
  function computeLayout(lines, opts) {
    const { width, height, cellW, lineH, fontPx, baselineOffset } = opts;

    const marginX = Math.round(fontPx * MARGIN_X_EM);
    const marginY = Math.round(fontPx * MARGIN_Y_EM);
    const maxCols = Math.max(1, Math.floor((width - marginX * 2) / cellW));

    const segs = [];
    let totalCodePoints = 0;
    for (let row = 0; row < lines.length; row++) {
      const cps = Array.from(lines[row]);
      totalCodePoints += cps.length;
      if (cps.length === 0) {
        segs.push({ row, from: 0, to: 0, cps: [] });
        continue;
      }
      let from = 0;
      while (from < cps.length) {
        if (cps.length - from <= maxCols) {
          segs.push({ row, from, to: cps.length, cps: cps.slice(from) });
          break;
        }
        // Break at the last space/tab inside the line, else hard break.
        let cut = from + maxCols;
        for (let i = from + maxCols - 1; i > from; i--) {
          if (cps[i] === ' ' || cps[i] === '\t') { cut = i + 1; break; }
        }
        segs.push({ row, from, to: cut, cps: cps.slice(from, cut) });
        from = cut;
      }
    }

    // Only rows whose whole line box fits are shown, so nothing is clipped and
    // the caret can never be drawn past the bottom edge.
    const firstBaseline = marginY + baselineOffset;
    const visibleRows = Math.max(1, Math.floor((height - marginY * 2) / lineH));

    return {
      segs, maxCols, marginX, marginY, lineH, baselineOffset,
      visibleRows, firstBaseline, totalCodePoints,
      maxScroll: Math.max(0, segs.length - visibleRows),
    };
  }

  function clampScroll(scroll, layout) {
    return Math.min(Math.max(0, scroll), layout.maxScroll);
  }

  /**
   * Visual line holding a buffer position.
   * @returns {{vrow:number, vcol:number}} vcol is a code-point offset in the seg
   */
  function visualPos(segs, row, col) {
    let found = -1;
    let lastOfRow = -1;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (s.row !== row) continue;
      lastOfRow = i;
      if (found < 0 && col < s.to) found = i;
      if (s.to === s.from && col === s.from && found < 0) found = i;
    }
    if (found < 0) found = lastOfRow < 0 ? 0 : lastOfRow;
    return { vrow: found, vcol: col - segs[found].from };
  }

  /** Inverse of visualPos: buffer position for a visual position. */
  function setVisual(segs, vrow, vcol) {
    const i = Math.min(Math.max(0, vrow), segs.length - 1);
    const s = segs[i];
    return {
      row: s.row,
      col: s.from + Math.min(Math.max(0, vcol), s.to - s.from),
    };
  }

  /** Smallest scroll offset that keeps the caret inside the visible band. */
  function scrollToCursor(segs, visibleRows, scroll, row, col) {
    const { vrow } = visualPos(segs, row, col);
    const maxScroll = Math.max(0, segs.length - visibleRows);
    let next = scroll;
    if (vrow < next) next = vrow;
    if (vrow >= next + visibleRows) next = vrow - visibleRows + 1;
    return Math.min(Math.max(0, next), maxScroll);
  }

  /** Visual column (in cells) of code-point index `col` inside `seg`. */
  function columnOf(spanOf, seg, col) {
    const n = Math.min(Math.max(col - seg.from, 0), seg.cps.length);
    let cells = 0;
    for (let i = 0; i < n; i++) cells += spanOf(seg.cps[i]);
    return cells;
  }

  /** Inverse of columnOf: code-point index under a visual column. */
  function codePointAt(spanOf, seg, cells) {
    if (cells <= 0) return seg.from;
    let acc = 0;
    for (let i = 0; i < seg.cps.length; i++) {
      const span = spanOf(seg.cps[i]);
      if (cells < acc + span) return seg.from + i;
      acc += span;
    }
    return seg.to;
  }

  /** Cells occupied by a list of code points (wide characters count double). */
  function cellsOf(spanOf, cps) {
    let cells = 0;
    for (const ch of cps) cells += spanOf(ch);
    return cells;
  }

  const api = {
    computeLayout, clampScroll, visualPos, setVisual, scrollToCursor,
    columnOf, codePointAt, cellsOf,
  };
  if (IS_NODE) module.exports = api;
  else (window.Phedit = window.Phedit || {}).layout = api;
})();

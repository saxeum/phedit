'use strict';

// Layout maths: soft wrap, caret <-> visual line mapping, scrolling, and
// cell columns. This is the code that maps "buffer position" to "what is drawn",
// so it is where wrap and caret bugs live (the clipped wrapped line was one).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  computeLayout, clampScroll, visualPos, setVisual, scrollToCursor,
  columnOf, codePointAt, cellsOf,
} = require('../../src/renderer/layout');

// 16 px font: marginX = 28, marginY = 35, cellW = 8, lineH = 23.
const opts = (over = {}) => ({
  width: 200, height: 400, cellW: 8, lineH: 23, fontPx: 16, baselineOffset: 15,
  ...over,
});
const segText = (seg) => seg.cps.join('');

// A monospace font: everything is one cell except CJK, which is two.
const spanOf = (ch) => (/[\u4e00-\u9fff]/.test(ch) ? 2 : 1);

test('geometry follows the font metrics', () => {
  const layout = computeLayout(['x'], opts());
  assert.equal(layout.marginX, Math.round(16 * 1.75));
  assert.equal(layout.marginY, Math.round(16 * 2.2));
  assert.equal(layout.maxCols, Math.floor((200 - layout.marginX * 2) / 8));
  assert.equal(layout.visibleRows, Math.floor((400 - layout.marginY * 2) / 23));
  assert.equal(layout.firstBaseline, layout.marginY + layout.baselineOffset);
});

test('visibleRows never goes below one', () => {
  assert.equal(computeLayout(['x'], opts({ height: 10 })).visibleRows, 1);
});

test('a short line is one segment', () => {
  const layout = computeLayout(['hello'], opts());
  assert.equal(layout.segs.length, 1);
  assert.deepEqual([layout.segs[0].from, layout.segs[0].to], [0, 5]);
  assert.equal(layout.totalCodePoints, 5);
});

test('empty lines produce one empty segment each', () => {
  const layout = computeLayout(['', 'x', ''], opts());
  assert.equal(layout.segs.length, 3);
  assert.deepEqual(layout.segs.map((s) => [s.row, s.from, s.to]), [[0, 0, 0], [1, 0, 1], [2, 0, 0]]);
});

test('long lines wrap at spaces, keeping the space on the earlier segment', () => {
  // maxCols is 18, so this wraps after "the quick brown " etc.
  const line = 'the quick brown fox jumps over the lazy dog';
  const { segs, maxCols } = computeLayout([line], opts());
  assert.ok(segs.length > 1, 'wrapped');
  for (const seg of segs) {
    assert.ok(segText(seg).length <= maxCols, 'never wider than the grid');
  }
  for (const seg of segs.slice(0, -1)) {
    assert.equal(segText(seg).endsWith(' '), true, 'break after a space');
  }
  assert.equal(segs.map(segText).join(''), line, 'nothing lost or duplicated');
  const offsets = [];
  let at = 0;
  for (const seg of segs) { offsets.push(at); at += seg.cps.length; }
  assert.deepEqual(segs.map((s) => s.from), offsets, 'from is the code-point offset');
});

test('unbreakable text hard-breaks at the column limit', () => {
  const { segs, maxCols } = computeLayout(['x'.repeat(45)], opts());
  for (const seg of segs) assert.ok(segText(seg).length <= maxCols);
  assert.equal(segs[0].cps.length, maxCols);
  assert.equal(segs.map(segText).join(''), 'x'.repeat(45));
});

test('leading whitespace is preserved and does not shift the break', () => {
  const line = '    indented text that is long enough to wrap here';
  const { segs } = computeLayout([line], opts());
  assert.equal(segText(segs[0]).startsWith('    indented'), true);
  assert.equal(segs.map(segText).join(''), line);
});

test('totalCodePoints counts code points, not UTF-16 units', () => {
  const layout = computeLayout(['\u{f0219}a'], opts());
  assert.equal(layout.totalCodePoints, 2);
});

test('clampScroll keeps scroll inside the buffer', () => {
  const layout = computeLayout(Array.from({ length: 10 }, (_, i) => `l${i}`), opts({ height: 120 }));
  assert.equal(clampScroll(-5, layout), 0);
  assert.equal(clampScroll(999, layout), layout.maxScroll);
  assert.equal(clampScroll(3, layout), 3);
});

// --- caret <-> visual line ------------------------------------------------

// maxCols = floor((100 - 56) / 4) = 11, so this line wraps once.
const narrow = () => computeLayout(['abcdefghijklmnop'], opts({ width: 100, cellW: 4 }));

test('visualPos finds the segment holding the caret', () => {
  const segs = computeLayout(['short', 'another line'], opts()).segs;
  assert.deepEqual(visualPos(segs, 1, 3), { vrow: 1, vcol: 3 });
  assert.deepEqual(visualPos(segs, 0, 0), { vrow: 0, vcol: 0 });
});

test('visualPos puts the end of a wrapped line on the last segment', () => {
  // Regression: the caret at the end of a wrapped line was drawn on the row
  // above, so the line under the caret looked clipped.
  const { segs } = narrow();
  assert.equal(segs.length, 2);
  assert.deepEqual(visualPos(segs, 0, 10), { vrow: 0, vcol: 10 }, 'still on row 1');
  assert.deepEqual(visualPos(segs, 0, 11), { vrow: 1, vcol: 0 }, 'first cell of row 2');
  assert.deepEqual(visualPos(segs, 0, 16), { vrow: 1, vcol: 5 }, 'end of the line');
});

test('visualPos and setVisual round-trip through the buffer position', () => {
  const { segs } = narrow();
  for (let col = 0; col <= 16; col++) {
    const visual = visualPos(segs, 0, col);
    assert.deepEqual(setVisual(segs, visual.vrow, visual.vcol), { row: 0, col },
      `col ${col} -> vrow ${visual.vrow} vcol ${visual.vcol}`);
  }
});

test('setVisual clamps out-of-range visual positions', () => {
  const { segs } = computeLayout(['ab', 'cd'], opts());
  assert.deepEqual(setVisual(segs, -3, -3), { row: 0, col: 0 });
  assert.deepEqual(setVisual(segs, 99, 99), { row: 1, col: 2 });
});

test('scrollToCursor keeps the caret inside the visible band', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
  const layout = computeLayout(lines, opts({ height: 200 }));
  const visible = layout.visibleRows;

  const down = scrollToCursor(layout.segs, visible, 0, 99, 0);
  assert.ok(down > 0, 'scrolled down');
  assert.ok(99 - down < visible, 'caret row is visible');
  assert.equal(down, 100 - visible, 'scrolls as little as possible');

  const up = scrollToCursor(layout.segs, visible, 80, 0, 0);
  assert.equal(up, 0, 'scrolls back up to the caret');
});

test('scrollToCursor never scrolls past the end', () => {
  const layout = computeLayout(['a', 'b'], opts());
  assert.equal(scrollToCursor(layout.segs, layout.visibleRows, 999, 1, 0), layout.maxScroll);
});

// --- cells ----------------------------------------------------------------

const seg = (text) => ({ row: 0, from: 0, to: Array.from(text).length, cps: Array.from(text) });

test('cellsOf counts wide characters as two cells', () => {
  assert.equal(cellsOf(spanOf, Array.from('abc')), 3);
  assert.equal(cellsOf(spanOf, Array.from('日本語')), 6);
  assert.equal(cellsOf(spanOf, Array.from('a日b')), 4);
});

test('columnOf converts a code point index into cells', () => {
  const s = seg('a日本語b');
  assert.equal(columnOf(spanOf, s, 0), 0);
  assert.equal(columnOf(spanOf, s, 1), 1);
  assert.equal(columnOf(spanOf, s, 2), 3);
  assert.equal(columnOf(spanOf, s, 4), 7);
  assert.equal(columnOf(spanOf, s, 99), 8, 'clamped to the segment');
});

test('codePointAt converts cells back into a code point index', () => {
  const s = seg('a日本語b');
  assert.equal(codePointAt(spanOf, s, 0), 0);
  assert.equal(codePointAt(spanOf, s, 1), 1, 'left half of a wide glyph');
  assert.equal(codePointAt(spanOf, s, 2), 1, 'right half belongs to the same char');
  assert.equal(codePointAt(spanOf, s, 3), 2);
  assert.equal(codePointAt(spanOf, s, 999), 5, 'past the end');
});

test('columnOf and codePointAt agree on the cell of each glyph start', () => {
  const s = seg('a日本語b');
  let cells = 0;
  for (let cp = 0; cp < s.cps.length; cp++) {
    assert.equal(columnOf(spanOf, s, cp), cells);
    assert.equal(codePointAt(spanOf, s, cells), cp);
    cells += spanOf(s.cps[cp]);
  }
  assert.equal(cells, 8);
});

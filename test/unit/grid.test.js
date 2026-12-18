'use strict';

// The grid model: `grid_line` batching rules, scrolling, clearing. The rule
// details come from `:h ui-grid-line` and are pinned here so the renderer can
// trust the model; the fixture-driven cases live in ui-events.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createGrid } = require('../../src/renderer/grid');

const grid = (w = 10, h = 3) => createGrid(w, h);
const texts = (g, r) => g.cells(r).map((c) => c.text).join('');

test('a new grid is blank, not undefined', () => {
  const g = grid(4, 2);
  assert.equal(g.width, 4);
  assert.equal(g.height, 2);
  assert.equal(g.rowText(0), '');
  assert.deepEqual(g.cells(0).map((c) => c.hlId), [0, 0, 0, 0]);
  assert.equal(g.rowText(99), '', 'out-of-range rows are empty, not a crash');
});

test('grid_line writes cells and inherits the previous highlight id', () => {
  const g = grid();
  // [text] with no hl_id inherits the previous cell's id (and 0 before any).
  g.line(0, 0, [['a'], ['b', 7], ['c']]);
  assert.equal(texts(g, 0).slice(0, 3), 'abc');
  assert.deepEqual(g.cells(0).slice(0, 3).map((c) => c.hlId), [0, 7, 7]);
});

test('repeat repeats the cell, including the first time', () => {
  const g = grid(8, 1);
  g.line(0, 2, [['x', 3, 4]]);
  assert.equal(texts(g, 0), '  xxxx  ', 'writes start at col_start and repeat');
  assert.deepEqual(g.cells(0).slice(2, 6).map((c) => c.hlId), [3, 3, 3, 3]);
});

test('the right half of a double-width glyph is an empty cell', () => {
  const g = grid(6, 1);
  g.line(0, 0, [['日', 1], ['', 1], ['x', 0]]);
  assert.equal(g.rowText(0), '日x');
  assert.equal(g.cells(0)[1].text, '', 'the continuation cell exists and draws nothing');
});

test('a short grid_line leaves the rest of the row untouched', () => {
  const g = grid(6, 1);
  g.line(0, 0, [['a', 0], ['b', 0], ['c', 0], ['d', 0]]);
  g.line(0, 1, [['X', 0]]);
  assert.equal(g.rowText(0), 'aXcd');
});

test('wrap is recorded per row and survives other writes', () => {
  const g = grid(4, 2);
  g.line(0, 0, [['a', 0]], true);
  g.line(0, 1, [['b', 0]]);
  assert.equal(g.wraps(0), true);
  assert.equal(g.wraps(1), false);
});

test('rowText trims trailing blanks, cells() does not', () => {
  const g = grid(6, 1);
  g.line(0, 0, [['h', 0], ['i', 0]]);
  assert.equal(g.rowText(0), 'hi');
  assert.equal(texts(g, 0), 'hi    ');
});

test('grid_scroll moves rows up and blanks what is uncovered', () => {
  const g = grid(3, 4);
  for (let r = 0; r < 4; r++) g.line(r, 0, [[String(r), 0]]);
  g.scroll(0, 4, 0, 3, 1, 0);
  assert.deepEqual([0, 1, 2, 3].map((r) => g.rowText(r)), ['1', '2', '3', '']);
});

test('grid_scroll moves rows down', () => {
  const g = grid(3, 4);
  for (let r = 0; r < 4; r++) g.line(r, 0, [[String(r), 0]]);
  g.scroll(0, 4, 0, 3, -2, 0);
  assert.deepEqual([0, 1, 2, 3].map((r) => g.rowText(r)), ['', '', '0', '1']);
});

test('grid_scroll only touches the given row range', () => {
  const g = grid(3, 4);
  for (let r = 0; r < 4; r++) g.line(r, 0, [[String(r), 0]]);
  g.scroll(1, 3, 0, 3, 1, 0);
  assert.deepEqual([0, 1, 2, 3].map((r) => g.rowText(r)), ['0', '2', '', '3']);
});

test('grid_scroll with columns shifts cells left and right', () => {
  const g = grid(6, 1);
  g.line(0, 0, [['a'], ['b'], ['c'], ['d']]);
  g.scroll(0, 1, 0, 6, 0, 2);
  assert.equal(texts(g, 0), 'cd    ');
  g.scroll(0, 1, 0, 6, 0, -2);
  assert.equal(texts(g, 0), '  cd  ');
});

test('clear blanks every cell but keeps the size', () => {
  const g = grid(4, 2);
  g.line(0, 0, [['x', 5, 4]]);
  g.clear();
  assert.equal(g.width, 4);
  assert.equal(g.height, 2);
  assert.equal(g.rowText(0), '');
  assert.deepEqual(g.cells(0).map((c) => c.hlId), [0, 0, 0, 0]);
});

test('resize reallocates and clears', () => {
  const g = grid(4, 2);
  g.line(0, 0, [['x', 5]]);
  g.resize(6, 3);
  assert.equal(g.height, 3);
  assert.equal(g.cells(0).length, 6);
  assert.equal(g.rowText(0), '');
});

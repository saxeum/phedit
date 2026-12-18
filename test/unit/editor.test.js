'use strict';

// The built-in editor: pure data, all positions in code points.
// Analogous to Neovim's test/functional/editor/ navigation specs, but tested
// directly instead of through a screen.

const test = require('node:test');
const assert = require('node:assert/strict');

const { Editor } = require('../../src/renderer/editor');

const make = (text = '') => {
  const ed = new Editor();
  if (text) ed.lines = text.split('\n');
  return ed;
};
const dump = (ed) => ({ lines: ed.lines, row: ed.row, col: ed.col });

test('starts as one empty line at the origin', () => {
  assert.deepEqual(dump(make()), { lines: [''], row: 0, col: 0 });
  assert.equal(make().isEmpty(), true);
});

test('insertText inserts at the caret and advances it', () => {
  const ed = make('ac');
  ed.col = 1;
  ed.insertText('b');
  assert.deepEqual(dump(ed), { lines: ['abc'], row: 0, col: 2 });
});

test('tabs expand to spaces on the way in', () => {
  const ed = make();
  ed.insertText('a\tb');
  assert.deepEqual(ed.lines, ['a    b']);
  assert.equal(ed.col, 6);
});

test('CRLF is normalised to a line break', () => {
  const ed = make();
  ed.insertText('one\r\ntwo');
  assert.deepEqual(ed.lines, ['one', 'two']);
  assert.deepEqual({ row: ed.row, col: ed.col }, { row: 1, col: 3 });
});

test('multi-line insert splits the current line around the caret', () => {
  const ed = make('ab');
  ed.col = 1;
  ed.insertText('X\nY');
  assert.deepEqual(ed.lines, ['aX', 'Yb']);
  assert.deepEqual({ row: ed.row, col: ed.col }, { row: 1, col: 1 });
});

test('backspace deletes backwards and joins at the start of a line', () => {
  const ed = make('ab');
  ed.col = 2;
  ed.backspace();
  assert.deepEqual(dump(ed), { lines: ['a'], row: 0, col: 1 });

  ed.lines = ['a', 'b'];
  ed.row = 1;
  ed.col = 0;
  ed.backspace();
  assert.deepEqual(dump(ed), { lines: ['ab'], row: 0, col: 1 });
});

test('deleteForward deletes forwards and joins at the end of a line', () => {
  const ed = make('abc');
  ed.deleteForward();
  assert.deepEqual(ed.lines, ['bc']);

  ed.lines = ['a', 'b'];
  ed.row = 0;
  ed.col = 1;
  ed.deleteForward();
  assert.deepEqual(ed.lines, ['ab']);
});

test('left and right cross line boundaries', () => {
  const ed = make('ab\ncd');
  ed.col = 0;
  ed.moveLeft();
  assert.deepEqual({ row: ed.row, col: ed.col }, { row: 0, col: 0 }, 'clamped at the start');

  ed.row = 0;
  ed.col = 2;
  ed.moveRight();
  assert.deepEqual({ row: ed.row, col: ed.col }, { row: 1, col: 0 }, 'right crosses down');
  ed.moveLeft();
  assert.deepEqual({ row: ed.row, col: ed.col }, { row: 0, col: 2 }, 'left crosses up');
});

test('positions count code points, not UTF-16 units', () => {
  // A nerd font icon is one code point but two UTF-16 units.
  const ed = make('\u{f0219}x');
  ed.moveToLineEnd();
  assert.equal(ed.col, 2, 'two code points');

  ed.col = 2;
  ed.backspace();
  assert.deepEqual(ed.lines, ['\u{f0219}'], 'one icon deleted, not half of a surrogate pair');
  assert.equal(ed.col, 1);
});

test('moveToLineStart and moveToLineEnd pin the column', () => {
  const ed = make('héllo');
  ed.moveToLineEnd();
  assert.equal(ed.col, 5);
  ed.moveToLineStart();
  assert.equal(ed.col, 0);
});

test('isEmpty only for a single empty line', () => {
  const ed = make();
  assert.equal(ed.isEmpty(), true);
  ed.insertText('x');
  assert.equal(ed.isEmpty(), false);
  ed.lines = ['', ''];
  ed.row = 0;
  ed.col = 0;
  assert.equal(ed.isEmpty(), false);
});

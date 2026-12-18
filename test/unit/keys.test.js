'use strict';

// DOM keydown -> Nvim key notation. Analogous to Neovim's test/unit/keycodes
// suite: the mapping is pure, so it is tested exhaustively here rather than
// through the app.

const test = require('node:test');
const assert = require('node:assert/strict');

const { toNvimKeys, SPECIAL_KEYS, MODE_LABELS } = require('../../src/renderer/keys');

// DOM modifiers are named *Key on the event.
const key = (k, mods = {}) => toNvimKeys({
  key: k,
  ctrlKey: Boolean(mods.ctrl),
  metaKey: Boolean(mods.meta),
  altKey: Boolean(mods.alt),
  shiftKey: Boolean(mods.shift),
});

test('printable keys pass through unmodified', () => {
  for (const ch of ['a', 'Z', '1', ' ', '.', ':', '/', 'é', '世', '\u{f0219}']) {
    assert.equal(key(ch), ch);
  }
});

test('special keys use Nvim key notation', () => {
  assert.equal(key('Enter'), '<CR>');
  assert.equal(key('Tab'), '<Tab>');
  assert.equal(key('Backspace'), '<BS>');
  assert.equal(key('Escape'), '<Esc>');
  assert.equal(key('Delete'), '<Del>');
  assert.equal(key('ArrowLeft'), '<Left>');
  assert.equal(key('ArrowUp'), '<Up>');
  assert.equal(key('PageDown'), '<PageDown>');
  const domKeys = ['Enter', 'Tab', 'Backspace', 'Escape', 'Delete', 'ArrowLeft',
    'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'Insert'];
  assert.deepEqual(Object.keys(SPECIAL_KEYS).sort(), domKeys.slice().sort(), 'every special key is mapped');
  for (const name of domKeys) assert.match(key(name), /^<[^>]+>$/, name);
});

test('modifiers are emitted in D, C, A order', () => {
  assert.equal(key('a', { ctrl: true }), '<C-a>');
  assert.equal(key('a', { meta: true }), '<D-a>');
  assert.equal(key('a', { alt: true }), '<A-a>');
  assert.equal(key('a', { ctrl: true, meta: true }), '<D-C-a>');
  assert.equal(key('ArrowLeft', { ctrl: true }), '<C-Left>');
});

test('shift is explicit for special keys, baked into e.key otherwise', () => {
  // Shift+Tab is a distinct key, so it needs the modifier.
  assert.equal(key('Tab', { shift: true }), '<S-Tab>');
  // Shift+a already arrives as 'A'; adding S- would be wrong.
  assert.equal(key('A', { shift: true }), 'A');
});

test('"<" is escaped so it cannot start a key sequence', () => {
  assert.equal(key('<'), '<lt>');
  assert.equal(key('<', { ctrl: true }), '<C-<lt>>');
});

test('anything that is not one code point yields null', () => {
  assert.equal(key('Dead'), null);
  assert.equal(key('Unidentified'), null);
  assert.equal(key('Shift'), null);
  assert.equal(key(''), null);
  assert.equal(key('abc'), null);
});

test('mode labels cover the modes the caret and status row care about', () => {
  assert.equal(MODE_LABELS.n, 'NORMAL');
  assert.equal(MODE_LABELS.i, 'INSERT');
  assert.equal(MODE_LABELS.R, 'REPLACE');
  assert.equal(MODE_LABELS.c, 'COMMAND');
  assert.equal(MODE_LABELS['\u0016'], 'V-BLOCK');
});

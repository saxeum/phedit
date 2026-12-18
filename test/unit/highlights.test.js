'use strict';

// The highlight table: `-1` means "use the default", `reverse` swaps, and a
// flag only matters when Neovim set it. Colours stay as Neovim's integers until
// the renderer converts them.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createHighlights, rgb } = require('../../src/renderer/highlights');

const hl = () => {
  const h = createHighlights();
  h.setDefaults(0xe0e0ea, 0x141414, 0xff0000);
  return h;
};

test('an unknown id resolves to the defaults', () => {
  const h = hl();
  const attrs = h.resolve(0);
  assert.equal(attrs.fg, 0xe0e0ea);
  assert.equal(attrs.bg, 0x141414);
  assert.equal(attrs.bold, false);
  assert.deepEqual(h.resolve(999), attrs, 'unknown ids are the defaults too');
});

test('-1 in an attribute means "use the default", not black', () => {
  const h = hl();
  h.define(5, { foreground: -1, background: 0x24283b });
  const attrs = h.resolve(5);
  assert.equal(attrs.fg, 0xe0e0ea, 'default foreground');
  assert.equal(attrs.bg, 0x24283b, 'the set background');
});

test('a defined foreground and background override the defaults', () => {
  const h = hl();
  h.define(3, { foreground: 0xc0caf5, background: 0x24283b });
  const attrs = h.resolve(3);
  assert.equal(attrs.fg, 0xc0caf5);
  assert.equal(attrs.bg, 0x24283b);
});

test('flags are read as booleans and as 1', () => {
  const h = hl();
  h.define(7, { bold: true, italic: 1, underline: false });
  const attrs = h.resolve(7);
  assert.equal(attrs.bold, true);
  assert.equal(attrs.italic, true);
  assert.equal(attrs.underline, false);
});

test('undercurl and the other underlines imply underline', () => {
  const h = hl();
  for (const flag of ['undercurl', 'underdouble', 'underdotted', 'underdashed']) {
    h.define(10, { [flag]: true });
    assert.equal(h.resolve(10).underline, true, flag);
    assert.equal(h.resolve(10)[flag], true, flag);
  }
});

test('reverse swaps foreground and background', () => {
  const h = hl();
  h.define(4, { reverse: true });
  const attrs = h.resolve(4);
  assert.equal(attrs.fg, 0x141414);
  assert.equal(attrs.bg, 0xe0e0ea);
});

test('reverse applies on top of a set pair', () => {
  const h = hl();
  h.define(4, { foreground: 0x111111, background: 0x222222, reverse: true });
  const attrs = h.resolve(4);
  assert.equal(attrs.fg, 0x222222);
  assert.equal(attrs.bg, 0x111111);
});

test('group ids are readable by name, and unknown names are Normal (0)', () => {
  const h = hl();
  h.group('LineNr', 18);
  h.group('StatusLine', 41);
  assert.equal(h.id('LineNr'), 18);
  assert.equal(h.id('StatusLine'), 41);
  assert.equal(h.id('NoSuchGroup'), 0);
  assert.equal(h.name(18), 'LineNr');
  assert.equal(h.name(999), '');
});

test('a group set later replaces the name for that id', () => {
  const h = hl();
  h.group('EndOfBuffer', 18);
  h.group('LineNr', 18);
  assert.equal(h.name(18), 'LineNr');
});

test('rgb converts Neovim integers, and -1 falls back', () => {
  // RGBA: the shader multiplies by alpha, so a missing alpha is a blank screen.
  assert.deepEqual(rgb(0xff8000).map((v) => Math.round(v * 255)), [255, 128, 0, 255]);
  assert.deepEqual(rgb(-1, [1, 2, 3]), [1, 2, 3, 1]);
  assert.deepEqual(rgb(undefined, [0.5, 0.5, 0.5]), [0.5, 0.5, 0.5, 1]);
});

test('defaults are reported without resolving a cell', () => {
  const h = hl();
  assert.deepEqual(h.defaults(), { fg: 0xe0e0ea, bg: 0x141414, sp: 0xff0000 });
});

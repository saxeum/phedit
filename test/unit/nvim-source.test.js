'use strict';

// The Neovim text source: byte <-> code point conversion, on_lines deltas, and
// the cmdline/message patches from ext_cmdline/ext_messages. These are the
// boundaries where the documented bugs lived, so they are tested directly.

const test = require('node:test');
const assert = require('node:assert/strict');

const { NvimSource } = require('../../src/renderer/nvim-source');

const fakeApi = () => {
  const calls = [];
  return {
    calls,
    input: (keys) => calls.push(['input', keys]),
    setCursor: (row, col) => calls.push(['setCursor', row, col]),
    resize: (cols, rows) => calls.push(['resize', cols, rows]),
  };
};
const make = () => {
  const api = fakeApi();
  return { api, src: new NvimSource(api) };
};

// --- byte columns ---------------------------------------------------------
// Nvim reports byte offsets; the renderer draws cells and indexes code points.

const MIXED = 'héllo 世界!'; // 8 code points + '!' = 9, 13 bytes

test('cpIndex converts a byte offset into a code point index', () => {
  const { src } = make();
  assert.equal(src.cpIndex(MIXED, 0), 0);
  assert.equal(src.cpIndex(MIXED, 1), 1, 'h');
  assert.equal(src.cpIndex(MIXED, 3), 2, 'hé');
  assert.equal(src.cpIndex(MIXED, 6), 5, 'héllo');
  assert.equal(src.cpIndex(MIXED, 7), 6, 'héllo ');
  assert.equal(src.cpIndex(MIXED, 10), 7, 'héllo 世');
});

test('cpIndex clamps a byte offset past the end of the line', () => {
  const { src } = make();
  assert.equal(src.cpIndex('ab', 99), 2);
  assert.equal(src.cpIndex('', 3), 0);
});

test('byteOffset is the inverse of cpIndex', () => {
  const { src } = make();
  for (let cp = 0; cp <= 9; cp++) {
    assert.equal(src.cpIndex(MIXED, src.byteOffset(MIXED, cp)), cp, `cp ${cp}`);
  }
  assert.equal(src.byteOffset(MIXED, 9), Buffer.byteLength(MIXED));
  assert.equal(src.byteOffset('', 5), 0);
});

// --- on_lines deltas ------------------------------------------------------

test('applyDelta replaces the reported range', () => {
  const { src } = make();
  src.lines = ['a', 'b', 'c'];
  src.applyDelta({ first: 1, last: 2, new_last: 3, data: ['B', 'B2'] });
  assert.deepEqual(src.lines, ['a', 'B', 'B2', 'c']);
});

test('applyDelta deletes last - first lines, never new_last', () => {
  // The historical bug: using new_last as the delete count made `dd` a no-op
  // whenever a single line was replaced by a single line.
  const { src } = make();
  src.lines = ['one', 'two'];
  src.applyDelta({ first: 0, last: 1, new_last: 1, data: [] });
  assert.deepEqual(src.lines, ['two']);
});

test('applyDelta handles a whole-buffer replacement', () => {
  const { src } = make();
  src.lines = ['stale'];
  src.applyDelta({ first: 0, last: 1, new_last: 200, data: Array.from({ length: 200 }, (_, i) => `line ${i}`) });
  assert.equal(src.lines.length, 200);
  assert.equal(src.lines[199], 'line 199');
  assert.equal(src.lines.includes('stale'), false);
});

test('applyDelta never leaves zero lines', () => {
  const { src } = make();
  src.lines = ['only'];
  src.applyDelta({ first: 0, last: 1, new_last: 0, data: [] });
  assert.deepEqual(src.lines, ['']);
});

test('applyDelta ignores a delta it cannot use', () => {
  const { src } = make();
  src.lines = ['keep'];
  src.applyDelta(null);
  src.applyDelta({ first: 0, last: 1, data: 'not a list' });
  assert.deepEqual(src.lines, ['keep']);
});

// --- cmdline --------------------------------------------------------------
// The regression this suite started with: cmdline_hide threw, which killed the
// invalidate() that follows it, so the cmdline stayed on screen until some
// unrelated event repainted.

test('cmdline_hide clears the cmdline and does not throw', () => {
  const { src } = make();
  src.applyUi({ cmdline: { text: 'set', pos: 3, firstc: ':', prompt: '' } });
  assert.equal(src.cmdline.text, 'set');
  assert.doesNotThrow(() => src.applyUi({ cmdline: null }));
  assert.equal(src.cmdline, null);
});

test('cmdline_pos patches only the position', () => {
  const { src } = make();
  src.applyUi({ cmdline: { text: 'set number', pos: 10, firstc: ':', prompt: '' } });
  src.applyUi({ cmdline: { pos: 3 } });
  assert.equal(src.cmdline.text, 'set number');
  assert.equal(src.cmdline.pos, 3);
  assert.equal(src.cmdline.cpPos, 3);
});

test('cmdline positions are converted from bytes to code points', () => {
  const { src } = make();
  // 'héllo': 3 bytes leave 2 code points ('h', 'é').
  src.applyUi({ cmdline: { text: 'héllo', pos: 3, firstc: '/', prompt: '' } });
  assert.equal(src.cmdline.pos, 3, 'raw byte offset kept');
  assert.equal(src.cmdline.cpPos, 2, 'drawn position is in code points');
});

test('a cmdline patch without text keeps the prompt', () => {
  const { src } = make();
  src.applyUi({ cmdline: { text: '', pos: 0, firstc: '?', prompt: 'backwards' } });
  assert.equal(src.cmdline.firstc, '?');
  assert.equal(src.cmdline.prompt, 'backwards');
});

// --- messages -------------------------------------------------------------

test('messages append, and replace_last replaces only the newest', () => {
  const { src } = make();
  src.applyUi({ message: { kind: 'echo', text: 'first' } });
  src.applyUi({ message: { kind: 'echo', text: 'second' } });
  assert.deepEqual(src.messages, [
    { kind: 'echo', text: 'first' },
    { kind: 'echo', text: 'second' },
  ]);

  src.applyUi({ message: { kind: 'echo', text: 'second!', replaceLast: true } });
  assert.deepEqual(src.messages, [
    { kind: 'echo', text: 'first' },
    { kind: 'echo', text: 'second!' },
  ]);
});

test('messages accumulate every printed line', () => {
  const { src } = make();
  for (let i = 1; i <= 8; i++) src.applyUi({ message: { kind: 'lua_print', text: `line ${i}` } });
  assert.equal(src.messages.length, 8);
  assert.equal(src.messages[0].text, 'line 1');
  assert.equal(src.messages[7].text, 'line 8');
});

test('msg_clear empties the message area', () => {
  const { src } = make();
  src.applyUi({ message: { kind: 'emsg', text: 'E492: nope' } });
  src.applyUi({ message: null });
  assert.deepEqual(src.messages, []);
});

test('showcmd is set and cleared', () => {
  const { src } = make();
  src.applyUi({ showcmd: 'd' });
  assert.equal(src.showcmd, 'd');
  src.applyUi({ showcmd: '' });
  assert.equal(src.showcmd, '');
});

test('an unknown patch key is ignored', () => {
  const { src } = make();
  assert.doesNotThrow(() => src.applyUi({ somethingNew: 1 }));
  assert.deepEqual(src.messages, []);
});

// --- state ----------------------------------------------------------------

test('applyState converts nvim coordinates to the view model', () => {
  const { src } = make();
  src.lines = ['héllo 世界!', 'second'];
  src.applyState({ mode: 'i', row: 1, col: 3, modified: true, name: '/tmp/x/y.txt' });
  assert.equal(src.row, 0, 'row is 1-based on the wire');
  assert.equal(src.byteCol, 3);
  assert.equal(src.col, 2, 'col is a code point index');
  assert.equal(src.mode, 'i');
  assert.equal(src.modified, true);
  assert.equal(src.statusLabel, ' INSERT + y.txt ');
});

test('applyState clamps the row to the buffer', () => {
  const { src } = make();
  src.lines = ['only'];
  src.applyState({ row: 99, col: 0 });
  assert.equal(src.row, 0);
});

test('cursorStyle is a bar in insert-like modes and a block elsewhere', () => {
  const { src } = make();
  for (const mode of ['i', 'ic', 'ix', 'R', 'Rc', 'Rx']) {
    src.mode = mode;
    assert.equal(src.cursorStyle, 'bar', mode);
  }
  for (const mode of ['n', 'no', 'v', 'V', '\u0016', 'c']) {
    src.mode = mode;
    assert.equal(src.cursorStyle, 'block', mode);
  }
});

test('statusLabel shows [No Name] for an unnamed buffer', () => {
  const { src } = make();
  src.mode = 'n';
  assert.equal(src.statusLabel, ' NORMAL  [No Name] ');
});

// --- input ----------------------------------------------------------------

test('handleKey forwards Nvim notation to the engine', () => {
  const { api, src } = make();
  assert.equal(src.handleKey({ key: 'Enter' }), true);
  assert.equal(src.handleKey({ key: 'a', ctrlKey: true }), true);
  assert.equal(src.handleKey({ key: 'Dead' }), false);
  assert.deepEqual(api.calls, [['input', '<CR>'], ['input', '<C-a>']]);
});

test('setCursorAt converts a code point column into bytes', () => {
  const { api, src } = make();
  src.lines = [MIXED];
  src.setCursorAt(0, 2);
  assert.deepEqual(api.calls, [['setCursor', 0, 3]]);
});

test('noteGrid resizes the engine only when the grid changed', () => {
  const { api, src } = make();
  src.noteGrid(80, 24);
  src.noteGrid(80, 24);
  src.noteGrid(100, 24);
  assert.deepEqual(api.calls, [['resize', 80, 24], ['resize', 100, 24]]);
});

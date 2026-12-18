'use strict';

// The grid text source: key forwarding and the size handshake with Neovim.
// The cell model itself is covered by grid.test.js and ui-events.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const { GridSource } = require('../../src/renderer/grid-source');

const fakeApi = () => {
  const calls = [];
  return {
    calls,
    input: (keys) => calls.push(['input', keys]),
    resize: (cols, rows) => calls.push(['resize', cols, rows]),
  };
};

test('handleKey forwards Nvim notation to the engine', () => {
  const api = fakeApi();
  const src = new GridSource(api);
  assert.equal(src.handleKey({ key: 'Enter' }), true);
  assert.equal(src.handleKey({ key: 'a', ctrlKey: true }), true);
  assert.equal(src.handleKey({ key: 'Dead' }), false);
  assert.deepEqual(api.calls, [['input', '<CR>'], ['input', '<C-a>']]);
});

test('noteGrid resizes the engine only when the grid changed', () => {
  const api = fakeApi();
  const src = new GridSource(api);
  src.noteGrid(80, 24);
  src.noteGrid(80, 24);
  src.noteGrid(100, 24);
  assert.deepEqual(api.calls, [['resize', 80, 24], ['resize', 100, 24]]);
});

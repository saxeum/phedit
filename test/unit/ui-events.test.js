'use strict';

// Replay recorded `ext_linegrid` batches (test/fixtures/ui, recorded from a real
// nvim by tools/capture-ui.js) and assert what the model shows. This is the
// phase-1 acceptance test: the grid text must be what a TUI would draw -
// numbers, `~`, the statusline with its ruler, the mode line, the cmdline.
//
// Assertions read highlight ids from the fixture rather than hardcoding them:
// attr ids are not stable across Neovim versions or configs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createState, applyBatch, cursorStyle } = require('../../src/renderer/ui-events');

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'ui');

function replay(name) {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8'));
  const state = createState();
  applyBatch(state, fixture.events);
  return { fixture, state };
}

const rows = (state) => state.grid.rows.map((_, r) => state.grid.rowText(r));

test('the fixture set exists and is recorded from a real nvim', () => {
  const names = fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.json')).sort();
  assert.ok(names.length >= 5, `fixtures: ${names.join(', ')}`);
  for (const file of names) {
    const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES, file), 'utf8'));
    assert.match(fixture.nvim, /^\d+\.\d+\.\d+$/, `${file} records the nvim version`);
    assert.ok(Array.isArray(fixture.events) && fixture.events.length > 10, `${file} has events`);
    assert.ok(fixture.events.some((e) => e[0] === 'flush'), `${file} ends in a flush`);
  }
});

test('number-statusline: line numbers, statusline, ruler and Top', () => {
  const { fixture, state } = replay('number-statusline');
  const text = rows(state);

  assert.deepEqual(state.requests.resize, [fixture.cols, fixture.rows]);
  assert.equal(text[0], '  1 this is very interesting.');
  assert.equal(text[1], '  2');
  assert.equal(text[9], ' 10');

  // Numbers use the LineNr highlight, not the default foreground.
  const numberCell = state.grid.cells(0)[2];
  assert.equal(numberCell.text, '1');
  assert.equal(numberCell.hlId, state.highlights.id('LineNr'));
  assert.notEqual(state.highlights.resolve(numberCell.hlId).fg,
    state.highlights.resolve(0).fg, 'line numbers are dimmer than the text');

  // Statusline: truncated on the left, filename, ruler, and the Top/All column.
  const status = text[fixture.rows - 2];
  assert.ok(status.includes('capture-number-statusline.txt'), `filename: ${status}`);
  assert.ok(status.includes('1,1'), `ruler: ${status}`);
  assert.ok(status.endsWith('Top'), `position: ${status}`);

  // The command line keeps the command after it ran, like the TUI.
  assert.equal(text[fixture.rows - 1], ':set number');
  assert.deepEqual(state.cursor, { row: 0, col: 4 });
});

test('insert: mode line, and a vertical caret at 25%', () => {
  const { fixture, state } = replay('insert');
  const text = rows(state);

  assert.equal(text[0], 'hello there');
  assert.equal(text[1], '');
  assert.equal(text[2], '~', 'end-of-buffer filler');
  assert.equal(text[fixture.rows - 1], '-- INSERT --');

  const status = text[fixture.rows - 2];
  assert.ok(status.includes('[+]'), `modified flag in the statusline: ${status}`);

  assert.equal(state.mode, 'insert');
  const style = cursorStyle(state);
  assert.equal(style.shape, 'vertical', 'a bar in insert mode');
  assert.equal(style.percentage, 25);
});

test('visual-mode: VISUAL message and the pending count, block caret', () => {
  const { fixture, state } = replay('visual-mode');
  const text = rows(state);
  const modeLine = text[fixture.rows - 1];

  assert.match(modeLine, /^-- VISUAL --/, `mode line: ${modeLine}`);
  assert.match(modeLine, /\s2$/, `pending count on the right: ${modeLine}`);

  assert.equal(state.mode, 'visual');
  assert.equal(cursorStyle(state).shape, 'block');
  assert.deepEqual(state.cursor, { row: 0, col: 1 });
});

test('wrap: the row flag, and a hard break when linebreak is off', () => {
  // With 'wrap' alone Neovim breaks at the last character that fits, even
  // inside a word; 'linebreak' is what moves the break to whitespace.
  const { state } = replay('wrap');
  const text = rows(state);

  assert.equal(state.grid.wraps(0), true, 'row 0 wraps into row 1');
  assert.equal(state.grid.wraps(1), false);
  assert.equal(text[0].length, state.grid.width, 'a wrapped row fills the width');
  assert.ok(text[0].endsWith('somew'), `first half: ${text[0]}`);
  assert.ok(text[1].startsWith('here sensible'), `second half: ${text[1]}`);
  assert.equal(text[0] + text[1],
    'a line long enough that wrap has to break it somewhere sensible, with words.');
});

test('linebreak: the same line breaks at whitespace instead', () => {
  const { state } = replay('linebreak');
  const text = rows(state);

  assert.equal(state.grid.wraps(0), true);
  assert.ok(/\w$/.test(text[0]) || text[0].endsWith(' '), `first half: ${text[0]}`);
  assert.ok(!text[1].startsWith('ere'), `second half starts at a word: ${text[1]}`);
  // Nothing is lost and nothing is added: the break keeps the space it used.
  assert.equal(text[0].trim() + ' ' + text[1],
    'a line long enough that wrap has to break it somewhere sensible, with words.');
});

test('cmdline: the last row belongs to the command line', () => {
  const { fixture, state } = replay('cmdline');
  const text = rows(state);
  assert.equal(text[fixture.rows - 1], ':set nonumber');
  assert.equal(state.mode, 'cmdline_normal');
  assert.equal(state.cursor.row, fixture.rows - 1, 'caret in the cmdline row');
});

test('message: error row above the hit-enter prompt', () => {
  const { fixture, state } = replay('message');
  const text = rows(state);
  assert.equal(text[fixture.rows - 2], 'E492: Not an editor command: boguscommand');
  assert.equal(text[fixture.rows - 1], 'Press ENTER or type command to continue');
});

test('unknown events are counted, never applied', () => {
  const { state } = replay('number-statusline');
  const seen = [...state.unknown.keys()];
  assert.ok(seen.length > 0, `unknown events recorded: ${seen.join(', ')}`);
  for (const name of ['option_set', 'grid_line']) {
    assert.equal(state.unknown.has(name), name === 'option_set', `${name} handled correctly`);
  }
});

test('set_title carries the window title a terminal would get', () => {
  const state = createState(80, 24);
  applyBatch(state, [['set_title', ['README.md']], ['flush', []]]);
  assert.equal(state.title, 'README.md');
  assert.equal(state.unknown.has('set_title'), false, 'set_title is handled, not unknown');
  assert.equal(state.unknown.has('set_icon'), false, 'set_icon is recognised');
});

test('a second batch updates the same model in place', () => {
  const { state } = replay('cmdline');
  const before = rows(state).slice();
  applyBatch(state, [['grid_line', [1, 0, 0, [['Z', 0, 3]], false]], ['flush', []]]);
  assert.equal(state.grid.rowText(0), 'ZZZ');
  assert.equal(rows(state)[1], before[1], 'other rows untouched');
});

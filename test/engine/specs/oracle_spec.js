'use strict';

// Differential tests: the same key sequence is replayed in a plain `nvim --embed`
// and in phedit, and the two must agree on the buffer, the cursor and the mode
// after *every* key. This is the "least surprise" net from AGENTS.md rule 1: no
// hand-written expectations, no opinion about what Neovim should do.
//
// Keys are DOM-shaped (`'a'`, `'Escape'`, `{ key: 'r', ctrl: true }`), so both
// sides go through the same src/keys.js translation.

const path = require('node:path');

const oracle = require('../oracle');

module.exports = ({
  describe, it, beforeEach, clear, press, lua, expect, waitFor, snapshot, sleep, dir,
}) => {
  beforeEach(clear);

  // Each fixture: an optional seed buffer, then keys. Avoid ctrl-modified keys
  // (they never reach the engine - see keys_spec) and anything that can block
  // on a prompt, so every step settles.
  const FIXTURES = [
    { name: 'dd', lines: ['a', 'b', 'c'], keys: ['g', 'g', 'd', 'd'] },
    { name: '3dd', lines: ['1', '2', '3', '4', '5'], keys: ['3', 'd', 'd'] },
    { name: 'x', lines: ['abc'], keys: ['x', 'x'] },
    { name: 'dw', lines: ['one two three'], keys: ['d', 'w'] },
    { name: 'd$', lines: ['abcdef'], keys: ['w', 'd', '$'] },
    { name: 'ciw', lines: ['foo bar'], keys: ['w', 'c', 'i', 'w', 'z', 'z', 'Escape'] },
    { name: 'A', lines: ['abc'], keys: ['A', '!', 'Escape'] },
    { name: 'I', lines: ['abc'], keys: ['I', '>', 'Escape'] },
    { name: 'o', lines: ['one'], keys: ['o', 't', 'w', 'o', 'Escape'] },
    { name: 'O', lines: ['one'], keys: ['O', 'z', 'Escape'] },
    { name: 'J', lines: ['a', 'b', 'c'], keys: ['J'] },
    { name: 'yy-p', lines: ['a', 'b'], keys: ['y', 'y', 'p'] },
    { name: 'yy-P', lines: ['a', 'b'], keys: ['y', 'y', 'P'] },
    { name: 'dot-repeat', lines: ['a'], keys: ['i', 'x', 'Escape', '.'] },
    { name: 'substitute', lines: ['a-a', 'a-a'], keys: [':', '%', 's', '/', 'a', '/', 'b', '/', 'g', 'Enter'] },
    { name: 'gg-dG', lines: ['1', '2', '3', '4'], keys: ['g', 'g', 'd', 'G'] },
    { name: 'word motions', lines: ['one two three'], keys: ['w', 'b', 'e'] },
    { name: 'line ends', lines: ['abc', 'def'], keys: ['j', '$', '0', '^'] },
    { name: 'r', lines: ['abc'], keys: ['r', 'X'] },
    { name: '~', lines: ['AbC'], keys: ['~', '~'] },
    { name: '>>', lines: ['x'], keys: ['>', '>'] },
    { name: 'mark', lines: ['a', 'b'], keys: ['m', 'a', 'j', "'", 'a'] },
    { name: 'visual d', lines: ['abcdef'], keys: ['v', 'l', 'l', 'd'] },
    { name: 'visual line d', lines: ['a', 'b'], keys: ['V', 'd'] },
    { name: 'change line', lines: ['foo'], keys: ['c', 'c', 'b', 'a', 'r', 'Escape'] },
    { name: 'de', lines: ['foo bar'], keys: ['d', 'e'] },
    { name: 'register', lines: ['a'], keys: ['"', 'a', 'y', 'y', '"', 'a', 'p'] },
    { name: 'multibyte insert', lines: ['é'], keys: ['A', '世', '界', 'x', 'Escape'] },
    { name: 'multibyte x', lines: ['日本語'], keys: ['x', 'x'] },
    { name: 'search *', lines: ['foo bar foo'], keys: ['w', '*'] },
  ];

  const matches = (frame, want) => frame.mode === want.mode
    && frame.bufferRow === want.row
    && frame.byteCol === want.byteCol
    && frame.lines.length === want.lines.length
    && frame.lines.every((line, i) => line === want.lines[i]);

  const pick = (state) => ({
    lines: state.lines,
    row: state.bufferRow === undefined ? state.row : state.bufferRow,
    byteCol: state.byteCol,
    mode: state.mode,
  });

  // Run one fixture from scratch. Returns null on agreement, or a description
  // of the first divergence.
  async function runFixture(fixture) {
    const seed = fixture.lines || [''];
    await lua('local l = ...; vim.api.nvim_buf_set_lines(0, 0, -1, true, l)', [seed]);
    await expect({ lines: seed });

    // Both engines just loaded syntax/filetype for the seeded buffer; let the
    // first screen update land before the first key, so step 0 is not a race.
    await sleep(120);
    const ref = await oracle.start({ file: path.join(dir, 'oracle.txt'), lines: seed });
    try {
      for (let i = 0; i < fixture.keys.length; i++) {
        const key = fixture.keys[i];
        await press(key);
        const want = await ref.type(key);

        try {
          await waitFor((f) => matches(f, want), `step ${i} (${key})`, 2500);
        } catch {
          // Before calling it a divergence, look again with patience: while a
          // prefix key is pending the oracle cannot answer, and its read is
          // then the *previous* state. A real difference never resolves.
          const retry = await ref.settle();
          const got = await snapshot();
          if (matches(got, retry)) continue;

          return {
            step: i,
            key,
            detail: `diverged at step ${i} (${key})\n`
              + `  nvim  : ${JSON.stringify(pick(retry))}\n`
              + `  phedit: ${JSON.stringify(pick(got))}`,
          };
        }
      }
      return null;
    } finally {
      ref.stop();
    }
  }

  describe('oracle: phedit agrees with plain nvim', () => {
    for (const fixture of FIXTURES) {
      it(fixture.name, async () => {
        // One retry: on a loaded machine a keystroke can still be in flight
        // when the comparison runs. A real divergence is deterministic and
        // fails both attempts; a timing artefact does not, and the retry is
        // logged so it is never silent.
        for (let attempt = 1; attempt <= 2; attempt++) {
          const failure = await runFixture(fixture);
          if (!failure) return;
          if (attempt === 2) throw new Error(`${fixture.name}: ${failure.detail}`);
          console.log(`RETRY ${fixture.name}: ${failure.detail.split('\n')[0]}`);
        }
      });
    }
  });
};

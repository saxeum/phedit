'use strict';

// Record what a plain nvim does with a key sequence, so a new oracle fixture can
// be written by copy-paste. This is phedit's Screen:snapshot_util().
//
//   node test/oracle/record.js --lines '["a","b","c"]' --keys '["g","g","d","d"]'
//
// Both arguments are JSON, so spaces, quotes and multibyte keys need no escaping
// rules. Prints the final state and a ready-to-paste fixture.

const oracle = require('../engine/oracle');

function parse(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  try {
    return JSON.parse(process.argv[index + 1]);
  } catch {
    throw new Error(`--${name} must be JSON, e.g. --${name} '["g","g"]'`);
  }
}

(async () => {
  const lines = parse('lines', ['']);
  const keys = parse('keys', []);
  if (keys.length === 0) {
    console.log('usage: node test/oracle/record.js --lines \'["a"]\' --keys \'["g","g"]\'');
    process.exit(2);
  }

  const ref = await oracle.start({ file: '/tmp/phedit-oracle-record.txt', lines });
  try {
    let state;
    for (let i = 0; i < keys.length; i++) {
      state = await ref.type(keys[i]);
      console.log(`step ${i} ${JSON.stringify(keys[i]).padEnd(12)} -> ` +
        `lines ${JSON.stringify(state.lines)} row ${state.row} col ${state.byteCol} mode "${state.mode}"`);
    }
    console.log('\nfixture:');
    console.log(`{ name: 'recorded', lines: ${JSON.stringify(lines)}, keys: ${JSON.stringify(keys)} },`);
  } finally {
    ref.stop();
  }
  setTimeout(() => process.exit(0), 100);
})();

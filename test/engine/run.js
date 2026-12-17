'use strict';

// Entry point for one spec file: main.js loads this module (PHEDIT_TEST) and
// calls it once the window is up. PHEDIT_SPEC selects the spec, so each spec
// file runs in its own Electron process (the app may be quit by a spec).
//
//   PHEDIT_SPEC=test/engine/specs/buffer_spec.js PHEDIT_TEST=test/engine/run.js
//
// Normally reached through test/engine/run-all.js.

const path = require('node:path');
const createHarness = require('./harness');

module.exports = async function run({ win, app }) {
  const specFile = process.env.PHEDIT_SPEC;
  if (!specFile) {
    console.error('PHEDIT_SPEC is not set');
    app.exit(2);
    return;
  }

  const harness = createHarness({ win, app });

  try {
    await harness.waitForBoot();
  } catch (err) {
    console.error(`FAIL boot: ${err.message}`);
    harness.cleanup();
    app.exit(1);
    return;
  }

  let define;
  try {
    define = require(path.resolve(specFile));
  } catch (err) {
    console.error(`FAIL load ${specFile}: ${err.stack || err}`);
    harness.cleanup();
    app.exit(2);
    return;
  }

  try {
    define(harness);
    const results = await harness.runAll();
    const pass = harness.report(results);
    harness.cleanup();
    app.exit(pass ? 0 : 1);
  } catch (err) {
    // A throw here is a harness/spec bug, not a test failure.
    console.error(`FAIL harness: ${err && err.stack ? err.stack : err}`);
    harness.cleanup();
    app.exit(2);
  }
};

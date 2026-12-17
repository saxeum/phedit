'use strict';

// Runs every spec file in its own Electron process, so that a spec which ends
// the app (`:wq`) cannot take the rest of the suite with it, and so a hung
// spec cannot hide behind a shared process.
//
//   npm run test:engine
//   PHEDIT_FILTER='cmdline' npm run test:engine
//
// Exit code is the number of files that failed (capped at 1 for npm).

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// `require('electron')` from a plain Node process resolves to the binary path,
// which is exactly what we need to spawn a second copy of the app.
const electron = require('electron');

const root = path.resolve(__dirname, '..', '..');
const specsDir = path.join(__dirname, 'specs');

// Specs that end the app go last (they exit the process; the runner still
// checks the exit code, so this is only about readable output).
const LAST = ['quit_spec.js'];
// Specs allowed to quit the app: everywhere else an engine exit is reported to
// the renderer instead, so a crash can be asserted without killing the runner.
const MAY_QUIT = new Set(LAST);
// Neovim always runs the grid UI now (the buffer path is gone), so specs need
// no flag. `render_spec` tests the *renderer's line drawing*, which is the
// built-in editor's path: it runs without NVIM and seeds the editor directly.
//
// The customisation specs launch the engine the way a configured user would:
// `PHEDIT_NVIM_ARGS` points nvim at a fixture init.lua, and the safe-mode spec
// shortens the startup deadline.
const INIT_FIXTURES = {
  'customization_spec.js': 'light.lua',
  'safemode_spec.js': 'heavy.lua',
};

const specs = fs.readdirSync(specsDir)
  .filter((name) => name.endsWith('_spec.js'))
  .sort((a, b) => {
    const rank = (name) => (LAST.includes(name) ? 1 : 0);
    return rank(a) - rank(b) || a.localeCompare(b);
  });

if (specs.length === 0) {
  console.error('no spec files in test/engine/specs');
  process.exit(1);
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'phedit-run-')));

function runSpec(spec) {
  return new Promise((resolve) => {
    const fixture = INIT_FIXTURES[spec];
    const env = {
      ...process.env,
      PHEDIT_NVIM_ARGS: fixture
        ? `-n -u ${path.join(root, 'test/fixtures/init', fixture)} -i NONE`
        : '',
      PHEDIT_STARTUP_TIMEOUT_MS: spec === 'safemode_spec.js' ? '1200' : '',
      PHEDIT_TEST: path.join(__dirname, 'run.js'),
      PHEDIT_SPEC: path.join(specsDir, spec),
      // A document per process; individual tests create their own via clear().
      PHEDIT_FILE: path.join(tmp, `${path.basename(spec, '.js')}.txt`),
      PHEDIT_QUIT_ON_EXIT: MAY_QUIT.has(spec) ? '1' : '',
      // render_spec exercises the built-in editor, so it must not start nvim.
      NVIM: spec === 'render_spec.js' ? '' : '1',
    };

    console.log(`\n=== ${spec}`);
    const child = spawn(electron, ['.'], { cwd: root, env, stdio: ['ignore', 'inherit', 'inherit'] });

    const timer = setTimeout(() => {
      console.log(`FAIL ${spec}: no exit after 120 s`);
      child.kill('SIGKILL');
    }, 120 * 1000);

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (signal) console.log(`FAIL ${spec}: killed by ${signal}`);
      else if (code !== 0) console.log(`FAIL ${spec}: exit ${code}`);
      resolve(code === 0 && !signal ? 0 : 1);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      console.log(`FAIL ${spec}: ${err.message}`);
      resolve(1);
    });
  });
}

(async () => {
  let failed = 0;
  for (const spec of specs) {
    failed += await runSpec(spec);
  }
  fs.rmSync(tmp, { recursive: true, force: true });

  const passed = specs.length - failed;
  console.log(`\n${passed}/${specs.length} spec files passed`);
  process.exit(failed ? 1 : 0);
})();

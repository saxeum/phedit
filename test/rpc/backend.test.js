'use strict';

// The Neovim backend driven over real msgpack-rpc: lifecycle, the UI-attach
// requirement, the push contract (lines/state), and the failure paths.
//
// Skipped (not failed) when no nvim is installed: `node --test test/rpc/`
// still exits 0, so the suite is usable on a machine without Neovim.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const { startNvim, resolveNvim } = require('../../src/main/nvim-backend');
const { createClient } = require('nvim-lib');

const BIN = resolveNvim();
const HAS_NVIM = (() => {
  try {
    execFileSync(BIN, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const skip = HAS_NVIM ? false : `nvim not found (${BIN})`;

// Version-dependent protocol behaviour (found by the first CI run, which
// installs whatever "latest" is): up to 0.12 a request sent without an attached
// UI blocks, because nvim is waiting for one; from 0.13 it is answered. What
// phedit relies on is only that input is queued, asserted below.
const VERSION = (() => {
  try {
    const out = execFileSync(BIN, ['--version'], { encoding: 'utf8' });
    const m = /^NVIM v(\d+)\.(\d+)\.(\d+)/.exec(out);
    return m ? m.slice(1, 4).map(Number) : [0, 0, 0];
  } catch {
    return [0, 0, 0];
  }
})();
const DEFERS_WITHOUT_UI = VERSION[1] < 13;

// nvim reports resolved paths on macOS (/var -> /private/var).
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'phedit-rpc-')));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

let caseNo = 0;
const docPath = () => path.join(dir, `doc-${++caseNo}.txt`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label = 'condition', ms = 3000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
}

const within = (promise, ms = 3000) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms)),
]);

/** Start an engine with no-op callbacks; the test overrides what it cares about. */
function start(t, opts = {}) {
  const calls = { lines: [], states: [], exits: [], errors: [] };
  const engine = startNvim({
    file: docPath(),
    onLines: (delta) => calls.lines.push(delta),
    onState: (state) => calls.states.push(state),
    onReload: () => {},
    onUi: () => {},
    onExit: (info) => calls.exits.push(info),
    onError: (reason) => calls.errors.push(reason),
    ...opts,
  }).then((handle) => {
    t.after(() => handle.stop());
    return handle;
  });
  return { engine, calls };
}

// --- lifecycle ------------------------------------------------------------

test('starts, reports its version, and snapshots the buffer', { skip }, async (t) => {
  const { engine } = start(t);
  const handle = await engine;

  assert.match(handle.version, /^nvim \d+\.\d+\.\d+/);
  const snap = await handle.snapshot();
  assert.deepEqual(snap.lines, ['']);
  assert.equal(snap.state.mode, 'n');
  assert.equal(snap.state.name, handle.file);
  assert.equal(snap.state.modified, false);
});

test('opens the given file without discarding it', { skip }, async (t) => {
  // Regression: the backend used to run :enew unconditionally, which silently
  // threw away the file (and the name that makes :w work).
  const file = docPath();
  fs.writeFileSync(file, 'existing line\n');
  const { engine } = start(t, { file });
  const handle = await engine;

  const snap = await handle.snapshot();
  assert.deepEqual(snap.lines, ['existing line']);
  assert.equal(snap.state.name, file);
});

test('with no file it activates a buffer (:enew), so lines can be read', { skip }, async (t) => {
  const { engine } = start(t, { file: null });
  const handle = await engine;

  assert.equal((await handle.snapshot()).state.name, '');
  await handle.execLua("vim.api.nvim_buf_set_lines(0, 0, -1, true, {'a', 'b'})");
  assert.deepEqual((await handle.snapshot()).lines, ['a', 'b']);
});

test('starts isolated with the documented flags', { skip }, async (t) => {
  // The app promises no swapfile, no shada and no user config (AGENTS.md rule
  // 5, docs/nvim-rpc.md "Configuration used"), so a stray swapfile or a user's
  // init.vim cannot change behaviour underneath the app.
  const { engine } = start(t);
  const handle = await engine;

  const argv = await handle.execLua('return vim.v.argv');
  for (const flag of ['--clean', '-n']) {
    assert.ok(argv.includes(flag), `argv contains ${flag}: ${JSON.stringify(argv)}`);
  }
  // `-n` suppresses swap files but leaves 'swapfile' at its default (verified
  // in a plain nvim 0.11), so the flag in argv is the meaningful assertion.
  // `--clean` shows up as no shada file and as builtin plugins being loaded.
  assert.equal(await handle.execLua('return vim.o.shadafile'), 'NONE', 'no shada');
  assert.equal(await handle.execLua("return vim.fn.exists(':Explore')"), 2,
    'builtin plugins load, which `-u NONE` would suppress');
  assert.equal(await handle.execLua('return vim.o.loadplugins'), true, 'plugins on');
});

// --- input ----------------------------------------------------------------

test('input is processed once a UI is attached', { skip }, async (t) => {
  // Without nvim_ui_attach() nvim never consumes nvim_input(): keys are queued
  // forever and the buffer never changes. docs/nvim-rpc.md calls this the
  // single most important gotcha, so it is asserted, not just documented.
  const { engine } = start(t);
  const handle = await engine;

  handle.input('ihello');
  const snap = await waitFor(async () => {
    const s = await handle.snapshot();
    return s.lines[0] === 'hello' ? s : null;
  }, 'typed text to reach the buffer');
  assert.equal(snap.state.mode, 'i');
});

test('without a UI, input is queued rather than run', { skip }, async () => {
  const proc = spawn(BIN, ['--embed', '-n', '-u', 'NONE', '-i', 'NONE'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const rpc = createClient({ proc });
  const cleanup = () => { try { rpc.close(); } catch { /* gone */ } };
  try {
    await rpc.request('nvim_get_api_info');
    await rpc.request('nvim_command', ['enew']);
    const buf = await rpc.request('nvim_get_current_buf');
    await rpc.request('nvim_buf_set_lines', [buf, 0, -1, true, ['alpha']]);
    await rpc.request('nvim_input', ['iBETA']);

    await sleep(300);
    assert.deepEqual(await rpc.request('nvim_buf_get_lines', [buf, 0, -1, true]), ['alpha'],
      'input must not have run');

    const mode = await Promise.race([
      rpc.request('nvim_get_mode').then(() => 'answered'),
      sleep(300).then(() => 'HANG'),
    ]);
    assert.equal(mode, DEFERS_WITHOUT_UI ? 'HANG' : 'answered',
      `nvim_get_mode without a UI on nvim ${VERSION.join('.')}`);
  } finally {
    cleanup();
  }
});

test('with a UI attached first, the same input runs', { skip }, async () => {
  const proc = spawn(BIN, ['--embed', '-n', '-u', 'NONE', '-i', 'NONE'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const rpc = createClient({ proc });
  try {
    await rpc.request('nvim_get_api_info');
    await rpc.request('nvim_ui_attach', [80, 24, { ext_linegrid: true, rgb: true }]);
    await rpc.request('nvim_command', ['enew']);
    const buf = await rpc.request('nvim_get_current_buf');
    await rpc.request('nvim_input', ['iBETA']);

    await waitFor(async () => {
      const [line] = await rpc.request('nvim_buf_get_lines', [buf, 0, -1, true]);
      return line === 'BETA';
    }, 'input to run');
    assert.equal((await rpc.request('nvim_get_mode')).mode, 'i', 'and get_mode answers');
  } finally {
    try { rpc.close(); } catch { /* gone */ }
  }
});

// --- pushes ---------------------------------------------------------------

test('on_lines reports the new text with the documented signature', { skip }, async (t) => {
  const { engine, calls } = start(t);
  const handle = await engine;

  await handle.execLua("vim.api.nvim_buf_set_lines(0, 0, -1, true, {'one', 'two'})");
  const delta = await waitFor(() => calls.lines.find((d) => d && d.data && d.data.length === 2),
    'a lines delta');

  assert.deepEqual(delta.data, ['one', 'two']);
  assert.equal(delta.first, 0);
  assert.equal(typeof delta.tick, 'number');
  assert.equal(typeof delta.new_last, 'number');
});

test('on_lines reports deletions with last - first, not new_last', { skip }, async (t) => {
  const { engine, calls } = start(t);
  const handle = await engine;

  await handle.execLua("vim.api.nvim_buf_set_lines(0, 0, -1, true, {'a', 'b', 'c'})");
  await waitFor(() => calls.lines.find((d) => d && d.data.length === 3), 'the seed delta');

  await handle.execLua("vim.api.nvim_command('2delete')");
  const delta = await waitFor(() => calls.lines.find((d) => d && d.data.length === 0 && d.last === 2),
    'the delete delta');
  assert.equal(delta.first, 1);
  assert.equal(delta.last, 2, 'old range is [first, last)');
  assert.equal(delta.new_last, 1, 'new range end, not a count');
});

test('on_state pushes mode, cursor, modified and name', { skip }, async (t) => {
  const { engine, calls } = start(t);
  const handle = await engine;

  await waitFor(() => calls.states.length > 0, 'the initial state push');
  assert.equal(calls.states[0].mode, 'n');

  handle.input('i');
  const state = await waitFor(() => calls.states.find((s) => s.mode === 'i'), 'insert mode');
  assert.equal(state.row, 1, 'row is 1-based on the wire');
  assert.equal(typeof state.col, 'number');
  assert.equal(state.name, handle.file);
});

// --- handles --------------------------------------------------------------

test('real nvim handles decode to integers that key a Map', { skip }, async () => {
  // The ext codec against the real thing: nvim_get_api_info names the ext types
  // (Buffer/Window/Tabpage) and every handle it returns goes through the codec.
  // A Map keyed by a window handle is the concrete thing this buys (grid per
  // window, docs/learnings.md 10b).
  const proc = spawn(BIN, ['--embed', '-n', '-u', 'NONE', '-i', 'NONE'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const rpc = createClient({ proc });
  try {
    const [chan, meta] = await rpc.request('nvim_get_api_info');
    assert.equal(typeof chan, 'number');
    assert.deepEqual(
      Object.keys(meta.types).sort(),
      ['Buffer', 'Tabpage', 'Window']);
    for (const [name, t] of Object.entries(meta.types)) {
      assert.equal(typeof t.id, 'number', `${name} has an ext id`);
      assert.match(t.prefix, /^nvim_/);
    }

    const win = await rpc.request('nvim_get_current_win');
    const again = await rpc.request('nvim_get_current_win');
    assert.equal(typeof win, 'number', 'not ExtData');
    assert.equal(win, again);
    const grids = new Map([[win, 'grid-1']]);
    assert.equal(grids.get(again), 'grid-1');

    const buf = await rpc.request('nvim_get_current_buf');
    assert.equal(typeof buf, 'number', 'not ExtData');
    assert.deepEqual(await rpc.request('nvim_list_wins'), [win]);
    assert.deepEqual(await rpc.request('nvim_list_bufs'), [buf]);

    // The decoded integer round-trips as a handle in a request.
    await rpc.request('nvim_buf_set_lines', [buf, 0, -1, true, ['handle round trip']]);
    assert.deepEqual(await rpc.request('nvim_buf_get_lines', [buf, 0, -1, true]), ['handle round trip']);
  } finally {
    try { rpc.close(); } catch { /* gone */ }
  }
});

// --- operations -----------------------------------------------------------

test('setCursor places the cursor and snapshot reports it', { skip }, async (t) => {
  const { engine } = start(t);
  const handle = await engine;

  await handle.execLua("vim.api.nvim_buf_set_lines(0, 0, -1, true, {'héllo', 'second'})");
  handle.setCursor(1, 3);

  const snap = await waitFor(async () => {
    const s = await handle.snapshot();
    return s.state.row === 2 ? s : null;
  }, 'cursor row');
  assert.equal(snap.state.col, 3, 'byte column, as nvim reports it');
});

test('resize changes the grid nvim thinks it has', { skip }, async (t) => {
  const { engine } = start(t);
  const handle = await engine;

  handle.resize(100, 40);
  const [cols, rows] = await waitFor(async () => {
    const size = await handle.execLua('return { vim.o.columns, vim.o.lines }');
    return size[0] === 100 ? size : null;
  }, 'resize');
  assert.equal(cols, 100);
  assert.equal(rows, 40);
});

test('execLua returns values and passes arguments', { skip }, async (t) => {
  const { engine } = start(t);
  const handle = await engine;

  assert.equal(await handle.execLua('return ...', ['x', 2]), 'x');
  assert.deepEqual(await handle.execLua('local a, b = ... return { a, b }', [1, 'two']), [1, 'two']);
});

test('command writes the buffer and clears modified', { skip }, async (t) => {
  const { engine } = start(t);
  const handle = await engine;

  await handle.execLua("vim.api.nvim_buf_set_lines(0, 0, -1, true, {'written'})");
  await waitFor(async () => (await handle.snapshot()).state.modified, 'modified');

  await handle.command('write');
  const snap = await waitFor(async () => {
    const s = await handle.snapshot();
    return s.state.modified === false ? s : null;
  }, 'modified to clear');

  assert.equal(fs.readFileSync(snap.state.name, 'utf8'), 'written\n');
});

test('stop() ends the child and reports the exit exactly once', { skip }, async (t) => {
  const exits = [];
  const exited = new Promise((resolve) => {
    const { engine } = start(t, {
      onExit: (info) => { exits.push(info); resolve(info); },
    });
    engine.then((handle) => setTimeout(() => handle.stop(), 20));
  });

  const info = await within(exited);
  // nvim traps SIGTERM and exits with a code, so either field can carry the end.
  assert.ok(info.signal === 'SIGTERM' || typeof info.code === 'number',
    `exit reported: ${JSON.stringify(info)}`);
  await sleep(150);
  assert.equal(exits.length, 1, 'onExit is not fired twice');
});

// --- failure paths --------------------------------------------------------

test('resolveNvim honours NVIM_BIN', { skip }, () => {
  const previous = process.env.NVIM_BIN;
  process.env.NVIM_BIN = '/tmp/some/nvim';
  try {
    assert.equal(resolveNvim(), '/tmp/some/nvim');
  } finally {
    if (previous === undefined) delete process.env.NVIM_BIN;
    else process.env.NVIM_BIN = previous;
  }
});

test('a missing binary rejects instead of hanging', { skip }, async () => {
  // Before this was fixed, startNvim() awaited nvim_get_api_info forever: the
  // spawn error was reported to onError but the request queue never failed, so
  // the renderer never fell back to the built-in editor.
  const previous = process.env.NVIM_BIN;
  process.env.NVIM_BIN = path.join(dir, 'does-not-exist');
  const errors = [];
  try {
    await assert.rejects(
      within(startNvim({
        file: path.join(dir, 'x.txt'),
        onLines: () => {},
        onState: () => {},
        onError: (reason) => errors.push(reason),
      }), 3000),
      /ENOENT|spawn/i,
    );
    assert.equal(errors.length, 1, 'onError is reported too');
  } finally {
    if (previous === undefined) delete process.env.NVIM_BIN;
    else process.env.NVIM_BIN = previous;
  }
});

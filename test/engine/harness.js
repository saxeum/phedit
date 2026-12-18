'use strict';

// Spec harness for the real app, modelled on Neovim's functional test
// framework (test/functional/ui/screen.lua, test/harness.lua):
//
//   * one fresh editing engine per test      -> clear()
//   * the frame is asserted as text          -> expect({ grid, caret, ... })
//   * assertions describe the *eventual* frame, polled until it matches
//   * pending() documents known-broken behaviour and fails once it is fixed
//
// Why text and not pixels: a failure should print the frame that was drawn.
// Rendering quality is checked separately (test/render/, see docs/testing.md).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FILTER = process.env.PHEDIT_FILTER ? new RegExp(process.env.PHEDIT_FILTER) : null;
const TEST_TIMEOUT = Number(process.env.PHEDIT_TIMEOUT || 15000);
const WAIT = Number(process.env.PHEDIT_WAIT || 3000);
const DUMP = Boolean(process.env.PHEDIT_DUMP);

/** Lua that runs an ex command with `...` as the argument (no quoting games). */
const EX = 'vim.cmd(...)';

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

const show = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text && text.length > 400 ? `${text.slice(0, 400)}...` : text;
};

/** Trailing whitespace is invisible on screen, so it is never compared. */
const rstrip = (line) => String(line).replace(/[ \t]+$/, '');

module.exports = function createHarness({ win, app }) {
  const js = (code) => win.webContents.executeJavaScript(code);

  // Page-side failures must never be silently swallowed: an exception inside a
  // keydown handler drops the key, which looks like "the engine ignored it".
  const pageErrors = [];
  win.webContents.on('console-message', (event) => {
    const level = String(event.level === undefined ? '' : event.level);
    if (/error/i.test(level) || /uncaught|E5108|TypeError/i.test(event.message || '')) {
      pageErrors.push(`${level}: ${event.message}`);
    }
  });
  js(`(() => {
    window.__pageErrors = window.__pageErrors || [];
    window.addEventListener('error', (e) => window.__pageErrors.push('error: ' + (e.message || e.error)));
    window.addEventListener('unhandledrejection', (e) => window.__pageErrors.push('rejection: ' + (e.reason && e.reason.message)));
    return 'ok';
  })()`).catch(() => {});
  const drainPageErrors = async () => {
    const inPage = await js('window.__pageErrors || []').catch(() => []);
    return [...pageErrors, ...inPage];
  };
  // realpath: nvim reports resolved paths on macOS, so an unresolved temp
  // dir makes every file-name assertion look like a mismatch.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'phedit-case-')));
  let caseNo = 0;

  // --- engine + frame -----------------------------------------------------

  const snapshot = () => js('window.__phedit.snapshot()');
  // Grid-only frame: no RPC round trip, for tight latency polling (test/perf).
  const gridSnapshot = () => js('window.__phedit.gridSnapshot()');

  async function waitForBoot() {
    // Neovim is always the engine, so `renderer-ready` is only a step on the way
    // to `ready`.
    for (let i = 0; i < 200; i++) {
      const boot = await js('window.__boot || "start"');
      if (boot === 'ready') return true;
      if (boot === 'fonts-ready' || boot === 'renderer-ready') {
        // Renderer up but the engine failed to attach: report it, do not hang.
        const err = await js('window.__nvimError || null');
        if (err) throw new Error(`engine did not attach: ${err}`);
      }
      await sleep(50);
    }
    throw new Error('app never became ready (window.__boot !== "ready")');
  }

  /** Restart the engine on a fresh, uniquely named document. */
  async function clear() {
    // Drain first: any input still queued for the old engine must reach it, not
    // the new one. Then restart, then drain again and wait for the fresh view.
    await js('window.nvimApi.ping()');
    const file = path.join(dir, `buf-${++caseNo}.txt`);
    const res = await js(`window.__phedit.restart(${JSON.stringify(file)})`);
    if (!res || !res.ok) throw new Error(`engine restart failed: ${(res && res.reason) || 'unknown'}`);
    await js('window.nvimApi.ping()');

    // No stale push may survive the swap: the new document is one empty line.
    // In grid mode the grid size also comes from a round trip, and a test that
    // reads it before it lands sees a 0x0 grid.
    const deadline = Date.now() + 3000;
    for (;;) {
      const frame = await snapshot();
      const ready = frame.lines.length === 1 && frame.lines[0] === ''
        && frame.cmdline === null
        && (!frame.gridMode || (frame.gridCols > 1 && frame.visibleRows > 1));
      if (ready || Date.now() > deadline) break;
      await sleep(10);
    }
  }

  const ex = (command) =>
    js(`window.nvimApi.execLua(${JSON.stringify(EX)}, ${JSON.stringify([command])})`);

  const lua = (code, args) =>
    js(`window.nvimApi.execLua(${JSON.stringify(code)}, ${JSON.stringify(args || [])})`);

  // Drive an ex command the way a user does. This matters for UI assertions:
  // Nvim emits different msg_show events for a cmdline-typed command (msg_clear
  // then msg_show, replace_last=false) than for the same command run through
  // nvim_exec_lua (replace_last=true). See docs/testing.md.
  async function cmd(command) {
    await press(':');
    await type(command);
    await press('Enter');
  }

  async function search(pattern) {
    await press('/');
    await type(pattern);
    await press('Enter');
  }

  // --- input --------------------------------------------------------------

  async function press(keys) {
    const events = (Array.isArray(keys) ? keys : [keys]).map((key) => (
      typeof key === 'string' ? { key } : {
        key: key.key,
        ctrlKey: Boolean(key.ctrl),
        metaKey: Boolean(key.meta),
        altKey: Boolean(key.alt),
        shiftKey: Boolean(key.shift),
      }
    ));
    // Dispatch, then let the engine consume the key before the caller reads
    // state. A grid patch bumps `rev`; a prefix key (`g`, `r`, ...) may not
    // redraw, so a short timeout covers the operator-pending case. Without this
    // a snapshot can race the input and issue a request Neovim defers until the
    // command completes (the wedge gryce's bridge.js documents).
    await js(`(async () => {
      const r = window.__textRenderer;
      const before = r ? r.rev : 0;
      for (const event of ${JSON.stringify(events)}) {
        window.dispatchEvent(new KeyboardEvent('keydown', { ...event, bubbles: true, cancelable: true }));
      }
      for (let i = 0; i < 20; i++) {
        if (!r || r.rev !== before) break;
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      return 'ok';
    })()`);
  }

  async function type(text) {
    for (const ch of text) {
      if (ch === '\n') await press('Enter');
      else if (ch === '\t') await press('Tab');
      else await press(ch);
    }
  }

  /**
   * Pointer coordinates of a cell, in client space (0-based row/col).
   * Grid mode and the built-in editor share the same layout fields.
   */
  const cellAt = (cell, row) => `(() => {
    const R = window.__textRenderer;
    R._ensureScene();
    const L = R.layout;
    const canvas = document.getElementById('screen');
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width ? canvas.width / rect.width : 1;
    const scaleY = rect.height ? canvas.height / rect.height : 1;
    return {
      x: rect.left + (L.marginX + ${Number(cell)} * R.cellW) / scaleX,
      y: rect.top + (L.marginY + (${Number(row)} + 0.5) * L.lineH) / scaleY,
    };
  })()`;

  /** Press and release at a cell (grid mode forwards both to Neovim). */
  async function click(cell, row) {
    await js(`(() => {
      const p = ${cellAt(cell, row)};
      const canvas = document.getElementById('screen');
      for (const type of ['pointerdown', 'pointerup']) {
        canvas.dispatchEvent(new PointerEvent(type, {
          clientX: p.x, clientY: p.y, button: 0, buttons: type === 'pointerdown' ? 1 : 0,
          bubbles: true, cancelable: true,
        }));
      }
      return 'ok';
    })()`);
  }

  /**
   * Press at one cell, drag to another, release: a selection in Neovim.
   * The events are spaced out: a real drag has them in separate event-loop
   * turns, and Neovim needs the press to be processed before the drag.
   */
  async function drag(fromCell, fromRow, toCell, toRow) {
    const fire = (type, cell, row, buttons) => js(`(() => {
      const p = ${cellAt(cell, row)};
      document.getElementById('screen').dispatchEvent(new PointerEvent('${type}', {
        clientX: p.x, clientY: p.y, button: 0, buttons: ${buttons}, bubbles: true, cancelable: true,
      }));
      return 'ok';
    })()`);
    await fire('pointerdown', fromCell, fromRow, 1);
    await sleep(40);
    await fire('pointermove', toCell, toRow, 1);
    await sleep(40);
    await fire('pointerup', toCell, toRow, 0);
  }

  /** Wheel over a cell: `direction` is 'up' or 'down'. */
  async function wheel(cell, row, direction = 'down') {
    await js(`(() => {
      const p = ${cellAt(cell, row)};
      document.getElementById('screen').dispatchEvent(new WheelEvent('wheel', {
        clientX: p.x, clientY: p.y, deltaY: ${direction === 'up' ? -120 : 120},
        bubbles: true, cancelable: true,
      }));
      return 'ok';
    })()`);
  }

  // --- frame comparison ---------------------------------------------------

  function compareFrame(frame, want) {
    const problems = [];

    if ('grid' in want) {
      const expected = want.grid.map(rstrip);
      const actual = frame.grid.map(rstrip);
      if (want.full && expected.length !== actual.length) {
        problems.push(`grid height: want ${expected.length}, got ${actual.length}`);
      }
      for (let i = 0; i < expected.length; i++) {
        if (actual[i] !== expected[i]) {
          problems.push(`grid row ${i}:\n  want |${expected[i]}|\n  got  |${actual[i]}|`);
        }
      }
    }

    if ('lines' in want) {
      for (let i = 0; i < want.lines.length; i++) {
        if (frame.lines[i] !== want.lines[i]) {
          problems.push(`line ${i}: want ${JSON.stringify(want.lines[i])}, got ${JSON.stringify(frame.lines[i])}`);
        }
      }
    }

    if ('lineCount' in want && frame.lines.length !== want.lineCount) {
      problems.push(`line count: want ${want.lineCount}, got ${frame.lines.length}`);
    }

    if ('caret' in want) {
      if (want.caret === null) {
        if (frame.caret) problems.push(`caret: want none, got ${JSON.stringify(frame.caret)}`);
      } else if (!frame.caret) {
        problems.push(`caret: want ${JSON.stringify(want.caret)}, got none (scrolled out of view)`);
      } else {
        for (const key of ['row', 'col', 'style', 'shape']) {
          if (key in want.caret && frame.caret[key] !== want.caret[key]) {
            problems.push(`caret.${key}: want ${JSON.stringify(want.caret[key])}, got ${JSON.stringify(frame.caret[key])}`);
          }
        }
      }
    }

    if ('cmdline' in want) {
      if (want.cmdline === null) {
        if (frame.cmdline) problems.push(`cmdline: want none, got ${JSON.stringify(frame.cmdline)}`);
      } else if (!frame.cmdline) {
        problems.push(`cmdline: want ${JSON.stringify(want.cmdline)}, got none`);
      } else {
        for (const key of Object.keys(want.cmdline)) {
          if (frame.cmdline[key] !== want.cmdline[key]) {
            problems.push(`cmdline.${key}: want ${JSON.stringify(want.cmdline[key])}, got ${JSON.stringify(frame.cmdline[key])}`);
          }
        }
      }
    }

    if ('messages' in want) {
      // Ordered subsequence: every expected message must appear, in order.
      let from = 0;
      for (const msg of want.messages) {
        let found = -1;
        for (let i = from; i < frame.messages.length; i++) {
          const actual = frame.messages[i];
          const textOk = msg.text instanceof RegExp ? msg.text.test(actual.text) : actual.text === msg.text;
          const kindOk = msg.kind === undefined || msg.kind === actual.kind;
          if (textOk && kindOk) { found = i; break; }
        }
        if (found < 0) {
          problems.push(`message ${JSON.stringify(msg)} missing from ${show(frame.messages)}`);
        } else {
          from = found + 1;
        }
      }
    }

    for (const key of ['mode', 'gridMode', 'status', 'showcmd', 'name', 'modified',
      'exited', 'scroll', 'gridCols', 'visibleRows']) {
      if (key in want && frame[key] !== want[key]) {
        problems.push(`${key}: want ${JSON.stringify(want[key])}, got ${JSON.stringify(frame[key])}`);
      }
    }

    return problems.length ? problems : null;
  }

  function formatFrame(frame) {
    const rows = frame.grid.map((line, i) => {
      const marker = frame.caret && frame.caret.row === i
        ? `   <- caret col ${frame.caret.col} (${frame.caret.style})` : '';
      return `${String(i).padStart(2)} |${rstrip(line)}|${marker}`;
    });
    return rows.join('\n') + '\n' + JSON.stringify({
      mode: frame.mode,
      status: frame.status,
      showcmd: frame.showcmd,
      cmdline: frame.cmdline,
      messages: frame.messages,
      scroll: frame.scroll,
      lines: frame.lines.length,
      exited: frame.exited,
    }, null, 2);
  }

  /**
   * Assert the eventual frame. Only the provided keys are compared, so a test
   * can pin the one thing it is about.
   */
  async function expect(want, opts = {}) {
    const timeout = opts.timeout === undefined ? WAIT : opts.timeout;
    const deadline = Date.now() + timeout;
    let frame = await snapshot();
    let problems = compareFrame(frame, want);
    while (problems && Date.now() < deadline) {
      await sleep(20);
      frame = await snapshot();
      problems = compareFrame(frame, want);
    }
    if (DUMP) console.log(formatFrame(frame));
    if (problems) {
      const errors = await drainPageErrors();
      const suffix = errors.length ? `\n\npage errors:\n  ${errors.join('\n  ')}` : '';
      throw new Error(`frame did not match within ${timeout} ms\n${problems.join('\n')}\n\nactual frame:\n${formatFrame(frame)}${suffix}`);
    }
    return frame;
  }

  /** Poll until `predicate(frame)` is truthy; fails with the last frame. */
  async function waitFor(predicate, label = 'condition', timeout = WAIT) {
    const deadline = Date.now() + timeout;
    let frame = await snapshot();
    while (Date.now() < deadline) {
      if (await predicate(frame)) return frame;
      await sleep(20);
      frame = await snapshot();
    }
    throw new Error(`timed out waiting for ${label}\n${formatFrame(frame)}`);
  }

  /** Assert nothing changes: catches input that is accepted and then ignored. */
  async function expectUnchanged(ms = 300) {
    const before = JSON.stringify(await snapshot());
    await sleep(ms);
    const after = JSON.stringify(await snapshot());
    if (before !== after) throw new Error(`frame changed but should not have:\nbefore: ${before}\nafter:  ${after}`);
  }

  /**
   * Run `trigger`, then assert the app quits. `check` runs inside the quit
   * handler and must be synchronous; the process exits from there.
   * Only valid as the last test of its own spec file.
   */
  function expectAppQuit(trigger, check) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('app did not quit within 5 s')), 5000);
      app.once('will-quit', () => {
        clearTimeout(timer);
        try {
          check();
        } catch (err) {
          console.log(`FAIL quit check: ${err.message}`);
          app.exit(1);
          return;
        }
        console.log('ok   app quit');
        app.exit(0);
      });
      Promise.resolve(trigger()).catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  // --- assertions ---------------------------------------------------------

  function eq(actual, expected, label) {
    if (!isDeepStrictEqual(actual, expected)) {
      throw new Error(`${label ? `${label}: ` : ''}want ${show(expected)}, got ${show(actual)}`);
    }
  }

  function ok(value, label) {
    if (!value) throw new Error(`${label || 'assertion'}: expected truthy, got ${show(value)}`);
  }

  function match(value, pattern, label) {
    if (!pattern.test(String(value))) {
      throw new Error(`${label || 'match'}: ${show(value)} does not match ${pattern}`);
    }
  }

  // --- spec collection ----------------------------------------------------

  const root = { name: '', before: [], after: [], tests: [], suites: [], parent: null };
  let current = root;

  function describe(name, fn) {
    const suite = { name, before: [], after: [], tests: [], suites: [], parent: current };
    current.suites.push(suite);
    const previous = current;
    current = suite;
    try {
      fn();
    } finally {
      current = previous;
    }
  }

  function it(name, fn) {
    current.tests.push({ name, fn, pending: false });
  }

  /** Recorded as skipped, with a reason (environment or tier gate). */
  it.skip = (name, reason) => {
    current.tests.push({ name, fn: null, skip: reason || 'skipped' });
  };

  /** Known-broken behaviour: recorded as PEND, and a pass is a failure. */
  function pending(name, fn) {
    current.tests.push({ name, fn, pending: true });
  }

  function beforeEach(fn) { current.before.push(fn); }
  function afterEach(fn) { current.after.push(fn); }

  function chain(suite, key) {
    const suites = [];
    for (let s = suite; s; s = s.parent) suites.unshift(s);
    return suites.flatMap((s) => s[key]);
  }

  async function runSuite(suite, prefix, results) {
    const label = prefix ? `${prefix} :: ${suite.name}` : suite.name;
    for (const test of suite.tests) {
      const name = label ? `${label} :: ${test.name}` : test.name;
      if (FILTER && !FILTER.test(name)) {
        results.push({ name, status: 'filtered' });
        continue;
      }
      if (test.skip) {
        console.log(`SKIP ${name} (${test.skip})`);
        results.push({ name, status: 'skipped' });
        continue;
      }
      try {
        for (const hook of chain(suite, 'before')) await hook();
        await withTimeout(test.fn(), TEST_TIMEOUT);
        for (const hook of chain(suite, 'after').reverse()) await hook();
        if (test.pending) {
          console.log(`FAIL ${name} (marked pending but now passes: drop pending())`);
          results.push({ name, status: 'fail', error: 'pending test passes now: remove pending()' });
        } else {
          console.log(`ok   ${name}`);
          results.push({ name, status: 'ok' });
        }
      } catch (err) {
        const message = err && err.stack ? err.message : String(err);
        if (process.env.PHEDIT_DEBUG) console.error(err && err.stack);
        if (test.pending) {
          console.log(`PEND ${name} (${message.split('\n')[0]})`);
          results.push({ name, status: 'pending' });
        } else {
          console.log(`FAIL ${name}\n     ${message.split('\n').join('\n     ')}`);
          results.push({ name, status: 'fail', error: message });
        }
      }
    }
    for (const child of suite.suites) await runSuite(child, label, results);
  }

  const runAll = () => {
    const results = [];
    return runSuite(root, '', results).then(() => results);
  };

  function report(results) {
    const counts = { ok: 0, fail: 0, pending: 0, skipped: 0, filtered: 0 };
    for (const result of results) counts[result.status]++;
    console.log(`\n${counts.ok} passed, ${counts.fail} failed` +
      (counts.pending ? `, ${counts.pending} pending` : '') +
      (counts.skipped ? `, ${counts.skipped} skipped` : '') +
      (counts.filtered ? `, ${counts.filtered} filtered` : ''));
    if (counts.fail) {
      console.log('\nfailures:');
      for (const result of results) {
        if (result.status === 'fail') {
          console.log(`  ${result.name}\n    ${result.error.split('\n').join('\n    ')}`);
        }
      }
    }
    return counts.fail === 0;
  }

  function cleanup() {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return {
    // lifecycle
    waitForBoot, clear, cleanup,
    // frame + assertions
    snapshot, gridSnapshot, expect, expectUnchanged, expectAppQuit, waitFor,
    eq, ok, match, pageErrors: drainPageErrors,
    // input
    press, type, click, drag, wheel, ex, lua, cmd, search, js,
    // spec DSL
    describe, it, pending, beforeEach, afterEach, runAll, report,
    // environment
    app, win, sleep, fs, os, path, dir,
  };
};

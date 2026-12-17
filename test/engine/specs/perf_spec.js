'use strict';

// Performance gate. phedit is pointless if typing is not immediate, so latency
// is measured, budgeted, and compared against a baseline recorded on this
// machine.
//
//   keystroke -> painted frame   in the page: keydown timestamp to the end of
//                                the first render() that reflects it. Every key
//                                that lands in a frame gets its own sample.
//   frame CPU cost               render() duration (layout + quads + upload),
//                                measured over a deterministic burst of frames.
//
// Opt-in (PERF_TEST=1) because the numbers belong to the machine. `npm run
// test:perf` compares against `test/perf/baseline.json`;
// `PERF_UPDATE=update npm run test:perf` re-records it. The absolute ceiling is
// one 60 Hz frame: input that misses a frame is visible.

const fs = require('node:fs');
const path = require('node:path');

const PERF = Boolean(process.env.PERF_TEST);
const UPDATE = process.env.PERF_UPDATE === 'update';
const BASELINE_FILE = path.join(__dirname, '..', '..', 'perf', 'baseline.json');
const FRAME_MS = 1000 / 60;

module.exports = ({
  describe, it, beforeEach, clear, press, type, cmd, lua, expect, waitFor, snapshot, js, ok, sleep,
}) => {
  beforeEach(clear);

  const perfIt = PERF ? it : (name) => it.skip(name, 'set PERF_TEST=1 (machine-dependent)');

  const read = () => js('window.__phedit.perf.read()');
  const reset = () => js('window.__phedit.perf.reset()');

  const stats = (samples) => {
    const sorted = [...samples].sort((a, b) => a - b);
    const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
    const mean = sorted.reduce((sum, v) => sum + v, 0) / sorted.length;
    return { n: sorted.length, mean, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) };
  };

  const baseline = () => {
    ok(fs.existsSync(BASELINE_FILE),
      'a baseline exists (run `PERF_UPDATE=update npm run test:perf` once)');
    return JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
  };

  const mergeBaseline = (partial) => {
    if (!UPDATE) return;
    const previous = fs.existsSync(BASELINE_FILE)
      ? JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')) : {};
    const merged = { ...previous, ...partial };
    fs.mkdirSync(path.dirname(BASELINE_FILE), { recursive: true });
    fs.writeFileSync(BASELINE_FILE, `${JSON.stringify(merged, null, 2)}\n`);
    console.log(`     recorded ${path.relative(process.cwd(), BASELINE_FILE)}: `
      + `${JSON.stringify(partial)}`);
  };

  // A regression is "more than 1.5x the baseline, or more than +N ms", so a
  // noisy laptop does not fail the suite for a 0.3 ms wobble.
  const within = (label, measured, base, slack) => {
    const allowed = Math.max(base * 1.5, base + slack);
    ok(measured <= allowed,
      `${label}: ${measured.toFixed(2)} ms exceeds ${allowed.toFixed(2)} ms `
      + `(baseline ${base.toFixed(2)}, slack ${slack})`);
  };

  // One key in flight at a time: with pipelined typing an echo can be caused by
  // the previous key, which makes per-key attribution meaningless. The gap is
  // generous (2-4 frames) so a slow echo is not silently merged into the next
  // sample.
  const paced = async (keys, gapMs = 80) => {
    await reset();
    for (const key of keys) {
      await press(key);
      await sleep(gapMs);
    }
    await sleep(150);
    return read();
  };

  const report = (label, samples, push, n = samples.length) => {
    const s = stats(samples);
    const p = stats(push);
    console.log(`     ${label}: n=${n} mean=${s.mean.toFixed(2)} p50=${s.p50.toFixed(2)} `
      + `p95=${s.p95.toFixed(2)} max=${s.max.toFixed(2)} ms `
      + `(engine->page p50 ${p.p50.toFixed(2)} ms)`);
    return s;
  };

  describe('perf: typing latency', () => {
    perfIt('insert-mode echo latency stays inside the budget', async () => {
      await press('i');
      await type('warm up the renderer');
      await press('Escape');
      await sleep(150);
      await clear();
      await press('i');

      const keys = 'the quick brown fox jumps'.split('');
      const raw = await paced(keys);
      const s = report('buffer echo', raw.key, raw.push, keys.length);
      ok(s.n >= keys.length - 2, `collected ${s.n} of ${keys.length} keystroke samples`);
      ok(s.p50 < FRAME_MS, `p50 ${s.p50.toFixed(2)} ms is inside one frame`);
      ok(s.p95 < FRAME_MS, `p95 ${s.p95.toFixed(2)} ms is inside one frame`);

      const measured = {
        keystrokeP50: Number(s.p50.toFixed(3)),
        keystrokeP95: Number(s.p95.toFixed(3)),
        keystrokeMean: Number(s.mean.toFixed(3)),
      };
      if (UPDATE) mergeBaseline(measured);
      else {
        const base = baseline();
        within('keystroke p50', measured.keystrokeP50, base.keystrokeP50, 2);
        within('keystroke p95', measured.keystrokeP95, base.keystrokeP95, 3);
      }
    });

    perfIt('typing stays fast at the end of a five hundred line buffer', async () => {
      await lua('vim.api.nvim_buf_set_lines(0, 0, -1, true, '
        + 'vim.tbl_map(function(i) return "line " .. i end, vim.fn.range(1, 500)))');
      await expect({ lineCount: 500 });
      await press('i');

      const keys = 'still responsive here'.split('');
      const raw = await paced(keys);
      const s = report('buffer echo (500 lines)', raw.key, raw.push, keys.length);
      ok(s.p95 < FRAME_MS * 2, `p95 ${s.p95.toFixed(2)} ms under two frames`);
    });
  });

  describe('perf: terminal', () => {
    perfIt('terminal echo latency, and the cost of a flood of output', async () => {
      // Buffer typing is compared in the test above; a terminal adds a pty round
      // trip (the shell has to echo) and a much higher delta rate. Both are
      // measured so "terminal feels slow" can be attributed to the right layer.
      await cmd('terminal');
      await waitFor((f) => f.name.startsWith('term://'), 'the terminal to open', 8000);
      await sleep(800); // let the shell print its prompt
      // `:terminal` leaves you in Terminal-Normal mode (Neovim behaviour, see
      // test/functional/terminal/buffer_spec.lua); `i` enters Terminal-Job.
      await expect({ mode: 'nt' });
      await press('i');
      await expect({ mode: 't' });

      // Measure the *echo* directly: in grid mode a key resolves on the first
      // patch that bumps the revision, and in a terminal that can be the prompt
      // redraw rather than the echoed character. The echoed glyph and the
      // terminal caret arrive together, and the caret is observable even for a
      // trailing space (which the grid row trims), so wait for the caret to
      // advance.
      const echoes = [];
      for (const ch of 'echo phedit') {
        const before = await snapshot();
        const at = performance.now();
        await press(ch);
        // Poll tightly: `waitFor`'s 20 ms granularity would dominate the number.
        for (let i = 0; i < 1500; i++) {
          const f = await snapshot();
          if (f.caret.row > before.caret.row
            || (f.caret.row === before.caret.row && f.caret.col > before.caret.col)) break;
          await sleep(2);
        }
        echoes.push(performance.now() - at);
      }
      await press('Enter');
      await sleep(300);
      const echo = stats(echoes);
      ok(echo.n >= 10, `collected ${echo.n} terminal echoes`);
      console.log(`     terminal echo (pty): n=${echo.n} mean=${echo.mean.toFixed(2)} `
        + `p50=${echo.p50.toFixed(2)} p95=${echo.p95.toFixed(2)} max=${echo.max.toFixed(2)} ms`);
      ok(echo.p95 < FRAME_MS * 4, `terminal echo p95 ${echo.p95.toFixed(2)} ms under 4 frames`);

      // A flood of output, like `ls` in a big directory: time from Enter to the
      // last line being *visible*, and what the push path costs. The suspect for
      // terminal slowness is the per-delta push (get_lines + state + IPC), not
      // rendering - frame cost is measured separately below.
      await reset();
      const typedAt = Date.now();
      await type('seq 1 400');
      const typedFor = Date.now() - typedAt;
      const started = Date.now();
      await press('Enter');
      await waitFor((f) => f.lines.some((line) => line.trim() === '400'),
        'the last line of the flood', 8000);
      const settled = Date.now() - started;
      await sleep(300);
      console.log(`     typing 10 keys took ${typedFor} ms`);

      const after = await read();
      const flood = stats(after.render);
      console.log(`     terminal flood: settle=${settled} ms frames=${flood.n} `
        + `frame mean=${flood.mean.toFixed(2)} max=${flood.max.toFixed(2)} ms `
        + `pushes: lines=${after.pushes.lines} state=${after.pushes.state} ui=${after.pushes.ui}`);
      ok(flood.mean < FRAME_MS, `flood frame mean ${flood.mean.toFixed(2)} ms under a frame`);
      // Report the push volume: this is the number the grid rewrite must not
      // make worse, and the number to batch if it is the bottleneck.
      ok(after.pushes.lines >= 1, 'line pushes were recorded');

      // Typing *after* the flood, with the terminal's scrollback full: this is
      // where "terminal feels slow after ls" would show up. Same paced keys as
      // the buffer test, so the numbers are comparable.
      const keys = 'after the flood'.split('');
      const later = await paced(keys, 120);
      const late = report('terminal echo (post-flood)', later.key, later.push, keys.length);
      ok(late.p95 < FRAME_MS * 3,
        `post-flood echo p95 ${late.p95.toFixed(2)} ms under three frames`);
    });
  });

  describe('perf: frame cost', () => {
    perfIt('a full screen redraw costs a fraction of a frame', async () => {
      const { visibleRows, gridCols } = await snapshot();
      // Every row full of text: the worst case for quads and atlas uploads.
      await lua(`vim.api.nvim_buf_set_lines(0, 0, -1, true, vim.tbl_map(function(i)
        return string.rep("x", ${Math.max(20, gridCols - 20)}) .. " " .. i
        end, vim.fn.range(1, ${visibleRows * 3})))`);
      await expect({ lineCount: visibleRows * 3 });
      await press('G');
      await sleep(150);

      // Deterministic burst: 60 explicit frames, no vsync or rAF coalescing.
      await reset();
      await js(`(() => {
        const r = window.__textRenderer;
        for (let i = 0; i < 60; i++) { r.invalidate(); r.render(); }
        return 'ok';
      })()`);

      const s = stats((await read()).render);
      // A frame costs cells, and the grid size follows the font's line height:
      // record the cell count and gate the cost per 1000 cells as well as the
      // absolute number, so a geometry change is not mistaken for a slowdown.
      const cells = await js(`(() => {
        const L = window.__textRenderer.layout;
        return L.cols * L.rows;
      })()`);
      const per1k = s.mean * 1000 / cells;
      ok(s.n >= 50, `measured ${s.n} frames`);
      console.log(`     frame: n=${s.n} mean=${s.mean.toFixed(2)} p95=${s.p95.toFixed(2)} `
        + `max=${s.max.toFixed(2)} ms over ${cells} cells `
        + `(${per1k.toFixed(3)} ms per 1000)`);
      ok(s.mean < FRAME_MS / 2, `mean frame ${s.mean.toFixed(2)} ms is under half a frame`);

      if (UPDATE) {
        mergeBaseline({ frameMean: Number(s.mean.toFixed(3)), cells,
          framePer1k: Number(per1k.toFixed(3)) });
      } else {
        within('frame mean', s.mean, baseline().frameMean, 2);
        within('frame mean per 1000 cells', per1k, baseline().framePer1k, 0.25);
      }
    });

    perfIt('samples are bounded', async () => {
      await sleep(100);
      const after = await read();
      ok(after.render.length <= 2000, 'render samples are capped');
      ok(after.key.length <= 500, 'keystroke samples are capped');
    });
  });
};

'use strict';

// Record real `ext_linegrid` redraw batches from an embedded Neovim, so the grid
// model can be unit tested against what Neovim actually sends instead of what we
// think it sends.
//
//   node tools/capture-ui.js            # write test/fixtures/ui/*.json
//   node tools/capture-ui.js --check    # re-record and diff (determinism gate)
//
// Sessions are fixed: `-u NONE`, a fixed grid size, a fixed document, input
// driven through `nvim_input` (the same path the app uses), and no timers. That
// makes the output byte-identical across runs; `--check` proves it.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { NvimRpc } = require('../src/main/nvim-rpc');
const { resolveNvim } = require('../src/main/nvim-backend');

const OUT_DIR = path.join(__dirname, '..', 'test', 'fixtures', 'ui');
const COLS = 50;
const ROWS = 12;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Each step is one chunk of typed input, captured after the screen settles.
const DOC = ['this is very interesting.', '', '', '', '', '', '', '', '', '', '', ''];
const LONG = 'a line long enough that wrap has to break it somewhere sensible, with words.';

const SESSIONS = [
  {
    name: 'number-statusline',
    lines: DOC,
    // Two steps so the fixture ends after the command ran, not mid-cmdline.
    steps: [':set number', '<CR>'],
  },
  {
    name: 'insert',
    lines: ['', ''],
    steps: ['ihello there'], // ends in insert mode: mode line + bar caret
  },
  {
    name: 'visual-mode',
    lines: ['one', 'two'],
    steps: ['v', 'l'], // ends in visual mode: V-LINE/VISUAL message + count
  },
  {
    name: 'wrap',
    // 'wrap' alone breaks at the last character that fits (mid-word); breaking
    // at whitespace needs 'linebreak'. Both are captured, because the renderer
    // must not assume either.
    lines: [LONG],
    steps: ['$'],
  },
  {
    name: 'linebreak',
    lines: [LONG],
    steps: [':set linebreak', '<CR>', '$'],
  },
  {
    name: 'cmdline',
    lines: ['one'],
    steps: [':set nonumber'],
  },
  {
    name: 'message',
    lines: ['one'],
    steps: [':boguscommand<CR>'],
  },
];

async function capture(session) {
  const file = path.join(os.tmpdir(), `phedit-capture-${session.name}.txt`);
  fs.writeFileSync(file, `${session.lines.join('\n')}\n`);

  const proc = spawn(resolveNvim(), ['--embed', '-n', '-u', 'NONE', '-i', 'NONE', file], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = new NvimRpc(proc);
  const events = [];
  rpc.on('redraw', (payload) => {
    for (const event of payload) events.push(event);
  });

  try {
    const [, meta] = await rpc.request('nvim_get_api_info');
    // The target configuration: linegrid without ext_cmdline/ext_messages, so
    // Neovim draws the cmdline, messages, statusline and mode line into the grid.
    await rpc.request('nvim_ui_attach', [COLS, ROWS, { ext_linegrid: true, rgb: true }]);
    await settle(events);

    for (const keys of session.steps) {
      await rpc.request('nvim_input', [keys]);
      await settle(events);
    }

    return {
      name: session.name,
      cols: COLS,
      rows: ROWS,
      nvim: `${meta.version.major}.${meta.version.minor}.${meta.version.patch}`,
      lines: session.lines,
      steps: session.steps,
      events,
    };
  } finally {
    try { rpc.close(); } catch { /* gone */ }
    fs.rmSync(file, { force: true });
  }
}

/** Wait until a flush arrived and nothing new has been sent for ~60 ms. */
async function settle(events, quietMs = 60) {
  let last = -1;
  let quiet = 0;
  for (let i = 0; i < 200; i++) {
    await sleep(10);
    const count = events.length;
    if (count === last) {
      quiet += 10;
      if (quiet >= quietMs && events.slice(-3).some((e) => e[0] === 'flush')) return;
    } else {
      last = count;
      quiet = 0;
    }
  }
  throw new Error('redraw never settled');
}

/** Compare a freshly recorded session with the file on disk. */
function differs(a, b) {
  const sa = JSON.stringify(a);
  const sb = JSON.stringify(b);
  if (sa === sb) return null;
  let i = 0;
  while (i < sa.length && i < sb.length && sa[i] === sb[i]) i++;
  return `first difference at character ${i}:\n  recorded: ${sa.slice(Math.max(0, i - 60), i + 120)}`
    + `\n  on disk : ${sb.slice(Math.max(0, i - 60), i + 120)}`;
}

(async () => {
  const check = process.argv.includes('--check');
  fs.mkdirSync(OUT_DIR, { recursive: true });
  let failures = 0;

  for (const session of SESSIONS) {
    const recorded = await capture(session);
    const file = path.join(OUT_DIR, `${session.name}.json`);

    if (check) {
      const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const difference = differs(`${JSON.stringify(recorded, null, 1)}\n`, existing);
      if (difference) {
        console.log(`FAIL ${session.name}: recorded events are not deterministic`);
        console.log(`     ${difference}`);
        failures++;
      } else {
        console.log(`ok   ${session.name}`);
      }
      continue;
    }

    fs.writeFileSync(file, `${JSON.stringify(recorded, null, 1)}\n`);
    const bytes = fs.statSync(file).size;
    console.log(`ok   ${session.name}: ${recorded.events.length} events, ${(bytes / 1024).toFixed(1)} kB`);
  }

  if (failures) process.exit(1);
  setTimeout(() => process.exit(0), 50);
})();

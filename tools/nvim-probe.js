'use strict';

// Standalone probes of Neovim's msgpack-rpc behaviour, using the open source
// node client (`neovim`, a devDependency) rather than the app's own client.
// Run: node tools/nvim-probe.js
//
// It re-derives the facts documented in docs/nvim-rpc.md, so they can be
// re-checked against a different Neovim version or platform.

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const net = require('node:net');

const say = (...args) => fs.writeSync(1, `${args.join(' ')}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The client patches the global console at require time (into a silent winston
// logger). Keep the originals; `say` uses fs directly to be immune.
const { attach } = require('neovim');

const silentLogger = { level: 'error', info() {}, warn() {}, error() {}, debug() {} };
const ARGS = ['--embed', '-n', '-u', 'NONE', '-i', 'NONE'];

function startEmbed() {
  const proc = spawn(process.env.NVIM_BIN || 'nvim', ARGS, { stdio: ['pipe', 'pipe', 'pipe'] });
  return { proc, nvim: attach({ proc, options: { logger: silentLogger } }) };
}

async function withTimeout(promise, ms, label) {
  return Promise.race([
    promise.then((value) => ({ ok: true, value })),
    sleep(ms).then(() => ({ ok: false, value: label })),
  ]);
}

/** Does an embedded instance process keys, and can it answer nvim_get_mode? */
async function inputMatrix(label, nvim, stop) {
  const buf = await nvim.request('nvim_get_current_buf');
  await nvim.request('nvim_buf_set_lines', [buf, 0, -1, true, ['alpha']]);
  await nvim.request('nvim_input', ['iZZ']);
  await sleep(80);
  const viaInput = await nvim.request('nvim_buf_get_lines', [buf, 0, -1, true]);
  await nvim.request('nvim_feedkeys', ['iYY', 'x', false]);
  await sleep(80);
  const viaFeed = await nvim.request('nvim_buf_get_lines', [buf, 0, -1, true]);
  const mode = await withTimeout(nvim.request('nvim_get_mode'), 1500, 'HANG');
  stop();
  say(`${label.padEnd(28)} nvim_input -> ${JSON.stringify(viaInput)}  ` +
      `feedkeys(x) -> ${JSON.stringify(viaFeed)}  get_mode -> ` +
      (mode.ok ? JSON.stringify(mode.value) : mode.value));
}

(async () => {
  // ---------------------------------------------------------------- latency
  {
    const t0 = performance.now();
    const { proc, nvim } = startEmbed();
    const info = await nvim.request('nvim_get_api_info');
    const [chan, meta] = info;
    say(`api_info after ${(performance.now() - t0).toFixed(1)} ms, chan ${chan}, ` +
        `nvim ${meta.version.major}.${meta.version.minor}.${meta.version.patch}`);

    let t = performance.now();
    for (let i = 0; i < 500; i++) await nvim.request('nvim_eval', ['1+1']);
    say(`sequential round trip: ${((performance.now() - t) / 500).toFixed(3)} ms`);

    t = performance.now();
    for (let i = 0; i < 100; i++) await nvim.request('nvim_input', ['x']);
    say(`100x nvim_input: ${(performance.now() - t).toFixed(1)} ms`);
    proc.kill();
    await sleep(100);
  }

  // -------------------------------------------------- input / mode matrix
  say('\n-- does headless nvim process input? --');
  {
    const { proc, nvim } = startEmbed();
    await nvim.request('nvim_command', ['enew']);
    await inputMatrix('--embed, no UI', nvim, () => proc.kill());
    await sleep(100);
  }
  {
    const { proc, nvim } = startEmbed();
    await nvim.request('nvim_ui_attach', [80, 24, { ext_linegrid: true, rgb: true }]);
    await nvim.request('nvim_command', ['enew']);
    await inputMatrix('--embed + ui_attach', nvim, () => proc.kill());
    await sleep(100);
  }
  {
    const sock = `/tmp/phedit-probe-${process.pid}.sock`;
    try { fs.unlinkSync(sock); } catch { /* not there */ }
    const proc = spawn(process.env.NVIM_BIN || 'nvim',
      ['--headless', '--listen', sock, '-n', '-u', 'NONE', '-i', 'NONE'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    for (let i = 0; i < 100 && !fs.existsSync(sock); i++) await sleep(20);
    const nvim = attach({ socket: sock, options: { logger: silentLogger } });
    await nvim.request('nvim_get_api_info');
    await nvim.request('nvim_command', ['enew']);
    await inputMatrix('--headless --listen', nvim, () => {
      proc.kill();
      try { fs.unlinkSync(sock); } catch { /* ignore */ }
    });
    await sleep(100);
  }

  // --------------------------------------------------- buffer update deltas
  say('\n-- buffer update callback (Lua, nvim 0.11) --');
  {
    const { proc, nvim } = startEmbed();
    await nvim.request('nvim_ui_attach', [80, 24, { ext_linegrid: true, rgb: true }]);
    await nvim.request('nvim_command', ['enew']);
    const buf = await nvim.request('nvim_get_current_buf');
    const chan = (await nvim.request('nvim_get_api_info'))[0];
    const deltas = [];
    nvim.on('notification', (method, args) => {
      if (method === 'probe:lines') deltas.push(args[0]);
    });
    const wired = await nvim.request('nvim_exec_lua', [`
      local chan = ...
      vim.api.nvim_buf_attach(vim.api.nvim_get_current_buf(), false, {
        on_lines = function(_, b, tick, first, last, new_last)
          -- 0.11: the text is NOT passed, read it back; and note the arg order
          local data = vim.api.nvim_buf_get_lines(b, first, new_last, false)
          vim.rpcnotify(chan, 'probe:lines',
            { tick = tick, first = first, last = last, new_last = new_last, data = data })
        end,
      })
      return true
    `, [chan]]);
    say(`attach ok: ${JSON.stringify(wired)}`);

    await nvim.request('nvim_buf_set_lines', [buf, 0, -1, true, ['a', 'b', 'c']]);
    await sleep(80);
    deltas.length = 0;
    await nvim.request('nvim_buf_set_lines', [buf, 0, 1, true, []]);  // delete line 1
    await sleep(80);
    const total = await nvim.request('nvim_buf_get_lines', [buf, 0, -1, true]);
    say(`delete delta: ${JSON.stringify(deltas[0])}`);
    say(`buffer after delete: ${JSON.stringify(total)} ` +
        '(delete count is last - first, NOT new_last - first)');

    await nvim.request('nvim_buf_set_lines', [buf, 0, -1, true,
      Array.from({ length: 2000 }, (_, i) => `line ${i}`)]);
    await sleep(150);
    const t = performance.now();
    const all = await nvim.request('nvim_buf_get_lines', [buf, 0, -1, true]);
    say(`full get_lines of ${all.length} lines: ${(performance.now() - t).toFixed(2)} ms`);
    proc.kill();
    await sleep(100);
  }

  say('\ndone');
  process.exit(0);
})().catch((err) => {
  say('FAILED', err && err.stack);
  process.exit(1);
});

// Keep `net` referenced for readers looking for the socket variant above.
void net;

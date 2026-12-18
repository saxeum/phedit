'use strict';

// Neovim as the editing engine, driven over msgpack-rpc.
// See docs/nvim-rpc.md for the measurements and the reasoning behind each step.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createClient } = require('nvim-lib');
const { THEME_LUA } = require('./theme');

// Installed once with nvim_exec_lua. Pushes line deltas and cursor/mode state
// to `chan` (our own connection).
//
// Nvim 0.11 Lua signature is (event, buf, tick, first, last, new_last, bytes):
// the new text is NOT passed, it has to be read back inside the callback.
const LUA_WIRING = `
local chan = ...

local group = vim.api.nvim_create_augroup('Phedit', { clear = true })
local buf = vim.api.nvim_get_current_buf()

local push_state, on_lines, schedule_state

push_state = function()
  local cur = vim.api.nvim_win_get_cursor(0)
  vim.rpcnotify(chan, 'phedit:state', {
    mode = vim.api.nvim_get_mode().mode,
    row = cur[1],
    col = cur[2],
    modified = vim.bo[buf].modified,
    name = vim.api.nvim_buf_get_name(buf),
  })
end

-- One delta per event-loop turn, covering the union of the changed ranges.
--
-- Terminal output (a big 'ls', build logs) fires one on_lines per changed line, and
-- reading the range back for each of them is the per-line cost that made
-- terminal output feel heavy. Merging the ranges and reading once per tick has
-- the same effect on the view (the *union* of the changes is replaced by the
-- buffer's current content) for a fraction of the calls.
local dirty = nil
local lines_scheduled = false

local function flush_lines()
  lines_scheduled = false
  local d = dirty
  if not d then return end
  dirty = nil
  -- The turn can outlive the buffer (a terminal job exits, :bwipeout, :e):
  -- reading a dead buffer raises, and the error would be *drawn* by the very
  -- screen we are wiring up.
  if not vim.api.nvim_buf_is_valid(d.buf) then return end
  local ok, data = pcall(vim.api.nvim_buf_get_lines, d.buf, d.first, d.new_last, false)
  if not ok then return end
  pcall(vim.rpcnotify, chan, 'phedit:lines', {
    tick = d.tick, first = d.first, last = d.last, new_last = d.new_last, data = data,
  })
end

local function schedule_lines()
  if lines_scheduled then return end
  lines_scheduled = true
  vim.schedule(flush_lines)
end

on_lines = function(_, b, tick, first, last, new_last)
  if not dirty then
    dirty = { buf = b, tick = tick, first = first, last = last, new_last = new_last }
  else
    dirty.buf = b
    dirty.tick = tick
    dirty.first = math.min(dirty.first, first)
    dirty.last = math.max(dirty.last, last)
    dirty.new_last = math.max(dirty.new_last, new_last)
  end
  schedule_lines()
  schedule_state()
end

local state_scheduled = false
schedule_state = function()
  if state_scheduled then return end
  state_scheduled = true
  vim.schedule(function()
    state_scheduled = false
    push_state()
  end)
end

-- :e / :e! reload the buffer, which *detaches* the buffer callbacks. Re-attach
-- and ask for a full resync, otherwise the reloaded text (and every later edit)
-- would stay invisible to the app while nvim's buffer moved on.
local attached = true
local function attach(b)
  buf = b
  attached = true
  vim.api.nvim_buf_attach(b, false, {
    on_lines = on_lines,
    on_detach = function(_, detached) if detached == buf then attached = false end end,
  })
end

attach(buf)

vim.api.nvim_create_autocmd(
  { 'CursorMoved', 'CursorMovedI', 'ModeChanged', 'TextChanged', 'TextChangedI', 'BufWritePost' },
  { group = group, callback = push_state })

vim.api.nvim_create_autocmd('VimLeavePre', {
  group = group,
  callback = function() vim.rpcnotify(chan, 'phedit:quit', {}) end,
})

vim.api.nvim_create_autocmd({ 'BufEnter', 'BufReadPost' }, {
  group = group,
  callback = function()
    local b = vim.api.nvim_get_current_buf()
    if b ~= buf or not attached then
      attach(b)
      vim.rpcnotify(chan, 'phedit:reload', {})
    end
    push_state()
  end,
})

push_state()

-- A GUI must let Neovim drive the window title: 'title' is off by default, and
-- without it nvim never says what a terminal window would be called. Setting it
-- here (after the UI attached) also makes nvim send the current title, because
-- the startup title was computed before this UI existed.
vim.cmd('set title')
`;

/** Concatenate the [attr, text] chunk lists used by the UI protocol. */
const flattenChunks = (chunks) => (Array.isArray(chunks)
  ? chunks.map((chunk) => (Array.isArray(chunk) ? chunk[1] : '')).join('')
  : '');

function debugLog(...args) {
  if (!process.env.DEBUG) return;
  fs.writeSync(2, `[nvim-backend] ${args.join(' ')}\n`);
}

// nvim children must never outlive the app: app.exit() (tests) and crashes skip
// before-quit, which is where a clean shutdown happens.
const liveChildren = new Set();
process.once('exit', () => {
  for (const child of liveChildren) {
    try { child.kill(); } catch { /* already gone */ }
  }
});

/** Find an nvim binary: NVIM_BIN, then PATH, then the usual install dirs. */
function resolveNvim() {
  if (process.env.NVIM_BIN) return process.env.NVIM_BIN;
  const candidates = [];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, 'nvim'), path.join(dir, 'nvim.exe'));
  }
  candidates.push('/opt/homebrew/bin/nvim', '/usr/local/bin/nvim', '/usr/bin/nvim');
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* keep looking */ }
  }
  return 'nvim';
}

/**
 * Start a headless Nvim and wire its events to the given callbacks.
 * @param {object} opts
 * @param {number} [opts.cols]
 * @param {number} [opts.rows]
 * @param {(delta: object) => void} opts.onLines
 * @param {(state: object) => void} opts.onState
 * @param {() => void} opts.onReload
 * @param {(msg: string) => void} [opts.onError]
 */
// "Factory defaults": `--clean` skips user config and shada, excludes user
// directories from 'runtimepath', and - unlike `-u NONE -i NONE` - **loads the
// builtin plugins** (netrw, matchit, ...). That is what a fresh Neovim install
// does, so `:e .` browses a directory exactly as it would for a user. `-n` adds
// "no swap files", which `--clean` does not imply.
const SAFE_ARGS = ['--embed', '--clean', '-n'];

async function startNvim({
  cols = 80, rows = 24, file = null, args = SAFE_ARGS, startupTimeoutMs = 0,
  onLines, onState, onReload, onGrid, onExit, onError,
}) {
  const bin = resolveNvim();
  const startedAt = Date.now();
  // Passing the file (even one that does not exist yet) is what makes it a
  // *named* buffer, so `:w` / `:wq` behave exactly as in Neovim.
  const spawnArgs = args.slice();
  if (!spawnArgs.includes('--embed')) spawnArgs.unshift('--embed');
  if (file) spawnArgs.push(file);
  const proc = spawn(bin, spawnArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
  // A user config that never returns (a blocking prompt, a sleep) means nvim
  // never reaches its event loop, so `nvim_get_api_info` would wait forever.
  // Kill it and let the caller fall back instead of showing a blank window.
  const deadline = startupTimeoutMs > 0
    ? setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, startupTimeoutMs)
    : null;
  liveChildren.add(proc);
  proc.on('exit', () => liveChildren.delete(proc));
  proc.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text && !/Finished\./.test(text)) console.warn('[nvim]', text);
  });
  proc.on('error', (err) => onError && onError(err.message));
  proc.on('exit', (code, signal) => onExit && onExit({ code, signal }));

  // The client does not own the child: phedit spawns it above (it needs the same
  // process for the startup deadline and for liveChildren), so hand it over.
  const rpc = createClient({ proc });
  rpc.onNotify('phedit:lines', (params) => onLines(params && params[0]));
  rpc.onNotify('phedit:state', (params) => onState(params && params[0]));
  rpc.onNotify('phedit:reload', () => onReload && onReload());

  // One patch per `flush`. Wire format (see :h ui-events): the notification
  // carries one array of events, and each event is `[name, args, args, ...]` -
  // repeated events of the same kind share one name and carry several argument
  // tuples (`grid_line` does this). The events go to the page raw and are
  // translated there by src/ui-events.js, so the backend stays a transport.
  let gridBatch = [];
  rpc.onNotify('redraw', (events) => {
    if (!Array.isArray(events)) return;
    gridBatch.push(...events);
    let flushAt = gridBatch.findIndex((event) => event[0] === 'flush');
    while (flushAt >= 0) {
      const patch = gridBatch.slice(0, flushAt + 1);
      gridBatch = gridBatch.slice(flushAt + 1);
      if (onGrid) onGrid(patch);
      flushAt = gridBatch.findIndex((event) => event[0] === 'flush');
    }
    // A redraw that never flushes must not grow without bound.
    if (gridBatch.length > 20000) gridBatch = [];
  });

  const apiInfo = await rpc.request('nvim_get_api_info');
  const chan = apiInfo[0];
  const version = apiInfo[1].version;
  debugLog(`ready in ${Date.now() - startedAt}ms (${bin}) chan ${chan}`);

  // A fresh --embed instance with no file starts with an *unloaded* buffer:
  // activate one, otherwise nvim_buf_get_lines returns [] and buffer attach is
  // a no-op. With a file argument the buffer is already loaded - running
  // :enew there would silently throw the file away (and lose the name that
  // makes :w / :wq work).
  if (!file) await rpc.request('nvim_command', ['enew']);

  // Required. Without an attached UI, nvim never consumes nvim_input (keys are
  // queued forever) and blocking requests such as nvim_get_mode never return.
  // It also gives nvim the columns/lines that wrap/textwidth are derived from.
  // ext_cmdline/ext_messages hand us the cmdline and message text instead of
  // letting nvim draw (and then lose) them in a grid we do not render.
  // No ext_cmdline/ext_messages: Neovim draws the command line, messages,
  // statusline and mode line into the grid itself, which is the point.
  await rpc.request('nvim_ui_attach', [cols, rows, {
    ext_linegrid: true,
    rgb: true,
    ext_multigrid: false,
    ext_popupmenu: false,
    ext_hlstate: false,
  }]);

  // The theme is appended to the wiring: Tokyo Night Storm when the user has no
  // colorscheme, plus `syntax on` / `filetype on`, which a stock instance lacks.
  await rpc.request('nvim_exec_lua', [LUA_WIRING + THEME_LUA, [chan]]);
  if (deadline) clearTimeout(deadline);
  debugLog(`wired up in ${Date.now() - startedAt}ms`);

  const snapshot = async () => {
    const buf = await rpc.request('nvim_get_current_buf');
    const [lines, cur, modeOpts] = await Promise.all([
      rpc.request('nvim_buf_get_lines', [buf, 0, -1, true]),
      rpc.request('nvim_win_get_cursor', [0]),
      rpc.request('nvim_get_mode'),
    ]);
    return {
      lines,
      state: {
        mode: modeOpts.mode,
        row: cur[0],   // nvim_win_get_cursor returns [row (1-based), col (bytes)]
        col: cur[1],
        modified: await rpc.request('nvim_get_option_value', ['modified', { buf }]),
        name: await rpc.request('nvim_buf_get_name', [buf]),
      },
    };
  };

  return {
    version: `nvim ${version.major}.${version.minor}.${version.patch}`,
    file,
    input: (keys) => { if (keys) rpc.request('nvim_input', [keys]).catch(() => {}); },
    resize: (c, r) => {
      rpc.request('nvim_ui_try_resize', [Math.max(1, c), Math.max(1, r)]).catch(() => {});
    },
    setCursor: (row, byteCol) => {
      rpc.request('nvim_win_set_cursor', [0, [row + 1, byteCol]]).catch(() => {});
    },
    paste: (text) => {
      // crlf = true normalises CRLF, phase = -1 means "one complete paste".
      rpc.request('nvim_paste', [text, true, -1]).catch(() => {});
    },
    mouse: (button, action, modifier, row, col) => {
      rpc.request('nvim_input_mouse', [button, action, modifier || '', 0, row, col])
        .catch(() => {});
    },
    snapshot,
    command: (cmd) => rpc.request('nvim_command', [cmd]),
    execLua: (code, args = []) => rpc.request('nvim_exec_lua', [code, args]),
    stop: () => rpc.close(),
  };
}

/**
 * Does a configuration start? Runs the same arguments headless with `-c qall`
 * and a deadline. A config that blocks startup (a prompt, a sleep) never exits,
 * so the probe is killed and reported as false.
 *
 * A probe rather than "spawn the real engine, kill it, spawn again": a second
 * engine spawned into Electron right after a SIGKILLed one died on its own with
 * exit code 1 (no stderr, reproduced twice, not in Node), and a single spawn is
 * the more predictable contract.
 *
 * @returns {Promise<boolean>} true when nvim started and quit cleanly
 */
async function probeConfig(args, timeoutMs = 5000) {
  const bin = resolveNvim();
  const probeArgs = args.filter((arg) => arg !== '--embed');
  if (!probeArgs.includes('--headless')) probeArgs.unshift('--headless');
  probeArgs.push('-c', 'qall');
  const proc = spawn(bin, probeArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr += String(chunk); });

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* gone */ }
      resolve(false);
    }, timeoutMs);
    proc.on('error', () => { clearTimeout(timer); resolve(false); });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0 && stderr.trim()) debugLog(`config probe stderr: ${stderr.trim()}`);
      resolve(code === 0);
    });
  });
}

module.exports = { startNvim, resolveNvim, probeConfig, SAFE_ARGS };

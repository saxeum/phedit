'use strict';

// Neovim as the editing engine, driven over msgpack-rpc.
// See docs/nvim-rpc.md for the measurements and the reasoning behind each step.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { NvimRpc } = require('./nvim-rpc');

// Installed once with nvim_exec_lua. Pushes line deltas and cursor/mode state
// to `chan` (our own connection).
//
// Nvim 0.11 Lua signature is (event, buf, tick, first, last, new_last, bytes):
// the new text is NOT passed, it has to be read back inside the callback.
const LUA_WIRING = `
local chan = ...

local group = vim.api.nvim_create_augroup('Phedit', { clear = true })
local buf = vim.api.nvim_get_current_buf()

local push_state, on_lines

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

on_lines = function(_, b, tick, first, last, new_last)
  local data = vim.api.nvim_buf_get_lines(b, first, new_last, false)
  vim.rpcnotify(chan, 'phedit:lines', {
    tick = tick, first = first, last = last, new_last = new_last, data = data,
  })
  push_state()
end

vim.api.nvim_buf_attach(buf, false, { on_lines = on_lines })

vim.api.nvim_create_autocmd(
  { 'CursorMoved', 'CursorMovedI', 'ModeChanged', 'TextChanged', 'TextChangedI', 'BufWritePost' },
  { group = group, callback = push_state })

vim.api.nvim_create_autocmd('VimLeavePre', {
  group = group,
  callback = function() vim.rpcnotify(chan, 'phedit:quit', {}) end,
})

vim.api.nvim_create_autocmd('BufEnter', {
  group = group,
  callback = function()
    local b = vim.api.nvim_get_current_buf()
    if b ~= buf then
      buf = b
      vim.api.nvim_buf_attach(buf, false, { on_lines = on_lines })
      vim.rpcnotify(chan, 'phedit:reload', {})
    end
    push_state()
  end,
})

push_state()
`;

/** Concatenate the [attr, text] chunk lists used by the UI protocol. */
const flattenChunks = (chunks) => (Array.isArray(chunks)
  ? chunks.map((chunk) => (Array.isArray(chunk) ? chunk[1] : '')).join('')
  : '');

function debugLog(...args) {
  if (!process.env.DEBUG) return;
  fs.writeSync(2, `[nvim-backend] ${args.join(' ')}\n`);
}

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
async function startNvim({
  cols = 80, rows = 24, file = null,
  onLines, onState, onReload, onUi, onExit, onError,
}) {
  const bin = resolveNvim();
  const startedAt = Date.now();
  // Passing the file (even one that does not exist yet) is what makes it a
  // *named* buffer, so `:w` / `:wq` behave exactly as in Neovim.
  const args = ['--embed', '-n', '-u', 'NONE', '-i', 'NONE'];
  if (file) args.push(file);
  const proc = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  proc.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text && !/Finished\./.test(text)) console.warn('[nvim]', text);
  });
  proc.on('error', (err) => onError && onError(err.message));
  proc.on('exit', (code, signal) => onExit && onExit({ code, signal }));

  const rpc = new NvimRpc(proc);
  rpc.on('phedit:lines', (params) => onLines(params && params[0]));
  rpc.on('phedit:state', (params) => onState(params && params[0]));
  rpc.on('phedit:reload', () => onReload && onReload());

  // Command line, messages and pending keys (ext_cmdline / ext_messages /
  // msg_showcmd). These are the same events a TUI renders in its bottom rows.
  //
  // Wire format (see :h ui-events / "redraw"): the notification carries one
  // array of events, and *each event is [name, args, args, ...]* - repeated
  // events of the same kind share one name with several argument tuples
  // (grid_line does this). So the interesting payload is `args`, not `event`.
  rpc.on('redraw', (events) => {
    if (!Array.isArray(events) || !onUi) return;
    for (const event of events) {
      if (!Array.isArray(event) || typeof event[0] !== 'string') continue;
      const name = event[0];
      for (const args of event.slice(1)) {
        if (!Array.isArray(args)) continue;
        switch (name) {
          case 'cmdline_show': {
            // [content, pos, firstc, prompt, indent, level, hl_id]
            const [content, pos, firstc, prompt] = args;
            onUi({ cmdline: { text: flattenChunks(content), pos, firstc, prompt } });
            break;
          }
          case 'cmdline_pos':
            onUi({ cmdline: { pos: args[0] } });
            break;
          case 'cmdline_hide':
            onUi({ cmdline: null });
            break;
          case 'msg_show': {
            // [kind, content, replace_last, history]
            const [kind, content, replaceLast] = args;
            onUi({ message: { kind, text: flattenChunks(content), replaceLast } });
            break;
          }
          case 'msg_clear':
            onUi({ message: null });
            break;
          case 'msg_showcmd':
            onUi({ showcmd: flattenChunks(args[0]) });
            break;
          default:
            break;
        }
      }
    }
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
  await rpc.request('nvim_ui_attach', [cols, rows, {
    ext_linegrid: true,
    rgb: true,
    ext_multigrid: false,
    ext_popupmenu: false,
    ext_cmdline: true,
    ext_messages: true,
    ext_hlstate: false,
  }]);

  await rpc.request('nvim_exec_lua', [LUA_WIRING, [chan]]);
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
    snapshot,
    command: (cmd) => rpc.request('nvim_command', [cmd]),
    execLua: (code, args = []) => rpc.request('nvim_exec_lua', [code, args]),
    stop: () => rpc.close(),
  };
}

module.exports = { startNvim, resolveNvim };

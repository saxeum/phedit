'use strict';

// The differential oracle: a plain `nvim --embed` driven with the same key
// notation phedit uses, used as the source of truth for text, cursor and mode.
//
// It deliberately does NOT use nvim-backend.js: the point is to compare the app
// against an independent engine, not against its own wiring. Transport is
// nvim-lib, the client the app itself uses, so the comparison rides the same
// framing; that client has its own suite in its repository.

const { spawn } = require('node:child_process');

const { createClient } = require('nvim-lib');
const { resolveNvim } = require('../../src/main/nvim-backend');
const { toNvimKeys } = require('../../src/renderer/keys');

/** DOM-shaped key spec -> Nvim key notation, exactly as the renderer does it. */
function domKeyToNvim(key) {
  const spec = typeof key === 'string' ? { key } : key;
  return toNvimKeys({
    key: spec.key,
    ctrlKey: Boolean(spec.ctrl),
    metaKey: Boolean(spec.meta),
    altKey: Boolean(spec.alt),
    shiftKey: Boolean(spec.shift),
  });
}

async function start({ file, lines }) {
  const proc = spawn(resolveNvim(), ['--embed', '-n', '-u', 'NONE', '-i', 'NONE', file], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = createClient({ proc });

  try {
    await rpc.request('nvim_get_api_info');
    // A UI must be attached or nvim never consumes input (docs/nvim-rpc.md).
    await rpc.request('nvim_ui_attach', [80, 24, { ext_linegrid: true, rgb: true }]);
    await rpc.request('nvim_command', ['enew']);
    const buf = await rpc.request('nvim_get_current_buf');
    if (lines) await rpc.request('nvim_buf_set_lines', [buf, 0, -1, true, lines]);

    // The mode must be read from inside nvim: `nvim_get_mode` is a blocking
    // request that is not answered while a prefix key (`g`, `r`, `m`, `"`, a
    // count, a text object) is pending. Requests are deferred there too, which
    // is why a read is raced against a short timeout: a pending key has not
    // changed the buffer, the cursor or the mode yet, so the previous state is
    // still the truth.
    const readState = async () => {
      const [mode, cursor, text] = await Promise.all([
        rpc.request('nvim_exec_lua', ['return vim.api.nvim_get_mode().mode', []]),
        rpc.request('nvim_win_get_cursor', [0]),
        rpc.request('nvim_buf_get_lines', [buf, 0, -1, true]),
      ]);
      return { lines: text, row: cursor[0] - 1, byteCol: cursor[1], mode };
    };

    const same = (a, b) => a.mode === b.mode && a.row === b.row && a.byteCol === b.byteCol
      && a.lines.length === b.lines.length && a.lines.every((line, i) => line === b.lines[i]);

    const PENDING = Symbol('pending');
    let prev = await readState();

    return {
      /** Type one DOM-shaped key and return the settled state. */
      async type(key) {
        const nvimKey = domKeyToNvim(key);
        if (!nvimKey) throw new Error(`cannot map key ${JSON.stringify(key)} to Nvim notation`);
        await rpc.request('nvim_input', [nvimKey]);
        // A freshly seeded buffer may still be loading syntax/filetype on the
        // next screen update; settle before the first read of a step.

        // A pending key never answers, so give a slow-but-real answer a second
        // chance before concluding that nothing changed.
        let state = await Promise.race([
          readState(),
          new Promise((resolve) => setTimeout(() => resolve(PENDING), 150)),
        ]);
        if (state === PENDING) {
          state = await Promise.race([
            readState(),
            new Promise((resolve) => setTimeout(() => resolve(PENDING), 600)),
          ]);
        }
        if (state === PENDING) {
          state = prev;
        } else {
          // Input consumption is asynchronous: settle on two identical samples.
          for (let i = 0; i < 40; i++) {
            await new Promise((resolve) => setTimeout(resolve, 15));
            const next = await readState();
            if (same(state, next)) { state = next; break; }
            state = next;
          }
        }

        prev = state;
        return state;
      },

      /**
       * A slower, more patient read, used only when a step looked divergent.
       * Deferred requests are answered once nvim is idle again, so a long look
       * distinguishes "the oracle was still pending" from a real difference.
       */
      async settle() {
        for (let i = 0; i < 6; i++) {
          const state = await Promise.race([
            readState(),
            new Promise((resolve) => setTimeout(() => resolve(PENDING), 500)),
          ]);
          if (state !== PENDING) {
            prev = state;
            return state;
          }
        }
        return prev;
      },

      stop() {
        try { rpc.close(); } catch { /* already gone */ }
      },
    };
  } catch (err) {
    try { rpc.close(); } catch { /* already gone */ }
    throw err;
  }
}

module.exports = { start, domKeyToNvim };

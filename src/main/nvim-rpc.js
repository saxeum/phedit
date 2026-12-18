'use strict';

// A minimal Neovim msgpack-rpc client.
//
// The protocol is tiny: msgpack arrays, the first element is the message type.
//   [0, msgid, method, params]        request
//   [1, msgid, error, result]         response
//   [2, method, params]               notification
//
// Handles (Buffer/Window/Tabpage) come back as msgpack extension types, not
// integers: `nvim_get_current_win` decodes to ExtData{type:1,...} by default, so
// two calls for the same window are not `===` and `Number(win)` is NaN. Anything
// that keys handles in a Map (win -> grid, buffer state) needs them as plain
// integers, which the codec below restores. Only the three ext types Neovim
// uses are registered; any other type stays an ExtData rather than quietly
// becoming an integer.

const { encode, decode, decodeMultiStream, ExtensionCodec } = require('@msgpack/msgpack');

// type 0/1/2 = Buffer/Window/Tabpage (Neovim's api_ext_types, confirmed against
// nvim_get_api_info).
//
// This codec is decoder-only in practice: requests carry the handle *integers*
// that the decoder produced, and request()/notify() call encode() with the
// default codec, so nothing here is on the send path. `encode` declines (returns
// null) instead of throwing only so the codec stays usable from an encoder --
// msgpack's encoder offers *arrays and maps* to every registered encoder before
// it handles them, so a throwing one would reject any request carrying a table.
// (Numbers are handled before the codec and never reach it, so the literal 0 in
// e.g. `nvim_buf_get_lines` cannot trip it.)
const extCodec = new ExtensionCodec();
for (const type of [0, 1, 2]) {
  extCodec.register({
    type,
    encode: () => null,
    // The ext payload is itself a msgpack integer: nvim encodes window 1000 as
    // the four bytes `c7 03 01 cd 03 e8`, where `cd 03 e8` is the integer. So
    // decode the payload -- do not read it as a fixed 32-bit word. A DataView
    // read throws on nvim's two- and three-byte integer encodings, and a throw
    // from here is fatal to the whole channel, not just the frame: _readLoop's
    // catch rejects every pending request and closes the connection.
    decode: (data) => decode(data),
  });
}

class NvimRpc {
  /** @param {import('node:child_process').ChildProcess} proc nvim --embed */
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
    this._readLoop();
    // A spawn failure (missing binary) emits 'error' and never 'exit', so both
    // must fail pending requests: otherwise startNvim() waits forever for
    // nvim_get_api_info and the app hangs instead of falling back.
    proc.on('error', (err) => this._fail(err));
    proc.on('exit', () => this._fail(new Error('nvim exited')));
    proc.stdin.on('error', () => {});
  }

  async _readLoop() {
    try {
      for await (const message of decodeMultiStream(this.proc.stdout, { extensionCodec: extCodec })) {
        this._dispatch(message);
      }
    } catch (err) {
      this._failAll(err);
    }
    if (!this.closed) this._fail(new Error('nvim stream ended'));
  }

  /** Mark the channel dead and reject everything still waiting. */
  _fail(err) {
    this.closed = true;
    this._failAll(err);
  }

  _dispatch(message) {
    if (!Array.isArray(message)) return;
    const [type] = message;
    if (type === 1) {
      const [, msgid, error, result] = message;
      const entry = this.pending.get(msgid);
      if (!entry) return;
      this.pending.delete(msgid);
      if (error) entry.reject(new Error(`${entry.method}: ${error[1] || 'error'}`));
      else entry.resolve(result);
    } else if (type === 2) {
      const [, method, params] = message;
      const handler = this.handlers.get(method);
      if (handler) handler(params);
    }
  }

  _failAll(err) {
    for (const entry of this.pending.values()) entry.reject(err);
    this.pending.clear();
  }

  request(method, params = []) {
    if (this.closed) return Promise.reject(new Error('rpc closed'));
    const msgid = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(msgid, { resolve, reject, method });
      this.proc.stdin.write(encode([0, msgid, method, params]));
    });
  }

  notify(method, params = []) {
    if (this.closed) return;
    this.proc.stdin.write(encode([2, method, params]));
  }

  /** @param {string} method @param {(params: unknown[]) => void} handler */
  on(method, handler) {
    this.handlers.set(method, handler);
  }

  close() {
    this.closed = true;
    try { this.proc.kill(); } catch { /* already gone */ }
  }
}

module.exports = { NvimRpc };

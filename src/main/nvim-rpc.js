'use strict';

// A minimal Neovim msgpack-rpc client.
//
// The protocol is tiny: msgpack arrays, the first element is the message type.
//   [0, msgid, method, params]        request
//   [1, msgid, error, result]         response
//   [2, method, params]               notification
// Ext types (Buffer/Window/Tabpage handles) are plain integers on the wire and
// are accepted as integers in requests, so the whole "API generation" layer that
// bigger clients do is unnecessary for our use.

const { encode, decodeMultiStream } = require('@msgpack/msgpack');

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
      for await (const message of decodeMultiStream(this.proc.stdout)) {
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

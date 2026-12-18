'use strict';

// The msgpack-rpc client, exercised against a fake child process so framing and
// dispatch can be tested exactly (including the failures a real nvim cannot
// produce on demand). No nvim needed.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { encode, decode } = require('@msgpack/msgpack');

const { NvimRpc } = require('../../src/main/nvim-rpc');

/** A ChildProcess-shaped object whose stdin/stdout we drive by hand. */
class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new PassThrough();
    // Object mode so each write arrives as exactly one chunk: the point is to
    // test the encoder's output, not the stream's coalescing.
    this.stdin = new PassThrough({ objectMode: true });
    this.sent = [];
    this.killed = false;
    this.stdin.on('data', (chunk) => this.sent.push(decode(chunk)));
  }

  /** nvim -> client */
  reply(message) {
    this.stdout.write(encode(message));
  }

  replyRaw(bytes) {
    this.stdout.write(bytes);
  }

  exit(code = 0) {
    this.stdout.end();
    this.emit('exit', code, null);
  }

  kill() {
    this.killed = true;
  }
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function within(promise, ms = 1000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms)),
  ]);
}

const open = () => {
  const child = new FakeChild();
  const rpc = new NvimRpc(child);
  return { child, rpc };
};

// --- requests -------------------------------------------------------------

test('a request is encoded as [0, msgid, method, params]', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('nvim_eval', ['1+1']);
  await settle();
  assert.deepEqual(child.sent, [[0, 1, 'nvim_eval', ['1+1']]]);

  child.reply([1, 1, null, 2]);
  assert.equal(await within(pending), 2);
});

test('requests default to empty params and increment msgid', async () => {
  const { child, rpc } = open();
  rpc.request('a');
  rpc.request('b');
  await settle();
  assert.deepEqual(child.sent, [[0, 1, 'a', []], [0, 2, 'b', []]]);
});

test('concurrent requests resolve by msgid, not by order', async () => {
  const { child, rpc } = open();
  const first = rpc.request('slow');
  const second = rpc.request('fast');
  await settle();

  child.reply([1, 2, null, 'fast result']);
  child.reply([1, 1, null, 'slow result']);

  assert.equal(await within(second), 'fast result');
  assert.equal(await within(first), 'slow result');
});

test('an error response rejects with the method and the nvim message', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('nvim_command', ['bogus']);
  await settle();
  child.reply([1, 1, [0, 'Vim:E492: Not an editor command: bogus'], null]);

  await assert.rejects(within(pending), /nvim_command: Vim:E492: Not an editor command: bogus/);
});

test('a response for an unknown msgid is ignored', async () => {
  const { child, rpc } = open();
  child.reply([1, 999, null, 'ghost']);
  const pending = rpc.request('still works');
  await settle();
  child.reply([1, 1, null, 'ok']);
  assert.equal(await within(pending), 'ok');
});

test('ext handles are plain integers on the wire', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('nvim_buf_get_lines', [1, 0, -1, true]);
  await settle();
  assert.deepEqual(child.sent[0], [0, 1, 'nvim_buf_get_lines', [1, 0, -1, true]]);
  child.reply([1, 1, null, ['a', 'b']]);
  assert.deepEqual(await within(pending), ['a', 'b']);
});

// --- notifications --------------------------------------------------------

test('notifications dispatch to the registered handler', async () => {
  const { child, rpc } = open();
  const seen = [];
  rpc.on('phedit:lines', (params) => seen.push(params));

  child.reply([2, 'phedit:lines', [{ first: 0, last: 1, data: ['x'] }]]);
  await settle();

  assert.deepEqual(seen, [[{ first: 0, last: 1, data: ['x'] }]]);
});

test('a notification for an unregistered method is ignored', async () => {
  const { rpc } = open();
  assert.doesNotThrow(() => rpc.notify('nobody listens', []));
});

test('notify is encoded as [2, method, params]', async () => {
  const { child, rpc } = open();
  rpc.notify('ui_attach', [80, 24, { rgb: true }]);
  await settle();
  assert.deepEqual(child.sent, [[2, 'ui_attach', [80, 24, { rgb: true }]]]);
});

test('malformed frames are ignored without breaking later ones', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('after garbage');
  await settle();

  child.replyRaw(encode(42));
  child.replyRaw(encode('hello'));
  child.replyRaw(encode([]));
  child.replyRaw(encode([3, 'unknown type']));
  child.replyRaw(encode([2, 7, 'method is not a string']));
  await settle();

  child.reply([1, 1, null, 'survived']);
  assert.equal(await within(pending), 'survived');
});

// --- framing --------------------------------------------------------------

test('several messages in one chunk are all dispatched', async () => {
  const { child, rpc } = open();
  const a = rpc.request('a');
  const b = rpc.request('b');
  await settle();

  child.replyRaw(Buffer.concat([encode([1, 1, null, 'A']), encode([1, 2, null, 'B'])]));
  assert.deepEqual(await within(a), 'A');
  assert.deepEqual(await within(b), 'B');
});

test('a message split across chunks is reassembled', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('split');
  await settle();

  const bytes = encode([1, 1, null, { text: 'x'.repeat(20000) }]);
  child.replyRaw(bytes.subarray(0, 3));
  await settle();
  child.replyRaw(bytes.subarray(3));

  const result = await within(pending);
  assert.equal(result.text.length, 20000);
});

// --- failure --------------------------------------------------------------

test('a spawn error rejects pending requests and fails later ones', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('nvim_get_api_info');
  await settle();

  child.emit('error', new Error('spawn nvim ENOENT'));

  await assert.rejects(within(pending), /spawn nvim ENOENT/);
  await assert.rejects(within(rpc.request('too late')), /rpc closed/);
});

test('the child exiting rejects pending requests', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('never answered');
  await settle();
  child.exit(1);
  await assert.rejects(within(pending), /nvim exited/);
});

test('the stdout stream ending rejects pending requests', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('never answered');
  await settle();
  child.stdout.end();
  await assert.rejects(within(pending), /stream ended/);
});

test('close() rejects new requests and kills the child', async () => {
  const { child, rpc } = open();
  rpc.close();
  assert.equal(child.killed, true);
  await assert.rejects(within(rpc.request('a')), /rpc closed/);
});

test('a stdin error does not crash the process', async () => {
  const { child, rpc } = open();
  const pending = rpc.request('a');
  await settle();
  assert.doesNotThrow(() => child.stdin.emit('error', new Error('EPIPE')));
  child.reply([1, 1, null, null]);
  assert.equal(await within(pending), null);
});

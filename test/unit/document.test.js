'use strict';

// Document precedence: PHEDIT_FILE, then the first CLI argument, then the
// scratch document. A wrong choice shows up as ":w writes to the wrong file",
// so it is pinned here rather than discovered at runtime.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { resolveDocument } = require('../../src/main/document');

const FALLBACK = '/data/untitled.txt';
const resolve = (env, argv) => resolveDocument({ env, argv, fallback: FALLBACK });

test('PHEDIT_FILE wins over a CLI argument', () => {
  assert.equal(resolve({ PHEDIT_FILE: '/tmp/a.md' }, ['/tmp/b.md']), path.resolve('/tmp/a.md'));
});

test('the first CLI argument is used when PHEDIT_FILE is unset', () => {
  assert.equal(resolve({}, ['/tmp/notes.md', '/tmp/other.md']), path.resolve('/tmp/notes.md'));
});

test('flags and the app path are not mistaken for a document', () => {
  assert.equal(resolve({}, ['--enable-logging', '.', 'main.js', '/tmp/doc.md']),
    path.resolve('/tmp/doc.md'));
});

test('the scratch document is the fallback', () => {
  assert.equal(resolve({}, []), FALLBACK);
  assert.equal(resolve({}, ['--foo', '.']), FALLBACK);
});

test('relative paths are resolved to absolute ones', () => {
  assert.equal(resolve({}, ['notes.md']), path.resolve('notes.md'));
  assert.equal(resolve({ PHEDIT_FILE: 'notes.md' }, []), path.resolve('notes.md'));
});

test('an empty PHEDIT_FILE falls through to the argument', () => {
  assert.equal(resolve({ PHEDIT_FILE: '' }, ['/tmp/x.md']), path.resolve('/tmp/x.md'));
});

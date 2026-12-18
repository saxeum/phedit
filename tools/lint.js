'use strict';

// Dependency-free lint for the project's own rules (AGENTS.md rule 6).
// `npm run test:lint`, also part of `npm test`.
//
//   * every file parses
//   * no emoji anywhere (code, comments, docs)
//   * 'use strict' first
//   * no tabs, no trailing whitespace, one trailing newline
//   * no breakpoint statements
//   * app code logs with console.log only behind an `if (DEBUG)` block
//   * src/*.js are dual-mode modules (window.Phedit), except document.js
//
// It reads files, it does not rewrite them: the point is to fail CI, not to
// reformat.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', '.git', '.zig-cache']);

const problems = [];
const fail = (file, line, message) => problems.push(`${path.relative(ROOT, file)}${line ? `:${line}` : ''}: ${message}`);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const EMOJI = /[\u{1F300}-\u{1FAFF}\u{1F000}-\u{1F2FF}\u{2600}-\u{27BF}\u{FE0F}\u{1F1E6}-\u{1F1FF}]/u;

const APP_FILES = /^src\/(main|preload|renderer)\//;
const files = walk(ROOT).filter((file) => /\.(js|json|md|html|yml|yaml)$/.test(file));

for (const file of files) {
  const rel = path.relative(ROOT, file);
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');

  if (EMOJI.test(text)) {
    const line = lines.findIndex((l) => EMOJI.test(l)) + 1;
    fail(file, line, 'emoji is not allowed (AGENTS.md rule 6)');
  }
  if (text.includes('\t')) {
    fail(file, lines.findIndex((l) => l.includes('\t')) + 1, 'tab character (2 spaces indent)');
  }
  lines.forEach((line, i) => {
    if (/[ \t]+$/.test(line)) fail(file, i + 1, 'trailing whitespace');
  });
  if (!text.endsWith('\n') || text.endsWith('\n\n')) fail(file, 0, 'file must end with exactly one newline');

  if (!file.endsWith('.js')) continue;

  // Parses.
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    fail(file, 0, `does not parse: ${String(err.stderr || err).split('\n')[0]}`);
    continue;
  }

  if (lines[0] !== "'use strict';") fail(file, 1, "first line must be 'use strict';");
  const breakpoint = lines.findIndex((l) => !/^\s*(\/\/|\*)/.test(l) && /\bdebugger\b/.test(l));
  if (breakpoint >= 0) fail(file, breakpoint + 1, 'breakpoint statement');

  // src/renderer/*.js are the dual-mode modules: `require()` in Node (unit
  // tests), `window.Phedit` in the page. src/main/ and src/preload/ are plain
  // CommonJS for the Electron main process (they never reach the page).
  if (/^src\/(main|preload)\//.test(rel)) {
    // main.js and preload.js are entry points (Electron loads them, nothing
    // requires them); everything else there exports for a consumer.
    const entry = /\/(main|preload)\.js$/.test(rel);
    if (!entry && !/module\.exports/.test(text)) {
      fail(file, 0, `${rel} is a plain CommonJS module for the main process`);
    }
    continue;
  }
  if (!rel.startsWith('src/renderer/')) continue;
  if (!/window\.Phedit/.test(text) || !/module\.exports/.test(text)) {
    fail(file, 0, 'src/renderer module must export to window.Phedit and module.exports');
  }
}

// console.log in app code must be behind DEBUG.
for (const file of files.filter((f) => /\.js$/.test(f) && APP_FILES.test(path.relative(ROOT, f)))) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  let depth = 0;
  let debugDepth = -1;
  lines.forEach((line, i) => {
    if (debugDepth < 0 && /if\s*\(\s*(process\.env\.)?DEBUG\s*\)/.test(line)) debugDepth = depth;
    if (/\bconsole\.log\s*\(/.test(line) && debugDepth < 0) {
      fail(file, i + 1, 'console.log outside an if (DEBUG) block');
    }
    depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
    if (debugDepth >= 0 && depth <= debugDepth) debugDepth = -1;
  });
}

if (problems.length) {
  console.log(`lint: ${problems.length} problem(s)`);
  for (const problem of problems) console.log(`  ${problem}`);
  process.exit(1);
}
console.log(`lint: ${files.length} files ok`);

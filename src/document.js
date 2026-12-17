'use strict';

// Which document the app opens. A named buffer is what makes `:w` / `:wq`
// behave as in Neovim (an unnamed buffer fails with E32), so the app always
// opens a file, and the choice must be predictable.
//
// Plain CommonJS: only the Electron main process uses this, and keeping it out
// of main.js is what makes the precedence unit testable.

const path = require('node:path');

/**
 * Priority: PHEDIT_FILE, then the first CLI argument, then a scratch document
 * in Electron's userData directory.
 *
 * @param {{env: Record<string, string | undefined>, argv: string[], fallback: string}} opts
 *   argv is process.argv without Electron's own arguments
 * @returns {string} an absolute path
 */
function resolveDocument({ env, argv, fallback }) {
  if (env.PHEDIT_FILE) return path.resolve(env.PHEDIT_FILE);
  // Skip flags, the app entry (`main.js`), and the `electron .` argument: a
  // document is the first remaining argument. Filtering '.' here rather than
  // after find() is what makes `electron . ~/notes.md` open the file.
  const arg = argv.find((a) => !a.startsWith('-') && !a.endsWith('.js') && a !== '.');
  if (arg) return path.resolve(arg);
  return fallback;
}

module.exports = { resolveDocument };

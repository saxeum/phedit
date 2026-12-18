'use strict';
// Dev utility: drive the app with synthetic key events, then screenshot.
// usage: electron tools/typetest.js out.png
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const out = process.argv[2] || 'typetest.png';

const typeScript = (text) => `(() => {
  const log = [];
  for (const ch of ${JSON.stringify(text)}) {
    const key = ch === '\\n' ? 'Enter' : ch;
    try {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    } catch (err) {
      log.push('key ' + JSON.stringify(key) + ' threw: ' + err.stack);
    }
  }
  return log.join('\\n') || 'ok';
})()`;

const KEY = (key, opts = {}) => `window.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ key, bubbles: true, cancelable: true, ...opts })}))`;

setTimeout(() => { console.error('watchdog timeout'); app.exit(2); }, 40000);

process.on('unhandledRejection', (e) => { console.error('unhandled', e); app.exit(3); });

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 900, height: 560, show: true, backgroundColor: '#24283b',
    webPreferences: { contextIsolation: true, sandbox: true, offscreen: false },
  });
  win.webContents.on('console-message', (e) => console.log('[page]', e.message));
  await win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
  await new Promise((r) => setTimeout(r, 900));
  await win.webContents.executeJavaScript(`
    window.__errors = [];
    window.addEventListener('error', (e) => window.__errors.push('error: ' + e.message));
    window.addEventListener('unhandledrejection', (e) => window.__errors.push('rejection: ' + (e.reason && e.reason.stack)));
    'ok'`);

  const run = async (js) => {
    const res = await win.webContents.executeJavaScript(js);
    if (res !== 'ok') console.log('PAGE:', res);
    return res;
  };

  await run(typeScript('hello world, this is phedit.\n'));
  await run(typeScript('soft wrap: ' + 'the quick brown fox jumps over the lazy dog. '.repeat(3)));
  await run(typeScript('\n\tindented with tab\ncode: fn main() {}'));
  await run(KEY('ArrowUp'));
  await run(KEY('ArrowUp'));
  await run(KEY('Home'));
  await run(typeScript('>> '));
  await run(KEY('End'));
  await run(KEY('Enter'));
  await run(typeScript('unicode: ' + '\u{1F600} \u2588\u2580\u2584 \u{f0219} \u00e9\u4e2d\u6587'));
  await run(KEY('Backspace'));
  await run(KEY('Backspace'));

  const state = await win.webContents.executeJavaScript(`(() => {
    const r = window.__textRenderer;
    r._ensureScene();
    return {
      lines: r.editor.lines.length,
      row: r.editor.row, col: r.editor.col,
      first: r.editor.lines.slice(0, 4),
      segs: r.layout.segs.length,
      visibleRows: r.layout.visibleRows,
      scroll: r.editor.scroll,
      atlasGlyphs: r.atlas.glyphs.size,
      errors: window.__errors,
      lines_all: r.editor.lines,
    };
  })()`);
  console.log(JSON.stringify(state, null, 2));

  await new Promise((r) => setTimeout(r, 300));
  const img = await win.webContents.capturePage();
  fs.writeFileSync(path.resolve(out), img.toPNG());
  app.quit();
});

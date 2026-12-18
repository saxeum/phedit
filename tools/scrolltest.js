'use strict';
// Dev utility: check scrolling, wrapping and caret placement in a long buffer.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

setTimeout(() => { console.error('watchdog'); app.exit(2); }, 40000);

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 820, height: 420, show: true, backgroundColor: '#24283b',
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  win.webContents.on('console-message', (e) => console.log('[page]', e.message));
  await win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
  await new Promise((r) => setTimeout(r, 800));

  const js = (code) => win.webContents.executeJavaScript(code);

  const report = await js(`(async () => {
    const r = window.__textRenderer;
    const lines = [];
    for (let i = 1; i <= 60; i++) lines.push('line ' + i + ' — ' + 'x'.repeat(i % 7) + (i === 30 ? ' ' + 'long text '.repeat(20) : ''));
    r.editor.insertText(lines.join('\\n'));
    r.invalidate();

    const press = (key) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    for (let i = 0; i < 80; i++) press('ArrowDown');
    await new Promise(requestAnimationFrame);
    const afterDown = { scroll: r.editor.scroll, row: r.editor.row, visibleRows: r.layout.visibleRows, segs: r.layout.segs.length };

    for (let i = 0; i < 200; i++) press('ArrowUp');
    await new Promise(requestAnimationFrame);
    const afterUp = { scroll: r.editor.scroll, row: r.editor.row };

    // caret on the long wrapped line
    r.editor.row = 29; r.editor.col = 150; r.invalidate();
    await new Promise(requestAnimationFrame);
    const wrapped = { scroll: r.editor.scroll, vpos: (r._ensureScene(), r._visualPos()) };
    return { afterDown, afterUp, wrapped, lines: r.editor.lines.length, errors: window.__errors };
  })()`);
  console.log(JSON.stringify(report, null, 2));

  await new Promise((r) => setTimeout(r, 300));
  fs.writeFileSync(path.resolve('scrolltest.png'), (await win.webContents.capturePage()).toPNG());

  // empty buffer -> placeholder + caret
  await js(`(() => { const r = window.__textRenderer; r.editor.lines = ['']; r.editor.row = 0; r.editor.col = 0; r.invalidate(); })()`);
  await new Promise((r) => setTimeout(r, 200));
  fs.writeFileSync(path.resolve('emptytest.png'), (await win.webContents.capturePage()).toPNG());
  app.quit();
});

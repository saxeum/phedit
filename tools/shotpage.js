'use strict';
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const [page, out, w = 1100, h = 400] = process.argv.slice(2);
app.disableHardwareAcceleration;
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: +w, height: +h, show: false, backgroundColor: '#24283b', webPreferences: { contextIsolation: true, sandbox: true } });
  win.webContents.on('console-message', (e) => console.log('[page]', e.message ?? ''));
  await win.loadFile(path.resolve(page));
  await new Promise((r) => setTimeout(r, 1200));
  const img = await win.webContents.capturePage();
  fs.writeFileSync(path.resolve(out), img.toPNG());
  app.quit();
});

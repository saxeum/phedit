'use strict';

const { app, BrowserWindow, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

// Predictable colour pipeline: everything stays in sRGB, no profile conversion.
app.commandLine.appendSwitch('force-color-profile', 'srgb');
// Grayscale antialiasing only. We sample glyph *coverage* (alpha) from a canvas,
// so subpixel/LCD text would corrupt the atlas.
app.commandLine.appendSwitch('disable-lcd-text');

/** @type {BrowserWindow | null} */
let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 360,
    minHeight: 240,
    backgroundColor: '#24283b',
    show: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  if (process.env.DEBUG) {
    win.webContents.on('console-message', (_e, level, message) => {
      console.log(`[renderer:${level}] ${message}`);
    });
  }

  const query = {};
  if (process.env.DEBUG) query.debug = '1';
  if (process.env.ZOOM) query.zoom = process.env.ZOOM;
  win.loadFile(path.join(__dirname, 'index.html'),
    Object.keys(query).length ? { query } : undefined);
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; });

  // Optional headless-ish verification: SHOT=/path/to.png npm start
  const shot = process.env.SHOT;
  if (shot) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        const image = await win.webContents.capturePage();
        fs.writeFileSync(shot, image.toPNG());
        app.quit();
      }, 1500);
    });
  }
}

app.whenReady().then(() => {
  // Drop the default View menu: its Cmd+0 / Cmd+= page zoom would fight with
  // the renderer's own font-size shortcuts.
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }] },
  ]));
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

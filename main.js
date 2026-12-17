'use strict';

const { app, BrowserWindow, Menu, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

// Predictable colour pipeline: everything stays in sRGB, no profile conversion.
app.commandLine.appendSwitch('force-color-profile', 'srgb');
// Grayscale antialiasing only. We sample glyph *coverage* (alpha) from a canvas,
// so subpixel/LCD text would corrupt the atlas.
app.commandLine.appendSwitch('disable-lcd-text');

// NVIM=1 npm start  ->  Neovim as the editing engine (see docs/nvim-rpc.md)
const USE_NVIM = Boolean(process.env.NVIM);

/**
 * The document Neovim opens. A named buffer is what makes `:w` / `:wq` behave
 * like they do in Neovim (an unnamed buffer fails with E32). Priority:
 * PHEDIT_FILE, first CLI argument, then a scratch document in userData.
 */
function resolveDocument() {
  if (process.env.PHEDIT_FILE) return path.resolve(process.env.PHEDIT_FILE);
  const arg = process.argv.slice(1).find((a) => !a.startsWith('-') && !a.endsWith('.js'));
  if (arg && arg !== '.') return path.resolve(arg);
  return path.join(app.getPath('userData'), 'untitled.txt');
}

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Awaited<ReturnType<typeof import('./nvim-backend').startNvim>> | null} */
let nvim = null;
let quitting = false;

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

async function bootNvim() {
  const { startNvim } = require('./nvim-backend');
  return startNvim({
    file: resolveDocument(),
    onLines: (delta) => send('nvim:lines', delta),
    onState: (state) => send('nvim:state', state),
    onUi: (patch) => send('nvim:ui', patch),
    onReload: async () => {
      if (!nvim) return;
      send('nvim:reset', await nvim.snapshot());
    },
    onExit: (info) => {
      // `:wq`, `:q` and friends end Neovim; the editor is the app, so quit.
      if (quitting) return;
      quitting = true;
      nvim = null;
      app.quit(info && info.code ? 1 : 0);
    },
    onError: (reason) => send('nvim:exit', reason),
  });
}

function registerNvimIpc() {
  ipcMain.handle('nvim:start', async (_event, { cols, rows }) => {
    if (nvim) return { ok: true, engine: nvim.version, ...(await nvim.snapshot()) };
    // Re-attach the UI at the size the renderer actually needs.
    nvim = await bootNvim();
    nvim.resize(cols, rows);
    return { ok: true, engine: nvim.version, ...(await nvim.snapshot()) };
  });

  ipcMain.handle('nvim:snapshot', async () => (nvim ? nvim.snapshot() : null));
  ipcMain.on('nvim:input', (_event, keys) => { if (nvim) nvim.input(keys); });
  ipcMain.on('nvim:resize', (_event, cols, rows) => { if (nvim) nvim.resize(cols, rows); });
  ipcMain.handle('nvim:exec-lua', async (_event, code, args) =>
    (nvim ? nvim.execLua(code, args || []) : null));
  ipcMain.on('nvim:set-cursor', (_event, row, byteCol) => {
    if (nvim) nvim.setCursor(row, byteCol);
  });
}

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
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  if (process.env.DEBUG) {
    win.webContents.on('console-message', (event) => {
      console.log(`[renderer:${event.level}] ${event.message}`);
    });
  }

  const query = {};
  if (process.env.DEBUG) query.debug = '1';
  if (process.env.ZOOM) query.zoom = process.env.ZOOM;
  if (USE_NVIM) query.engine = 'nvim';
  win.loadFile(path.join(__dirname, 'index.html'),
    Object.keys(query).length ? { query } : undefined);

  win.once('ready-to-show', () => win.show());

  // Dev hook: NVIM_TEST=<module> drives the running app (see tools/nvimtest.js).
  if (process.env.NVIM_TEST) {
    win.webContents.once('did-finish-load', async () => {
      try {
        await require(path.resolve(process.env.NVIM_TEST))({ win, app });
      } catch (err) {
        console.error('NVIM_TEST failed:', err);
        app.exit(1);
      }
    });
  }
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
  // the renderer's own font-size shortcuts (and swallow nvim's Cmd-keys).
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }] },
  ]));

  if (USE_NVIM) registerNvimIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  quitting = true;
  if (nvim) { nvim.stop(); nvim = null; }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

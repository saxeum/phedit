'use strict';

const { app, BrowserWindow, Menu, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { resolveDocument } = require('./src/document');

// Predictable colour pipeline: everything stays in sRGB, no profile conversion.
app.commandLine.appendSwitch('force-color-profile', 'srgb');
// Grayscale antialiasing only. We sample glyph *coverage* (alpha) from a canvas,
// so subpixel/LCD text would corrupt the atlas.
app.commandLine.appendSwitch('disable-lcd-text');

// NVIM=1 npm start  ->  Neovim as the editing engine (see docs/nvim-rpc.md)
const USE_NVIM = Boolean(process.env.NVIM);

// The document Neovim opens. See src/document.js for the precedence rules.
const documentFile = () => resolveDocument({
  env: process.env,
  argv: process.argv.slice(1),
  fallback: path.join(app.getPath('userData'), 'untitled.txt'),
});

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Awaited<ReturnType<typeof import('./nvim-backend').startNvim>> | null} */
let nvim = null;
/** Bumped on every start, so a superseded child's exit event is ignored. */
let nvimGeneration = 0;
let quitting = false;

// PHEDIT_TEST runs a spec harness against the real app (test/engine/run.js).
// PHEDIT_QUIT_ON_EXIT lets a spec assert that the app really quits (quit_spec).
const TEST_MODULE = process.env.PHEDIT_TEST || process.env.NVIM_TEST;
const TESTING = Boolean(TEST_MODULE);
const QUIT_ON_EXIT = !TESTING || Boolean(process.env.PHEDIT_QUIT_ON_EXIT);

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// Engine pushes are coalesced per event-loop turn. A terminal (`:terminal`,
// `ls`, build logs) emits one on_lines per changed line, and a page that
// receives 386 line pushes plus 386 state pushes in 113 ms spends its time in
// IPC instead of drawing. Order is preserved: deltas are applied in the order
// they were queued, and only the newest state per turn matters.
const pendingPush = { lines: [], state: null, grid: [] };
let pushScheduled = false;

function flushPush() {
  pushScheduled = false;
  if (pendingPush.lines.length) {
    send('nvim:lines', pendingPush.lines);
    pendingPush.lines = [];
  }
  if (pendingPush.state) {
    send('nvim:state', pendingPush.state);
    pendingPush.state = null;
  }
  if (pendingPush.grid.length) {
    send('nvim:grid', pendingPush.grid);
    pendingPush.grid = [];
  }
}

function schedulePush() {
  if (pushScheduled) return;
  pushScheduled = true;
  setImmediate(flushPush);
}

function queuePush(kind, payload) {
  if (kind === 'lines') pendingPush.lines.push(payload);
  else if (kind === 'state') pendingPush.state = payload;
  else pendingPush.grid.push(payload);
  schedulePush();
}

async function bootNvim(file) {
  const { startNvim } = require('./nvim-backend');
  const generation = ++nvimGeneration;
  // Every push is gated on the generation, not just the exit: a superseded
  // engine's late delta describes a buffer that no longer exists, and applying
  // it to the new view is a silent corruption (a stray cursor column, a splice
  // into the wrong text).
  const current = () => generation === nvimGeneration;
  return startNvim({
    file: file || documentFile(),
    onLines: (delta) => { if (current()) queuePush('lines', delta); },
    onState: (state) => { if (current()) queuePush('state', state); },
    onGrid: (patch) => { if (current()) queuePush('grid', patch); },
    onReload: async () => {
      if (!current() || !nvim) return;
      // A full snapshot supersedes anything still queued for the old buffer.
      pendingPush.lines.length = 0;
      pendingPush.state = null;
      pendingPush.grid.length = 0;
      send('nvim:reset', await nvim.snapshot());
    },
    onExit: (info) => {
      // A restart superseded this child; its exit is not the app's exit.
      if (!current()) return;
      if (quitting) return;
      nvim = null;
      // Tests assert on the exit instead of taking the whole app down.
      if (!QUIT_ON_EXIT) {
        send('nvim:exit', { code: info && info.code, signal: info && info.signal });
        return;
      }
      quitting = true;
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

  // Test barrier: an invoke is ordered after every `send` that came before it,
  // so awaiting this means all queued input has been handed to the engine.
  ipcMain.handle('nvim:ping', () => ({ ok: true, engine: Boolean(nvim) }));

  // Restart on a fresh document. Tests use this for isolation (each spec gets
  // its own file); the renderer applies the returned snapshot to its source.
  ipcMain.handle('nvim:restart', async (_event, { cols, rows, file }) => {
    if (nvim) {
      nvimGeneration++; // the old child's exit must not look like the app's
      const old = nvim;
      nvim = null;
      old.stop();
    }
    try {
      nvim = await bootNvim(file);
    } catch (err) {
      return { ok: false, reason: err && err.message ? err.message : String(err) };
    }
    nvim.resize(cols, rows);
    return { ok: true, engine: nvim.version, ...(await nvim.snapshot()) };
  });
  ipcMain.on('nvim:input', (_event, keys) => { if (nvim) nvim.input(keys); });
  ipcMain.on('nvim:paste', (_event, text) => { if (nvim) nvim.paste(text); });
  ipcMain.on('nvim:resize', (_event, cols, rows) => { if (nvim) nvim.resize(cols, rows); });
  ipcMain.handle('nvim:exec-lua', async (_event, code, args) =>
    (nvim ? nvim.execLua(code, args || []) : null));
  ipcMain.on('nvim:mouse', (_event, button, action, modifier, row, col) => {
    if (nvim) nvim.mouse(button, action, modifier, row, col);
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

  // Dev hook: PHEDIT_TEST=<module> drives the running app (test/engine/run.js).
  if (TEST_MODULE) {
    win.webContents.once('did-finish-load', async () => {
      try {
        await require(path.resolve(TEST_MODULE))({ win, app });
      } catch (err) {
        console.error('test harness failed:', err && err.stack ? err.stack : err);
        app.exit(2);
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

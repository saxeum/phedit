'use strict';

const { app, BrowserWindow, Menu, ipcMain, nativeTheme } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { resolveDocument } = require('./document');

// Predictable colour pipeline: everything stays in sRGB, no profile conversion.
app.commandLine.appendSwitch('force-color-profile', 'srgb');
// Grayscale antialiasing only. We sample glyph *coverage* (alpha) from a canvas,
// so subpixel/LCD text would corrupt the atlas.
app.commandLine.appendSwitch('disable-lcd-text');
// A GPU-less environment (a VM, a CI runner) otherwise loses its GPU process and
// draws nothing at all: allow Chromium's software WebGL fallback. It is only a
// fallback, so a machine with a GPU still uses it.
app.commandLine.appendSwitch('enable-unsafe-swiftshader');
// The pixel goldens are recorded at device pixel ratio 2. A dpr-1 machine (a CI
// runner) would compare a differently-sized frame, so the render tier pins it.
if (process.env.PHEDIT_DSF) {
  app.commandLine.appendSwitch('force-device-scale-factor', process.env.PHEDIT_DSF);
}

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

// How the engine is launched (docs/customization.md):
//   default                 factory defaults: --clean -n (builtin plugins, no
//                           user config, no shada, no swap files)
//   PHEDIT_USER_CONFIG=1    the user's init.lua and plugins, still no swap files
//   PHEDIT_NVIM_ARGS=...    explicit arguments, e.g. '-n -u ~/init.lua -i NONE'
// A config gets PHEDIT_STARTUP_TIMEOUT_MS (default 8 s) to reach the event
// loop; if it does not, the app falls back to the safe arguments and says why.
function nvimArgs() {
  const { SAFE_ARGS } = require('./nvim-backend');
  if (process.env.PHEDIT_NVIM_ARGS) {
    return process.env.PHEDIT_NVIM_ARGS.split(/\s+/).filter(Boolean);
  }
  if (process.env.PHEDIT_USER_CONFIG) return ['--embed', '-n'];
  return SAFE_ARGS;
}

const STARTUP_TIMEOUT_MS = Number(process.env.PHEDIT_STARTUP_TIMEOUT_MS || 8000);

async function bootNvim(file, args, timeoutMs = STARTUP_TIMEOUT_MS) {
  const { startNvim } = require('./nvim-backend');
  const generation = ++nvimGeneration;
  // Every push is gated on the generation, not just the exit: a superseded
  // engine's late delta describes a buffer that no longer exists, and applying
  // it to the new view is a silent corruption (a stray cursor column, a splice
  // into the wrong text).
  const current = () => generation === nvimGeneration;
  return startNvim({
    file: file || documentFile(),
    args: args || nvimArgs(),
    startupTimeoutMs: timeoutMs,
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

/**
 * Start the engine with the configured arguments; if that fails or times out,
 * fall back to a stock instance and tell the user in Neovim's own message area.
 */
async function startEngine(file) {
  const { SAFE_ARGS, probeConfig } = require('./nvim-backend');
  let args = nvimArgs();
  let fallbackReason = null;

  // Only probe a non-default configuration: the default is known to start, and
  // probing would add a process to every launch.
  if (args.join(' ') !== SAFE_ARGS.join(' ')) {
    const ok = await probeConfig(args, STARTUP_TIMEOUT_MS);
    if (!ok) {
      fallbackReason = `the config did not start within ${STARTUP_TIMEOUT_MS} ms`;
      console.warn(`[phedit] ${fallbackReason}; using a stock instance (-u NONE)`);
      args = SAFE_ARGS;
    }
  }

  try {
    const engine = await bootNvim(file, args);
    if (fallbackReason) {
      // Say why, in Neovim's own message area. Messages are grid cells now that
      // ext_messages is off, and Neovim clears a displayed message at the next
      // redraw - which the renderer causes when it attaches its UI and resizes.
      // So wait for that to settle; the notice is transient, exactly as in Vim.
      setTimeout(() => {
        engine.execLua('local m = ... vim.api.nvim_echo({{m}}, true, {})', [
          `phedit: ${fallbackReason}; using -u NONE`,
        ]).catch(() => {});
      }, 700);
    }
    return engine;
  } catch (err) {
    // The probe already chose the arguments, so a failure here is the engine
    // itself (no nvim binary, a spawn error): report it to the renderer, which
    // falls back to the built-in editor.
    const reason = err && err.message ? err.message : String(err);
    console.warn(`[phedit] engine did not start: ${reason}`);
    throw err;
  }
}

function registerNvimIpc() {
  ipcMain.handle('nvim:start', async (_event, { cols, rows }) => {
    if (nvim) return { ok: true, engine: nvim.version, ...(await nvim.snapshot()) };
    // Re-attach the UI at the size the renderer actually needs.
    nvim = await startEngine();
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
      nvim = await startEngine(file);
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
    width: windowSize().w,
    height: windowSize().h,
    minWidth: 360,
    minHeight: 240,
    backgroundColor: '#24283b',
    show: false,
    // A native title bar: it carries the document name (like a terminal title)
    // and it is what lets the grid start at the top-left corner of the content
    // with no margin, which is what parity with a terminal needs.
    titleBarStyle: 'default',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  // The app is a dark terminal: without this the macOS title bar follows the
  // system appearance and a light bar sits above a dark grid.
  nativeTheme.themeSource = 'dark';

  // PHEDIT_WINDOW=WxH pins the *content* size in CSS pixels, so a parity run can
  // ask for exactly cols x rows cells (docs/parity-harness.md).
  function windowSize() {
    const m = /^(\d+)x(\d+)$/.exec(process.env.PHEDIT_WINDOW || '');
    if (!m) return { w: 1100, h: 760 };
    return { w: Math.max(200, Number(m[1])), h: Math.max(120, Number(m[2])) };
  }

  // W/H above are the window frame; a parity run pins the *content* size, which
  // is what the grid is computed from (the title bar is outside it).
  if (process.env.PHEDIT_WINDOW) {
    const { w, h } = windowSize();
    win.setContentSize(w, h);
  }

  if (process.env.DEBUG) {
    win.webContents.on('console-message', (event) => {
      console.log(`[renderer:${event.level}] ${event.message}`);
    });
  }

  const query = {};
  if (process.env.DEBUG) query.debug = '1';
  if (process.env.ZOOM) query.zoom = process.env.ZOOM;
  if (process.env.PHEDIT_BOLD) query.bold = '1';
  if (USE_NVIM) query.engine = 'nvim';
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'),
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

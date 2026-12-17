'use strict';

// Runs sandboxed with context isolation: the page gets a tiny, explicit API and
// never touches ipcRenderer or Node directly.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nvimApi', {
  /** Resolves to { ok: true, ...snapshot } or { ok: false, reason }. */
  start: (cols, rows) => ipcRenderer.invoke('nvim:start', { cols, rows }),
  /** Stop the current engine and start a fresh one on `file` (tests only). */
  restart: (cols, rows, file) => ipcRenderer.invoke('nvim:restart', { cols, rows, file }),
  input: (keys) => ipcRenderer.send('nvim:input', keys),
  paste: (text) => ipcRenderer.send('nvim:paste', text),
  resize: (cols, rows) => ipcRenderer.send('nvim:resize', cols, rows),
  reload: () => ipcRenderer.invoke('nvim:snapshot'),
  ping: () => ipcRenderer.invoke('nvim:ping'),
  execLua: (code, args) => ipcRenderer.invoke('nvim:exec-lua', code, args),
  onLines: (cb) => ipcRenderer.on('nvim:lines', (_e, delta) => cb(delta)),
  onState: (cb) => ipcRenderer.on('nvim:state', (_e, state) => cb(state)),
  onReset: (cb) => ipcRenderer.on('nvim:reset', (_e, payload) => cb(payload)),
  onGrid: (cb) => ipcRenderer.on('nvim:grid', (_e, patches) => cb(patches)),
  mouse: (button, action, modifier, row, col) =>
    ipcRenderer.send('nvim:mouse', button, action, modifier, row, col),
  onExit: (cb) => ipcRenderer.on('nvim:exit', (_e, reason) => cb(reason)),
});

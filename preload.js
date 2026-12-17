'use strict';

// Runs sandboxed with context isolation: the page gets a tiny, explicit API and
// never touches ipcRenderer or Node directly.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nvimApi', {
  /** Resolves to { ok: true, ...snapshot } or { ok: false, reason }. */
  start: (cols, rows) => ipcRenderer.invoke('nvim:start', { cols, rows }),
  input: (keys) => ipcRenderer.send('nvim:input', keys),
  resize: (cols, rows) => ipcRenderer.send('nvim:resize', cols, rows),
  setCursor: (row, byteCol) => ipcRenderer.send('nvim:set-cursor', row, byteCol),
  reload: () => ipcRenderer.invoke('nvim:snapshot'),
  execLua: (code, args) => ipcRenderer.invoke('nvim:exec-lua', code, args),
  onLines: (cb) => ipcRenderer.on('nvim:lines', (_e, delta) => cb(delta)),
  onState: (cb) => ipcRenderer.on('nvim:state', (_e, state) => cb(state)),
  onReset: (cb) => ipcRenderer.on('nvim:reset', (_e, payload) => cb(payload)),
  onUi: (cb) => ipcRenderer.on('nvim:ui', (_e, patch) => cb(patch)),
  onExit: (cb) => ipcRenderer.on('nvim:exit', (_e, reason) => cb(reason)),
});

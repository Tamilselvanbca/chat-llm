const { contextBridge, ipcRenderer } = require('electron');

// The splash screen needs exactly two things: progress text and a way out.
contextBridge.exposeInMainWorld('tamil', {
  onStatus: (cb) => ipcRenderer.on('status', (_e, text) => cb(text)),
  quit: () => ipcRenderer.invoke('quit'),
});

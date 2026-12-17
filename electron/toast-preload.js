'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('toastApi', {
  onShowToast: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('toast:show', handler);
    return () => ipcRenderer.removeListener('toast:show', handler);
  },
  onDismissToast: (cb) => {
    const handler = (_e, id) => cb(id);
    ipcRenderer.on('toast:dismiss', handler);
    return () => ipcRenderer.removeListener('toast:dismiss', handler);
  },
  onSetTheme: (cb) => {
    const handler = (_e, theme) => cb(theme);
    ipcRenderer.on('toast:theme', handler);
    return () => ipcRenderer.removeListener('toast:theme', handler);
  },
  clickToast: (id) => ipcRenderer.send('toast:clicked', id),
  dismissToast: (id, reason) => ipcRenderer.send('toast:closed', { id, reason }),
  reportHeight: (height) => ipcRenderer.send('toast:resize', height),
  reportRendered: (id, soundStatus) => ipcRenderer.send('toast:rendered', { id, soundStatus })
});

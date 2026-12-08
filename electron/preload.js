'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bridgeApi', {
  listInstances: () => ipcRenderer.invoke('bridge:list'),
  pickFolder: () => ipcRenderer.invoke('bridge:pick-folder'),
  addInstance: (opts) => ipcRenderer.invoke('bridge:add-instance', opts),
  startInstance: (id) => ipcRenderer.invoke('bridge:start-instance', id),
  stopInstance: (id) => ipcRenderer.invoke('bridge:stop-instance', id),
  restartTunnel: (id) => ipcRenderer.invoke('bridge:restart-tunnel', id),
  deleteInstance: (id) => ipcRenderer.invoke('bridge:delete-instance', id),
  copyText: (text) => ipcRenderer.invoke('bridge:copy-text', text),
  openFolder: (folderPath) => ipcRenderer.invoke('bridge:open-folder', folderPath),
  answerApproval: (id, approvalId, approved) => ipcRenderer.invoke('bridge:answer-approval', { id, approvalId, approved }),
  setApprovalMode: (id, mode) => ipcRenderer.invoke('bridge:set-approval-mode', { id, mode }),
  revertFile: (id, filePath) => ipcRenderer.invoke('bridge:revert-file', { id, filePath }),
  clearLogs: (id) => ipcRenderer.invoke('bridge:clear-logs', id),
  getSettings: () => ipcRenderer.invoke('bridge:get-settings'),
  updateSettings: (patch, applyModeToExisting = false) =>
    ipcRenderer.invoke('bridge:update-settings', { patch, applyModeToExisting }),

  onInstanceUpdated: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('bridge:instance-updated', handler);
    return () => ipcRenderer.removeListener('bridge:instance-updated', handler);
  },
  onInstanceLog: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('bridge:instance-log', handler);
    return () => ipcRenderer.removeListener('bridge:instance-log', handler);
  },
  onInstanceDeleted: (cb) => {
    const handler = (_e, id) => cb(id);
    ipcRenderer.on('bridge:instance-deleted', handler);
    return () => ipcRenderer.removeListener('bridge:instance-deleted', handler);
  },
  onLinkRegenerated: (cb) => {
    const handler = (_e, info) => cb(info);
    ipcRenderer.on('bridge:link-regenerated', handler);
    return () => ipcRenderer.removeListener('bridge:link-regenerated', handler);
  },
  onGlobalStatus: (cb) => {
    const handler = (_e, msg) => cb(msg);
    ipcRenderer.on('bridge:global-status', handler);
    return () => ipcRenderer.removeListener('bridge:global-status', handler);
  }
});

'use strict';

const path = require('node:path');
const { app, BrowserWindow, ipcMain, dialog, clipboard, shell, Menu } = require('electron');
const { InstanceManager } = require('./instance-manager');

let mainWindow = null;
let instanceManager = null;
let isQuitting = false;

function createWindow() {
  Menu.setApplicationMenu(null);

  mainWindow = new BrowserWindow({
    width: 1220,
    height: 800,
    minWidth: 940,
    minHeight: 620,
    backgroundColor: '#0F1115',
    title: 'Bridge — Multi-Instance MCP Manager',
    icon: path.join(__dirname, '..', 'images', 'bridge_logo.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'ui', 'index.html'));

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function registerIpcHandlers() {
  ipcMain.handle('bridge:list', () => instanceManager.listInstances());

  ipcMain.handle('bridge:pick-folder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Project Folder for Bridge Instance',
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('bridge:add-instance', async (_event, opts) => {
    return instanceManager.addInstance(opts);
  });

  ipcMain.handle('bridge:start-instance', async (_event, id) => {
    return instanceManager.startInstance(id, { isBootResume: false });
  });

  ipcMain.handle('bridge:stop-instance', async (_event, id) => {
    return instanceManager.stopInstance(id, { persistStopped: true });
  });

  ipcMain.handle('bridge:restart-tunnel', async (_event, id) => {
    return instanceManager.regenerateTunnel(id);
  });

  ipcMain.handle('bridge:delete-instance', async (_event, id) => {
    return instanceManager.deleteInstance(id);
  });

  ipcMain.handle('bridge:copy-text', (_event, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });

  ipcMain.handle('bridge:open-folder', async (_event, folderPath) => {
    if (folderPath) {
      await shell.openPath(folderPath);
    }
    return true;
  });

  ipcMain.handle('bridge:answer-approval', (_event, { id, approvalId, approved }) => {
    return instanceManager.answerApproval(id, approvalId, approved);
  });

  ipcMain.handle('bridge:set-approval-mode', (_event, { id, mode }) => {
    return instanceManager.setApprovalMode(id, mode);
  });

  ipcMain.handle('bridge:revert-file', async (_event, { id, filePath }) => {
    return instanceManager.revertFile(id, filePath);
  });

  ipcMain.handle('bridge:clear-logs', (_event, id) => {
    return instanceManager.clearLogs(id);
  });

  ipcMain.handle('bridge:get-settings', () => {
    return instanceManager.getSettings();
  });

  ipcMain.handle('bridge:update-settings', (_event, { patch, applyModeToExisting }) => {
    return instanceManager.updateSettings(patch, { applyModeToExisting: Boolean(applyModeToExisting) });
  });
}

app.whenReady().then(async () => {
  instanceManager = new InstanceManager();

  instanceManager.on('instance-updated', (data) => sendToRenderer('bridge:instance-updated', data));
  instanceManager.on('instance-log', (data) => sendToRenderer('bridge:instance-log', data));
  instanceManager.on('instance-deleted', (id) => sendToRenderer('bridge:instance-deleted', id));
  instanceManager.on('link-regenerated', (info) => sendToRenderer('bridge:link-regenerated', info));
  instanceManager.on('global-status', (msg) => sendToRenderer('bridge:global-status', msg));

  registerIpcHandlers();
  createWindow();

  // Auto-resume saved instances after window is ready
  mainWindow.webContents.once('did-finish-load', () => {
    instanceManager.startAllOnBoot();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', async (event) => {
  if (isQuitting) return;
  event.preventDefault();
  isQuitting = true;
  if (instanceManager) {
    await instanceManager.shutdown();
  }
  app.quit();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

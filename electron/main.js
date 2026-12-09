'use strict';

const path = require('node:path');
const { app, BrowserWindow, ipcMain, dialog, clipboard, shell, Menu, Tray, nativeImage } = require('electron');
const { InstanceManager } = require('./instance-manager');

let mainWindow = null;
let instanceManager = null;
let tray = null;
let isQuitting = false;

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function ensureTray() {
  if (tray && !tray.isDestroyed()) return tray;
  const iconPath = path.join(__dirname, '..', 'images', 'vizbridge_logo.png');
  let icon = nativeImage.createFromPath(iconPath);
  if (process.platform === 'win32' && !icon.isEmpty()) {
    icon = icon.resize({ width: 16, height: 16 });
  }
  tray = new Tray(icon);
  tray.setToolTip('VizBridge — Multi-Instance MCP Manager');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show VizBridge', click: () => showMainWindow() },
    { type: 'separator' },
    { label: 'Quit VizBridge', click: () => app.quit() }
  ]));
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
  return tray;
}

function destroyTray() {
  if (tray && !tray.isDestroyed()) {
    tray.destroy();
  }
  tray = null;
}

function syncTrayState() {
  if (instanceManager && instanceManager.getSettings().minimizeToTray) {
    ensureTray();
  } else if (mainWindow && mainWindow.isVisible()) {
    destroyTray();
  }
}

function createWindow() {
  Menu.setApplicationMenu(null);

  mainWindow = new BrowserWindow({
    width: 1220,
    height: 800,
    minWidth: 940,
    minHeight: 620,
    backgroundColor: '#0F1115',
    title: 'VizBridge — Multi-Instance MCP Manager',
    icon: path.join(__dirname, '..', 'images', 'vizbridge_logo.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'ui', 'index.html'));

  mainWindow.on('close', (event) => {
    if (!isQuitting && instanceManager && instanceManager.getSettings().minimizeToTray) {
      event.preventDefault();
      ensureTray();
      mainWindow.hide();
    }
  });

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

  ipcMain.handle('bridge:set-tunnel-provider', (_event, { id, provider }) => {
    return instanceManager.setTunnelProvider(id, provider);
  });

  ipcMain.handle('bridge:check-tailscale', () => {
    return instanceManager.getTailscaleStatus();
  });

  ipcMain.handle('bridge:pick-tailscale-exe', async () => {
    const filters = process.platform === 'win32'
      ? [{ name: 'Tailscale CLI', extensions: ['exe'] }, { name: 'All Files', extensions: ['*'] }]
      : [{ name: 'All Files', extensions: ['*'] }];
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select tailscale.exe',
      properties: ['openFile'],
      filters
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('bridge:open-external', async (_event, url) => {
    const raw = String(url || '').trim();
    if (/^https:\/\//i.test(raw)) {
      await shell.openExternal(raw);
      return true;
    }
    return false;
  });

  ipcMain.handle('bridge:revert-file', async (_event, { id, filePath }) => {
    return instanceManager.revertFile(id, filePath);
  });

  ipcMain.handle('bridge:clear-logs', (_event, id) => {
    return instanceManager.clearLogs(id);
  });

  ipcMain.handle('bridge:delete-history-entry', (_event, { id, entryId }) => {
    return instanceManager.deleteHistoryEntry(id, entryId);
  });

  ipcMain.handle('bridge:clear-history', (_event, id) => {
    return instanceManager.clearHistory(id);
  });

  ipcMain.handle('bridge:add-folder-to-instance', (_event, { id, folderPath }) => {
    return instanceManager.addFolderToInstance(id, folderPath);
  });

  ipcMain.handle('bridge:remove-folder-from-instance', (_event, { id, folderPath }) => {
    return instanceManager.removeFolderFromInstance(id, folderPath);
  });

  ipcMain.handle('bridge:set-active-folder', (_event, { id, folderPath }) => {
    return instanceManager.setActiveFolder(id, folderPath);
  });

  ipcMain.handle('bridge:rollback-conversation', (_event, { id, conversationId, toStepIndex }) => {
    return instanceManager.rollbackConversation(id, conversationId, toStepIndex);
  });

  ipcMain.handle('bridge:delete-conversation', (_event, { id, conversationId }) => {
    return instanceManager.deleteConversation(id, conversationId);
  });

  ipcMain.handle('bridge:stop-command', (_event, { id, cmdId }) => {
    return instanceManager.stopCommand(id, cmdId);
  });

  ipcMain.handle('bridge:get-settings', () => {
    return instanceManager.getSettings();
  });

  ipcMain.handle('bridge:update-settings', (_event, { patch, applyModeToExisting }) => {
    const updated = instanceManager.updateSettings(patch, { applyModeToExisting: Boolean(applyModeToExisting) });
    syncTrayState();
    return updated;
  });

  ipcMain.handle('bridge:test-external-mcp', async (_event, config) => {
    return await instanceManager.testExternalMcp(config);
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
  syncTrayState();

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
  destroyTray();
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

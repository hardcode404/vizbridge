'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, ipcMain, dialog, clipboard, shell, Menu, Tray, nativeImage, nativeTheme, screen, powerMonitor } = require('electron');
const { InstanceManager } = require('./instance-manager');
const { createLanControlServer } = require('./lan-server');
const { executeSystemPowerAction } = require('./power-control');
const {
  syncChromeExtension,
  getChromeExtensionInfo,
  openBrowserExtensionsPage
} = require('./chrome-extension-manager');
const { createDesktopNotifier } = require('./desktop-notifier');

// Ensure desktop toast Web Audio notifications play immediately without gesture blocking
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow = null;
let instanceManager = null;
let lanServer = null;
let desktopNotifier = null;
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

function syncBrandingState() {
  if (!instanceManager) return;
  const s = instanceManager.getSettings();
  const title = `${s.brandTitle || 'VizBridge'} — Workspace Manager`;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setTitle(title);
  }
  if (tray && !tray.isDestroyed()) {
    tray.setToolTip(title);
  }
}

function createWindow() {
  Menu.setApplicationMenu(null);
  const s = instanceManager ? instanceManager.getSettings() : { brandTitle: 'VizBridge', theme: 'dark' };

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: s.theme === 'light' ? '#F5F7FA' : '#0B0E14',
    title: `${s.brandTitle || 'VizBridge'} — Workspace Manager`,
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

  ipcMain.handle('bridge:pick-folders', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Project Folder(s) for Bridge Instance',
      properties: ['openDirectory', 'multiSelections']
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) return [];
    return res.filePaths;
  });

  ipcMain.handle('bridge:add-instance', async (_event, opts) => {
    return instanceManager.addInstance(opts);
  });

  ipcMain.handle('bridge:rename-instance', (_event, { id, name }) => {
    return instanceManager.renameInstance(id, name);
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

  ipcMain.handle('bridge:answer-approval', (_event, { id, approvalId, approved, alwaysAllowPrefix }) => {
    return instanceManager.answerApproval(id, approvalId, approved, { alwaysAllowPrefix });
  });

  ipcMain.handle('bridge:remove-allowed-command', (_event, { id, prefix }) => {
    return instanceManager.removeAllowedCommand(id, prefix);
  });

  ipcMain.handle('bridge:open-terminal', (_event, folderPath) => {
    if (!folderPath || !fs.existsSync(folderPath)) return false;
    try {
      if (process.platform === 'win32') {
        spawn('cmd.exe', ['/c', 'start', '""', 'powershell.exe', '-NoExit', '-Command', `Set-Location -LiteralPath '${folderPath.replace(/'/g, "''")}'`], {
          detached: true, stdio: 'ignore', windowsHide: true
        }).unref();
      } else if (process.platform === 'darwin') {
        spawn('open', ['-a', 'Terminal', folderPath], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn('x-terminal-emulator', [], { cwd: folderPath, detached: true, stdio: 'ignore' }).unref();
      }
      return true;
    } catch (e) {
      return false;
    }
  });

  ipcMain.handle('bridge:open-vscode', (_event, targetPath) => {
    if (!targetPath || !fs.existsSync(targetPath)) return false;
    try {
      const cmd = process.platform === 'win32' ? 'code.cmd' : 'code';
      spawn(cmd, [targetPath], { detached: true, stdio: 'ignore', windowsHide: true, shell: process.platform === 'win32' }).unref();
      return true;
    } catch (e) {
      shell.openPath(targetPath);
      return true;
    }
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

  ipcMain.handle('bridge:set-folder-enabled', (_event, { id, folderPath, enabled }) => {
    return instanceManager.setFolderEnabled(id, folderPath, enabled);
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

  ipcMain.handle('bridge:pin-conversation', (_event, { id, conversationId, pinned }) => {
    return instanceManager.pinConversation(id, conversationId, pinned);
  });

  ipcMain.handle('bridge:regenerate-auth-token', (_event, id) => {
    return instanceManager.regenerateAuthToken(id);
  });

  ipcMain.handle('bridge:get-rotation-reminder', () => {
    return instanceManager.getRotationReminderStatus();
  });

  ipcMain.handle('bridge:snooze-rotation-reminder', (_event, disable = false) => {
    return instanceManager.snoozeRotationReminder(Boolean(disable));
  });

  ipcMain.handle('bridge:rotate-tailscale-hostname', (_event, customHostname = '') => {
    return instanceManager.rotateTailscaleHostname(customHostname);
  });

  ipcMain.handle('bridge:perform-rotation', (_event, opts = {}) => {
    return instanceManager.performScheduledRotation(opts || {});
  });

  ipcMain.handle('bridge:get-step-diff', (_event, { conversationId, stepId, instId }) => {
    return instanceManager.getStepDiff(conversationId, stepId, instId || '');
  });

  ipcMain.handle('bridge:revert-single-step', (_event, { id, conversationId, stepId }) => {
    return instanceManager.revertSingleStep(id, conversationId, stepId);
  });

  ipcMain.handle('bridge:bulk-archive-conversations', (_event, { id, convIds }) => {
    return instanceManager.bulkArchiveConversations(id, convIds);
  });

  ipcMain.handle('bridge:bulk-delete-conversations', (_event, { id, convIds, checkpointRefs }) => {
    return instanceManager.bulkDeleteConversations(id, convIds, checkpointRefs);
  });

  ipcMain.handle('bridge:bulk-restore-archived', (_event, { archiveIds, targetInstanceId, addFolder }) => {
    return instanceManager.bulkRestoreArchived(archiveIds, targetInstanceId, { addFolder: addFolder !== false });
  });

  ipcMain.handle('bridge:bulk-delete-archived', (_event, archiveIds) => {
    return instanceManager.bulkDeleteArchived(archiveIds);
  });

  ipcMain.handle('bridge:get-workspace-intel', (_event, folderPath) => {
    return instanceManager.getWorkspaceIntel(folderPath);
  });

  ipcMain.handle('bridge:save-rule-file', (_event, { folderPath, fileName, content }) => {
    return instanceManager.saveRuleFile(folderPath, fileName, content);
  });

  ipcMain.handle('bridge:read-skill-detail', (_event, { folderPath, skillId }) => {
    return instanceManager.readSkillDetail(folderPath, skillId);
  });

  ipcMain.handle('bridge:save-instance-instruction', (_event, { id, item }) => {
    return instanceManager.saveInstanceInstruction(id, item);
  });

  ipcMain.handle('bridge:toggle-instance-instruction', (_event, { id, instructionId, enabled }) => {
    return instanceManager.toggleInstanceInstruction(id, instructionId, enabled);
  });

  ipcMain.handle('bridge:delete-instance-instruction', (_event, { id, instructionId }) => {
    return instanceManager.deleteInstanceInstruction(id, instructionId);
  });

  ipcMain.handle('bridge:bulk-set-intel-enabled', (_event, { id, instructionIds, rulePaths, skillIds, enabled }) => {
    return instanceManager.bulkSetIntelEnabled(id, { instructionIds, rulePaths, skillIds, enabled });
  });

  ipcMain.handle('bridge:bulk-delete-instructions', (_event, { id, instructionIds }) => {
    return instanceManager.bulkDeleteInstructions(id, instructionIds);
  });

  ipcMain.handle('bridge:create-conversation', (_event, { id, title, folder }) => {
    return instanceManager.createConversation(id, { title, folder });
  });

  ipcMain.handle('bridge:rename-conversation', (_event, { id, conversationId, title }) => {
    return instanceManager.renameConversation(id, conversationId, title);
  });

  ipcMain.handle('bridge:archive-conversation', (_event, { id, conversationId }) => {
    return instanceManager.archiveConversation(id, conversationId);
  });

  ipcMain.handle('bridge:list-archived-conversations', () => {
    return instanceManager.listArchivedConversations();
  });

  ipcMain.handle('bridge:restore-archived-conversation', (_event, { archiveId, targetInstanceId, addFolder }) => {
    return instanceManager.restoreArchivedConversation(archiveId, targetInstanceId, { addFolder: addFolder !== false });
  });

  ipcMain.handle('bridge:delete-archived-conversation', (_event, archiveId) => {
    return instanceManager.deleteArchivedConversation(archiveId);
  });

  ipcMain.handle('bridge:get-checkpoint-detail', (_event, { folderPath, checkpointId }) => {
    return instanceManager.getCheckpointDetail(folderPath, checkpointId);
  });

  ipcMain.handle('bridge:save-conversation-context', (_event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    return instanceManager.saveConversationContext(p.id, p);
  });

  ipcMain.handle('bridge:delete-checkpoint', (_event, { id, folderPath, checkpointId }) => {
    return instanceManager.deleteCheckpoint(id, folderPath, checkpointId);
  });

  ipcMain.handle('bridge:reset-context-meter', (_event, payload) => {
    if (payload && typeof payload === 'object') {
      return instanceManager.resetContextMeter(payload.id, payload.conversationId || '');
    }
    return instanceManager.resetContextMeter(payload);
  });

  ipcMain.handle('bridge:pick-brand-icon', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose Custom Brand Icon (SVG / PNG / WebP)',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['svg', 'png', 'webp', 'jpg', 'jpeg'] }]
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) return null;
    const file = res.filePaths[0];
    const stat = fs.statSync(file);
    if (stat.size > 350 * 1024) {
      throw new Error('Icon file must be under 350 KB.');
    }
    const ext = path.extname(file).toLowerCase();
    const mime = ext === '.svg' ? 'image/svg+xml'
      : ext === '.png' ? 'image/png'
      : ext === '.webp' ? 'image/webp'
      : 'image/jpeg';
    return `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
  });

  ipcMain.handle('bridge:stop-command', (_event, { id, cmdId }) => {
    return instanceManager.stopCommand(id, cmdId);
  });

  ipcMain.handle('bridge:clear-exited-commands', (_event, payload) => {
    if (payload && typeof payload === 'object') {
      return instanceManager.clearExitedCommands(payload.id, { folder: payload.folder || '' });
    }
    return instanceManager.clearExitedCommands(payload);
  });

  ipcMain.handle('bridge:get-command-output', (_event, { id, cmdId }) => {
    return instanceManager.getCommandOutput(id, cmdId);
  });

  ipcMain.handle('bridge:get-settings', () => {
    return {
      ...instanceManager.getSettings(),
      effectiveBrandIcon: instanceManager.getEffectiveBrandIcon()
    };
  });

  ipcMain.handle('bridge:update-settings', async (_event, { patch, applyModeToExisting }) => {
    const updated = instanceManager.updateSettings(patch, { applyModeToExisting: Boolean(applyModeToExisting) });
    syncTrayState();
    syncBrandingState();
    if (desktopNotifier) {
      desktopNotifier.syncTheme();
    }
    if (lanServer) {
      await lanServer.syncFromSettings();
    }
    return {
      ...updated,
      effectiveBrandIcon: instanceManager.getEffectiveBrandIcon()
    };
  });

  ipcMain.handle('bridge:get-lan-status', () => {
    return lanServer ? lanServer.getStatus() : { running: false, enabled: false, port: 3790, hasPassword: false, urls: [], tailscaleUrls: [], activeSessions: 0 };
  });

  ipcMain.handle('bridge:set-lan-password', async (_event, password) => {
    const settings = instanceManager.setLanPassword(password);
    const status = lanServer ? await lanServer.syncFromSettings() : null;
    return { ok: true, settings, status };
  });

  ipcMain.handle('bridge:revoke-lan-sessions', () => {
    const revoked = lanServer ? lanServer.revokeAllSessions() : 0;
    return { ok: true, revoked, status: lanServer ? lanServer.getStatus() : null };
  });

  ipcMain.handle('bridge:system-power', async (_event, payload) => {
    const action = typeof payload === 'string' ? payload : (payload && payload.action);
    return await executeSystemPowerAction(action, { delayMs: 800 });
  });

  ipcMain.handle('bridge:test-external-mcp', async (_event, config) => {
    return await instanceManager.testExternalMcp(config);
  });

  ipcMain.handle('bridge:authorize-external-mcp', async (_event, config) => {
    return await instanceManager.authorizeExternalMcp(config, {
      openExternal: (authUrl) => shell.openExternal(authUrl)
    });
  });

  ipcMain.handle('bridge:disconnect-external-mcp-oauth', (_event, url) => {
    return instanceManager.disconnectExternalMcpOAuth(url);
  });

  ipcMain.handle('bridge:get-external-mcp-oauth-status', (_event, url) => {
    return instanceManager.getExternalMcpOAuthStatus(url);
  });

  ipcMain.handle('bridge:get-external-mcp-oauth-statuses', (_event, urls) => {
    return instanceManager.getExternalMcpOAuthStatuses(urls);
  });

  ipcMain.handle('bridge:get-chrome-extension-info', () => {
    return getChromeExtensionInfo({
      bridgeHomeDir: instanceManager ? instanceManager.bridgeHomeDir : undefined,
      autoSync: true
    });
  });

  ipcMain.handle('bridge:sync-chrome-extension', () => {
    return getChromeExtensionInfo({
      bridgeHomeDir: instanceManager ? instanceManager.bridgeHomeDir : undefined,
      autoSync: true
    });
  });

  ipcMain.handle('bridge:open-browser-extensions', (_event, browserId) => {
    const info = getChromeExtensionInfo({
      bridgeHomeDir: instanceManager ? instanceManager.bridgeHomeDir : undefined,
      autoSync: true
    });
    if (info && info.targetDir) {
      clipboard.writeText(info.targetDir);
    }
    const launched = openBrowserExtensionsPage(browserId || undefined, { browsers: info.browsers });
    return { ...launched, targetDir: info.targetDir, info };
  });

  ipcMain.handle('bridge:get-notifier-status', () => {
    return desktopNotifier ? desktopNotifier.getStatus() : { running: false, port: 3789, enabled: true };
  });

  ipcMain.handle('bridge:test-desktop-toast', (_event, opts = {}) => {
    if (!desktopNotifier) return { ok: false, error: 'Desktop notifier is not initialized' };
    return desktopNotifier.notify({
      kind: opts.kind || 'approval',
      platform: opts.platform || 'VizBridge',
      badge: opts.badge || 'Test Alert',
      title: opts.title || 'Desktop Toast & Sound Ready',
      message: opts.message || 'VizBridge will pop right here whenever Gemini, Claude, ChatGPT, or an internal safety prompt needs approval.',
      ctaText: 'Click to focus VizBridge',
      soundPreset: opts.soundPreset,
      volume: opts.volume,
      soundEnabled: opts.soundEnabled !== false,
      force: true,
      onClick: () => showMainWindow()
    });
  });
}

app.whenReady().then(async () => {
  instanceManager = new InstanceManager();
  lanServer = createLanControlServer({
    instanceManager,
    sessionsFilePath: path.join(instanceManager.bridgeHomeDir, 'lan-sessions.json')
  });
  desktopNotifier = createDesktopNotifier({
    electron: { BrowserWindow, ipcMain, screen, nativeTheme },
    getSettings: () => (instanceManager ? instanceManager.getSettings() : {}),
    getBrandIcon: () => (instanceManager ? instanceManager.getEffectiveBrandIcon() : ''),
    onInternalApprovalClick: ({ instanceId, approvalId }) => {
      showMainWindow();
      sendToRenderer('bridge:focus-instance', { instanceId, approvalId });
    }
  });

  instanceManager.on('instance-updated', (data) => sendToRenderer('bridge:instance-updated', data));
  instanceManager.on('instance-log', (data) => sendToRenderer('bridge:instance-log', data));
  instanceManager.on('instance-cmd-output', (data) => sendToRenderer('bridge:instance-cmd-output', data));
  instanceManager.on('instance-deleted', (id) => sendToRenderer('bridge:instance-deleted', id));
  instanceManager.on('archive-updated', (items) => sendToRenderer('bridge:archive-updated', items));
  instanceManager.on('link-regenerated', (info) => sendToRenderer('bridge:link-regenerated', info));
  instanceManager.on('global-status', (msg) => sendToRenderer('bridge:global-status', msg));
  instanceManager.on('approval-requested', ({ instanceId, instanceName, approval }) => {
    if (!desktopNotifier || !instanceManager) return;
    const s = instanceManager.getSettings();
    if (s.desktopNotificationsEnabled === false || s.notifyInternalApprovals === false) return;
    const action = (approval && approval.action) || 'Approval Needed';
    const detail = (approval && approval.detail) || (approval && approval.reason) || '';
    desktopNotifier.notify({
      kind: 'internal-approval',
      platform: 'VizBridge',
      badge: 'Approval',
      title: `${instanceName}: ${action}`,
      message: detail || 'An AI tool action requires your approval in VizBridge.',
      ctaText: 'Click to open VizBridge & review',
      instanceId,
      approvalId: approval && approval.id
    });
  });
  instanceManager.on('approval-resolved', ({ instanceId, approvalId }) => {
    if (desktopNotifier && instanceId && approvalId) {
      desktopNotifier.dismissApproval(instanceId, approvalId);
    }
  });

  registerIpcHandlers();
  createWindow();
  syncTrayState();
  try {
    syncChromeExtension({ bridgeHomeDir: instanceManager.bridgeHomeDir });
  } catch (_err) {
    // Non-fatal if extension sync cannot write on startup
  }
  desktopNotifier.start().catch(() => {});
  lanServer.syncFromSettings().catch(() => {});

  // Auto-resume saved instances after window is ready
  mainWindow.webContents.once('did-finish-load', () => {
    instanceManager.startAllOnBoot();
  });

  // Reconcile running commands after OS sleep/hibernate so dead child processes don't stay stuck as "running".
  powerMonitor.on('resume', () => {
    if (!instanceManager || typeof instanceManager.reconcileCommands !== 'function') return;
    instanceManager.reconcileCommands();
    setTimeout(() => {
      if (instanceManager && typeof instanceManager.reconcileCommands === 'function') {
        instanceManager.reconcileCommands();
      }
    }, 2000);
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
  if (desktopNotifier) {
    await desktopNotifier.destroy();
  }
  if (lanServer) {
    await lanServer.destroy();
  }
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

'use strict';

const { contextBridge, ipcRenderer, webFrame } = require('electron');

contextBridge.exposeInMainWorld('bridgeApi', {
  setZoomFactor: (factor) => {
    const clamped = Math.min(1.35, Math.max(0.8, Number(factor) || 1));
    webFrame.setZoomFactor(clamped);
    return clamped;
  },
  listInstances: () => ipcRenderer.invoke('bridge:list'),
  pickFolder: () => ipcRenderer.invoke('bridge:pick-folder'),
  pickFolders: () => ipcRenderer.invoke('bridge:pick-folders'),
  addInstance: (opts) => ipcRenderer.invoke('bridge:add-instance', opts),
  renameInstance: (id, name) => ipcRenderer.invoke('bridge:rename-instance', { id, name }),
  startInstance: (id) => ipcRenderer.invoke('bridge:start-instance', id),
  stopInstance: (id) => ipcRenderer.invoke('bridge:stop-instance', id),
  restartTunnel: (id) => ipcRenderer.invoke('bridge:restart-tunnel', id),
  deleteInstance: (id) => ipcRenderer.invoke('bridge:delete-instance', id),
  copyText: (text) => ipcRenderer.invoke('bridge:copy-text', text),
  openFolder: (folderPath) => ipcRenderer.invoke('bridge:open-folder', folderPath),
  openTerminal: (folderPath) => ipcRenderer.invoke('bridge:open-terminal', folderPath),
  openVscode: (targetPath) => ipcRenderer.invoke('bridge:open-vscode', targetPath),
  answerApproval: (id, approvalId, approved, alwaysAllowPrefix = '') =>
    ipcRenderer.invoke('bridge:answer-approval', { id, approvalId, approved, alwaysAllowPrefix }),
  removeAllowedCommand: (id, prefix) => ipcRenderer.invoke('bridge:remove-allowed-command', { id, prefix }),
  setApprovalMode: (id, mode) => ipcRenderer.invoke('bridge:set-approval-mode', { id, mode }),
  setTunnelProvider: (id, provider) => ipcRenderer.invoke('bridge:set-tunnel-provider', { id, provider }),
  checkTailscale: () => ipcRenderer.invoke('bridge:check-tailscale'),
  pickTailscaleExe: () => ipcRenderer.invoke('bridge:pick-tailscale-exe'),
  openExternal: (url) => ipcRenderer.invoke('bridge:open-external', url),
  revertFile: (id, filePath) => ipcRenderer.invoke('bridge:revert-file', { id, filePath }),
  clearLogs: (id) => ipcRenderer.invoke('bridge:clear-logs', id),
  deleteHistoryEntry: (id, entryId) => ipcRenderer.invoke('bridge:delete-history-entry', { id, entryId }),
  clearHistory: (id) => ipcRenderer.invoke('bridge:clear-history', id),
  addFolderToInstance: (id, folderPath) => ipcRenderer.invoke('bridge:add-folder-to-instance', { id, folderPath }),
  removeFolderFromInstance: (id, folderPath) => ipcRenderer.invoke('bridge:remove-folder-from-instance', { id, folderPath }),
  setFolderEnabled: (id, folderPath, enabled) => ipcRenderer.invoke('bridge:set-folder-enabled', { id, folderPath, enabled }),
  setActiveFolder: (id, folderPath) => ipcRenderer.invoke('bridge:set-active-folder', { id, folderPath }),
  rollbackConversation: (id, conversationId, toStepIndex = 0) =>
    ipcRenderer.invoke('bridge:rollback-conversation', { id, conversationId, toStepIndex }),
  deleteConversation: (id, conversationId) => ipcRenderer.invoke('bridge:delete-conversation', { id, conversationId }),
  pinConversation: (id, conversationId, pinned) => ipcRenderer.invoke('bridge:pin-conversation', { id, conversationId, pinned }),
  regenerateAuthToken: (id) => ipcRenderer.invoke('bridge:regenerate-auth-token', id),
  getRotationReminder: () => ipcRenderer.invoke('bridge:get-rotation-reminder'),
  snoozeRotationReminder: (disable = false) => ipcRenderer.invoke('bridge:snooze-rotation-reminder', Boolean(disable)),
  rotateTailscaleHostname: (customHostname = '') => ipcRenderer.invoke('bridge:rotate-tailscale-hostname', customHostname),
  performRotation: (opts = {}) => ipcRenderer.invoke('bridge:perform-rotation', opts),
  getStepDiff: (conversationId, stepId, instId = '') =>
    ipcRenderer.invoke('bridge:get-step-diff', { conversationId, stepId, instId }),
  revertSingleStep: (id, conversationId, stepId) => ipcRenderer.invoke('bridge:revert-single-step', { id, conversationId, stepId }),
  bulkArchiveConversations: (id, convIds) => ipcRenderer.invoke('bridge:bulk-archive-conversations', { id, convIds }),
  bulkDeleteConversations: (id, convIds, checkpointRefs = []) =>
    ipcRenderer.invoke('bridge:bulk-delete-conversations', { id, convIds, checkpointRefs }),
  bulkRestoreArchived: (archiveIds, targetInstanceId, addFolder = true) =>
    ipcRenderer.invoke('bridge:bulk-restore-archived', { archiveIds, targetInstanceId, addFolder }),
  bulkDeleteArchived: (archiveIds) => ipcRenderer.invoke('bridge:bulk-delete-archived', archiveIds),
  getWorkspaceIntel: (folderPath) => ipcRenderer.invoke('bridge:get-workspace-intel', folderPath),
  saveRuleFile: (folderPath, fileName, content) => ipcRenderer.invoke('bridge:save-rule-file', { folderPath, fileName, content }),
  readSkillDetail: (folderPath, skillId) => ipcRenderer.invoke('bridge:read-skill-detail', { folderPath, skillId }),
  saveInstanceInstruction: (id, item) => ipcRenderer.invoke('bridge:save-instance-instruction', { id, item }),
  toggleInstanceInstruction: (id, instructionId, enabled) =>
    ipcRenderer.invoke('bridge:toggle-instance-instruction', { id, instructionId, enabled }),
  deleteInstanceInstruction: (id, instructionId) =>
    ipcRenderer.invoke('bridge:delete-instance-instruction', { id, instructionId }),
  bulkSetIntelEnabled: (id, payload) =>
    ipcRenderer.invoke('bridge:bulk-set-intel-enabled', { id, ...(payload || {}) }),
  bulkDeleteInstructions: (id, instructionIds) =>
    ipcRenderer.invoke('bridge:bulk-delete-instructions', { id, instructionIds }),
  createConversation: (id, title, folder) => ipcRenderer.invoke('bridge:create-conversation', { id, title, folder }),
  renameConversation: (id, conversationId, title) => ipcRenderer.invoke('bridge:rename-conversation', { id, conversationId, title }),
  archiveConversation: (id, conversationId) => ipcRenderer.invoke('bridge:archive-conversation', { id, conversationId }),
  listArchivedConversations: () => ipcRenderer.invoke('bridge:list-archived-conversations'),
  restoreArchivedConversation: (archiveId, targetInstanceId, addFolder = true) =>
    ipcRenderer.invoke('bridge:restore-archived-conversation', { archiveId, targetInstanceId, addFolder }),
  deleteArchivedConversation: (archiveId) => ipcRenderer.invoke('bridge:delete-archived-conversation', archiveId),
  getCheckpointDetail: (folderPath, checkpointId) => ipcRenderer.invoke('bridge:get-checkpoint-detail', { folderPath, checkpointId }),
  saveConversationContext: (payload) => ipcRenderer.invoke('bridge:save-conversation-context', payload),
  deleteCheckpoint: (id, folderPath, checkpointId) => ipcRenderer.invoke('bridge:delete-checkpoint', { id, folderPath, checkpointId }),
  resetContextMeter: (id, conversationId = '') => ipcRenderer.invoke('bridge:reset-context-meter', { id, conversationId }),
  pickBrandIcon: () => ipcRenderer.invoke('bridge:pick-brand-icon'),
  stopCommand: (id, cmdId) => ipcRenderer.invoke('bridge:stop-command', { id, cmdId }),
  clearExitedCommands: (id, folder = '') => ipcRenderer.invoke('bridge:clear-exited-commands', folder ? { id, folder } : id),
  getCommandOutput: (id, cmdId) => ipcRenderer.invoke('bridge:get-command-output', { id, cmdId }),
  getSettings: () => ipcRenderer.invoke('bridge:get-settings'),
  updateSettings: (patch, applyModeToExisting = false) =>
    ipcRenderer.invoke('bridge:update-settings', { patch, applyModeToExisting }),
  getLanStatus: () => ipcRenderer.invoke('bridge:get-lan-status'),
  setLanPassword: (password) => ipcRenderer.invoke('bridge:set-lan-password', password),
  revokeLanSessions: () => ipcRenderer.invoke('bridge:revoke-lan-sessions'),
  systemPower: (action) => ipcRenderer.invoke('bridge:system-power', action),
  testExternalMcp: (config) => ipcRenderer.invoke('bridge:test-external-mcp', config),
  authorizeExternalMcp: (config) => ipcRenderer.invoke('bridge:authorize-external-mcp', config),
  disconnectExternalMcpOAuth: (url) => ipcRenderer.invoke('bridge:disconnect-external-mcp-oauth', url),
  getExternalMcpOAuthStatus: (url) => ipcRenderer.invoke('bridge:get-external-mcp-oauth-status', url),
  getExternalMcpOAuthStatuses: (urls) => ipcRenderer.invoke('bridge:get-external-mcp-oauth-statuses', urls),
  getChromeExtensionInfo: () => ipcRenderer.invoke('bridge:get-chrome-extension-info'),
  syncChromeExtension: () => ipcRenderer.invoke('bridge:sync-chrome-extension'),
  openBrowserExtensions: (browserId = '') => ipcRenderer.invoke('bridge:open-browser-extensions', browserId),
  getNotifierStatus: () => ipcRenderer.invoke('bridge:get-notifier-status'),
  testDesktopToast: (opts = {}) => ipcRenderer.invoke('bridge:test-desktop-toast', opts),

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
  onCommandOutput: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('bridge:instance-cmd-output', handler);
    return () => ipcRenderer.removeListener('bridge:instance-cmd-output', handler);
  },
  onInstanceDeleted: (cb) => {
    const handler = (_e, id) => cb(id);
    ipcRenderer.on('bridge:instance-deleted', handler);
    return () => ipcRenderer.removeListener('bridge:instance-deleted', handler);
  },
  onArchiveUpdated: (cb) => {
    const handler = (_e, items) => cb(items);
    ipcRenderer.on('bridge:archive-updated', handler);
    return () => ipcRenderer.removeListener('bridge:archive-updated', handler);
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
  },
  onFocusInstance: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('bridge:focus-instance', handler);
    return () => ipcRenderer.removeListener('bridge:focus-instance', handler);
  }
});

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { spawn, execSync, execFileSync } = require('node:child_process');

const { ensureCloudflaredBinary } = require('../cloudflared');
const { createTunnelManager } = require('../tunnel-manager');
const {
  TAILSCALE_HTTPS_PORTS,
  findTailscaleBinary,
  buildTailscalePublicUrl,
  rotateTailscaleHostname,
  getTailscaleStatus,
  createTailscaleTunnelManager
} = require('../tailscale-tunnel');
const { sanitizePreset } = require('./desktop-notifier');
const { hashPassword } = require('./lan-server');
const { sanitizeExternalMcps, testExternalMcpConfig } = require('../secure-folder-mcp/mcp-hub');
const {
  authorizeOAuthMcp,
  deleteOAuthRecord,
  getOAuthStatus
} = require('../secure-folder-mcp/mcp-oauth');
const { createContextCompactor, generateConversationId } = require('../secure-folder-mcp/context-compactor');
const { getVizBridgeHomeDir } = require('../secure-folder-mcp/home-dir');
const {
  discoverSkills,
  readSkillContent,
  discoverProjectRules,
  saveProjectRuleFile,
  buildUnifiedDiff,
  loadStepSnapshot,
  saveStepSnapshot,
  deleteConversationSnapshots,
  slimStepSnapshot,
  isBloatedStepSnapshot,
  enforceSnapshotBudget,
  pruneOrphanSnapshots,
  pruneTrashDir,
  getFolderGitStatus,
  getFolderGitStatusAsync
} = require('../secure-folder-mcp/workspace-intel');

const GIT_CACHE_TTL_MS = 12000;
const CONV_SAVE_DEBOUNCE_MS = 450;
const CMD_OUTPUT_BATCH_MS = 80;
const CMD_INLINE_OUTPUT_LIMIT = 2000;

const DEFAULT_SETTINGS = {
  brandTitle: 'VizBridge',
  brandIcon: '',
  theme: 'dark',
  uiScale: 100,
  contextBudgetTokens: 512000,
  contextWarnPct: 70,
  contextUrgentPct: 90,
  contextIdleResetMin: 60,
  contextImageTokens: 1000,
  listDirMaxPerFolder: 25,
  extraSkillDirs: [],
  disabledSkills: [],
  disabledRules: [],
  appSystemInstructions: '',
  relaxedToolHints: false,
  defaultApprovalMode: 'default',
  defaultTunnelProvider: 'cloudflare',
  tailscalePath: '',
  basePort: 3737,
  autoResumeOnBoot: true,
  tunnelHealthIntervalSec: 30,
  autoCheckpointSec: 60,
  maxLogLines: 500,
  notifyLinkRegen: true,
  weeklyRotationReminder: true,
  rotationReminderDays: 7,
  lastRotationReminderAt: 0,
  tailscaleDomainRotatedAt: 0,
  lanControlEnabled: false,
  lanControlPort: 3790,
  lanControlPasswordHash: '',
  minimizeToTray: false,
  enableBrowserTool: true,
  browserAllowExternalUrls: false,
  screenshotResolution: '720p',
  desktopNotificationsEnabled: true,
  desktopNotificationSound: true,
  desktopNotificationPreset: 'marimba',
  desktopNotificationDonePreset: 'cadence',
  desktopNotificationVolume: 65,
  notifyInternalApprovals: true,
  externalMcps: []
};

function loadDefaultBrandIconDataUri() {
  for (const p of [
    path.join(__dirname, '..', 'images', 'vizbridge_logo.png'),
    path.join(__dirname, '..', 'images', 'vizbridge_logo.svg')
  ]) {
    try {
      if (fs.existsSync(p)) {
        const mime = p.endsWith('.svg') ? 'image/svg+xml' : 'image/png';
        return `data:${mime};base64,${fs.readFileSync(p).toString('base64')}`;
      }
    } catch (e) {}
  }
  return '';
}

function getBridgeHomeDir(customDir) {
  return getVizBridgeHomeDir(customDir);
}

function getInstancesFilePath() {
  return path.join(getBridgeHomeDir(), 'gui-instances.json');
}

function getHistoryDirPath() {
  return path.join(getBridgeHomeDir(), 'gui-history');
}

function getCloudflaredBinDir() {
  return path.join(getBridgeHomeDir(), 'bin');
}

function resolveServerScriptPath() {
  const unpacked = path.join(__dirname, '..', 'secure-folder-mcp', 'server.js').replace('app.asar', 'app.asar.unpacked');
  if (fs.existsSync(unpacked)) return unpacked;
  return path.join(__dirname, '..', 'secure-folder-mcp', 'server.js');
}

function isPortAvailable(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

async function findFreePort(reservedPorts = new Set(), startPort = BASE_PORT) {
  let port = startPort;
  while (port < 65535) {
    if (!reservedPorts.has(port) && await isPortAvailable(port)) {
      return port;
    }
    port++;
  }
  throw new Error('No free TCP port available');
}

function generateAuthToken() {
  return crypto.randomBytes(24).toString('hex');
}

function sanitizeInstanceName(projectDir, existingNames = []) {
  const base = path.basename(projectDir) || projectDir;
  if (!existingNames.includes(base)) return base;
  let n = 2;
  while (existingNames.includes(`${base} (${n})`)) {
    n++;
  }
  return `${base} (${n})`;
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

function killPidTree(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /PID ${num} /T /F`, { stdio: 'ignore', windowsHide: true });
    } else {
      try { process.kill(-num, 'SIGTERM'); } catch (e) { process.kill(num, 'SIGTERM'); }
    }
    return true;
  } catch (e) {
    return !isPidAlive(num);
  }
}

function normalizeFolderKey(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function resolveCommandOwnerFolder(cmdCwd, folders, defaultFolder = '') {
  const list = Array.isArray(folders) && folders.length
    ? folders.filter(Boolean)
    : (defaultFolder ? [defaultFolder] : []);
  const normCwd = normalizeFolderKey(cmdCwd);
  if (!normCwd) return defaultFolder || list[0] || '';
  let best = '';
  let bestLen = -1;
  for (const f of list) {
    const nf = normalizeFolderKey(f);
    if (!nf) continue;
    if ((normCwd === nf || normCwd.startsWith(`${nf}/`)) && nf.length > bestLen) {
      best = f;
      bestLen = nf.length;
    }
  }
  return best || defaultFolder || list[0] || '';
}

function commandMatchesFolderFilter(cmd, folderFilter, folders, defaultFolder = '') {
  if (!folderFilter || String(folderFilter).trim().toLowerCase() === 'all') return true;
  const target = normalizeFolderKey(folderFilter);
  if (!target) return true;
  const owner = resolveCommandOwnerFolder(cmd && cmd.cwd, folders, defaultFolder);
  if (normalizeFolderKey(owner) === target) return true;
  const normCwd = normalizeFolderKey(cmd && cmd.cwd);
  return Boolean(normCwd && (normCwd === target || normCwd.startsWith(`${target}/`)));
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore', windowsHide: true });
    } else {
      child.kill('SIGTERM');
    }
  } catch (e) {
    try { child.kill(); } catch (err) {}
  }
}

class InstanceManager extends EventEmitter {
  constructor({ bridgeHomeDir } = {}) {
    super();
    this.bridgeHomeDir = getBridgeHomeDir(bridgeHomeDir);
    this.instancesFilePath = path.join(this.bridgeHomeDir, 'gui-instances.json');
    this.settingsFilePath = path.join(this.bridgeHomeDir, 'gui-settings.json');
    this.historyDirPath = path.join(this.bridgeHomeDir, 'gui-history');
    this.conversationsDirPath = path.join(this.bridgeHomeDir, 'gui-conversations');
    this.archiveFilePath = path.join(this.bridgeHomeDir, 'gui-archived-conversations.json');
    this.contextStoreDir = path.join(this.bridgeHomeDir, 'context');
    this.cloudflaredBinDir = path.join(this.bridgeHomeDir, 'bin');
    this.settings = { ...DEFAULT_SETTINGS };
    this.instances = new Map();
    this.archivedConversations = [];
    this.cloudflaredBin = null;
    this.cloudflaredPromise = null;
    this.isShuttingDown = false;
    this.nextRevertReqId = 1;
    this.pendingReverts = new Map();
    this.gitStatusCache = new Map(); // folderLower -> { status, updatedAt, inflight }
    this.checkpointCache = new Map(); // folderLower -> { dirMtimeMs, idxMtimeMs, entries }
    this.convSaveTimers = new Map(); // instId -> timeout
    this.cmdOutputBatches = new Map(); // instId::cmdId -> { instanceId, cmdId, chunk, timer }
    this.cmdStopTimers = new Map(); // instId::cmdId -> timeout
    this._ensureDirs();
    this._loadSettings();
    this._loadArchivedConversations();
    this._loadPersistedInstances();
    this.storageHygieneTimer = setTimeout(() => {
      this.storageHygieneTimer = null;
      if (this.isShuttingDown) return;
      try {
        this.runStorageHygiene();
      } catch (e) {}
    }, 200);
    this.storageHygieneTimer.unref();
  }

  _collectAllActiveConversationIds(excludeInstId = '') {
    const ids = new Set();
    for (const [instId, inst] of this.instances.entries()) {
      if (excludeInstId && instId === excludeInstId) continue;
      for (const convId of inst.conversations.keys()) {
        ids.add(convId);
      }
    }
    return ids;
  }

  runStorageHygiene(opts = {}) {
    const activeIds = this._collectAllActiveConversationIds();
    const orphans = pruneOrphanSnapshots(this.bridgeHomeDir, activeIds, opts);
    const snapshots = enforceSnapshotBudget(this.bridgeHomeDir, '', opts);
    const trash = pruneTrashDir(this.bridgeHomeDir, opts);
    return { orphans, snapshots, trash };
  }

  _loadSettings() {
    if (!fs.existsSync(this.settingsFilePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.settingsFilePath, 'utf8'));
      this.settings = this._sanitizeSettings({ ...DEFAULT_SETTINGS, ...parsed });
    } catch (e) {}
  }

  _sanitizeSettings(raw) {
    const warnPct = Math.min(95, Math.max(10, Number.isFinite(Number(raw.contextWarnPct)) ? Math.round(Number(raw.contextWarnPct)) : DEFAULT_SETTINGS.contextWarnPct));
    let urgentPct = Math.min(100, Math.max(20, Number.isFinite(Number(raw.contextUrgentPct)) ? Math.round(Number(raw.contextUrgentPct)) : DEFAULT_SETTINGS.contextUrgentPct));
    if (urgentPct < warnPct + 5) urgentPct = Math.min(100, warnPct + 5);
    const brandTitleRaw = typeof raw.brandTitle === 'string' ? raw.brandTitle.trim() : '';
    const brandIconRaw = typeof raw.brandIcon === 'string' ? raw.brandIcon.trim() : '';
    const safeBrandIcon = /^data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/.test(brandIconRaw) && brandIconRaw.length <= 512000
      ? brandIconRaw
      : '';
    return {
      brandTitle: brandTitleRaw.slice(0, 60) || DEFAULT_SETTINGS.brandTitle,
      brandIcon: safeBrandIcon,
      theme: ['dark', 'light', 'system'].includes(raw.theme) ? raw.theme : DEFAULT_SETTINGS.theme,
      uiScale: Math.min(130, Math.max(85, Number.isFinite(Number(raw.uiScale)) ? Math.round(Number(raw.uiScale)) : DEFAULT_SETTINGS.uiScale)),
      contextBudgetTokens: Math.min(2000000, Math.max(0, Number.isFinite(Number(raw.contextBudgetTokens)) ? Math.round(Number(raw.contextBudgetTokens)) : DEFAULT_SETTINGS.contextBudgetTokens)),
      contextWarnPct: warnPct,
      contextUrgentPct: urgentPct,
      contextIdleResetMin: Math.min(1440, Math.max(0, Number.isFinite(Number(raw.contextIdleResetMin)) ? Math.round(Number(raw.contextIdleResetMin)) : DEFAULT_SETTINGS.contextIdleResetMin)),
      contextImageTokens: Math.min(20000, Math.max(0, Number.isFinite(Number(raw.contextImageTokens)) ? Math.round(Number(raw.contextImageTokens)) : DEFAULT_SETTINGS.contextImageTokens)),
      listDirMaxPerFolder: Math.min(500, Math.max(0, Number.isFinite(Number(raw.listDirMaxPerFolder)) ? Math.round(Number(raw.listDirMaxPerFolder)) : DEFAULT_SETTINGS.listDirMaxPerFolder)),
      extraSkillDirs: Array.isArray(raw.extraSkillDirs) ? raw.extraSkillDirs.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 20) : [],
      disabledSkills: Array.isArray(raw.disabledSkills) ? Array.from(new Set(raw.disabledSkills.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))).slice(0, 200) : [],
      disabledRules: Array.isArray(raw.disabledRules) ? Array.from(new Set(raw.disabledRules.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))).slice(0, 200) : [],
      appSystemInstructions: typeof raw.appSystemInstructions === 'string' ? raw.appSystemInstructions.slice(0, 24000) : '',
      relaxedToolHints: Boolean(raw.relaxedToolHints),
      defaultApprovalMode: ['default', 'auto', 'review', 'turbo'].includes(raw.defaultApprovalMode)
        ? raw.defaultApprovalMode
        : DEFAULT_SETTINGS.defaultApprovalMode,
      defaultTunnelProvider: raw.defaultTunnelProvider === 'tailscale' ? 'tailscale' : 'cloudflare',
      tailscalePath: typeof raw.tailscalePath === 'string' ? raw.tailscalePath.trim() : '',
      basePort: Math.min(65000, Math.max(1024, Number(raw.basePort) || DEFAULT_SETTINGS.basePort)),
      autoResumeOnBoot: raw.autoResumeOnBoot !== false,
      tunnelHealthIntervalSec: Math.min(3600, Math.max(0, Number.isFinite(Number(raw.tunnelHealthIntervalSec)) ? Number(raw.tunnelHealthIntervalSec) : DEFAULT_SETTINGS.tunnelHealthIntervalSec)),
      autoCheckpointSec: Math.min(300, Math.max(0, Number.isFinite(Number(raw.autoCheckpointSec)) ? Number(raw.autoCheckpointSec) : DEFAULT_SETTINGS.autoCheckpointSec)),
      maxLogLines: Math.min(5000, Math.max(50, Number(raw.maxLogLines) || DEFAULT_SETTINGS.maxLogLines)),
      notifyLinkRegen: raw.notifyLinkRegen !== false,
      weeklyRotationReminder: raw.weeklyRotationReminder !== false,
      rotationReminderDays: Math.min(90, Math.max(1, Number(raw.rotationReminderDays) || DEFAULT_SETTINGS.rotationReminderDays)),
      lastRotationReminderAt: Math.max(0, Number(raw.lastRotationReminderAt) || 0),
      tailscaleDomainRotatedAt: Math.max(0, Number(raw.tailscaleDomainRotatedAt) || 0),
      lanControlEnabled: Boolean(raw.lanControlEnabled),
      lanControlPort: Math.min(65000, Math.max(1024, Number(raw.lanControlPort) || DEFAULT_SETTINGS.lanControlPort)),
      lanControlPasswordHash: typeof raw.lanControlPasswordHash === 'string' && raw.lanControlPasswordHash.startsWith('scrypt:')
        ? raw.lanControlPasswordHash
        : '',
      minimizeToTray: Boolean(raw.minimizeToTray),
      enableBrowserTool: raw.enableBrowserTool !== false,
      browserAllowExternalUrls: Boolean(raw.browserAllowExternalUrls),
      screenshotResolution: ['480p', '720p', '1080p'].includes(raw.screenshotResolution)
        ? raw.screenshotResolution
        : DEFAULT_SETTINGS.screenshotResolution,
      desktopNotificationsEnabled: raw.desktopNotificationsEnabled !== false,
      desktopNotificationSound: raw.desktopNotificationSound !== false,
      desktopNotificationPreset: sanitizePreset(raw.desktopNotificationPreset, DEFAULT_SETTINGS.desktopNotificationPreset),
      desktopNotificationDonePreset: sanitizePreset(raw.desktopNotificationDonePreset, DEFAULT_SETTINGS.desktopNotificationDonePreset),
      desktopNotificationVolume: Math.min(100, Math.max(10, Number(raw.desktopNotificationVolume) || DEFAULT_SETTINGS.desktopNotificationVolume)),
      notifyInternalApprovals: raw.notifyInternalApprovals !== false,
      externalMcps: sanitizeExternalMcps(raw.externalMcps || [])
    };
  }

  getEffectiveBrandIcon() {
    return this.settings.brandIcon || loadDefaultBrandIconDataUri();
  }

  getSettings() {
    const { lanControlPasswordHash, ...publicSettings } = this.settings;
    return {
      ...publicSettings,
      hasLanPassword: Boolean(lanControlPasswordHash)
    };
  }

  getLanPasswordHash() {
    return this.settings.lanControlPasswordHash || '';
  }

  setLanPassword(password) {
    const hashed = hashPassword(password);
    this.settings = this._sanitizeSettings({
      ...this.settings,
      lanControlPasswordHash: hashed
    });
    try {
      this._ensureDirs();
      fs.writeFileSync(this.settingsFilePath, JSON.stringify(this.settings, null, 2), 'utf8');
    } catch (e) {}
    return this.getSettings();
  }

  async testExternalMcp(config) {
    return await testExternalMcpConfig(config, { bridgeHomeDir: this.bridgeHomeDir });
  }

  getExternalMcpOAuthStatus(url) {
    return getOAuthStatus(url, { bridgeHomeDir: this.bridgeHomeDir });
  }

  getExternalMcpOAuthStatuses(urls = []) {
    const out = {};
    for (const raw of Array.isArray(urls) ? urls : []) {
      const u = String(raw || '').trim();
      if (!u) continue;
      out[u] = getOAuthStatus(u, { bridgeHomeDir: this.bridgeHomeDir });
    }
    return out;
  }

  async authorizeExternalMcp(config, { openExternal } = {}) {
    const [cfg] = sanitizeExternalMcps([{ ...(config || {}), transport: 'http', authType: 'oauth', enabled: true }]);
    if (!cfg || !cfg.url) {
      throw new Error('A valid HTTP/HTTPS MCP Server URL is required for OAuth sign-in.');
    }
    const res = await authorizeOAuthMcp({
      url: cfg.url,
      clientId: cfg.oauthClientId,
      clientSecret: cfg.oauthClientSecret,
      scope: cfg.oauthScope,
      bridgeHomeDir: this.bridgeHomeDir,
      openExternal
    });
    for (const inst of this.instances.values()) {
      try {
        inst.serverProcess?.send({ type: 'reset-external-mcp-auth', url: cfg.url });
      } catch (e) {}
    }
    return {
      ...res,
      oauthStatus: getOAuthStatus(cfg.url, { bridgeHomeDir: this.bridgeHomeDir })
    };
  }

  disconnectExternalMcpOAuth(url) {
    const cleanUrl = String(url || '').trim();
    const removed = deleteOAuthRecord(cleanUrl, { bridgeHomeDir: this.bridgeHomeDir });
    for (const inst of this.instances.values()) {
      try {
        inst.serverProcess?.send({ type: 'reset-external-mcp-auth', url: cleanUrl });
      } catch (e) {}
    }
    return {
      ok: true,
      removed,
      oauthStatus: getOAuthStatus(cleanUrl, { bridgeHomeDir: this.bridgeHomeDir })
    };
  }

  updateSettings(patch = {}, { applyModeToExisting = false } = {}) {
    const cleanPatch = { ...(patch || {}) };
    delete cleanPatch.hasLanPassword;
    if (cleanPatch.lanControlPasswordHash === undefined) {
      cleanPatch.lanControlPasswordHash = this.settings.lanControlPasswordHash;
    }
    this.settings = this._sanitizeSettings({ ...this.settings, ...cleanPatch });
    try {
      this._ensureDirs();
      fs.writeFileSync(this.settingsFilePath, JSON.stringify(this.settings, null, 2), 'utf8');
    } catch (e) {}

    if (applyModeToExisting) {
      for (const id of this.instances.keys()) {
        this.setApprovalMode(id, this.settings.defaultApprovalMode);
      }
    }
    for (const inst of this.instances.values()) {
      try {
        inst.serverProcess?.send({
          type: 'update-browser-settings',
          enabled: this.settings.enableBrowserTool,
          allowExternalUrls: this.settings.browserAllowExternalUrls,
          resolution: this.settings.screenshotResolution
        });
        inst.serverProcess?.send({
          type: 'update-harness-settings',
          autoCheckpointSec: this.settings.autoCheckpointSec
        });
        inst.serverProcess?.send({
          type: 'update-external-mcps',
          externalMcps: this.settings.externalMcps || []
        });
        inst.serverProcess?.send({
          type: 'update-branding',
          brandTitle: this.settings.brandTitle,
          brandIcon: this.getEffectiveBrandIcon()
        });
        inst.serverProcess?.send({
          type: 'update-context-settings',
          budgetTokens: this.settings.contextBudgetTokens,
          warnPct: this.settings.contextWarnPct,
          urgentPct: this.settings.contextUrgentPct,
          imageTokens: this.settings.contextImageTokens,
          idleResetMinutes: this.settings.contextIdleResetMin,
          listDirMaxPerFolder: this.settings.listDirMaxPerFolder
        });
        inst.serverProcess?.send({
          type: 'update-skill-dirs',
          dirs: this.settings.extraSkillDirs || []
        });
        inst.serverProcess?.send({
          type: 'update-instructions',
          appInstructions: this.settings.appSystemInstructions || '',
          instanceInstructions: inst.config.customInstructions || []
        });
        inst.serverProcess?.send({
          type: 'update-tool-hints',
          relaxedToolHints: Boolean(this.settings.relaxedToolHints)
        });
        inst.serverProcess?.send({
          type: 'update-disabled-intel',
          disabledSkills: this.settings.disabledSkills || [],
          disabledRules: this.settings.disabledRules || []
        });
      } catch (e) {}
      inst.contextUsage = {
        ...inst.contextUsage,
        budget: this.settings.contextBudgetTokens,
        warnRatio: this.settings.contextWarnPct / 100,
        urgentRatio: this.settings.contextUrgentPct / 100,
        ratio: this.settings.contextBudgetTokens > 0 ? (inst.contextUsage.tokens || 0) / this.settings.contextBudgetTokens : 0
      };
      this._emitState(inst.config.id);
    }
    this.emit('settings-updated', this.getSettings());
    return this.getSettings();
  }

  _ensureDirs() {
    fs.mkdirSync(this.bridgeHomeDir, { recursive: true });
    fs.mkdirSync(this.historyDirPath, { recursive: true });
    fs.mkdirSync(this.conversationsDirPath, { recursive: true });
    fs.mkdirSync(this.contextStoreDir, { recursive: true });
    fs.mkdirSync(this.cloudflaredBinDir, { recursive: true });
  }

  _getCompactorFor(folderPath) {
    return createContextCompactor({
      getRoot: () => folderPath,
      storeDir: this.contextStoreDir,
      budgetTokens: this.settings.contextBudgetTokens,
      brandTitle: this.settings.brandTitle
    });
  }

  _getConversationsFile(id) {
    return path.join(this.conversationsDirPath, `${id}.json`);
  }

  _loadConversationsForInstance(inst) {
    const file = this._getConversationsFile(inst.config.id);
    if (!fs.existsSync(file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const list = Array.isArray(parsed.conversations) ? parsed.conversations : [];
      for (const c of list) {
        if (!c || !c.id) continue;
        inst.conversations.set(c.id, {
          id: String(c.id),
          title: String(c.title || c.id),
          folder: c.folder ? path.resolve(String(c.folder)) : inst.config.projectDir,
          createdAt: c.createdAt || Date.now(),
          updatedAt: c.updatedAt || c.createdAt || Date.now(),
          steps: Array.isArray(c.steps) ? c.steps : [],
          plan: Array.isArray(c.plan) ? c.plan : [],
          latestCheckpointId: c.latestCheckpointId || '',
          latestShortId: c.latestShortId || '',
          legacyIds: Array.isArray(c.legacyIds) ? c.legacyIds : [],
          summaryPreview: c.summaryPreview || '',
          contextUsage: c.contextUsage && typeof c.contextUsage === 'object'
            ? {
                tokens: Math.max(0, Number(c.contextUsage.tokens) || 0),
                calls: Math.max(0, Number(c.contextUsage.calls) || 0),
                lastCallAt: Number(c.contextUsage.lastCallAt) || 0
              }
            : { tokens: 0, calls: 0, lastCallAt: 0 }
        });
      }
    } catch (e) {}
  }

  _saveConversationsForInstance(inst, { immediate = true } = {}) {
    if (!inst || !inst.config || !inst.config.id) return;
    const id = inst.config.id;
    if (!immediate) {
      if (this.convSaveTimers.has(id)) return;
      const timer = setTimeout(() => {
        this.convSaveTimers.delete(id);
        const live = this.instances.get(id);
        if (live) this._saveConversationsForInstanceNow(live);
      }, CONV_SAVE_DEBOUNCE_MS);
      if (typeof timer.unref === 'function') timer.unref();
      this.convSaveTimers.set(id, timer);
      return;
    }
    const existing = this.convSaveTimers.get(id);
    if (existing) {
      clearTimeout(existing);
      this.convSaveTimers.delete(id);
    }
    this._saveConversationsForInstanceNow(inst);
  }

  _flushAllConversationSaves() {
    for (const [id, timer] of Array.from(this.convSaveTimers.entries())) {
      clearTimeout(timer);
      this.convSaveTimers.delete(id);
      const inst = this.instances.get(id);
      if (inst) this._saveConversationsForInstanceNow(inst);
    }
  }

  _saveConversationsForInstanceNow(inst) {
    try {
      this._ensureDirs();
      const list = Array.from(inst.conversations.values()).map((c) => ({
        id: c.id,
        title: c.title,
        folder: c.folder,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        steps: Array.isArray(c.steps) ? c.steps.slice(-150) : [],
        plan: Array.isArray(c.plan) ? c.plan : [],
        latestCheckpointId: c.latestCheckpointId || '',
        latestShortId: c.latestShortId || '',
        legacyIds: Array.isArray(c.legacyIds) ? c.legacyIds : [],
        summaryPreview: c.summaryPreview || '',
        contextUsage: c.contextUsage
          ? {
              tokens: Math.max(0, Number(c.contextUsage.tokens) || 0),
              calls: Math.max(0, Number(c.contextUsage.calls) || 0),
              lastCallAt: Number(c.contextUsage.lastCallAt) || 0
            }
          : { tokens: 0, calls: 0, lastCallAt: 0 }
      }));
      fs.writeFileSync(
        this._getConversationsFile(inst.config.id),
        JSON.stringify({ conversations: list }, null, 2),
        'utf8'
      );
    } catch (e) {}
  }

  _loadArchivedConversations() {
    if (!fs.existsSync(this.archiveFilePath)) {
      this.archivedConversations = [];
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.archiveFilePath, 'utf8'));
      this.archivedConversations = Array.isArray(parsed.archived) ? parsed.archived : [];
      let needsCompaction = false;
      for (const arch of this.archivedConversations) {
        if (Array.isArray(arch.stepSnapshots)) {
          for (let i = 0; i < arch.stepSnapshots.length; i++) {
            if (isBloatedStepSnapshot(arch.stepSnapshots[i])) {
              arch.stepSnapshots[i] = slimStepSnapshot(arch.stepSnapshots[i]);
              needsCompaction = true;
            }
          }
        }
      }
      if (needsCompaction) {
        this._saveArchivedConversations();
      }
    } catch (e) {
      this.archivedConversations = [];
    }
  }

  _saveArchivedConversations() {
    try {
      this._ensureDirs();
      fs.writeFileSync(
        this.archiveFilePath,
        JSON.stringify({ archived: this.archivedConversations.slice(0, 200) }),
        'utf8'
      );
    } catch (e) {}
  }

  _invalidateCheckpointCache(folderOrFolders = null) {
    if (!folderOrFolders) {
      this.checkpointCache.clear();
      return;
    }
    const list = Array.isArray(folderOrFolders) ? folderOrFolders : [folderOrFolders];
    for (const f of list) {
      if (!f) continue;
      this.checkpointCache.delete(path.resolve(String(f)).toLowerCase());
    }
  }

  _getCachedCheckpointsForFolder(folder, { forceRefresh = false } = {}) {
    if (!folder) return [];
    const resolved = path.resolve(String(folder));
    const key = resolved.toLowerCase();
    const comp = this._getCompactorFor(resolved);
    const dir = comp.storeDirFor ? comp.storeDirFor(resolved) : '';
    let dirMtimeMs = -1;
    let idxMtimeMs = -1;
    if (dir) {
      try { dirMtimeMs = fs.statSync(dir).mtimeMs; } catch (e) {}
      try { idxMtimeMs = fs.statSync(path.join(dir, 'index.json')).mtimeMs; } catch (e) {}
    }
    const cached = this.checkpointCache.get(key);
    if (!forceRefresh && cached && cached.dirMtimeMs === dirMtimeMs && cached.idxMtimeMs === idxMtimeMs) {
      return cached.entries;
    }
    const entries = comp.listCheckpointEntries(resolved);
    this.checkpointCache.set(key, { dirMtimeMs, idxMtimeMs, entries });
    return entries;
  }

  _collectCheckpointsForInstance(inst, { forceRefresh = false } = {}) {
    const folders = Array.isArray(inst.config.folders) && inst.config.folders.length
      ? inst.config.folders
      : [inst.config.projectDir];
    const seen = new Set();
    const all = [];
    for (const folder of folders) {
      const entries = this._getCachedCheckpointsForFolder(folder, { forceRefresh });
      for (const e of entries) {
        const key = `${folder.toLowerCase()}::${e.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        all.push({ ...e, folder: e.folder || folder });
      }
    }
    return all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  _getCachedFolderGitStatus(folderPath, { triggerRefresh = true } = {}) {
    if (!folderPath) return { isRepo: false, branch: '', dirtyCount: 0 };
    const resolved = path.resolve(String(folderPath));
    const key = resolved.toLowerCase();
    const now = Date.now();
    const cached = this.gitStatusCache.get(key);
    if (cached && (now - cached.updatedAt) < GIT_CACHE_TTL_MS) {
      return cached.status;
    }
    if (triggerRefresh && !this.isShuttingDown) {
      this._refreshFolderGitStatus(resolved, { force: false });
    }
    return cached ? cached.status : { isRepo: false, branch: '', dirtyCount: 0 };
  }

  _refreshFolderGitStatus(folderPath, { force = false } = {}) {
    if (!folderPath || this.isShuttingDown) return Promise.resolve(null);
    const resolved = path.resolve(String(folderPath));
    const key = resolved.toLowerCase();
    const existing = this.gitStatusCache.get(key);
    const now = Date.now();
    if (existing && existing.inflight) return existing.inflight;
    if (!force && existing && (now - existing.updatedAt) < GIT_CACHE_TTL_MS) {
      return Promise.resolve(existing.status);
    }

    const prev = existing ? existing.status : null;
    const p = getFolderGitStatusAsync(resolved).then((status) => {
      const doneAt = Date.now();
      this.gitStatusCache.set(key, { status, updatedAt: doneAt, inflight: null });
      if (this.isShuttingDown) return status;
      const changed = !prev ||
        prev.isRepo !== status.isRepo ||
        prev.branch !== status.branch ||
        prev.dirtyCount !== status.dirtyCount;
      if (changed) {
        for (const inst of this.instances.values()) {
          const folders = Array.isArray(inst.config.folders) ? inst.config.folders : [inst.config.projectDir];
          if (folders.some((f) => path.resolve(String(f)).toLowerCase() === key)) {
            this._emitState(inst.config.id);
          }
        }
      }
      return status;
    }).catch(() => {
      const cur = this.gitStatusCache.get(key);
      if (cur) cur.inflight = null;
      return prev || { isRepo: false, branch: '', dirtyCount: 0 };
    });

    this.gitStatusCache.set(key, {
      status: prev || { isRepo: false, branch: '', dirtyCount: 0 },
      updatedAt: existing ? existing.updatedAt : 0,
      inflight: p
    });
    return p;
  }

  _queueCmdOutputEmit(inst, cmdId, chunk) {
    if (!inst || !cmdId || !chunk) return;
    const instanceId = inst.config.id;
    const key = `${instanceId}::${cmdId}`;
    let batch = this.cmdOutputBatches.get(key);
    if (!batch) {
      batch = { instanceId, cmdId, chunk: '', timer: null };
      this.cmdOutputBatches.set(key, batch);
    }
    batch.chunk += String(chunk);
    if (batch.chunk.length > 60000) {
      batch.chunk = batch.chunk.slice(-60000);
    }
    if (!batch.timer) {
      batch.timer = setTimeout(() => {
        this._flushCmdOutputEmit(instanceId, cmdId);
      }, CMD_OUTPUT_BATCH_MS);
      if (typeof batch.timer.unref === 'function') batch.timer.unref();
    }
  }

  _flushCmdOutputEmit(instanceId, cmdId) {
    const key = `${instanceId}::${cmdId}`;
    const batch = this.cmdOutputBatches.get(key);
    if (!batch) return;
    if (batch.timer) clearTimeout(batch.timer);
    this.cmdOutputBatches.delete(key);
    if (!batch.chunk) return;
    const inst = this.instances.get(instanceId);
    const cmd = inst ? inst.commands.get(String(cmdId)) : null;
    this.emit('instance-cmd-output', {
      instanceId,
      cmdId: String(cmdId),
      chunk: batch.chunk,
      outputLength: cmd && typeof cmd.output === 'string' ? cmd.output.length : batch.chunk.length
    });
  }

  _clearCmdOutputBatchesForInstance(instanceId) {
    for (const [key, batch] of Array.from(this.cmdOutputBatches.entries())) {
      if (instanceId && batch.instanceId !== instanceId) continue;
      if (batch.timer) clearTimeout(batch.timer);
      this.cmdOutputBatches.delete(key);
    }
  }

  _syncConversationsFromCheckpoints(inst, checkpoints) {
    let changed = false;
    for (const cp of checkpoints) {
      const cid = cp.conversationId || cp.shortId || cp.id;
      if (!cid) continue;
      let conv = inst.conversations.get(cid);
      if (!conv) {
        // Check if an existing conversation already claims this legacy checkpoint id
        for (const existing of inst.conversations.values()) {
          if (
            existing.latestCheckpointId === cp.id ||
            (Array.isArray(existing.legacyIds) && existing.legacyIds.includes(cp.id))
          ) {
            conv = existing;
            break;
          }
        }
      }
      if (!conv) {
        const legacyIds = Array.from(new Set([cp.id, cp.shortId].filter((x) => x && x !== cid)));
        conv = {
          id: cid,
          title: cp.title || cid,
          folder: cp.folder || inst.config.projectDir,
          createdAt: cp.createdAt || Date.now(),
          updatedAt: cp.createdAt || Date.now(),
          steps: [],
          plan: [],
          latestCheckpointId: cp.id,
          latestShortId: /^(CONV|CTX)-[0-9A-Za-z]{4,}$/i.test(cid) ? cid.toUpperCase() : (cp.shortId || ''),
          legacyIds,
          summaryPreview: cp.summaryPreview || ''
        };
        inst.conversations.set(cid, conv);
        changed = true;
      } else {
        if (!Array.isArray(conv.legacyIds)) conv.legacyIds = [];
        for (const lid of [cp.id, cp.shortId]) {
          if (lid && lid !== conv.id && !conv.legacyIds.includes(lid)) {
            conv.legacyIds.push(lid);
            changed = true;
          }
        }
        if (!conv.latestCheckpointId || (cp.createdAt || 0) >= (conv.updatedAt || 0)) {
          if (conv.latestCheckpointId !== cp.id) {
            conv.latestCheckpointId = cp.id;
            conv.latestShortId = /^(CONV|CTX)-[0-9A-Za-z]{4,}$/i.test(conv.id)
              ? conv.id.toUpperCase()
              : (cp.shortId || conv.latestShortId || '');
            changed = true;
          }
          if (cp.summaryPreview && conv.summaryPreview !== cp.summaryPreview) {
            conv.summaryPreview = cp.summaryPreview;
            changed = true;
          }
        }
      }
    }
    if (changed) this._saveConversationsForInstance(inst);
  }

  _loadPersistedInstances() {
    const file = this.instancesFilePath;
    if (!fs.existsSync(file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const list = Array.isArray(raw.instances) ? raw.instances : [];
      for (const item of list) {
        if (!item || !item.id || !item.projectDir) continue;
        const runtime = this._createRuntimeState(item);
        this._loadHistoryForInstance(runtime);
        this._loadConversationsForInstance(runtime);
        const cps = this._collectCheckpointsForInstance(runtime);
        this._syncConversationsFromCheckpoints(runtime, cps);
        this.instances.set(runtime.config.id, runtime);
      }
    } catch (e) {
      // Ignore corrupt config on startup
    }
  }

  _savePersistedInstances() {
    try {
      this._ensureDirs();
      const list = Array.from(this.instances.values()).map((inst) => ({ ...inst.config }));
      fs.writeFileSync(this.instancesFilePath, JSON.stringify({ instances: list }, null, 2), 'utf8');
    } catch (e) {
      // Best-effort persistence
    }
  }

  _getHistoryFile(id) {
    return path.join(this.historyDirPath, `${id}.json`);
  }

  _loadHistoryForInstance(inst) {
    const file = this._getHistoryFile(inst.config.id);
    if (!fs.existsSync(file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed.history)) {
        inst.history = parsed.history.slice(0, 300);
      }
    } catch (e) {}
  }

  _saveHistoryForInstance(inst) {
    try {
      this._ensureDirs();
      fs.writeFileSync(
        this._getHistoryFile(inst.config.id),
        JSON.stringify({ history: inst.history.slice(0, 300) }, null, 2),
        'utf8'
      );
    } catch (e) {}
  }

  _createRuntimeState(cfg) {
    const primaryDir = path.resolve(String(cfg.projectDir));
    const rawFolders = Array.isArray(cfg.folders) && cfg.folders.length > 0 ? cfg.folders : [primaryDir];
    const folders = [];
    for (const f of rawFolders) {
      if (!f) continue;
      const resolved = path.resolve(String(f));
      if (!folders.some((x) => x.toLowerCase() === resolved.toLowerCase())) {
        folders.push(resolved);
      }
    }
    if (!folders.some((x) => x.toLowerCase() === primaryDir.toLowerCase())) {
      folders.unshift(primaryDir);
    }

    const disabledFolders = [];
    if (Array.isArray(cfg.disabledFolders)) {
      for (const df of cfg.disabledFolders) {
        if (!df) continue;
        const resolved = path.resolve(String(df));
        const matched = folders.find((x) => x.toLowerCase() === resolved.toLowerCase());
        if (matched && !disabledFolders.some((x) => x.toLowerCase() === matched.toLowerCase())) {
          disabledFolders.push(matched);
        }
      }
    }
    // Guarantee at least one active folder remains enabled
    if (disabledFolders.length >= folders.length && folders.length > 0) {
      const keepLower = primaryDir.toLowerCase();
      const idx = disabledFolders.findIndex((x) => x.toLowerCase() === keepLower);
      if (idx >= 0) disabledFolders.splice(idx, 1);
      else disabledFolders.pop();
    }
    const disabledSet = new Set(disabledFolders.map((x) => x.toLowerCase()));
    const effectivePrimaryDir = disabledSet.has(primaryDir.toLowerCase())
      ? (folders.find((f) => !disabledSet.has(f.toLowerCase())) || primaryDir)
      : primaryDir;

    const pinnedList = [];
    if (Array.isArray(cfg.pinnedConversationIds)) {
      for (const pid of cfg.pinnedConversationIds) {
        const clean = String(pid || '').trim();
        if (clean && !pinnedList.includes(clean)) pinnedList.push(clean);
      }
    }
    const legacyPin = String(cfg.pinnedConversationId || '').trim();
    if (legacyPin && !pinnedList.includes(legacyPin)) {
      pinnedList.push(legacyPin);
    }

    const config = {
      id: String(cfg.id),
      name: String(cfg.name || path.basename(cfg.projectDir) || 'VizBridge'),
      projectDir: effectivePrimaryDir,
      folders,
      disabledFolders,
      port: Number(cfg.port) || this.settings.basePort,
      authToken: String(cfg.authToken || generateAuthToken()),
      tokenRotatedAt: Number(cfg.tokenRotatedAt) || Number(cfg.createdAt) || Date.now(),
      approvalMode: ['default', 'auto', 'review', 'turbo'].includes(cfg.approvalMode) ? cfg.approvalMode : 'default',
      tunnelProvider: cfg.tunnelProvider === 'tailscale' ? 'tailscale' : 'cloudflare',
      tailscaleHttpsPort: TAILSCALE_HTTPS_PORTS.includes(Number(cfg.tailscaleHttpsPort)) ? Number(cfg.tailscaleHttpsPort) : 0,
      tunnelMode: cfg.tunnelMode === 'named' ? 'named' : 'quick',
      tunnelToken: String(cfg.tunnelToken || ''),
      fixedPublicUrl: String(cfg.fixedPublicUrl || ''),
      lastPublicUrl: String(cfg.lastPublicUrl || ''),
      pinnedConversationIds: pinnedList,
      pinnedConversationId: pinnedList[0] || '',
      allowedCommands: Array.isArray(cfg.allowedCommands) ? cfg.allowedCommands.filter((s) => typeof s === 'string' && s.trim()) : [],
      customInstructions: Array.isArray(cfg.customInstructions)
        ? cfg.customInstructions.filter((x) => x && typeof x === 'object' && x.id).map((x) => ({
            id: String(x.id),
            title: String(x.title || 'Custom Instruction').slice(0, 120),
            targetFolder: x.targetFolder && x.targetFolder !== 'all' ? path.resolve(String(x.targetFolder)) : 'all',
            enabled: x.enabled !== false,
            content: String(x.content || '').slice(0, 16000),
            updatedAt: Number(x.updatedAt) || Date.now()
          }))
        : [],
      autoStart: cfg.autoStart !== false,
      createdAt: cfg.createdAt || Date.now()
    };

    return {
      config,
      serverStatus: 'stopped', // stopped | starting | online | restarting | error
      tunnelStatus: 'stopped', // stopped | connecting | online | reconnecting | error
      publicUrl: '',
      previousPublicUrlOnBoot: config.lastPublicUrl || '',
      checkedLinkRegenOnBoot: false,
      serverProcess: null,
      serverRestartTimer: null,
      serverRestarts: 0,
      serverStartedAt: 0,
      tunnelManager: null,
      logs: [],
      changeLog: new Map(), // live session file changes (revertable while server is online)
      history: [], // persisted rollback/change history entries
      conversations: new Map(), // per-conversation step timelines (persisted across restarts)
      contextUsage: {
        tokens: 0,
        budget: this.settings.contextBudgetTokens,
        warnRatio: this.settings.contextWarnPct / 100,
        urgentRatio: this.settings.contextUrgentPct / 100,
        ratio: 0,
        calls: 0,
        sinceCheckpoint: null
      },
      liveActivity: null, // { active, tool, detail, ts }
      commands: new Map(), // active/recent commands from server.js
      approvals: [], // pending approval requests
      errorMessage: '',
      tunnelActionUrl: ''
    };
  }

  _getActiveFolders(inst) {
    const all = Array.isArray(inst?.config?.folders) && inst.config.folders.length
      ? inst.config.folders
      : (inst?.config?.projectDir ? [inst.config.projectDir] : []);
    const disabledSet = new Set(
      (Array.isArray(inst?.config?.disabledFolders) ? inst.config.disabledFolders : [])
        .map((f) => path.resolve(String(f)).toLowerCase())
    );
    const active = all.filter((f) => !disabledSet.has(path.resolve(String(f)).toLowerCase()));
    return active.length ? active : all.slice(0, 1);
  }

  _serializeInstance(inst, { includeFullCommandOutput = false } = {}) {
    const c = inst.config;
    const activeUrl = inst.publicUrl || c.lastPublicUrl || '';
    const mcpUrl = activeUrl ? `${activeUrl}/mcp?token=${c.authToken}` : '';
    const localMcpUrl = `http://127.0.0.1:${c.port}/mcp?token=${c.authToken}`;

    const checkpoints = this._collectCheckpointsForInstance(inst);
    const cpByConv = new Map();
    for (const cp of checkpoints) {
      if (!cp.conversationId) continue;
      if (!cpByConv.has(cp.conversationId)) cpByConv.set(cp.conversationId, []);
      cpByConv.get(cp.conversationId).push(cp);
    }
    const pinnedIds = Array.isArray(c.pinnedConversationIds)
      ? c.pinnedConversationIds.filter((pid) => inst.conversations.has(pid))
      : (c.pinnedConversationId && inst.conversations.has(c.pinnedConversationId) ? [c.pinnedConversationId] : []);
    const pinnedSet = new Set(pinnedIds);
    const conversationsList = Array.from(inst.conversations.values())
      .map((conv) => {
        const linked = cpByConv.get(conv.id) || [];
        const latest = linked[0] || null;
        return {
          ...conv,
          latestCheckpointId: latest ? latest.id : (conv.latestCheckpointId || ''),
          latestShortId: latest ? (latest.shortId || '') : (conv.latestShortId || ''),
          checkpointCount: linked.length,
          checkpoints: linked
        };
      })
      .sort((a, b) => {
        const aPin = pinnedSet.has(a.id) ? 1 : 0;
        const bPin = pinnedSet.has(b.id) ? 1 : 0;
        if (aPin !== bPin) return bPin - aPin;
        return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
      });

    const folderGit = {};
    const foldersList = Array.isArray(c.folders) ? c.folders : [c.projectDir];
    for (const f of foldersList) {
      folderGit[f] = this._getCachedFolderGitStatus(f);
    }

    const commandsList = Array.from(inst.commands.values()).map((cmd) => {
      const full = typeof cmd.output === 'string' ? cmd.output : '';
      const truncated = !includeFullCommandOutput && full.length > CMD_INLINE_OUTPUT_LIMIT;
      return {
        ...cmd,
        output: truncated ? full.slice(-CMD_INLINE_OUTPUT_LIMIT) : full,
        outputLength: full.length,
        outputTruncated: truncated
      };
    });

    return {
      id: c.id,
      name: c.name,
      projectDir: c.projectDir,
      folders: foldersList,
      disabledFolders: Array.isArray(c.disabledFolders) ? c.disabledFolders : [],
      folderGit,
      port: c.port,
      authToken: c.authToken,
      tokenRotatedAt: c.tokenRotatedAt || c.createdAt || 0,
      approvalMode: c.approvalMode,
      tunnelProvider: c.tunnelProvider,
      tailscaleHttpsPort: c.tailscaleHttpsPort,
      tunnelMode: c.tunnelMode,
      fixedPublicUrl: c.fixedPublicUrl,
      lastPublicUrl: c.lastPublicUrl,
      pinnedConversationIds: pinnedIds,
      pinnedConversationId: pinnedIds[0] || '',
      allowedCommands: Array.isArray(c.allowedCommands) ? c.allowedCommands : [],
      customInstructions: Array.isArray(c.customInstructions) ? c.customInstructions : [],
      autoStart: c.autoStart,
      createdAt: c.createdAt,
      serverStatus: inst.serverStatus,
      tunnelStatus: inst.tunnelStatus,
      publicUrl: inst.publicUrl,
      mcpUrl,
      localMcpUrl,
      errorMessage: inst.errorMessage,
      tunnelActionUrl: inst.tunnelActionUrl || '',
      liveActivity: inst.liveActivity,
      logs: inst.logs,
      liveFiles: Array.from(inst.changeLog.values()),
      history: inst.history,
      conversations: conversationsList,
      checkpoints,
      contextUsage: inst.contextUsage,
      commands: commandsList,
      approvals: inst.approvals
    };
  }

  listInstances() {
    return Array.from(this.instances.values()).map((inst) => this._serializeInstance(inst));
  }

  getInstance(id) {
    const inst = this.instances.get(id);
    return inst ? this._serializeInstance(inst) : null;
  }

  _emitState(id) {
    const data = this.getInstance(id);
    if (data) {
      this.emit('instance-updated', data);
    }
  }

  _pushLog(inst, source, level, message) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ts: Date.now(),
      source,
      level,
      message: String(message || '').trimEnd()
    };
    if (!entry.message) return;
    inst.logs.push(entry);
    if (inst.logs.length > this.settings.maxLogLines) {
      inst.logs.splice(0, inst.logs.length - this.settings.maxLogLines);
    }
    this.emit('instance-log', { instanceId: inst.config.id, entry });
  }

  async ensureCloudflared() {
    if (this.cloudflaredBin && fs.existsSync(this.cloudflaredBin)) {
      return this.cloudflaredBin;
    }
    if (this.cloudflaredPromise) {
      return this.cloudflaredPromise;
    }
    this.cloudflaredPromise = ensureCloudflaredBinary({
      scriptDir: this.cloudflaredBinDir,
      onStatus: (msg) => {
        this.emit('global-status', msg);
      }
    }).then((bin) => {
      this.cloudflaredBin = bin;
      this.cloudflaredPromise = null;
      return bin;
    }).catch((err) => {
      this.cloudflaredPromise = null;
      throw err;
    });
    return this.cloudflaredPromise;
  }

  async addInstance({ projectDir, folders, name, approvalMode, autoStart = true } = {}) {
    const rawList = [];
    if (Array.isArray(folders)) {
      for (const f of folders) {
        if (typeof f === 'string' && f.trim()) rawList.push(f.trim());
      }
    }
    if (typeof projectDir === 'string' && projectDir.trim()) {
      const pTrim = projectDir.trim();
      const pResolved = path.resolve(pTrim);
      if (!rawList.some((f) => path.resolve(f).toLowerCase() === pResolved.toLowerCase())) {
        rawList.unshift(pTrim);
      }
    }
    if (!rawList.length) {
      throw new Error('Please attach at least one existing folder.');
    }

    const resolvedFolders = [];
    for (const f of rawList) {
      if (!fs.existsSync(f)) {
        throw new Error(`Selected folder does not exist: ${f}`);
      }
      const resolved = path.resolve(f);
      if (!resolvedFolders.some((x) => x.toLowerCase() === resolved.toLowerCase())) {
        resolvedFolders.push(resolved);
      }
    }

    const resolvedDir = resolvedFolders[0];
    const reservedPorts = new Set(Array.from(this.instances.values()).map((i) => i.config.port));
    const port = await findFreePort(reservedPorts, this.settings.basePort);
    const existingNames = Array.from(this.instances.values()).map((i) => i.config.name);
    const trimmedName = typeof name === 'string' ? name.trim().slice(0, 120) : '';
    const instanceName = trimmedName || sanitizeInstanceName(resolvedDir, existingNames);

    const now = Date.now();
    const inst = this._createRuntimeState({
      id: crypto.randomUUID(),
      name: instanceName,
      projectDir: resolvedDir,
      folders: resolvedFolders,
      port,
      authToken: generateAuthToken(),
      tokenRotatedAt: now,
      approvalMode: approvalMode || this.settings.defaultApprovalMode,
      tunnelProvider: this.settings.defaultTunnelProvider || 'cloudflare',
      tunnelMode: 'quick',
      autoStart: true,
      createdAt: now
    });

    this.instances.set(inst.config.id, inst);
    this._savePersistedInstances();
    const extraCount = resolvedFolders.length - 1;
    const extraSuffix = extraCount > 0 ? ` (+${extraCount} attached folder${extraCount === 1 ? '' : 's'})` : '';
    this._pushLog(inst, 'system', 'info', `Created instance "${inst.config.name}" for ${resolvedDir}${extraSuffix} on port ${port}`);
    this._emitState(inst.config.id);

    if (autoStart) {
      this.startInstance(inst.config.id, { isBootResume: false }).catch((err) => {
        this._pushLog(inst, 'system', 'error', `Failed to start: ${err.message}`);
      });
    }

    return this._serializeInstance(inst);
  }

  renameInstance(id, name) {
    const inst = this.instances.get(id);
    if (!inst) return null;
    const nextName = String(name || '').trim().slice(0, 120);
    if (!nextName) {
      throw new Error('Instance name cannot be empty.');
    }
    if (inst.config.name !== nextName) {
      const prevName = inst.config.name;
      inst.config.name = nextName;
      this._savePersistedInstances();
      this._pushLog(inst, 'system', 'info', `Renamed instance "${prevName}" to "${nextName}"`);
      this._emitState(id);
    }
    return this._serializeInstance(inst);
  }

  async startAllOnBoot() {
    if (!this.settings.autoResumeOnBoot) return;
    const targets = Array.from(this.instances.values()).filter((inst) => inst.config.autoStart !== false);
    for (const inst of targets) {
      // Stagger starts slightly to avoid hammering cloudflared simultaneously
      this.startInstance(inst.config.id, { isBootResume: true }).catch((err) => {
        this._pushLog(inst, 'system', 'error', `Auto-resume failed: ${err.message}`);
      });
    }
  }

  async startInstance(id, { isBootResume = false } = {}) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error('Instance not found');
    if (inst.serverStatus === 'online' || inst.serverStatus === 'starting') {
      return this._serializeInstance(inst);
    }

    inst.config.autoStart = true;
    inst.errorMessage = '';
    inst.checkedLinkRegenOnBoot = !isBootResume;
    if (isBootResume) {
      inst.previousPublicUrlOnBoot = inst.config.lastPublicUrl || '';
    } else {
      inst.previousPublicUrlOnBoot = '';
    }
    this._savePersistedInstances();

    // Ensure assigned port is still free; if taken externally, allocate a new one
    if (!(await isPortAvailable(inst.config.port))) {
      const reserved = new Set(Array.from(this.instances.values()).map((i) => i.config.port));
      const newPort = await findFreePort(reserved, this.settings.basePort);
      this._pushLog(inst, 'system', 'warn', `Port ${inst.config.port} was busy; reassigned to ${newPort}`);
      inst.config.port = newPort;
      this._savePersistedInstances();
    }

    this._startServerProcess(inst);
    await this._startConfiguredTunnel(inst);

    return this._serializeInstance(inst);
  }

  async _startConfiguredTunnel(inst) {
    const id = inst.config.id;
    inst.tunnelActionUrl = '';
    if (inst.config.tunnelProvider === 'tailscale') {
      try {
        this._startTailscaleTunnel(inst);
      } catch (err) {
        inst.tunnelStatus = 'error';
        inst.errorMessage = `Tailscale Funnel error: ${err.message}`;
        this._pushLog(inst, 'tunnel', 'error', inst.errorMessage);
        this._emitState(id);
      }
      return;
    }

    try {
      const bin = await this.ensureCloudflared();
      this._startTunnel(inst, bin);
    } catch (err) {
      inst.tunnelStatus = 'error';
      inst.errorMessage = `Cloudflare binary error: ${err.message}`;
      this._pushLog(inst, 'tunnel', 'error', inst.errorMessage);
      this._emitState(id);
    }
  }

  _startServerProcess(inst) {
    if (inst.serverRestartTimer) {
      clearTimeout(inst.serverRestartTimer);
      inst.serverRestartTimer = null;
    }

    const serverScript = resolveServerScriptPath();
    inst.serverStatus = inst.serverRestarts > 0 ? 'restarting' : 'starting';
    inst.serverStartedAt = Date.now();
    this._emitState(inst.config.id);

    const child = spawn(
      process.execPath,
      [
        serverScript,
        inst.config.projectDir,
        '--http', String(inst.config.port),
        '--token', inst.config.authToken,
        '--approval-mode', inst.config.approvalMode
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          BRIDGE_HOME_DIR: this.bridgeHomeDir,
          BRIDGE_PINNED_CONVERSATIONS: JSON.stringify(inst.config.pinnedConversationIds || []),
          BRIDGE_PINNED_CONVERSATION: (inst.config.pinnedConversationIds && inst.config.pinnedConversationIds[0]) || inst.config.pinnedConversationId || '',
          BRIDGE_ALLOWED_COMMANDS: JSON.stringify(inst.config.allowedCommands || []),
          BRIDGE_EXTRA_SKILL_DIRS: JSON.stringify(this.settings.extraSkillDirs || []),
          BRIDGE_DISABLED_SKILLS: JSON.stringify(this.settings.disabledSkills || []),
          BRIDGE_DISABLED_RULES: JSON.stringify(this.settings.disabledRules || []),
          BRIDGE_APP_INSTRUCTIONS: this.settings.appSystemInstructions || '',
          BRIDGE_INSTANCE_INSTRUCTIONS: JSON.stringify(inst.config.customInstructions || []),
          BRIDGE_RELAXED_TOOL_HINTS: this.settings.relaxedToolHints ? '1' : '0',
          BRIDGE_CONTEXT_DIR: this.contextStoreDir,
          BRIDGE_BRAND_TITLE: this.settings.brandTitle || 'VizBridge',
          BRIDGE_BRAND_ICON: this.getEffectiveBrandIcon(),
          BRIDGE_CONTEXT_BUDGET: String(this.settings.contextBudgetTokens),
          BRIDGE_CONTEXT_WARN_PCT: String(this.settings.contextWarnPct),
          BRIDGE_CONTEXT_URGENT_PCT: String(this.settings.contextUrgentPct),
          BRIDGE_CONTEXT_IDLE_RESET_MIN: String(this.settings.contextIdleResetMin),
          BRIDGE_CONTEXT_IMAGE_TOKENS: String(this.settings.contextImageTokens),
          BRIDGE_LIST_DIR_MAX_PER_FOLDER: String(this.settings.listDirMaxPerFolder),
          BRIDGE_BROWSER_ENABLED: this.settings.enableBrowserTool ? '1' : '0',
          BRIDGE_BROWSER_ALLOW_EXTERNAL: this.settings.browserAllowExternalUrls ? '1' : '0',
          BRIDGE_SCREENSHOT_RESOLUTION: this.settings.screenshotResolution,
          BRIDGE_AUTO_CHECKPOINT_SEC: String(this.settings.autoCheckpointSec),
          BRIDGE_FOLDERS: JSON.stringify(this._getActiveFolders(inst)),
          BRIDGE_EXTERNAL_MCPS: JSON.stringify(this.settings.externalMcps || [])
        }
      }
    );

    inst.serverProcess = child;

    child.on('message', (msg) => this._handleServerMessage(inst, msg));

    child.stderr.on('data', (chunk) => {
      const lines = chunk.toString().split(/\r?\n/).filter((l) => l.trim());
      let justOnline = false;
      for (const line of lines) {
        if (/listening on/i.test(line)) {
          if (inst.serverStatus !== 'online') justOnline = true;
          inst.serverStatus = 'online';
        }
        this._pushLog(inst, 'server', 'info', line);
      }
      if (justOnline) {
        try {
          child.send({ type: 'snapshot-request' });
          child.send({
            type: 'hydrate-conversations',
            conversations: Array.from(inst.conversations.values())
          });
        } catch (e) {}
        this._emitState(inst.config.id);
      }
    });

    child.stdout.on('data', (chunk) => {
      const lines = chunk.toString().split(/\r?\n/).filter((l) => l.trim());
      for (const line of lines) {
        this._pushLog(inst, 'server', 'info', line);
      }
    });

    child.on('exit', (code, signal) => {
      if (this.isShuttingDown || inst.serverProcess !== child) return;
      inst.approvals = [];
      this._markRunningCommandsExited(inst, 'exited');
      if (Date.now() - inst.serverStartedAt > 60000) {
        inst.serverRestarts = 0;
      }
      inst.serverRestarts++;
      if (inst.serverRestarts > 6) {
        inst.serverStatus = 'error';
        inst.errorMessage = `MCP server crashed repeatedly (exit ${code ?? signal}).`;
        this._pushLog(inst, 'server', 'error', inst.errorMessage);
        this._emitState(inst.config.id);
        return;
      }
      const delay = Math.min(10000, 500 * (2 ** (inst.serverRestarts - 1)));
      inst.serverStatus = 'restarting';
      this._pushLog(inst, 'server', 'warn', `MCP server exited (${code ?? signal}); restarting in ${(delay / 1000).toFixed(1)}s...`);
      this._emitState(inst.config.id);
      inst.serverRestartTimer = setTimeout(() => {
        if (!this.isShuttingDown && this.instances.has(inst.config.id)) {
          this._startServerProcess(inst);
        }
      }, delay);
    });

    child.on('error', (err) => {
      inst.serverStatus = 'error';
      inst.errorMessage = err.message;
      this._pushLog(inst, 'server', 'error', `Server spawn error: ${err.message}`);
      this._emitState(inst.config.id);
    });
  }

  _startTunnel(inst, cloudflaredBin) {
    if (inst.tunnelManager) {
      try { inst.tunnelManager.stop(); } catch (e) {}
      inst.tunnelManager = null;
    }

    inst.tunnelStatus = 'connecting';
    this._emitState(inst.config.id);

    const isNamed = inst.config.tunnelMode === 'named' && Boolean(inst.config.tunnelToken);
    const manager = createTunnelManager({
      getCloudflaredBin: () => cloudflaredBin,
      getPort: () => inst.config.port,
      getAuthToken: () => inst.config.authToken,
      isServerOnline: () => inst.serverStatus === 'online',
      useNamedTunnel: isNamed,
      tunnelToken: inst.config.tunnelToken,
      fixedPublicUrl: inst.config.fixedPublicUrl,
      healthCheckIntervalMs: this.settings.tunnelHealthIntervalSec * 1000,
      onLog: (line) => {
        this._pushLog(inst, 'tunnel', 'info', line);
      },
      onStateChange: (state) => {
        const s = state && state.status ? state.status : state;
        if (s === 'online') inst.tunnelStatus = 'online';
        else if (s === 'reconnecting' || s === 'restarting') inst.tunnelStatus = 'reconnecting';
        else if (s === 'connecting' || s === 'starting') inst.tunnelStatus = 'connecting';
        else if (s === 'stopped' || s === 'idle') inst.tunnelStatus = 'stopped';
        else if (s === 'failed' || s === 'error' || s === 'down') inst.tunnelStatus = 'error';
        if (state && state.url && !inst.publicUrl) {
          inst.publicUrl = state.url;
        }
        this._emitState(inst.config.id);
      },
      onTunnelReady: (evt) => {
        const publicUrl = typeof evt === 'string' ? evt : (evt && (evt.url || evt.publicUrl)) || '';
        if (!publicUrl) return;
        const prevBootUrl = inst.previousPublicUrlOnBoot;
        const shouldNotifyRegen = this.settings.notifyLinkRegen && !inst.checkedLinkRegenOnBoot && prevBootUrl && prevBootUrl !== publicUrl;
        inst.checkedLinkRegenOnBoot = true;

        inst.publicUrl = publicUrl;
        inst.tunnelStatus = 'online';
        inst.config.lastPublicUrl = publicUrl;
        this._savePersistedInstances();
        this._pushLog(inst, 'tunnel', 'info', `Tunnel ready: ${publicUrl}`);
        this._emitState(inst.config.id);

        if (shouldNotifyRegen) {
          this.emit('link-regenerated', {
            instanceId: inst.config.id,
            name: inst.config.name,
            projectDir: inst.config.projectDir,
            oldUrl: prevBootUrl,
            newUrl: publicUrl,
            mcpUrl: `${publicUrl}/mcp?token=${inst.config.authToken}`
          });
        }
      }
    });

    inst.tunnelManager = manager;
    manager.start();
  }

  _allocateTailscaleHttpsPort(inst) {
    const usedByOthers = new Set();
    for (const other of this.instances.values()) {
      if (other.config.id === inst.config.id) continue;
      if (
        other.config.tunnelProvider === 'tailscale' &&
        other.tunnelStatus !== 'stopped' &&
        other.config.tailscaleHttpsPort
      ) {
        usedByOthers.add(other.config.tailscaleHttpsPort);
      }
    }
    if (inst.config.tailscaleHttpsPort && !usedByOthers.has(inst.config.tailscaleHttpsPort)) {
      return inst.config.tailscaleHttpsPort;
    }
    const free = TAILSCALE_HTTPS_PORTS.find((p) => !usedByOthers.has(p));
    if (!free) {
      throw new Error('All 3 Tailscale Funnel HTTPS ports (443, 8443, 10000) are already in use by other instances. Switch one to Cloudflare or stop an instance.');
    }
    inst.config.tailscaleHttpsPort = free;
    this._savePersistedInstances();
    return free;
  }

  _startTailscaleTunnel(inst) {
    if (inst.tunnelManager) {
      try { inst.tunnelManager.stop(); } catch (e) {}
      inst.tunnelManager = null;
    }

    const httpsPort = this._allocateTailscaleHttpsPort(inst);
    inst.tunnelStatus = 'connecting';
    inst.errorMessage = '';
    inst.tunnelActionUrl = '';
    this._emitState(inst.config.id);

    const manager = createTailscaleTunnelManager({
      getTailscaleBin: () => findTailscaleBinary(this.settings.tailscalePath),
      getPort: () => inst.config.port,
      getHttpsPort: () => httpsPort,
      healthCheckIntervalMs: this.settings.tunnelHealthIntervalSec * 1000,
      onLog: (line) => {
        this._pushLog(inst, 'tunnel', 'info', line);
      },
      onStateChange: (state) => {
        const s = state && state.status ? state.status : state;
        if (s === 'online') {
          inst.tunnelStatus = 'online';
          inst.errorMessage = '';
          inst.tunnelActionUrl = '';
        } else if (s === 'reconnecting' || s === 'restarting') {
          inst.tunnelStatus = 'reconnecting';
          if (state && state.error) inst.errorMessage = state.error;
        } else if (s === 'connecting' || s === 'starting') {
          inst.tunnelStatus = 'connecting';
        } else if (s === 'stopped' || s === 'idle') {
          inst.tunnelStatus = 'stopped';
        } else if (s === 'failed' || s === 'error' || s === 'down') {
          inst.tunnelStatus = 'error';
          if (state && state.error) inst.errorMessage = state.error;
          if (state && state.actionUrl) inst.tunnelActionUrl = state.actionUrl;
        }
        if (state && state.url && !inst.publicUrl) {
          inst.publicUrl = state.url;
        }
        this._emitState(inst.config.id);
      },
      onTunnelReady: (evt) => {
        const publicUrl = typeof evt === 'string' ? evt : (evt && (evt.url || evt.publicUrl)) || '';
        if (!publicUrl) return;
        const prevBootUrl = inst.previousPublicUrlOnBoot;
        const shouldNotifyRegen = this.settings.notifyLinkRegen && !inst.checkedLinkRegenOnBoot && prevBootUrl && prevBootUrl !== publicUrl;
        inst.checkedLinkRegenOnBoot = true;

        inst.publicUrl = publicUrl;
        inst.tunnelStatus = 'online';
        inst.errorMessage = '';
        inst.tunnelActionUrl = '';
        inst.config.lastPublicUrl = publicUrl;
        this._savePersistedInstances();
        this._pushLog(inst, 'tunnel', 'info', `Tailscale Funnel ready: ${publicUrl}`);
        this._emitState(inst.config.id);

        if (shouldNotifyRegen) {
          this.emit('link-regenerated', {
            instanceId: inst.config.id,
            name: inst.config.name,
            projectDir: inst.config.projectDir,
            oldUrl: prevBootUrl,
            newUrl: publicUrl,
            mcpUrl: `${publicUrl}/mcp?token=${inst.config.authToken}`
          });
        }
      }
    });

    inst.tunnelManager = manager;
    manager.start();
  }

  _handleServerMessage(inst, msg) {
    if (!msg || typeof msg !== 'object') return;
    const id = inst.config.id;

    if (msg.type === 'approval-request') {
      const approval = {
        id: msg.id,
        action: String(msg.action || 'Action'),
        detail: String(msg.detail || ''),
        reason: String(msg.reason || ''),
        commandPrefix: String(msg.commandPrefix || ''),
        receivedAt: Date.now()
      };
      inst.approvals.push(approval);
      this._emitState(id);
      this.emit('approval-requested', {
        instanceId: id,
        instanceName: inst.config.name || path.basename(inst.config.projectDir) || 'Workspace',
        approval
      });
    } else if (msg.type === 'approval-cancel') {
      inst.approvals = inst.approvals.filter((a) => a.id !== msg.id);
      this._emitState(id);
      this.emit('approval-resolved', { instanceId: id, approvalId: msg.id, reason: 'cancelled' });
    } else if (msg.type === 'approval-mode' && msg.mode) {
      inst.config.approvalMode = msg.mode;
      this._savePersistedInstances();
      this._emitState(id);
    } else if (msg.type === 'project-changed' && msg.path) {
      const resolved = path.resolve(String(msg.path));
      inst.config.projectDir = resolved;
      if (!inst.config.folders.some((f) => f.toLowerCase() === resolved.toLowerCase())) {
        inst.config.folders.push(resolved);
      }
      this._savePersistedInstances();
      this._pushLog(inst, 'system', 'info', `Project folder switched to ${inst.config.projectDir}`);
      this._emitState(id);
    } else if (msg.type === 'revert-conversation-result') {
      const resolver = this.pendingReverts.get(msg.requestId);
      if (resolver) {
        this.pendingReverts.delete(msg.requestId);
        resolver(msg);
      }
      if (msg.ok) {
        const conv = inst.conversations.get(msg.conversationId);
        if (conv && Array.isArray(msg.steps)) {
          conv.steps = msg.steps;
          conv.updatedAt = Date.now();
          this._saveConversationsForInstance(inst);
        }
        this._pushLog(inst, 'system', 'info', `Rolled back ${msg.revertedCount} step(s) in conversation "${conv ? conv.title : msg.conversationId}".`);
      } else {
        this._pushLog(inst, 'system', 'error', `Conversation rollback failed: ${msg.error || 'Unknown error'}`);
      }
      try { inst.serverProcess?.send({ type: 'snapshot-request' }); } catch (e) {}
      this._emitState(id);
    } else if (msg.type === 'agent-activity') {
      inst.liveActivity = msg.active
        ? { active: true, tool: msg.tool || '', detail: msg.detail || '', ts: msg.ts || Date.now() }
        : { active: false, tool: msg.tool || '', detail: msg.detail || '', ts: msg.ts || Date.now() };
      this._emitState(id);
    } else if (msg.type === 'context-usage' && msg.usage) {
      const convId = String(msg.conversationId || msg.usage.conversationId || '').trim();
      const budget = msg.usage.budget !== undefined ? msg.usage.budget : this.settings.contextBudgetTokens;
      const warnRatio = msg.usage.warnRatio !== undefined ? msg.usage.warnRatio : (this.settings.contextWarnPct / 100);
      const urgentRatio = msg.usage.urgentRatio !== undefined ? msg.usage.urgentRatio : (this.settings.contextUrgentPct / 100);
      const tokens = Math.max(0, Number(msg.usage.tokens) || 0);
      const calls = Math.max(0, Number(msg.usage.calls) || 0);
      const ratio = budget > 0 ? tokens / budget : 0;

      inst.contextUsage = {
        ...inst.contextUsage,
        ...msg.usage,
        conversationId: convId,
        tokens,
        calls,
        budget,
        warnRatio,
        urgentRatio,
        ratio
      };

      if (convId && inst.conversations.has(convId)) {
        const conv = inst.conversations.get(convId);
        conv.contextUsage = {
          tokens,
          calls,
          budget,
          warnRatio,
          urgentRatio,
          ratio,
          lastCallAt: tokens > 0 ? Date.now() : 0
        };
        this._saveConversationsForInstance(inst, { immediate: false });
      }
      this._emitState(id);
    } else if (msg.type === 'activity') {
      this._handleActivityEvent(inst, msg);
    } else if (msg.type === 'snapshot') {
      this._applySnapshot(inst, msg);
    } else if (msg.type === 'revert-result') {
      const resolver = this.pendingReverts.get(msg.requestId);
      if (resolver) {
        this.pendingReverts.delete(msg.requestId);
        resolver(msg);
      }
      if (msg.ok) {
        this._pushLog(inst, 'system', 'info', `Reverted ${msg.path} (${msg.remaining} snapshots left)`);
      } else {
        this._pushLog(inst, 'system', 'error', `Revert failed for ${msg.path || 'file'}: ${msg.error || 'Unknown error'}`);
      }
      try { inst.serverProcess?.send({ type: 'snapshot-request' }); } catch (e) {}
      this._emitState(id);
    }
  }

  _handleActivityEvent(inst, evt) {
    const now = evt.ts || Date.now();
    if (evt.kind === 'file-change') {
      const relPath = String(evt.path || '').replace(/\\/g, '/');
      if (!relPath) return;
      const existing = inst.changeLog.get(relPath);
      if (!existing) {
        inst.changeLog.set(relPath, {
          path: relPath,
          op: evt.op || 'modify',
          added: evt.added ?? 0,
          removed: evt.removed ?? 0,
          tools: evt.tool ? [evt.tool] : [],
          times: [now],
          isDir: Boolean(evt.isDir)
        });
      } else {
        if (evt.tool && !existing.tools.includes(evt.tool)) existing.tools.push(evt.tool);
        existing.times.push(now);
        existing.op = evt.op || existing.op;
        if (evt.added !== undefined) existing.added = evt.added;
        if (evt.removed !== undefined) existing.removed = evt.removed;
      }

      // Append to persistent rollback/change history
      inst.history.unshift({
        id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
        ts: now,
        path: relPath,
        op: evt.op || 'modify',
        tool: evt.tool || 'unknown',
        added: evt.added ?? 0,
        removed: evt.removed ?? 0
      });
      if (inst.history.length > 300) inst.history.length = 300;
      this._saveHistoryForInstance(inst);
      this._refreshFolderGitStatus(inst.config.projectDir, { force: true });
      this._emitState(inst.config.id);
    } else if (evt.kind === 'cmd-start') {
      inst.commands.set(String(evt.id), {
        id: String(evt.id),
        command: String(evt.command || ''),
        cwd: String(evt.cwd || inst.config.projectDir),
        pid: evt.pid || null,
        background: Boolean(evt.background),
        status: 'running',
        startTime: now,
        endTime: null,
        code: null,
        output: ''
      });
      this._emitState(inst.config.id);
    } else if (evt.kind === 'cmd-output') {
      const cmd = inst.commands.get(String(evt.id));
      if (cmd && evt.chunk) {
        const chunkStr = String(evt.chunk);
        cmd.output = (cmd.output || '') + chunkStr;
        if (cmd.output.length > 60000) {
          cmd.output = cmd.output.slice(-60000);
        }
        // Stream batched cmd-output directly without re-serializing full app state
        this._queueCmdOutputEmit(inst, String(evt.id), chunkStr);
      }
    } else if (evt.kind === 'conversation-start' && evt.conversation) {
      const c = evt.conversation;
      const existing = inst.conversations.get(c.id);
      if (!existing) {
        inst.conversations.set(c.id, {
          id: c.id,
          title: c.title || c.id,
          folder: c.folder || inst.config.projectDir,
          createdAt: c.createdAt || now,
          updatedAt: c.updatedAt || now,
          steps: [],
          latestCheckpointId: '',
          latestShortId: ''
        });
      } else {
        if (c.title) existing.title = c.title;
        if (c.folder) existing.folder = c.folder;
        existing.updatedAt = c.updatedAt || now;
      }
      this._saveConversationsForInstance(inst);
      this._emitState(inst.config.id);
    } else if (evt.kind === 'conversation-step' && evt.conversation && evt.step) {
      const c = evt.conversation;
      let conv = inst.conversations.get(c.id);
      if (!conv) {
        conv = {
          id: c.id,
          title: c.title || c.id,
          folder: c.folder || inst.config.projectDir,
          createdAt: c.createdAt || now,
          updatedAt: c.updatedAt || now,
          steps: [],
          latestCheckpointId: '',
          latestShortId: ''
        };
        inst.conversations.set(c.id, conv);
      }
      conv.title = c.title || conv.title;
      conv.folder = c.folder || conv.folder;
      conv.updatedAt = c.updatedAt || now;
      conv.steps.push(evt.step);
      this._saveConversationsForInstance(inst);
      this._emitState(inst.config.id);
    } else if (evt.kind === 'checkpoint-saved' && evt.checkpoint) {
      const cp = evt.checkpoint;
      if (cp.conversationId) {
        let conv = inst.conversations.get(cp.conversationId);
        if (!conv) {
          conv = {
            id: cp.conversationId,
            title: cp.title || cp.conversationId,
            folder: cp.folder || inst.config.projectDir,
            createdAt: cp.createdAt || now,
            updatedAt: cp.createdAt || now,
            steps: [],
            plan: [],
            latestCheckpointId: cp.id,
            latestShortId: cp.shortId || cp.conversationId,
            legacyIds: [cp.id, cp.shortId].filter((x) => x && x !== cp.conversationId),
            summaryPreview: cp.summaryPreview || ''
          };
          inst.conversations.set(cp.conversationId, conv);
        } else {
          if (cp.title && (!conv.title || /^(Conversation \d+|.+\sSession(\s\d+)?)$/i.test(conv.title))) {
            conv.title = cp.title;
          }
          conv.latestCheckpointId = cp.id;
          conv.latestShortId = /^(CONV|CTX)-[0-9A-Za-z]{4,}$/i.test(conv.id)
            ? conv.id.toUpperCase()
            : (cp.shortId || conv.latestShortId || '');
          if (cp.summaryPreview) conv.summaryPreview = cp.summaryPreview;
          conv.updatedAt = cp.createdAt || now;
        }
        this._saveConversationsForInstance(inst);
      }
      this._invalidateCheckpointCache(cp.folder || inst.config.projectDir);
      this._pushLog(inst, 'system', 'info', `Updated living context for ${cp.shortId || cp.id}: "${cp.title || 'Untitled'}"`);
      this._emitState(inst.config.id);
    } else if (evt.kind === 'plan-updated' && Array.isArray(evt.plan)) {
      const conv = evt.conversationId ? inst.conversations.get(evt.conversationId) : null;
      if (conv) {
        conv.plan = evt.plan;
        conv.updatedAt = now;
        this._saveConversationsForInstance(inst, { immediate: false });
      }
      this._emitState(inst.config.id);
    } else if (evt.kind === 'cmd-exit') {
      const cmdKey = String(evt.id);
      this._clearCmdStopTimer(inst.config.id, cmdKey);
      this._flushCmdOutputEmit(inst.config.id, cmdKey);
      const cmd = inst.commands.get(cmdKey);
      if (cmd) {
        cmd.status = evt.status || 'exited';
        cmd.code = evt.code ?? null;
        cmd.endTime = now;
        this._refreshFolderGitStatus(cmd.cwd || inst.config.projectDir, { force: true });
        this._emitState(inst.config.id);
      }
    }
  }

  _clearCmdStopTimer(instId, cmdId) {
    const key = `${instId}::${cmdId}`;
    const timer = this.cmdStopTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.cmdStopTimers.delete(key);
    }
  }

  _clearCmdStopTimersForInstance(instId) {
    const prefix = instId ? `${instId}::` : '';
    for (const [key, timer] of Array.from(this.cmdStopTimers.entries())) {
      if (instId && !key.startsWith(prefix)) continue;
      clearTimeout(timer);
      this.cmdStopTimers.delete(key);
    }
  }

  _markRunningCommandsExited(inst, status = 'exited') {
    if (!inst || !inst.commands) return 0;
    const now = Date.now();
    let changed = 0;
    for (const [cmdId, cmd] of inst.commands.entries()) {
      if (!cmd || cmd.status !== 'running') continue;
      this._clearCmdStopTimer(inst.config.id, cmdId);
      this._flushCmdOutputEmit(inst.config.id, cmdId);
      cmd.status = status;
      cmd.endTime = cmd.endTime || now;
      changed += 1;
    }
    return changed;
  }

  _applySnapshot(inst, msg) {
    if (Array.isArray(msg.files)) {
      inst.changeLog.clear();
      for (const f of msg.files) {
        if (!f || !f.path) continue;
        inst.changeLog.set(f.path, {
          path: f.path,
          op: f.op || 'modify',
          added: f.added ?? 0,
          removed: f.removed ?? 0,
          tools: Array.isArray(f.tools) ? f.tools : [],
          times: Array.isArray(f.times) ? f.times : [],
          isDir: Boolean(f.isDir)
        });
      }
    }
    if (Array.isArray(msg.commands)) {
      const now = Date.now();
      const snapshotById = new Map();
      for (const c of msg.commands) {
        if (!c || c.id === undefined || c.id === null) continue;
        snapshotById.set(String(c.id), c);
      }
      // Reconcile any locally running command that is no longer running (or missing) in server snapshot.
      for (const [cmdId, cmd] of inst.commands.entries()) {
        if (!cmd || cmd.status !== 'running') continue;
        const snap = snapshotById.get(cmdId);
        if (!snap) {
          this._clearCmdStopTimer(inst.config.id, cmdId);
          this._flushCmdOutputEmit(inst.config.id, cmdId);
          cmd.status = 'exited';
          cmd.endTime = cmd.endTime || now;
        } else if (snap.status && snap.status !== 'running') {
          this._clearCmdStopTimer(inst.config.id, cmdId);
          this._flushCmdOutputEmit(inst.config.id, cmdId);
          cmd.status = snap.status;
          cmd.code = snap.code !== undefined ? snap.code : cmd.code;
          cmd.endTime = snap.endTime || now;
        }
      }
      // Hydrate any server-tracked command not yet present locally.
      for (const [cmdId, snap] of snapshotById.entries()) {
        if (inst.commands.has(cmdId)) continue;
        const output = Array.isArray(snap.lines) ? snap.lines.join('\n') : '';
        inst.commands.set(cmdId, {
          id: cmdId,
          command: String(snap.command || ''),
          cwd: String(snap.cwd || inst.config.projectDir),
          pid: snap.pid || null,
          background: Boolean(snap.background),
          status: snap.status || 'exited',
          startTime: snap.startTime || now,
          endTime: snap.endTime || null,
          code: snap.code !== undefined ? snap.code : null,
          output: output.length > 60000 ? output.slice(-60000) : output
        });
      }
    }
    this._emitState(inst.config.id);
  }

  async stopInstance(id, { persistStopped = true } = {}) {
    const inst = this.instances.get(id);
    if (!inst) return null;

    if (persistStopped) {
      inst.config.autoStart = false;
      this._savePersistedInstances();
    }

    if (inst.serverRestartTimer) {
      clearTimeout(inst.serverRestartTimer);
      inst.serverRestartTimer = null;
    }

    if (inst.tunnelManager) {
      try { await Promise.resolve(inst.tunnelManager.stop()); } catch (e) {}
      inst.tunnelManager = null;
    }

    if (inst.serverProcess) {
      const proc = inst.serverProcess;
      inst.serverProcess = null;
      killProcessTree(proc);
    }

    inst.serverStatus = 'stopped';
    inst.tunnelStatus = 'stopped';
    inst.publicUrl = '';
    inst.tunnelActionUrl = '';
    inst.approvals = [];
    this._markRunningCommandsExited(inst, 'stopped');
    this._clearCmdStopTimersForInstance(id);
    this._clearCmdOutputBatchesForInstance(id);
    this._saveConversationsForInstance(inst, { immediate: true });
    this._pushLog(inst, 'system', 'info', 'Instance stopped.');
    this._emitState(id);
    return this._serializeInstance(inst);
  }

  async regenerateTunnel(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error('Instance not found');
    const providerLabel = inst.config.tunnelProvider === 'tailscale' ? 'Tailscale Funnel' : 'Cloudflare tunnel';
    this._pushLog(inst, 'tunnel', 'info', `Refreshing ${providerLabel} URL...`);
    inst.previousPublicUrlOnBoot = inst.publicUrl || inst.config.lastPublicUrl || '';
    inst.checkedLinkRegenOnBoot = false;
    if (inst.tunnelManager && typeof inst.tunnelManager.regenerate === 'function') {
      inst.tunnelStatus = 'connecting';
      inst.errorMessage = '';
      inst.tunnelActionUrl = '';
      this._emitState(id);
      inst.tunnelManager.regenerate();
    } else {
      await this._startConfiguredTunnel(inst);
    }
    return this._serializeInstance(inst);
  }

  async setTunnelProvider(id, provider) {
    const inst = this.instances.get(id);
    if (!inst) return null;
    const nextProvider = provider === 'tailscale' ? 'tailscale' : 'cloudflare';
    if (inst.config.tunnelProvider === nextProvider) {
      return this._serializeInstance(inst);
    }

    const wasRunning = inst.serverStatus !== 'stopped' || inst.tunnelStatus !== 'stopped';
    if (inst.tunnelManager) {
      try { await Promise.resolve(inst.tunnelManager.stop()); } catch (e) {}
      inst.tunnelManager = null;
    }

    inst.config.tunnelProvider = nextProvider;
    inst.publicUrl = '';
    inst.config.lastPublicUrl = '';
    inst.errorMessage = '';
    inst.tunnelActionUrl = '';
    inst.tunnelStatus = wasRunning ? 'connecting' : 'stopped';
    this._savePersistedInstances();
    this._pushLog(inst, 'tunnel', 'info', `Tunnel provider switched to "${nextProvider}"`);
    this._emitState(id);

    if (wasRunning) {
      await this._startConfiguredTunnel(inst);
    }
    return this._serializeInstance(inst);
  }

  async getTailscaleStatus() {
    return getTailscaleStatus(findTailscaleBinary(this.settings.tailscalePath));
  }

  _buildArchiveRecord(inst, conv, allCheckpoints) {
    const matchKeys = new Set(
      [
        conv.id,
        conv.latestCheckpointId,
        conv.latestShortId,
        ...(Array.isArray(conv.legacyIds) ? conv.legacyIds : [])
      ].filter(Boolean).map((k) => String(k).trim().toLowerCase())
    );
    const linked = allCheckpoints.filter((cp) =>
      matchKeys.has(String(cp.conversationId || '').toLowerCase()) ||
      matchKeys.has(String(cp.id || '').toLowerCase()) ||
      matchKeys.has(String(cp.shortId || '').toLowerCase())
    );
    const bundledCheckpoints = [];
    for (const cp of linked) {
      const cpFolder = cp.folder && String(cp.folder).toLowerCase() !== 'all' ? cp.folder : '';
      const convFolder = conv.folder && String(conv.folder).toLowerCase() !== 'all' ? conv.folder : '';
      const resolvedCpDir = cpFolder || convFolder || inst.config.projectDir;
      const comp = this._getCompactorFor(resolvedCpDir);
      const full = comp.getCheckpointContent(cp.id, resolvedCpDir);
      if (full) bundledCheckpoints.push(full);
    }
    const latest = bundledCheckpoints[0] || linked[0] || null;
    const steps = Array.isArray(conv.steps) ? conv.steps.slice(-150) : [];
    const stepSnapshots = [];
    for (const s of steps) {
      const snap = loadStepSnapshot(this.bridgeHomeDir, conv.id, s.id);
      if (snap) stepSnapshots.push(slimStepSnapshot(snap));
    }
    return {
      archiveId: `arch-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      conversationId: conv.id,
      title: conv.title || (latest && latest.title) || conv.id,
      folder: conv.folder || inst.config.projectDir,
      sourceInstanceId: inst.config.id,
      sourceInstanceName: inst.config.name,
      createdAt: conv.createdAt || Date.now(),
      updatedAt: conv.updatedAt || Date.now(),
      archivedAt: Date.now(),
      latestCheckpointId: latest ? latest.id : (conv.latestCheckpointId || ''),
      latestShortId: latest ? (latest.shortId || '') : (conv.latestShortId || ''),
      steps,
      plan: Array.isArray(conv.plan) ? conv.plan : [],
      stepSnapshots,
      checkpoints: bundledCheckpoints
    };
  }

  async deleteInstance(id) {
    const inst = this.instances.get(id);
    if (!inst) return false;
    await this.stopInstance(id, { persistStopped: false });

    const allCheckpoints = this._collectCheckpointsForInstance(inst, { forceRefresh: true });
    const archivedConvIds = new Set();
    let archivedCount = 0;
    for (const conv of inst.conversations.values()) {
      const rec = this._buildArchiveRecord(inst, conv, allCheckpoints);
      this.archivedConversations.unshift(rec);
      archivedConvIds.add(conv.id);
      archivedCount++;
    }
    const orphanCheckpoints = allCheckpoints.filter((cp) => !cp.conversationId || !archivedConvIds.has(cp.conversationId));
    if (orphanCheckpoints.length > 0) {
      const byFolder = new Map();
      for (const cp of orphanCheckpoints) {
        const f = cp.folder || inst.config.projectDir;
        if (!byFolder.has(f)) byFolder.set(f, []);
        const comp = this._getCompactorFor(f);
        const full = comp.getCheckpointContent(cp.id, f);
        if (full) byFolder.get(f).push(full);
      }
      for (const [folder, cps] of byFolder.entries()) {
        if (!cps.length) continue;
        const latest = cps[0];
        this.archivedConversations.unshift({
          archiveId: `arch-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
          conversationId: latest.conversationId || `conv-${crypto.randomBytes(3).toString('hex')}`,
          title: latest.title || `${inst.config.name} — Saved Context`,
          folder,
          sourceInstanceId: inst.config.id,
          sourceInstanceName: inst.config.name,
          createdAt: latest.createdAt || Date.now(),
          updatedAt: latest.createdAt || Date.now(),
          archivedAt: Date.now(),
          latestCheckpointId: latest.id,
          latestShortId: latest.shortId || '',
          steps: [],
          checkpoints: cps
        });
        archivedCount++;
      }
    }
    if (archivedCount > 0) {
      this._saveArchivedConversations();
      this.emit('archive-updated', this.listArchivedConversations());
    }

    const otherActiveIds = this._collectAllActiveConversationIds(id);
    for (const convId of archivedConvIds) {
      if (!otherActiveIds.has(convId)) {
        deleteConversationSnapshots(this.bridgeHomeDir, convId);
      }
    }

    this.instances.delete(id);
    this._savePersistedInstances();
    try {
      const histFile = this._getHistoryFile(id);
      if (fs.existsSync(histFile)) fs.unlinkSync(histFile);
      const convFile = this._getConversationsFile(id);
      if (fs.existsSync(convFile)) fs.unlinkSync(convFile);
    } catch (e) {}
    this.emit('instance-deleted', id);
    return true;
  }

  answerApproval(id, approvalId, approved, { alwaysAllowPrefix = '' } = {}) {
    const inst = this.instances.get(id);
    if (!inst) return false;
    const idx = inst.approvals.findIndex((a) => a.id === approvalId);
    if (idx === -1) return false;
    const [req] = inst.approvals.splice(idx, 1);
    const prefix = approved ? String(alwaysAllowPrefix || '').trim() : '';
    if (prefix) {
      if (!Array.isArray(inst.config.allowedCommands)) inst.config.allowedCommands = [];
      if (!inst.config.allowedCommands.some((c) => c.toLowerCase() === prefix.toLowerCase())) {
        inst.config.allowedCommands.push(prefix);
        this._savePersistedInstances();
        try {
          inst.serverProcess?.send({ type: 'update-allowed-commands', commands: inst.config.allowedCommands });
        } catch (e) {}
      }
    }
    try {
      inst.serverProcess?.send({ type: 'approval-response', id: req.id, approved: Boolean(approved) });
    } catch (e) {}
    this._pushLog(
      inst,
      'system',
      approved ? 'info' : 'warn',
      `${approved ? 'APPROVED' : 'DENIED'}: ${req.action} — ${req.detail}`
    );
    this._emitState(id);
    this.emit('approval-resolved', { instanceId: id, approvalId: req.id, approved: Boolean(approved) });
    return true;
  }

  setApprovalMode(id, mode) {
    const inst = this.instances.get(id);
    if (!inst) return null;
    if (!['default', 'auto', 'review', 'turbo'].includes(mode)) return null;
    inst.config.approvalMode = mode;
    this._savePersistedInstances();
    try {
      inst.serverProcess?.send({ type: 'set-approval-mode', mode });
    } catch (e) {}
    this._pushLog(inst, 'system', 'info', `Approval mode set to "${mode}"`);
    this._emitState(id);
    return this._serializeInstance(inst);
  }

  revertFile(id, filePath) {
    const inst = this.instances.get(id);
    if (!inst || !inst.serverProcess || inst.serverStatus !== 'online') {
      return Promise.resolve({ ok: false, error: 'Instance must be running to revert live snapshots.' });
    }
    const requestId = this.nextRevertReqId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingReverts.delete(requestId);
        resolve({ ok: false, error: 'Revert request timed out.' });
      }, 8000);
      this.pendingReverts.set(requestId, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      try {
        inst.serverProcess.send({ type: 'revert-request', path: filePath, requestId });
      } catch (e) {
        clearTimeout(timer);
        this.pendingReverts.delete(requestId);
        resolve({ ok: false, error: e.message });
      }
    });
  }

  clearLogs(id) {
    const inst = this.instances.get(id);
    if (!inst) return false;
    inst.logs = [];
    this._emitState(id);
    return true;
  }

  deleteHistoryEntry(id, entryId) {
    const inst = this.instances.get(id);
    if (!inst) return false;
    const before = inst.history.length;
    inst.history = inst.history.filter((h) => h.id !== entryId);
    if (inst.history.length === before) return false;
    this._saveHistoryForInstance(inst);
    this._emitState(id);
    return true;
  }

  clearHistory(id) {
    const inst = this.instances.get(id);
    if (!inst) return false;
    inst.history = [];
    this._saveHistoryForInstance(inst);
    this._pushLog(inst, 'system', 'info', 'Cleared saved rollback history.');
    this._emitState(id);
    return true;
  }

  addFolderToInstance(id, folderPath) {
    const inst = this.instances.get(id);
    if (!inst) return null;
    if (!folderPath || !fs.existsSync(folderPath)) {
      throw new Error('Selected folder does not exist.');
    }
    const resolved = path.resolve(String(folderPath));
    const lower = resolved.toLowerCase();
    let changed = false;
    if (!inst.config.folders.some((f) => f.toLowerCase() === lower)) {
      inst.config.folders.push(resolved);
      this._invalidateCheckpointCache(resolved);
      this._refreshFolderGitStatus(resolved, { force: true });
      this._pushLog(inst, 'system', 'info', `Added workspace folder: ${resolved}`);
      changed = true;
    }
    if (Array.isArray(inst.config.disabledFolders) && inst.config.disabledFolders.some((f) => f.toLowerCase() === lower)) {
      inst.config.disabledFolders = inst.config.disabledFolders.filter((f) => f.toLowerCase() !== lower);
      this._pushLog(inst, 'system', 'info', `Enabled workspace folder: ${resolved}`);
      changed = true;
    }
    if (changed) {
      this._savePersistedInstances();
      try {
        inst.serverProcess?.send({
          type: 'update-folders',
          folders: this._getActiveFolders(inst),
          activeFolder: inst.config.projectDir
        });
      } catch (e) {}
      this._emitState(id);
    }
    return this._serializeInstance(inst);
  }

  setFolderEnabled(id, folderPath, enabled = true) {
    const inst = this.instances.get(id);
    if (!inst) return null;
    const resolved = path.resolve(String(folderPath));
    const lower = resolved.toLowerCase();
    const matched = inst.config.folders.find((f) => f.toLowerCase() === lower);
    if (!matched) {
      throw new Error('Folder is not attached to this instance.');
    }
    if (!Array.isArray(inst.config.disabledFolders)) {
      inst.config.disabledFolders = [];
    }
    const currentlyDisabled = inst.config.disabledFolders.some((f) => f.toLowerCase() === lower);
    const wantEnabled = Boolean(enabled);
    if (wantEnabled === !currentlyDisabled) {
      return this._serializeInstance(inst);
    }

    let forceActive = false;
    if (!wantEnabled) {
      const remainingActive = this._getActiveFolders(inst).filter((f) => f.toLowerCase() !== lower);
      if (remainingActive.length === 0) {
        throw new Error('At least one workspace folder must remain enabled.');
      }
      inst.config.disabledFolders.push(matched);
      if (inst.config.projectDir.toLowerCase() === lower) {
        inst.config.projectDir = remainingActive[0];
        forceActive = true;
      }
      this._pushLog(inst, 'system', 'info', `Disabled workspace folder (excluded from MCP): ${matched}`);
    } else {
      inst.config.disabledFolders = inst.config.disabledFolders.filter((f) => f.toLowerCase() !== lower);
      this._pushLog(inst, 'system', 'info', `Enabled workspace folder (active in MCP): ${matched}`);
    }

    this._savePersistedInstances();
    try {
      inst.serverProcess?.send({
        type: 'update-folders',
        folders: this._getActiveFolders(inst),
        activeFolder: inst.config.projectDir,
        forceActive
      });
    } catch (e) {}
    this._emitState(id);
    return this._serializeInstance(inst);
  }

  removeFolderFromInstance(id, folderPath) {
    const inst = this.instances.get(id);
    if (!inst) return null;
    if (inst.config.folders.length <= 1) {
      throw new Error('An instance must have at least one folder.');
    }
    const resolved = path.resolve(String(folderPath));
    const lower = resolved.toLowerCase();
    inst.config.folders = inst.config.folders.filter((f) => f.toLowerCase() !== lower);
    inst.config.disabledFolders = (Array.isArray(inst.config.disabledFolders) ? inst.config.disabledFolders : [])
      .filter((f) => f.toLowerCase() !== lower);
    // If all remaining folders were disabled, automatically re-enable the first remaining folder
    if (inst.config.disabledFolders.length >= inst.config.folders.length && inst.config.folders.length > 0) {
      const reEnable = inst.config.folders[0];
      inst.config.disabledFolders = inst.config.disabledFolders.filter((f) => f.toLowerCase() !== reEnable.toLowerCase());
    }
    const activeFolders = this._getActiveFolders(inst);
    let forceActive = false;
    if (inst.config.projectDir.toLowerCase() === lower || !activeFolders.some((f) => f.toLowerCase() === inst.config.projectDir.toLowerCase())) {
      inst.config.projectDir = activeFolders[0] || inst.config.folders[0];
      forceActive = true;
    }
    this._savePersistedInstances();
    this._pushLog(inst, 'system', 'info', `Removed workspace folder: ${resolved}`);
    try {
      inst.serverProcess?.send({
        type: 'update-folders',
        folders: activeFolders,
        activeFolder: inst.config.projectDir,
        forceActive
      });
    } catch (e) {}
    this._emitState(id);
    return this._serializeInstance(inst);
  }

  setActiveFolder(id, folderPath) {
    const inst = this.instances.get(id);
    if (!inst) return null;
    const resolved = path.resolve(String(folderPath));
    const lower = resolved.toLowerCase();
    if (!inst.config.folders.some((f) => f.toLowerCase() === lower)) {
      inst.config.folders.push(resolved);
    }
    if (Array.isArray(inst.config.disabledFolders)) {
      inst.config.disabledFolders = inst.config.disabledFolders.filter((f) => f.toLowerCase() !== lower);
    }
    inst.config.projectDir = resolved;
    this._savePersistedInstances();
    this._pushLog(inst, 'system', 'info', `Active workspace folder set to: ${resolved}`);
    try {
      inst.serverProcess?.send({
        type: 'update-folders',
        folders: this._getActiveFolders(inst),
        activeFolder: inst.config.projectDir
      });
    } catch (e) {}
    this._emitState(id);
    return this._serializeInstance(inst);
  }

  rollbackConversation(id, conversationId, toStepIndex = 0) {
    const inst = this.instances.get(id);
    if (!inst || !inst.serverProcess || inst.serverStatus !== 'online') {
      return Promise.resolve({ ok: false, error: 'Instance must be running to rollback a conversation.' });
    }
    const requestId = this.nextRevertReqId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingReverts.delete(requestId);
        resolve({ ok: false, error: 'Conversation rollback timed out.' });
      }, 10000);
      this.pendingReverts.set(requestId, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      try {
        inst.serverProcess.send({
          type: 'revert-conversation-request',
          conversationId,
          toStepIndex,
          requestId
        });
      } catch (e) {
        clearTimeout(timer);
        this.pendingReverts.delete(requestId);
        resolve({ ok: false, error: e.message });
      }
    });
  }

  createConversation(id, { title, folder } = {}) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error('Instance not found');
    const cleanTitle = String(title || '').trim() || `Conversation ${inst.conversations.size + 1}`;
    const rawFolder = String(folder || '').trim();
    const targetFolder = !rawFolder
      ? inst.config.projectDir
      : rawFolder.toLowerCase() === 'all'
        ? 'all'
        : path.resolve(rawFolder);
    const convId = generateConversationId(inst.conversations);
    const now = Date.now();
    const conv = {
      id: convId,
      title: cleanTitle,
      folder: targetFolder,
      createdAt: now,
      updatedAt: now,
      steps: [],
      plan: [],
      latestCheckpointId: '',
      latestShortId: convId,
      legacyIds: [],
      summaryPreview: ''
    };
    inst.conversations.set(convId, conv);
    this._saveConversationsForInstance(inst);
    try {
      inst.serverProcess?.send({ type: 'hydrate-conversations', conversations: [conv] });
    } catch (e) {}
    this._emitState(id);
    return conv;
  }

  renameConversation(id, conversationId, newTitle) {
    const inst = this.instances.get(id);
    if (!inst) return false;
    const conv = inst.conversations.get(conversationId);
    if (!conv) return false;
    const clean = String(newTitle || '').trim();
    if (!clean) return false;
    conv.title = clean;
    conv.updatedAt = Date.now();
    this._saveConversationsForInstance(inst);
    try {
      inst.serverProcess?.send({ type: 'rename-conversation', conversationId, title: clean });
    } catch (e) {}
    this._emitState(id);
    return true;
  }

  _removeConversationContextFiles(inst, conv) {
    if (!inst || !conv) return 0;
    const keys = [
      conv.id,
      conv.latestCheckpointId,
      conv.latestShortId,
      ...(Array.isArray(conv.legacyIds) ? conv.legacyIds : [])
    ].filter(Boolean);
    if (!keys.length) return 0;
    const folders = Array.from(new Set(
      [
        conv.folder && String(conv.folder).toLowerCase() !== 'all' ? conv.folder : '',
        inst.config.projectDir,
        ...(Array.isArray(inst.config.folders) ? inst.config.folders : [])
      ].filter(Boolean).map((f) => path.resolve(String(f)))
    ));
    let removed = 0;
    for (const folder of folders) {
      const comp = this._getCompactorFor(folder);
      removed += comp.deleteConversationEntries(keys, folder);
    }
    this._invalidateCheckpointCache(folders);
    return removed;
  }

  archiveConversation(id, conversationId) {
    const inst = this.instances.get(id);
    if (!inst) return null;
    const conv = inst.conversations.get(conversationId);
    if (!conv) return null;
    const allCheckpoints = this._collectCheckpointsForInstance(inst);
    const rec = this._buildArchiveRecord(inst, conv, allCheckpoints);
    this.archivedConversations.unshift(rec);
    this._saveArchivedConversations();
    // Remove living context .md files and disk snapshots from active store (diffs & checkpoints are preserved in archive)
    this._removeConversationContextFiles(inst, conv);
    inst.conversations.delete(conversationId);
    if (!this._collectAllActiveConversationIds().has(conversationId)) {
      deleteConversationSnapshots(this.bridgeHomeDir, conversationId);
    }
    try {
      inst.serverProcess?.send({ type: 'delete-conversation', conversationId });
    } catch (e) {}
    if (Array.isArray(inst.config.pinnedConversationIds) && inst.config.pinnedConversationIds.includes(conversationId)) {
      inst.config.pinnedConversationIds = inst.config.pinnedConversationIds.filter((pid) => pid !== conversationId);
      inst.config.pinnedConversationId = inst.config.pinnedConversationIds[0] || '';
      this._savePersistedInstances();
      try {
        inst.serverProcess?.send({ type: 'set-pinned-conversations', conversationIds: inst.config.pinnedConversationIds });
      } catch (e) {}
    }
    this._saveConversationsForInstance(inst);
    this._pushLog(inst, 'system', 'info', `Archived conversation "${conv.title}" (${conv.id}).`);
    this._emitState(id);
    this.emit('archive-updated', this.listArchivedConversations());
    return rec;
  }

  listArchivedConversations() {
    return this.archivedConversations.map((a) => {
      const { stepSnapshots, ...rest } = a;
      return {
        ...rest,
        snapshotCount: Array.isArray(stepSnapshots) ? stepSnapshots.length : 0,
        checkpointCount: Array.isArray(a.checkpoints) ? a.checkpoints.length : 0
      };
    });
  }

  restoreArchivedConversation(archiveId, targetInstanceId, { addFolder = true } = {}) {
    const idx = this.archivedConversations.findIndex((a) => a.archiveId === archiveId);
    if (idx === -1) throw new Error('Archived conversation not found.');
    const targetInst = this.instances.get(targetInstanceId);
    if (!targetInst) throw new Error('Target instance not found.');

    const archived = this.archivedConversations[idx];
    const isAllScope = String(archived.folder || '').toLowerCase() === 'all';
    let targetFolder = targetInst.config.projectDir;
    if (!isAllScope && archived.folder && fs.existsSync(archived.folder)) {
      const resolvedFolder = path.resolve(archived.folder);
      const alreadyAttached = targetInst.config.folders.some((f) => f.toLowerCase() === resolvedFolder.toLowerCase());
      if (alreadyAttached) {
        targetFolder = resolvedFolder;
      } else if (addFolder) {
        this.addFolderToInstance(targetInstanceId, resolvedFolder);
        targetFolder = resolvedFolder;
      }
    }

    let convId = archived.conversationId || generateConversationId(targetInst.conversations);
    if (targetInst.conversations.has(convId)) {
      convId = generateConversationId(targetInst.conversations);
    }

    const storageFolder = targetFolder;
    const comp = this._getCompactorFor(storageFolder);
    let latestCp = null;
    if (Array.isArray(archived.checkpoints)) {
      for (const cp of archived.checkpoints) {
        const imported = comp.importCheckpoint({ ...cp, conversationId: convId, folder: storageFolder }, storageFolder);
        if (imported && (!latestCp || (imported.createdAt || 0) >= (latestCp.createdAt || 0))) {
          latestCp = imported;
        }
      }
      this._invalidateCheckpointCache(storageFolder);
    }

    if (Array.isArray(archived.stepSnapshots)) {
      for (const snap of archived.stepSnapshots) {
        if (snap && snap.stepId) {
          saveStepSnapshot(this.bridgeHomeDir, convId, snap.stepId, snap);
        }
      }
    }
    const restoredConv = {
      id: convId,
      title: archived.title || convId,
      folder: isAllScope ? 'all' : targetFolder,
      createdAt: archived.createdAt || Date.now(),
      updatedAt: Date.now(),
      steps: Array.isArray(archived.steps) ? archived.steps : [],
      plan: Array.isArray(archived.plan) ? archived.plan : [],
      latestCheckpointId: latestCp ? latestCp.id : (archived.latestCheckpointId || ''),
      latestShortId: latestCp ? (latestCp.shortId || '') : (archived.latestShortId || '')
    };

    targetInst.conversations.set(convId, restoredConv);
    this._saveConversationsForInstance(targetInst);
    this.archivedConversations.splice(idx, 1);
    this._saveArchivedConversations();

    try {
      targetInst.serverProcess?.send({ type: 'hydrate-conversations', conversations: [restoredConv] });
    } catch (e) {}
    this._pushLog(targetInst, 'system', 'info', `Restored archived conversation "${restoredConv.title}" (${restoredConv.latestShortId || restoredConv.id}).`);
    this._emitState(targetInstanceId);
    this.emit('archive-updated', this.listArchivedConversations());
    return restoredConv;
  }

  deleteArchivedConversation(archiveId) {
    const before = this.archivedConversations.length;
    this.archivedConversations = this.archivedConversations.filter((a) => a.archiveId !== archiveId);
    if (this.archivedConversations.length === before) return false;
    this._saveArchivedConversations();
    this.emit('archive-updated', this.listArchivedConversations());
    return true;
  }

  getCheckpointDetail(folderPath, checkpointId) {
    if (!folderPath || !checkpointId) return null;
    const comp = this._getCompactorFor(folderPath);
    return comp.getCheckpointContent(checkpointId, folderPath);
  }

  saveConversationContext(id, { folderPath, checkpointId, conversationId, title, content } = {}) {
    const inst = id ? this.instances.get(id) : null;
    const conv = inst && conversationId ? inst.conversations.get(conversationId) : null;
    const isAllScope = conv && String(conv.folder || '').toLowerCase() === 'all';
    const rawFolder = folderPath && String(folderPath).toLowerCase() !== 'all'
      ? folderPath
      : ((!isAllScope && conv && conv.folder) ? conv.folder : (inst ? inst.config.projectDir : ''));
    if (!rawFolder) {
      throw new Error('Workspace folder is required to save conversation context.');
    }
    const storageFolder = path.resolve(String(rawFolder));
    const targetId = String(checkpointId || (conv && (conv.latestCheckpointId || conv.id)) || conversationId || '').trim();
    if (!targetId) {
      throw new Error('Conversation or checkpoint ID is required.');
    }

    const comp = this._getCompactorFor(storageFolder);
    const detail = comp.saveCheckpointContent(
      targetId,
      content,
      {
        conversationId: conversationId || (conv && conv.id) || '',
        title: title || (conv && conv.title) || '',
        shortId: conv && /^(CONV|CTX)-[0-9A-Za-z]{4,}$/i.test(conv.id) ? conv.id.toUpperCase() : undefined,
        folder: storageFolder
      },
      storageFolder
    );

    this._invalidateCheckpointCache(storageFolder);
    if (inst) {
      if (conv) {
        conv.latestCheckpointId = detail.id;
        conv.latestShortId = /^(CONV|CTX)-[0-9A-Za-z]{4,}$/i.test(conv.id)
          ? conv.id.toUpperCase()
          : (detail.shortId || conv.latestShortId || '');
        if (detail.summaryPreview) conv.summaryPreview = detail.summaryPreview;
        conv.updatedAt = detail.createdAt || Date.now();
        this._saveConversationsForInstance(inst);
      } else {
        for (const c of inst.conversations.values()) {
          if (c.latestCheckpointId === detail.id || c.id === detail.conversationId) {
            if (detail.summaryPreview) c.summaryPreview = detail.summaryPreview;
            c.updatedAt = detail.createdAt || Date.now();
            this._saveConversationsForInstance(inst);
            break;
          }
        }
      }
      this._pushLog(inst, 'system', 'info', `Saved edited context for ${detail.shortId || detail.id}`);
      this._emitState(inst.config.id);
    }

    return { ok: true, detail };
  }

  deleteCheckpoint(id, folderPath, checkpointId) {
    const inst = this.instances.get(id);
    if (!inst) return false;
    const comp = this._getCompactorFor(folderPath || inst.config.projectDir);
    const ok = comp.deleteCheckpoint(checkpointId, folderPath || inst.config.projectDir);
    if (ok) {
      this._invalidateCheckpointCache(folderPath || inst.config.projectDir);
      for (const conv of inst.conversations.values()) {
        if (conv.latestCheckpointId === checkpointId) {
          conv.latestCheckpointId = '';
          conv.latestShortId = '';
        }
      }
      this._saveConversationsForInstance(inst);
      this._emitState(id);
    }
    return ok;
  }

  resetContextMeter(id, conversationId = '') {
    const inst = this.instances.get(id);
    if (!inst) return false;
    const targetConvId = String(conversationId || '').trim();
    if (targetConvId && inst.conversations.has(targetConvId)) {
      const conv = inst.conversations.get(targetConvId);
      conv.contextUsage = {
        tokens: 0,
        calls: 0,
        budget: this.settings.contextBudgetTokens,
        warnRatio: this.settings.contextWarnPct / 100,
        urgentRatio: this.settings.contextUrgentPct / 100,
        ratio: 0,
        lastCallAt: 0
      };
      this._saveConversationsForInstance(inst);
      if (!inst.contextUsage.conversationId || inst.contextUsage.conversationId === targetConvId) {
        inst.contextUsage = { ...inst.contextUsage, tokens: 0, ratio: 0, calls: 0 };
      }
      try { inst.serverProcess?.send({ type: 'reset-context-meter', conversationId: targetConvId }); } catch (e) {}
    } else {
      inst.contextUsage = {
        ...inst.contextUsage,
        tokens: 0,
        ratio: 0,
        calls: 0
      };
      for (const conv of inst.conversations.values()) {
        conv.contextUsage = {
          tokens: 0,
          calls: 0,
          budget: this.settings.contextBudgetTokens,
          warnRatio: this.settings.contextWarnPct / 100,
          urgentRatio: this.settings.contextUrgentPct / 100,
          ratio: 0,
          lastCallAt: 0
        };
      }
      this._saveConversationsForInstance(inst);
      try { inst.serverProcess?.send({ type: 'reset-context-meter', conversationId: '*' }); } catch (e) {}
    }
    this._emitState(id);
    return true;
  }

  pinConversation(id, conversationId, pinned) {
    const inst = this.instances.get(id);
    if (!inst) return null;
    if (!Array.isArray(inst.config.pinnedConversationIds)) {
      inst.config.pinnedConversationIds = inst.config.pinnedConversationId ? [inst.config.pinnedConversationId] : [];
    }
    const cleanId = String(conversationId || '').trim();
    if (!cleanId) {
      inst.config.pinnedConversationIds = [];
    } else if (pinned === false) {
      inst.config.pinnedConversationIds = inst.config.pinnedConversationIds.filter((pid) => pid !== cleanId);
    } else if (inst.conversations.has(cleanId)) {
      if (!inst.config.pinnedConversationIds.includes(cleanId)) {
        inst.config.pinnedConversationIds.unshift(cleanId);
      }
    }
    // Prune any stale pinned IDs no longer in conversations
    inst.config.pinnedConversationIds = inst.config.pinnedConversationIds.filter((pid) => inst.conversations.has(pid));
    inst.config.pinnedConversationId = inst.config.pinnedConversationIds[0] || '';
    this._savePersistedInstances();
    try {
      inst.serverProcess?.send({ type: 'set-pinned-conversations', conversationIds: inst.config.pinnedConversationIds });
    } catch (e) {}
    this._emitState(id);
    return inst.config.pinnedConversationIds;
  }

  regenerateAuthToken(id) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error('Instance not found');
    const nextToken = generateAuthToken();
    inst.config.authToken = nextToken;
    inst.config.tokenRotatedAt = Date.now();
    this._savePersistedInstances();
    try {
      inst.serverProcess?.send({ type: 'update-auth-token', authToken: nextToken });
    } catch (e) {}
    this._pushLog(inst, 'system', 'warn', 'Regenerated MCP auth token (previous token invalidated immediately).');
    this._emitState(id);
    return this._serializeInstance(inst);
  }

  async getRotationReminderStatus() {
    const enabled = this.settings.weeklyRotationReminder !== false;
    const intervalDays = Math.max(1, Number(this.settings.rotationReminderDays) || 7);
    const intervalMs = intervalDays * 24 * 60 * 60 * 1000;
    const now = Date.now();
    const lastPrompt = Number(this.settings.lastRotationReminderAt) || 0;

    const allInstances = Array.from(this.instances.values());
    const dueInstances = [];
    let hasTailscale = false;
    let earliestTsCreated = 0;

    for (const inst of allInstances) {
      const rotatedAt = Number(inst.config.tokenRotatedAt) || Number(inst.config.createdAt) || now;
      const ageMs = Math.max(0, now - rotatedAt);
      const ageDays = Math.floor(ageMs / (24 * 60 * 60 * 1000));
      if (inst.config.tunnelProvider === 'tailscale') {
        hasTailscale = true;
        const created = Number(inst.config.createdAt) || now;
        if (!earliestTsCreated || created < earliestTsCreated) earliestTsCreated = created;
      }
      if (ageMs >= intervalMs) {
        dueInstances.push({
          id: inst.config.id,
          name: inst.config.name,
          ageDays,
          tokenRotatedAt: rotatedAt,
          tunnelProvider: inst.config.tunnelProvider
        });
      }
    }

    const tsBaseline = Number(this.settings.tailscaleDomainRotatedAt) || earliestTsCreated || now;
    const tailscaleDomainAgeDays = hasTailscale ? Math.floor(Math.max(0, now - tsBaseline) / (24 * 60 * 60 * 1000)) : 0;
    let tailscaleDnsName = '';
    if (hasTailscale) {
      try {
        const st = await this.getTailscaleStatus();
        if (st && st.dnsName) tailscaleDnsName = st.dnsName;
      } catch (e) {}
    }

    const snoozed = lastPrompt > 0 && (now - lastPrompt) < intervalMs;
    const due = enabled && !snoozed && allInstances.length > 0 && (
      dueInstances.length > 0 || (hasTailscale && tailscaleDomainAgeDays >= intervalDays)
    );

    return {
      due,
      enabled,
      intervalDays,
      dueInstances,
      totalInstances: allInstances.length,
      hasTailscale,
      tailscaleDomainAgeDays,
      tailscaleDnsName
    };
  }

  snoozeRotationReminder(disable = false) {
    const patch = { lastRotationReminderAt: Date.now() };
    if (disable === true) patch.weeklyRotationReminder = false;
    return this.updateSettings(patch);
  }

  async rotateTailscaleHostname(customHostname = '') {
    const bin = findTailscaleBinary(this.settings.tailscalePath);
    const res = await rotateTailscaleHostname(bin, customHostname);
    if (!res.ok) return res;

    this.updateSettings({ tailscaleDomainRotatedAt: Date.now() });
    const updatedInstanceIds = [];

    for (const inst of this.instances.values()) {
      if (inst.config.tunnelProvider !== 'tailscale') continue;
      updatedInstanceIds.push(inst.config.id);
      const httpsPort = inst.config.tailscaleHttpsPort || 443;
      const newPublicUrl = buildTailscalePublicUrl(res.dnsName, httpsPort);
      if (newPublicUrl) {
        inst.config.lastPublicUrl = newPublicUrl;
        if (inst.publicUrl) inst.publicUrl = newPublicUrl;
      }
      this._pushLog(inst, 'tunnel', 'warn', `Tailscale hostname rotated to "${res.hostname}" (${res.dnsName}).`);
      this._savePersistedInstances();
      if (inst.serverStatus === 'online' || inst.tunnelStatus === 'online' || inst.tunnelStatus === 'connecting') {
        try {
          await this.regenerateTunnel(inst.config.id);
        } catch (e) {
          this._pushLog(inst, 'tunnel', 'error', `Failed to re-sync Funnel after hostname rotation: ${e.message}`);
        }
      }
      this._emitState(inst.config.id);
    }

    return {
      ok: true,
      hostname: res.hostname,
      previousDnsName: res.previousDnsName,
      dnsName: res.dnsName,
      updatedInstanceIds
    };
  }

  async performScheduledRotation({ instanceIds = [], rotateTokens = true, rotateTailscale = false, customHostname = '' } = {}) {
    const rotatedTokens = [];
    if (rotateTokens) {
      const targetIds = Array.isArray(instanceIds) && instanceIds.length
        ? instanceIds
        : Array.from(this.instances.keys());
      for (const id of targetIds) {
        if (!this.instances.has(id)) continue;
        const updated = this.regenerateAuthToken(id);
        rotatedTokens.push({ id: updated.id, name: updated.name, mcpUrl: updated.mcpUrl });
      }
    }

    let tailscale = null;
    if (rotateTailscale) {
      tailscale = await this.rotateTailscaleHostname(customHostname);
    }

    this.updateSettings({ lastRotationReminderAt: Date.now() });
    return {
      ok: !tailscale || tailscale.ok,
      rotatedTokens,
      tailscale,
      instances: this.listInstances()
    };
  }

  removeAllowedCommand(id, prefix) {
    const inst = this.instances.get(id);
    if (!inst) return false;
    inst.config.allowedCommands = (inst.config.allowedCommands || []).filter((c) => c !== prefix);
    this._savePersistedInstances();
    try {
      inst.serverProcess?.send({ type: 'update-allowed-commands', commands: inst.config.allowedCommands });
    } catch (e) {}
    this._emitState(id);
    return true;
  }

  getStepDiff(conversationId, stepId, instId = '') {
    const snap = loadStepSnapshot(this.bridgeHomeDir, conversationId, stepId);
    if (snap && snap.diff) return snap;

    // Fallback for edits recorded before disk snapshots existed: inspect step metadata + git diff / current file
    const searchInsts = instId && this.instances.has(instId)
      ? [this.instances.get(instId)]
      : Array.from(this.instances.values());
    for (const inst of searchInsts) {
      const conv = inst.conversations.get(conversationId);
      if (!conv) continue;
      const step = Array.isArray(conv.steps) ? conv.steps.find((s) => s.id === stepId) : null;
      if (!step) continue;
      const relPath = step.relPath || step.path;
      const baseDir = (conv.folder && String(conv.folder).toLowerCase() !== 'all') ? conv.folder : inst.config.projectDir;
      if (!relPath || !baseDir) break;
      const absPath = step.absPath || path.resolve(baseDir, relPath);

      try {
        const gitOut = execFileSync('git', ['diff', 'HEAD', '--', relPath], {
          cwd: baseDir,
          timeout: 2500,
          encoding: 'utf8',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore']
        });
        if (gitOut && gitOut.trim()) {
          return { ...(snap || {}), stepId, relPath, diff: gitOut, source: 'git' };
        }
      } catch (e) {}

      try {
        if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
          const cur = fs.readFileSync(absPath, 'utf8');
          const fallbackDiff = buildUnifiedDiff('', cur, relPath);
          return { ...(snap || {}), stepId, relPath, diff: fallbackDiff, source: 'file' };
        }
      } catch (e) {}
    }
    return snap || { stepId, diff: '' };
  }

  revertSingleStep(id, conversationId, stepId) {
    const inst = this.instances.get(id);
    if (!inst) return Promise.resolve({ ok: false, error: 'Instance not found.' });
    if (inst.serverProcess && inst.serverStatus === 'online') {
      const requestId = this.nextRevertReqId++;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pendingReverts.delete(requestId);
          resolve({ ok: false, error: 'Step revert timed out.' });
        }, 10000);
        this.pendingReverts.set(requestId, (result) => {
          clearTimeout(timer);
          resolve(result);
        });
        try {
          inst.serverProcess.send({ type: 'revert-step-request', conversationId, stepId, requestId });
        } catch (e) {
          clearTimeout(timer);
          this.pendingReverts.delete(requestId);
          resolve({ ok: false, error: e.message });
        }
      });
    }
    // Offline fallback using persistent disk snapshot
    const conv = inst.conversations.get(conversationId);
    const step = conv && conv.steps.find((s) => s.id === stepId);
    if (!step) return Promise.resolve({ ok: false, error: 'Step not found.' });
    const snap = loadStepSnapshot(this.bridgeHomeDir, conversationId, stepId);
    if (!snap || !snap.absPath) return Promise.resolve({ ok: false, error: 'Disk snapshot not available for this step.' });
    try {
      if (snap.op === 'create' && !snap.existedBefore) {
        if (fs.existsSync(snap.absPath)) fs.unlinkSync(snap.absPath);
      } else if (snap.beforeContent !== null) {
        fs.mkdirSync(path.dirname(snap.absPath), { recursive: true });
        fs.writeFileSync(snap.absPath, snap.beforeContent, 'utf8');
      } else {
        return Promise.resolve({ ok: false, error: 'Snapshot content exceeded disk limit.' });
      }
      step.reverted = true;
      conv.updatedAt = Date.now();
      this._saveConversationsForInstance(inst);
      this._emitState(id);
      return Promise.resolve({ ok: true, conversationId, revertedCount: 1, steps: conv.steps });
    } catch (e) {
      return Promise.resolve({ ok: false, error: e.message });
    }
  }

  bulkArchiveConversations(id, convIds = []) {
    let count = 0;
    for (const cid of Array.isArray(convIds) ? convIds : []) {
      if (this.archiveConversation(id, cid)) count++;
    }
    return { archived: count };
  }

  bulkDeleteConversations(id, convIds = [], checkpointRefs = []) {
    let deletedConvs = 0;
    let deletedCps = 0;
    for (const cid of Array.isArray(convIds) ? convIds : []) {
      if (this.deleteConversation(id, cid)) deletedConvs++;
    }
    for (const ref of Array.isArray(checkpointRefs) ? checkpointRefs : []) {
      if (ref && ref.checkpointId && this.deleteCheckpoint(id, ref.folderPath, ref.checkpointId)) deletedCps++;
    }
    return { deletedConvs, deletedCps };
  }

  bulkRestoreArchived(archiveIds = [], targetInstanceId, { addFolder = true } = {}) {
    let restored = 0;
    for (const aid of Array.isArray(archiveIds) ? archiveIds : []) {
      try {
        this.restoreArchivedConversation(aid, targetInstanceId, { addFolder });
        restored++;
      } catch (e) {}
    }
    return { restored };
  }

  bulkDeleteArchived(archiveIds = []) {
    let deleted = 0;
    for (const aid of Array.isArray(archiveIds) ? archiveIds : []) {
      if (this.deleteArchivedConversation(aid)) deleted++;
    }
    return { deleted };
  }

  getWorkspaceIntel(folderOrFolders) {
    const list = Array.isArray(folderOrFolders)
      ? folderOrFolders.filter((f) => typeof f === 'string' && f.trim()).map((f) => path.resolve(f))
      : (folderOrFolders ? [path.resolve(String(folderOrFolders))] : []);
    const primary = list[0] || '';
    const git = primary ? this._getCachedFolderGitStatus(primary) : { isRepo: false, branch: '', dirtyCount: 0 };
    if (primary) {
      this._refreshFolderGitStatus(primary, { force: true });
    }
    return {
      folder: list.length > 1 ? 'all' : primary,
      folders: list,
      git,
      rules: discoverProjectRules(list),
      skills: discoverSkills(list, this.settings.extraSkillDirs || [])
    };
  }

  saveRuleFile(folderPath, fileName, content) {
    return saveProjectRuleFile(folderPath, fileName, content);
  }

  readSkillDetail(folderOrFolders, skillId) {
    return readSkillContent(skillId, folderOrFolders, this.settings.extraSkillDirs || []);
  }

  _pushInstructionsToServer(inst) {
    try {
      inst.serverProcess?.send({
        type: 'update-instructions',
        appInstructions: this.settings.appSystemInstructions || '',
        instanceInstructions: inst.config.customInstructions || []
      });
    } catch (e) {}
  }

  saveInstanceInstruction(id, item = {}) {
    const inst = this.instances.get(id);
    if (!inst) throw new Error('Instance not found');
    if (!Array.isArray(inst.config.customInstructions)) inst.config.customInstructions = [];
    const cleanContent = String(item.content || '').trim();
    if (!cleanContent) throw new Error('Instruction content cannot be empty.');
    const cleanTitle = String(item.title || '').trim().slice(0, 120) || 'Custom Instruction';
    const rawTarget = String(item.targetFolder || 'all').trim();
    const targetFolder = !rawTarget || rawTarget === 'all' ? 'all' : path.resolve(rawTarget);
    const enabled = item.enabled !== false;
    const now = Date.now();

    let saved;
    if (item.id) {
      const existing = inst.config.customInstructions.find((x) => x.id === item.id);
      if (existing) {
        existing.title = cleanTitle;
        existing.targetFolder = targetFolder;
        existing.enabled = enabled;
        existing.content = cleanContent.slice(0, 16000);
        existing.updatedAt = now;
        saved = existing;
      }
    }
    if (!saved) {
      saved = {
        id: `inst-sys-${crypto.randomBytes(3).toString('hex')}`,
        title: cleanTitle,
        targetFolder,
        enabled,
        content: cleanContent.slice(0, 16000),
        updatedAt: now
      };
      inst.config.customInstructions.unshift(saved);
    }
    this._savePersistedInstances();
    this._pushInstructionsToServer(inst);
    this._emitState(id);
    return saved;
  }

  toggleInstanceInstruction(id, instructionId, enabled) {
    const inst = this.instances.get(id);
    if (!inst || !Array.isArray(inst.config.customInstructions)) return false;
    const target = inst.config.customInstructions.find((x) => x.id === instructionId);
    if (!target) return false;
    target.enabled = Boolean(enabled);
    target.updatedAt = Date.now();
    this._savePersistedInstances();
    this._pushInstructionsToServer(inst);
    this._emitState(id);
    return true;
  }

  deleteInstanceInstruction(id, instructionId) {
    const inst = this.instances.get(id);
    if (!inst || !Array.isArray(inst.config.customInstructions)) return false;
    const before = inst.config.customInstructions.length;
    inst.config.customInstructions = inst.config.customInstructions.filter((x) => x.id !== instructionId);
    if (inst.config.customInstructions.length === before) return false;
    this._savePersistedInstances();
    this._pushInstructionsToServer(inst);
    this._emitState(id);
    return true;
  }

  bulkSetIntelEnabled(id, { instructionIds = [], rulePaths = [], skillIds = [], enabled = true } = {}) {
    const inst = id ? this.instances.get(id) : null;
    let updated = 0;
    if (inst && Array.isArray(inst.config.customInstructions) && Array.isArray(instructionIds) && instructionIds.length) {
      const idSet = new Set(instructionIds);
      for (const item of inst.config.customInstructions) {
        if (idSet.has(item.id)) {
          item.enabled = Boolean(enabled);
          item.updatedAt = Date.now();
          updated++;
        }
      }
      if (updated > 0) {
        this._savePersistedInstances();
        this._pushInstructionsToServer(inst);
        this._emitState(id);
      }
    }

    const disabledRulesSet = new Set((this.settings.disabledRules || []).map((s) => s.toLowerCase()));
    const disabledSkillsSet = new Set((this.settings.disabledSkills || []).map((s) => s.toLowerCase()));
    let settingsChanged = false;

    for (const rp of Array.isArray(rulePaths) ? rulePaths : []) {
      const key = String(rp || '').trim().toLowerCase();
      if (!key) continue;
      if (enabled) {
        if (disabledRulesSet.delete(key)) { settingsChanged = true; updated++; }
      } else {
        if (!disabledRulesSet.has(key)) { disabledRulesSet.add(key); settingsChanged = true; updated++; }
      }
    }
    for (const sid of Array.isArray(skillIds) ? skillIds : []) {
      const key = String(sid || '').trim().toLowerCase();
      if (!key) continue;
      if (enabled) {
        if (disabledSkillsSet.delete(key)) { settingsChanged = true; updated++; }
      } else {
        if (!disabledSkillsSet.has(key)) { disabledSkillsSet.add(key); settingsChanged = true; updated++; }
      }
    }
    if (settingsChanged) {
      this.updateSettings({
        disabledRules: Array.from(disabledRulesSet),
        disabledSkills: Array.from(disabledSkillsSet)
      });
    }
    return { updated, settings: this.getSettings() };
  }

  bulkDeleteInstructions(id, instructionIds = []) {
    const inst = this.instances.get(id);
    if (!inst || !Array.isArray(inst.config.customInstructions)) return { deleted: 0 };
    const idSet = new Set(Array.isArray(instructionIds) ? instructionIds : []);
    const before = inst.config.customInstructions.length;
    inst.config.customInstructions = inst.config.customInstructions.filter((x) => !idSet.has(x.id));
    const deleted = before - inst.config.customInstructions.length;
    if (deleted > 0) {
      this._savePersistedInstances();
      this._pushInstructionsToServer(inst);
      this._emitState(id);
    }
    return { deleted };
  }

  deleteConversation(id, conversationId) {
    const inst = this.instances.get(id);
    if (!inst) return false;
    const conv = inst.conversations.get(conversationId);
    const deleted = inst.conversations.delete(conversationId);
    if (deleted) {
      if (conv) this._removeConversationContextFiles(inst, conv);
      try {
        inst.serverProcess?.send({ type: 'delete-conversation', conversationId });
      } catch (e) {}
      if (Array.isArray(inst.config.pinnedConversationIds) && inst.config.pinnedConversationIds.includes(conversationId)) {
        inst.config.pinnedConversationIds = inst.config.pinnedConversationIds.filter((pid) => pid !== conversationId);
        inst.config.pinnedConversationId = inst.config.pinnedConversationIds[0] || '';
        this._savePersistedInstances();
        try {
          inst.serverProcess?.send({ type: 'set-pinned-conversations', conversationIds: inst.config.pinnedConversationIds });
        } catch (e) {}
      } else if (inst.config.pinnedConversationId === conversationId) {
        inst.config.pinnedConversationId = '';
        this._savePersistedInstances();
      }
      deleteConversationSnapshots(this.bridgeHomeDir, conversationId);
      this._saveConversationsForInstance(inst);
      this._emitState(id);
    }
    return deleted;
  }

  getCommandOutput(id, cmdId) {
    const inst = this.instances.get(id);
    if (!inst) return null;
    const cmd = inst.commands.get(String(cmdId));
    if (!cmd) return null;
    const full = typeof cmd.output === 'string' ? cmd.output : '';
    return {
      ...cmd,
      output: full,
      outputLength: full.length,
      outputTruncated: false
    };
  }

  stopCommand(id, cmdId) {
    const inst = this.instances.get(id);
    if (!inst) return false;
    const key = String(cmdId);
    const cmd = inst.commands.get(key);
    if (!cmd && !inst.serverProcess) return false;

    const finalizeStopped = (reasonNote = '') => {
      this._clearCmdStopTimer(id, key);
      this._flushCmdOutputEmit(id, key);
      if (cmd && cmd.status === 'running') {
        cmd.status = 'stopped';
        cmd.endTime = Date.now();
        if (reasonNote) {
          this._pushLog(inst, 'system', 'warn', reasonNote);
        }
        this._emitState(id);
      }
    };

    let ipcSent = false;
    if (inst.serverProcess && inst.serverProcess.connected) {
      try {
        inst.serverProcess.send({ type: 'job-stop', id: key });
        ipcSent = true;
      } catch (e) {}
    }

    if (cmd) {
      this._pushLog(inst, 'system', 'warn', `Requested stop for command "${cmd.command}" (${key})`);
      if (cmd.status !== 'running') {
        return true;
      }
      // If server IPC is unavailable or the tracked OS PID is already gone (e.g. after hibernate),
      // transition out of running immediately instead of leaving the UI stuck.
      if (!ipcSent) {
        if (cmd.pid && isPidAlive(cmd.pid)) killPidTree(cmd.pid);
        finalizeStopped(`Marked command "${cmd.command}" (${key}) as stopped (server disconnected).`);
        return true;
      }
      if (cmd.pid && !isPidAlive(cmd.pid)) {
        finalizeStopped(`Command "${cmd.command}" (${key}) process (PID ${cmd.pid}) was already gone; marked stopped.`);
        return true;
      }

      // Safety fallback: if server fails to confirm exit within 2s, verify PID / force-kill & update UI.
      this._clearCmdStopTimer(id, key);
      const timer = setTimeout(() => {
        this.cmdStopTimers.delete(`${id}::${key}`);
        const liveCmd = inst.commands.get(key);
        if (!liveCmd || liveCmd.status !== 'running') return;
        if (liveCmd.pid && isPidAlive(liveCmd.pid)) {
          killPidTree(liveCmd.pid);
        }
        finalizeStopped(`Force-cleared command "${liveCmd.command}" (${key}) after stop timeout.`);
      }, 2000);
      if (typeof timer.unref === 'function') timer.unref();
      this.cmdStopTimers.set(`${id}::${key}`, timer);
    }

    return ipcSent || Boolean(cmd);
  }

  reconcileCommands(id = null) {
    const targets = id ? [this.instances.get(id)].filter(Boolean) : Array.from(this.instances.values());
    let totalUpdated = 0;
    const now = Date.now();
    for (const inst of targets) {
      let updated = 0;
      const serverConnected = Boolean(inst.serverProcess && inst.serverProcess.connected && inst.serverStatus !== 'stopped');
      if (serverConnected) {
        try {
          inst.serverProcess.send({ type: 'reconcile-jobs' });
        } catch (e) {}
      }
      for (const [cmdId, cmd] of inst.commands.entries()) {
        if (!cmd || cmd.status !== 'running') continue;
        const deadLocalPid = Boolean(cmd.pid && !isPidAlive(cmd.pid));
        if (!serverConnected || deadLocalPid) {
          this._clearCmdStopTimer(inst.config.id, cmdId);
          this._flushCmdOutputEmit(inst.config.id, cmdId);
          cmd.status = 'exited';
          cmd.endTime = cmd.endTime || now;
          updated += 1;
        }
      }
      if (updated > 0) {
        this._pushLog(inst, 'system', 'info', `Reconciled ${updated} stale command${updated === 1 ? '' : 's'} after resume/check.`);
        this._emitState(inst.config.id);
        totalUpdated += updated;
      }
    }
    return totalUpdated;
  }

  clearExitedCommands(id, opts = {}) {
    const inst = this.instances.get(id);
    if (!inst) return 0;
    const folderFilter = typeof opts === 'string'
      ? opts
      : (opts && typeof opts.folder === 'string' ? opts.folder : '');
    const folders = Array.isArray(inst.config.folders) && inst.config.folders.length
      ? inst.config.folders
      : [inst.config.projectDir];
    let removed = 0;
    for (const [cmdId, cmd] of Array.from(inst.commands.entries())) {
      if (cmd && cmd.status === 'running') continue;
      if (folderFilter && !commandMatchesFolderFilter(cmd, folderFilter, folders, inst.config.projectDir)) {
        continue;
      }
      inst.commands.delete(cmdId);
      this._clearCmdStopTimer(id, cmdId);
      const batchKey = `${id}::${cmdId}`;
      const batch = this.cmdOutputBatches.get(batchKey);
      if (batch) {
        if (batch.timer) clearTimeout(batch.timer);
        this.cmdOutputBatches.delete(batchKey);
      }
      removed += 1;
    }
    if (removed > 0) {
      this._emitState(id);
    }
    return removed;
  }

  async shutdown() {
    this.isShuttingDown = true;
    if (this.storageHygieneTimer) {
      clearTimeout(this.storageHygieneTimer);
      this.storageHygieneTimer = null;
    }
    this._clearCmdStopTimersForInstance(null);
    this._clearCmdOutputBatchesForInstance(null);
    this._flushAllConversationSaves();
    const inflightGit = Array.from(this.gitStatusCache.values())
      .map((entry) => entry && entry.inflight)
      .filter(Boolean);
    const stops = Array.from(this.instances.keys()).map((id) =>
      this.stopInstance(id, { persistStopped: false })
    );
    await Promise.allSettled([...stops, ...inflightGit]);
    this._flushAllConversationSaves();
  }
}

module.exports = {
  InstanceManager,
  findFreePort,
  generateAuthToken
};

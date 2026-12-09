'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { spawn, execSync } = require('node:child_process');

const { ensureCloudflaredBinary } = require('../cloudflared');
const { createTunnelManager } = require('../tunnel-manager');
const {
  TAILSCALE_HTTPS_PORTS,
  findTailscaleBinary,
  getTailscaleStatus,
  createTailscaleTunnelManager
} = require('../tailscale-tunnel');
const { sanitizeExternalMcps, testExternalMcpConfig } = require('../secure-folder-mcp/mcp-hub');

const DEFAULT_SETTINGS = {
  defaultApprovalMode: 'default',
  defaultTunnelProvider: 'cloudflare',
  tailscalePath: '',
  basePort: 3737,
  autoResumeOnBoot: true,
  tunnelHealthIntervalSec: 30,
  autoCheckpointSec: 60,
  maxLogLines: 500,
  notifyLinkRegen: true,
  minimizeToTray: false,
  enableBrowserTool: true,
  browserAllowExternalUrls: false,
  screenshotResolution: '720p',
  externalMcps: []
};

function getBridgeHomeDir(customDir) {
  return customDir || path.join(os.homedir(), '.bridge');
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
    this.cloudflaredBinDir = path.join(this.bridgeHomeDir, 'bin');
    this.settings = { ...DEFAULT_SETTINGS };
    this.instances = new Map();
    this.cloudflaredBin = null;
    this.cloudflaredPromise = null;
    this.isShuttingDown = false;
    this.nextRevertReqId = 1;
    this.pendingReverts = new Map();
    this._ensureDirs();
    this._loadSettings();
    this._loadPersistedInstances();
  }

  _loadSettings() {
    if (!fs.existsSync(this.settingsFilePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.settingsFilePath, 'utf8'));
      this.settings = this._sanitizeSettings({ ...DEFAULT_SETTINGS, ...parsed });
    } catch (e) {}
  }

  _sanitizeSettings(raw) {
    return {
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
      minimizeToTray: Boolean(raw.minimizeToTray),
      enableBrowserTool: raw.enableBrowserTool !== false,
      browserAllowExternalUrls: Boolean(raw.browserAllowExternalUrls),
      screenshotResolution: ['480p', '720p', '1080p'].includes(raw.screenshotResolution)
        ? raw.screenshotResolution
        : DEFAULT_SETTINGS.screenshotResolution,
      externalMcps: sanitizeExternalMcps(raw.externalMcps || [])
    };
  }

  getSettings() {
    return { ...this.settings };
  }

  async testExternalMcp(config) {
    return await testExternalMcpConfig(config);
  }

  updateSettings(patch = {}, { applyModeToExisting = false } = {}) {
    this.settings = this._sanitizeSettings({ ...this.settings, ...patch });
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
      } catch (e) {}
    }
    this.emit('settings-updated', this.getSettings());
    return this.getSettings();
  }

  _ensureDirs() {
    fs.mkdirSync(this.bridgeHomeDir, { recursive: true });
    fs.mkdirSync(this.historyDirPath, { recursive: true });
    fs.mkdirSync(this.cloudflaredBinDir, { recursive: true });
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

    const config = {
      id: String(cfg.id),
      name: String(cfg.name || path.basename(cfg.projectDir) || 'VizBridge'),
      projectDir: primaryDir,
      folders,
      port: Number(cfg.port) || this.settings.basePort,
      authToken: String(cfg.authToken || generateAuthToken()),
      approvalMode: ['default', 'auto', 'review', 'turbo'].includes(cfg.approvalMode) ? cfg.approvalMode : 'default',
      tunnelProvider: cfg.tunnelProvider === 'tailscale' ? 'tailscale' : 'cloudflare',
      tailscaleHttpsPort: TAILSCALE_HTTPS_PORTS.includes(Number(cfg.tailscaleHttpsPort)) ? Number(cfg.tailscaleHttpsPort) : 0,
      tunnelMode: cfg.tunnelMode === 'named' ? 'named' : 'quick',
      tunnelToken: String(cfg.tunnelToken || ''),
      fixedPublicUrl: String(cfg.fixedPublicUrl || ''),
      lastPublicUrl: String(cfg.lastPublicUrl || ''),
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
      conversations: new Map(), // per-conversation step timelines
      commands: new Map(), // active/recent commands from server.js
      approvals: [], // pending approval requests
      errorMessage: '',
      tunnelActionUrl: ''
    };
  }

  _serializeInstance(inst) {
    const c = inst.config;
    const activeUrl = inst.publicUrl || c.lastPublicUrl || '';
    const mcpUrl = activeUrl ? `${activeUrl}/mcp?token=${c.authToken}` : '';
    const localMcpUrl = `http://127.0.0.1:${c.port}/mcp?token=${c.authToken}`;

    return {
      id: c.id,
      name: c.name,
      projectDir: c.projectDir,
      folders: Array.isArray(c.folders) ? c.folders : [c.projectDir],
      port: c.port,
      authToken: c.authToken,
      approvalMode: c.approvalMode,
      tunnelProvider: c.tunnelProvider,
      tailscaleHttpsPort: c.tailscaleHttpsPort,
      tunnelMode: c.tunnelMode,
      fixedPublicUrl: c.fixedPublicUrl,
      lastPublicUrl: c.lastPublicUrl,
      autoStart: c.autoStart,
      createdAt: c.createdAt,
      serverStatus: inst.serverStatus,
      tunnelStatus: inst.tunnelStatus,
      publicUrl: inst.publicUrl,
      mcpUrl,
      localMcpUrl,
      errorMessage: inst.errorMessage,
      tunnelActionUrl: inst.tunnelActionUrl || '',
      logs: inst.logs,
      liveFiles: Array.from(inst.changeLog.values()),
      history: inst.history,
      conversations: Array.from(inst.conversations.values()).sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0)),
      commands: Array.from(inst.commands.values()),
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

  async addInstance({ projectDir, name, approvalMode, autoStart = true } = {}) {
    if (!projectDir || !fs.existsSync(projectDir)) {
      throw new Error('Selected folder does not exist.');
    }
    const resolvedDir = path.resolve(projectDir);
    const reservedPorts = new Set(Array.from(this.instances.values()).map((i) => i.config.port));
    const port = await findFreePort(reservedPorts, this.settings.basePort);
    const existingNames = Array.from(this.instances.values()).map((i) => i.config.name);
    const instanceName = name && String(name).trim()
      ? String(name).trim()
      : sanitizeInstanceName(resolvedDir, existingNames);

    const inst = this._createRuntimeState({
      id: crypto.randomUUID(),
      name: instanceName,
      projectDir: resolvedDir,
      port,
      authToken: generateAuthToken(),
      approvalMode: approvalMode || this.settings.defaultApprovalMode,
      tunnelProvider: this.settings.defaultTunnelProvider || 'cloudflare',
      tunnelMode: 'quick',
      autoStart: true,
      createdAt: Date.now()
    });

    this.instances.set(inst.config.id, inst);
    this._savePersistedInstances();
    this._pushLog(inst, 'system', 'info', `Created instance "${inst.config.name}" for ${resolvedDir} on port ${port}`);
    this._emitState(inst.config.id);

    if (autoStart) {
      this.startInstance(inst.config.id, { isBootResume: false }).catch((err) => {
        this._pushLog(inst, 'system', 'error', `Failed to start: ${err.message}`);
      });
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
          BRIDGE_BROWSER_ENABLED: this.settings.enableBrowserTool ? '1' : '0',
          BRIDGE_BROWSER_ALLOW_EXTERNAL: this.settings.browserAllowExternalUrls ? '1' : '0',
          BRIDGE_SCREENSHOT_RESOLUTION: this.settings.screenshotResolution,
          BRIDGE_AUTO_CHECKPOINT_SEC: String(this.settings.autoCheckpointSec),
          BRIDGE_FOLDERS: JSON.stringify(inst.config.folders || [inst.config.projectDir]),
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
        try { child.send({ type: 'snapshot-request' }); } catch (e) {}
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
      inst.approvals.push({
        id: msg.id,
        action: String(msg.action || 'Action'),
        detail: String(msg.detail || ''),
        reason: String(msg.reason || ''),
        receivedAt: Date.now()
      });
      this._emitState(id);
    } else if (msg.type === 'approval-cancel') {
      inst.approvals = inst.approvals.filter((a) => a.id !== msg.id);
      this._emitState(id);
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
        }
        this._pushLog(inst, 'system', 'info', `Rolled back ${msg.revertedCount} step(s) in conversation "${conv ? conv.title : msg.conversationId}".`);
      } else {
        this._pushLog(inst, 'system', 'error', `Conversation rollback failed: ${msg.error || 'Unknown error'}`);
      }
      try { inst.serverProcess?.send({ type: 'snapshot-request' }); } catch (e) {}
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
        cmd.output = (cmd.output || '') + String(evt.chunk);
        if (cmd.output.length > 60000) {
          cmd.output = cmd.output.slice(-60000);
        }
        this._emitState(inst.config.id);
      }
    } else if (evt.kind === 'conversation-start' && evt.conversation) {
      const c = evt.conversation;
      if (!inst.conversations.has(c.id)) {
        inst.conversations.set(c.id, {
          id: c.id,
          title: c.title || c.id,
          folder: c.folder || inst.config.projectDir,
          createdAt: c.createdAt || now,
          updatedAt: c.updatedAt || now,
          steps: []
        });
        this._emitState(inst.config.id);
      }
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
          steps: []
        };
        inst.conversations.set(c.id, conv);
      }
      conv.title = c.title || conv.title;
      conv.folder = c.folder || conv.folder;
      conv.updatedAt = c.updatedAt || now;
      conv.steps.push(evt.step);
      this._emitState(inst.config.id);
    } else if (evt.kind === 'cmd-exit') {
      const cmd = inst.commands.get(String(evt.id));
      if (cmd) {
        cmd.status = evt.status || 'exited';
        cmd.code = evt.code ?? null;
        cmd.endTime = now;
        this._emitState(inst.config.id);
      }
    }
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

  async deleteInstance(id) {
    const inst = this.instances.get(id);
    if (!inst) return false;
    await this.stopInstance(id, { persistStopped: false });
    this.instances.delete(id);
    this._savePersistedInstances();
    try {
      const histFile = this._getHistoryFile(id);
      if (fs.existsSync(histFile)) fs.unlinkSync(histFile);
    } catch (e) {}
    this.emit('instance-deleted', id);
    return true;
  }

  answerApproval(id, approvalId, approved) {
    const inst = this.instances.get(id);
    if (!inst) return false;
    const idx = inst.approvals.findIndex((a) => a.id === approvalId);
    if (idx === -1) return false;
    const [req] = inst.approvals.splice(idx, 1);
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
    if (!inst.config.folders.some((f) => f.toLowerCase() === resolved.toLowerCase())) {
      inst.config.folders.push(resolved);
      this._savePersistedInstances();
      this._pushLog(inst, 'system', 'info', `Added workspace folder: ${resolved}`);
      try {
        inst.serverProcess?.send({
          type: 'update-folders',
          folders: inst.config.folders,
          activeFolder: inst.config.projectDir
        });
      } catch (e) {}
      this._emitState(id);
    }
    return this._serializeInstance(inst);
  }

  removeFolderFromInstance(id, folderPath) {
    const inst = this.instances.get(id);
    if (!inst) return null;
    if (inst.config.folders.length <= 1) {
      throw new Error('An instance must have at least one folder.');
    }
    const resolved = path.resolve(String(folderPath));
    inst.config.folders = inst.config.folders.filter((f) => f.toLowerCase() !== resolved.toLowerCase());
    if (inst.config.projectDir.toLowerCase() === resolved.toLowerCase()) {
      inst.config.projectDir = inst.config.folders[0];
    }
    this._savePersistedInstances();
    this._pushLog(inst, 'system', 'info', `Removed workspace folder: ${resolved}`);
    try {
      inst.serverProcess?.send({
        type: 'update-folders',
        folders: inst.config.folders,
        activeFolder: inst.config.projectDir
      });
    } catch (e) {}
    this._emitState(id);
    return this._serializeInstance(inst);
  }

  setActiveFolder(id, folderPath) {
    const inst = this.instances.get(id);
    if (!inst) return null;
    const resolved = path.resolve(String(folderPath));
    if (!inst.config.folders.some((f) => f.toLowerCase() === resolved.toLowerCase())) {
      inst.config.folders.push(resolved);
    }
    inst.config.projectDir = resolved;
    this._savePersistedInstances();
    this._pushLog(inst, 'system', 'info', `Active workspace folder set to: ${resolved}`);
    try {
      inst.serverProcess?.send({
        type: 'update-folders',
        folders: inst.config.folders,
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

  deleteConversation(id, conversationId) {
    const inst = this.instances.get(id);
    if (!inst) return false;
    const deleted = inst.conversations.delete(conversationId);
    if (deleted) this._emitState(id);
    return deleted;
  }

  stopCommand(id, cmdId) {
    const inst = this.instances.get(id);
    if (!inst || !inst.serverProcess) return false;
    const cmd = inst.commands.get(String(cmdId));
    try {
      inst.serverProcess.send({ type: 'job-stop', id: String(cmdId) });
      if (cmd) {
        this._pushLog(inst, 'system', 'warn', `Requested stop for command "${cmd.command}" (${cmdId})`);
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  async shutdown() {
    this.isShuttingDown = true;
    const stops = Array.from(this.instances.keys()).map((id) =>
      this.stopInstance(id, { persistStopped: false })
    );
    await Promise.allSettled(stops);
  }
}

module.exports = {
  InstanceManager,
  findFreePort,
  generateAuthToken
};

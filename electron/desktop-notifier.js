'use strict';

const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const DEFAULT_NOTIFIER_PORT = 3789;
const MAX_BODY_BYTES = 32 * 1024;
const EVENT_WAIT_TIMEOUT_MS = 28000;
const PINNED_RECORD_TTL_MS = 4 * 60 * 60 * 1000;

const VALID_PRESETS = ['marimba', 'cadence', 'kalimba', 'ripple', 'bowl'];
const LEGACY_PRESET_MAP = {
  antigravity: 'marimba',
  soft: 'marimba',
  resolve: 'cadence',
  pulse: 'kalimba',
  chime: 'bowl'
};

function sanitizePreset(raw, fallback = 'marimba') {
  const val = String(raw || '').trim().toLowerCase();
  const mapped = LEGACY_PRESET_MAP[val] || val;
  return VALID_PRESETS.includes(mapped) ? mapped : fallback;
}

function sanitizeKind(raw) {
  const val = String(raw || '').trim().toLowerCase();
  return ['approval', 'internal-approval', 'done', 'info'].includes(val) ? val : 'approval';
}

function sanitizeBrowserProcess(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'msedge' || val === 'edge') return 'msedge';
  if (val === 'brave') return 'brave';
  if (val === 'vivaldi') return 'vivaldi';
  if (val === 'opera') return 'opera';
  return 'chrome';
}

function focusBrowserWindowWin32({ browserProcess = 'chrome', tabTitle = '', platform = '' } = {}) {
  if (process.platform !== 'win32') return;
  const proc = sanitizeBrowserProcess(browserProcess);
  const psScript = `
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class VbWinFocus {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();

  public static bool FocusMatching(uint[] pids, string hint1, string hint2) {
    var pidSet = new HashSet<uint>(pids);
    IntPtr best = IntPtr.Zero;
    int bestScore = -1;
    string h1 = (hint1 ?? "").Trim().ToLowerInvariant();
    string h2 = (hint2 ?? "").Trim().ToLowerInvariant();

    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      if (!pidSet.Contains(pid)) return true;
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 1);
      GetWindowText(hWnd, sb, sb.Capacity);
      string title = sb.ToString();
      string tl = title.ToLowerInvariant();
      int score = 10;
      if (h1.Length >= 3 && tl.Contains(h1)) score += 100;
      if (h2.Length >= 3 && tl.Contains(h2)) score += 40;
      if (score > bestScore) {
        bestScore = score;
        best = hWnd;
      }
      return true;
    }, IntPtr.Zero);

    if (best == IntPtr.Zero) return false;

    AllowSetForegroundWindow(-1);
    if (IsIconic(best)) {
      ShowWindow(best, 9);
    }

    uint curTid = GetCurrentThreadId();
    IntPtr fg = GetForegroundWindow();
    uint fgPid;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    uint targetPid;
    uint targetTid = GetWindowThreadProcessId(best, out targetPid);

    if (fgTid != 0 && fgTid != curTid) AttachThreadInput(curTid, fgTid, true);
    if (targetTid != 0 && targetTid != curTid) AttachThreadInput(curTid, targetTid, true);

    BringWindowToTop(best);
    SetForegroundWindow(best);

    if (targetTid != 0 && targetTid != curTid) AttachThreadInput(curTid, targetTid, false);
    if (fgTid != 0 && fgTid != curTid) AttachThreadInput(curTid, fgTid, false);
    return true;
  }
}
"@
$names = @($env:VB_PROC, 'chrome', 'msedge', 'brave') | Select-Object -Unique
foreach ($n in $names) {
  if ([string]::IsNullOrWhiteSpace($n)) { continue }
  $procs = Get-Process -Name $n -ErrorAction SilentlyContinue
  if (-not $procs) { continue }
  [uint32[]]$pids = $procs | ForEach-Object { [uint32]$_.Id }
  if ([VbWinFocus]::FocusMatching($pids, $env:VB_HINT1, $env:VB_HINT2)) {
    break
  }
}
`;
  try {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      {
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          VB_PROC: proc,
          VB_HINT1: String(tabTitle || '').slice(0, 120),
          VB_HINT2: String(platform || '').slice(0, 48)
        }
      }
    );
    child.unref();
  } catch (_err) {}
}

function applyLoopbackCors(req, res) {
  const origin = req.headers.origin || '*';
  const reqHeaders = req.headers['access-control-request-headers'] || 'Content-Type';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', reqHeaders);
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Max-Age', '600');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(req, res, statusCode, payload) {
  applyLoopbackCors(req, res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_err) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function createDesktopNotifier({
  electron = null,
  getSettings = () => ({}),
  getBrandIcon = () => '',
  onInternalApprovalClick = () => {},
  port = DEFAULT_NOTIFIER_PORT,
  toastHtmlPath = path.join(__dirname, '..', 'ui', 'toast.html'),
  toastPreloadPath = path.join(__dirname, 'toast-preload.js')
} = {}) {
  let server = null;
  let activePort = null;
  let toastWindow = null;
  let toastReady = false;
  let pendingQueue = [];
  let ipcBound = false;

  // Map<id, { kind, instanceId, approvalId, onClick, settled, result, waiters: Set<fn>, cleanupTimer }>
  const toastRecords = new Map();
  // Map<approvalKey, toastId> for auto-dismissing answered internal approvals
  const approvalToastMap = new Map();

  function resolveThemeMode() {
    const s = getSettings() || {};
    if (s.theme === 'light') return 'light';
    if (s.theme === 'dark') return 'dark';
    if (electron && electron.nativeTheme) {
      return electron.nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
    }
    return 'dark';
  }

  function positionToastWindow(heightPx) {
    if (!toastWindow || toastWindow.isDestroyed() || !electron || !electron.screen) return;
    const h = Math.max(0, Math.min(560, Math.ceil(Number(heightPx) || 0)));
    if (h <= 0) {
      try { toastWindow.blur(); } catch (_err) {}
      toastWindow.hide();
      return;
    }
    const display = electron.screen.getPrimaryDisplay();
    const wa = display ? display.workArea : { x: 0, y: 0, width: 1280, height: 720 };
    const width = 400;
    const x = Math.round(wa.x + wa.width - width - 10);
    const y = Math.round(wa.y + wa.height - h - 10);
    toastWindow.setBounds({ x, y, width, height: h }, false);
    if (!toastWindow.isVisible()) {
      toastWindow.showInactive();
    }
    try {
      toastWindow.setIgnoreMouseEvents(false);
      toastWindow.setAlwaysOnTop(true, 'pop-up-menu');
      if (typeof toastWindow.moveTop === 'function') {
        toastWindow.moveTop();
      }
    } catch (_err) {}
  }

  function bindIpcOnce() {
    if (ipcBound || !electron || !electron.ipcMain) return;
    ipcBound = true;

    electron.ipcMain.on('toast:clicked', (_event, id) => {
      handleToastClicked(String(id || ''));
    });

    electron.ipcMain.on('toast:closed', (_event, payload) => {
      const id = payload && payload.id ? String(payload.id) : '';
      const reason = (payload && payload.reason) || 'dismissed';
      if (reason === 'dismissed' && toastWindow && !toastWindow.isDestroyed()) {
        try { toastWindow.blur(); } catch (_err) {}
      }
      settleToastRecord(id, { clicked: false, reason });
    });

    electron.ipcMain.on('toast:resize', (_event, height) => {
      positionToastWindow(height);
    });
  }

  function ensureToastWindow() {
    if (!electron || !electron.BrowserWindow) return null;
    bindIpcOnce();
    if (toastWindow && !toastWindow.isDestroyed()) return toastWindow;

    toastReady = false;
    toastWindow = new electron.BrowserWindow({
      width: 400,
      height: 150,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      focusable: true,
      alwaysOnTop: true,
      hasShadow: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: toastPreloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false
      }
    });

    try {
      toastWindow.setIgnoreMouseEvents(false);
      toastWindow.setAlwaysOnTop(true, 'pop-up-menu');
      if (typeof toastWindow.setVisibleOnAllWorkspaces === 'function') {
        toastWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }
    } catch (_err) {}

    toastWindow.loadFile(toastHtmlPath);

    toastWindow.webContents.once('did-finish-load', () => {
      toastReady = true;
      syncTheme();
      const queued = pendingQueue.splice(0, pendingQueue.length);
      for (const item of queued) {
        if (toastWindow && !toastWindow.isDestroyed()) {
          toastWindow.webContents.send('toast:show', item);
        }
      }
    });

    toastWindow.on('closed', () => {
      toastWindow = null;
      toastReady = false;
    });

    return toastWindow;
  }

  function syncTheme() {
    if (toastWindow && !toastWindow.isDestroyed() && toastReady) {
      toastWindow.webContents.send('toast:theme', resolveThemeMode());
    }
  }

  function settleToastRecord(id, result) {
    const rec = toastRecords.get(id);
    if (!rec || rec.settled) return;
    rec.settled = true;
    rec.result = result;
    if (rec.approvalKey && approvalToastMap.get(rec.approvalKey) === id) {
      approvalToastMap.delete(rec.approvalKey);
    }
    for (const waiter of rec.waiters) {
      try { waiter(result); } catch (_err) {}
    }
    rec.waiters.clear();
    if (rec.cleanupTimer) clearTimeout(rec.cleanupTimer);
    rec.cleanupTimer = setTimeout(() => {
      toastRecords.delete(id);
    }, 15000);
  }

  function handleToastClicked(id) {
    const rec = toastRecords.get(id);
    if (!rec) return;
    if (toastWindow && !toastWindow.isDestroyed()) {
      try { toastWindow.blur(); } catch (_err) {}
    }
    settleToastRecord(id, { clicked: true, reason: 'clicked' });
    if (typeof rec.onClick === 'function') {
      try { rec.onClick(rec); } catch (_err) {}
    } else if (rec.kind === 'internal-approval' && rec.instanceId) {
      try {
        onInternalApprovalClick({ instanceId: rec.instanceId, approvalId: rec.approvalId });
      } catch (_err) {}
    } else if (electron && process.platform === 'win32' && rec.hasTabTarget) {
      // Give Chrome ~95ms to receive { clicked: true } and activate the target tab,
      // then lift the minimized/background browser window cleanly via Win32 foreground handoff.
      const focusTimer = setTimeout(() => {
        focusBrowserWindowWin32({
          browserProcess: rec.browserProcess,
          tabTitle: rec.tabTitle,
          platform: rec.platform
        });
      }, 95);
      if (typeof focusTimer.unref === 'function') focusTimer.unref();
    }
  }

  function dismiss(id) {
    if (!id) return false;
    const rec = toastRecords.get(id);
    if (toastWindow && !toastWindow.isDestroyed() && toastReady) {
      toastWindow.webContents.send('toast:dismiss', id);
    }
    if (rec) {
      settleToastRecord(id, { clicked: false, reason: 'dismissed' });
      return true;
    }
    return false;
  }

  function dismissApproval(instanceId, approvalId) {
    const key = `${instanceId}:${approvalId}`;
    const toastId = approvalToastMap.get(key);
    if (toastId) {
      approvalToastMap.delete(key);
      return dismiss(toastId);
    }
    return false;
  }

  function notify(opts = {}) {
    const settings = getSettings() || {};
    const force = Boolean(opts.force);

    if (!force && settings.desktopNotificationsEnabled === false) {
      return { ok: false, skipped: 'disabled' };
    }

    const id = `vb-toast-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const kind = sanitizeKind(opts.kind);
    const playSound = opts.soundEnabled !== undefined
      ? Boolean(opts.soundEnabled) && (force || settings.desktopNotificationSound !== false)
      : (force ? true : settings.desktopNotificationSound !== false);

    const defaultPreset = kind === 'done'
      ? sanitizePreset(settings.desktopNotificationDonePreset, 'cadence')
      : sanitizePreset(settings.desktopNotificationPreset, 'marimba');
    const soundPreset = sanitizePreset(opts.soundPreset || defaultPreset, defaultPreset);
    const volume = Math.min(100, Math.max(10, Number(
      opts.volume !== undefined ? opts.volume : (settings.desktopNotificationVolume ?? 65)
    ) || 65));

    const durationMs = Math.max(3000, Math.min(30000, Number(opts.durationMs) || (kind === 'done' ? 7500 : 12000)));
    const pinOnTimeout = opts.pinOnTimeout !== false;
    const brandTitle = settings.brandTitle || 'VizBridge';

    const payload = {
      id,
      kind,
      platform: String(opts.platform || brandTitle).slice(0, 32),
      badge: String(opts.badge || opts.platform || brandTitle).slice(0, 24),
      title: String(opts.title || 'Approval Needed').slice(0, 90),
      message: String(opts.message || '').slice(0, 260),
      ctaText: String(opts.ctaText || (kind === 'internal-approval' ? 'Click to review in VizBridge' : 'Click to jump to tab')).slice(0, 60),
      brandTitle,
      icon: getBrandIcon() || '',
      playSound,
      soundPreset,
      volume,
      durationMs,
      pinOnTimeout
    };

    const approvalKey = opts.instanceId && opts.approvalId ? `${opts.instanceId}:${opts.approvalId}` : '';
    const ttlMs = pinOnTimeout ? PINNED_RECORD_TTL_MS : (durationMs + 6000);
    const cleanupTimer = setTimeout(() => {
      settleToastRecord(id, { clicked: false, reason: 'expired' });
    }, ttlMs);
    if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

    const record = {
      id,
      kind,
      platform: payload.platform,
      tabTitle: String(opts.tabTitle || '').slice(0, 120),
      browserProcess: sanitizeBrowserProcess(opts.browserProcess),
      hasTabTarget: Boolean(opts.hasTabTarget),
      instanceId: opts.instanceId || '',
      approvalId: opts.approvalId || '',
      approvalKey,
      onClick: opts.onClick || null,
      settled: false,
      result: null,
      waiters: new Set(),
      cleanupTimer
    };
    toastRecords.set(id, record);
    if (approvalKey) {
      approvalToastMap.set(approvalKey, id);
    }

    const win = ensureToastWindow();
    if (win) {
      if (toastReady && !win.isDestroyed()) {
        syncTheme();
        win.webContents.send('toast:show', payload);
      } else {
        pendingQueue.push(payload);
      }
    }

    return { ok: true, id, port: activePort, payload };
  }

  function waitForToastEvent(id, timeoutMs = EVENT_WAIT_TIMEOUT_MS) {
    return new Promise((resolve) => {
      const rec = toastRecords.get(id);
      if (!rec) {
        resolve({ ok: true, id, clicked: false, reason: 'not-found' });
        return;
      }
      if (rec.settled) {
        resolve({ ok: true, id, ...(rec.result || { clicked: false }) });
        return;
      }

      let done = false;
      const finish = (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        rec.waiters.delete(finish);
        resolve({ ok: true, id, ...(res || { clicked: false }) });
      };

      const timer = setTimeout(() => {
        finish({ clicked: false, reason: 'timeout' });
      }, timeoutMs);

      rec.waiters.add(finish);
    });
  }

  async function handleHttpRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (method === 'OPTIONS') {
      applyLoopbackCors(req, res);
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/health') {
      const s = getSettings() || {};
      sendJson(req, res, 200, {
        ok: true,
        app: s.brandTitle || 'VizBridge',
        port: activePort,
        enabled: s.desktopNotificationsEnabled !== false,
        soundEnabled: s.desktopNotificationSound !== false,
        preset: sanitizePreset(s.desktopNotificationPreset, 'marimba'),
        donePreset: sanitizePreset(s.desktopNotificationDonePreset, 'cadence'),
        volume: Number(s.desktopNotificationVolume ?? 65)
      });
      return;
    }

    if (method === 'POST' && pathname === '/notify') {
      try {
        const body = await readJsonBody(req);
        const result = notify({
          kind: body.kind || 'approval',
          platform: body.platform || 'AI Chat',
          badge: body.badge || body.platform || 'AI Chat',
          title: body.title || 'Approval Needed',
          message: body.message || '',
          ctaText: body.ctaText || 'Click to jump to tab',
          soundPreset: body.soundPreset,
          soundEnabled: body.soundEnabled,
          volume: body.volume !== undefined ? (body.volume <= 1 ? Math.round(body.volume * 100) : body.volume) : undefined,
          durationMs: body.durationMs,
          pinOnTimeout: body.pinOnTimeout,
          hasTabTarget: Boolean(body.hasTabTarget),
          browserProcess: body.browserProcess,
          tabTitle: body.tabTitle,
          force: Boolean(body.force)
        });
        sendJson(req, res, 200, result);
      } catch (err) {
        sendJson(req, res, 400, { ok: false, error: err && err.message ? err.message : 'Bad request' });
      }
      return;
    }

    if (method === 'GET' && pathname.startsWith('/events/')) {
      const id = decodeURIComponent(pathname.slice('/events/'.length));
      const result = await waitForToastEvent(id);
      if (!res.writableEnded) {
        sendJson(req, res, 200, result);
      }
      return;
    }

    if (method === 'POST' && pathname.startsWith('/dismiss/')) {
      const id = decodeURIComponent(pathname.slice('/dismiss/'.length));
      const dismissed = dismiss(id);
      sendJson(req, res, 200, { ok: true, id, dismissed });
      return;
    }

    sendJson(req, res, 404, { ok: false, error: 'Not found' });
  }

  function start(targetPort = port) {
    return new Promise((resolve) => {
      if (server) {
        resolve({ ok: true, port: activePort });
        return;
      }

      const srv = http.createServer((req, res) => {
        handleHttpRequest(req, res).catch(() => {
          if (!res.headersSent) {
            sendJson(req, res, 500, { ok: false, error: 'Internal server error' });
          }
        });
      });

      const listenPort = Number(targetPort) || 0;
      srv.once('error', (err) => {
        if (err && err.code === 'EADDRINUSE' && listenPort !== 0) {
          // Fallback to ephemeral loopback port if 3789 is occupied
          srv.listen(0, '127.0.0.1');
        } else {
          resolve({ ok: false, error: err && err.message ? err.message : 'Failed to start notifier server' });
        }
      });

      srv.once('listening', () => {
        server = srv;
        const addr = srv.address();
        activePort = addr && typeof addr === 'object' ? addr.port : listenPort;
        resolve({ ok: true, port: activePort });
      });

      srv.listen(listenPort, '127.0.0.1');
    });
  }

  function getStatus() {
    const s = getSettings() || {};
    return {
      running: Boolean(server && activePort),
      port: activePort || port,
      url: activePort ? `http://127.0.0.1:${activePort}` : null,
      enabled: s.desktopNotificationsEnabled !== false,
      soundEnabled: s.desktopNotificationSound !== false,
      preset: sanitizePreset(s.desktopNotificationPreset, 'marimba'),
      donePreset: sanitizePreset(s.desktopNotificationDonePreset, 'cadence'),
      volume: Number(s.desktopNotificationVolume ?? 65),
      notifyInternalApprovals: s.notifyInternalApprovals !== false
    };
  }

  async function destroy() {
    for (const [id, rec] of toastRecords.entries()) {
      settleToastRecord(id, { clicked: false, reason: 'shutdown' });
      if (rec.cleanupTimer) clearTimeout(rec.cleanupTimer);
    }
    toastRecords.clear();
    approvalToastMap.clear();

    if (toastWindow && !toastWindow.isDestroyed()) {
      try { toastWindow.destroy(); } catch (_err) {}
    }
    toastWindow = null;
    toastReady = false;

    if (server) {
      const closing = server;
      server = null;
      activePort = null;
      await new Promise((resolve) => closing.close(() => resolve()));
    }
  }

  return {
    start,
    notify,
    dismiss,
    dismissApproval,
    syncTheme,
    getStatus,
    destroy,
    _triggerClickForTest: handleToastClicked
  };
}

module.exports = {
  DEFAULT_NOTIFIER_PORT,
  createDesktopNotifier,
  sanitizePreset,
  sanitizeKind
};

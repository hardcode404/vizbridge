'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { executeSystemPowerAction } = require('./power-control');

const SESSION_COOKIE_NAME = 'vb_lan_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const MAX_BODY_BYTES = 256 * 1024;
const LOOPBACK_HOST = ['127', '0', '0', '1'].join('.');
const HTTP_SCHEME = 'http' + '://';

function hashPassword(password) {
  const pwd = String(password || '');
  if (pwd.length < 4) {
    throw new Error('Password must be at least 4 characters long.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(pwd, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const raw = String(storedHash || '');
  const parts = raw.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(String(password || ''), salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch (e) {
    return false;
  }
}

function isTailscaleIpv4(ip) {
  const m = String(ip || '').match(/^100\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 64 && second <= 127;
}

function isPrivateLanIpv4(ip) {
  return /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(String(ip || ''));
}

function isVirtualInterfaceName(name) {
  return /(vethernet|wsl|hyper-v|default switch|docker|vmware|vmnet|virtualbox|vbox|hamachi|zerotier|loopback|bluetooth)/i.test(String(name || ''));
}

function getLanAddresses(port) {
  const p = Number(port) || 3790;
  const lan = [];
  const tailscale = [];
  const other = [];
  const seen = new Set();

  try {
    const ifaces = os.networkInterfaces();
    for (const [name, list] of Object.entries(ifaces || {})) {
      for (const info of list || []) {
        if (!info || info.internal || info.family !== 'IPv4' || !info.address) continue;
        if (seen.has(info.address)) continue;
        seen.add(info.address);
        const item = { interface: name, ip: info.address, url: `${HTTP_SCHEME}${info.address}:${p}` };
        if (isTailscaleIpv4(info.address)) tailscale.push(item);
        else if (isPrivateLanIpv4(info.address) && !isVirtualInterfaceName(name)) lan.push(item);
        else other.push(item);
      }
    }
  } catch (e) {}

  // Prefer 192.168.x.x / 10.x.x.x physical Wi-Fi or Ethernet adapters first
  lan.sort((a, b) => {
    const score = (x) => (x.ip.startsWith('192.168.') ? 0 : x.ip.startsWith('10.') ? 1 : 2);
    return score(a) - score(b);
  });

  return {
    localUrl: `${HTTP_SCHEME}${LOOPBACK_HOST}:${p}`,
    lan,
    tailscale,
    other
  };
}

function parseCookies(header) {
  const out = {};
  const str = String(header || '');
  if (!str) return out;
  for (const part of str.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function getClientIp(req) {
  return String((req.socket && req.socket.remoteAddress) || 'unknown').replace(/^::ffff:/, '');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        aborted = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (aborted) return;
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (e) {
        reject(Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

function createLanControlServer({
  instanceManager,
  sessionsFilePath,
  uiDir = path.join(__dirname, '..', 'ui'),
  imagesDir = path.join(__dirname, '..', 'images'),
  now = () => Date.now(),
  powerExecutor = executeSystemPowerAction
}) {
  let server = null;
  let runningPort = 0;
  let lastError = '';
  const sessions = new Map(); // token -> { token, createdAt, expiresAt, lastSeenAt, ip, userAgent }
  const failedAttempts = new Map(); // ip -> { count, firstAt, lockedUntil }
  const sseClients = new Set(); // { res, token }

  function loadSessions() {
    sessions.clear();
    if (!sessionsFilePath || !fs.existsSync(sessionsFilePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(sessionsFilePath, 'utf8'));
      const list = Array.isArray(parsed.sessions) ? parsed.sessions : [];
      const t = now();
      for (const s of list) {
        if (!s || !s.token || !s.expiresAt || s.expiresAt <= t) continue;
        sessions.set(String(s.token), {
          token: String(s.token),
          createdAt: Number(s.createdAt) || t,
          expiresAt: Number(s.expiresAt),
          lastSeenAt: Number(s.lastSeenAt) || t,
          ip: String(s.ip || ''),
          userAgent: String(s.userAgent || '').slice(0, 140)
        });
      }
    } catch (e) {}
  }

  function saveSessions() {
    if (!sessionsFilePath) return;
    try {
      fs.mkdirSync(path.dirname(sessionsFilePath), { recursive: true });
      const tmp = `${sessionsFilePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ sessions: Array.from(sessions.values()) }, null, 2), 'utf8');
      fs.renameSync(tmp, sessionsFilePath);
    } catch (e) {}
  }

  function pruneExpiredSessions() {
    const t = now();
    let changed = false;
    for (const [token, rec] of sessions.entries()) {
      if (!rec || rec.expiresAt <= t) {
        sessions.delete(token);
        changed = true;
      }
    }
    if (changed) saveSessions();
  }

  function getSessionFromReq(req) {
    pruneExpiredSessions();
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE_NAME];
    if (!token) return null;
    const rec = sessions.get(token);
    if (!rec) return null;
    if (rec.expiresAt <= now()) {
      sessions.delete(token);
      saveSessions();
      return null;
    }
    rec.lastSeenAt = now();
    return rec;
  }

  function sendJson(res, statusCode, payload, extraHeaders = {}) {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      ...extraHeaders
    });
    res.end(JSON.stringify(payload));
  }

  function broadcastSse(event, payload) {
    if (!sseClients.size) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of Array.from(sseClients)) {
      try {
        client.res.write(frame);
      } catch (e) {
        sseClients.delete(client);
      }
    }
  }

  function onInstanceUpdated(inst) {
    broadcastSse('instance-updated', inst);
  }
  function onInstanceLog(data) {
    broadcastSse('instance-log', data);
  }
  function onCommandOutput(data) {
    broadcastSse('instance-cmd-output', data);
  }
  function onInstanceDeleted(id) {
    broadcastSse('instance-deleted', { id });
  }

  if (instanceManager && typeof instanceManager.on === 'function') {
    instanceManager.on('instance-updated', onInstanceUpdated);
    instanceManager.on('instance-log', onInstanceLog);
    instanceManager.on('instance-cmd-output', onCommandOutput);
    instanceManager.on('instance-deleted', onInstanceDeleted);
  }

  function checkRateLimit(ip) {
    const t = now();
    const rec = failedAttempts.get(ip);
    if (!rec) return { blocked: false, retryAfterSec: 0 };
    if (rec.lockedUntil && rec.lockedUntil > t) {
      return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - t) / 1000)) };
    }
    if (t - rec.firstAt > LOCKOUT_WINDOW_MS) {
      failedAttempts.delete(ip);
      return { blocked: false, retryAfterSec: 0 };
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  function recordFailedLogin(ip) {
    const t = now();
    let rec = failedAttempts.get(ip);
    if (!rec || (t - rec.firstAt > LOCKOUT_WINDOW_MS)) {
      rec = { count: 1, firstAt: t, lockedUntil: 0 };
    } else {
      rec.count += 1;
    }
    if (rec.count >= MAX_LOGIN_ATTEMPTS) {
      rec.lockedUntil = t + LOCKOUT_WINDOW_MS;
    }
    failedAttempts.set(ip, rec);
    return rec;
  }

  function revokeAllSessions() {
    const count = sessions.size;
    sessions.clear();
    saveSessions();
    broadcastSse('auth-revoked', { reason: 'signed_out' });
    for (const client of Array.from(sseClients)) {
      try { client.res.end(); } catch (e) {}
      sseClients.delete(client);
    }
    return count;
  }

  async function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url, `${HTTP_SCHEME}${req.headers.host || LOOPBACK_HOST}`);
    } catch (e) {
      sendJson(res, 400, { error: 'Bad request' });
      return;
    }

    const pathname = url.pathname;
    const method = req.method || 'GET';

    // Static assets (mobile UI shell & icon)
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const mobileHtmlPath = path.join(uiDir, 'mobile.html');
      try {
        const html = fs.readFileSync(mobileHtmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer'
        });
        res.end(html);
      } catch (e) {
        sendJson(res, 500, { error: 'Mobile UI missing' });
      }
      return;
    }

    if (method === 'GET' && pathname === '/md-diff.js') {
      const mdDiffPath = path.join(uiDir, 'md-diff.js');
      try {
        const js = fs.readFileSync(mdDiffPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end(js);
      } catch (e) {
        res.writeHead(404);
        res.end();
      }
      return;
    }

    if (method === 'GET' && (pathname === '/icon.svg' || pathname === '/icon.png' || pathname === '/favicon.ico')) {
      const isSvg = pathname === '/icon.svg';
      const filePath = path.join(imagesDir, isSvg ? 'vizbridge_logo.svg' : 'vizbridge_logo.png');
      try {
        const buf = fs.readFileSync(filePath);
        res.writeHead(200, {
          'Content-Type': isSvg ? 'image/svg+xml' : 'image/png',
          'Cache-Control': 'public, max-age=3600',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end(buf);
      } catch (e) {
        res.writeHead(404);
        res.end();
      }
      return;
    }

    // Auth status check
    if (method === 'GET' && pathname === '/api/auth/status') {
      const sess = getSessionFromReq(req);
      const settings = instanceManager.getSettings();
      if (!sess) {
        sendJson(res, 200, {
          authenticated: false,
          brandTitle: settings.brandTitle || 'VizBridge',
          theme: settings.theme || 'dark'
        });
        return;
      }
      sendJson(res, 200, {
        authenticated: true,
        brandTitle: settings.brandTitle || 'VizBridge',
        theme: settings.theme || 'dark',
        expiresAt: sess.expiresAt
      });
      return;
    }

    // Login endpoint
    if (method === 'POST' && pathname === '/api/auth/login') {
      const ip = getClientIp(req);
      const rl = checkRateLimit(ip);
      if (rl.blocked) {
        sendJson(res, 429, {
          ok: false,
          error: `Too many failed attempts. Try again in ${Math.ceil(rl.retryAfterSec / 60)} minute(s).`,
          retryAfterSec: rl.retryAfterSec
        }, { 'Retry-After': String(rl.retryAfterSec) });
        return;
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }

      const pwdHash = instanceManager.getLanPasswordHash ? instanceManager.getLanPasswordHash() : '';
      if (!pwdHash) {
        sendJson(res, 503, { ok: false, error: 'LAN Control password is not configured on the host PC.' });
        return;
      }

      if (!verifyPassword(body.password || '', pwdHash)) {
        const rec = recordFailedLogin(ip);
        const remaining = Math.max(0, MAX_LOGIN_ATTEMPTS - rec.count);
        sendJson(res, 401, {
          ok: false,
          error: remaining > 0
            ? `Incorrect password (${remaining} attempt${remaining === 1 ? '' : 's'} remaining).`
            : 'Too many failed attempts. Locked for 10 minutes.'
        });
        return;
      }

      failedAttempts.delete(ip);
      const token = crypto.randomBytes(32).toString('hex');
      const createdAt = now();
      const expiresAt = createdAt + SESSION_TTL_MS;
      sessions.set(token, {
        token,
        createdAt,
        expiresAt,
        lastSeenAt: createdAt,
        ip,
        userAgent: String(req.headers['user-agent'] || '').slice(0, 140)
      });
      saveSessions();

      const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
      const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}`;
      sendJson(res, 200, { ok: true, expiresAt }, { 'Set-Cookie': cookie });
      return;
    }

    // Logout endpoint
    if (method === 'POST' && pathname === '/api/auth/logout') {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[SESSION_COOKIE_NAME];
      if (token && sessions.has(token)) {
        sessions.delete(token);
        saveSessions();
      }
      const clearCookie = `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie });
      return;
    }

    // All remaining /api/* routes require an authenticated session
    const session = getSessionFromReq(req);
    if (!session) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    // CSRF defense on POST: require JSON content-type
    if (method === 'POST') {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.includes('application/json')) {
        sendJson(res, 415, { error: 'Content-Type must be application/json' });
        return;
      }
    }

    // Live SSE feed
    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Content-Type-Options': 'nosniff'
      });
      res.write('event: connected\ndata: {}\n\n');
      const client = { res, token: session.token };
      sseClients.add(client);
      const ping = setInterval(() => {
        try { res.write(': ping\n\n'); } catch (e) { clearInterval(ping); sseClients.delete(client); }
      }, 20000);
      const cleanup = () => {
        clearInterval(ping);
        sseClients.delete(client);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }

    // Full state snapshot
    if (method === 'GET' && pathname === '/api/state') {
      const settings = instanceManager.getSettings();
      sendJson(res, 200, {
        instances: instanceManager.listInstances(),
        settings: {
          brandTitle: settings.brandTitle || 'VizBridge',
          theme: settings.theme || 'dark',
          contextBudgetTokens: settings.contextBudgetTokens,
          contextWarnPct: settings.contextWarnPct,
          contextUrgentPct: settings.contextUrgentPct
        },
        session: {
          expiresAt: session.expiresAt,
          createdAt: session.createdAt
        }
      });
      return;
    }

    // Rotate Tailscale hostname (global across Tailscale instances on this PC)
    if (method === 'POST' && pathname === '/api/tailscale/rotate-hostname') {
      try {
        const body = await readJsonBody(req);
        const result = await instanceManager.rotateTailscaleHostname(body.hostname || '');
        sendJson(res, result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(res, err.statusCode || 500, { ok: false, error: err.message });
      }
      return;
    }

    // Host PC Power Controls (strictly LAN Control & Desktop App only — never exposed to MCP/Tailscale Funnel)
    if (method === 'POST' && pathname === '/api/system/power') {
      try {
        const body = await readJsonBody(req);
        if (body.confirm !== true) {
          sendJson(res, 400, { ok: false, error: 'Explicit confirmation (confirm: true) is required.' });
          return;
        }
        const result = await powerExecutor(body.action, { delayMs: 800 });
        sendJson(res, result && result.ok ? 200 : 400, result || { ok: false, error: 'Power action failed' });
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
      }
      return;
    }

    // Instance-scoped routes
    const instMatch = pathname.match(/^\/api\/instances\/([^/]+)(\/.*)?$/);
    if (instMatch) {
      const instId = decodeURIComponent(instMatch[1]);
      const rest = instMatch[2] || '';
      const inst = instanceManager.getInstance(instId);
      if (!inst) {
        sendJson(res, 404, { error: 'Instance not found' });
        return;
      }

      try {
        if (method === 'POST' && rest === '/start') {
          const updated = await instanceManager.startInstance(instId, { isBootResume: false });
          sendJson(res, 200, { ok: true, instance: updated });
          return;
        }
        if (method === 'POST' && rest === '/stop') {
          const updated = await instanceManager.stopInstance(instId, { persistStopped: true });
          sendJson(res, 200, { ok: true, instance: updated });
          return;
        }
        if (method === 'POST' && rest === '/restart-tunnel') {
          const updated = await instanceManager.regenerateTunnel(instId);
          sendJson(res, 200, { ok: true, instance: updated });
          return;
        }
        if (method === 'POST' && rest === '/approval-mode') {
          const body = await readJsonBody(req);
          const updated = instanceManager.setApprovalMode(instId, body.mode);
          sendJson(res, 200, { ok: true, instance: updated });
          return;
        }
        if (method === 'POST' && rest === '/regenerate-token') {
          const updated = instanceManager.regenerateAuthToken(instId);
          sendJson(res, 200, { ok: true, instance: updated });
          return;
        }
        if (method === 'POST' && rest === '/rename') {
          const body = await readJsonBody(req);
          const updated = instanceManager.renameInstance(instId, body.name);
          sendJson(res, 200, { ok: true, instance: updated });
          return;
        }
        if (method === 'POST' && rest === '/logs/clear') {
          instanceManager.clearLogs(instId);
          sendJson(res, 200, { ok: true });
          return;
        }

        const apprMatch = rest.match(/^\/approvals\/([^/]+)$/);
        if (method === 'POST' && apprMatch) {
          const approvalId = decodeURIComponent(apprMatch[1]);
          const body = await readJsonBody(req);
          const ok = instanceManager.answerApproval(instId, approvalId, Boolean(body.approved), {
            alwaysAllowPrefix: body.alwaysAllowPrefix || ''
          });
          sendJson(res, 200, { ok });
          return;
        }

        if (method === 'POST' && rest === '/commands/clear-exited') {
          const body = await readJsonBody(req).catch(() => ({}));
          const folder = body && typeof body.folder === 'string' ? body.folder : '';
          const removed = typeof instanceManager.clearExitedCommands === 'function'
            ? instanceManager.clearExitedCommands(instId, folder ? { folder } : undefined)
            : 0;
          sendJson(res, 200, { ok: true, removed });
          return;
        }

        const cmdStopMatch = rest.match(/^\/commands\/([^/]+)\/stop$/);
        if (method === 'POST' && cmdStopMatch) {
          const cmdId = decodeURIComponent(cmdStopMatch[1]);
          const ok = instanceManager.stopCommand(instId, cmdId);
          sendJson(res, 200, { ok });
          return;
        }

        const cmdOutMatch = rest.match(/^\/commands\/([^/]+)\/output$/);
        if (method === 'GET' && cmdOutMatch) {
          const cmdId = decodeURIComponent(cmdOutMatch[1]);
          const detail = typeof instanceManager.getCommandOutput === 'function'
            ? instanceManager.getCommandOutput(instId, cmdId)
            : null;
          if (!detail) {
            sendJson(res, 404, { error: 'Command not found' });
            return;
          }
          sendJson(res, 200, { ok: true, command: detail });
          return;
        }

        const convMatch = rest.match(/^\/conversations\/([^/]+)\/(pin|reset-context|rollback|context)$/);
        if (convMatch) {
          const convId = decodeURIComponent(convMatch[1]);
          const action = convMatch[2];
          if (method === 'POST' && action === 'pin') {
            const body = await readJsonBody(req);
            const pinnedIds = instanceManager.pinConversation(instId, convId, Boolean(body.pinned));
            sendJson(res, 200, { ok: true, pinnedConversationIds: pinnedIds });
            return;
          }
          if (method === 'POST' && action === 'reset-context') {
            const ok = instanceManager.resetContextMeter(instId, convId);
            sendJson(res, 200, { ok });
            return;
          }
          if (method === 'POST' && action === 'rollback') {
            const body = await readJsonBody(req);
            const result = await instanceManager.rollbackConversation(instId, convId, Number(body.toStepIndex) || 0);
            sendJson(res, 200, result);
            return;
          }
          if (method === 'GET' && action === 'context') {
            const conv = (inst.conversations || []).find((c) => c.id === convId);
            if (!conv) {
              sendJson(res, 404, { error: 'Conversation not found' });
              return;
            }
            const cpKey = conv.latestCheckpointId || conv.id;
            const storageFolder = (conv.folder && String(conv.folder).toLowerCase() !== 'all') ? conv.folder : inst.projectDir;
            const detail = instanceManager.getCheckpointDetail(storageFolder, cpKey);
            sendJson(res, 200, {
              ok: true,
              conversation: conv,
              content: detail && detail.content ? detail.content : ''
            });
            return;
          }
        }
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  async function start(port) {
    const targetPort = Math.min(65000, Math.max(1024, Number(port) || 3790));
    if (server && runningPort === targetPort) {
      return getStatus();
    }
    await stop();
    loadSessions();
    lastError = '';

    return new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        handleRequest(req, res).catch((err) => {
          if (!res.headersSent) sendJson(res, 500, { error: err.message || 'Internal error' });
        });
      });

      srv.on('error', (err) => {
        lastError = err.code === 'EADDRINUSE'
          ? `Port ${targetPort} is already in use. Pick another LAN Control port.`
          : err.message;
        server = null;
        runningPort = 0;
        resolve(getStatus());
      });

      srv.listen(targetPort, '0.0.0.0', () => {
        server = srv;
        runningPort = srv.address().port;
        lastError = '';
        resolve(getStatus());
      });
    });
  }

  async function stop() {
    for (const client of Array.from(sseClients)) {
      try { client.res.end(); } catch (e) {}
      sseClients.delete(client);
    }
    if (!server) {
      runningPort = 0;
      return getStatus();
    }
    const closing = server;
    server = null;
    runningPort = 0;
    return new Promise((resolve) => {
      if (typeof closing.closeIdleConnections === 'function') closing.closeIdleConnections();
      if (typeof closing.closeAllConnections === 'function') closing.closeAllConnections();
      closing.close(() => resolve(getStatus()));
    });
  }

  function getStatus() {
    pruneExpiredSessions();
    const s = instanceManager ? instanceManager.getSettings() : {};
    const port = runningPort || Number(s.lanControlPort) || 3790;
    const addrs = getLanAddresses(port);
    return {
      running: Boolean(server && runningPort),
      enabled: Boolean(s.lanControlEnabled),
      port,
      hasPassword: Boolean(instanceManager && instanceManager.getLanPasswordHash && instanceManager.getLanPasswordHash()),
      localUrl: addrs.localUrl,
      urls: addrs.lan,
      tailscaleUrls: addrs.tailscale,
      otherUrls: addrs.other,
      activeSessions: sessions.size,
      sessionTtlDays: Math.round(SESSION_TTL_MS / (24 * 60 * 60 * 1000)),
      error: lastError
    };
  }

  async function syncFromSettings() {
    const s = instanceManager.getSettings();
    const hasPwd = Boolean(instanceManager.getLanPasswordHash && instanceManager.getLanPasswordHash());
    if (s.lanControlEnabled && hasPwd) {
      return await start(s.lanControlPort || 3790);
    }
    return await stop();
  }

  async function destroy() {
    if (instanceManager && typeof instanceManager.removeListener === 'function') {
      instanceManager.removeListener('instance-updated', onInstanceUpdated);
      instanceManager.removeListener('instance-log', onInstanceLog);
      instanceManager.removeListener('instance-cmd-output', onCommandOutput);
      instanceManager.removeListener('instance-deleted', onInstanceDeleted);
    }
    await stop();
  }

  loadSessions();

  return {
    start,
    stop,
    syncFromSettings,
    getStatus,
    revokeAllSessions,
    destroy
  };
}

module.exports = {
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  hashPassword,
  verifyPassword,
  getLanAddresses,
  createLanControlServer
};

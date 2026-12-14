'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { InstanceManager, findFreePort } = require('./instance-manager');
const {
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  hashPassword,
  verifyPassword,
  createLanControlServer
} = require('./lan-server');
const {
  getPowerCommandSpec,
  executeSystemPowerAction
} = require('./power-control');
const {
  generateRandomTailscaleHostname,
  sanitizeTailscaleHostname
} = require('../tailscale-tunnel');

const LOOPBACK = ['127', '0', '0', '1'].join('.');

function httpRequest(port, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: LOOPBACK, port, path: reqPath, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('scrypt password hashing & Tailscale hostname helpers work cleanly', () => {
  assert.throws(() => hashPassword('123'), /at least 4 characters/);
  const h1 = hashPassword('MySecretPass!99');
  const h2 = hashPassword('MySecretPass!99');
  assert.ok(h1.startsWith('scrypt:'));
  assert.notEqual(h1, h2, 'Salts must be unique');
  assert.equal(verifyPassword('MySecretPass!99', h1), true);
  assert.equal(verifyPassword('WrongPass', h1), false);

  const rnd = generateRandomTailscaleHostname('vb');
  assert.match(rnd, /^vb-[0-9a-f]{6}$/);
  assert.equal(sanitizeTailscaleHostname('  My_PC_01! '), 'my-pc-01');
  assert.equal(sanitizeTailscaleHostname('x'), '');
});

test('weekly rotation reminder triggers after 7 days, supports snooze/disable, and rotates tokens', async () => {
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-rot-proj-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-rot-home-'));
  const manager = new InstanceManager({ bridgeHomeDir: tmpHome });

  try {
    const inst = await manager.addInstance({ projectDir: projDir, name: 'RotTest', autoStart: false });
    let st = await manager.getRotationReminderStatus();
    assert.equal(st.due, false, 'Fresh instance should not trigger reminder');

    // Backdate tokenRotatedAt by 8 days
    const rt = manager.instances.get(inst.id);
    rt.config.tokenRotatedAt = Date.now() - (8 * 24 * 60 * 60 * 1000);
    st = await manager.getRotationReminderStatus();
    assert.equal(st.due, true);
    assert.equal(st.dueInstances.length, 1);
    assert.ok(st.dueInstances[0].ageDays >= 8);

    // Snoozing suppresses reminder for 7 days
    manager.snoozeRotationReminder(false);
    st = await manager.getRotationReminderStatus();
    assert.equal(st.due, false);

    // Clear snooze and execute scheduled rotation
    manager.updateSettings({ lastRotationReminderAt: 0 });
    const oldToken = manager.getInstance(inst.id).authToken;
    const res = await manager.performScheduledRotation({
      instanceIds: [inst.id],
      rotateTokens: true,
      rotateTailscale: false
    });
    assert.equal(res.ok, true);
    assert.equal(res.rotatedTokens.length, 1);
    assert.notEqual(manager.getInstance(inst.id).authToken, oldToken);
    assert.equal((await manager.getRotationReminderStatus()).due, false);
  } finally {
    fs.rmSync(projDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('LAN Control server enforces scrypt password auth, 30-day persistent cookie, rate limiting, and API controls', async () => {
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-lan-proj-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-lan-home-'));
  const sessionsFile = path.join(tmpHome, 'lan-sessions.json');
  const manager = new InstanceManager({ bridgeHomeDir: tmpHome });

  let fakeNow = Date.now();
  const port = await findFreePort(new Set(), 18750);
  const powerCalls = [];
  const mockPowerExecutor = async (action, opts) => {
    const res = await executeSystemPowerAction(action, {
      ...opts,
      delayMs: 0,
      runner: async (spec, act) => {
        powerCalls.push({ action: act, file: spec.file, args: spec.args });
        return { ok: true };
      }
    });
    return res;
  };
  let lan = createLanControlServer({
    instanceManager: manager,
    sessionsFilePath: sessionsFile,
    now: () => fakeNow,
    powerExecutor: mockPowerExecutor
  });

  try {
    const inst = await manager.addInstance({ projectDir: projDir, name: 'LanTarget', autoStart: false });
    const conv = manager.createConversation(inst.id, { title: 'Mobile Chat', folder: projDir });

    manager.setLanPassword('StrongLanPass2026');
    const pubSettings = manager.getSettings();
    assert.equal(pubSettings.hasLanPassword, true);
    assert.equal(pubSettings.lanControlPasswordHash, undefined, 'Raw hash must never be exposed in getSettings()');

    await lan.start(port);
    assert.equal(lan.getStatus().running, true);

    // Mobile UI HTML & Markdown renderer script serve cleanly
    const htmlRes = await httpRequest(port, '/');
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.text, /LAN Mobile Control/);
    assert.match(htmlRes.text, /\/md-diff\.js/);

    const mdJsRes = await httpRequest(port, '/md-diff.js');
    assert.equal(mdJsRes.status, 200);
    assert.match(mdJsRes.text, /renderMarkdown/);

    // Protected API rejects unauthenticated requests
    const unauth = await httpRequest(port, '/api/state');
    assert.equal(unauth.status, 401);

    // Rate limit test: 5 bad attempts -> 6th gets 429
    for (let i = 0; i < 5; i++) {
      const bad = await httpRequest(port, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' })
      });
      assert.equal(bad.status, 401);
    }
    const locked = await httpRequest(port, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'StrongLanPass2026' })
    });
    assert.equal(locked.status, 429);

    // Advance clock past 10-minute lockout window and log in
    fakeNow += 11 * 60 * 1000;
    const login = await httpRequest(port, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'StrongLanPass2026' })
    });
    assert.equal(login.status, 200);
    assert.equal(login.json.ok, true);
    const setCookie = String(login.headers['set-cookie'] || '');
    assert.match(setCookie, new RegExp(`${SESSION_COOKIE_NAME}=`));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.match(setCookie, /Max-Age=2592000/i);
    const cookieHeader = setCookie.split(';')[0];

    // Authenticated state fetch succeeds
    const stRes = await httpRequest(port, '/api/state', { headers: { Cookie: cookieHeader } });
    assert.equal(stRes.status, 200);
    assert.equal(stRes.json.instances.length, 1);
    assert.equal(stRes.json.instances[0].name, 'LanTarget');

    // Pin conversation & update approval mode via LAN API
    const pinRes = await httpRequest(port, `/api/instances/${inst.id}/conversations/${conv.id}/pin`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true })
    });
    assert.equal(pinRes.status, 200);
    assert.ok(manager.getInstance(inst.id).pinnedConversationIds.includes(conv.id));

    const modeRes = await httpRequest(port, `/api/instances/${inst.id}/approval-mode`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'review' })
    });
    assert.equal(modeRes.status, 200);
    assert.equal(manager.getInstance(inst.id).approvalMode, 'review');

    // Rename instance via LAN API (rejects blank name, persists valid name)
    const badRenameRes = await httpRequest(port, `/api/instances/${inst.id}/rename`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ' })
    });
    assert.equal(badRenameRes.status, 400);
    assert.equal(badRenameRes.json.ok, false);

    const renameRes = await httpRequest(port, `/api/instances/${inst.id}/rename`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'LanTarget Renamed' })
    });
    assert.equal(renameRes.status, 200);
    assert.equal(renameRes.json.ok, true);
    assert.equal(renameRes.json.instance.name, 'LanTarget Renamed');
    assert.equal(manager.getInstance(inst.id).name, 'LanTarget Renamed');

    // Clear exited commands via LAN API (supports optional folder scope and keeps running commands)
    const projDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'vizbridge-lan-proj2-'));
    try {
      manager.addFolderToInstance(inst.id, projDir2);
      const rt = manager.instances.get(inst.id);
      manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'lan-cmd-run', command: 'npm run dev', cwd: projDir });
      manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'lan-cmd-done-1', command: 'npm test', cwd: projDir });
      manager._handleActivityEvent(rt, { kind: 'cmd-exit', id: 'lan-cmd-done-1', code: 0, status: 'exited' });
      manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'lan-cmd-done-2', command: 'npm run lint', cwd: projDir2 });
      manager._handleActivityEvent(rt, { kind: 'cmd-exit', id: 'lan-cmd-done-2', code: 0, status: 'exited' });

      const clearFolderRes = await httpRequest(port, `/api/instances/${inst.id}/commands/clear-exited`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder: projDir })
      });
      assert.equal(clearFolderRes.status, 200);
      assert.equal(clearFolderRes.json.ok, true);
      assert.equal(clearFolderRes.json.removed, 1);
      assert.equal(manager.getInstance(inst.id).commands.length, 2);

      const clearCmdRes = await httpRequest(port, `/api/instances/${inst.id}/commands/clear-exited`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
        body: '{}'
      });
      assert.equal(clearCmdRes.status, 200);
      assert.equal(clearCmdRes.json.ok, true);
      assert.equal(clearCmdRes.json.removed, 1);
      assert.equal(manager.getInstance(inst.id).commands.length, 1);
      assert.equal(manager.getInstance(inst.id).commands[0].id, 'lan-cmd-run');
    } finally {
      fs.rmSync(projDir2, { recursive: true, force: true });
    }

    // Host PC power endpoint: requires auth, confirm=true, and valid action
    const powerNoAuth = await httpRequest(port, '/api/system/power', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'sleep', confirm: true })
    });
    assert.equal(powerNoAuth.status, 401);

    const powerNoConfirm = await httpRequest(port, '/api/system/power', {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'sleep' })
    });
    assert.equal(powerNoConfirm.status, 400);

    const powerBadAction = await httpRequest(port, '/api/system/power', {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'format', confirm: true })
    });
    assert.equal(powerBadAction.status, 400);

    for (const act of ['sleep', 'hibernate', 'shutdown']) {
      const pRes = await httpRequest(port, '/api/system/power', {
        method: 'POST',
        headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: act, confirm: true })
      });
      assert.equal(pRes.status, 200);
      assert.equal(pRes.json.ok, true);
      assert.equal(pRes.json.action, act);
    }
    assert.deepEqual(powerCalls.map((c) => c.action), ['sleep', 'hibernate', 'shutdown']);

    // Verify OS command specs directly
    assert.equal(getPowerCommandSpec('sleep', 'win32').file, 'powershell.exe');
    assert.deepEqual(getPowerCommandSpec('hibernate', 'win32').args, ['/h']);
    assert.deepEqual(getPowerCommandSpec('shutdown', 'win32').args, ['/s', '/t', '3']);
    assert.equal(getPowerCommandSpec('sleep', 'linux').file, 'systemctl');
    assert.equal(getPowerCommandSpec('sleep', 'darwin').file, 'pmset');

    // Persist across server restart (simulate host PC restarting VizBridge)
    await lan.destroy();
    lan = createLanControlServer({
      instanceManager: manager,
      sessionsFilePath: sessionsFile,
      now: () => fakeNow
    });
    await lan.start(port);

    // Still auto-signed-in after 29 days!
    fakeNow += 29 * 24 * 60 * 60 * 1000;
    const stillValid = await httpRequest(port, '/api/auth/status', { headers: { Cookie: cookieHeader } });
    assert.equal(stillValid.status, 200);
    assert.equal(stillValid.json.authenticated, true);

    // Expires cleanly after 30 days!
    fakeNow += 2 * 24 * 60 * 60 * 1000;
    const expired = await httpRequest(port, '/api/auth/status', { headers: { Cookie: cookieHeader } });
    assert.equal(expired.status, 200);
    assert.equal(expired.json.authenticated, false);

    // Re-login and test revokeAllSessions ("Sign Out All Devices")
    const login2 = await httpRequest(port, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'StrongLanPass2026' })
    });
    const cookie2 = String(login2.headers['set-cookie'] || '').split(';')[0];
    assert.equal(lan.getStatus().activeSessions, 1);
    assert.equal(lan.revokeAllSessions(), 1);
    assert.equal(lan.getStatus().activeSessions, 0);
    const afterRevoke = await httpRequest(port, '/api/state', { headers: { Cookie: cookie2 } });
    assert.equal(afterRevoke.status, 401);
  } finally {
    await lan.destroy();
    fs.rmSync(projDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

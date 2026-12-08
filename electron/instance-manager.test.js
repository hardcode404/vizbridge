'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { InstanceManager, findFreePort, generateAuthToken } = require('./instance-manager');
const {
  buildTailscalePublicUrl,
  extractTailscaleActionUrl,
  TAILSCALE_HTTPS_PORTS
} = require('../tailscale-tunnel');

test('findFreePort avoids reserved ports and returns an available TCP port', async () => {
  const p1 = await findFreePort(new Set([3737, 3738]), 3737);
  assert.ok(p1 >= 3739);
});

test('generateAuthToken returns unique 48-char hex tokens', () => {
  const t1 = generateAuthToken();
  const t2 = generateAuthToken();
  assert.equal(t1.length, 48);
  assert.notEqual(t1, t2);
});

test('InstanceManager supports adding the same folder multiple times with unique ports/tokens and deleting', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-gui-test-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-gui-home-'));
  const manager = new InstanceManager({ bridgeHomeDir: tmpHome });

  try {
    const inst1 = await manager.addInstance({ projectDir: tmpDir, autoStart: false });
    const inst2 = await manager.addInstance({ projectDir: tmpDir, autoStart: false });

    assert.equal(manager.listInstances().length, 2);
    assert.notEqual(inst1.id, inst2.id);
    assert.notEqual(inst1.port, inst2.port);
    assert.notEqual(inst1.authToken, inst2.authToken);
    assert.notEqual(inst1.name, inst2.name);

    // Verify settings persistence and default approval mode & tunnel provider
    const updatedSettings = manager.updateSettings(
      { defaultApprovalMode: 'turbo', defaultTunnelProvider: 'tailscale', basePort: 4100 },
      { applyModeToExisting: true }
    );
    assert.equal(updatedSettings.defaultApprovalMode, 'turbo');
    assert.equal(updatedSettings.defaultTunnelProvider, 'tailscale');
    assert.equal(updatedSettings.basePort, 4100);
    assert.equal(manager.getInstance(inst1.id).approvalMode, 'turbo');

    const switched = await manager.setTunnelProvider(inst1.id, 'tailscale');
    assert.equal(switched.tunnelProvider, 'tailscale');

    const inst3 = await manager.addInstance({ projectDir: tmpDir, autoStart: false });
    assert.equal(inst3.approvalMode, 'turbo');
    assert.equal(inst3.tunnelProvider, 'tailscale');
    assert.ok(inst3.port >= 4100);

    // Verify persistence across reload
    const reloaded = new InstanceManager({ bridgeHomeDir: tmpHome });
    assert.equal(reloaded.listInstances().length, 3);
    assert.equal(reloaded.getSettings().defaultApprovalMode, 'turbo');
    assert.equal(reloaded.getSettings().defaultTunnelProvider, 'tailscale');
    assert.equal(reloaded.getInstance(inst1.id).tunnelProvider, 'tailscale');

    const del1 = await manager.deleteInstance(inst1.id);
    const del2 = await manager.deleteInstance(inst2.id);
    const del3 = await manager.deleteInstance(inst3.id);
    assert.equal(del1, true);
    assert.equal(del2, true);
    assert.equal(del3, true);
    assert.equal(manager.listInstances().length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('tailscale-tunnel URL builders and action URL extraction work as expected', () => {
  assert.deepEqual(TAILSCALE_HTTPS_PORTS, [443, 8443, 10000]);
  assert.equal(buildTailscalePublicUrl('my-pc.tail123.ts.net.', 443), 'https://my-pc.tail123.ts.net');
  assert.equal(buildTailscalePublicUrl('my-pc.tail123.ts.net', 8443), 'https://my-pc.tail123.ts.net:8443');
  assert.equal(buildTailscalePublicUrl('', 443), '');

  const msg = 'Funnel not enabled. Visit https://login.tailscale.com/f/funnel?node=abc123 to enable it.';
  assert.equal(extractTailscaleActionUrl(msg), 'https://login.tailscale.com/f/funnel?node=abc123');
  assert.equal(extractTailscaleActionUrl('no link here'), '');
});

test('InstanceManager supports multiple folders per instance', async () => {
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-ws1-'));
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-ws2-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-home-'));
  const manager = new InstanceManager({ bridgeHomeDir: tmpHome });

  try {
    const inst = await manager.addInstance({ projectDir: tmp1, autoStart: false });
    assert.equal(inst.folders.length, 1);

    const added = manager.addFolderToInstance(inst.id, tmp2);
    assert.equal(added.folders.length, 2);

    const switched = manager.setActiveFolder(inst.id, tmp2);
    assert.equal(switched.projectDir.toLowerCase(), path.resolve(tmp2).toLowerCase());

    const removed = manager.removeFolderFromInstance(inst.id, tmp1);
    assert.equal(removed.folders.length, 1);
  } finally {
    fs.rmSync(tmp1, { recursive: true, force: true });
    fs.rmSync(tmp2, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { InstanceManager, findFreePort, generateAuthToken } = require('./instance-manager');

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

    // Verify settings persistence and default approval mode
    const updatedSettings = manager.updateSettings(
      { defaultApprovalMode: 'turbo', basePort: 4100 },
      { applyModeToExisting: true }
    );
    assert.equal(updatedSettings.defaultApprovalMode, 'turbo');
    assert.equal(updatedSettings.basePort, 4100);
    assert.equal(manager.getInstance(inst1.id).approvalMode, 'turbo');

    const inst3 = await manager.addInstance({ projectDir: tmpDir, autoStart: false });
    assert.equal(inst3.approvalMode, 'turbo');
    assert.ok(inst3.port >= 4100);

    // Verify persistence across reload
    const reloaded = new InstanceManager({ bridgeHomeDir: tmpHome });
    assert.equal(reloaded.listInstances().length, 3);
    assert.equal(reloaded.getSettings().defaultApprovalMode, 'turbo');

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

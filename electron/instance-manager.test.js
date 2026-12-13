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
    // Verify new defaults (VizBridge brand + 512k context budget + dark theme)
    const defaults = manager.getSettings();
    assert.equal(defaults.brandTitle, 'VizBridge');
    assert.equal(defaults.contextBudgetTokens, 512000);
    assert.equal(defaults.theme, 'dark');
    assert.equal(defaults.listDirMaxPerFolder, 25);

    const inst1 = await manager.addInstance({ projectDir: tmpDir, autoStart: false });
    const inst2 = await manager.addInstance({ projectDir: tmpDir, autoStart: false });

    assert.equal(manager.listInstances().length, 2);
    assert.notEqual(inst1.id, inst2.id);
    assert.notEqual(inst1.port, inst2.port);
    assert.notEqual(inst1.authToken, inst2.authToken);
    assert.notEqual(inst1.name, inst2.name);

    // Verify settings persistence (branding, theme, context budget, tunnel provider)
    const updatedSettings = manager.updateSettings(
      {
        brandTitle: 'My Studio MCP',
        theme: 'light',
        contextBudgetTokens: 750000,
        defaultApprovalMode: 'turbo',
        defaultTunnelProvider: 'tailscale',
        basePort: 4100
      },
      { applyModeToExisting: true }
    );
    assert.equal(updatedSettings.brandTitle, 'My Studio MCP');
    assert.equal(updatedSettings.theme, 'light');
    assert.equal(updatedSettings.contextBudgetTokens, 750000);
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
    assert.equal(reloaded.getSettings().brandTitle, 'My Studio MCP');
    assert.equal(reloaded.getSettings().theme, 'light');
    assert.equal(reloaded.getSettings().contextBudgetTokens, 750000);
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

test('InstanceManager supports multiple folders, persistent conversations, auto-archive on delete & cross-instance restore', async () => {
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-ws1-'));
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-ws2-'));
  const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-ws3-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-home-'));
  const manager = new InstanceManager({ bridgeHomeDir: tmpHome });

  try {
    const instA = await manager.addInstance({ projectDir: tmp1, name: 'Studio Alpha', autoStart: false });
    manager.addFolderToInstance(instA.id, tmp2);
    assert.equal(manager.getInstance(instA.id).folders.length, 2);

    // Create a conversation inside folder tmp2 and save a context checkpoint linked to it
    const conv = manager.createConversation(instA.id, { title: 'Shader Pipeline Refactor', folder: tmp2 });
    const comp = manager._getCompactorFor(tmp2);
    comp.compact({
      title: 'Shader Pipeline Refactor',
      conversation_id: conv.id,
      summary: 'Refactored post-processing shaders and verified WebGPU render passes across both desktop and mobile targets.'
    });

    // Verify conversation & living context survive app restart with unique CONV-XXXX ID
    const restarted = new InstanceManager({ bridgeHomeDir: tmpHome });
    const loadedA = restarted.getInstance(instA.id);
    assert.equal(loadedA.conversations.length, 1);
    assert.equal(loadedA.conversations[0].title, 'Shader Pipeline Refactor');
    assert.match(loadedA.conversations[0].id, /^CONV-[0-9A-F]{4}$/);
    assert.match(loadedA.conversations[0].latestShortId, /^CONV-[0-9A-F]{4}$/);

    // Verify getStepDiff file fallback when a legacy step has no saved disk snapshot
    const demoFile = path.join(tmp2, 'shader.wgsl');
    fs.writeFileSync(demoFile, '@fragment fn main() -> @location(0) vec4<f32> { return vec4(1.0); }\n', 'utf8');
    const rtA = restarted.instances.get(instA.id);
    rtA.conversations.get(conv.id).steps.push({
      id: 'legacy-step-1',
      index: 1,
      ts: Date.now(),
      tool: 'write_file',
      op: 'create',
      path: 'shader.wgsl',
      added: 1,
      removed: 0,
      reverted: false
    });
    const fallbackSnap = restarted.getStepDiff(conv.id, 'legacy-step-1', instA.id);
    assert.ok(fallbackSnap && fallbackSnap.diff.includes('@fragment fn main()'), 'getStepDiff should fall back to file/git diff when snapshot is absent');

    // Rename conversation
    restarted.renameConversation(instA.id, conv.id, 'WebGPU Shader Pipeline');
    assert.equal(restarted.getInstance(instA.id).conversations[0].title, 'WebGPU Shader Pipeline');

    // Create another instance (instB) on a completely different folder tmp3
    const instB = await restarted.addInstance({ projectDir: tmp3, name: 'Studio Beta', autoStart: false });

    // Delete instA -> its conversations & checkpoints must automatically archive!
    await restarted.deleteInstance(instA.id);
    const archived = restarted.listArchivedConversations();
    assert.equal(archived.length, 1);
    assert.equal(archived[0].title, 'WebGPU Shader Pipeline');
    assert.equal(archived[0].sourceInstanceName, 'Studio Alpha');
    assert.equal(archived[0].checkpointCount, 1);

    // Restore archived conversation into instB -> folder tmp2 is attached and checkpoint is resumable
    const restored = restarted.restoreArchivedConversation(archived[0].archiveId, instB.id, { addFolder: true });
    assert.equal(restored.title, 'WebGPU Shader Pipeline');
    assert.equal(restarted.listArchivedConversations().length, 0);

    const updatedB = restarted.getInstance(instB.id);
    assert.equal(updatedB.conversations.length, 1);
    assert.ok(updatedB.folders.some((f) => f.toLowerCase() === path.resolve(tmp2).toLowerCase()));
    assert.ok(updatedB.checkpoints.length >= 1);
  } finally {
    fs.rmSync(tmp1, { recursive: true, force: true });
    fs.rmSync(tmp2, { recursive: true, force: true });
    fs.rmSync(tmp3, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('InstanceManager performance optimizations: batched cmd-output, trimmed inline payloads, async git cache, and debounced saves', async () => {
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-perf-proj-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-perf-home-'));
  const manager = new InstanceManager({ bridgeHomeDir: tmpHome });

  try {
    const inst = await manager.addInstance({ projectDir: projDir, name: 'PerfCheck', autoStart: false });
    const rt = manager.instances.get(inst.id);

    // 1. Batched cmd-output must NOT trigger instance-updated storms
    let stateUpdates = 0;
    const cmdEvents = [];
    manager.on('instance-updated', () => { stateUpdates++; });
    manager.on('instance-cmd-output', (evt) => { cmdEvents.push(evt); });

    manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-perf-1', command: 'npm test', cwd: projDir });
    const afterStartUpdates = stateUpdates;
    assert.equal(afterStartUpdates, 1);

    // Stream 30 chunks totaling >5 KB rapidly
    for (let i = 0; i < 30; i++) {
      manager._handleActivityEvent(rt, {
        kind: 'cmd-output',
        id: 'cmd-perf-1',
        chunk: `line-${String(i).padStart(2, '0')}: ${'x'.repeat(200)}\n`
      });
    }
    assert.equal(stateUpdates, afterStartUpdates, 'cmd-output chunks must never trigger full instance-updated broadcasts');

    // Wait for 80ms batch flush
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(cmdEvents.length, 1, 'rapid cmd-output chunks should coalesce into a single batched IPC event');
    assert.ok(cmdEvents[0].chunk.includes('line-00:') && cmdEvents[0].chunk.includes('line-29:'));

    // 2. Inline serialized command output is trimmed to 2000 chars while getCommandOutput returns full buffer
    const serialized = manager.getInstance(inst.id);
    const cmdSummary = serialized.commands.find((c) => c.id === 'cmd-perf-1');
    assert.ok(cmdSummary, 'command should be present in serialized instance');
    assert.equal(cmdSummary.outputTruncated, true);
    assert.ok(cmdSummary.output.length <= 2000);
    assert.ok(cmdSummary.outputLength > 5000);

    const fullCmd = manager.getCommandOutput(inst.id, 'cmd-perf-1');
    assert.equal(fullCmd.outputTruncated, false);
    assert.equal(fullCmd.output.length, cmdSummary.outputLength);

    // 2b. clearExitedCommands removes exited/stopped commands while keeping running ones
    manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-done-1', command: 'echo ok', cwd: projDir });
    manager._handleActivityEvent(rt, { kind: 'cmd-exit', id: 'cmd-done-1', code: 0, status: 'exited' });
    manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-fail-1', command: 'exit 1', cwd: projDir });
    manager._handleActivityEvent(rt, { kind: 'cmd-exit', id: 'cmd-fail-1', code: 1, status: 'exited' });
    assert.equal(manager.getInstance(inst.id).commands.length, 3);
    const removedCount = manager.clearExitedCommands(inst.id);
    assert.equal(removedCount, 2);
    const remainingCmds = manager.getInstance(inst.id).commands;
    assert.equal(remainingCmds.length, 1);
    assert.equal(remainingCmds[0].id, 'cmd-perf-1');
    assert.equal(remainingCmds[0].status, 'running');
    assert.equal(manager.clearExitedCommands(inst.id), 0);

    // 3. _serializeInstance() uses cached/async git & cached checkpoints without blocking main thread
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) {
      manager._serializeInstance(rt);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 250, `20 serializations should stay fast (<250ms), took ${elapsedMs.toFixed(1)}ms`);

    // 4. Debounced conversation save flushes cleanly on shutdown()
    const conv = manager.createConversation(inst.id, { title: 'Debounce Chat', folder: projDir });
    conv.plan = [{ id: 1, task: 'Verify flush', completed: true }];
    manager._saveConversationsForInstance(rt, { immediate: false });
    assert.ok(manager.convSaveTimers.has(inst.id), 'debounced save timer should be scheduled');
    await manager.shutdown();
    assert.equal(manager.convSaveTimers.size, 0, 'shutdown() must flush all pending debounced saves');

    const reloaded = new InstanceManager({ bridgeHomeDir: tmpHome });
    const reloadedConv = reloaded.getInstance(inst.id).conversations.find((c) => c.id === conv.id);
    assert.ok(reloadedConv && reloadedConv.plan && reloadedConv.plan.length === 1);
  } finally {
    fs.rmSync(projDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

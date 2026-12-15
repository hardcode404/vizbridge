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

    // 2b. clearExitedCommands removes exited/stopped commands while keeping running ones (and supports folder scope)
    const projDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'vizbridge-perf-proj2-'));
    try {
      manager.addFolderToInstance(inst.id, projDir2);
      const subDir1 = path.join(projDir, 'sub');
      manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-done-1', command: 'echo ok', cwd: subDir1 });
      manager._handleActivityEvent(rt, { kind: 'cmd-exit', id: 'cmd-done-1', code: 0, status: 'exited' });
      manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-done-2', command: 'echo other', cwd: projDir2 });
      manager._handleActivityEvent(rt, { kind: 'cmd-exit', id: 'cmd-done-2', code: 0, status: 'exited' });
      manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-fail-1', command: 'exit 1', cwd: projDir });
      manager._handleActivityEvent(rt, { kind: 'cmd-exit', id: 'cmd-fail-1', code: 1, status: 'exited' });
      assert.equal(manager.getInstance(inst.id).commands.length, 4);

      // Folder-scoped clear only removes exited commands belonging to projDir (including subDir1)
      const removedFolder1 = manager.clearExitedCommands(inst.id, { folder: projDir });
      assert.equal(removedFolder1, 2);
      const afterFolderClear = manager.getInstance(inst.id).commands;
      assert.equal(afterFolderClear.length, 2);
      assert.ok(afterFolderClear.some((c) => c.id === 'cmd-perf-1' && c.status === 'running'));
      assert.ok(afterFolderClear.some((c) => c.id === 'cmd-done-2' && c.status === 'exited'));

      // Unscoped clear removes remaining exited commands while preserving running ones
      const removedCount = manager.clearExitedCommands(inst.id);
      assert.equal(removedCount, 1);
      const remainingCmds = manager.getInstance(inst.id).commands;
      assert.equal(remainingCmds.length, 1);
      assert.equal(remainingCmds[0].id, 'cmd-perf-1');
      assert.equal(remainingCmds[0].status, 'running');
      assert.equal(manager.clearExitedCommands(inst.id), 0);

      // 2c. Hibernate / stale-command reconciliation: snapshot sync, stopCommand fallback, and reconcileCommands
      manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-stale-snap', command: 'node server.js', cwd: projDir, pid: 999999 });
      manager._applySnapshot(rt, {
        files: [],
        commands: [
          { id: 'cmd-perf-1', command: 'npm run dev', cwd: projDir, status: 'running' }
        ]
      });
      assert.equal(
        manager.getInstance(inst.id).commands.find((c) => c.id === 'cmd-stale-snap').status,
        'exited',
        'snapshot missing a previously running command should reconcile it to exited'
      );

      // stopCommand on a stuck running command with a dead PID / no server clears it immediately
      manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-stuck-stop', command: 'node stuck.js', cwd: projDir, pid: 999999 });
      const stopOk = manager.stopCommand(inst.id, 'cmd-stuck-stop');
      assert.equal(stopOk, true);
      assert.equal(
        manager.getInstance(inst.id).commands.find((c) => c.id === 'cmd-stuck-stop').status,
        'stopped',
        'stopCommand must immediately transition a dead/disconnected running command to stopped'
      );

      // reconcileCommands sweeps dead-PID or disconnected-server running commands after wake
      manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-wake-dead', command: 'node wake.js', cwd: projDir, pid: 999999 });
      const reconciled = manager.reconcileCommands(inst.id);
      assert.ok(reconciled >= 1);
      assert.equal(
        manager.getInstance(inst.id).commands.find((c) => c.id === 'cmd-wake-dead').status,
        'exited'
      );
    } finally {
      fs.rmSync(projDir2, { recursive: true, force: true });
    }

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

test('InstanceManager filters clearExitedCommands by folder and reconciles stale/dead commands after hibernate', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-cmd-reconcile-home-'));
  const folderA = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-cmd-folder-a-'));
  const folderB = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-cmd-folder-b-'));
  const subA = path.join(folderA, 'packages', 'web');
  fs.mkdirSync(subA, { recursive: true });

  try {
    const manager = new InstanceManager({ bridgeHomeDir: tmpHome });
    const inst = await manager.addInstance({ projectDir: folderA, name: 'Cmd Reconcile Test', autoStart: false });
    manager.addFolderToInstance(inst.id, folderB);
    const rt = manager.instances.get(inst.id);

    // 1. Folder-scoped clearExitedCommands matches subfolders and preserves other folders + running cmds
    manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-a-done', command: 'npm test', cwd: subA });
    manager._handleActivityEvent(rt, { kind: 'cmd-exit', id: 'cmd-a-done', code: 0, status: 'exited' });
    manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-b-done', command: 'npm run build', cwd: folderB });
    manager._handleActivityEvent(rt, { kind: 'cmd-exit', id: 'cmd-b-done', code: 0, status: 'exited' });
    manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-a-run', command: 'npm run dev', cwd: folderA, pid: 999999 });

    const removedA = manager.clearExitedCommands(inst.id, { folder: folderA });
    assert.equal(removedA, 1, 'should clear only exited command under folderA (including subfolder)');
    const idsAfterA = manager.getInstance(inst.id).commands.map((c) => c.id).sort();
    assert.deepEqual(idsAfterA, ['cmd-a-run', 'cmd-b-done']);

    // 2. stopCommand on a stuck command with dead PID / disconnected server marks it stopped immediately
    const sentMsgs = [];
    rt.serverProcess = { connected: true, send: (m) => sentMsgs.push(m) };
    rt.serverStatus = 'online';
    const stoppedOk = manager.stopCommand(inst.id, 'cmd-a-run');
    assert.equal(stoppedOk, true);
    assert.ok(sentMsgs.some((m) => m.type === 'job-stop' && m.id === 'cmd-a-run'));
    const stoppedCmd = manager.getInstance(inst.id).commands.find((c) => c.id === 'cmd-a-run');
    assert.equal(stoppedCmd.status, 'stopped', 'dead-PID command should transition to stopped immediately');

    // 3. reconcileCommands sweeps stale running commands with dead PIDs (e.g. post-hibernate wake)
    manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-hib-1', command: 'node server.js', cwd: folderB, pid: 999998 });
    const reconciled = manager.reconcileCommands(inst.id);
    assert.equal(reconciled, 1);
    assert.ok(sentMsgs.some((m) => m.type === 'reconcile-jobs'));
    const hibCmd = manager.getInstance(inst.id).commands.find((c) => c.id === 'cmd-hib-1');
    assert.equal(hibCmd.status, 'exited');

    // 4. _applySnapshot reconciles locally running commands missing from or finished in server snapshot
    manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-snap-missing', command: 'vite', cwd: folderA, pid: process.pid });
    manager._handleActivityEvent(rt, { kind: 'cmd-start', id: 'cmd-snap-done', command: 'tsc', cwd: folderA, pid: process.pid });
    manager._applySnapshot(rt, {
      files: [],
      commands: [
        { id: 'cmd-snap-done', command: 'tsc', cwd: folderA, status: 'exited', code: 0, endTime: Date.now(), lines: [] }
      ]
    });
    const afterSnap = manager.getInstance(inst.id).commands;
    assert.equal(afterSnap.find((c) => c.id === 'cmd-snap-missing').status, 'exited');
    assert.equal(afterSnap.find((c) => c.id === 'cmd-snap-done').status, 'exited');
    assert.equal(afterSnap.find((c) => c.id === 'cmd-snap-done').code, 0);

    rt.serverProcess = null;
    await manager.shutdown();
  } finally {
    fs.rmSync(folderA, { recursive: true, force: true });
    fs.rmSync(folderB, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('InstanceManager supports multi-folder addInstance (blank & custom name) and renameInstance', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-create-rename-home-'));
  const folder1 = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-first-folder-'));
  const folder2 = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-second-folder-'));

  try {
    const manager = new InstanceManager({ bridgeHomeDir: tmpHome });

    // 1. Blank name falls back to first attached folder's basename and deduplicates folders
    const instDefault = await manager.addInstance({
      name: '   ',
      folders: [folder1, folder2, folder1],
      autoStart: false
    });
    assert.equal(instDefault.name, path.basename(folder1));
    assert.equal(instDefault.projectDir, path.resolve(folder1));
    assert.deepEqual(instDefault.folders, [path.resolve(folder1), path.resolve(folder2)]);

    // 2. Custom name is trimmed and both folders are attached in order
    const instCustom = await manager.addInstance({
      name: '  Game Studio Suite  ',
      folders: [folder2, folder1],
      autoStart: false
    });
    assert.equal(instCustom.name, 'Game Studio Suite');
    assert.equal(instCustom.projectDir, path.resolve(folder2));
    assert.deepEqual(instCustom.folders, [path.resolve(folder2), path.resolve(folder1)]);

    // 3. Rejects creating an instance with no folders
    await assert.rejects(
      () => manager.addInstance({ name: 'NoFolder', folders: [], autoStart: false }),
      /at least one existing folder/i
    );

    // 4. renameInstance updates name, rejects empty names, and persists across restart
    const renamed = manager.renameInstance(instDefault.id, '  Renamed Workspace  ');
    assert.equal(renamed.name, 'Renamed Workspace');
    assert.equal(manager.getInstance(instDefault.id).name, 'Renamed Workspace');
    assert.throws(() => manager.renameInstance(instDefault.id, '   '), /cannot be empty/i);
    assert.equal(manager.renameInstance('non-existent-id', 'X'), null);

    await manager.shutdown();

    const reloaded = new InstanceManager({ bridgeHomeDir: tmpHome });
    const reloadedDefault = reloaded.getInstance(instDefault.id);
    assert.equal(reloadedDefault.name, 'Renamed Workspace');
    assert.deepEqual(reloadedDefault.folders, [path.resolve(folder1), path.resolve(folder2)]);
    await reloaded.shutdown();
  } finally {
    fs.rmSync(folder1, { recursive: true, force: true });
    fs.rmSync(folder2, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('InstanceManager storage hygiene: slimmed archives, snapshot cleanup on archive/deleteInstance, legacy compaction, and orphan pruning', async () => {
  const { saveStepSnapshot } = require('../secure-folder-mcp/workspace-intel');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-hygiene-mgr-home-'));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-hygiene-mgr-proj-'));

  try {
    const manager = new InstanceManager({ bridgeHomeDir: tmpHome });
    const inst = await manager.addInstance({ projectDir: projDir, name: 'HygieneProj', autoStart: false });
    const convA = manager.createConversation(inst.id, { title: 'Conv Archive Test', folder: projDir });
    const convB = manager.createConversation(inst.id, { title: 'Conv DeleteInstance Test', folder: projDir });

    const bigBefore = 'const a = 1;\n' + '// pad\n'.repeat(400);
    const bigAfter = 'const a = 2;\n' + '// pad\n'.repeat(400);
    const demoFile = path.join(projDir, 'app.js');
    fs.writeFileSync(demoFile, bigAfter, 'utf8');

    saveStepSnapshot(tmpHome, convA.id, 'step-a1', {
      absPath: demoFile,
      relPath: 'app.js',
      op: 'modify',
      existedBefore: true,
      beforeContent: bigBefore,
      afterContent: bigAfter
    });
    saveStepSnapshot(tmpHome, convB.id, 'step-b1', {
      absPath: demoFile,
      relPath: 'app.js',
      op: 'modify',
      existedBefore: true,
      beforeContent: bigBefore,
      afterContent: bigAfter
    });

    const rt = manager.instances.get(inst.id);
    rt.conversations.get(convA.id).steps.push({
      id: 'step-a1', index: 1, ts: Date.now(), tool: 'edit_file', op: 'modify', path: 'app.js', added: 1, removed: 1, reverted: false
    });
    rt.conversations.get(convB.id).steps.push({
      id: 'step-b1', index: 1, ts: Date.now(), tool: 'edit_file', op: 'modify', path: 'app.js', added: 1, removed: 1, reverted: false
    });
    manager._saveConversationsForInstance(rt);

    const snapDirA = path.join(tmpHome, 'gui-snapshots', convA.id);
    const snapDirB = path.join(tmpHome, 'gui-snapshots', convB.id);
    assert.equal(fs.existsSync(snapDirA), true);
    assert.equal(fs.existsSync(snapDirB), true);

    // 1. Archiving convA deletes its gui-snapshots folder, strips full content in archive JSON, and omits stepSnapshots from listArchivedConversations()
    const archRec = manager.archiveConversation(inst.id, convA.id);
    assert.ok(archRec);
    assert.equal(fs.existsSync(snapDirA), false, 'archiveConversation must delete gui-snapshots/<convId>');
    assert.equal(archRec.stepSnapshots.length, 1);
    assert.equal('beforeContent' in archRec.stepSnapshots[0], false);
    assert.equal('afterContent' in archRec.stepSnapshots[0], false);
    assert.match(archRec.stepSnapshots[0].diff, /-const a = 1;/);
    assert.match(archRec.stepSnapshots[0].diff, /\+const a = 2;/);

    const listed = manager.listArchivedConversations();
    assert.equal(listed.length, 1);
    assert.equal('stepSnapshots' in listed[0], false, 'listArchivedConversations should omit raw stepSnapshots from IPC payload');
    assert.equal(listed[0].snapshotCount, 1);

    // 2. Restoring archived conversation preserves unified diff in getStepDiff
    const restoredA = manager.restoreArchivedConversation(archRec.archiveId, inst.id, { addFolder: false });
    const restoredDiff = manager.getStepDiff(restoredA.id, 'step-a1', inst.id);
    assert.ok(restoredDiff && restoredDiff.diff.includes('+const a = 2;'), 'Restored slim snapshot must still render unified diff');

    // 3. deleteInstance cleans up gui-snapshots for its conversations
    await manager.deleteInstance(inst.id);
    assert.equal(fs.existsSync(snapDirB), false, 'deleteInstance must clean up gui-snapshots for archived conversations');

    // 4. Legacy bloated gui-archived-conversations.json auto-compacts on startup
    const archivePath = path.join(tmpHome, 'gui-archived-conversations.json');
    const bloatedPayload = {
      archived: [
        {
          archiveId: 'arch-legacy-1',
          conversationId: 'CONV-LEG1',
          title: 'Legacy Bloated Archive',
          folder: projDir,
          archivedAt: Date.now(),
          steps: [{ id: 's1', path: 'app.js' }],
          stepSnapshots: [
            {
              stepId: 's1',
              relPath: 'app.js',
              beforeContent: 'B'.repeat(20000),
              afterContent: 'A'.repeat(20000),
              diff: '--- a/app.js\n+++ b/app.js\n-B\n+A'
            }
          ],
          checkpoints: []
        }
      ]
    };
    fs.writeFileSync(archivePath, JSON.stringify(bloatedPayload, null, 2), 'utf8');
    const sizeBefore = fs.statSync(archivePath).size;

    // Seed an orphan snapshot dir and an expired trash entry
    const orphanDir = path.join(tmpHome, 'gui-snapshots', 'CONV-ORPHAN');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, 's1.json'), '{"diff":"x"}', 'utf8');
    const oldTrash = path.join(tmpHome, 'trash', '2026-01-01T00-00-00-000Z');
    fs.mkdirSync(oldTrash, { recursive: true });
    fs.writeFileSync(path.join(oldTrash, 'old.txt'), 'expired', 'utf8');
    const past = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldTrash, past, past);

    const reloaded = new InstanceManager({ bridgeHomeDir: tmpHome });
    const sizeAfter = fs.statSync(archivePath).size;
    assert.ok(sizeAfter < sizeBefore / 4, `Legacy bloated archive should compact drastically (${sizeBefore} -> ${sizeAfter})`);
    const parsedAfter = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
    assert.equal('beforeContent' in parsedAfter.archived[0].stepSnapshots[0], false);
    assert.match(parsedAfter.archived[0].stepSnapshots[0].diff, /\+A/);

    const hygiene = reloaded.runStorageHygiene({ graceMs: 0 });
    assert.equal(hygiene.orphans.removedDirs >= 1, true);
    assert.equal(fs.existsSync(orphanDir), false, 'runStorageHygiene must remove orphan snapshot dirs');
    assert.equal(hygiene.trash.removedEntries, 1);
    assert.equal(fs.existsSync(oldTrash), false, 'runStorageHygiene must prune expired trash entries');

    await manager.shutdown();
    await reloaded.shutdown();
  } finally {
    fs.rmSync(projDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('InstanceManager setFolderEnabled disables/re-enables folders, enforces >=1 active folder, updates live IPC, and persists', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-folder-toggle-home-'));
  const f1 = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-folder-toggle-a-'));
  const f2 = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-folder-toggle-b-'));
  const f3 = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-folder-toggle-c-'));

  try {
    const manager = new InstanceManager({ bridgeHomeDir: tmpHome });
    const inst = await manager.addInstance({
      name: 'MultiFolder Toggle',
      folders: [f1, f2, f3],
      autoStart: false
    });
    const rt = manager.instances.get(inst.id);
    const ipcMessages = [];
    rt.serverProcess = { send: (msg) => ipcMessages.push(msg) };

    const p1 = path.resolve(f1);
    const p2 = path.resolve(f2);
    const p3 = path.resolve(f3);

    // 1. Disabling primary folder shifts projectDir to next active folder and excludes it from update-folders IPC
    const afterDis1 = manager.setFolderEnabled(inst.id, p1, false);
    assert.deepEqual(afterDis1.disabledFolders, [p1]);
    assert.equal(afterDis1.projectDir, p2);
    assert.equal(ipcMessages.length, 1);
    assert.equal(ipcMessages[0].type, 'update-folders');
    assert.deepEqual(ipcMessages[0].folders, [p2, p3]);
    assert.equal(ipcMessages[0].activeFolder, p2);
    assert.equal(ipcMessages[0].forceActive, true);

    // 2. Disabling second folder leaves only p3 active; attempting to disable the last active folder throws
    const afterDis2 = manager.setFolderEnabled(inst.id, p2, false);
    assert.deepEqual(afterDis2.disabledFolders, [p1, p2]);
    assert.equal(afterDis2.projectDir, p3);
    assert.throws(
      () => manager.setFolderEnabled(inst.id, p3, false),
      /at least one workspace folder must remain enabled/i
    );

    // 3. Disabled state persists across reload
    await manager.shutdown();
    const reloaded = new InstanceManager({ bridgeHomeDir: tmpHome });
    const reloadedInst = reloaded.getInstance(inst.id);
    assert.deepEqual(reloadedInst.disabledFolders, [p1, p2]);
    assert.equal(reloadedInst.projectDir, p3);

    // 4. Removing the only active folder (p3) automatically re-enables the first remaining folder (p1)
    const afterRemoveActive = reloaded.removeFolderFromInstance(inst.id, p3);
    assert.deepEqual(afterRemoveActive.folders, [p1, p2]);
    assert.deepEqual(afterRemoveActive.disabledFolders, [p2]);
    assert.equal(afterRemoveActive.projectDir, p1);

    // 5. Re-enabling p2 restores it to active folders
    const afterReEnable = reloaded.setFolderEnabled(inst.id, p2, true);
    assert.deepEqual(afterReEnable.disabledFolders, []);

    await reloaded.shutdown();
  } finally {
    fs.rmSync(f1, { recursive: true, force: true });
    fs.rmSync(f2, { recursive: true, force: true });
    fs.rmSync(f3, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

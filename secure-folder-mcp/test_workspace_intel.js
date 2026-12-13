'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  discoverSkills,
  readSkillContent,
  discoverProjectRules,
  saveProjectRuleFile,
  buildUnifiedDiff,
  saveStepSnapshot,
  loadStepSnapshot
} = require('./workspace-intel');
const { InstanceManager } = require('../electron/instance-manager');
const { migrateLegacyBridgeHome } = require('./home-dir');

test('workspace-intel discovers project rules and user/project skills with project override', () => {
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-intel-proj-'));
  const userSkillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-intel-usr-'));

  try {
    // Save AGENTS.md rule
    saveProjectRuleFile(projDir, 'AGENTS.md', '# Team Rules\n- Run tests before finishing.\n');
    const rules = discoverProjectRules(projDir);
    assert.equal(rules.length, 1);
    assert.equal(rules[0].name, 'AGENTS.md');
    assert.match(rules[0].content, /Run tests before finishing/);

    // User skill + project skill overriding same id
    fs.mkdirSync(path.join(userSkillsDir, 'deploy-helper'), { recursive: true });
    fs.writeFileSync(
      path.join(userSkillsDir, 'deploy-helper', 'SKILL.md'),
      '---\nname: deploy-helper\ndescription: User global deploy helper\n---\nUser body\n',
      'utf8'
    );
    fs.mkdirSync(path.join(projDir, '.vizbridge', 'skills', 'deploy-helper'), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, '.vizbridge', 'skills', 'deploy-helper', 'SKILL.md'),
      '---\nname: deploy-helper\ndescription: Project specific deploy helper\n---\nProject body\n',
      'utf8'
    );

    const skills = discoverSkills(projDir, [userSkillsDir]);
    const match = skills.find((s) => s.id === 'deploy-helper');
    assert.ok(match, 'deploy-helper skill should be discovered');
    assert.equal(match.scope, 'project');
    assert.equal(match.description, 'Project specific deploy helper');

    const loaded = readSkillContent('deploy-helper', projDir, [userSkillsDir]);
    assert.ok(loaded && loaded.content.includes('Project body'));
  } finally {
    fs.rmSync(projDir, { recursive: true, force: true });
    fs.rmSync(userSkillsDir, { recursive: true, force: true });
  }
});

test('buildUnifiedDiff and disk step snapshots support offline single-step rollback & bulk operations', async () => {
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-snap-proj-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-snap-home-'));
  const manager = new InstanceManager({ bridgeHomeDir: tmpHome });

  try {
    const diff = buildUnifiedDiff('const a = 1;\nconst b = 2;\n', 'const a = 1;\nconst b = 42;\n', 'src/app.js');
    assert.match(diff, /-const b = 2;/);
    assert.match(diff, /\+const b = 42;/);

    const inst = await manager.addInstance({ projectDir: projDir, name: 'Harness Demo', autoStart: false });
    const conv1 = manager.createConversation(inst.id, { title: 'Feature A', folder: projDir });
    const conv2 = manager.createConversation(inst.id, { title: 'Feature B', folder: projDir });

    // Pin conversation and verify persistence across restart
    manager.pinConversation(inst.id, conv1.id);
    assert.equal(manager.getInstance(inst.id).pinnedConversationId, conv1.id);

    // Create a file and save a persistent step snapshot for conv1
    const filePath = path.join(projDir, 'demo.txt');
    fs.writeFileSync(filePath, 'new-content\n', 'utf8');
    const stepId = 'step-test-1';
    saveStepSnapshot(tmpHome, conv1.id, stepId, {
      absPath: filePath,
      relPath: 'demo.txt',
      op: 'modify',
      existedBefore: true,
      beforeContent: 'original-content\n',
      afterContent: 'new-content\n'
    });

    const loadedSnap = loadStepSnapshot(tmpHome, conv1.id, stepId);
    assert.ok(loadedSnap && loadedSnap.beforeContent === 'original-content\n');

    // Attach step to persisted conversation and reload manager (simulating app restart)
    const runtimeInst = manager.instances.get(inst.id);
    runtimeInst.conversations.get(conv1.id).steps.push({
      id: stepId, index: 1, ts: Date.now(), tool: 'edit_file', op: 'modify', path: 'demo.txt', added: 1, removed: 1, reverted: false
    });
    manager._saveConversationsForInstance(runtimeInst);

    const restarted = new InstanceManager({ bridgeHomeDir: tmpHome });
    assert.equal(restarted.getInstance(inst.id).pinnedConversationId, conv1.id);

    // Offline single-step rollback restores original content from disk snapshot
    const rev = await restarted.revertSingleStep(inst.id, conv1.id, stepId);
    assert.equal(rev.ok, true);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'original-content\n');

    // Bulk archive + bulk restore + bulk delete
    const archRes = restarted.bulkArchiveConversations(inst.id, [conv1.id, conv2.id]);
    assert.equal(archRes.archived, 2);
    assert.equal(restarted.listArchivedConversations().length, 2);

    const archIds = restarted.listArchivedConversations().map((a) => a.archiveId);
    const restRes = restarted.bulkRestoreArchived([archIds[0]], inst.id, { addFolder: true });
    assert.equal(restRes.restored, 1);
    assert.equal(restarted.listArchivedConversations().length, 1);

    const delRes = restarted.bulkDeleteArchived([archIds[1]]);
    assert.equal(delRes.deleted, 1);
    assert.equal(restarted.listArchivedConversations().length, 0);
  } finally {
    fs.rmSync(projDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('App-level and instance-level multi-folder system instructions persist and inject into MCP server + relaxed tool hints', async () => {
  const { spawn } = require('node:child_process');
  const readline = require('node:readline');
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-inst-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-inst-b-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-inst-home-'));
  const manager = new InstanceManager({ bridgeHomeDir: tmpHome });

  try {
    manager.updateSettings({
      appSystemInstructions: 'Global rule: never commit unless requested.',
      relaxedToolHints: true
    });
    const inst = await manager.addInstance({ projectDir: dirA, name: 'Multi-Folder App', autoStart: false });
    manager.addFolderToInstance(inst.id, dirB);

    const ruleAll = manager.saveInstanceInstruction(inst.id, {
      title: 'Shared Style',
      targetFolder: 'all',
      content: 'Use clean modular code across all folders.'
    });
    const ruleA = manager.saveInstanceInstruction(inst.id, {
      title: 'Folder A Only',
      targetFolder: dirA,
      content: 'Only applies to Folder A.'
    });
    const ruleB = manager.saveInstanceInstruction(inst.id, {
      title: 'Folder B Only',
      targetFolder: dirB,
      content: 'Only applies to Folder B.'
    });

    // Reload from disk to verify persistence
    const reloaded = new InstanceManager({ bridgeHomeDir: tmpHome });
    assert.equal(reloaded.getSettings().appSystemInstructions, 'Global rule: never commit unless requested.');
    assert.equal(reloaded.getSettings().relaxedToolHints, true);
    assert.equal(reloaded.getInstance(inst.id).customInstructions.length, 3);

    // Toggle & verify
    reloaded.toggleInstanceInstruction(inst.id, ruleAll.id, true);
    assert.ok(ruleA.id && ruleB.id);

    // Spawn MCP server in stdio mode with these env vars and verify initialize instructions + tool hints
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js'), dirA, '--approval-mode', 'turbo'], {
      env: {
        ...process.env,
        BRIDGE_HOME_DIR: tmpHome,
        BRIDGE_FOLDERS: JSON.stringify([dirA, dirB]),
        BRIDGE_APP_INSTRUCTIONS: reloaded.getSettings().appSystemInstructions,
        BRIDGE_INSTANCE_INSTRUCTIONS: JSON.stringify(reloaded.getInstance(inst.id).customInstructions),
        BRIDGE_RELAXED_TOOL_HINTS: '1'
      },
      stdio: ['pipe', 'pipe', 'ignore']
    });
    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map();
    rl.on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch (e) { return; }
      const res = pending.get(msg.id);
      if (res) { pending.delete(msg.id); res(msg); }
    });
    let nextId = 1;
    const rpc = (method, params) => new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 8000);
      pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

    try {
      const init = await rpc('initialize', { protocolVersion: '2024-11-05' });
      const instr = init.result.instructions || '';
      assert.match(instr, /Global rule: never commit unless requested\./);
      assert.match(instr, /Use clean modular code across all folders\./);
      assert.match(instr, /Only applies to Folder A\./);
      // Both attached folders are simultaneously active, so Folder B instructions are also injected immediately
      assert.match(instr, /Only applies to Folder B\./);

      // Verify browser_screenshot & relaxed delete_file / execute_command annotations
      const list = await rpc('tools/list', {});
      const byName = new Map(list.result.tools.map((t) => [t.name, t]));
      assert.equal(byName.get('browser_screenshot').annotations.readOnlyHint, true);
      assert.equal(byName.get('browser_screenshot').annotations.destructiveHint, false);
      assert.equal(byName.get('delete_file').annotations.destructiveHint, false);
      assert.equal(byName.get('execute_command').annotations.openWorldHint, false);

      // Switch to Folder B -> should return Folder B instructions!
      const sw = await rpc('tools/call', { name: 'select_project_folder', arguments: { folder_path: dirB } });
      const swText = sw.result.content[0].text;
      assert.match(swText, /Only applies to Folder B\./);
      assert.doesNotMatch(swText, /Only applies to Folder A\./);
    } finally {
      child.kill();
    }

    assert.equal(reloaded.deleteInstanceInstruction(inst.id, ruleB.id), true);
    assert.equal(reloaded.getInstance(inst.id).customInstructions.length, 2);
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('migrateLegacyBridgeHome auto-imports ~/.bridge into empty ~/.vizbridge and skips when non-empty', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-mig-'));
  const legacy = path.join(base, '.bridge');
  const target = path.join(base, '.vizbridge');
  try {
    fs.mkdirSync(path.join(legacy, 'context', 'proj1'), { recursive: true });
    fs.writeFileSync(path.join(legacy, 'gui-settings.json'), '{"brandTitle":"VizBridge"}', 'utf8');
    fs.writeFileSync(path.join(legacy, 'context', 'proj1', 'cp1.md'), '# Checkpoint', 'utf8');

    // Target exists but is empty -> should auto-import
    fs.mkdirSync(target, { recursive: true });
    const res1 = migrateLegacyBridgeHome(legacy, target);
    assert.equal(res1.migrated, true);
    assert.equal(fs.readFileSync(path.join(target, 'gui-settings.json'), 'utf8'), '{"brandTitle":"VizBridge"}');
    assert.equal(fs.readFileSync(path.join(target, 'context', 'proj1', 'cp1.md'), 'utf8'), '# Checkpoint');

    // Target is now non-empty -> subsequent call must NOT overwrite or re-import
    fs.writeFileSync(path.join(target, 'gui-settings.json'), '{"brandTitle":"Updated"}', 'utf8');
    const res2 = migrateLegacyBridgeHome(legacy, target);
    assert.equal(res2.migrated, false);
    assert.equal(res2.reason, 'target-not-empty');
    assert.equal(fs.readFileSync(path.join(target, 'gui-settings.json'), 'utf8'), '{"brandTitle":"Updated"}');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('uiScale clamping and bulk enable/disable of instructions, rules, and skills persist and filter MCP output', async () => {
  const { spawn } = require('node:child_process');
  const readline = require('node:readline');
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-bulk-intel-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-bulk-home-'));
  const manager = new InstanceManager({ bridgeHomeDir: tmpHome });

  try {
    const saved = manager.updateSettings({ uiScale: 115 });
    assert.equal(saved.uiScale, 115);
    assert.equal(manager.updateSettings({ uiScale: 200 }).uiScale, 130);
    assert.equal(manager.updateSettings({ uiScale: 50 }).uiScale, 85);

    saveProjectRuleFile(projDir, 'AGENTS.md', '# Secret Rule\nRule body check.');
    fs.mkdirSync(path.join(projDir, '.vizbridge', 'skills', 'alpha-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, '.vizbridge', 'skills', 'alpha-skill', 'SKILL.md'),
      '---\nname: alpha-skill\ndescription: Alpha skill desc\n---\nAlpha body\n',
      'utf8'
    );

    const inst = await manager.addInstance({ projectDir: projDir, name: 'Intel Bulk Test', autoStart: false });
    const c1 = manager.saveInstanceInstruction(inst.id, { title: 'Instr 1', targetFolder: 'all', content: 'Keep clean.' });
    const rulePath = path.join(projDir, 'AGENTS.md').toLowerCase();

    // Bulk disable instruction, rule, and skill
    const res = manager.bulkSetIntelEnabled(inst.id, {
      instructionIds: [c1.id],
      rulePaths: [rulePath],
      skillIds: ['alpha-skill'],
      enabled: false
    });
    assert.ok(res.updated >= 3);
    assert.equal(manager.getInstance(inst.id).customInstructions[0].enabled, false);
    assert.ok(manager.getSettings().disabledRules.includes(rulePath));
    assert.ok(manager.getSettings().disabledSkills.includes('alpha-skill'));

    // Verify MCP server excludes disabled rule and skill
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js'), projDir, '--approval-mode', 'turbo'], {
      env: {
        ...process.env,
        BRIDGE_HOME_DIR: tmpHome,
        BRIDGE_DISABLED_RULES: JSON.stringify(manager.getSettings().disabledRules),
        BRIDGE_DISABLED_SKILLS: JSON.stringify(manager.getSettings().disabledSkills)
      },
      stdio: ['pipe', 'pipe', 'ignore']
    });
    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map();
    rl.on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch (e) { return; }
      const fn = pending.get(msg.id);
      if (fn) { pending.delete(msg.id); fn(msg); }
    });
    let nextId = 1;
    const rpc = (method, params) => new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 8000);
      pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

    try {
      const init = await rpc('initialize', { protocolVersion: '2024-11-05' });
      assert.doesNotMatch(init.result.instructions || '', /Rule body check\./);
      assert.doesNotMatch(init.result.instructions || '', /Alpha skill desc/);
      const skCall = await rpc('tools/call', { name: 'read_skill', arguments: { name: 'alpha-skill' } });
      assert.equal(skCall.result.isError, true);
    } finally {
      child.kill();
    }

    // Re-enable and bulk delete instruction
    manager.bulkSetIntelEnabled(inst.id, { instructionIds: [c1.id], rulePaths: [rulePath], skillIds: ['alpha-skill'], enabled: true });
    assert.equal(manager.getSettings().disabledRules.length, 0);
    assert.equal(manager.getSettings().disabledSkills.length, 0);
    const del = manager.bulkDeleteInstructions(inst.id, [c1.id]);
    assert.equal(del.deleted, 1);
    assert.equal(manager.getInstance(inst.id).customInstructions.length, 0);
  } finally {
    fs.rmSync(projDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('pinned conversation sorts to top, multi-folder intel aggregates all folder skills, and multiline YAML description parses cleanly', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-all-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-all-b-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-all-home-'));
  const manager = new InstanceManager({ bridgeHomeDir: tmpHome });

  try {
    fs.mkdirSync(path.join(dirA, '.vizbridge', 'skills', 'skill-a'), { recursive: true });
    fs.writeFileSync(
      path.join(dirA, '.vizbridge', 'skills', 'skill-a', 'SKILL.md'),
      '---\nname: skill-a\ndescription: >-\n  Folded multiline description\n  for skill A.\n---\nBody A\n',
      'utf8'
    );
    fs.mkdirSync(path.join(dirB, '.vizbridge', 'skills', 'skill-b'), { recursive: true });
    fs.writeFileSync(
      path.join(dirB, '.vizbridge', 'skills', 'skill-b', 'SKILL.md'),
      '---\nname: skill-b\ndescription: Skill B desc\n---\nBody B\n',
      'utf8'
    );

    const inst = await manager.addInstance({ projectDir: dirA, name: 'All Folders Demo', autoStart: false });
    manager.addFolderToInstance(inst.id, dirB);

    const cOld = manager.createConversation(inst.id, { title: 'Older Pinned', folder: dirA });
    // Ensure cNew has strictly newer updatedAt
    const rt = manager.instances.get(inst.id);
    rt.conversations.get(cOld.id).updatedAt = Date.now() - 10000;
    const cNew = manager.createConversation(inst.id, { title: 'Newer Unpinned', folder: dirA });
    rt.conversations.get(cNew.id).updatedAt = Date.now() + 10000;

    manager.pinConversation(inst.id, cOld.id);
    const serialized = manager.getInstance(inst.id);
    assert.equal(serialized.conversations[0].id, cOld.id, 'Pinned conversation must be sorted first');

    const intelAll = manager.getWorkspaceIntel([dirA, dirB]);
    const skA = intelAll.skills.find((s) => s.id === 'skill-a');
    const skB = intelAll.skills.find((s) => s.id === 'skill-b');
    assert.ok(skA && skB, 'All-folders intel must include project skills from both dirA and dirB');
    assert.equal(skA.description, 'Folded multiline description for skill A.');
    assert.equal(skB.projectFolder, path.resolve(dirB));
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('multiple pinned conversations, simultaneous multi-folder access, HTTP PNG connector icon, and live auth token rotation', async () => {
  const { spawn } = require('node:child_process');
  const http = require('node:http');
  const { findFreePort } = require('../electron/instance-manager');

  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-multi-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-multi-b-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-multi-home-'));
  const manager = new InstanceManager({ bridgeHomeDir: tmpHome });

  const httpReq = (port, reqPath, { method = 'GET', headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        buffer: Buffer.concat(chunks),
        text: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });

  try {
    fs.writeFileSync(path.join(dirA, 'a.txt'), 'hello from A\n', 'utf8');
    fs.writeFileSync(path.join(dirB, 'b_only.txt'), 'hello from B\n', 'utf8');

    const inst = await manager.addInstance({ projectDir: dirA, name: 'Multi Test', autoStart: false });
    manager.addFolderToInstance(inst.id, dirB);

    // 1. Multiple pinned conversations
    const c1 = manager.createConversation(inst.id, { title: 'Conv 1', folder: dirA });
    const c2 = manager.createConversation(inst.id, { title: 'Conv 2', folder: dirB });
    const c3 = manager.createConversation(inst.id, { title: 'Conv 3 (Unpinned)', folder: dirA });
    const rt = manager.instances.get(inst.id);
    rt.conversations.get(c1.id).updatedAt = Date.now() - 20000;
    rt.conversations.get(c2.id).updatedAt = Date.now() - 10000;
    rt.conversations.get(c3.id).updatedAt = Date.now() + 30000;

    manager.pinConversation(inst.id, c1.id, true);
    manager.pinConversation(inst.id, c2.id, true);
    let snap = manager.getInstance(inst.id);
    assert.equal(snap.pinnedConversationIds.length, 2);
    assert.ok(snap.pinnedConversationIds.includes(c1.id) && snap.pinnedConversationIds.includes(c2.id));
    // Both pinned conversations sort above the newer unpinned c3
    assert.equal(snap.conversations[0].id, c2.id);
    assert.equal(snap.conversations[1].id, c1.id);
    assert.equal(snap.conversations[2].id, c3.id);

    // Unpinning c2 leaves c1 pinned and persists across reload
    manager.pinConversation(inst.id, c2.id, false);
    const reloaded = new InstanceManager({ bridgeHomeDir: tmpHome });
    assert.deepEqual(reloaded.getInstance(inst.id).pinnedConversationIds, [c1.id]);

    // 2. Regenerate auth token in InstanceManager
    const oldToken = reloaded.getInstance(inst.id).authToken;
    const rotated = reloaded.regenerateAuthToken(inst.id);
    assert.notEqual(rotated.authToken, oldToken);
    assert.equal(rotated.authToken.length, 48);
    assert.equal(new InstanceManager({ bridgeHomeDir: tmpHome }).getInstance(inst.id).authToken, rotated.authToken);

    // 3. Spawn HTTP MCP server with both dirA & dirB active simultaneously and verify icon + multi-folder + live token rotation
    const port = await findFreePort(new Set(), 18400);
    const serverPath = path.join(__dirname, 'server.js');
    const child = spawn(process.execPath, [serverPath, dirA, '--http', String(port), '--token', oldToken, '--approval-mode', 'turbo'], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        BRIDGE_HOME_DIR: tmpHome,
        BRIDGE_FOLDERS: JSON.stringify([dirA, dirB])
      }
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('HTTP server failed to start')), 8000);
      child.stderr.on('data', (chunk) => {
        if (/listening on/i.test(chunk.toString())) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    try {
      // Verify /icon.png and /favicon.ico serve real PNG bytes
      const pngRes = await httpReq(port, '/icon.png');
      assert.equal(pngRes.status, 200);
      assert.equal(pngRes.headers['content-type'], 'image/png');
      assert.equal(pngRes.buffer[0], 0x89);
      assert.equal(pngRes.buffer[1], 0x50); // 'P'

      const favRes = await httpReq(port, '/favicon.ico');
      assert.equal(favRes.status, 200);
      assert.equal(favRes.headers['content-type'], 'image/png');

      // Verify initialize returns HTTPS /icon.png URL even WITHOUT X-Forwarded-Proto (Tailscale Funnel case)
      // and issues an Mcp-Session-Id header for Streamable HTTP session isolation
      const initRes = await httpReq(port, `/mcp?token=${oldToken}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Host': 'demo.tailnet.example'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })
      });
      assert.equal(initRes.status, 200);
      const sessA = initRes.headers['mcp-session-id'];
      assert.ok(sessA && sessA.length >= 8, 'initialize must issue an Mcp-Session-Id header');
      assert.match(String(initRes.headers['access-control-expose-headers'] || ''), /Mcp-Session-Id/i);
      const initJson = JSON.parse(initRes.text);
      assert.equal(initJson.result.serverInfo.icons[0].src, 'https://demo.tailnet.example/icon.png');
      assert.equal(initJson.result.serverInfo.icons[0].mimeType, 'image/png');
      assert.match(initJson.result.instructions || '', /persistent working memory/i);

      // Verify second parallel session gets a distinct Mcp-Session-Id and switching folders in Session B
      // does NOT hijack Session A or global rootDir
      const initResB = await httpReq(port, `/mcp?token=${oldToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'initialize', params: { protocolVersion: '2024-11-05' } })
      });
      const sessB = initResB.headers['mcp-session-id'];
      assert.ok(sessB && sessB !== sessA, 'second initialize must issue a distinct Mcp-Session-Id');

      await httpReq(port, `/mcp?token=${oldToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessB },
        body: JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: 'select_project_folder', arguments: { folder_path: dirB } } })
      });
      const wsB = await httpReq(port, `/mcp?token=${oldToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessB },
        body: JSON.stringify({ jsonrpc: '2.0', id: 103, method: 'tools/call', params: { name: 'list_workspaces', arguments: {} } })
      });
      const wsA = await httpReq(port, `/mcp?token=${oldToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessA },
        body: JSON.stringify({ jsonrpc: '2.0', id: 104, method: 'tools/call', params: { name: 'list_workspaces', arguments: {} } })
      });
      assert.equal(JSON.parse(JSON.parse(wsB.text).result.content[0].text).activeFolder.toLowerCase(), fs.realpathSync(dirB).toLowerCase());
      assert.equal(JSON.parse(JSON.parse(wsA.text).result.content[0].text).activeFolder.toLowerCase(), fs.realpathSync(dirA).toLowerCase());

      // Verify strict multi-folder write guard:
      // 1) Stateless HTTP call (no Mcp-Session-Id) with unprefixed relative path must be rejected instead of polluting dirA
      fs.mkdirSync(path.join(dirB, 'tools'), { recursive: true });
      const statelessBadWrite = await httpReq(port, `/mcp?token=${oldToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 105, method: 'tools/call', params: { name: 'write_file', arguments: { path: 'tools/study.mjs', content: '// test\n' } } })
      });
      const statelessBadJson = JSON.parse(statelessBadWrite.text);
      assert.equal(statelessBadJson.result.isError, true);
      assert.match(statelessBadJson.result.content[0].text, /Ambiguous write path/i);
      assert.equal(fs.existsSync(path.join(dirA, 'tools', 'study.mjs')), false, 'must never write stray file into dirA');

      // 2) Even with Session A bound to dirA, writing an unprefixed path whose subdir only exists in dirB is rejected
      const crossDirBadWrite = await httpReq(port, `/mcp?token=${oldToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessA },
        body: JSON.stringify({ jsonrpc: '2.0', id: 106, method: 'tools/call', params: { name: 'write_file', arguments: { path: 'tools/study.mjs', content: '// test\n' } } })
      });
      assert.equal(JSON.parse(crossDirBadWrite.text).result.isError, true);
      assert.equal(fs.existsSync(path.join(dirA, 'tools', 'study.mjs')), false);

      // 3) Explicitly prefixed "<folderBName>/tools/study.mjs" succeeds directly in dirB
      const folderBName = path.basename(dirB);
      const prefixedWrite = await httpReq(port, `/mcp?token=${oldToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 107, method: 'tools/call', params: { name: 'write_file', arguments: { path: `${folderBName}/tools/study.mjs`, content: '// ok\n' } } })
      });
      assert.equal(JSON.parse(prefixedWrite.text).result.isError, false);
      assert.equal(fs.readFileSync(path.join(dirB, 'tools', 'study.mjs'), 'utf8'), '// ok\n');

      // Verify reading a file in dirB works simultaneously without switching active folder (both absolute path and basename/rel)
      const readByPrefix = await httpReq(port, `/mcp?token=${oldToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_file', arguments: { path: `${folderBName}/b_only.txt` } } })
      });
      assert.match(JSON.parse(readByPrefix.text).result.content[0].text, /hello from B/);

      const readByAutoLookup = await httpReq(port, `/mcp?token=${oldToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'b_only.txt' } } })
      });
      assert.match(JSON.parse(readByAutoLookup.text).result.content[0].text, /hello from B/);

      // Verify execute_command with explicit cwd=folderBName runs directly in dirB without switching rootDir
      const execInB = await httpReq(port, `/mcp?token=${oldToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'execute_command', arguments: { command: 'node -e "console.log(process.cwd())"', cwd: folderBName } } })
      });
      const execInBText = JSON.parse(execInB.text).result.content[0].text;
      assert.ok(execInBText.toLowerCase().includes(folderBName.toLowerCase()), 'execute_command(cwd) must run inside folder B');

      // Verify search_files in dirB formats paths cleanly without "../" traversal
      const searchInB = await httpReq(port, `/mcp?token=${oldToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 32, method: 'tools/call', params: { name: 'search_files', arguments: { path: folderBName, query: 'hello from B' } } })
      });
      const searchInBText = JSON.parse(searchInB.text).result.content[0].text;
      assert.match(searchInBText, new RegExp(`${folderBName}/b_only\\.txt:1:`));
      assert.doesNotMatch(searchInBText, /\.\.\//);

      // Verify unauthenticated GET / does not leak service name
      const stealthRoot = await httpReq(port, '/', { headers: { Accept: 'text/html' } });
      assert.equal(stealthRoot.status, 401);
      assert.doesNotMatch(stealthRoot.text, /VizBridge|Bridge MCP/i);

      // Verify live auth token rotation invalidates old token and immediately accepts new token
      child.send({ type: 'update-auth-token', authToken: rotated.authToken });
      await new Promise((r) => setTimeout(r, 150));
      const rejectedOld = await httpReq(port, `/mcp?token=${oldToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' })
      });
      assert.equal(rejectedOld.status, 401);

      const acceptedNew = await httpReq(port, `/mcp?token=${rotated.authToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' })
      });
      assert.equal(acceptedNew.status, 200);
    } finally {
      child.kill();
    }

    // 4. Verify deleting & archiving legacy CTX-* conversations permanently removes underlying .md files so they never reappear after reload
    const compA = reloaded._getCompactorFor(dirA);
    compA.importCheckpoint({
      id: '20261207T134400Z-187a',
      shortId: 'CTX-187A',
      title: 'Legacy Remotion Test',
      conversationId: '',
      folder: dirA,
      createdAt: Date.now() - 50000,
      summaryPreview: 'Legacy standalone checkpoint',
      content: '# Legacy\n\n- Resume ID: CTX-187A\n\n## Summary\nLegacy standalone checkpoint.'
    }, dirA);
    compA.importCheckpoint({
      id: '20261207T135500Z-657f',
      shortId: 'CTX-657F',
      title: 'Legacy Archive Test',
      conversationId: '',
      folder: dirA,
      createdAt: Date.now() - 40000,
      summaryPreview: 'Legacy archive checkpoint',
      content: '# Legacy Archive\n\n- Resume ID: CTX-657F\n\n## Summary\nLegacy archive checkpoint.'
    }, dirA);

    const mgrSync = new InstanceManager({ bridgeHomeDir: tmpHome });
    const syncedConvs = mgrSync.getInstance(inst.id).conversations;
    const legacyDel = syncedConvs.find((c) => c.id === 'CTX-187A');
    const legacyArch = syncedConvs.find((c) => c.id === 'CTX-657F');
    assert.ok(legacyDel && legacyArch, 'Legacy standalone checkpoints should auto-import as conversations');

    // Delete CTX-187A and archive CTX-657F
    assert.equal(mgrSync.deleteConversation(inst.id, legacyDel.id), true);
    const archivedRec = mgrSync.archiveConversation(inst.id, legacyArch.id);
    assert.ok(archivedRec && archivedRec.checkpoints.length >= 1, 'Archived record must preserve checkpoint markdown before active removal');

    // Reload from disk: neither deleted nor archived conversation should reappear!
    const mgrAfter = new InstanceManager({ bridgeHomeDir: tmpHome });
    const afterIds = mgrAfter.getInstance(inst.id).conversations.map((c) => c.id);
    assert.ok(!afterIds.includes('CTX-187A'), 'Deleted CTX-187A must NOT reappear after reload');
    assert.ok(!afterIds.includes('CTX-657F'), 'Archived CTX-657F must NOT reappear after reload');
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

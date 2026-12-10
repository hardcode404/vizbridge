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
      assert.doesNotMatch(instr, /Only applies to Folder B\./);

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

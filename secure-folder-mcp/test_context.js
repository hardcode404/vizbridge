'use strict';

// Run with Node >=18: node --test secure-folder-mcp/test_context.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, rm, readdir, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const { createContextCompactor, DEFAULT_BUDGET_TOKENS } = require('./context-compactor');

const SUMMARY = 'Goal: add a date helper. Done: created src/date.js and wired it into app.js. Left: tests.';

async function tempDirs() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-ctx-root-'));
  const store = await mkdtemp(path.join(os.tmpdir(), 'bridge-ctx-store-'));
  return { root, store, cleanup: () => Promise.all([rm(root, { recursive: true, force: true }), rm(store, { recursive: true, force: true })]) };
}

test('default budget is 512k tokens', async (t) => {
  const { root, store, cleanup } = await tempDirs();
  t.after(cleanup);
  assert.equal(DEFAULT_BUDGET_TOKENS, 512000);
  const c = createContextCompactor({ getRoot: () => root, storeDir: store });
  assert.equal(c.usage().budget, 512000);
});

test('meter emits passive elevated metadata once at 70%, then repeats near_limit metadata at 90% every few calls', async (t) => {
  const { root, store, cleanup } = await tempDirs();
  t.after(cleanup);
  const c = createContextCompactor({ getRoot: () => root, storeDir: store, budgetTokens: 1000, idleResetMinutes: 0 });

  assert.equal(c.recordCall('read_file', { path: 'a' }, 'x'.repeat(1000), false), ''); // ~25%
  const warnMeta = c.recordCall('read_file', { path: 'a' }, 'x'.repeat(2000), false); // ~75%
  assert.match(warnMeta, /\[VizBridge\] context_budget: \d+% \([^)]+\) \| status: elevated/);
  assert.doesNotMatch(warnMeta, /Before doing|call `compact_context`|URGENT/i);
  assert.equal(c.recordCall('read_file', { path: 'a' }, 'x', false), ''); // warned already
  const nearMeta = c.recordCall('read_file', { path: 'a' }, 'x'.repeat(800), false); // ~95%
  assert.match(nearMeta, /\[VizBridge\] context_budget: \d+% \([^)]+\) \| status: near_limit/);
  assert.doesNotMatch(nearMeta, /Before doing|Then tell|URGENT/i);
  for (let i = 0; i < 4; i++) assert.equal(c.recordCall('read_file', { path: 'a' }, 'x', false), '');
  assert.match(c.recordCall('read_file', { path: 'a' }, 'x', false), /status: near_limit/);
});

test('budget 0 disables notices', async (t) => {
  const { root, store, cleanup } = await tempDirs();
  t.after(cleanup);
  const c = createContextCompactor({ getRoot: () => root, storeDir: store, budgetTokens: 0 });
  assert.equal(c.recordCall('read_file', {}, 'x'.repeat(100000), false), '');
});

test('compact saves a checkpoint with short Resume ID, title, collected facts and resets the meter', async (t) => {
  const { root, store, cleanup } = await tempDirs();
  t.after(cleanup);
  const c = createContextCompactor({
    getRoot: () => root,
    storeDir: store,
    budgetTokens: 1000,
    getPlan: () => [{ id: 1, task: 'Write helper', completed: true }, { id: 2, task: 'Add tests', completed: false }],
    getJobs: () => [{ id: 3, status: 'running', command: 'npm run dev' }]
  });
  c.recordCall('write_file', { path: 'src/date.js', content: 'x' }, 'Created', false);
  c.recordCall('write_files', { files: [{ path: 'src/a.js' }, { path: 'src/b.js' }] }, 'ok', false);
  c.recordCall('write_file', { path: 'src/failed.js' }, 'Error: denied', true);
  c.recordCall('execute_command', { command: 'npm test' }, 'pass', false);
  c.recordCall('read_file', {}, 'x'.repeat(3000), false);
  assert.ok(c.usage().tokens > 700);

  assert.throws(() => c.compact({ summary: 'short' }), /summary is required/);
  const out = c.compact({
    title: 'Date Helper Milestone',
    conversation_id: 'CONV-A4C2',
    summary: SUMMARY,
    next_steps: ['Write tests'],
    key_files: ['src/date.js - helper']
  });
  assert.match(out, /Living conversation memory updated \(CONV-A4C2 — "Date Helper Milestone", \d+ tokens summarized\)/);
  assert.match(out, /src\/date\.js \(written\)/);
  assert.match(out, /src\/b\.js \(written\)/);
  assert.doesNotMatch(out, /failed\.js/);
  assert.match(out, /\[x\] 1\. Write helper/);
  assert.match(out, /ok: npm test/);
  assert.match(out, /#3 \[running\] npm run dev/);
  assert.match(out, /- Write tests/);
  assert.equal(c.usage().tokens, 0);
  assert.equal(c.listCheckpoints().length, 1);

  // Overwrite in place: updating the same conversation keeps 1 permanent living file
  c.compact({
    title: 'Date Helper Milestone',
    conversation_id: 'CONV-A4C2',
    summary: SUMMARY + ' Updated in place.'
  });
  assert.equal(c.listCheckpoints().length, 1);

  const entries = c.listCheckpointEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].title, 'Date Helper Milestone');
  assert.equal(entries[0].conversationId, 'CONV-A4C2');
  assert.equal(entries[0].shortId, 'CONV-A4C2');
});

test('resume resolves by latest or explicit ID, blocks listing other conversations, and rejects bad ids', async (t) => {
  const { root, store, cleanup } = await tempDirs();
  t.after(cleanup);
  let clock = Date.parse('2026-11-23T10:00:00Z');
  const c = createContextCompactor({ getRoot: () => root, storeDir: store, now: () => clock });
  assert.match(c.resume({}), /No saved conversation context found/);
  c.compact({ title: 'First Task', conversation_id: 'CONV-1111', summary: SUMMARY + ' first' });
  clock += 60000;
  c.compact({ title: 'Second Task', conversation_id: 'CONV-2222', summary: SUMMARY + ' second' });

  const latest = c.resume({});
  assert.match(latest, /Resuming conversation/);
  assert.match(latest, /second/);

  const entries = c.listCheckpointEntries();
  const first = entries[0];
  assert.match(c.resume({ checkpoint_id: first.id }), /first/);
  assert.match(c.resume({ checkpoint_id: first.shortId }), /first/);
  assert.match(c.resume({ conversation_id: 'CONV-1111' }), /first/);

  // Privacy: listing other conversations must be refused and must NOT expose titles or IDs
  const listResp = c.resume({ list: true });
  assert.match(listResp, /disabled for privacy/i);
  assert.doesNotMatch(listResp, /First Task/);
  assert.doesNotMatch(listResp, /CONV-1111/);

  assert.throws(() => c.resume({ checkpoint_id: '../../etc/passwd' }), /Invalid conversation_id/);
  assert.throws(() => c.resume({ checkpoint_id: 'nope' }), /not found/);
});

test('checkpoints are kept per project and pruned to 40', async (t) => {
  const { root, store, cleanup } = await tempDirs();
  t.after(cleanup);
  let current = root;
  let clock = Date.parse('2026-11-23T10:00:00Z');
  const c = createContextCompactor({ getRoot: () => current, storeDir: store, now: () => clock });
  for (let i = 0; i < 43; i++) { clock += 1000; c.compact({ summary: `${SUMMARY} #${i}` }); }
  assert.equal(c.listCheckpoints().length, 40);
  current = path.join(root, 'other');
  assert.equal(c.listCheckpoints().length, 0);
  assert.equal((await readdir(store)).length, 1);
});

test('idle gap resets the meter (new chat heuristic)', async (t) => {
  const { root, store, cleanup } = await tempDirs();
  t.after(cleanup);
  let clock = 0;
  const c = createContextCompactor({ getRoot: () => root, storeDir: store, idleResetMinutes: 60, now: () => clock });
  clock = 1;
  c.recordCall('read_file', {}, 'x'.repeat(4000), false);
  const before = c.usage().tokens;
  clock += 61 * 60000;
  c.recordCall('read_file', {}, 'x', false);
  assert.ok(c.usage().tokens < before);
});

test('per-conversation context meters stay isolated across conversations', async (t) => {
  const { root, store, cleanup } = await tempDirs();
  t.after(cleanup);
  let activeConvId = 'CONV-AAAA';
  const c = createContextCompactor({
    getRoot: () => root,
    storeDir: store,
    budgetTokens: 2000,
    idleResetMinutes: 0,
    getConversation: () => ({ id: activeConvId })
  });

  // Record traffic in CONV-AAAA
  c.recordCall('read_file', { path: 'a.js' }, 'a'.repeat(1600), false);
  const aTokens = c.usage('CONV-AAAA').tokens;
  assert.ok(aTokens > 350);
  assert.equal(c.usage('CONV-BBBB').tokens, 0);

  // Switch active conversation to CONV-BBBB and record smaller traffic
  activeConvId = 'CONV-BBBB';
  c.recordCall('read_file', { path: 'b.js' }, 'b'.repeat(400), false);
  const bTokens = c.usage('CONV-BBBB').tokens;
  assert.ok(bTokens > 80 && bTokens < aTokens);
  assert.equal(c.usage('CONV-AAAA').tokens, aTokens);

  // Compacting CONV-AAAA resets only CONV-AAAA, leaving CONV-BBBB untouched
  c.compact({ conversation_id: 'CONV-AAAA', title: 'Conv A', summary: SUMMARY });
  assert.equal(c.usage('CONV-AAAA').tokens, 0);
  assert.equal(c.usage('CONV-BBBB').tokens, bTokens);

  // Resetting CONV-BBBB clears CONV-BBBB
  c.resetMeter('CONV-BBBB');
  assert.equal(c.usage('CONV-BBBB').tokens, 0);
});

test('server exposes VizBridge branding, CRLF-safe edit_file, capped list_directory, and context resume over stdio', async (t) => {
  const { root, store, cleanup } = await tempDirs();
  t.after(cleanup);
  // Seed a CRLF file and a folder with 40 files to test capping
  await writeFile(path.join(root, 'crlf.txt'), 'line1\r\nline2\r\nline3\r\n', 'utf8');
  for (let i = 0; i < 32; i++) {
    await writeFile(path.join(root, `item_${String(i).padStart(2, '0')}.txt`), 'ok', 'utf8');
  }

  const child = spawn(process.execPath, [path.join(__dirname, 'server.js'), root, '--approval-mode', 'turbo', '--context-budget', '200'], {
    env: { ...process.env, BRIDGE_CONTEXT_DIR: store, BRIDGE_LIST_DIR_MAX_PER_FOLDER: '10' },
    stdio: ['pipe', 'pipe', 'ignore']
  });
  t.after(() => child.kill());
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', line => {
    let msg;
    try { msg = JSON.parse(line); } catch (e) { return; }
    const resolve = pending.get(msg.id);
    if (resolve) { pending.delete(msg.id); resolve(msg); }
  });
  let nextId = 1;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 10000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result.content[0].text;

  const init = await rpc('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(init.result.serverInfo.name, 'VizBridge');
  assert.equal(init.result.serverInfo.title, 'VizBridge');
  assert.ok(Array.isArray(init.result.serverInfo.icons) && init.result.serverInfo.icons.length > 0);

  // Verify CRLF-safe edit_file with LF target
  const edited = await call('edit_file', { path: 'crlf.txt', target: 'line1\nline2', replacement: 'line1\nLINE_TWO' });
  assert.match(edited, /has been updated/);

  // Verify list_directory caps entries per folder
  const listing = await call('list_directory', { path: '.', depth: 1 });
  assert.match(listing, /\[MORE\] \.\/ \(\+\d+ more items omitted/);

  const written = await call('write_file', { path: 'notes.txt', content: 'y'.repeat(800) });
  assert.match(written, /Created file/);
  assert.match(written, /\[VizBridge\] context_budget: \d+% \([^)]+\) \| status: near_limit/);
  assert.doesNotMatch(written, /URGENT|Before doing anything else|Then tell the user/i);
  const read = await call('read_file', { path: 'notes.txt' });
  assert.doesNotMatch(read, /context_budget:/);

  const compacted = await call('compact_context', { title: 'Notes Checkpoint', summary: SUMMARY, next_steps: ['Write tests'] });
  assert.match(compacted, /Living conversation memory updated/);
  const shortMatch = compacted.match(/conversation_id: "(CONV-[0-9A-F]{4})"/);
  assert.ok(shortMatch, 'Expected unique CONV-XXXX ID in compact output');
  const convId1 = shortMatch[1];

  // Calling start_conversation WITHOUT new_conversation=true must reuse the active conversation (no duplicates)
  const reusedRaw = await call('start_conversation', { title: 'Attempted Duplicate' });
  const reused = JSON.parse(reusedRaw);
  assert.equal(reused.conversation_id, convId1);
  assert.equal(reused.reused, true);

  // Calling start_conversation WITH new_conversation=true creates a second unique CONV-XXXX conversation
  const freshRaw = await call('start_conversation', { title: 'Fresh Chat', new_conversation: true });
  const fresh = JSON.parse(freshRaw);
  assert.match(fresh.conversation_id, /^CONV-[0-9A-F]{4}$/);
  assert.notEqual(fresh.conversation_id, convId1);
  assert.equal(fresh.created, true);

  // Calling resume_context with explicit ID switches back & loads its living context (without imperative boilerplate)
  const resumedById = await call('resume_context', { conversation_id: convId1 });
  assert.match(resumedById, /Resuming conversation/);
  assert.match(resumedById, /Notes Checkpoint/);
  assert.doesNotMatch(resumedById, /Treat the living context|verify current files/i);

  // Calling resume_context with NO args automatically opens the latest conversation
  const resumedLatest = await call('resume_context', {});
  assert.match(resumedLatest, /Resuming latest conversation|Resuming conversation/);
  assert.doesNotMatch(resumedLatest, /Continue from "Next steps"|verify current state/i);

  // Privacy: list=true must be blocked and not leak conversation titles/IDs
  const listBlocked = await call('resume_context', { list: true });
  assert.match(listBlocked, /disabled for privacy/i);
  assert.doesNotMatch(listBlocked, /Notes Checkpoint/);

  const prompt = await rpc('prompts/get', { name: 'resume_session' });
  assert.match(prompt.result.messages[0].content.text, /Resuming conversation/);
});

test('checkpoints isolate commands and background jobs per folder', async (t) => {
  const { root, store, cleanup } = await tempDirs();
  const rootB = await mkdtemp(path.join(os.tmpdir(), 'bridge-ctx-root-b-'));
  t.after(async () => {
    await cleanup();
    await rm(rootB, { recursive: true, force: true });
  });

  const c = createContextCompactor({
    getRoot: () => root,
    storeDir: store,
    budgetTokens: 5000,
    getJobs: () => [
      { id: 1, status: 'running', command: 'node dev-a.mjs', cwd: root },
      { id: 2, status: 'running', command: 'node dev-b.mjs', cwd: rootB }
    ]
  });

  c.recordCall('execute_command', { command: 'npm run test-a' }, 'ok', false, 0, 'CONV-AAAA', { folder: root });
  c.recordCall('execute_command', { command: 'npm run test-b' }, 'ok', false, 0, 'CONV-BBBB', { folder: rootB });

  const outA = c.compact({ conversation_id: 'CONV-AAAA', folder: root, title: 'Folder A', summary: SUMMARY });
  const outB = c.compact({ conversation_id: 'CONV-BBBB', folder: rootB, title: 'Folder B', summary: SUMMARY });

  assert.match(outA, /npm run test-a/);
  assert.doesNotMatch(outA, /npm run test-b/);
  assert.match(outA, /node dev-a\.mjs/);
  assert.doesNotMatch(outA, /node dev-b\.mjs/);

  assert.match(outB, /npm run test-b/);
  assert.doesNotMatch(outB, /npm run test-a/);
  assert.match(outB, /node dev-b\.mjs/);
  assert.doesNotMatch(outB, /node dev-a\.mjs/);
});

test('multi-folder HTTP server isolates context meters and conversations across folders even on pooled/unbound sessions', async (t) => {
  const http = require('node:http');
  const { findFreePort } = require('../electron/instance-manager');
  const dirA = await mkdtemp(path.join(os.tmpdir(), 'bridge-iso-a-'));
  const dirB = await mkdtemp(path.join(os.tmpdir(), 'bridge-iso-b-'));
  const store = await mkdtemp(path.join(os.tmpdir(), 'bridge-iso-store-'));
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'bridge-iso-home-'));
  t.after(() => Promise.all([
    rm(dirA, { recursive: true, force: true }),
    rm(dirB, { recursive: true, force: true }),
    rm(store, { recursive: true, force: true }),
    rm(tmpHome, { recursive: true, force: true })
  ]));

  await writeFile(path.join(dirA, 'big.txt'), 'A'.repeat(1600), 'utf8');
  await writeFile(path.join(dirB, 'small.txt'), 'hello from B\n', 'utf8');

  const port = await findFreePort(new Set(), 18600);
  const token = 'test-iso-token-12345';
  const child = spawn(process.execPath, [
    path.join(__dirname, 'server.js'),
    dirA,
    '--http', String(port),
    '--token', token,
    '--approval-mode', 'turbo',
    '--context-budget', '250'
  ], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      BRIDGE_HOME_DIR: tmpHome,
      BRIDGE_CONTEXT_DIR: store,
      BRIDGE_FOLDERS: JSON.stringify([dirA, dirB])
    }
  });
  t.after(() => child.kill());

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('HTTP server startup timeout')), 10000);
    const onData = (chunk) => {
      if (String(chunk).includes(String(port)) || String(chunk).includes('listening')) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Server exited early: ${code}`)); });
  });

  const rpcHttp = (body, sessionId = '') => new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
      'Content-Length': Buffer.byteLength(payload)
    };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    const req = http.request({ hostname: '127.0.0.1', port, path: '/mcp', method: 'POST', headers }, (res) => {
      let out = '';
      res.on('data', (d) => { out += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(out) }));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });

  const baseA = path.basename(dirA);
  const baseB = path.basename(dirB);

  // Hydrate and pin a near-full conversation in Folder A (simulating an active 98% chat in another folder)
  child.send({
    type: 'hydrate-conversations',
    conversations: [{
      id: 'CONV-AAAA',
      title: 'Folder A Full Chat',
      folder: dirA,
      createdAt: Date.now() - 1000,
      updatedAt: Date.now(),
      contextUsage: { tokens: 245, calls: 5, lastCallAt: Date.now() }
    }]
  });
  child.send({ type: 'set-pinned-conversations', conversationIds: ['CONV-AAAA'] });
  await new Promise((r) => setTimeout(r, 150));

  // 1. Pooled/stateless call targeting Folder B must NOT inherit Folder A's near_limit notice!
  const readB = await rpcHttp({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'read_file', arguments: { path: `${baseB}/small.txt` } }
  });
  const readBText = readB.json.result.content[0].text;
  assert.match(readBText, /hello from B/);
  assert.doesNotMatch(readBText, /context_budget:|CONV-AAAA|near_limit/);

  // 2. Call targeting Folder A DOES get Folder A's passive near_limit metadata (with Folder A scope)
  const readA = await rpcHttp({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'read_file', arguments: { path: `${baseA}/big.txt` } }
  });
  const readAText = readA.json.result.content[0].text;
  assert.match(readAText, new RegExp(`\\[VizBridge\\] context_budget: \\d+% \\([^)]+\\) \\| status: near_limit \\| conv: CONV-AAAA \\(${baseA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`));

  // 3. Writing a file in Folder B while Folder A's conversation is pinned creates/routes to a Folder B conversation, not CONV-AAAA
  const writeB = await rpcHttp({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'write_file', arguments: { path: `${baseB}/created.txt`, content: 'isolated\n' } }
  });
  const writeBText = writeB.json.result.content[0].text;
  assert.match(writeBText, /Created file/);
  assert.doesNotMatch(writeBText, /CONV-AAAA|near_limit/);

  // 4. Compacting in Folder B saves under Folder B with its own CONV ID (not CONV-AAAA)
  const compactB = await rpcHttp({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'compact_context', arguments: { folder: baseB, title: 'Folder B Work', summary: SUMMARY } }
  });
  const compactBText = compactB.json.result.content[0].text;
  assert.match(compactBText, /Living conversation memory updated/);
  assert.doesNotMatch(compactBText, /CONV-AAAA/);
  assert.match(compactBText, new RegExp(baseB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

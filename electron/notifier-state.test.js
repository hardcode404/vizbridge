'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { reconcile, completeAttempt, MAX_ATTEMPTS } = require('../chrome-extension/notifier-state');
const base = { watcherId: 'watch', watcherStartedAt: 1, seq: 1, route: '/chat/a', turnId: 'turn',
  phase: 'working', timestamp: 10000, quietMs: 9999, sawStreaming: true, approvals: [],
  platform: 'Gemini', freezeLock: 'acquired' };
const snap = (patch = {}) => ({ ...base, ...patch });
const next = (s, patch = {}) => reconcile(s, snap({ seq: s.seq + 1, ...patch }), patch.timestamp || 10000);
test('simultaneous approvals remain separate; retry and restart preserve delivery IDs', () => {
  const approvals = [{ id: 'a', snippet: 'same' }, { id: 'b', snippet: 'same' }];
  let s = reconcile(null, snap({ phase: 'approval', approvals }), 10000);
  assert.deepEqual(Object.keys(s.events), ['a','b']);
  s.events.a = completeAttempt(s.events.a, { ok: true, via: 'vizbridge' }, 10000);
  s.events.b = completeAttempt(s.events.b, { ok: false }, 10000);
  s = JSON.parse(JSON.stringify(s)); // simulated MV3 restart
  s = next(s, { phase: 'approval', approvals });
  assert.equal(s.events.a.status, 'delivered');
  assert.equal(s.events.b.status, 'pending');
  assert.equal(s.events.b.nextAt, 12000);
  assert.equal(s.events.b.attempts, 1);
  s = next(s, { phase: 'working', approvals: [] });
  assert.deepEqual(s.events, {});
});
test('completion requires a fresh settled, quiet snapshot, not timeout or generic busy state', () => {
  let s = reconcile(null, snap(), 10000);
  s = next(s, { phase: 'settling', stoppedAt: 9000 });
  assert.deepEqual(s.events, {});
  s = next(s, { phase: 'working', timestamp: 13000 });
  assert.deepEqual(s.events, {});
  s = next(s, { phase: 'settling', stoppedAt: 13000, timestamp: 16400, quietMs: 10 });
  assert.deepEqual(s.events, {});
  s = next(s, { phase: 'settling', stoppedAt: 13000, timestamp: 17000, quietMs: 3000 });
  assert.equal(s.events['done-turn'].kind, 'done');
  s.events['done-turn'] = completeAttempt(s.events['done-turn'], { ok: true, via: 'chrome' }, 17000);
  s = next(s, { phase: 'finished', timestamp: 18000, sawStreaming: false });
  assert.equal(s.events['done-turn'].status, 'delivered');
  assert.equal(reconcile(s, snap({ seq: 99, phase: 'settling', stoppedAt: 9000 }), 50000).events['done-turn'].status, 'delivered');
  assert.deepEqual(reconcile(null, snap({ phase: 'settling', stoppedAt: 1000 }), 50000).events, {});
});
test('approval pause resumes and can finish without arbitrary suppression window', () => {
  let s = reconcile(null, snap({ phase: 'approval', approvals: [{id:'approve'}] }), 10000);
  s = next(s, { phase: 'working', timestamp: 10100 });
  s = next(s, { phase: 'settling', stoppedAt: 10200, timestamp: 13500, quietMs: 3300 });
  assert.equal(s.events['done-turn'].status, 'pending');
});
test('stale snapshots, changed routes, and watcher restarts are handled', () => {
  const s = reconcile(null, snap({ phase: 'approval', approvals: [{id:'a'}] }), 10000);
  assert.equal(reconcile(s, snap(), 10000), null);
  const landing = next(s, { route: '/chat/created', phase:'approval', approvals:[{id:'a'}] });
  assert.ok(landing.events.a);
  const changed = next(s, { route:'/other', turnId:null, phase:'idle', sawStreaming:false });
  assert.deepEqual(changed.events, {});
  const restarted = reconcile(s, snap({ watcherId:'new', watcherStartedAt:2, phase:'approval', approvals:[{id:'b'}] }), 10000);
  assert.ok(restarted.events.b);
  assert.equal(reconcile(restarted, snap({seq:20}), 10000), null);
});
test('bounded exponential retry and intentional suppression are explicit', () => {
  let e = { id:'a', attempts:0, status:'pending' };
  for (let i = 0; i < MAX_ATTEMPTS; i++) e = completeAttempt(e, {ok:false}, 10000);
  assert.equal(e.status, 'failed');
  assert.equal(e.attempts, MAX_ATTEMPTS);
  assert.equal(completeAttempt({attempts:0}, {skipped:'focused'}, 10000).status, 'suppressed');
});

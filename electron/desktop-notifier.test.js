'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDesktopNotifier, sanitizePreset } = require('./desktop-notifier');

test('sanitizePreset normalizes current and legacy presets cleanly', () => {
  assert.equal(sanitizePreset('marimba'), 'marimba');
  assert.equal(sanitizePreset('cadence'), 'cadence');
  assert.equal(sanitizePreset('kalimba'), 'kalimba');
  assert.equal(sanitizePreset('ripple'), 'ripple');
  assert.equal(sanitizePreset('bowl'), 'bowl');
  assert.equal(sanitizePreset('antigravity'), 'marimba');
  assert.equal(sanitizePreset('resolve'), 'cadence');
  assert.equal(sanitizePreset('pulse'), 'kalimba');
  assert.equal(sanitizePreset('chime'), 'bowl');
  assert.equal(sanitizePreset('soft'), 'marimba');
  assert.equal(sanitizePreset('unknown', 'cadence'), 'cadence');
});

test('desktop notifier loopback HTTP bridge serves health, notifies, resolves clicks, and dismisses', async () => {
  const clickedInternal = [];
  const notifier = createDesktopNotifier({
    port: 0,
    getSettings: () => ({
      brandTitle: 'VizBridge',
      desktopNotificationsEnabled: true,
      desktopNotificationSound: true,
      desktopNotificationPreset: 'marimba',
      desktopNotificationDonePreset: 'cadence',
      desktopNotificationVolume: 90,
      notifyInternalApprovals: true
    }),
    onInternalApprovalClick: (info) => clickedInternal.push(info)
  });

  const started = await notifier.start(0);
  assert.equal(started.ok, true);
  assert.ok(started.port > 0);

  try {
    const base = `http://127.0.0.1:${started.port}`;

    // Health endpoint
    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.preset, 'marimba');
    assert.equal(health.donePreset, 'cadence');
    assert.equal(health.volume, 90);

    // Done notification uses donePreset ('cadence') when soundPreset omitted
    const doneRes = await (await fetch(`${base}/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'done', platform: 'Gemini', title: 'Gemini Finished', message: 'Done.' })
    })).json();
    assert.equal(doneRes.ok, true);
    assert.equal(doneRes.payload.soundPreset, 'cadence');

    // Notify + long-poll click handoff
    const notifyRes = await fetch(`${base}/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'approval',
        platform: 'Gemini',
        title: 'VizBridge · Gemini Approval',
        message: 'Always allow edit_file',
        volume: 0.85
      })
    });
    assert.equal(notifyRes.status, 200);
    const notifyData = await notifyRes.json();
    assert.equal(notifyData.ok, true);
    assert.ok(notifyData.id);

    const waitPromise = fetch(`${base}/events/${encodeURIComponent(notifyData.id)}`).then((r) => r.json());
    setTimeout(() => notifier._triggerClickForTest(notifyData.id), 40);
    const eventData = await waitPromise;
    assert.equal(eventData.ok, true);
    assert.equal(eventData.clicked, true);

    // Dismiss endpoint
    const notify2 = await (await fetch(`${base}/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'approval', platform: 'Claude', title: 'Claude Approval', message: 'Allow tool' })
    })).json();
    const wait2 = fetch(`${base}/events/${encodeURIComponent(notify2.id)}`).then((r) => r.json());
    await fetch(`${base}/dismiss/${encodeURIComponent(notify2.id)}`, { method: 'POST' });
    const event2 = await wait2;
    assert.equal(event2.clicked, false);
    assert.equal(event2.reason, 'dismissed');

    // Internal approval notification click & dismissApproval
    const internal = notifier.notify({
      kind: 'internal-approval',
      platform: 'VizBridge',
      title: 'Approval Required',
      message: 'delete_file: temp.txt',
      instanceId: 'inst-1',
      approvalId: 'apr-42'
    });
    assert.equal(internal.ok, true);
    notifier._triggerClickForTest(internal.id);
    assert.equal(clickedInternal.length, 1);
    assert.deepEqual(clickedInternal[0], { instanceId: 'inst-1', approvalId: 'apr-42' });

    const internal2 = notifier.notify({
      kind: 'internal-approval',
      platform: 'VizBridge',
      title: 'Approval Required',
      message: 'run_cmd: rm -rf test',
      instanceId: 'inst-1',
      approvalId: 'apr-99'
    });
    assert.equal(notifier.dismissApproval('inst-1', 'apr-99'), true);
    assert.equal(notifier.dismissApproval('inst-1', 'apr-99'), false);
    assert.ok(internal2.id);
  } finally {
    await notifier.destroy();
  }
});

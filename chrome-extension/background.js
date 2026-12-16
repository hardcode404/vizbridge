/* VizBridge Chat Notifier — MV3 Service Worker (VizBridge Desktop Toast primary + Chrome fallback) */
'use strict';

const VIZBRIDGE_NOTIFIER_URL = 'http://127.0.0.1:3789';
const WORKER_PROTOCOL_VERSION = 14;
const DONE_SETTLE_MS = 3200;
const DONE_MIN_QUIET_MS = 2400;
const DONE_MIN_ACTIVE_MS = 800;
const DONE_MAX_DEFERS = 6;
const APPROVAL_SUPPRESS_DONE_MS = 4500;
const ACTIVE_POLL_INTERVAL_MS = 2000;
const KEEPALIVE_ALARM_NAME = 'vb-poll-chat-tabs';
const SESSION_TOASTS_KEY = 'vbActiveToasts';
const SUPPORTED_CHAT_URL_PATTERNS = [
  'https://gemini.google.com/*',
  'https://claude.ai/*',
  'https://chatgpt.com/*',
  'https://chat.openai.com/*'
];

const VALID_PRESETS = ['marimba', 'cadence', 'kalimba', 'ripple', 'bowl'];
const LEGACY_PRESET_MAP = {
  antigravity: 'marimba',
  soft: 'marimba',
  resolve: 'cadence',
  pulse: 'kalimba',
  chime: 'bowl'
};

function normalizePreset(raw, fallback = 'marimba') {
  const key = String(raw || '').trim().toLowerCase();
  const mapped = LEGACY_PRESET_MAP[key] || key;
  return VALID_PRESETS.includes(mapped) ? mapped : fallback;
}

const DEFAULT_SETTINGS = {
  enabled: true,
  notifyDesktop: true,
  soundEnabled: true,
  volume: 0.65,
  soundPreset: 'marimba',
  doneSoundPreset: 'cadence',
  onlyWhenUnfocused: false,
  notifyResponseDone: false,
  cooldownSec: 3
};

const OFFSCREEN_PATH = 'offscreen.html';
const memoryNotifTargets = new Map();
// Map<tabId, { id, kind, target }>
const activeTabToasts = new Map();
const activeToastListeners = new Set();
const lastAlertByTabKind = new Map();
const lastWindowNormalState = new Map();
// Map<tabId, { working, startedAt, stoppedAt, waitingApproval, lastApprovalAt, doneTimer, platform, title, tabFocused, sender }>
const tabStreamStates = new Map();
let activePollTimer = null;
let pollInFlight = false;

async function persistActiveTabToasts() {
  try {
    if (!chrome.storage || !chrome.storage.session) return;
    const serialized = {};
    for (const [tabId, entry] of activeTabToasts.entries()) {
      if (entry && entry.id) {
        serialized[String(tabId)] = entry;
      }
    }
    await chrome.storage.session.set({ [SESSION_TOASTS_KEY]: serialized });
  } catch (_err) {}
}

async function restoreActiveToastListeners() {
  try {
    if (!chrome.storage || !chrome.storage.session) return;
    const stored = await chrome.storage.session.get(SESSION_TOASTS_KEY);
    const mapObj = stored && stored[SESSION_TOASTS_KEY];
    if (!mapObj || typeof mapObj !== 'object') return;

    let changed = false;
    for (const [rawTabId, entry] of Object.entries(mapObj)) {
      const tabId = Number(rawTabId);
      if (!Number.isFinite(tabId) || !entry || !entry.id) {
        changed = true;
        continue;
      }
      let liveTab = null;
      try {
        liveTab = await chrome.tabs.get(tabId);
      } catch (_err) {
        liveTab = null;
      }
      if (!liveTab) {
        changed = true;
        continue;
      }
      const target = { tabId, windowId: liveTab.windowId || (entry.target && entry.target.windowId) || null };
      if (!activeTabToasts.has(tabId)) {
        activeTabToasts.set(tabId, { id: entry.id, kind: entry.kind || 'approval', target });
      }
      if (!activeToastListeners.has(entry.id)) {
        listenForVizBridgeToastClick(entry.id, target);
      }
    }
    if (changed) {
      await persistActiveTabToasts();
    }
  } catch (_err) {}
}

function stopActiveTabPolling() {
  if (activePollTimer) {
    clearInterval(activePollTimer);
    activePollTimer = null;
  }
}

function ensureActiveTabPolling() {
  if (activePollTimer) return;
  activePollTimer = setInterval(() => {
    pollOpenChatTabs().catch(() => {});
  }, ACTIVE_POLL_INTERVAL_MS);
}

function ensureKeepaliveAlarm() {
  try {
    if (!chrome.alarms || !chrome.alarms.create) return;
    chrome.alarms.get(KEEPALIVE_ALARM_NAME, (existing) => {
      void chrome.runtime.lastError;
      if (!existing) {
        chrome.alarms.create(KEEPALIVE_ALARM_NAME, { periodInMinutes: 0.5 });
      }
    });
  } catch (_err) {}
}

function protectChatTabFromDiscard(tab) {
  if (!tab || !tab.id || tab.autoDiscardable === false) return;
  try {
    if (chrome.tabs && chrome.tabs.update) {
      chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
    }
  } catch (_err) {}
}

function injectWatchersIntoTab(tabId) {
  if (!tabId || !chrome.scripting || !chrome.scripting.executeScript) return;
  chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    files: ['keep-alive-raf.js']
  }).catch(() => {});
  chrome.scripting.executeScript({
    target: { tabId },
    files: ['content.js']
  }).catch(() => {});
}

async function pollOpenChatTabs() {
  if (pollInFlight || !chrome.tabs || !chrome.tabs.query) return;
  pollInFlight = true;
  try {
    const settings = await getSettings();
    if (!settings.enabled) {
      stopActiveTabPolling();
      return;
    }

    const tabs = await chrome.tabs.query({ url: SUPPORTED_CHAT_URL_PATTERNS });
    const liveTabs = (tabs || []).filter((t) => t && t.id && !t.discarded);
    if (liveTabs.length === 0) {
      stopActiveTabPolling();
      return;
    }

    ensureActiveTabPolling();

    for (const tab of liveTabs) {
      protectChatTabFromDiscard(tab);
      if (tab.status && tab.status !== 'complete') continue;
      chrome.tabs.sendMessage(tab.id, { type: 'PING_SCAN' }, (_res) => {
        const err = chrome.runtime.lastError;
        if (err && /receiving end does not exist/i.test(String(err.message || ''))) {
          injectWatchersIntoTab(tab.id);
        }
      });
    }
  } catch (_err) {
    // Ignore transient query errors
  } finally {
    pollInFlight = false;
  }
}

async function dismissDoneToastIfTabFocused(tabId, windowId = null) {
  if (!tabId) return;
  const entry = activeTabToasts.get(tabId);
  if (!entry || entry.kind !== 'done') return;

  try {
    let winId = windowId;
    if (!winId) {
      const tab = await chrome.tabs.get(tabId);
      if (!tab || !tab.active) return;
      winId = tab.windowId;
    }
    if (winId) {
      const win = await chrome.windows.get(winId);
      if (!win || !win.focused || win.state === 'minimized') return;
    }
    await dismissVizBridgeToastForTab(tabId);
  } catch (_err) {}
}

function clearTabDoneTimer(tabId) {
  const st = tabStreamStates.get(tabId);
  if (st && st.doneTimer) {
    clearTimeout(st.doneTimer);
    st.doneTimer = null;
  }
}

function queryTabDoneVerification(tabId, timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!tabId || !chrome.tabs || !chrome.tabs.sendMessage) {
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish({ timedOut: true }), timeoutMs);
    try {
      chrome.tabs.sendMessage(tabId, { type: 'VERIFY_RESPONSE_DONE' }, (res) => {
        if (chrome.runtime.lastError) {
          finish({ error: chrome.runtime.lastError.message || 'unreachable' });
          return;
        }
        finish(res || null);
      });
    } catch (_err) {
      finish({ error: 'send-failed' });
    }
  });
}

function scheduleVerifyResponseDone(tabId, delayMs = DONE_SETTLE_MS, deferCount = 0) {
  const st = tabStreamStates.get(tabId);
  if (!st) return;
  clearTabDoneTimer(tabId);

  const snapshotStartedAt = st.startedAt;
  const snapshotStoppedAt = st.stoppedAt || Date.now();
  st.doneTimer = setTimeout(async () => {
    const live = tabStreamStates.get(tabId);
    if (!live) return;
    live.doneTimer = null;

    if (live.working || live.waitingApproval) return;
    if (live.lastApprovalAt && Date.now() - live.lastApprovalAt < APPROVAL_SUPPRESS_DONE_MS) {
      live.startedAt = 0;
      live.stoppedAt = 0;
      return;
    }
    const activeToast = activeTabToasts.get(tabId);
    if (activeToast && activeToast.kind === 'approval') {
      live.startedAt = 0;
      live.stoppedAt = 0;
      return;
    }

    // Verify tab still exists and query live DOM before firing Finished
    let tabExists = true;
    try {
      await chrome.tabs.get(tabId);
    } catch (_err) {
      tabExists = false;
    }
    if (!tabExists) {
      tabStreamStates.delete(tabId);
      return;
    }

    const check = await queryTabDoneVerification(tabId);
    const after = tabStreamStates.get(tabId);
    if (!after || after.working || after.waitingApproval) return;
    if (after.lastApprovalAt && Date.now() - after.lastApprovalAt < APPROVAL_SUPPRESS_DONE_MS) {
      after.startedAt = 0;
      after.stoppedAt = 0;
      return;
    }

    if (check && check.ok) {
      if (check.isEmptyLanding || check.recentRouteSwitch) {
        after.startedAt = 0;
        after.stoppedAt = 0;
        return;
      }
      if (check.hasActiveApproval) {
        after.waitingApproval = true;
        after.lastApprovalAt = Date.now();
        after.startedAt = 0;
        after.stoppedAt = 0;
        return;
      }
      if (check.working || check.streaming || check.busy) {
        after.working = true;
        return;
      }
      if (typeof check.quietMs === 'number' && check.quietMs < DONE_MIN_QUIET_MS && deferCount < DONE_MAX_DEFERS) {
        const nextDelay = Math.max(1200, DONE_MIN_QUIET_MS - check.quietMs + 350);
        scheduleVerifyResponseDone(tabId, nextDelay, deferCount + 1);
        return;
      }
      if (check.title) after.title = check.title;
      if (check.platform) after.platform = check.platform;
      if (typeof check.tabFocused === 'boolean') after.tabFocused = check.tabFocused;
    }

    // Measure actual active generation time (excluding the post-stop settle timer)
    const activeDurationMs = (after.stoppedAt || snapshotStoppedAt) - (after.startedAt || snapshotStartedAt);
    after.startedAt = 0;
    after.stoppedAt = 0;
    if (!Number.isFinite(activeDurationMs) || activeDurationMs < DONE_MIN_ACTIVE_MS) return;

    const chatTitle = cleanChatTitle(after.title, after.platform);
    triggerAlert({
      kind: 'done',
      platform: after.platform,
      title: `${after.platform} Finished`,
      message: `${chatTitle} finished generating its response.`,
      sender: after.sender,
      tabFocused: after.tabFocused
    }).catch(() => {});
  }, delayMs);
}

async function reinjectContentScriptsIntoOpenTabs() {
  if (!chrome.scripting || !chrome.scripting.executeScript || !chrome.tabs || !chrome.tabs.query) return;
  try {
    const tabs = await chrome.tabs.query({ url: SUPPORTED_CHAT_URL_PATTERNS });
    for (const tab of tabs) {
      if (!tab || !tab.id || tab.discarded) continue;
      protectChatTabFromDiscard(tab);
      injectWatchersIntoTab(tab.id);
    }
  } catch (_err) {}
}

function rememberWindowState(windowId) {
  if (!windowId || !chrome.windows || !chrome.windows.get) return;
  chrome.windows.get(windowId)
    .then((win) => {
      if (win && win.state && win.state !== 'minimized') {
        lastWindowNormalState.set(windowId, win.state);
      }
    })
    .catch(() => {});
}

async function getSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  merged.soundPreset = normalizePreset(merged.soundPreset, 'marimba');
  merged.doneSoundPreset = normalizePreset(merged.doneSoundPreset, 'cadence');
  return merged;
}

function getLocalDateKey() {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

async function getStats() {
  const today = getLocalDateKey();
  const stored = await chrome.storage.local.get(['alertCount', 'alertDate', 'lastAlertAt', 'lastAlertSnippet']);
  if (stored.alertDate && stored.alertDate !== today) {
    await chrome.storage.local.set({
      alertCount: 0,
      alertDate: today,
      lastAlertAt: null,
      lastAlertSnippet: ''
    });
    return { alertCount: 0, alertDate: today, lastAlertAt: null, lastAlertSnippet: '' };
  }
  return {
    alertCount: Number(stored.alertCount) || 0,
    alertDate: stored.alertDate || today,
    lastAlertAt: stored.lastAlertAt || null,
    lastAlertSnippet: stored.lastAlertSnippet || ''
  };
}

async function recordAlertStat(snippet) {
  const today = getLocalDateKey();
  const stats = await getStats();
  await chrome.storage.local.set({
    alertCount: stats.alertCount + 1,
    alertDate: today,
    lastAlertAt: Date.now(),
    lastAlertSnippet: String(snippet || '').slice(0, 120)
  });
}

async function resetStats() {
  const today = getLocalDateKey();
  const fresh = { alertCount: 0, alertDate: today, lastAlertAt: null, lastAlertSnippet: '' };
  await chrome.storage.local.set(fresh);
  return fresh;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 1500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      ...options,
      signal: ctrl.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

async function checkVizBridgeHealth() {
  try {
    const res = await fetchWithTimeout(`${VIZBRIDGE_NOTIFIER_URL}/health`, { method: 'GET' }, 1500);
    if (!res.ok) return { connected: false, error: `HTTP ${res.status}` };
    const data = await res.json();
    return { connected: Boolean(data && data.ok), ...data };
  } catch (err) {
    const msg = err && err.name === 'AbortError'
      ? 'Timed out reaching 127.0.0.1:3789'
      : String((err && err.message) || err || 'Network error');
    return { connected: false, error: msg };
  }
}

function detectBrowserProcessName() {
  const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
  if (/Edg\//i.test(ua)) return 'msedge';
  if (/Brave/i.test(ua)) return 'brave';
  if (/Vivaldi/i.test(ua)) return 'vivaldi';
  if (/OPR\//i.test(ua)) return 'opera';
  return 'chrome';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function focusTabTarget(target) {
  if (!target || !target.tabId) return;
  try {
    let tabId = target.tabId;
    let windowId = target.windowId;
    try {
      const liveTab = await chrome.tabs.get(tabId);
      if (liveTab && liveTab.windowId) {
        windowId = liveTab.windowId;
      }
    } catch (_err) {
      return; // Tab was closed
    }

    // Step 1: Activate the target tab first so Chrome updates the window title before restoring
    await chrome.tabs.update(tabId, { active: true });

    if (windowId) {
      let winState = '';
      try {
        const win = await chrome.windows.get(windowId);
        winState = (win && win.state) || '';
      } catch (_err) {}

      if (winState === 'minimized') {
        const restoreState = lastWindowNormalState.get(windowId) || 'normal';
        const targetState = restoreState === 'maximized' || restoreState === 'fullscreen' ? restoreState : 'normal';
        // Step 2a: Un-minimize first without combining focused:true (Chromium on Windows can drop one)
        await chrome.windows.update(windowId, { state: targetState });
        await sleep(70);
        // Step 2b: Raise & focus the restored window
        await chrome.windows.update(windowId, { focused: true });
      } else {
        await chrome.windows.update(windowId, { focused: true });
      }

      // Brief retry in case Windows was still completing foreground handoff from the overlay
      setTimeout(() => {
        chrome.windows.get(windowId)
          .then(async (win) => {
            if (!win || (win.focused && win.state !== 'minimized')) return;
            if (win.state === 'minimized') {
              const targetState = lastWindowNormalState.get(windowId) === 'maximized' ? 'maximized' : 'normal';
              await chrome.windows.update(windowId, { state: targetState });
              await sleep(60);
            }
            await chrome.windows.update(windowId, { focused: true });
          })
          .catch(() => {});
      }, 180);
    }

    await setPendingBadge(tabId, false);
  } catch (_err) {
    // Tab or window may have been closed
  }
}

function listenForVizBridgeToastClick(toastId, target, errCount = 0, isContinuation = false) {
  if (!toastId || !target || !target.tabId) return;
  if (!isContinuation) {
    if (activeToastListeners.has(toastId)) return;
    activeToastListeners.add(toastId);
  }

  const finishListener = (removeEntry = false) => {
    activeToastListeners.delete(toastId);
    if (removeEntry) {
      const cur = activeTabToasts.get(target.tabId);
      if (cur && cur.id === toastId) {
        activeTabToasts.delete(target.tabId);
        persistActiveTabToasts();
      }
    }
  };

  fetch(`${VIZBRIDGE_NOTIFIER_URL}/events/${encodeURIComponent(toastId)}`, {
    cache: 'no-store',
    referrerPolicy: 'no-referrer'
  })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      const cur = activeTabToasts.get(target.tabId);
      if (!cur || cur.id !== toastId) {
        finishListener(false);
        return;
      }
      if (data && data.reason === 'timeout') {
        // Keep long-polling indefinitely while the minimized pinned header stays alive
        listenForVizBridgeToastClick(toastId, target, 0, true);
        return;
      }
      finishListener(true);
      if (data && data.clicked) {
        focusTabTarget(target);
      }
    })
    .catch(() => {
      const cur = activeTabToasts.get(target.tabId);
      if (!cur || cur.id !== toastId) {
        finishListener(false);
        return;
      }
      if (errCount < 2) {
        setTimeout(() => {
          const stillCur = activeTabToasts.get(target.tabId);
          if (stillCur && stillCur.id === toastId) {
            listenForVizBridgeToastClick(toastId, target, errCount + 1, true);
          } else {
            finishListener(false);
          }
        }, 1500);
        return;
      }
      finishListener(true);
    });
}

async function dismissVizBridgeToastForTab(tabId) {
  if (!tabId) return;
  const entry = activeTabToasts.get(tabId);
  if (!entry || !entry.id) return;
  activeTabToasts.delete(tabId);
  activeToastListeners.delete(entry.id);
  persistActiveTabToasts();
  try {
    await fetchWithTimeout(
      `${VIZBRIDGE_NOTIFIER_URL}/dismiss/${encodeURIComponent(entry.id)}`,
      { method: 'POST' },
      900
    );
  } catch (_err) {
    // Ignore if VizBridge isn't running
  }
}

function resolveActivePreset(settings, kind, presetOverride) {
  const fallback = kind === 'done' ? 'cadence' : 'marimba';
  if (presetOverride) return normalizePreset(presetOverride, fallback);
  return kind === 'done'
    ? normalizePreset(settings.doneSoundPreset, 'cadence')
    : normalizePreset(settings.soundPreset, 'marimba');
}

async function sendToVizBridgeDesktop({ kind, platform, title, message, settings, target, force, presetOverride, tabTitle = '' }) {
  const activePreset = resolveActivePreset(settings, kind, presetOverride);
  try {
    const res = await fetchWithTimeout(
      `${VIZBRIDGE_NOTIFIER_URL}/notify`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind,
          platform,
          badge: platform,
          title,
          message,
          ctaText: target && target.tabId ? `Click to jump to ${platform} tab` : 'VizBridge Desktop Alert',
          soundEnabled: Boolean(settings.soundEnabled),
          soundPreset: activePreset,
          volume: Math.round(Math.min(1, Math.max(0.1, Number(settings.volume) || 0.65)) * 100),
          pinOnTimeout: true,
          hasTabTarget: Boolean(target && target.tabId),
          browserProcess: detectBrowserProcessName(),
          tabTitle: String(tabTitle || '').slice(0, 120),
          force: Boolean(force)
        })
      },
      1500
    );
    if (!res.ok) return { delivered: false, error: `HTTP ${res.status}` };
    const data = await res.json();
    if (!data || !data.ok) return { delivered: false, skipped: data && data.skipped };

    if (target && target.tabId && data.id) {
      activeTabToasts.set(target.tabId, { id: data.id, kind, target });
      persistActiveTabToasts();
      listenForVizBridgeToastClick(data.id, target);
    }
    return { delivered: true, via: 'vizbridge', id: data.id, preset: activePreset };
  } catch (err) {
    return { delivered: false, error: String((err && err.message) || err || 'Network error') };
  }
}

async function saveNotificationTarget(notifId, target) {
  memoryNotifTargets.set(notifId, target);
  try {
    if (chrome.storage && chrome.storage.session) {
      await chrome.storage.session.set({ [`notif:${notifId}`]: target });
    }
  } catch (_err) {}
}

async function readNotificationTarget(notifId) {
  if (memoryNotifTargets.has(notifId)) {
    return memoryNotifTargets.get(notifId);
  }
  try {
    if (chrome.storage && chrome.storage.session) {
      const key = `notif:${notifId}`;
      const res = await chrome.storage.session.get(key);
      return res[key] || null;
    }
  } catch (_err) {
    return null;
  }
  return null;
}

async function removeNotificationTarget(notifId) {
  memoryNotifTargets.delete(notifId);
  try {
    if (chrome.storage && chrome.storage.session) {
      await chrome.storage.session.remove(`notif:${notifId}`);
    }
  } catch (_err) {}
}

let creatingOffscreenPromise = null;

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl]
    });
    if (existing && existing.length > 0) return;
  }

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Play fallback audio chime when VizBridge Desktop is not running.'
    })
    .catch((err) => {
      if (!String((err && err.message) || '').toLowerCase().includes('single offscreen')) {
        throw err;
      }
    })
    .finally(() => {
      creatingOffscreenPromise = null;
    });

  await creatingOffscreenPromise;
}

async function playFallbackChime(settings, kind, presetOverride) {
  if (!settings.soundEnabled) return;
  const activePreset = resolveActivePreset(settings, kind, presetOverride);
  try {
    await ensureOffscreenDocument();
    await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'PLAY_SOUND',
      preset: activePreset,
      volume: Math.min(1, Math.max(0.1, Number(settings.volume) || 0.65)),
      kind: kind || 'approval'
    });
  } catch (_err) {}
}

async function isSenderActivelyFocused(sender, msg) {
  const tab = sender && sender.tab;
  if (!tab) return false;
  if (!tab.active) return false;
  if (msg && msg.tabFocused === false) return false;
  try {
    const win = await chrome.windows.get(tab.windowId);
    return Boolean(win && win.focused && win.state !== 'minimized');
  } catch (_err) {
    return Boolean(msg && msg.tabFocused);
  }
}

async function setPendingBadge(tabId, active) {
  try {
    if (active) {
      await chrome.action.setBadgeBackgroundColor({ color: '#F59E0B', tabId });
      await chrome.action.setBadgeText({ text: '!', tabId });
    } else {
      await chrome.action.setBadgeText({ text: '', tabId });
    }
  } catch (_err) {}
}

async function triggerAlert({
  kind,
  platform,
  title,
  message,
  sender,
  tabFocused,
  force = false,
  presetOverride = '',
  settingsOverride = null
}) {
  const stored = await getSettings();
  const settings = settingsOverride ? { ...stored, ...settingsOverride } : stored;
  if (!force && !settings.enabled) return { skipped: 'disabled' };
  if (!force && kind === 'done' && !settings.notifyResponseDone) return { skipped: 'done-disabled' };

  if (!force && settings.onlyWhenUnfocused) {
    const focused = await isSenderActivelyFocused(sender, { tabFocused });
    if (focused) return { skipped: 'focused' };
  }

  const tabId = sender && sender.tab ? sender.tab.id : null;
  const windowId = sender && sender.tab ? sender.tab.windowId : null;
  const target = tabId ? { tabId, windowId } : null;

  const now = Date.now();
  const cooldownMs = Math.max(0, Number(settings.cooldownSec) || 3) * 1000;
  const cooldownKey = `${tabId != null ? tabId : 'global'}:${kind}`;
  const prevAt = lastAlertByTabKind.get(cooldownKey) || 0;
  if (!force && now - prevAt < cooldownMs) {
    return { skipped: 'cooldown' };
  }
  lastAlertByTabKind.set(cooldownKey, now);

  if (tabId && kind === 'done') {
    const existing = activeTabToasts.get(tabId);
    if (!force && existing && existing.kind === 'approval') {
      return { skipped: 'approval-active' };
    }
    if (existing && existing.kind === 'done') {
      await dismissVizBridgeToastForTab(tabId);
    }
  }

  if (tabId && kind === 'approval') {
    await setPendingBadge(tabId, true);
    if (activeTabToasts.has(tabId)) {
      await dismissVizBridgeToastForTab(tabId);
    }
  }

  const activePreset = resolveActivePreset(settings, kind, presetOverride);
  let deliveredVia = 'none';

  // 1. Primary path: VizBridge Desktop always-on-top overlay toast + Web Audio
  if (settings.notifyDesktop || force) {
    const senderTabTitle = (sender && sender.tab && sender.tab.title) ? sender.tab.title : '';
    const vbRes = await sendToVizBridgeDesktop({
      kind,
      platform: platform || 'AI Chat',
      title,
      message,
      settings,
      target,
      force,
      presetOverride: activePreset,
      tabTitle: senderTabTitle
    });
    if (vbRes.delivered) {
      deliveredVia = 'vizbridge';
    }
  }

  // 2. Fallback path (if VizBridge Desktop is closed): Chrome notification + offscreen sound
  if (deliveredVia !== 'vizbridge') {
    if (settings.notifyDesktop || force) {
      const notifId = `vb-${kind}-${now}`;
      if (target) {
        await saveNotificationTarget(notifId, target);
      }
      try {
        await chrome.notifications.create(notifId, {
          type: 'basic',
          iconUrl: chrome.runtime.getURL('icons/icon128.png'),
          title,
          message,
          priority: kind === 'approval' ? 2 : 1,
          requireInteraction: kind === 'approval',
          silent: true
        });
        deliveredVia = 'chrome';
      } catch (_err) {}
    }
    await playFallbackChime(settings, kind, activePreset);
  }

  if (!force) {
    await recordAlertStat(message);
  }
  return { ok: true, via: deliveredVia, preset: activePreset, workerVersion: WORKER_PROTOCOL_VERSION };
}

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const patch = {};
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    if (existing[k] === undefined) patch[k] = v;
  }
  if (existing.soundPreset !== undefined) {
    const migrated = normalizePreset(existing.soundPreset, 'marimba');
    if (migrated !== existing.soundPreset) patch.soundPreset = migrated;
  }
  if (existing.doneSoundPreset !== undefined) {
    const migrated = normalizePreset(existing.doneSoundPreset, 'cadence');
    if (migrated !== existing.doneSoundPreset) patch.doneSoundPreset = migrated;
  }
  if (Object.keys(patch).length > 0) {
    await chrome.storage.local.set(patch);
  }
  ensureKeepaliveAlarm();
  await reinjectContentScriptsIntoOpenTabs();
  await restoreActiveToastListeners();
  pollOpenChatTabs().catch(() => {});
});

if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(async () => {
    ensureKeepaliveAlarm();
    await reinjectContentScriptsIntoOpenTabs();
    await restoreActiveToastListeners();
    pollOpenChatTabs().catch(() => {});
  });
}

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (!alarm || alarm.name !== KEEPALIVE_ALARM_NAME) return;
    restoreActiveToastListeners().catch(() => {});
    pollOpenChatTabs().catch(() => {});
  });
}

if (chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (changeInfo.status !== 'complete' || !tab || !tab.url) return;
    if (/^https:\/\/(gemini\.google\.com|claude\.ai|chatgpt\.com|chat\.openai\.com)\//i.test(tab.url)) {
      protectChatTabFromDiscard(tab);
      ensureKeepaliveAlarm();
      ensureActiveTabPolling();
    }
  });
}

chrome.notifications.onClicked.addListener(async (notifId) => {
  const target = await readNotificationTarget(notifId);
  await focusTabTarget(target);
  await removeNotificationTarget(notifId);
  chrome.notifications.clear(notifId);
});

chrome.notifications.onClosed.addListener((notifId) => {
  removeNotificationTarget(notifId);
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  setPendingBadge(tabId, false);
  rememberWindowState(windowId);
  dismissDoneToastIfTabFocused(tabId, windowId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTabDoneTimer(tabId);
  tabStreamStates.delete(tabId);
  dismissVizBridgeToastForTab(tabId);
  lastAlertByTabKind.delete(`${tabId}:approval`);
  lastAlertByTabKind.delete(`${tabId}:done`);
});

if (chrome.windows && chrome.windows.onFocusChanged) {
  chrome.windows.onFocusChanged.addListener((windowId) => {
    if (windowId && windowId !== chrome.windows.WINDOW_ID_NONE) {
      rememberWindowState(windowId);
      chrome.tabs.query({ active: true, windowId })
        .then((tabs) => {
          if (tabs && tabs[0] && tabs[0].id) {
            dismissDoneToastIfTabFocused(tabs[0].id, windowId);
          }
        })
        .catch(() => {});
    }
    pollOpenChatTabs().catch(() => {});
  });
}

if (chrome.windows && chrome.windows.onBoundsChanged) {
  chrome.windows.onBoundsChanged.addListener((win) => {
    if (win && win.id && win.state && win.state !== 'minimized') {
      lastWindowNormalState.set(win.id, win.state);
    }
  });
}

if (chrome.windows && chrome.windows.onRemoved) {
  chrome.windows.onRemoved.addListener((windowId) => {
    lastWindowNormalState.delete(windowId);
  });
}

function cleanChatTitle(rawTitle, platform) {
  const cleaned = String(rawTitle || platform || 'AI Chat')
    .replace(/\s*[-–|·]\s*(Google Gemini|Gemini|Claude|ChatGPT)\s*$/i, '')
    .trim();
  return cleaned || platform || 'AI Chat';
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.target === 'offscreen') return false;

  if (msg.type === 'APPROVAL_DETECTED') {
    (async () => {
      const tabId = sender && sender.tab ? sender.tab.id : null;
      if (tabId != null) {
        clearTabDoneTimer(tabId);
        const st = tabStreamStates.get(tabId) || {
          working: false,
          startedAt: 0,
          stoppedAt: 0,
          waitingApproval: false,
          lastApprovalAt: 0,
          doneTimer: null
        };
        st.waitingApproval = true;
        st.working = false;
        st.startedAt = 0;
        st.stoppedAt = 0;
        st.lastApprovalAt = Date.now();
        tabStreamStates.set(tabId, st);
      }
      const platform = String(msg.platform || 'AI Chat').trim() || 'AI Chat';
      const chatTitle = cleanChatTitle(msg.title, platform);
      const body = msg.snippet
        ? `${chatTitle}: ${msg.snippet}`
        : `${chatTitle} is waiting for your approval (click to jump to tab).`;
      const res = await triggerAlert({
        kind: 'approval',
        platform,
        title: `${platform} Approval Needed`,
        message: body,
        sender,
        tabFocused: msg.tabFocused
      });
      sendResponse(res);
    })();
    return true;
  }

  if (msg.type === 'ROUTE_CHANGED') {
    const tabId = sender && sender.tab ? sender.tab.id : null;
    if (tabId != null) {
      clearTabDoneTimer(tabId);
      tabStreamStates.delete(tabId);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'STREAM_STATE') {
    const tabId = sender && sender.tab ? sender.tab.id : null;
    if (tabId == null) {
      sendResponse({ ok: false });
      return false;
    }

    const now = Date.now();
    const platform = String(msg.platform || 'AI Chat').trim() || 'AI Chat';
    const title = String(msg.title || platform);
    const prev = tabStreamStates.get(tabId) || {
      working: false,
      startedAt: 0,
      stoppedAt: 0,
      waitingApproval: false,
      lastApprovalAt: 0,
      doneTimer: null
    };

    const isWorking = Boolean(msg.working || msg.streaming || msg.busy);

    if (msg.hasActiveApproval) {
      clearTabDoneTimer(tabId);
      prev.working = false;
      prev.waitingApproval = true;
      prev.startedAt = 0;
      prev.stoppedAt = 0;
      prev.lastApprovalAt = now;
      prev.platform = platform;
      prev.title = title;
      prev.tabFocused = msg.tabFocused;
      prev.sender = sender;
      tabStreamStates.set(tabId, prev);
      sendResponse({ ok: true, state: 'paused-for-approval' });
      return false;
    }

    if (isWorking) {
      // Only allow an actual streaming signal to start a new turn; generic busy spinners only continue an active turn
      if (!prev.working && !msg.streaming) {
        sendResponse({ ok: true, state: 'ignored-busy-without-stream' });
        return false;
      }
      clearTabDoneTimer(tabId);
      const incomingStart = Number(msg.streamStartedAt) || now;
      prev.working = true;
      prev.waitingApproval = false;
      prev.startedAt = prev.startedAt > 0 ? Math.min(prev.startedAt, incomingStart) : incomingStart;
      prev.stoppedAt = 0;
      prev.platform = platform;
      prev.title = title;
      prev.tabFocused = msg.tabFocused;
      prev.sender = sender;
      tabStreamStates.set(tabId, prev);
      sendResponse({ ok: true, state: 'working' });
      return false;
    }

    // Working stopped — verify cleanly after settle window inside unthrottled MV3 service worker
    prev.working = false;
    prev.platform = platform;
    prev.title = title;
    prev.tabFocused = msg.tabFocused;
    prev.sender = sender;
    if (!prev.startedAt) {
      prev.startedAt = Number(msg.streamStartedAt) || 0;
    }
    prev.stoppedAt = Number(msg.streamStoppedAt) || now;

    if (msg.isEmptyLanding || !prev.startedAt) {
      clearTabDoneTimer(tabId);
      prev.startedAt = 0;
      prev.stoppedAt = 0;
      tabStreamStates.set(tabId, prev);
      sendResponse({ ok: true, state: 'ignored-empty-or-unstarted' });
      return false;
    }

    if (prev.waitingApproval || (prev.lastApprovalAt && now - prev.lastApprovalAt < APPROVAL_SUPPRESS_DONE_MS)) {
      clearTabDoneTimer(tabId);
      prev.startedAt = 0;
      prev.stoppedAt = 0;
      tabStreamStates.set(tabId, prev);
      sendResponse({ ok: true, state: 'suppressed-after-approval' });
      return false;
    }

    tabStreamStates.set(tabId, prev);
    scheduleVerifyResponseDone(tabId, DONE_SETTLE_MS, 0);
    sendResponse({ ok: true, state: 'pending-done' });
    return false;
  }

  if (msg.type === 'RESPONSE_DONE') {
    (async () => {
      const tabId = sender && sender.tab ? sender.tab.id : null;
      if (tabId != null) {
        clearTabDoneTimer(tabId);
        const st = tabStreamStates.get(tabId);
        if (st && (st.waitingApproval || (st.lastApprovalAt && Date.now() - st.lastApprovalAt < APPROVAL_SUPPRESS_DONE_MS))) {
          sendResponse({ skipped: 'approval-active' });
          return;
        }
      }
      const platform = String(msg.platform || 'AI Chat').trim() || 'AI Chat';
      const chatTitle = cleanChatTitle(msg.title, platform);
      const res = await triggerAlert({
        kind: 'done',
        platform,
        title: `${platform} Finished`,
        message: `${chatTitle} finished generating its response.`,
        sender,
        tabFocused: msg.tabFocused
      });
      sendResponse(res);
    })();
    return true;
  }

  if (msg.type === 'APPROVAL_CLEARED' || msg.type === 'TAB_FOCUSED') {
    if (sender && sender.tab && sender.tab.id) {
      setPendingBadge(sender.tab.id, false);
      if (msg.type === 'APPROVAL_CLEARED') {
        clearTabDoneTimer(sender.tab.id);
        const st = tabStreamStates.get(sender.tab.id);
        if (st) {
          st.waitingApproval = false;
          st.startedAt = 0;
          st.stoppedAt = 0;
        }
        const active = activeTabToasts.get(sender.tab.id);
        if (active && active.kind === 'approval') {
          dismissVizBridgeToastForTab(sender.tab.id);
        }
      } else if (msg.type === 'TAB_FOCUSED') {
        dismissDoneToastIfTabFocused(sender.tab.id, sender.tab.windowId);
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'TEST_ALERT') {
    (async () => {
      const kind = msg.kind === 'done' ? 'done' : 'approval';
      const settingsOverride = {};
      if (typeof msg.soundEnabled === 'boolean') settingsOverride.soundEnabled = msg.soundEnabled;
      if (typeof msg.notifyDesktop === 'boolean') settingsOverride.notifyDesktop = msg.notifyDesktop;
      if (typeof msg.volume === 'number' && Number.isFinite(msg.volume)) settingsOverride.volume = msg.volume;

      const res = await triggerAlert({
        kind,
        platform: 'VizBridge',
        title: kind === 'done' ? 'Test · Response Finished' : 'Test · Approval Needed',
        message: kind === 'done'
          ? 'Preview of your Response Finished desktop toast and sound.'
          : 'Desktop toast & sound are working! Click a real alert to jump straight to your Gemini, Claude, or ChatGPT tab.',
        sender: null,
        force: true,
        presetOverride: msg.preset || '',
        settingsOverride
      });
      sendResponse(res);
    })();
    return true;
  }

  if (msg.type === 'GET_STATE') {
    (async () => {
      const [settings, stats, bridge] = await Promise.all([
        getSettings(),
        getStats(),
        checkVizBridgeHealth()
      ]);
      const manifest = chrome.runtime.getManifest ? chrome.runtime.getManifest() : {};
      sendResponse({
        settings,
        stats,
        bridge,
        workerVersion: WORKER_PROTOCOL_VERSION,
        manifestVersion: manifest.version || ''
      });
    })();
    return true;
  }

  if (msg.type === 'RESET_STATS') {
    (async () => {
      const stats = await resetStats();
      sendResponse({ ok: true, stats });
    })();
    return true;
  }

  return false;
});

if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes.enabled) return;
    if (changes.enabled.newValue === false) {
      stopActiveTabPolling();
    } else {
      ensureKeepaliveAlarm();
      pollOpenChatTabs().catch(() => {});
    }
  });
}

// Bootstrap alarm, restore pinned toast click listeners, and kick off open-tab polling on worker wake
ensureKeepaliveAlarm();
restoreActiveToastListeners().catch(() => {});
pollOpenChatTabs().catch(() => {});

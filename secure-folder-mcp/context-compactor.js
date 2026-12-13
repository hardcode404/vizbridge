'use strict';

// Context compaction & manual resume for chat-based LLMs that drive VizBridge.
//
// VizBridge cannot see or shrink the chat history of a cloud LLM, but it does see every
// tool call and result that flows into that chat. This module:
//   1. Meters tool traffic (arguments + results + image estimates) as an estimate of
//      how much of the model's context VizBridge has filled.
//   2. When the meter crosses configurable thresholds, appends a concise notice asking
//      the model to call `compact_context`.
//   3. `compact` stores a checkpoint (.md + metadata index) with a memorable short ID,
//      clear title, conversation linkage, plan, files changed, commands, jobs, and git status.
//   4. `resume` loads a checkpoint by full ID, short ID (e.g. VB-F47A), conversation ID,
//      or newest checkpoint so any new chat can continue cleanly across restarts.
//
// Checkpoints live outside the project: ~/.bridge/context/<project-hash>/<id>.md (+ index.json)
// (override the base folder with BRIDGE_CONTEXT_DIR).

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { getVizBridgeHomeDir } = require('./home-dir');

const CHARS_PER_TOKEN = 4;
const DEFAULT_BUDGET_TOKENS = 512000;
const DEFAULT_WARN_RATIO = 0.70;
const DEFAULT_URGENT_RATIO = 0.90;
const DEFAULT_IMAGE_TOKENS = 1000;
const DEFAULT_IDLE_RESET_MIN = 60;
const URGENT_REPEAT_EVERY = 5;
const MAX_CHECKPOINTS = 40;
const MAX_SUMMARY_CHARS = 24000;
const MAX_LIST_ITEMS = 60;
const MAX_COMMANDS = 15;

const WRITE_TOOLS = new Set([
  'write', 'write_file', 'edit', 'edit_file', 'str_replace_editor',
  'write_files', 'write_multiple_files', 'delete_file', 'revert_file'
]);
const COMMAND_TOOLS = new Set(['execute_command', 'bash', 'pwsh']);

function estimateTokens(text) {
  return Math.ceil(String(text || '').length / CHARS_PER_TOKEN);
}

function clip(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? s.slice(0, max) + `\n…(truncated, ${s.length - max} more chars)` : s;
}

function toList(value) {
  if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
  if (typeof value === 'string' && value.trim()) {
    return value.split(/\r?\n/).map(s => s.replace(/^\s*[-*]\s*/, '').trim()).filter(Boolean);
  }
  return [];
}

function newCheckpointId(now) {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${stamp}-${crypto.randomBytes(2).toString('hex')}`;
}

function makeShortId(id) {
  const raw = String(id || '').trim();
  if (/^(CONV|CTX)-[0-9A-Za-z]{4,}$/i.test(raw)) return raw.toUpperCase();
  const suffix = raw.split('-').pop() || crypto.randomBytes(2).toString('hex');
  return `CONV-${suffix.slice(0, 4).toUpperCase()}`;
}

function generateConversationId(existing) {
  const hasId = (candidate) => {
    if (!existing) return false;
    if (existing instanceof Map || existing instanceof Set) return existing.has(candidate);
    if (Array.isArray(existing)) return existing.some((x) => (typeof x === 'string' ? x : x && x.id) === candidate);
    return false;
  };
  for (let i = 0; i < 32; i++) {
    const candidate = `CONV-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    if (!hasId(candidate)) return candidate;
  }
  return `CONV-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function deriveTitle(explicitTitle, summary, conversation) {
  const t = String(explicitTitle || '').trim();
  if (t) return clip(t, 140);
  if (conversation && conversation.title && !/^Conversation \d+$/i.test(conversation.title)) {
    return clip(conversation.title, 140);
  }
  const firstLine = String(summary || '').split(/\r?\n/)[0] || '';
  const firstSentence = firstLine.split(/(?<=[.!?])\s+/)[0] || firstLine;
  return clip(firstSentence.trim() || 'Saved Context Checkpoint', 100);
}

function hashRootDir(root) {
  return crypto.createHash('sha256').update(String(root || '').toLowerCase()).digest('hex').slice(0, 16);
}

function parseMetaFromMarkdown(id, md) {
  const text = String(md || '');
  const titleMatch = text.match(/^- Title:\s*(.+)$/m);
  const shortMatch = text.match(/^- Resume ID:\s*(.+)$/m);
  const convMatch = text.match(/^- Conversation:\s*(.+)$/m);
  const createdMatch = text.match(/^- Created:\s*(.+)$/m);
  const projectMatch = text.match(/^- Project:\s*(.+)$/m);
  const summaryMatch = text.match(/## Summary\s*\r?\n([\s\S]*?)(\r?\n## |\r?\n---|$)/);
  const summaryRaw = summaryMatch ? summaryMatch[1].trim() : '';
  return {
    id,
    shortId: shortMatch ? shortMatch[1].trim() : makeShortId(id),
    title: titleMatch ? titleMatch[1].trim() : deriveTitle('', summaryRaw, null),
    conversationId: convMatch ? convMatch[1].trim() : '',
    folder: projectMatch ? projectMatch[1].trim() : '',
    createdAt: createdMatch ? (Date.parse(createdMatch[1].trim()) || Date.now()) : Date.now(),
    summaryPreview: clip(summaryRaw.replace(/\s+/g, ' '), 180)
  };
}

function createContextCompactor(options = {}) {
  const getRoot = options.getRoot || (() => process.cwd());
  const getPlan = options.getPlan || (() => []);
  const getJobs = options.getJobs || (() => []);
  const getConversation = options.getConversation || (() => null);
  const onCheckpointSaved = typeof options.onCheckpointSaved === 'function' ? options.onCheckpointSaved : null;
  const onUsageChanged = typeof options.onUsageChanged === 'function' ? options.onUsageChanged : null;
  const now = options.now || (() => Date.now());
  const baseDir = options.storeDir || process.env.BRIDGE_CONTEXT_DIR || path.join(getVizBridgeHomeDir(), 'context');

  const envBudget = parseInt(process.env.BRIDGE_CONTEXT_BUDGET, 10);
  let budgetTokens = Number.isFinite(options.budgetTokens) ? options.budgetTokens
    : Number.isFinite(envBudget) ? envBudget : DEFAULT_BUDGET_TOKENS;

  const envWarn = Number(process.env.BRIDGE_CONTEXT_WARN_PCT);
  let warnRatio = Number.isFinite(options.warnRatio) ? options.warnRatio
    : (Number.isFinite(envWarn) && envWarn > 0 && envWarn <= 100 ? envWarn / 100 : DEFAULT_WARN_RATIO);

  const envUrgent = Number(process.env.BRIDGE_CONTEXT_URGENT_PCT);
  let urgentRatio = Number.isFinite(options.urgentRatio) ? options.urgentRatio
    : (Number.isFinite(envUrgent) && envUrgent > 0 && envUrgent <= 100 ? envUrgent / 100 : DEFAULT_URGENT_RATIO);

  const envImgTok = parseInt(process.env.BRIDGE_CONTEXT_IMAGE_TOKENS, 10);
  let imageTokens = Number.isFinite(options.imageTokens) ? options.imageTokens
    : Number.isFinite(envImgTok) ? Math.max(0, envImgTok) : DEFAULT_IMAGE_TOKENS;

  const envIdle = parseInt(process.env.BRIDGE_CONTEXT_IDLE_RESET_MIN, 10);
  let idleResetMs = (Number.isFinite(options.idleResetMinutes) ? options.idleResetMinutes
    : Number.isFinite(envIdle) ? envIdle : DEFAULT_IDLE_RESET_MIN) * 60000;

  let brandTitle = String(options.brandTitle || process.env.BRIDGE_BRAND_TITLE || 'VizBridge').trim() || 'VizBridge';

  const DEFAULT_METER_KEY = '__default__';
  const meters = new Map();
  function createEmptyMeter() {
    return { tokens: 0, calls: 0, lastCallAt: 0, warned: false, urgentAtCall: 0, sinceCheckpoint: null };
  }
  function resolveMeterKey(convId) {
    const explicit = String(convId || '').trim();
    if (explicit) return explicit;
    const active = getConversation();
    if (active && active.id) return String(active.id).trim();
    return DEFAULT_METER_KEY;
  }
  function getMeter(convId) {
    const key = resolveMeterKey(convId);
    if (!meters.has(key)) meters.set(key, createEmptyMeter());
    return { key, meter: meters.get(key) };
  }
  function adoptDefaultMeter(convId) {
    const key = String(convId || '').trim();
    if (!key || key === DEFAULT_METER_KEY) return;
    const def = meters.get(DEFAULT_METER_KEY);
    if (!def || (def.tokens === 0 && def.calls === 0)) return;
    if (!meters.has(key)) {
      meters.set(key, def);
    } else {
      const target = meters.get(key);
      target.tokens += def.tokens;
      target.calls += def.calls;
      target.lastCallAt = Math.max(target.lastCallAt, def.lastCallAt);
    }
    meters.delete(DEFAULT_METER_KEY);
  }
  function hydrateMeter(convId, data = {}) {
    const key = String(convId || '').trim();
    if (!key || key === DEFAULT_METER_KEY) return;
    const tokens = Math.max(0, Math.round(Number(data.tokens) || 0));
    const calls = Math.max(0, Math.round(Number(data.calls) || 0));
    const lastCallAt = Number(data.lastCallAt) || 0;
    const t = now();
    if (idleResetMs > 0 && lastCallAt > 0 && t - lastCallAt > idleResetMs) {
      meters.set(key, createEmptyMeter());
      return;
    }
    meters.set(key, {
      tokens,
      calls,
      lastCallAt,
      warned: budgetTokens > 0 && (tokens / budgetTokens) >= warnRatio,
      urgentAtCall: 0,
      sinceCheckpoint: data.sinceCheckpoint || null
    });
  }
  const touchedByRoot = new Map(); // root -> Map(relPath -> last op)
  const commands = []; // { command, ok, at }

  function storeDirFor(rootPath) {
    return path.join(baseDir, hashRootDir(rootPath || getRoot()));
  }

  function storeDir() {
    return storeDirFor(getRoot());
  }

  function readIndex(dir) {
    const idxFile = path.join(dir, 'index.json');
    let map = new Map();
    if (fs.existsSync(idxFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(idxFile, 'utf-8'));
        const items = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.checkpoints) ? parsed.checkpoints : []);
        for (const item of items) {
          if (item && item.id) map.set(item.id, item);
        }
      } catch (e) {}
    }
    // Sync with actual .md files on disk so manually dropped/legacy files appear cleanly
    let diskIds = [];
    try {
      diskIds = fs.readdirSync(dir).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)).sort();
    } catch (e) {
      return [];
    }
    const diskSet = new Set(diskIds);
    for (const key of Array.from(map.keys())) {
      if (!diskSet.has(key)) map.delete(key);
    }
    let dirty = false;
    for (const id of diskIds) {
      if (!map.has(id)) {
        try {
          const md = fs.readFileSync(path.join(dir, `${id}.md`), 'utf-8');
          map.set(id, parseMetaFromMarkdown(id, md));
          dirty = true;
        } catch (e) {}
      }
    }
    const sorted = Array.from(map.values()).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id)));
    if (dirty) writeIndex(dir, sorted);
    return sorted;
  }

  function writeIndex(dir, entries) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const idxFile = path.join(dir, 'index.json');
      const tmp = `${idxFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ checkpoints: entries }, null, 2), 'utf-8');
      fs.renameSync(tmp, idxFile);
    } catch (e) {}
  }

  function resetMeter(convId) {
    if (convId === '*') {
      for (const [k, m] of meters.entries()) {
        m.tokens = 0;
        m.calls = 0;
        m.warned = false;
        m.urgentAtCall = 0;
        if (onUsageChanged) {
          try { onUsageChanged(usage(k), k === DEFAULT_METER_KEY ? '' : k); } catch (e) {}
        }
      }
      if (!meters.size && onUsageChanged) {
        try { onUsageChanged(usage(), ''); } catch (e) {}
      }
      return;
    }
    const { key, meter } = getMeter(convId);
    meter.tokens = 0;
    meter.calls = 0;
    meter.warned = false;
    meter.urgentAtCall = 0;
    if (onUsageChanged) {
      try { onUsageChanged(usage(key), key === DEFAULT_METER_KEY ? '' : key); } catch (e) {}
    }
  }

  function touched(rootPath) {
    const root = rootPath || getRoot();
    if (!touchedByRoot.has(root)) touchedByRoot.set(root, new Map());
    return touchedByRoot.get(root);
  }

  function recordFiles(name, args) {
    if (!WRITE_TOOLS.has(name)) return;
    if (name === 'str_replace_editor' && args.command === 'view') return;
    const op = name === 'delete_file' ? 'deleted' : name === 'revert_file' ? 'reverted' : 'written';
    const paths = (name === 'write_files' || name === 'write_multiple_files')
      ? (Array.isArray(args.files) ? args.files.map(f => f && (f.path || f.file_path)) : [])
      : [args.path || args.file_path];
    for (const p of paths) {
      if (typeof p === 'string' && p) {
        const map = touched();
        map.delete(p);
        map.set(p, op);
      }
    }
  }

  function recordCommand(name, args, ok) {
    let command = null;
    if (COMMAND_TOOLS.has(name)) command = args.command;
    else if (name === 'manage_background_job' && args.action === 'start') command = `[background] ${args.command}`;
    if (typeof command !== 'string' || !command) return;
    commands.push({ command: clip(command, 300), ok, at: now() });
    while (commands.length > MAX_COMMANDS) commands.shift();
  }

  function usage(convId) {
    const { key, meter } = getMeter(convId);
    return {
      conversationId: key === DEFAULT_METER_KEY ? '' : key,
      tokens: meter.tokens,
      budget: budgetTokens,
      warnRatio,
      urgentRatio,
      imageTokens,
      ratio: budgetTokens > 0 ? meter.tokens / budgetTokens : 0,
      calls: meter.calls,
      sinceCheckpoint: meter.sinceCheckpoint
    };
  }

  function allUsages() {
    const out = {};
    for (const key of meters.keys()) {
      if (key === DEFAULT_METER_KEY) continue;
      out[key] = usage(key);
    }
    return out;
  }

  function noticeFor(convId) {
    if (!(budgetTokens > 0)) return '';
    const { key, meter } = getMeter(convId);
    const { ratio, tokens } = usage(key);
    const pct = Math.round(ratio * 100);
    if (ratio >= urgentRatio) {
      if (meter.urgentAtCall && meter.calls - meter.urgentAtCall < URGENT_REPEAT_EVERY) return '';
      meter.urgentAtCall = meter.calls;
      return `\n\n[${brandTitle} context notice: URGENT] About ${tokens} tokens of tool traffic (~${pct}% of the ${budgetTokens}-token budget) are in this chat. ` +
        'Before doing anything else, call `compact_context` to update this conversation\'s living context (short, high-signal summary of goal, decisions, current state, key files, and next steps). ' +
        'Then tell the user they can start a new chat and ask to continue the last conversation (or use this Conversation ID) to resume cleanly.';
    }
    if (ratio >= warnRatio && !meter.warned) {
      meter.warned = true;
      return `\n\n[${brandTitle} context notice] About ${tokens} tokens of tool traffic (~${pct}% of the ${budgetTokens}-token budget) are in this chat. ` +
        'At the next natural stopping point, call `compact_context` to refresh this conversation\'s living context. Prefer targeted reads (search_files, line ranges) over re-reading whole files.';
    }
    return '';
  }

  function recordCall(name, args, resultText, isError, extraTokens = 0, convId = '') {
    args = args || {};
    const targetConvId = String(convId || args.conversation_id || '').trim();
    if (targetConvId) adoptDefaultMeter(targetConvId);
    const { key, meter } = getMeter(targetConvId);
    const t = now();
    if (idleResetMs > 0 && meter.lastCallAt && t - meter.lastCallAt > idleResetMs) resetMeter(key);
    meter.lastCallAt = t;
    meter.calls += 1;
    let argText = '';
    try { argText = JSON.stringify(args); } catch (e) {}
    const bonus = Number.isFinite(extraTokens) && extraTokens > 0 ? Math.round(extraTokens) : 0;
    meter.tokens += estimateTokens(argText) + estimateTokens(resultText) + bonus;
    if (!isError) recordFiles(name, args);
    recordCommand(name, args, !isError);
    if (onUsageChanged) {
      try { onUsageChanged(usage(key), key === DEFAULT_METER_KEY ? '' : key); } catch (e) {}
    }
    if (name === 'compact_context' || name === 'resume_context' || name === 'start_conversation') return '';
    return noticeFor(key);
  }

  function gitStatus(root) {
    try {
      const out = execFileSync('git', ['status', '--short', '--branch'], {
        cwd: root, timeout: 3000, encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
      });
      const lines = out.split(/\r?\n/).filter(Boolean);
      return lines.length > 40 ? [...lines.slice(0, 40), `… ${lines.length - 40} more`] : lines;
    } catch (e) {
      return null;
    }
  }

  function section(title, lines) {
    return lines && lines.length ? `## ${title}\n${lines.map(l => `- ${l}`).join('\n')}\n` : '';
  }

  function buildCheckpoint(id, shortId, title, convId, input, meterStats, targetRoot) {
    const root = targetRoot || getRoot();
    const plan = (getPlan() || []).map(p => `[${p.completed ? 'x' : ' '}] ${p.id}. ${p.task}`);
    const files = Array.from(touched(root).entries()).slice(-MAX_LIST_ITEMS).map(([p, op]) => `${p} (${op})`);
    const cmds = commands.map(c => `${c.ok ? 'ok' : 'failed'}: ${c.command}`);
    const jobs = (getJobs() || []).map(j => `#${j.id} [${j.status}] ${j.command}`);
    const git = gitStatus(root);
    const m = meterStats || getMeter(convId).meter;

    let md = `# ${brandTitle} context checkpoint ${id}\n\n`;
    md += `- Resume ID: ${shortId}\n`;
    md += `- Created: ${new Date(now()).toISOString()}\n`;
    md += `- Project: ${root}\n`;
    md += `- Title: ${clip(title, 200)}\n`;
    if (convId) md += `- Conversation: ${convId}\n`;
    md += `- Tool traffic before compaction: ~${m.tokens} tokens over ${m.calls} calls\n\n`;
    md += `## Summary\n${clip(input.summary, MAX_SUMMARY_CHARS).trim()}\n\n`;
    md += section('Next steps', toList(input.next_steps).slice(0, MAX_LIST_ITEMS));
    md += section('Open questions', toList(input.open_questions).slice(0, MAX_LIST_ITEMS));
    md += section('Key files', toList(input.key_files).slice(0, MAX_LIST_ITEMS));
    md += `\n---\n_Collected by ${brandTitle}_\n\n`;
    md += section('Plan', plan) || '## Plan\n- (no plan set)\n';
    md += section(`Files changed through ${brandTitle} this session`, files) || `## Files changed through ${brandTitle} this session\n- (none)\n`;
    md += section('Recent commands', cmds);
    md += section('Background jobs', jobs);
    if (git) md += `## git status\n\`\`\`\n${git.join('\n') || '(clean)'}\n\`\`\`\n`;
    return md;
  }

  function listCheckpoints(rootPath) {
    const dir = storeDirFor(rootPath);
    try {
      return fs.readdirSync(dir).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)).sort();
    } catch (e) {
      return [];
    }
  }

  function listCheckpointEntries(rootPath) {
    return readIndex(storeDirFor(rootPath));
  }

  function prune(dir) {
    const entries = readIndex(dir);
    const overflow = entries.length - MAX_CHECKPOINTS;
    if (overflow <= 0) return;
    const toRemove = entries.slice(0, overflow);
    for (const item of toRemove) {
      try { fs.unlinkSync(path.join(dir, `${item.id}.md`)); } catch (e) {}
    }
    writeIndex(dir, entries.slice(overflow));
  }

  function compact(input = {}) {
    const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
    if (summary.length < 20) {
      throw new Error('summary is required: describe the goal, key decisions, what is done, and what is left (at least a few sentences).');
    }
    const createdAt = now();
    const activeConv = getConversation();
    const convId = String(input.conversation_id || (activeConv && activeConv.id) || '').trim();
    const targetRoot = input.folder || (activeConv && activeConv.folder) || getRoot();
    const dir = storeDirFor(targetRoot);
    fs.mkdirSync(dir, { recursive: true });
    const existingEntries = readIndex(dir);

    // Permanent Living Conversation: when linked to a conversation, overwrite its single living context file in place
    let existingForConv = null;
    if (convId) {
      const cLower = convId.toLowerCase();
      existingForConv = existingEntries.find(
        (e) => (e.conversationId || '').toLowerCase() === cLower || (e.id || '').toLowerCase() === cLower || (e.shortId || '').toLowerCase() === cLower
      ) || null;
    }

    const id = existingForConv
      ? existingForConv.id
      : (convId && /^[0-9A-Za-z_-]{3,48}$/.test(convId) ? convId : newCheckpointId(createdAt));
    const shortId = convId && /^(CONV|CTX)-[0-9A-Za-z]{4,}$/i.test(convId)
      ? convId.toUpperCase()
      : (existingForConv && existingForConv.shortId ? existingForConv.shortId : makeShortId(id));
    const title = deriveTitle(input.title, summary, activeConv);
    const meterTargetId = convId || shortId;
    adoptDefaultMeter(meterTargetId);
    const { key: meterKey, meter: activeMeter } = getMeter(meterTargetId);
    const before = activeMeter.tokens;
    const md = buildCheckpoint(id, shortId, title, meterTargetId, { ...input, summary }, activeMeter, targetRoot);

    const file = path.join(dir, `${id}.md`);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, md, 'utf-8');
    fs.renameSync(tmp, file);

    const meta = {
      id,
      shortId,
      title,
      conversationId: meterTargetId,
      folder: targetRoot,
      createdAt,
      tokensBefore: before,
      summaryPreview: clip(summary.replace(/\s+/g, ' '), 200)
    };
    // Remove any duplicate older entries for the same conversation so each conversation has one permanent living context
    const entries = existingEntries.filter((e) => {
      if (e.id === id) return false;
      if (convId && (e.conversationId || '').toLowerCase() === convId.toLowerCase()) {
        try { fs.unlinkSync(path.join(dir, `${e.id}.md`)); } catch (err) {}
        return false;
      }
      return true;
    });
    entries.push(meta);
    writeIndex(dir, entries);
    prune(dir);

    activeMeter.sinceCheckpoint = id;
    resetMeter(meterKey);
    if (onCheckpointSaved) {
      try { onCheckpointSaved(meta, md); } catch (e) {}
    }
    return `Living conversation memory updated (${shortId} — "${title}", ${before} tokens summarized).\n\n` +
      `To continue later in a new chat, ask to continue the last conversation or run \`resume_context\` with \`conversation_id: "${shortId}"\`.\n\n` + md;
  }

  function resolveEntry(entries, query) {
    const q = String(query || '').trim();
    if (!q) return entries[entries.length - 1] || null;
    if (!/^[0-9A-Za-z_-]+$/.test(q)) throw new Error('Invalid conversation_id.');
    const qLower = q.toLowerCase();
    // 1. Exact full id or conversationId
    let match = entries.find(e => e.id.toLowerCase() === qLower || (e.conversationId || '').toLowerCase() === qLower);
    if (match) return match;
    // 2. Exact shortId (CONV-XXXX / CTX-XXXX) or bare 4-char hex suffix
    match = entries.find(e =>
      (e.shortId || '').toLowerCase() === qLower ||
      (e.shortId || '').toLowerCase() === `conv-${qLower}` ||
      (e.shortId || '').toLowerCase() === `ctx-${qLower}`
    );
    if (match) return match;
    // 3. Prefix match on full id
    const byPrefix = entries.filter(e => e.id.toLowerCase().startsWith(qLower));
    if (byPrefix.length) return byPrefix[byPrefix.length - 1];
    return null;
  }

  function resume(input = {}) {
    if (input.list) {
      return 'Listing other conversations is disabled for privacy. Omit conversation_id to automatically continue the latest conversation, or pass an explicit Conversation ID provided by the user.';
    }
    const targetRoot = input.folder || getRoot();
    const dir = storeDirFor(targetRoot);
    const entries = readIndex(dir);
    const query = input.conversation_id || input.checkpoint_id || '';
    if (!entries.length && !query) {
      return `No saved conversation context found for ${targetRoot} yet. Start working; call compact_context after milestones to keep this conversation's living context updated.`;
    }
    const target = resolveEntry(entries, query);
    if (!target) {
      throw new Error(`Conversation "${query}" not found. Ask the user for a valid Conversation ID or omit conversation_id to continue the latest conversation.`);
    }
    let md;
    try {
      md = fs.readFileSync(path.join(dir, `${target.id}.md`), 'utf-8');
    } catch (e) {
      throw new Error(`Conversation "${query}" context file not found.`);
    }
    const targetMeterId = target.conversationId || target.shortId || target.id;
    const { key: resumedKey, meter: resumedMeter } = getMeter(targetMeterId);
    resumedMeter.sinceCheckpoint = target.id;
    resetMeter(resumedKey);
    const displayId = target.shortId || target.conversationId || target.id;
    return `Resuming conversation ${displayId} ("${target.title || 'Untitled'}"). Treat the living context below as your persistent working memory for this project (goal, user preferences, decisions, current state, and next steps); verify current files before editing and keep it updated via compact_context as you make progress.\n\n` + md;
  }

  function getCheckpointContent(id, rootPath) {
    if (!/^[0-9A-Za-z_-]+$/.test(String(id || ''))) return null;
    const dir = storeDirFor(rootPath);
    const entries = readIndex(dir);
    const target = resolveEntry(entries, id);
    if (!target) return null;
    try {
      const content = fs.readFileSync(path.join(dir, `${target.id}.md`), 'utf-8');
      return { ...target, content };
    } catch (e) {
      return null;
    }
  }

  function deleteCheckpoint(id, rootPath) {
    if (!/^[0-9A-Za-z_-]+$/.test(String(id || ''))) return false;
    const dir = storeDirFor(rootPath);
    const entries = readIndex(dir);
    const target = resolveEntry(entries, id);
    if (!target) return false;
    try { fs.unlinkSync(path.join(dir, `${target.id}.md`)); } catch (e) {}
    writeIndex(dir, entries.filter(e => e.id !== target.id));
    return true;
  }

  function deleteConversationEntries(keys, rootPath) {
    const keyList = Array.isArray(keys) ? keys : [keys];
    const normSet = new Set(
      keyList
        .map((k) => String(k || '').trim().toLowerCase())
        .filter(Boolean)
    );
    if (!normSet.size) return 0;
    const dir = storeDirFor(rootPath);
    const entries = readIndex(dir);
    let removed = 0;
    const kept = [];
    for (const e of entries) {
      const matches =
        normSet.has(String(e.id || '').toLowerCase()) ||
        normSet.has(String(e.shortId || '').toLowerCase()) ||
        normSet.has(String(e.conversationId || '').toLowerCase());
      if (matches) {
        try { fs.unlinkSync(path.join(dir, `${e.id}.md`)); } catch (err) {}
        removed++;
      } else {
        kept.push(e);
      }
    }
    if (removed > 0) {
      writeIndex(dir, kept);
    }
    for (const k of keyList) {
      const clean = String(k || '').trim();
      if (clean && meters.has(clean)) meters.delete(clean);
    }
    return removed;
  }

  function importCheckpoint(record, rootPath) {
    if (!record || !record.id || !record.content) return null;
    const dir = storeDirFor(rootPath);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${record.id}.md`);
    fs.writeFileSync(file, String(record.content), 'utf-8');
    const entries = readIndex(dir).filter(e => e.id !== record.id);
    const meta = {
      id: record.id,
      shortId: record.shortId || makeShortId(record.id),
      title: record.title || 'Restored Checkpoint',
      conversationId: record.conversationId || '',
      folder: rootPath || record.folder || getRoot(),
      createdAt: record.createdAt || Date.now(),
      tokensBefore: record.tokensBefore || 0,
      summaryPreview: record.summaryPreview || ''
    };
    entries.push(meta);
    writeIndex(dir, entries);
    prune(dir);
    return meta;
  }

  function configure(patch = {}) {
    if (Number.isFinite(Number(patch.budgetTokens)) && Number(patch.budgetTokens) >= 0) {
      budgetTokens = Math.round(Number(patch.budgetTokens));
    }
    if (Number.isFinite(Number(patch.warnPct)) && Number(patch.warnPct) > 0 && Number(patch.warnPct) <= 100) {
      warnRatio = Number(patch.warnPct) / 100;
    } else if (Number.isFinite(Number(patch.warnRatio)) && Number(patch.warnRatio) > 0 && Number(patch.warnRatio) <= 1) {
      warnRatio = Number(patch.warnRatio);
    }
    if (Number.isFinite(Number(patch.urgentPct)) && Number(patch.urgentPct) > 0 && Number(patch.urgentPct) <= 100) {
      urgentRatio = Number(patch.urgentPct) / 100;
    } else if (Number.isFinite(Number(patch.urgentRatio)) && Number(patch.urgentRatio) > 0 && Number(patch.urgentRatio) <= 1) {
      urgentRatio = Number(patch.urgentRatio);
    }
    if (urgentRatio < warnRatio) urgentRatio = Math.min(1, warnRatio + 0.05);
    if (Number.isFinite(Number(patch.imageTokens)) && Number(patch.imageTokens) >= 0) {
      imageTokens = Math.round(Number(patch.imageTokens));
    }
    if (Number.isFinite(Number(patch.idleResetMinutes)) && Number(patch.idleResetMinutes) >= 0) {
      idleResetMs = Math.round(Number(patch.idleResetMinutes)) * 60000;
    }
    if (typeof patch.brandTitle === 'string' && patch.brandTitle.trim()) {
      brandTitle = patch.brandTitle.trim();
    }
    if (onUsageChanged) {
      try {
        if (meters.size > 0) {
          for (const key of meters.keys()) {
            onUsageChanged(usage(key), key === DEFAULT_METER_KEY ? '' : key);
          }
        } else {
          onUsageChanged(usage(), '');
        }
      } catch (e) {}
    }
  }

  return {
    recordCall,
    compact,
    resume,
    usage,
    allUsages,
    adoptDefaultMeter,
    hydrateMeter,
    configure,
    listCheckpoints,
    listCheckpointEntries,
    getCheckpointContent,
    deleteCheckpoint,
    deleteConversationEntries,
    importCheckpoint,
    resetMeter,
    setBudget(tokens) { if (Number.isFinite(tokens) && tokens >= 0) budgetTokens = tokens; },
    get imageTokens() { return imageTokens; },
    get storeDir() { return storeDir(); },
    storeDirFor
  };
}

module.exports = {
  createContextCompactor,
  estimateTokens,
  hashRootDir,
  makeShortId,
  generateConversationId,
  DEFAULT_BUDGET_TOKENS,
  DEFAULT_WARN_RATIO,
  DEFAULT_URGENT_RATIO,
  DEFAULT_IMAGE_TOKENS
};

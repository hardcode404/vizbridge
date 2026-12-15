'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { getVizBridgeHomeDir } = require('./home-dir');

const RULE_CANDIDATES = [
  '.vizbridgerules',
  'AGENTS.md',
  'CLAUDE.md',
  '.cursorrules',
  path.join('.github', 'copilot-instructions.md')
];

const USER_SKILL_DIRS = [
  path.join('.vizbridge', 'skills'),
  path.join('.bridge', 'skills'),
  path.join('.gemini', 'skills'),
  path.join('.agents', 'skills'),
  path.join('.claude', 'skills'),
  path.join('.codex', 'skills'),
  path.join('.antigravity', 'skills')
];

const PROJECT_SKILL_DIRS = [
  path.join('.vizbridge', 'skills'),
  path.join('.agents', 'skills'),
  path.join('.claude', 'skills'),
  path.join('.gemini', 'skills'),
  'skills'
];

const MAX_RULE_CHARS = 12000;
const MAX_SKILL_CHARS = 24000;
const MAX_SNAPSHOT_FILE_BYTES = 512 * 1024;
const MAX_CONV_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_SNAPSHOT_BYTES = 128 * 1024 * 1024;
const TRASH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const TRASH_MAX_BYTES = 250 * 1024 * 1024;
const TRASH_SINGLE_ENTRY_CAP = 100 * 1024 * 1024;
const TRASH_SKIP_PATTERNS = [
  /^\.qa(-profile)?$/i,
  /^_edge(?:_|$)/i,
  /^_chrome(?:_|$)/i,
  /^\.chrome$/i,
  /^DawnWebGPUCache$/i,
  /^component_crx_cache$/i,
  /^node_modules$/i,
  /^\.cache$/i,
  /^__pycache__$/i
];

function parseSkillFrontmatter(md, fallbackName) {
  const text = String(md || '');
  let name = fallbackName;
  let description = '';
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fm) {
    const block = fm[1];
    const nameM = block.match(/^\s*name\s*:\s*["']?(.+?)["']?\s*$/m);
    if (nameM && nameM[1].trim()) name = nameM[1].trim();
    const lines = block.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^\s*description\s*:\s*(.*)$/);
      if (!m) continue;
      const val = m[1].trim();
      if (/^[>|][+-]?\d*$/.test(val) || val === '') {
        const folded = [];
        for (let j = i + 1; j < lines.length; j++) {
          if (/^\s+\S/.test(lines[j])) folded.push(lines[j].trim());
          else if (!lines[j].trim()) continue;
          else break;
        }
        description = folded.join(' ').trim();
      } else {
        description = val.replace(/^["']|["']$/g, '').trim();
      }
      break;
    }
  }
  if (!description) {
    const body = fm ? text.slice(fm[0].length) : text;
    const lines = body.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('```'));
    description = (lines[0] || 'Custom skill instructions').slice(0, 180);
  }
  return { name, description: description.slice(0, 240) };
}

function scanSkillDir(dirPath, scope, outMap, projectFolder = '') {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (e) {
    return;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(dirPath, ent.name);
    let skillFile = null;
    let fallbackName = ent.name.replace(/\.md$/i, '');

    if (ent.isDirectory()) {
      const candidate = path.join(full, 'SKILL.md');
      const alt = path.join(full, 'skill.md');
      if (fs.existsSync(candidate)) skillFile = candidate;
      else if (fs.existsSync(alt)) skillFile = alt;
    } else if (ent.isFile() && /\.md$/i.test(ent.name) && ent.name.toLowerCase() !== 'readme.md') {
      skillFile = full;
    }

    if (!skillFile) continue;
    try {
      const stat = fs.statSync(skillFile);
      if (!stat.isFile() || stat.size > 256 * 1024) continue;
      const content = fs.readFileSync(skillFile, 'utf8');
      const meta = parseSkillFrontmatter(content, fallbackName);
      const id = meta.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
      const existing = outMap.get(id);
      const mapKey = (scope === 'project' && existing && existing.scope === 'project' && existing.projectFolder && projectFolder && existing.projectFolder.toLowerCase() !== projectFolder.toLowerCase())
        ? `${id}::${projectFolder.toLowerCase()}`
        : id;
      outMap.set(mapKey, {
        id,
        name: meta.name,
        description: meta.description,
        scope, // 'user' | 'project'
        projectFolder: scope === 'project' ? projectFolder : '',
        sourceDir: dirPath,
        filePath: skillFile,
        size: stat.size,
        updatedAt: stat.mtimeMs
      });
    } catch (e) {}
  }
}

function discoverSkills(projectDirs, extraUserDirs = []) {
  const home = os.homedir();
  const byId = new Map();

  // 1. User-level PC skills first
  for (const rel of USER_SKILL_DIRS) {
    scanSkillDir(path.join(home, rel), 'user', byId);
  }
  if (Array.isArray(extraUserDirs)) {
    for (const customDir of extraUserDirs) {
      if (typeof customDir === 'string' && customDir.trim()) {
        scanSkillDir(path.resolve(customDir.trim()), 'user', byId);
      }
    }
  }

  // 2. Project-level skills override user skills with the same id (supports single folder or array of folders)
  const folders = Array.isArray(projectDirs) ? projectDirs : (projectDirs ? [projectDirs] : []);
  const seenFolders = new Set();
  for (const rawDir of folders) {
    if (!rawDir || typeof rawDir !== 'string') continue;
    const resolvedDir = path.resolve(rawDir);
    const key = resolvedDir.toLowerCase();
    if (seenFolders.has(key) || !fs.existsSync(resolvedDir)) continue;
    seenFolders.add(key);
    for (const rel of PROJECT_SKILL_DIRS) {
      scanSkillDir(path.join(resolvedDir, rel), 'project', byId, resolvedDir);
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function readSkillContent(skillId, projectDirs, extraUserDirs = []) {
  const skills = discoverSkills(projectDirs, extraUserDirs);
  const q = String(skillId || '').trim().toLowerCase();
  const match = skills.find((s) => s.id === q || s.name.toLowerCase() === q || String(s.filePath || '').toLowerCase() === q);
  if (!match) return null;
  try {
    const raw = fs.readFileSync(match.filePath, 'utf8');
    const content = raw.length > MAX_SKILL_CHARS ? raw.slice(0, MAX_SKILL_CHARS) + '\n…(truncated)' : raw;
    return { ...match, content };
  } catch (e) {
    return null;
  }
}

function discoverProjectRules(projectDirs) {
  const folders = Array.isArray(projectDirs) ? projectDirs : (projectDirs ? [projectDirs] : []);
  const found = [];
  const seenFiles = new Set();
  for (const rawDir of folders) {
    if (!rawDir || typeof rawDir !== 'string') continue;
    const projectDir = path.resolve(rawDir);
    if (!fs.existsSync(projectDir)) continue;
    for (const rel of RULE_CANDIDATES) {
      const full = path.join(projectDir, rel);
      const fileKey = full.toLowerCase();
      if (seenFiles.has(fileKey)) continue;
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          seenFiles.add(fileKey);
          const raw = fs.readFileSync(full, 'utf8');
          const content = raw.length > MAX_RULE_CHARS ? raw.slice(0, MAX_RULE_CHARS) + '\n…(truncated)' : raw;
          found.push({
            name: rel.replace(/\\/g, '/'),
            projectFolder: projectDir,
            filePath: full,
            size: Buffer.byteLength(raw, 'utf8'),
            updatedAt: fs.statSync(full).mtimeMs,
            content
          });
        }
      } catch (e) {}
    }
  }
  return found;
}

function saveProjectRuleFile(projectDir, fileName, content) {
  if (!projectDir || !fs.existsSync(projectDir)) throw new Error('Workspace folder does not exist.');
  const allowed = new Set(['AGENTS.md', '.vizbridgerules', 'CLAUDE.md', '.cursorrules']);
  const safeName = allowed.has(fileName) ? fileName : 'AGENTS.md';
  const target = path.join(projectDir, safeName);
  fs.writeFileSync(target, String(content || ''), 'utf8');
  return { name: safeName, filePath: target };
}

function buildUnifiedDiff(before, after, relPath = 'file', maxOutputLines = 220) {
  const aText = before == null ? '' : String(before);
  const bText = after == null ? '' : String(after);
  if (aText === bText) return `--- a/${relPath}\n+++ b/${relPath}\n(No text changes)`;

  const aLines = aText ? aText.split(/\r?\n/) : [];
  const bLines = bText ? bText.split(/\r?\n/) : [];
  if (aLines.length && aLines[aLines.length - 1] === '' && /\r?\n$/.test(aText)) aLines.pop();
  if (bLines.length && bLines[bLines.length - 1] === '' && /\r?\n$/.test(bText)) bLines.pop();

  let prefix = 0;
  const minLen = Math.min(aLines.length, bLines.length);
  while (prefix < minLen && aLines[prefix] === bLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = aLines.slice(prefix, aLines.length - suffix);
  const midB = bLines.slice(prefix, bLines.length - suffix);
  const ctxBefore = aLines.slice(Math.max(0, prefix - 3), prefix);
  const ctxAfter = aLines.slice(aLines.length - suffix, Math.min(aLines.length, aLines.length - suffix + 3));

  const startA = Math.max(1, prefix - ctxBefore.length + 1);
  const startB = startA;
  const countA = ctxBefore.length + midA.length + ctxAfter.length;
  const countB = ctxBefore.length + midB.length + ctxAfter.length;

  const out = [
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -${startA},${countA} +${startB},${countB} @@`
  ];
  for (const l of ctxBefore) out.push(` ${l}`);

  // If reasonably small, compute line-level LCS ops for crisp interleaved +/- lines
  if (midA.length * midB.length <= 250000 && midA.length <= 500 && midB.length <= 500) {
    const n = midA.length;
    const m = midB.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        out.push(` ${midA[i]}`);
        i++;
        j++;
      } else if (i < n && (j === m || dp[i + 1][j] >= dp[i][j + 1])) {
        out.push(`-${midA[i]}`);
        i++;
      } else {
        out.push(`+${midB[j]}`);
        j++;
      }
    }
  } else {
    for (const l of midA) out.push(`-${l}`);
    for (const l of midB) out.push(`+${l}`);
  }

  for (const l of ctxAfter) out.push(` ${l}`);
  if (out.length > maxOutputLines) {
    const omitted = out.length - maxOutputLines;
    return out.slice(0, maxOutputLines).join('\n') + `\n… (${omitted} more diff lines omitted)`;
  }
  return out.join('\n');
}

function getSnapshotsRoot(bridgeHomeDir) {
  return path.join(bridgeHomeDir || getVizBridgeHomeDir(), 'gui-snapshots');
}

function getTrashRoot(bridgeHomeDir) {
  return path.join(bridgeHomeDir || getVizBridgeHomeDir(), 'trash');
}

function getPathSizeBytes(targetPath, limit = Infinity) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (e) {
    return 0;
  }
  if (!stat.isDirectory()) return stat.size || 0;
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(targetPath, { withFileTypes: true });
  } catch (e) {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      total += getPathSizeBytes(full, limit - total);
    } else {
      try {
        total += fs.lstatSync(full).size || 0;
      } catch (e) {}
    }
    if (total >= limit) return total;
  }
  return total;
}

function getTrashBypassReason(targetPath, opts = {}) {
  const base = path.basename(String(targetPath || ''));
  const patterns = Array.isArray(opts.skipPatterns) ? opts.skipPatterns : TRASH_SKIP_PATTERNS;
  if (patterns.some((rx) => rx.test(base))) return 'cache-dir';
  const singleCap = Number.isFinite(opts.singleEntryCap) ? opts.singleEntryCap : TRASH_SINGLE_ENTRY_CAP;
  try {
    if (getPathSizeBytes(targetPath, singleCap + 1) > singleCap) return 'size-cap';
  } catch (e) {}
  return '';
}

function shouldBypassTrash(targetPath, opts = {}) {
  return Boolean(getTrashBypassReason(targetPath, opts));
}

function pruneTrashDir(bridgeHomeDir, opts = {}) {
  const trashRoot = opts.trashDir || getTrashRoot(bridgeHomeDir);
  if (!fs.existsSync(trashRoot)) {
    return { removedEntries: 0, freedBytes: 0, remainingBytes: 0 };
  }
  const maxAgeMs = Number.isFinite(opts.maxAgeMs) ? opts.maxAgeMs : TRASH_MAX_AGE_MS;
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : TRASH_MAX_BYTES;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();

  let names;
  try {
    names = fs.readdirSync(trashRoot);
  } catch (e) {
    return { removedEntries: 0, freedBytes: 0, remainingBytes: 0 };
  }

  const entries = [];
  for (const name of names) {
    const fullPath = path.join(trashRoot, name);
    try {
      const stat = fs.lstatSync(fullPath);
      const size = getPathSizeBytes(fullPath);
      entries.push({ name, fullPath, mtimeMs: stat.mtimeMs || 0, size });
    } catch (e) {}
  }
  entries.sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name));

  let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
  let removedEntries = 0;
  let freedBytes = 0;

  for (const entry of entries) {
    const expired = (now - entry.mtimeMs) > maxAgeMs;
    if (expired || totalBytes > maxBytes) {
      try {
        fs.rmSync(entry.fullPath, { recursive: true, force: true });
        totalBytes -= entry.size;
        freedBytes += entry.size;
        removedEntries++;
      } catch (e) {}
    }
  }
  return { removedEntries, freedBytes, remainingBytes: Math.max(0, totalBytes) };
}

function isBloatedStepSnapshot(snap) {
  return Boolean(
    snap &&
    typeof snap === 'object' &&
    (typeof snap.beforeContent === 'string' || typeof snap.afterContent === 'string')
  );
}

function slimStepSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return snap;
  const { beforeContent, afterContent, ...rest } = snap;
  const out = { ...rest };
  if (typeof beforeContent === 'string') {
    out.beforeBytes = Buffer.byteLength(beforeContent, 'utf8');
  } else if (typeof out.beforeBytes !== 'number') {
    out.beforeBytes = 0;
  }
  if (typeof afterContent === 'string') {
    out.afterBytes = Buffer.byteLength(afterContent, 'utf8');
  } else if (typeof out.afterBytes !== 'number') {
    out.afterBytes = 0;
  }
  return out;
}

function listSnapshotJsonFiles(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return [];
  }
  const files = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      files.push({ dir, name, full: path.resolve(full), mtimeMs: st.mtimeMs || 0, size: st.size || 0 });
    } catch (e) {}
  }
  files.sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name));
  return files;
}

function enforceSnapshotBudget(bridgeHomeDir, activeConvId = '', opts = {}) {
  const snapshotsRoot = getSnapshotsRoot(bridgeHomeDir);
  if (!fs.existsSync(snapshotsRoot)) {
    return { removedFiles: 0, freedBytes: 0, totalBytes: 0 };
  }
  const maxConvBytes = Number.isFinite(opts.maxConvBytes) ? opts.maxConvBytes : MAX_CONV_SNAPSHOT_BYTES;
  const maxTotalBytes = Number.isFinite(opts.maxTotalBytes) ? opts.maxTotalBytes : MAX_TOTAL_SNAPSHOT_BYTES;
  const keepFile = opts.keepFile ? path.resolve(opts.keepFile) : '';

  let removedFiles = 0;
  let freedBytes = 0;

  // 1. Per-conversation cap
  if (activeConvId) {
    const convDir = path.join(snapshotsRoot, String(activeConvId).replace(/[^0-9A-Za-z_-]/g, '_'));
    if (fs.existsSync(convDir)) {
      const files = listSnapshotJsonFiles(convDir);
      let convBytes = files.reduce((s, f) => s + f.size, 0);
      for (const f of files) {
        if (convBytes <= maxConvBytes) break;
        if (keepFile && f.full === keepFile) continue;
        try {
          fs.rmSync(f.full, { force: true });
          convBytes -= f.size;
          freedBytes += f.size;
          removedFiles++;
        } catch (e) {}
      }
    }
  }

  // 2. Global cap across all conversations
  const allFiles = [];
  const touchedDirs = new Set();
  let dirEntries;
  try {
    dirEntries = fs.readdirSync(snapshotsRoot, { withFileTypes: true });
  } catch (e) {
    return { removedFiles, freedBytes, totalBytes: 0 };
  }
  for (const entry of dirEntries) {
    if (!entry.isDirectory()) continue;
    const subDir = path.join(snapshotsRoot, entry.name);
    allFiles.push(...listSnapshotJsonFiles(subDir));
  }
  allFiles.sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.full.localeCompare(b.full));

  let totalBytes = allFiles.reduce((s, f) => s + f.size, 0);
  for (const f of allFiles) {
    if (totalBytes <= maxTotalBytes) break;
    if (keepFile && f.full === keepFile) continue;
    try {
      fs.rmSync(f.full, { force: true });
      totalBytes -= f.size;
      freedBytes += f.size;
      removedFiles++;
      touchedDirs.add(f.dir);
    } catch (e) {}
  }

  for (const d of touchedDirs) {
    try {
      if (fs.existsSync(d) && fs.readdirSync(d).length === 0) {
        fs.rmdirSync(d);
      }
    } catch (e) {}
  }

  return { removedFiles, freedBytes, totalBytes: Math.max(0, totalBytes) };
}

function pruneOrphanSnapshots(bridgeHomeDir, activeConvIds, opts = {}) {
  const snapshotsRoot = getSnapshotsRoot(bridgeHomeDir);
  if (!fs.existsSync(snapshotsRoot)) {
    return { removedDirs: 0, freedBytes: 0 };
  }
  const activeSet = new Set(
    Array.from(activeConvIds || []).map((id) => String(id).replace(/[^0-9A-Za-z_-]/g, '_'))
  );
  const graceMs = Number.isFinite(opts.graceMs) ? opts.graceMs : 60 * 1000;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();

  let entries;
  try {
    entries = fs.readdirSync(snapshotsRoot, { withFileTypes: true });
  } catch (e) {
    return { removedDirs: 0, freedBytes: 0 };
  }

  let removedDirs = 0;
  let freedBytes = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (activeSet.has(entry.name)) continue;
    const fullDir = path.join(snapshotsRoot, entry.name);
    let newestMtime = 0;
    try {
      newestMtime = fs.statSync(fullDir).mtimeMs || 0;
      for (const f of fs.readdirSync(fullDir)) {
        try {
          const mt = fs.statSync(path.join(fullDir, f)).mtimeMs || 0;
          if (mt > newestMtime) newestMtime = mt;
        } catch (e) {}
      }
    } catch (e) {}
    if (graceMs > 0 && (now - newestMtime) < graceMs) continue;
    const size = getPathSizeBytes(fullDir);
    try {
      fs.rmSync(fullDir, { recursive: true, force: true });
      removedDirs++;
      freedBytes += size;
    } catch (e) {}
  }
  return { removedDirs, freedBytes };
}

function saveStepSnapshot(bridgeHomeDir, convId, stepId, payload, opts = {}) {
  try {
    const beforeStr = payload.beforeContent != null ? String(payload.beforeContent) : null;
    const afterStr = payload.afterContent != null ? String(payload.afterContent) : null;
    const hasContent = beforeStr !== null || afterStr !== null;
    const tooBig = (beforeStr && Buffer.byteLength(beforeStr, 'utf8') > MAX_SNAPSHOT_FILE_BYTES) ||
      (afterStr && Buffer.byteLength(afterStr, 'utf8') > MAX_SNAPSHOT_FILE_BYTES);
    const dir = path.join(getSnapshotsRoot(bridgeHomeDir), String(convId).replace(/[^0-9A-Za-z_-]/g, '_'));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${String(stepId).replace(/[^0-9A-Za-z_-]/g, '_')}.json`);
    const diffText = hasContent
      ? buildUnifiedDiff(beforeStr, afterStr, payload.relPath || 'file')
      : (typeof payload.diff === 'string' ? payload.diff : '');
    const record = {
      stepId,
      absPath: payload.absPath || '',
      relPath: payload.relPath || '',
      op: payload.op || 'modify',
      existedBefore: Boolean(payload.existedBefore),
      beforeContent: tooBig ? null : beforeStr,
      afterContent: tooBig ? null : afterStr,
      diff: diffText,
      ts: payload.ts || Date.now()
    };
    fs.writeFileSync(file, JSON.stringify(record), 'utf8');
    if (opts.skipBudget !== true) {
      enforceSnapshotBudget(bridgeHomeDir, convId, { ...opts, keepFile: file });
    }
    return { saved: !tooBig, diff: record.diff };
  } catch (e) {
    return { saved: false, diff: '' };
  }
}

function loadStepSnapshot(bridgeHomeDir, convId, stepId) {
  try {
    const file = path.join(
      getSnapshotsRoot(bridgeHomeDir),
      String(convId).replace(/[^0-9A-Za-z_-]/g, '_'),
      `${String(stepId).replace(/[^0-9A-Za-z_-]/g, '_')}.json`
    );
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return null;
  }
}

function deleteConversationSnapshots(bridgeHomeDir, convId) {
  try {
    const dir = path.join(getSnapshotsRoot(bridgeHomeDir), String(convId).replace(/[^0-9A-Za-z_-]/g, '_'));
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {}
}

function parsePorcelainBranchStatus(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).filter(Boolean);
  if (!lines.length) return { isRepo: true, branch: '', dirtyCount: 0 };
  let branch = '';
  let dirtyCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && line.startsWith('## ')) {
      const header = line.slice(3).trim();
      const unborn = header.match(/^(?:No commits yet on|Initial commit on)\s+(.+)$/i);
      if (unborn) {
        branch = unborn[1].trim();
      } else if (/^HEAD\s*\(/i.test(header)) {
        branch = 'HEAD';
      } else {
        branch = header.split('...')[0].split(/\s+/)[0].trim();
      }
      continue;
    }
    dirtyCount++;
  }
  return { isRepo: true, branch, dirtyCount };
}

function hasGitAncestor(folderPath) {
  let cur = path.resolve(String(folderPath || ''));
  for (let depth = 0; depth < 32; depth++) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return true;
    } catch (e) {}
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return false;
}

function getFolderGitStatus(folderPath) {
  if (!folderPath || !fs.existsSync(folderPath) || !hasGitAncestor(folderPath)) {
    return { isRepo: false, branch: '', dirtyCount: 0 };
  }
  try {
    const out = execFileSync('git', ['status', '--porcelain=v1', '--branch'], {
      cwd: folderPath, timeout: 1500, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    });
    return parsePorcelainBranchStatus(out);
  } catch (e) {
    return { isRepo: false, branch: '', dirtyCount: 0 };
  }
}

function getFolderGitStatusAsync(folderPath) {
  return new Promise((resolve) => {
    if (!folderPath) {
      resolve({ isRepo: false, branch: '', dirtyCount: 0 });
      return;
    }
    fs.access(folderPath, fs.constants.F_OK, (accessErr) => {
      if (accessErr || !hasGitAncestor(folderPath)) {
        resolve({ isRepo: false, branch: '', dirtyCount: 0 });
        return;
      }
      execFile(
        'git',
        ['status', '--porcelain=v1', '--branch'],
        { cwd: folderPath, timeout: 2000, maxBuffer: 512 * 1024, encoding: 'utf8', windowsHide: true },
        (err, stdout) => {
          if (err) {
            resolve({ isRepo: false, branch: '', dirtyCount: 0 });
            return;
          }
          resolve(parsePorcelainBranchStatus(stdout));
        }
      );
    });
  });
}

module.exports = {
  RULE_CANDIDATES,
  USER_SKILL_DIRS,
  PROJECT_SKILL_DIRS,
  MAX_CONV_SNAPSHOT_BYTES,
  MAX_TOTAL_SNAPSHOT_BYTES,
  TRASH_MAX_AGE_MS,
  TRASH_MAX_BYTES,
  TRASH_SINGLE_ENTRY_CAP,
  TRASH_SKIP_PATTERNS,
  discoverSkills,
  readSkillContent,
  discoverProjectRules,
  saveProjectRuleFile,
  buildUnifiedDiff,
  getPathSizeBytes,
  getTrashBypassReason,
  shouldBypassTrash,
  pruneTrashDir,
  isBloatedStepSnapshot,
  slimStepSnapshot,
  enforceSnapshotBudget,
  pruneOrphanSnapshots,
  saveStepSnapshot,
  loadStepSnapshot,
  deleteConversationSnapshots,
  getFolderGitStatus,
  getFolderGitStatusAsync
};

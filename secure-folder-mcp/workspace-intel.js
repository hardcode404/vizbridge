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

function saveStepSnapshot(bridgeHomeDir, convId, stepId, payload) {
  try {
    const beforeStr = payload.beforeContent != null ? String(payload.beforeContent) : null;
    const afterStr = payload.afterContent != null ? String(payload.afterContent) : null;
    const tooBig = (beforeStr && Buffer.byteLength(beforeStr, 'utf8') > MAX_SNAPSHOT_FILE_BYTES) ||
      (afterStr && Buffer.byteLength(afterStr, 'utf8') > MAX_SNAPSHOT_FILE_BYTES);
    const dir = path.join(getSnapshotsRoot(bridgeHomeDir), String(convId).replace(/[^0-9A-Za-z_-]/g, '_'));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${String(stepId).replace(/[^0-9A-Za-z_-]/g, '_')}.json`);
    const record = {
      stepId,
      absPath: payload.absPath || '',
      relPath: payload.relPath || '',
      op: payload.op || 'modify',
      existedBefore: Boolean(payload.existedBefore),
      beforeContent: tooBig ? null : beforeStr,
      afterContent: tooBig ? null : afterStr,
      diff: buildUnifiedDiff(beforeStr, afterStr, payload.relPath || 'file'),
      ts: payload.ts || Date.now()
    };
    fs.writeFileSync(file, JSON.stringify(record), 'utf8');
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
  discoverSkills,
  readSkillContent,
  discoverProjectRules,
  saveProjectRuleFile,
  buildUnifiedDiff,
  saveStepSnapshot,
  loadStepSnapshot,
  deleteConversationSnapshots,
  getFolderGitStatus,
  getFolderGitStatusAsync
};

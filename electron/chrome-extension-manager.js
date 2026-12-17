'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { getVizBridgeHomeDir } = require('../secure-folder-mcp/home-dir');

function getBundledExtensionDir(appRootDir) {
  const root = appRootDir || path.join(__dirname, '..');
  if (root.includes('app.asar') && !root.includes('app.asar.unpacked')) {
    const unpackedRoot = root.replace(/app\.asar([\\/]|$)/, 'app.asar.unpacked$1');
    const unpackedDir = path.join(unpackedRoot, 'chrome-extension');
    if (fs.existsSync(path.join(unpackedDir, 'manifest.json'))) {
      return unpackedDir;
    }
  }
  return path.join(root, 'chrome-extension');
}

function getTargetExtensionDir(bridgeHomeDir) {
  const home = bridgeHomeDir || getVizBridgeHomeDir();
  return path.join(home, 'chrome-extension');
}

function readManifestSafe(dirPath) {
  try {
    const manifestPath = path.join(dirPath, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return null;
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (_err) {
    return null;
  }
}

function listRelativeFiles(dirPath, prefix = '') {
  const results = [];
  if (!fs.existsSync(dirPath)) return results;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const rel = prefix ? path.join(prefix, entry.name) : entry.name;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...listRelativeFiles(full, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

function syncChromeExtension(opts = {}) {
  const sourceDir = opts.sourceDir || getBundledExtensionDir(opts.appRootDir);
  const targetDir = opts.targetDir || getTargetExtensionDir(opts.bridgeHomeDir);

  const srcManifest = readManifestSafe(sourceDir);
  if (!srcManifest) {
    return {
      ok: false,
      synced: false,
      error: `Bundled Chrome extension manifest not found at ${sourceDir}`,
      sourceDir,
      targetDir
    };
  }

  const prevManifest = readManifestSafe(targetDir);
  const compareVersion = (a, b) => {
    const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const diff = (x[i] || 0) - (y[i] || 0);
      if (diff) return Math.sign(diff);
    }
    return 0;
  };
  if (prevManifest && compareVersion(prevManifest.version, srcManifest.version) > 0) {
    return { ok: true, synced: true, updated: false, downgradePrevented: true,
      name: prevManifest.name, version: prevManifest.version, bundledVersion: srcManifest.version,
      installedVersion: prevManifest.version, sourceDir, targetDir, fileCount: listRelativeFiles(targetDir).length };
  }
  const srcFiles = listRelativeFiles(sourceDir);
  const srcFileSet = new Set(srcFiles.map((f) => f.toLowerCase()));

  fs.mkdirSync(targetDir, { recursive: true });

  // Remove stale files from previous versions if any
  const existingFiles = listRelativeFiles(targetDir);
  let changed = !prevManifest || prevManifest.version !== srcManifest.version;
  for (const rel of existingFiles) {
    if (!srcFileSet.has(rel.toLowerCase())) {
      try {
        fs.unlinkSync(path.join(targetDir, rel));
        changed = true;
      } catch (_err) {
        // Ignore locked file cleanup failure
      }
    }
  }

  for (const rel of srcFiles) {
    const fromPath = path.join(sourceDir, rel);
    const toPath = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(toPath), { recursive: true });
    const srcBuf = fs.readFileSync(fromPath);
    let needsWrite = true;
    if (fs.existsSync(toPath)) {
      try {
        const dstBuf = fs.readFileSync(toPath);
        if (dstBuf.equals(srcBuf)) needsWrite = false;
      } catch (_err) {
        needsWrite = true;
      }
    }
    if (needsWrite) {
      fs.writeFileSync(toPath, srcBuf);
      changed = true;
    }
  }

  return {
    ok: true,
    synced: true,
    updated: changed,
    name: srcManifest.name || 'VizBridge Chat Notifier',
    version: srcManifest.version || '1.0.0',
    sourceDir,
    targetDir,
    fileCount: srcFiles.length
  };
}

function firstExistingPath(candidates) {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function detectChromiumBrowsers(platform = process.platform, env = process.env) {
  const browsers = [];

  if (platform === 'win32') {
    const pf = env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const localApp = env.LOCALAPPDATA || '';

    const defs = [
      {
        id: 'chrome',
        name: 'Google Chrome',
        extensionsUrl: 'chrome://extensions',
        paths: [
          path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          localApp ? path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') : ''
        ]
      },
      {
        id: 'edge',
        name: 'Microsoft Edge',
        extensionsUrl: 'edge://extensions',
        paths: [
          path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          localApp ? path.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : ''
        ]
      },
      {
        id: 'brave',
        name: 'Brave',
        extensionsUrl: 'brave://extensions',
        paths: [
          path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
          path.join(pf86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
          localApp ? path.join(localApp, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') : ''
        ]
      }
    ];

    for (const def of defs) {
      const exePath = firstExistingPath(def.paths);
      if (exePath) {
        browsers.push({ id: def.id, name: def.name, exePath, extensionsUrl: def.extensionsUrl });
      }
    }
    return browsers;
  }

  if (platform === 'darwin') {
    const defs = [
      { id: 'chrome', name: 'Google Chrome', extensionsUrl: 'chrome://extensions', paths: ['/Applications/Google Chrome.app'] },
      { id: 'edge', name: 'Microsoft Edge', extensionsUrl: 'edge://extensions', paths: ['/Applications/Microsoft Edge.app'] },
      { id: 'brave', name: 'Brave', extensionsUrl: 'brave://extensions', paths: ['/Applications/Brave Browser.app'] }
    ];
    for (const def of defs) {
      const exePath = firstExistingPath(def.paths);
      if (exePath) {
        browsers.push({ id: def.id, name: def.name, exePath, extensionsUrl: def.extensionsUrl });
      }
    }
    return browsers;
  }

  // Linux
  const defs = [
    { id: 'chrome', name: 'Google Chrome', extensionsUrl: 'chrome://extensions', paths: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'] },
    { id: 'chromium', name: 'Chromium', extensionsUrl: 'chrome://extensions', paths: ['/usr/bin/chromium', '/usr/bin/chromium-browser'] },
    { id: 'edge', name: 'Microsoft Edge', extensionsUrl: 'edge://extensions', paths: ['/usr/bin/microsoft-edge'] },
    { id: 'brave', name: 'Brave', extensionsUrl: 'brave://extensions', paths: ['/usr/bin/brave-browser'] }
  ];
  for (const def of defs) {
    const exePath = firstExistingPath(def.paths);
    if (exePath) {
      browsers.push({ id: def.id, name: def.name, exePath, extensionsUrl: def.extensionsUrl });
    }
  }
  return browsers;
}

function openBrowserExtensionsPage(browserId, opts = {}) {
  const platform = opts.platform || process.platform;
  const browsers = opts.browsers || detectChromiumBrowsers(platform, opts.env || process.env);
  const chosen = browserId
    ? browsers.find((b) => b.id === browserId)
    : browsers[0];

  if (!chosen) {
    return {
      ok: false,
      error: 'No supported Chromium browser (Chrome, Edge, or Brave) was detected automatically.'
    };
  }

  try {
    if (platform === 'darwin') {
      spawn('open', ['-a', chosen.exePath, chosen.extensionsUrl], {
        detached: true,
        stdio: 'ignore'
      }).unref();
    } else {
      spawn(chosen.exePath, [chosen.extensionsUrl], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      }).unref();
    }
    return { ok: true, browser: chosen };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'Failed to open browser' };
  }
}

function getChromeExtensionInfo(opts = {}) {
  const sourceDir = opts.sourceDir || getBundledExtensionDir(opts.appRootDir);
  const targetDir = opts.targetDir || getTargetExtensionDir(opts.bridgeHomeDir);

  let syncResult = null;
  if (opts.autoSync) {
    syncResult = syncChromeExtension({ sourceDir, targetDir });
  }

  const srcManifest = readManifestSafe(sourceDir);
  const dstManifest = readManifestSafe(targetDir);
  const browsers = detectChromiumBrowsers(opts.platform, opts.env);

  return {
    ok: Boolean(srcManifest),
    synced: Boolean(dstManifest),
    updated: Boolean(syncResult && syncResult.updated),
    name: (srcManifest && srcManifest.name) || (dstManifest && dstManifest.name) || 'VizBridge Chat Notifier',
    version: (srcManifest && srcManifest.version) || (dstManifest && dstManifest.version) || '1.0.0',
    installedVersion: (dstManifest && dstManifest.version) || null,
    bundledVersion: (srcManifest && srcManifest.version) || null,
    downgradePrevented: Boolean(syncResult && syncResult.downgradePrevented),
    sourceDir,
    targetDir,
    fileCount: dstManifest ? listRelativeFiles(targetDir).length : 0,
    browsers,
    error: syncResult && !syncResult.ok ? syncResult.error : null
  };
}

module.exports = {
  getBundledExtensionDir,
  getTargetExtensionDir,
  syncChromeExtension,
  detectChromiumBrowsers,
  openBrowserExtensionsPage,
  getChromeExtensionInfo
};

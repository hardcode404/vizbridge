'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  getBundledExtensionDir,
  syncChromeExtension,
  getChromeExtensionInfo,
  detectChromiumBrowsers
} = require('./chrome-extension-manager');

test('bundled chrome-extension folder contains valid MV3 manifest and core scripts', () => {
  const bundledDir = getBundledExtensionDir();
  const manifestPath = path.join(bundledDir, 'manifest.json');
  assert.equal(fs.existsSync(manifestPath), true, 'manifest.json should exist');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(typeof manifest.version, 'string');
  assert.ok(Array.isArray(manifest.permissions));
  assert.ok(manifest.permissions.includes('notifications'));
  assert.ok(manifest.permissions.includes('offscreen'));

  const matches = (manifest.content_scripts && manifest.content_scripts[0] && manifest.content_scripts[0].matches) || [];
  assert.ok(matches.includes('https://gemini.google.com/*'), 'should match Gemini');
  assert.ok(matches.includes('https://claude.ai/*'), 'should match Claude');
  assert.ok(matches.includes('https://chatgpt.com/*'), 'should match ChatGPT');
  assert.ok(matches.includes('https://chat.openai.com/*'), 'should match chat.openai.com');

  for (const rel of [
    'background.js',
    'content.js',
    'offscreen.html',
    'offscreen.js',
    'popup.html',
    'popup.css',
    'popup.js',
    'icons/icon16.png',
    'icons/icon48.png',
    'icons/icon128.png'
  ]) {
    assert.equal(fs.existsSync(path.join(bundledDir, rel)), true, `missing ${rel}`);
  }
});

test('syncChromeExtension copies files, skips unchanged writes, and cleans stale files', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-ext-test-'));
  const targetDir = path.join(tmpRoot, 'chrome-extension');
  try {
    const first = syncChromeExtension({ targetDir });
    assert.equal(first.ok, true);
    assert.equal(first.synced, true);
    assert.equal(first.updated, true);
    assert.ok(first.fileCount >= 11);
    assert.equal(fs.existsSync(path.join(targetDir, 'manifest.json')), true);
    assert.equal(fs.existsSync(path.join(targetDir, 'icons', 'icon128.png')), true);

    // Second sync with identical contents reports updated=false
    const second = syncChromeExtension({ targetDir });
    assert.equal(second.ok, true);
    assert.equal(second.updated, false);

    // Stale file should be cleaned up on sync
    const staleFile = path.join(targetDir, 'old-unused-file.js');
    fs.writeFileSync(staleFile, '// stale');
    const third = syncChromeExtension({ targetDir });
    assert.equal(third.ok, true);
    assert.equal(third.updated, true);
    assert.equal(fs.existsSync(staleFile), false);

    const info = getChromeExtensionInfo({ targetDir });
    assert.equal(info.ok, true);
    assert.equal(info.synced, true);
    assert.equal(info.targetDir, targetDir);
    assert.equal(info.installedVersion, first.version);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('detectChromiumBrowsers returns well-formed browser descriptors', () => {
  const list = detectChromiumBrowsers();
  assert.ok(Array.isArray(list));
  for (const b of list) {
    assert.equal(typeof b.id, 'string');
    assert.equal(typeof b.name, 'string');
    assert.equal(typeof b.exePath, 'string');
    assert.match(b.extensionsUrl, /:\/\//);
  }
});

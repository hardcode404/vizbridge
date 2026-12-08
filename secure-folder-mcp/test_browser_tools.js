'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  RESOLUTION_PRESETS,
  getResolutionViewport,
  readImageFile,
  BrowserController
} = require('./browser-tools');

test('RESOLUTION_PRESETS includes 480p, 720p, and 1080p', () => {
  assert.deepEqual(RESOLUTION_PRESETS['480p'], { width: 854, height: 480 });
  assert.deepEqual(RESOLUTION_PRESETS['720p'], { width: 1280, height: 720 });
  assert.deepEqual(RESOLUTION_PRESETS['1080p'], { width: 1920, height: 1080 });
  assert.deepEqual(getResolutionViewport('unknown'), { width: 1280, height: 720 });
});

test('readImageFile returns MCP image + text content blocks for valid PNG', () => {
  const logoPath = path.join(__dirname, '..', 'images', 'vizbridge_logo.png');
  const res = readImageFile(logoPath, 'images/vizbridge_logo.png');
  assert.ok(Array.isArray(res.__mcpContent));
  assert.equal(res.__mcpContent[0].type, 'image');
  assert.equal(res.__mcpContent[0].mimeType, 'image/png');
  assert.ok(res.__mcpContent[0].data.length > 100);
  assert.equal(res.__mcpContent[1].type, 'text');
});

test('readImageFile rejects non-image extensions', () => {
  const pkgPath = path.join(__dirname, '..', 'package.json');
  assert.throws(() => readImageFile(pkgPath, 'package.json'), /Unsupported image format/);
});

test('BrowserController validates localhost vs external URLs according to setting', () => {
  const ctrl = new BrowserController({ enabled: true, allowExternalUrls: false, resolution: '720p' });
  assert.equal(ctrl.validateUrl('http://localhost:3000/app'), 'http://localhost:3000/app');
  assert.equal(ctrl.validateUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/');
  assert.throws(() => ctrl.validateUrl('https://example.com'), /External URL/);

  ctrl.updateSettings({ allowExternalUrls: true, resolution: '1080p' });
  assert.equal(ctrl.validateUrl('https://example.com'), 'https://example.com/');
  assert.equal(ctrl.resolution, '1080p');
});

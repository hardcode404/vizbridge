'use strict';

const fs = require('node:fs');
const path = require('node:path');

const RESOLUTION_PRESETS = {
  '480p': { width: 854, height: 480 },
  '720p': { width: 1280, height: 720 },
  '1080p': { width: 1920, height: 1080 }
};

const IMAGE_MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
};

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_CONSOLE_LOGS = 100;

function findSystemBrowser(platform = process.platform, env = process.env) {
  const candidates = [];

  if (platform === 'win32') {
    const pf = env['ProgramFiles'] || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = env['LOCALAPPDATA'] || '';
    candidates.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(local ? [
        path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
      ] : [])
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/snap/bin/chromium'
    );
  }

  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch (e) {}
  }
  return null;
}

function getResolutionViewport(preset = '720p') {
  return RESOLUTION_PRESETS[preset] || RESOLUTION_PRESETS['720p'];
}

function readImageFile(resolvedPath, relPath) {
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Image file not found: ${relPath}`);
  }
  const stat = fs.statSync(resolvedPath);
  if (!stat.isFile()) {
    throw new Error(`Not a file: ${relPath}`);
  }
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(`Image exceeds 15 MB limit (${stat.size} bytes): ${relPath}`);
  }
  const ext = path.extname(resolvedPath).toLowerCase();
  const mimeType = IMAGE_MIME_TYPES[ext];
  if (!mimeType) {
    throw new Error(`Unsupported image format "${ext}". Supported: ${Object.keys(IMAGE_MIME_TYPES).join(', ')}`);
  }

  const data = fs.readFileSync(resolvedPath).toString('base64');
  return {
    __mcpContent: [
      { type: 'image', data, mimeType },
      { type: 'text', text: `Read image "${relPath}" (${mimeType}, ${stat.size} bytes).` }
    ]
  };
}

class BrowserController {
  constructor(options = {}) {
    this.enabled = options.enabled !== undefined ? Boolean(options.enabled) : true;
    this.allowExternalUrls = Boolean(options.allowExternalUrls);
    this.resolution = RESOLUTION_PRESETS[options.resolution] ? options.resolution : '720p';
    this.browser = null;
    this.context = null;
    this.page = null;
    this.consoleLogs = [];
  }

  updateSettings({ enabled, allowExternalUrls, resolution } = {}) {
    if (enabled !== undefined) this.enabled = Boolean(enabled);
    if (allowExternalUrls !== undefined) this.allowExternalUrls = Boolean(allowExternalUrls);
    if (resolution && RESOLUTION_PRESETS[resolution]) {
      this.resolution = resolution;
      if (this.page && !this.page.isClosed()) {
        this.page.setViewportSize(getResolutionViewport(this.resolution)).catch(() => {});
      }
    }
    if (!this.enabled) {
      this.close().catch(() => {});
    }
  }

  _assertEnabled() {
    if (!this.enabled) {
      throw new Error('Headless browser tool is disabled in Bridge Settings.');
    }
  }

  validateUrl(rawUrl) {
    let parsed;
    try {
      parsed = new URL(String(rawUrl || ''));
    } catch (e) {
      throw new Error(`Invalid URL: "${rawUrl}"`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Only http:// and https:// URLs are allowed (got ${parsed.protocol})`);
    }
    if (!this.allowExternalUrls) {
      const host = parsed.hostname.toLowerCase();
      const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
      if (!isLocal) {
        throw new Error(
          `External URL "${parsed.hostname}" is blocked. Enable "Allow external URLs" in Bridge Settings to browse outside localhost.`
        );
      }
    }
    return parsed.toString();
  }

  _pushConsoleLog(entry) {
    this.consoleLogs.push({ ts: Date.now(), ...entry });
    if (this.consoleLogs.length > MAX_CONSOLE_LOGS) {
      this.consoleLogs.shift();
    }
  }

  async _ensurePage() {
    this._assertEnabled();
    if (this.page && !this.page.isClosed()) {
      return this.page;
    }

    const { chromium } = require('playwright-core');
    const executablePath = findSystemBrowser();
    if (!executablePath) {
      throw new Error(
        'Could not find Microsoft Edge, Google Chrome, or Brave installed on this machine.'
      );
    }

    const viewport = getResolutionViewport(this.resolution);
    this.browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--disable-gpu', '--no-first-run', '--no-default-browser-check']
    });
    this.context = await this.browser.newContext({ viewport });
    this.page = await this.context.newPage();

    this.page.on('console', (msg) => {
      this._pushConsoleLog({ type: msg.type(), text: msg.text() });
    });
    this.page.on('pageerror', (err) => {
      this._pushConsoleLog({ type: 'pageerror', text: err.message });
    });

    return this.page;
  }

  async navigate({ url, waitUntil = 'load' }) {
    const safeUrl = this.validateUrl(url);
    const page = await this._ensurePage();
    const response = await page.goto(safeUrl, {
      waitUntil: ['load', 'domcontentloaded', 'networkidle'].includes(waitUntil) ? waitUntil : 'load',
      timeout: 30000
    });
    const title = await page.title().catch(() => '');
    const status = response ? response.status() : null;
    return `Navigated to ${page.url()} (status: ${status ?? 'unknown'}, title: "${title}")`;
  }

  async screenshot({ url, fullPage = false, selector, savePath, resolvePath } = {}) {
    const page = await this._ensurePage();
    const viewport = getResolutionViewport(this.resolution);
    await page.setViewportSize(viewport);

    if (url) {
      const safeUrl = this.validateUrl(url);
      await page.goto(safeUrl, { waitUntil: 'load', timeout: 30000 });
    }

    let buffer;
    if (selector) {
      const locator = page.locator(selector).first();
      await locator.waitFor({ state: 'visible', timeout: 10000 });
      buffer = await locator.screenshot({ type: 'png' });
    } else {
      buffer = await page.screenshot({ type: 'png', fullPage: Boolean(fullPage) });
    }

    let savedNote = '';
    if (savePath && typeof resolvePath === 'function') {
      const target = resolvePath(savePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buffer);
      savedNote = ` Saved to ${savePath}.`;
    }

    const title = await page.title().catch(() => '');
    return {
      __mcpContent: [
        { type: 'image', data: buffer.toString('base64'), mimeType: 'image/png' },
        {
          type: 'text',
          text: `Captured ${this.resolution} (${viewport.width}x${viewport.height}${fullPage ? ', fullPage' : ''}) screenshot of ${page.url()} ("${title}").${savedNote}`
        }
      ]
    };
  }

  async interact({ action, selector, text, key, script }) {
    const page = await this._ensurePage();

    switch (action) {
      case 'click':
        if (!selector) throw new Error('selector is required for click');
        await page.locator(selector).first().click({ timeout: 10000 });
        return `Clicked "${selector}"`;
      case 'fill':
        if (!selector) throw new Error('selector is required for fill');
        await page.locator(selector).first().fill(String(text ?? ''), { timeout: 10000 });
        return `Filled "${selector}"`;
      case 'press':
        if (!key) throw new Error('key is required for press');
        if (selector) {
          await page.locator(selector).first().press(String(key), { timeout: 10000 });
        } else {
          await page.keyboard.press(String(key));
        }
        return `Pressed "${key}"`;
      case 'hover':
        if (!selector) throw new Error('selector is required for hover');
        await page.locator(selector).first().hover({ timeout: 10000 });
        return `Hovered "${selector}"`;
      case 'wait_for_selector':
        if (!selector) throw new Error('selector is required for wait_for_selector');
        await page.locator(selector).first().waitFor({ state: 'visible', timeout: 15000 });
        return `Selector "${selector}" is visible`;
      case 'eval': {
        if (!script) throw new Error('script is required for eval');
        const value = await page.evaluate((code) => {
          // eslint-disable-next-line no-eval
          return (0, eval)(code);
        }, String(script));
        return JSON.stringify(value ?? null, null, 2);
      }
      case 'console_logs':
        return JSON.stringify(this.consoleLogs.slice(-40), null, 2);
      default:
        throw new Error(`Unsupported browser action "${action}". Use: click, fill, press, hover, wait_for_selector, eval, console_logs.`);
    }
  }

  async close() {
    const browser = this.browser;
    this.browser = null;
    this.context = null;
    this.page = null;
    if (browser) {
      try { await browser.close(); } catch (e) {}
    }
  }
}

module.exports = {
  RESOLUTION_PRESETS,
  findSystemBrowser,
  getResolutionViewport,
  readImageFile,
  BrowserController
};

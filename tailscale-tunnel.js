'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const TAILSCALE_HTTPS_PORTS = [443, 8443, 10000];

function execFileAsync(bin, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        windowsHide: true,
        timeout: options.timeout || 15000,
        maxBuffer: 1024 * 1024,
        ...options
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: err ? err.message : ''
        });
      }
    );
  });
}

function findTailscaleBinary(customPath) {
  if (customPath) {
    const trimmed = String(customPath).trim().replace(/^"|"$/g, '');
    try {
      if (trimmed && fs.existsSync(trimmed)) return trimmed;
    } catch (e) {}
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env['LOCALAPPDATA'] || '';
    candidates.push(
      path.join(programFiles, 'Tailscale', 'tailscale.exe'),
      path.join(programFilesX86, 'Tailscale', 'tailscale.exe'),
      localAppData ? path.join(localAppData, 'Programs', 'Tailscale', 'tailscale.exe') : '',
      'C:\\Program Files\\Tailscale\\tailscale.exe'
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      '/usr/local/bin/tailscale',
      '/opt/homebrew/bin/tailscale'
    );
  } else {
    candidates.push('/usr/bin/tailscale', '/usr/local/bin/tailscale');
  }

  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch (e) {}
  }

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const exeName = process.platform === 'win32' ? 'tailscale.exe' : 'tailscale';
  for (const dir of pathDirs) {
    const full = path.join(dir, exeName);
    try {
      if (fs.existsSync(full)) return full;
    } catch (e) {}
  }

  return null;
}

function extractTailscaleActionUrl(text) {
  const match = String(text || '').match(/https:\/\/login\.tailscale\.com\/[^\s"'<>]+/i);
  return match ? match[0] : '';
}

function buildTailscalePublicUrl(dnsName, httpsPort = 443) {
  const cleanHost = String(dnsName || '').trim().replace(/\.+$/, '');
  if (!cleanHost) return '';
  return Number(httpsPort) === 443
    ? `https://${cleanHost}`
    : `https://${cleanHost}:${Number(httpsPort)}`;
}

function generateRandomTailscaleHostname(prefix = 'vb') {
  const cleanPrefix = String(prefix || 'vb').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 12) || 'vb';
  return `${cleanPrefix}-${crypto.randomBytes(3).toString('hex')}`;
}

function sanitizeTailscaleHostname(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '');
  if (!cleaned || cleaned.length < 2 || !/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(cleaned)) {
    return '';
  }
  return cleaned;
}

async function rotateTailscaleHostname(customBin, requestedHostname = '') {
  const bin = customBin || findTailscaleBinary();
  if (!bin) {
    return {
      ok: false,
      error: 'Tailscale CLI not found. Install Tailscale from https://tailscale.com/download and sign in.'
    };
  }

  const before = await getTailscaleStatus(bin);
  if (!before.ok) {
    return { ok: false, error: before.error || 'Tailscale is not connected.' };
  }

  const nextHost = requestedHostname
    ? sanitizeTailscaleHostname(requestedHostname)
    : generateRandomTailscaleHostname('vb');
  if (!nextHost) {
    return { ok: false, error: 'Invalid hostname. Use 2-63 lowercase letters, numbers, or hyphens.' };
  }

  const setRes = await execFileAsync(bin, ['set', `--hostname=${nextHost}`], { timeout: 15000 });
  if (!setRes.ok) {
    const combined = `${setRes.stderr}\n${setRes.stdout}\n${setRes.error}`.trim();
    const needsOp = /access denied|permission|operator|not allowed|must be root/i.test(combined);
    const hint = needsOp && process.platform === 'win32'
      ? ' Run once in an Administrator terminal: tailscale set --operator=%USERNAME%'
      : '';
    return {
      ok: false,
      hostname: nextHost,
      previousDnsName: before.dnsName,
      error: `${combined || 'Failed to update Tailscale hostname.'}${hint}`.trim()
    };
  }

  // Wait briefly for Tailscale control plane to propagate the new MagicDNS hostname
  let latestDns = before.dnsName;
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const st = await getTailscaleStatus(bin);
    if (st.ok && st.dnsName) {
      latestDns = st.dnsName;
      if (st.dnsName.toLowerCase().startsWith(`${nextHost}.`)) break;
    }
  }

  // Fallback construct if Tailscale DNS propagation is slightly slower than 4s
  if (latestDns && !latestDns.toLowerCase().startsWith(`${nextHost}.`) && before.dnsName.includes('.')) {
    const suffix = before.dnsName.slice(before.dnsName.indexOf('.'));
    latestDns = `${nextHost}${suffix}`;
  }

  return {
    ok: true,
    hostname: nextHost,
    previousDnsName: before.dnsName,
    dnsName: latestDns
  };
}

async function getTailscaleStatus(customBin) {
  const bin = customBin || findTailscaleBinary();
  if (!bin) {
    return {
      ok: false,
      installed: false,
      connected: false,
      backendState: 'NotInstalled',
      dnsName: '',
      certDomains: [],
      httpsEnabled: false,
      error: 'Tailscale CLI not found. Install Tailscale from https://tailscale.com/download and sign in.'
    };
  }

  const res = await execFileAsync(bin, ['status', '--json'], { timeout: 10000 });
  if (!res.ok) {
    const combined = `${res.stderr}\n${res.stdout}\n${res.error}`.trim();
    return {
      ok: false,
      installed: true,
      connected: false,
      backendState: 'Error',
      dnsName: '',
      certDomains: [],
      httpsEnabled: false,
      error: combined || 'Failed to query Tailscale status.'
    };
  }

  try {
    const data = JSON.parse(res.stdout || '{}');
    const backendState = String(data.BackendState || 'Unknown');
    const connected = backendState === 'Running';
    const rawDns = (data.Self && data.Self.DNSName) ? String(data.Self.DNSName) : '';
    const certDomains = Array.isArray(data.CertDomains) ? data.CertDomains.map((d) => String(d).replace(/\.+$/, '')) : [];
    const dnsName = rawDns.replace(/\.+$/, '') || certDomains[0] || '';
    const httpsEnabled = certDomains.length > 0;

    return {
      ok: connected && Boolean(dnsName),
      installed: true,
      connected,
      backendState,
      dnsName,
      certDomains,
      httpsEnabled,
      error: connected
        ? (dnsName ? '' : 'MagicDNS name not found. Enable MagicDNS in Tailscale Admin -> DNS.')
        : `Tailscale is ${backendState}. Open Tailscale and sign in.`
    };
  } catch (e) {
    return {
      ok: false,
      installed: true,
      connected: false,
      backendState: 'ParseError',
      dnsName: '',
      certDomains: [],
      httpsEnabled: false,
      error: `Could not parse Tailscale status: ${e.message}`
    };
  }
}

function createTailscaleTunnelManager({
  getTailscaleBin = findTailscaleBinary,
  getPort,
  getHttpsPort = () => 443,
  healthCheckIntervalMs = 30000,
  onLog = () => {},
  onStateChange = () => {},
  onTunnelReady = () => {}
}) {
  let stopped = false;
  let healthTimer = null;
  let activeUrl = '';

  function clearHealthTimer() {
    if (healthTimer) {
      clearInterval(healthTimer);
      healthTimer = null;
    }
  }

  async function start() {
    stopped = false;
    clearHealthTimer();

    const bin = typeof getTailscaleBin === 'function' ? getTailscaleBin() : getTailscaleBin;
    const localPort = getPort();
    const httpsPort = Number(getHttpsPort()) || 443;

    onStateChange({ status: 'connecting' });
    onLog(`Starting Tailscale Funnel (HTTPS :${httpsPort} -> 127.0.0.1:${localPort})...`);

    const status = await getTailscaleStatus(bin);
    if (stopped) return;

    if (!status.ok) {
      onLog(status.error);
      onStateChange({ status: 'error', error: status.error });
      return;
    }

    if (!status.httpsEnabled) {
      onLog('Note: HTTPS Certificates may not be enabled yet in Tailscale Admin -> DNS.');
    }

    const args = ['funnel', '--bg', `--https=${httpsPort}`, `http://127.0.0.1:${localPort}`];
    const res = await execFileAsync(bin, args, { timeout: 25000 });
    if (stopped) return;

    const combined = `${res.stdout}\n${res.stderr}`.trim();
    const actionUrl = extractTailscaleActionUrl(combined);

    if (!res.ok) {
      const msg = combined || res.error || `tailscale funnel exited with code ${res.code}`;
      onLog(`Tailscale Funnel error: ${msg}`);
      if (actionUrl) {
        onLog(`Enable Funnel / HTTPS here: ${actionUrl}`);
      }
      onStateChange({
        status: 'error',
        error: msg,
        actionUrl
      });
      return;
    }

    if (combined) {
      for (const line of combined.split(/\r?\n/)) {
        if (line.trim()) onLog(line.trim());
      }
    }

    activeUrl = buildTailscalePublicUrl(status.dnsName, httpsPort);
    onStateChange({ status: 'online', url: activeUrl, actionUrl: '' });
    onTunnelReady({ url: activeUrl });

    if (healthCheckIntervalMs > 0) {
      healthTimer = setInterval(async () => {
        if (stopped) return;
        const st = await getTailscaleStatus(bin);
        if (stopped) return;
        if (!st.ok) {
          onLog(`Tailscale health check failed: ${st.error}`);
          onStateChange({ status: 'reconnecting', error: st.error });
        } else {
          const latestUrl = buildTailscalePublicUrl(st.dnsName, httpsPort) || activeUrl;
          if (latestUrl && latestUrl !== activeUrl) {
            activeUrl = latestUrl;
            onLog(`Tailscale MagicDNS hostname updated: ${activeUrl}`);
            onTunnelReady({ url: activeUrl });
          }
          if (activeUrl) {
            onStateChange({ status: 'online', url: activeUrl });
          }
        }
      }, healthCheckIntervalMs);
      if (typeof healthTimer.unref === 'function') healthTimer.unref();
    }
  }

  async function stop() {
    stopped = true;
    clearHealthTimer();
    const bin = typeof getTailscaleBin === 'function' ? getTailscaleBin() : getTailscaleBin;
    const httpsPort = Number(getHttpsPort()) || 443;
    if (bin) {
      onLog(`Turning off Tailscale Funnel on HTTPS :${httpsPort}...`);
      await execFileAsync(bin, ['funnel', `--https=${httpsPort}`, 'off'], { timeout: 8000 });
    }
    activeUrl = '';
    onStateChange({ status: 'stopped' });
  }

  function regenerate() {
    start();
  }

  return {
    start,
    stop,
    regenerate
  };
}

module.exports = {
  TAILSCALE_HTTPS_PORTS,
  findTailscaleBinary,
  extractTailscaleActionUrl,
  buildTailscalePublicUrl,
  generateRandomTailscaleHostname,
  sanitizeTailscaleHostname,
  rotateTailscaleHostname,
  getTailscaleStatus,
  createTailscaleTunnelManager
};

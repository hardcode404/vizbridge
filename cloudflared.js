'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const { getVizBridgeHomeDir } = require('./secure-folder-mcp/home-dir');

const RELEASE_DOWNLOAD_BASE = 'https://github.com/cloudflare/cloudflared/releases/latest/download';
const MAX_REDIRECTS = 10;

function getCloudflaredReleaseSpec(platform = process.platform, arch = process.arch) {
  let assetName;
  let format;
  let executableName;

  if (platform === 'win32') {
    // Cloudflare currently publishes the Windows amd64 binary; retain the existing target.
    assetName = 'cloudflared-windows-amd64.exe';
    executableName = 'cloudflared.exe';
    format = 'binary';
  } else if (platform === 'darwin') {
    if (arch === 'arm64') {
      assetName = 'cloudflared-darwin-arm64.tgz';
    } else if (arch === 'x64') {
      assetName = 'cloudflared-darwin-amd64.tgz';
    } else {
      return null;
    }
    executableName = 'cloudflared';
    format = 'tgz';
  } else if (platform === 'linux') {
    if (arch === 'arm64') {
      assetName = 'cloudflared-linux-arm64';
    } else if (arch === 'x64') {
      assetName = 'cloudflared-linux-amd64';
    } else {
      return null;
    }
    executableName = 'cloudflared';
    format = 'binary';
  } else {
    return null;
  }

  return {
    assetName,
    format,
    executableName,
    downloadUrl: `${RELEASE_DOWNLOAD_BASE}/${assetName}`
  };
}

function downloadBinaryWithRedirects(url, destPath, { get = https.get, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRequest = null;
    let activeTimeoutHandler = null;
    let activeStream = null;
    let activeResponse = null;

    function clearRequestTimeout(req, onTimeout) {
      if (!req) return;
      if (typeof req.removeListener === 'function' && onTimeout) {
        req.removeListener('timeout', onTimeout);
      }
      if (!req.destroyed && typeof req.setTimeout === 'function') {
        req.setTimeout(0);
      }
    }

    function fail(error) {
      if (settled) return;
      settled = true;
      clearRequestTimeout(activeRequest, activeTimeoutHandler);
      if (activeRequest && !activeRequest.destroyed && typeof activeRequest.destroy === 'function') {
        activeRequest.destroy();
      }
      if (activeResponse && activeStream && typeof activeResponse.unpipe === 'function') {
        activeResponse.unpipe(activeStream);
      }
      if (activeStream) {
        if (activeStream.closed) {
          reject(error);
          return;
        }
        activeStream.once('close', () => reject(error));
        activeStream.destroy();
        return;
      }
      reject(error);
    }

    function follow(currentUrl, redirectsRemaining) {
      if (settled) return;
      let parsedUrl;
      try {
        parsedUrl = new URL(currentUrl);
      } catch (error) {
        fail(new Error(`Invalid cloudflared download URL: ${currentUrl}`, { cause: error }));
        return;
      }
      if (parsedUrl.protocol !== 'https:') {
        fail(new Error(`Unsupported cloudflared download protocol: ${parsedUrl.protocol}`));
        return;
      }

      let request;
      const onTimeout = () => {
        if (activeRequest !== request) return;
        const timeoutError = new Error(`Timed out downloading cloudflared after ${timeoutMs}ms`);
        if (request && typeof request.destroy === 'function') {
          request.destroy(timeoutError);
        }
        fail(timeoutError);
      };

      try {
        request = get(parsedUrl, response => {
          if (settled) {
            if (typeof response.resume === 'function') response.resume();
            return;
          }
          const statusCode = response.statusCode || 0;
          if (statusCode >= 300 && statusCode < 400 && response.headers && response.headers.location) {
            clearRequestTimeout(request, onTimeout);
            if (typeof response.on === 'function') {
              response.on('error', () => {});
            }
            response.resume();
            if (redirectsRemaining === 0) {
              fail(new Error('Too many redirects while downloading cloudflared'));
              return;
            }
            let nextUrl;
            try {
              nextUrl = new URL(response.headers.location, parsedUrl).toString();
            } catch (error) {
              fail(new Error(`Invalid cloudflared redirect URL: ${response.headers.location}`, { cause: error }));
              return;
            }
            follow(nextUrl, redirectsRemaining - 1);
            return;
          }
          if (statusCode !== 200) {
            if (typeof response.on === 'function') {
              response.on('error', () => {});
            }
            response.resume();
            fail(new Error(`Failed to download cloudflared: HTTP ${statusCode}`));
            return;
          }

          const fileStream = fs.createWriteStream(destPath, { flags: 'wx' });
          activeResponse = response;
          activeStream = fileStream;
          response.on('error', error => fail(error));
          response.on('aborted', () => fail(new Error('Cloudflared download was aborted')));
          fileStream.on('error', error => fail(error));
          fileStream.on('finish', () => {
            if (settled) return;
            if (!response.complete) {
              fail(new Error('Cloudflared download ended prematurely'));
              return;
            }
            settled = true;
            clearRequestTimeout(activeRequest, activeTimeoutHandler);
            fileStream.close(error => (error ? reject(error) : resolve(destPath)));
          });
          response.pipe(fileStream);
        });
      } catch (error) {
        fail(error);
        return;
      }

      activeRequest = request;
      activeTimeoutHandler = onTimeout;
      if (request && !settled) {
        if (typeof request.setTimeout === 'function' && timeoutMs > 0) {
          request.setTimeout(timeoutMs, onTimeout);
        }
        if (typeof request.on === 'function') {
          request.on('error', error => {
            if (activeRequest === request) fail(error);
          });
        }
      }
    }

    follow(url, MAX_REDIRECTS);
  });
}

function extractTgz(archivePath, destinationDir, executableName) {
  // cloudflared's Darwin archives contain a top-level `cloudflared` executable.
  // execFileSync passes arguments directly, without a shell.
  try {
    execFileSync('tar', ['-xzf', archivePath, '-C', destinationDir, '--', executableName], { stdio: 'pipe' });
  } catch (error) {
    const stderr = error.stderr ? error.stderr.toString().trim() : '';
    const detail = stderr ? `: ${stderr}` : '';
    throw new Error(`Failed to extract cloudflared archive${detail}`, { cause: error });
  }
  const extractedPath = path.join(destinationDir, executableName);
  let extractedStat;
  try {
    extractedStat = fs.lstatSync(extractedPath);
  } catch (error) {
    throw new Error(`The cloudflared archive did not contain ${executableName}`, { cause: error });
  }
  if (!extractedStat.isFile()) {
    throw new Error(`The cloudflared archive member ${executableName} is not a regular file`);
  }
}

function isValidExecutable(filePath, platform = process.platform) {
  if (!filePath) return false;
  if (platform === 'win32' && path.extname(filePath).toLowerCase() !== '.exe') {
    return false;
  }
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return false;
    if (platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch (error) {
    return false;
  }
}

async function installCloudflaredBinary({
  releaseSpec,
  cacheDir,
  platform = process.platform,
  download = downloadBinaryWithRedirects,
  extractArchive = extractTgz
} = {}) {
  if (!releaseSpec || !releaseSpec.assetName || !releaseSpec.executableName || !releaseSpec.downloadUrl) {
    throw new TypeError('A complete cloudflared release specification is required');
  }
  if (releaseSpec.format !== 'binary' && releaseSpec.format !== 'tgz') {
    throw new Error(`Unsupported cloudflared asset format: ${releaseSpec.format}`);
  }
  if (!cacheDir) throw new TypeError('cacheDir is required');

  fs.mkdirSync(cacheDir, { recursive: true });
  const stagingDir = fs.mkdtempSync(path.join(cacheDir, '.cloudflared-install-'));
  const downloadedPath = path.join(stagingDir, releaseSpec.assetName);
  const stagedBinaryPath = path.join(stagingDir, releaseSpec.executableName);
  const installedPath = path.join(cacheDir, releaseSpec.executableName);

  try {
    await download(releaseSpec.downloadUrl, downloadedPath);
    if (releaseSpec.format === 'tgz') {
      await extractArchive(downloadedPath, stagingDir, releaseSpec.executableName);
    } else if (downloadedPath !== stagedBinaryPath) {
      fs.renameSync(downloadedPath, stagedBinaryPath);
    }

    let binaryStat;
    try {
      binaryStat = fs.lstatSync(stagedBinaryPath);
    } catch (error) {
      throw new Error(`Cloudflared installer did not produce ${releaseSpec.executableName}`, { cause: error });
    }
    if (!binaryStat.isFile() || binaryStat.size === 0) {
      throw new Error(`Cloudflared installer produced an invalid ${releaseSpec.executableName} file`);
    }
    if (platform !== 'win32') fs.chmodSync(stagedBinaryPath, 0o755);
    fs.renameSync(stagedBinaryPath, installedPath);
    return installedPath;
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

async function ensureCloudflaredBinary({
  scriptDir = __dirname,
  cacheDir = path.join(getVizBridgeHomeDir(), 'bin'),
  onStatus,
  install = installCloudflaredBinary
} = {}) {
  const platform = process.platform;
  const arch = process.arch;
  const releaseSpec = getCloudflaredReleaseSpec(platform, arch);
  const executableName = releaseSpec
    ? releaseSpec.executableName
    : (platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');

  // 1. Local directory check.
  const localPath = path.join(scriptDir, executableName);
  if (isValidExecutable(localPath, platform)) return localPath;

  // 2. System PATH check. Use execFileSync so platform lookup runs without a shell.
  try {
    const command = platform === 'win32' ? 'where.exe' : 'which';
    const candidates = execFileSync(command, [executableName], { stdio: 'pipe' })
      .toString()
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);
    const found = candidates.find(candidate => isValidExecutable(candidate, platform));
    if (found) return found;
  } catch (error) {
    // Missing PATH entry is expected on first run.
  }

  // 3. User cache directory (~/.bridge/bin/ by default).
  const cachedPath = path.join(cacheDir, executableName);
  if (isValidExecutable(cachedPath, platform)) return cachedPath;

  if (!releaseSpec) throw new Error(`Unsupported platform: ${platform} (${arch})`);

  // 4. Download and install into a same-filesystem staging directory before publishing it.
  if (typeof onStatus === 'function') {
    onStatus(`Installing Cloudflare tunnel binary for ${platform}-${arch}...`);
  } else {
    process.stdout.write(`\nInstalling Cloudflare tunnel binary for ${platform}-${arch}...\n`);
  }
  const installedPath = await install({ releaseSpec, cacheDir, platform });
  if (typeof onStatus === 'function') {
    onStatus('Cloudflared tunnel binary installed successfully.');
  } else {
    process.stdout.write('Cloudflared tunnel binary installed successfully.\n\n');
  }
  return installedPath;
}

module.exports = {
  ensureCloudflaredBinary,
  getCloudflaredReleaseSpec,
  installCloudflaredBinary,
  extractTgz,
  downloadBinaryWithRedirects,
  isValidExecutable
};

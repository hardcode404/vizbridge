'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { getVizBridgeHomeDir } = require('./home-dir');

const OAUTH_STORE_FILENAME = 'mcp-oauth-tokens.json';
const TOKEN_REFRESH_SKEW_MS = 60 * 1000;

function resolveBridgeHome(bridgeHomeDir) {
  return bridgeHomeDir || process.env.BRIDGE_HOME_DIR || getVizBridgeHomeDir();
}

function getOAuthTokenStorePath(bridgeHomeDir) {
  return path.join(resolveBridgeHome(bridgeHomeDir), OAUTH_STORE_FILENAME);
}

function normalizeResourceUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    u.hash = '';
    let out = u.toString();
    if (u.pathname !== '/' && out.endsWith('/')) {
      out = out.slice(0, -1);
    }
    return out;
  } catch (e) {
    return s.replace(/\/+$/, '');
  }
}

function base64Url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function generatePkcePair() {
  const codeVerifier = base64Url(crypto.randomBytes(32));
  const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());
  return { codeVerifier, codeChallenge };
}

function readTokenStore(bridgeHomeDir) {
  const filePath = getOAuthTokenStorePath(bridgeHomeDir);
  if (!fs.existsSync(filePath)) return { tokens: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.tokens && typeof parsed.tokens === 'object') {
      return parsed;
    }
  } catch (e) {}
  return { tokens: {} };
}

function writeTokenStore(bridgeHomeDir, store) {
  const filePath = getOAuthTokenStorePath(bridgeHomeDir);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const json = JSON.stringify(store, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, json, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    fs.writeFileSync(filePath, json, { encoding: 'utf8', mode: 0o600 });
  }
}

function loadOAuthRecord(url, { bridgeHomeDir } = {}) {
  const key = normalizeResourceUrl(url);
  if (!key) return null;
  const store = readTokenStore(bridgeHomeDir);
  return store.tokens[key] || null;
}

function saveOAuthRecord(url, record, { bridgeHomeDir } = {}) {
  const key = normalizeResourceUrl(url);
  if (!key) throw new Error('Invalid MCP URL for OAuth token storage.');
  const store = readTokenStore(bridgeHomeDir);
  store.tokens[key] = {
    ...record,
    resourceUrl: key,
    updatedAt: Date.now()
  };
  writeTokenStore(bridgeHomeDir, store);
  return store.tokens[key];
}

function deleteOAuthRecord(url, { bridgeHomeDir } = {}) {
  const key = normalizeResourceUrl(url);
  if (!key) return false;
  const store = readTokenStore(bridgeHomeDir);
  if (!Object.prototype.hasOwnProperty.call(store.tokens, key)) return false;
  delete store.tokens[key];
  writeTokenStore(bridgeHomeDir, store);
  return true;
}

function getOAuthStatus(url, { bridgeHomeDir } = {}) {
  const rec = loadOAuthRecord(url, { bridgeHomeDir });
  if (!rec || !rec.accessToken) {
    return {
      authorized: false,
      expired: false,
      hasRefreshToken: false,
      expiresAt: 0,
      updatedAt: 0
    };
  }
  const expiresAt = Number(rec.expiresAt) || 0;
  const expired = Boolean(expiresAt && Date.now() >= expiresAt - TOKEN_REFRESH_SKEW_MS);
  const hasRefreshToken = Boolean(rec.refreshToken);
  return {
    authorized: !expired || hasRefreshToken,
    expired,
    hasRefreshToken,
    expiresAt,
    updatedAt: Number(rec.updatedAt) || 0
  };
}

function httpRequestRaw(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (e) {
      return reject(new Error(`Invalid URL: ${urlStr}`));
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return reject(new Error(`Unsupported URL protocol: ${parsed.protocol}`));
    }
    const lib = parsed.protocol === 'https:' ? https : http;
    const payload = body !== null && body !== undefined
      ? (typeof body === 'string' ? body : JSON.stringify(body))
      : null;

    const reqHeaders = { Accept: 'application/json', ...headers };
    if (payload !== null) {
      if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }

    const req = lib.request(parsed, { method, headers: reqHeaders }, (res) => {
      const chunks = [];
      let total = 0;
      const MAX_BYTES = 2 * 1024 * 1024;
      res.on('data', (c) => {
        total += c.length;
        if (total > MAX_BYTES) {
          req.destroy(new Error('OAuth metadata/token response exceeded 2 MB limit'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          headers: res.headers || {},
          raw: Buffer.concat(chunks).toString('utf8')
        });
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`OAuth request timed out after ${Math.round(timeoutMs / 1000)}s`));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function fetchJsonOptional(urlStr, timeoutMs = 15000) {
  try {
    const res = await httpRequestRaw(urlStr, { method: 'GET', timeoutMs });
    if (res.status >= 200 && res.status < 300) {
      return JSON.parse(res.raw || '{}');
    }
  } catch (e) {}
  return null;
}

function extractResourceMetadataUrl(wwwAuthHeader) {
  const h = String(wwwAuthHeader || '');
  const m = h.match(/resource_metadata\s*=\s*"([^"]+)"/i) || h.match(/resource_metadata\s*=\s*([^\s,]+)/i);
  return m ? m[1].trim() : '';
}

async function discoverOAuthMetadata(mcpUrl, { wwwAuthenticate = '', timeoutMs = 15000 } = {}) {
  const normalized = normalizeResourceUrl(mcpUrl);
  const parsed = new URL(normalized);
  const pathname = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : '';

  const prmCandidates = [];
  const headerUrl = extractResourceMetadataUrl(wwwAuthenticate);
  if (headerUrl) prmCandidates.push(headerUrl);
  if (pathname) {
    prmCandidates.push(`${parsed.origin}/.well-known/oauth-protected-resource${pathname}`);
  }
  prmCandidates.push(`${parsed.origin}/.well-known/oauth-protected-resource`);

  let prm = null;
  for (const candidate of prmCandidates) {
    prm = await fetchJsonOptional(candidate, timeoutMs);
    if (prm && (Array.isArray(prm.authorization_servers) || prm.resource)) break;
  }

  const authServerRaw = (prm && Array.isArray(prm.authorization_servers) && prm.authorization_servers[0])
    ? String(prm.authorization_servers[0]).trim()
    : parsed.origin;
  const authParsed = new URL(authServerRaw);
  const authPath = authParsed.pathname && authParsed.pathname !== '/' ? authParsed.pathname.replace(/\/+$/, '') : '';

  const asCandidates = [];
  if (authPath) {
    asCandidates.push(`${authParsed.origin}/.well-known/oauth-authorization-server${authPath}`);
    asCandidates.push(`${authParsed.origin}/.well-known/openid-configuration${authPath}`);
    asCandidates.push(`${authParsed.origin}${authPath}/.well-known/openid-configuration`);
  } else {
    asCandidates.push(`${authParsed.origin}/.well-known/oauth-authorization-server`);
    asCandidates.push(`${authParsed.origin}/.well-known/openid-configuration`);
  }

  let asMeta = null;
  for (const candidate of asCandidates) {
    asMeta = await fetchJsonOptional(candidate, timeoutMs);
    if (asMeta && asMeta.authorization_endpoint && asMeta.token_endpoint) break;
  }

  if (!asMeta || !asMeta.authorization_endpoint || !asMeta.token_endpoint) {
    throw new Error(`Could not discover OAuth 2.0 endpoints for ${normalized}. Verify the MCP URL supports MCP OAuth discovery.`);
  }

  const scopesSupported = (prm && Array.isArray(prm.scopes_supported) && prm.scopes_supported.length)
    ? prm.scopes_supported.map(String)
    : [];

  return {
    resource: (prm && prm.resource) ? String(prm.resource) : normalized,
    issuer: asMeta.issuer || authServerRaw,
    authorizationEndpoint: String(asMeta.authorization_endpoint),
    tokenEndpoint: String(asMeta.token_endpoint),
    registrationEndpoint: asMeta.registration_endpoint ? String(asMeta.registration_endpoint) : '',
    scopesSupported,
    metadata: asMeta
  };
}

async function registerOAuthClient(registrationEndpoint, redirectUri, { clientName = 'VizBridge', timeoutMs = 15000 } = {}) {
  const res = await httpRequestRaw(registrationEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: {
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none'
    },
    timeoutMs
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`OAuth dynamic client registration failed (HTTP ${res.status}): ${res.raw.slice(0, 300)}`);
  }
  const data = JSON.parse(res.raw || '{}');
  if (!data.client_id) {
    throw new Error('OAuth registration succeeded but returned no client_id.');
  }
  return {
    clientId: String(data.client_id),
    clientSecret: data.client_secret ? String(data.client_secret) : ''
  };
}

async function postTokenForm(tokenEndpoint, paramsObj, { timeoutMs = 20000 } = {}) {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(paramsObj)) {
    if (v !== undefined && v !== null && v !== '') form.set(k, String(v));
  }
  const res = await httpRequestRaw(tokenEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json'
    },
    body: form.toString(),
    timeoutMs
  });
  let parsed = null;
  try {
    parsed = JSON.parse(res.raw || '{}');
  } catch (e) {}
  if (res.status < 200 || res.status >= 300 || !parsed || parsed.error) {
    const detail = parsed && (parsed.error_description || parsed.error)
      ? `${parsed.error || 'oauth_error'}${parsed.error_description ? ': ' + parsed.error_description : ''}`
      : res.raw.slice(0, 300);
    throw new Error(`OAuth token exchange failed (HTTP ${res.status}): ${detail}`);
  }
  if (!parsed.access_token) {
    throw new Error('OAuth token endpoint did not return an access_token.');
  }
  return parsed;
}

function callbackHtmlPage({ ok, title, message }) {
  const accent = ok ? '#22c55e' : '#ef4444';
  const safeTitle = String(title || '').replace(/[<>&"]/g, '');
  const safeMsg = String(message || '').replace(/[<>&"]/g, '');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${safeTitle} — VizBridge</title>
<style>
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; background:#0b0d12; color:#eef2f7; display:flex; align-items:center; justify-content:center; min-height:100vh; }
  .card { max-width:440px; padding:28px 30px; border-radius:14px; background:#141821; border:1px solid #262c3a; box-shadow:0 16px 40px rgba(0,0,0,0.45); text-align:center; }
  .dot { width:14px; height:14px; border-radius:999px; background:${accent}; display:inline-block; margin-bottom:14px; }
  h1 { margin:0 0 10px; font-size:20px; }
  p { margin:0; color:#9aa4b2; font-size:14px; line-height:1.5; }
</style>
</head>
<body>
  <div class="card">
    <span class="dot"></span>
    <h1>${safeTitle}</h1>
    <p>${safeMsg}</p>
  </div>
</body>
</html>`;
}

async function authorizeOAuthMcp({
  url,
  clientId = '',
  clientSecret = '',
  scope = '',
  bridgeHomeDir,
  openExternal,
  timeoutMs = 180000
} = {}) {
  const normalizedUrl = normalizeResourceUrl(url);
  if (!normalizedUrl) throw new Error('MCP server URL is required for OAuth sign-in.');
  if (typeof openExternal !== 'function') {
    throw new Error('Browser launcher (openExternal) is required for interactive OAuth sign-in.');
  }

  // Probe the MCP endpoint first (ignoring errors) in case it advertises resource_metadata via WWW-Authenticate
  let wwwAuth = '';
  try {
    const probe = await httpRequestRaw(normalizedUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'VizBridge', version: '0.1.4' } } },
      timeoutMs: 10000
    });
    if (probe.headers && probe.headers['www-authenticate']) {
      wwwAuth = Array.isArray(probe.headers['www-authenticate'])
        ? probe.headers['www-authenticate'][0]
        : String(probe.headers['www-authenticate']);
    }
  } catch (e) {}

  const discovery = await discoverOAuthMetadata(normalizedUrl, { wwwAuthenticate: wwwAuth });

  // Start ephemeral loopback callback server
  let resolveCallback;
  let rejectCallback;
  const callbackPromise = new Promise((res, rej) => {
    resolveCallback = res;
    rejectCallback = rej;
  });

  const expectedState = base64Url(crypto.randomBytes(24));
  const { codeVerifier, codeChallenge } = generatePkcePair();
  let settled = false;

  const callbackServer = http.createServer((req, res) => {
    try {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      if (reqUrl.pathname !== '/oauth/callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }
      const errCode = reqUrl.searchParams.get('error');
      const errDesc = reqUrl.searchParams.get('error_description');
      const code = reqUrl.searchParams.get('code');
      const state = reqUrl.searchParams.get('state');

      if (errCode) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(callbackHtmlPage({
          ok: false,
          title: 'Authorization Cancelled',
          message: errDesc || errCode
        }));
        if (!settled) {
          settled = true;
          rejectCallback(new Error(`OAuth authorization failed: ${errCode}${errDesc ? ' — ' + errDesc : ''}`));
        }
        return;
      }

      if (!code || state !== expectedState) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(callbackHtmlPage({
          ok: false,
          title: 'Invalid OAuth Callback',
          message: 'Missing authorization code or state mismatch. Please retry from VizBridge.'
        }));
        if (!settled) {
          settled = true;
          rejectCallback(new Error('OAuth callback failed: missing code or state mismatch.'));
        }
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(callbackHtmlPage({
        ok: true,
        title: 'Connected to VizBridge',
        message: 'Authorization complete. You can close this browser tab and return to VizBridge.'
      }));
      if (!settled) {
        settled = true;
        resolveCallback({ code });
      }
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Internal callback error');
      if (!settled) {
        settled = true;
        rejectCallback(e);
      }
    }
  });

  let timer = null;
  try {
    await new Promise((resolve, reject) => {
      callbackServer.once('error', reject);
      callbackServer.listen(0, '127.0.0.1', resolve);
    });
    const { port } = callbackServer.address();
    const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;

    let effectiveClientId = String(clientId || '').trim();
    let effectiveClientSecret = String(clientSecret || '').trim();
    if (!effectiveClientId) {
      if (!discovery.registrationEndpoint) {
        throw new Error('OAuth server does not advertise dynamic client registration. Provide a Client ID in the connector settings.');
      }
      const reg = await registerOAuthClient(discovery.registrationEndpoint, redirectUri);
      effectiveClientId = reg.clientId;
      effectiveClientSecret = reg.clientSecret || effectiveClientSecret;
    }

    const effectiveScope = String(scope || '').trim() || discovery.scopesSupported.join(' ');
    const authUrl = new URL(discovery.authorizationEndpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', effectiveClientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', expectedState);
    authUrl.searchParams.set('resource', discovery.resource);
    if (effectiveScope) {
      authUrl.searchParams.set('scope', effectiveScope);
    }

    timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        rejectCallback(new Error(`OAuth sign-in timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }
    }, timeoutMs);
    if (timer.unref) timer.unref();

    await openExternal(authUrl.toString());
    const { code } = await callbackPromise;

    const tokenData = await postTokenForm(discovery.tokenEndpoint, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: effectiveClientId,
      client_secret: effectiveClientSecret || undefined,
      code_verifier: codeVerifier,
      resource: discovery.resource
    });

    const expiresInSec = Number(tokenData.expires_in) || 0;
    const saved = saveOAuthRecord(normalizedUrl, {
      resource: discovery.resource,
      issuer: discovery.issuer,
      authorizationEndpoint: discovery.authorizationEndpoint,
      tokenEndpoint: discovery.tokenEndpoint,
      registrationEndpoint: discovery.registrationEndpoint,
      clientId: effectiveClientId,
      clientSecret: effectiveClientSecret,
      scope: tokenData.scope || effectiveScope,
      tokenType: tokenData.token_type || 'Bearer',
      accessToken: String(tokenData.access_token),
      refreshToken: tokenData.refresh_token ? String(tokenData.refresh_token) : '',
      expiresAt: expiresInSec > 0 ? Date.now() + expiresInSec * 1000 : 0
    }, { bridgeHomeDir });

    return {
      ok: true,
      resourceUrl: saved.resourceUrl,
      expiresAt: saved.expiresAt,
      hasRefreshToken: Boolean(saved.refreshToken),
      scope: saved.scope
    };
  } finally {
    if (timer) clearTimeout(timer);
    try { callbackServer.close(); } catch (e) {}
  }
}

async function getValidOAuthAccessToken(url, { bridgeHomeDir, forceRefresh = false } = {}) {
  const normalizedUrl = normalizeResourceUrl(url);
  const rec = loadOAuthRecord(normalizedUrl, { bridgeHomeDir });
  if (!rec || !rec.accessToken) {
    throw new Error(`OAuth sign-in required for ${normalizedUrl}. Open External MCPs in VizBridge and click "Authorize (OAuth)".`);
  }

  const expiresAt = Number(rec.expiresAt) || 0;
  const needsRefresh = forceRefresh || Boolean(expiresAt && Date.now() >= expiresAt - TOKEN_REFRESH_SKEW_MS);
  if (!needsRefresh) {
    return rec.accessToken;
  }

  if (!rec.refreshToken || !rec.tokenEndpoint) {
    throw new Error(`OAuth session expired for ${normalizedUrl}. Open External MCPs in VizBridge and click "Authorize (OAuth)" to sign in again.`);
  }

  const tokenData = await postTokenForm(rec.tokenEndpoint, {
    grant_type: 'refresh_token',
    refresh_token: rec.refreshToken,
    client_id: rec.clientId,
    client_secret: rec.clientSecret || undefined,
    resource: rec.resource || normalizedUrl
  });

  const expiresInSec = Number(tokenData.expires_in) || 0;
  const updated = saveOAuthRecord(normalizedUrl, {
    ...rec,
    accessToken: String(tokenData.access_token),
    refreshToken: tokenData.refresh_token ? String(tokenData.refresh_token) : rec.refreshToken,
    tokenType: tokenData.token_type || rec.tokenType || 'Bearer',
    scope: tokenData.scope || rec.scope || '',
    expiresAt: expiresInSec > 0 ? Date.now() + expiresInSec * 1000 : 0
  }, { bridgeHomeDir });

  return updated.accessToken;
}

module.exports = {
  OAUTH_STORE_FILENAME,
  getOAuthTokenStorePath,
  normalizeResourceUrl,
  generatePkcePair,
  loadOAuthRecord,
  saveOAuthRecord,
  deleteOAuthRecord,
  getOAuthStatus,
  discoverOAuthMetadata,
  registerOAuthClient,
  authorizeOAuthMcp,
  getValidOAuthAccessToken
};

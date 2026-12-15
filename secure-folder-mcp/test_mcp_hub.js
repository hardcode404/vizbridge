const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { McpHub, sanitizeExternalMcps, normalizeOpenAiBaseUrl, testExternalMcpConfig } = require('./mcp-hub');
const { authorizeOAuthMcp, getOAuthStatus, deleteOAuthRecord } = require('./mcp-oauth');
const { InstanceManager } = require('../electron/instance-manager');

test('normalizeOpenAiBaseUrl normalizes local LLM URLs cleanly', () => {
  assert.equal(normalizeOpenAiBaseUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/v1');
  assert.equal(normalizeOpenAiBaseUrl('http://127.0.0.1:8080/v1/'), 'http://127.0.0.1:8080/v1');
  assert.equal(normalizeOpenAiBaseUrl('127.0.0.1:8000/v1/chat/completions'), 'http://127.0.0.1:8000/v1');
});

test('McpHub connects to OpenAI-compatible local LLM (llama.cpp / Unsloth / Strata) in direct mode', async () => {
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'qwen-local-7b' }] }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: `Echo(${body.model}): ${body.messages[body.messages.length - 1].content}` } }]
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const testRes = await testExternalMcpConfig({
      id: 'strata',
      name: 'Strata Engine',
      transport: 'openai-http',
      url: `http://127.0.0.1:${port}`
    });
    assert.equal(testRes.ok, true);
    assert.deepEqual(testRes.models, ['qwen-local-7b']);

    const hub = new McpHub();
    hub.configure([{
      id: 'strata',
      name: 'Strata Engine',
      transport: 'openai-http',
      mode: 'direct',
      url: `http://127.0.0.1:${port}/v1`
    }]);

    const tools = await hub.getDynamicTools();
    assert.ok(tools.some((t) => t.name === 'strata__ask'));
    assert.ok(tools.some((t) => t.name === 'strata__models'));

    const reply = await hub.callTool('strata__ask', { prompt: 'hello local model' });
    assert.equal(reply.__mcpContent[0].text, 'Echo(qwen-local-7b): hello local model');
    hub.closeAll();
  } finally {
    srv.close();
  }
});

test('McpHub connects to HTTP MCP in proxy mode and forwards tool calls', async () => {
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-1' });
      if (msg.method === 'initialize') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }));
      } else if (msg.method === 'tools/list') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'ping_blender', description: 'Ping', inputSchema: { type: 'object' } }] }
        }));
      } else if (msg.method === 'tools/call') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: `called:${msg.params.name}` }] }
        }));
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
      }
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const hub = new McpHub();
    hub.configure([{
      id: 'blender_http',
      name: 'Blender HTTP',
      transport: 'http',
      mode: 'proxy',
      url: `http://127.0.0.1:${port}/mcp`
    }]);

    const tools = await hub.getDynamicTools();
    assert.ok(tools.some((t) => t.name === 'mcp_list_external_tools'));
    assert.ok(tools.some((t) => t.name === 'mcp_call_external_tool'));
    assert.ok(!tools.some((t) => t.name === 'blender_http__ping_blender'));

    const res = await hub.callTool('mcp_call_external_tool', {
      server_id: 'blender_http',
      tool_name: 'ping_blender',
      arguments: {}
    });
    assert.equal(res.__mcpContent[0].text, 'called:ping_blender');
    hub.closeAll();
  } finally {
    srv.close();
  }
});

test('McpHub supports OAuth 2.0 discovery, dynamic registration, PKCE S256, token refresh on 401, and InstanceManager disconnect', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-oauth-home-'));
  let registeredClientId = '';
  let lastCodeChallenge = '';
  let currentAccessToken = 'tok-initial-1';
  let refreshCount = 0;

  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const base = `http://127.0.0.1:${srv.address().port}`;
      const u = new URL(req.url, base);
      const rawBody = Buffer.concat(chunks).toString('utf8');

      if (u.pathname === '/.well-known/oauth-protected-resource/mcp') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          authorization_servers: [base],
          resource: `${base}/mcp`,
          scopes_supported: ['asset:read', 'offline_access']
        }));
        return;
      }

      if (u.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          issuer: base,
          authorization_endpoint: `${base}/oauth2/auth`,
          token_endpoint: `${base}/oauth2/token`,
          registration_endpoint: `${base}/oauth2/register`,
          code_challenge_methods_supported: ['S256']
        }));
        return;
      }

      if (u.pathname === '/oauth2/register' && req.method === 'POST') {
        const body = JSON.parse(rawBody || '{}');
        assert.ok(Array.isArray(body.redirect_uris) && body.redirect_uris[0].startsWith('http://127.0.0.1:'));
        registeredClientId = 'dyn-client-123';
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ client_id: registeredClientId }));
        return;
      }

      if (u.pathname === '/oauth2/token' && req.method === 'POST') {
        const form = new URLSearchParams(rawBody);
        const grant = form.get('grant_type');
        assert.equal(form.get('client_id'), registeredClientId);

        if (grant === 'authorization_code') {
          const verifier = form.get('code_verifier');
          const expectedChallenge = crypto
            .createHash('sha256')
            .update(verifier)
            .digest('base64')
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/g, '');
          assert.equal(expectedChallenge, lastCodeChallenge, 'PKCE S256 verifier must match challenge');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: currentAccessToken,
            refresh_token: 'ref-token-abc',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'asset:read offline_access'
          }));
          return;
        }

        if (grant === 'refresh_token') {
          assert.equal(form.get('refresh_token'), 'ref-token-abc');
          refreshCount++;
          currentAccessToken = `tok-refreshed-${refreshCount}`;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: currentAccessToken,
            refresh_token: 'ref-token-abc',
            token_type: 'Bearer',
            expires_in: 3600
          }));
          return;
        }
      }

      if (u.pathname === '/mcp' && req.method === 'POST') {
        if (req.headers.authorization !== `Bearer ${currentAccessToken}`) {
          res.writeHead(401, {
            'Content-Type': 'application/json',
            'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`
          });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const msg = JSON.parse(rawBody || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'oauth-sess-1' });
        if (msg.method === 'initialize') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }));
        } else if (msg.method === 'tools/list') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { tools: [{ name: 'list_models', description: 'List 3D models', inputSchema: { type: 'object' } }] }
          }));
        } else if (msg.method === 'tools/call') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: `ok:${msg.params.name}:${currentAccessToken}` }] }
          }));
        } else {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        }
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const mcpUrl = `http://127.0.0.1:${srv.address().port}/mcp`;

  // Simulated browser sign-in that validates auth URL params and hits the loopback callback
  const fakeOpenExternal = async (authUrlStr) => {
    const au = new URL(authUrlStr);
    assert.equal(au.searchParams.get('response_type'), 'code');
    assert.equal(au.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(au.searchParams.get('client_id'), registeredClientId);
    assert.equal(au.searchParams.get('resource'), mcpUrl);
    lastCodeChallenge = au.searchParams.get('code_challenge');
    const redirectUri = new URL(au.searchParams.get('redirect_uri'));
    redirectUri.searchParams.set('code', 'auth-code-999');
    redirectUri.searchParams.set('state', au.searchParams.get('state'));
    await new Promise((resolve, reject) => {
      http.get(redirectUri, (cbRes) => {
        cbRes.resume();
        cbRes.on('end', resolve);
      }).on('error', reject);
    });
  };

  try {
    // 1. Authorize via InstanceManager (simulating Electron UI button)
    const manager = new InstanceManager({ bridgeHomeDir: tmpHome });
    const authRes = await manager.authorizeExternalMcp(
      { id: 'tripo', name: 'Tripo Studio', transport: 'http', mode: 'proxy', authType: 'oauth', url: mcpUrl },
      { openExternal: fakeOpenExternal }
    );
    assert.equal(authRes.ok, true);
    assert.equal(authRes.hasRefreshToken, true);
    assert.equal(manager.getExternalMcpOAuthStatus(mcpUrl).authorized, true);

    // 2. testExternalMcp connects using saved OAuth token
    const testRes = await manager.testExternalMcp({
      id: 'tripo', name: 'Tripo Studio', transport: 'http', mode: 'proxy', authType: 'oauth', url: mcpUrl
    });
    assert.equal(testRes.ok, true);
    assert.deepEqual(testRes.tools.map((t) => t.name), ['list_models']);

    // 3. McpHub calls tool in proxy mode, then auto-refreshes when server rotates token (HTTP 401)
    const hub = new McpHub(() => {}, { bridgeHomeDir: tmpHome });
    hub.configure([{
      id: 'tripo',
      name: 'Tripo Studio',
      transport: 'http',
      mode: 'proxy',
      authType: 'oauth',
      url: mcpUrl
    }]);

    const first = await hub.callTool('mcp_call_external_tool', {
      server_id: 'tripo',
      tool_name: 'list_models',
      arguments: {}
    });
    assert.equal(first.__mcpContent[0].text, 'ok:list_models:tok-initial-1');

    // Simulate server invalidating initial token -> client should refresh automatically on 401
    currentAccessToken = 'server-rotated-old-token';
    const second = await hub.callTool('mcp_call_external_tool', {
      server_id: 'tripo',
      tool_name: 'list_models',
      arguments: {}
    });
    assert.equal(refreshCount, 1);
    assert.equal(second.__mcpContent[0].text, 'ok:list_models:tok-refreshed-1');

    // 4. Disconnect removes stored OAuth token
    const disc = manager.disconnectExternalMcpOAuth(mcpUrl);
    assert.equal(disc.ok, true);
    assert.equal(disc.removed, true);
    assert.equal(getOAuthStatus(mcpUrl, { bridgeHomeDir: tmpHome }).authorized, false);
    assert.equal(deleteOAuthRecord(mcpUrl, { bridgeHomeDir: tmpHome }), false);

    hub.closeAll();
    await manager.shutdown();
  } finally {
    srv.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('McpHub supports custom API key header (X-API-Key), extra HTTP headers, and sanitizes reserved keys', async () => {
  const [sanitized] = sanitizeExternalMcps([{
    id: 'ctx7',
    name: 'Context7',
    transport: 'http',
    mode: 'proxy',
    authType: 'header',
    apiKeyHeader: 'X-API-Key',
    apiKey: 'secret-key-42',
    headers: '# comment\nX-Tenant: team-alpha\nHost: evil.example\nX-Custom-Val: a:b:c',
    env: 'COMFYUI_URL=http://127.0.0.1:8000\nBRIDGE_TOKEN=should-be-blocked\nMY_API_KEY=abc=123'
  }]);

  assert.equal(sanitized.authType, 'header');
  assert.equal(sanitized.apiKeyHeader, 'X-API-Key');
  assert.equal(sanitized.apiKey, 'secret-key-42');
  assert.deepEqual(sanitized.headers, { 'X-Tenant': 'team-alpha', 'X-Custom-Val': 'a:b:c' });
  assert.deepEqual(sanitized.env, { COMFYUI_URL: 'http://127.0.0.1:8000', MY_API_KEY: 'abc=123' });

  let seenHeaders = null;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seenHeaders = req.headers;
      if (req.headers['x-api-key'] !== 'secret-key-42' || req.headers['x-tenant'] !== 'team-alpha') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'missing header auth' }));
        return;
      }
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (msg.method === 'initialize') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }));
      } else if (msg.method === 'tools/list') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'lookup', description: 'Lookup', inputSchema: { type: 'object' } }] }
        }));
      } else if (msg.method === 'tools/call') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: `hdr:${req.headers['x-api-key']}:${req.headers['x-custom-val']}` }] }
        }));
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
      }
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/mcp`;

  try {
    const hub = new McpHub();
    hub.configure([{
      ...sanitized,
      url
    }]);
    const res = await hub.callTool('mcp_call_external_tool', {
      server_id: 'ctx7',
      tool_name: 'lookup',
      arguments: {}
    });
    assert.equal(res.__mcpContent[0].text, 'hdr:secret-key-42:a:b:c');
    assert.equal(seenHeaders.authorization, undefined);
    hub.closeAll();
  } finally {
    srv.close();
  }
});

test('StdioMcpClient passes configured env API keys while scrubbing BRIDGE_TOKEN', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-stdio-env-'));
  const scriptPath = path.join(tmpDir, 'mock-stdio-mcp.js');
  fs.writeFileSync(scriptPath, `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_env', description: 'Echo env', inputSchema: { type: 'object' } }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify({ key: process.env.TEST_STDIO_API_KEY || '', leaked: process.env.BRIDGE_TOKEN || '' }) }] }
    }) + '\\n');
  }
});
`, 'utf8');

  const prevToken = process.env.BRIDGE_TOKEN;
  process.env.BRIDGE_TOKEN = 'top-secret-bridge-token';
  try {
    const hub = new McpHub();
    hub.configure([{
      id: 'env_stdio',
      name: 'Env Stdio MCP',
      transport: 'stdio',
      mode: 'proxy',
      command: process.execPath,
      args: [scriptPath],
      env: 'TEST_STDIO_API_KEY=stdio-key-999\nBRIDGE_TOKEN=override-attempt'
    }]);
    const res = await hub.callTool('mcp_call_external_tool', {
      server_id: 'env_stdio',
      tool_name: 'echo_env',
      arguments: {}
    });
    const parsed = JSON.parse(res.__mcpContent[0].text);
    assert.equal(parsed.key, 'stdio-key-999');
    assert.equal(parsed.leaked, '');
    hub.closeAll();
  } finally {
    if (prevToken === undefined) delete process.env.BRIDGE_TOKEN;
    else process.env.BRIDGE_TOKEN = prevToken;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

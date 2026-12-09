const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { McpHub, normalizeOpenAiBaseUrl, testExternalMcpConfig } = require('./mcp-hub');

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

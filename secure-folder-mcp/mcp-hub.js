const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const readline = require('readline');
const {
  normalizeResourceUrl,
  getValidOAuthAccessToken,
  getOAuthStatus
} = require('./mcp-oauth');

function slugifyId(raw, fallback = 'mcp') {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return cleaned || fallback;
}

function sanitizeToolName(name) {
  return String(name || 'tool')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'tool';
}

function normalizeOpenAiBaseUrl(rawUrl) {
  let u = String(rawUrl || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = `http://${u}`;
  u = u.replace(/\/+$/, '');
  u = u.replace(/\/chat\/completions$/i, '').replace(/\/completions$/i, '').replace(/\/models$/i, '');
  if (!/\/v\d+$/i.test(u)) {
    u = `${u}/v1`;
  }
  return u;
}

const RESERVED_ENV_KEYS = new Set(['BRIDGE_TOKEN', 'BRIDGE_AUTH_TOKEN', 'BRIDGE_EXTERNAL_MCPS']);
const RESERVED_HEADER_KEYS = new Set(['host', 'content-length', 'connection', 'transfer-encoding']);
const VALID_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function sanitizeEnvMap(raw) {
  const env = {};
  const assignEntry = (rawKey, rawVal) => {
    const key = String(rawKey || '').trim();
    if (!key || /[\r\n\0=]/.test(key) || RESERVED_ENV_KEYS.has(key)) return;
    const val = rawVal === undefined || rawVal === null ? '' : String(rawVal).replace(/[\r\n\0]/g, '');
    env[key] = val;
  };
  if (typeof raw === 'string') {
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      assignEntry(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      assignEntry(k, v);
    }
  }
  return env;
}

function sanitizeHeadersMap(raw) {
  const headers = {};
  const assignEntry = (rawKey, rawVal) => {
    const key = String(rawKey || '').trim();
    if (!key || !VALID_HEADER_NAME_RE.test(key) || RESERVED_HEADER_KEYS.has(key.toLowerCase())) return;
    const val = rawVal === undefined || rawVal === null ? '' : String(rawVal).replace(/[\r\n\0]/g, '').trim();
    if (!val) return;
    headers[key] = val;
  };
  if (typeof raw === 'string') {
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const sep = trimmed.indexOf(':');
      if (sep <= 0) continue;
      assignEntry(trimmed.slice(0, sep), trimmed.slice(sep + 1));
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      assignEntry(k, v);
    }
  }
  return headers;
}

function sanitizeHeaderName(raw, fallback = 'X-API-Key') {
  const cleaned = String(raw || '').trim();
  if (!cleaned || !VALID_HEADER_NAME_RE.test(cleaned) || RESERVED_HEADER_KEYS.has(cleaned.toLowerCase())) {
    return fallback;
  }
  return cleaned;
}

function sanitizeExternalMcps(list) {
  if (!Array.isArray(list)) return [];
  const seenIds = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const transport = ['stdio', 'http', 'openai-http'].includes(item.transport) ? item.transport : 'stdio';
    let id = slugifyId(item.id || item.name || transport, 'mcp');
    while (seenIds.has(id)) {
      id = `${id}_2`;
    }
    seenIds.add(id);

    const args = Array.isArray(item.args)
      ? item.args.map((a) => String(a))
      : typeof item.args === 'string' && item.args.trim()
        ? item.args.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((s) => s.replace(/^"|"$/g, '')) || []
        : [];

    const env = sanitizeEnvMap(item.env);
    const headers = sanitizeHeadersMap(item.headers);

    const rawAuthType = typeof item.authType === 'string' ? item.authType.trim().toLowerCase() : '';
    const apiKey = typeof item.apiKey === 'string' ? item.apiKey.replace(/[\r\n\0]/g, '').trim() : '';
    const apiKeyHeader = sanitizeHeaderName(item.apiKeyHeader, 'X-API-Key');
    const authType = rawAuthType === 'oauth'
      ? 'oauth'
      : rawAuthType === 'header'
        ? 'header'
        : rawAuthType === 'bearer'
          ? 'bearer'
          : rawAuthType === 'none'
            ? 'none'
            : (apiKey ? 'bearer' : 'none');

    out.push({
      id,
      name: String(item.name || id).trim().slice(0, 64),
      transport,
      mode: item.mode === 'proxy' ? 'proxy' : 'direct',
      enabled: item.enabled !== false,
      command: typeof item.command === 'string' ? item.command.trim() : '',
      args,
      env,
      url: typeof item.url === 'string' ? item.url.trim() : '',
      authType,
      apiKey,
      apiKeyHeader,
      headers,
      oauthClientId: typeof item.oauthClientId === 'string' ? item.oauthClientId.trim() : '',
      oauthClientSecret: typeof item.oauthClientSecret === 'string' ? item.oauthClientSecret.trim() : '',
      oauthScope: typeof item.oauthScope === 'string' ? item.oauthScope.trim() : '',
      model: typeof item.model === 'string' ? item.model.trim() : '',
      systemPrompt: typeof item.systemPrompt === 'string' ? item.systemPrompt.trim() : '',
      timeoutSec: Math.min(600, Math.max(5, Number(item.timeoutSec) || 120))
    });
  }
  return out;
}

function httpJsonRequest(urlStr, { method = 'POST', headers = {}, body = null, timeoutMs = 120000 } = {}) {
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
    const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
    const payload = body !== null && body !== undefined
      ? (typeof body === 'string' ? body : JSON.stringify(body))
      : null;

    const reqHeaders = { ...headers };
    if (payload !== null) {
      if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }

    const req = lib.request(parsed, { method, headers: reqHeaders }, (res) => {
      const chunks = [];
      let totalBytes = 0;
      res.on('data', (c) => {
        totalBytes += c.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          req.destroy(new Error(`Response exceeded ${MAX_RESPONSE_BYTES} byte limit`));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: res.statusCode || 0,
          headers: res.headers || {},
          raw
        });
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function parseJsonOrSse(raw, contentType = '') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  if (contentType.includes('text/event-stream') || trimmed.startsWith('data:') || trimmed.startsWith('event:')) {
    const messages = [];
    const blocks = trimmed.split(/\r?\n\r?\n/);
    for (const block of blocks) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart());
      if (!dataLines.length) continue;
      const joined = dataLines.join('\n').trim();
      if (!joined || joined === '[DONE]') continue;
      try {
        messages.push(JSON.parse(joined));
      } catch (e) {}
    }
    // Prefer the last JSON-RPC response object with result or error
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i] && (messages[i].result !== undefined || messages[i].error !== undefined)) {
        return messages[i];
      }
    }
    return messages[messages.length - 1] || null;
  }
  return JSON.parse(trimmed);
}

class StdioMcpClient {
  constructor(config, logFn = () => {}) {
    this.config = config;
    this.log = logFn;
    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.tools = [];
    this.connected = false;
    this.lastError = null;
    this.connectingPromise = null;
  }

  async ensureConnected() {
    if (this.connected && this.proc && !this.proc.killed) return;
    if (this.connectingPromise) return this.connectingPromise;
    this.connectingPromise = this._connect().finally(() => {
      this.connectingPromise = null;
    });
    return this.connectingPromise;
  }

  async _connect() {
    if (!this.config.command) {
      throw new Error(`MCP "${this.config.name}" has no command configured`);
    }
    if (/[\r\n\0]/.test(this.config.command) || (this.config.args || []).some((a) => /[\r\n\0]/.test(String(a)))) {
      throw new Error(`MCP "${this.config.name}" contains invalid control characters in command or args`);
    }
    this.close();

    const childEnv = { ...process.env };
    delete childEnv.BRIDGE_TOKEN;
    delete childEnv.BRIDGE_AUTH_TOKEN;
    delete childEnv.BRIDGE_EXTERNAL_MCPS;
    Object.assign(childEnv, this.config.env || {});

    const child = spawn(this.config.command, this.config.args || [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.config.command),
      env: childEnv
    });
    this.proc = child;

    const rl = readline.createInterface({ input: child.stdout, terminal: false });
    this.rl = rl;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (e) {
        this.log(`[MCP:${this.config.id}] stdout: ${trimmed}`);
        return;
      }
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString().trim();
      if (text) this.log(`[MCP:${this.config.id}] ${text}`);
    });

    child.on('error', (err) => {
      this.lastError = err.message;
      this.connected = false;
      this._rejectAllPending(err);
    });

    child.on('exit', (code, signal) => {
      if (this.proc === child) {
        this.connected = false;
        this.proc = null;
        this._rejectAllPending(new Error(`MCP "${this.config.name}" exited (code ${code ?? signal})`));
      }
    });

    try {
      await this._rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'VizBridge-MCP-Hub', version: '0.1.0' }
      });
      this._notify('notifications/initialized', {});
      const listed = await this._rpc('tools/list', {});
      this.tools = Array.isArray(listed?.tools) ? listed.tools : [];
      this.connected = true;
      this.lastError = null;
    } catch (err) {
      this.lastError = err.message;
      this.close();
      throw err;
    }
  }

  _rejectAllPending(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  _notify(method, params) {
    if (!this.proc || !this.proc.stdin.writable) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  _rpc(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin.writable) {
        return reject(new Error(`MCP "${this.config.name}" process is not running`));
      }
      const id = this.nextId++;
      const timeoutMs = (this.config.timeoutSec || 120) * 1000;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP "${this.config.name}" timed out calling ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async callTool(toolName, args) {
    await this.ensureConnected();
    return await this._rpc('tools/call', { name: toolName, arguments: args || {} });
  }

  close() {
    this.connected = false;
    this._rejectAllPending(new Error(`MCP "${this.config.name}" closed`));
    try { this.rl?.close(); } catch (e) {}
    this.rl = null;
    if (this.proc) {
      try { this.proc.kill(); } catch (e) {}
      this.proc = null;
    }
  }
}

class HttpMcpClient {
  constructor(config, { bridgeHomeDir } = {}) {
    this.config = config;
    this.bridgeHomeDir = bridgeHomeDir;
    this.sessionId = null;
    this.nextId = 1;
    this.tools = [];
    this.connected = false;
    this.lastError = null;
    this.connectingPromise = null;
  }

  async ensureConnected() {
    if (this.connected) return;
    if (this.connectingPromise) return this.connectingPromise;
    this.connectingPromise = this._connect().finally(() => {
      this.connectingPromise = null;
    });
    return this.connectingPromise;
  }

  async _connect() {
    if (!this.config.url) {
      throw new Error(`MCP "${this.config.name}" has no URL configured`);
    }
    this.sessionId = null;
    try {
      await this._rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'VizBridge-MCP-Hub', version: '0.1.4' }
      });
      await this._notify('notifications/initialized', {});
      const listed = await this._rpc('tools/list', {});
      this.tools = Array.isArray(listed?.tools) ? listed.tools : [];
      this.connected = true;
      this.lastError = null;
    } catch (err) {
      this.lastError = err.message;
      this.connected = false;
      throw err;
    }
  }

  async _headers({ forceRefresh = false } = {}) {
    const h = {
      Accept: 'application/json, text/event-stream',
      ...(this.config.headers || {})
    };
    if (this.config.authType === 'oauth') {
      const token = await getValidOAuthAccessToken(this.config.url, {
        bridgeHomeDir: this.bridgeHomeDir,
        forceRefresh
      });
      h.Authorization = `Bearer ${token}`;
    } else if (this.config.authType === 'header' && this.config.apiKey) {
      h[sanitizeHeaderName(this.config.apiKeyHeader, 'X-API-Key')] = this.config.apiKey;
    } else if (this.config.authType !== 'none' && this.config.apiKey) {
      h.Authorization = `Bearer ${this.config.apiKey}`;
    }
    if (this.sessionId) h['Mcp-Session-Id'] = this.sessionId;
    return h;
  }

  async _notify(method, params) {
    try {
      const headers = await this._headers();
      await httpJsonRequest(this.config.url, {
        method: 'POST',
        headers,
        body: { jsonrpc: '2.0', method, params },
        timeoutMs: 10000
      });
    } catch (e) {}
  }

  async _rpc(method, params, { allowAuthRetry = true } = {}) {
    const id = this.nextId++;
    const headers = await this._headers();
    let res = await httpJsonRequest(this.config.url, {
      method: 'POST',
      headers,
      body: { jsonrpc: '2.0', id, method, params },
      timeoutMs: (this.config.timeoutSec || 120) * 1000
    });
    if (res.status === 401 && this.config.authType === 'oauth' && allowAuthRetry) {
      const refreshedHeaders = await this._headers({ forceRefresh: true });
      res = await httpJsonRequest(this.config.url, {
        method: 'POST',
        headers: refreshedHeaders,
        body: { jsonrpc: '2.0', id, method, params },
        timeoutMs: (this.config.timeoutSec || 120) * 1000
      });
    }
    const sid = res.headers['mcp-session-id'];
    if (sid) this.sessionId = Array.isArray(sid) ? sid[0] : sid;
    if (res.status === 401) {
      const hint = this.config.authType === 'oauth'
        ? 'OAuth authorization required or expired. Open External MCPs in VizBridge and click "Authorize (OAuth)".'
        : 'Unauthorized (HTTP 401). Check the API key or switch Auth Mode to OAuth 2.0 (Browser Sign-In).';
      throw new Error(`${hint} (${this.config.url})`);
    }
    if (res.status >= 400) {
      throw new Error(`HTTP ${res.status} from ${this.config.url}: ${res.raw.slice(0, 300)}`);
    }
    const parsed = parseJsonOrSse(res.raw, String(res.headers['content-type'] || ''));
    if (!parsed) throw new Error(`Empty response from ${this.config.url}`);
    if (parsed.error) throw new Error(parsed.error.message || JSON.stringify(parsed.error));
    return parsed.result;
  }

  async callTool(toolName, args) {
    try {
      await this.ensureConnected();
      return await this._rpc('tools/call', { name: toolName, arguments: args || {} });
    } catch (err) {
      // Retry once if session expired
      if (/session|404|400/i.test(err.message)) {
        this.connected = false;
        await this.ensureConnected();
        return await this._rpc('tools/call', { name: toolName, arguments: args || {} });
      }
      throw err;
    }
  }

  close() {
    this.connected = false;
    this.sessionId = null;
  }
}

class OpenAiHttpClient {
  constructor(config) {
    this.config = config;
    this.connected = false;
    this.lastError = null;
    this.models = [];
    this.tools = [
      {
        name: 'ask',
        description: `Send a prompt or task to the local LLM server (${config.name} at ${config.url || 'configured URL'}). Useful for offloading long context, private data, or local inference.`,
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'User prompt or instruction for the local model' },
            system: { type: 'string', description: 'Optional system prompt override' },
            model: { type: 'string', description: 'Optional model ID override (uses configured/loaded model by default)' },
            temperature: { type: 'number', description: 'Sampling temperature (default 0.3)' },
            max_tokens: { type: 'number', description: 'Optional max tokens to generate' }
          },
          required: ['prompt']
        }
      },
      {
        name: 'models',
        description: `List models currently loaded/available on ${config.name}.`,
        inputSchema: { type: 'object', properties: {} }
      }
    ];
  }

  _baseUrl() {
    const base = normalizeOpenAiBaseUrl(this.config.url);
    if (!base) throw new Error(`Local LLM "${this.config.name}" has no URL configured`);
    return base;
  }

  _headers() {
    const h = { ...(this.config.headers || {}) };
    if (this.config.apiKey) {
      const hasAuth = Object.keys(h).some((k) => k.toLowerCase() === 'authorization');
      if (!hasAuth) h.Authorization = `Bearer ${this.config.apiKey}`;
    }
    return h;
  }

  async ensureConnected() {
    if (this.connected) return;
    await this.fetchModels();
  }

  async fetchModels() {
    const base = this._baseUrl();
    const res = await httpJsonRequest(`${base}/models`, {
      method: 'GET',
      headers: this._headers(),
      timeoutMs: 10000
    });
    if (res.status >= 400) {
      this.lastError = `HTTP ${res.status}: ${res.raw.slice(0, 200)}`;
      throw new Error(this.lastError);
    }
    const parsed = JSON.parse(res.raw || '{}');
    const list = Array.isArray(parsed.data)
      ? parsed.data.map((m) => m.id).filter(Boolean)
      : Array.isArray(parsed.models)
        ? parsed.models.map((m) => m.name || m.id).filter(Boolean)
        : [];
    this.models = list;
    this.connected = true;
    this.lastError = null;
    return list;
  }

  async callTool(toolName, args = {}) {
    if (toolName === 'models') {
      const models = await this.fetchModels();
      return {
        content: [{
          type: 'text',
          text: models.length
            ? `Available models at ${this._baseUrl()}:\n- ${models.join('\n- ')}`
            : `Connected to ${this._baseUrl()}, but /models returned an empty list.`
        }]
      };
    }

    if (toolName !== 'ask') {
      throw new Error(`Unknown tool "${toolName}" on local LLM connector "${this.config.name}"`);
    }

    const prompt = String(args.prompt || '').trim();
    if (!prompt) throw new Error('prompt is required');

    const base = this._baseUrl();
    let model = String(args.model || this.config.model || '').trim();
    if (!model) {
      if (!this.models.length) {
        try { await this.fetchModels(); } catch (e) {}
      }
      model = this.models[0] || 'default';
    }

    const messages = [];
    const sys = String(args.system || this.config.systemPrompt || '').trim();
    if (sys) messages.push({ role: 'system', content: sys });
    messages.push({ role: 'user', content: prompt });

    const body = {
      model,
      messages,
      temperature: typeof args.temperature === 'number' ? args.temperature : 0.3,
      stream: false
    };
    if (typeof args.max_tokens === 'number' && args.max_tokens > 0) {
      body.max_tokens = Math.floor(args.max_tokens);
    }

    const res = await httpJsonRequest(`${base}/chat/completions`, {
      method: 'POST',
      headers: this._headers(),
      body,
      timeoutMs: (this.config.timeoutSec || 120) * 1000
    });
    if (res.status >= 400) {
      throw new Error(`Local LLM HTTP ${res.status}: ${res.raw.slice(0, 400)}`);
    }
    const parsed = JSON.parse(res.raw || '{}');
    const choice = parsed.choices && parsed.choices[0];
    const replyText = choice?.message?.content ?? choice?.text ?? JSON.stringify(parsed);
    this.connected = true;
    this.lastError = null;

    return {
      content: [{
        type: 'text',
        text: String(replyText)
      }]
    };
  }

  close() {
    this.connected = false;
  }
}

class McpHub {
  constructor(logFn = () => {}, { bridgeHomeDir } = {}) {
    this.log = logFn;
    this.bridgeHomeDir = bridgeHomeDir;
    this.entries = new Map(); // id -> { config, client }
    this.directMap = new Map(); // exposedName -> { serverId, toolName }
  }

  configure(rawList) {
    const configs = sanitizeExternalMcps(rawList);
    const nextIds = new Set(configs.filter((c) => c.enabled).map((c) => c.id));

    for (const [id, entry] of this.entries.entries()) {
      if (!nextIds.has(id)) {
        entry.client.close();
        this.entries.delete(id);
      }
    }

    for (const cfg of configs) {
      if (!cfg.enabled) continue;
      const prev = this.entries.get(cfg.id);
      if (prev && JSON.stringify(prev.config) === JSON.stringify(cfg)) {
        continue;
      }
      if (prev) prev.client.close();
      let client;
      if (cfg.transport === 'openai-http') client = new OpenAiHttpClient(cfg);
      else if (cfg.transport === 'http') client = new HttpMcpClient(cfg, { bridgeHomeDir: this.bridgeHomeDir });
      else client = new StdioMcpClient(cfg, this.log);
      this.entries.set(cfg.id, { config: cfg, client });
    }
  }

  async warmup() {
    const tasks = [];
    for (const [id, entry] of this.entries.entries()) {
      tasks.push(
        entry.client.ensureConnected().catch((err) => {
          this.log(`[MCP-Hub] Failed to connect "${id}": ${err.message}`);
        })
      );
    }
    await Promise.all(tasks);
  }

  async getDynamicTools() {
    this.directMap.clear();
    const directTools = [];
    let hasAny = false;
    let hasProxy = false;

    for (const [id, entry] of this.entries.entries()) {
      hasAny = true;
      if (entry.config.mode === 'proxy') {
        hasProxy = true;
        continue;
      }
      if (!entry.client.connected) {
        try {
          await entry.client.ensureConnected();
        } catch (err) {
          this.log(`[MCP-Hub] Skipping "${id}" during tools/list: ${err.message}`);
          continue;
        }
      }
      for (const t of entry.client.tools || []) {
        const exposedName = `${id}__${sanitizeToolName(t.name)}`;
        this.directMap.set(exposedName, { serverId: id, toolName: t.name });
        directTools.push({
          name: exposedName,
          description: `[${entry.config.name}] ${t.description || t.name}`,
          inputSchema: t.inputSchema || { type: 'object', properties: {} }
        });
      }
    }

    const metaTools = [];
    if (hasProxy || hasAny) {
      metaTools.push({
        name: 'mcp_list_external_tools',
        description: 'List all external MCP servers (local or remote HTTP/OAuth, e.g. Tripo Studio, Blender MCP) and LLM endpoints connected to VizBridge along with their tools.',
        inputSchema: {
          type: 'object',
          properties: {
            server_id: { type: 'string', description: 'Optional external server ID to inspect' }
          }
        }
      });
    }
    if (hasProxy) {
      metaTools.push({
        name: 'mcp_call_external_tool',
        description: 'Invoke a tool on an external MCP server (local or remote HTTP/OAuth) configured in proxy mode.',
        inputSchema: {
          type: 'object',
          properties: {
            server_id: { type: 'string', description: 'External server ID from mcp_list_external_tools' },
            tool_name: { type: 'string', description: 'Original tool name on that server' },
            arguments: { type: 'object', description: 'JSON arguments for the tool' }
          },
          required: ['server_id', 'tool_name']
        }
      });
    }

    return [...directTools, ...metaTools];
  }

  hasTool(name) {
    return name === 'mcp_list_external_tools' || name === 'mcp_call_external_tool' || this.directMap.has(name);
  }

  _formatResult(result) {
    if (result && Array.isArray(result.content)) {
      if (result.isError) {
        const text = result.content.map((c) => c.text || JSON.stringify(c)).join('\n');
        throw new Error(text || 'External MCP tool returned an error');
      }
      return { __mcpContent: result.content };
    }
    return typeof result === 'string' ? result : JSON.stringify(result);
  }

  async callTool(name, args = {}) {
    if (name === 'mcp_list_external_tools') {
      const filterId = args.server_id ? String(args.server_id).trim() : null;
      const summary = [];
      for (const [id, entry] of this.entries.entries()) {
        if (filterId && id !== filterId) continue;
        if (!entry.client.connected) {
          try { await entry.client.ensureConnected(); } catch (e) {}
        }
        summary.push({
          id,
          name: entry.config.name,
          transport: entry.config.transport,
          mode: entry.config.mode,
          connected: entry.client.connected,
          error: entry.client.lastError || null,
          url: entry.config.url || undefined,
          models: entry.client.models || undefined,
          tools: (entry.client.tools || []).map((t) => ({
            name: t.name,
            directName: entry.config.mode === 'direct' ? `${id}__${sanitizeToolName(t.name)}` : undefined,
            description: t.description,
            inputSchema: t.inputSchema
          }))
        });
      }
      return JSON.stringify(summary, null, 2);
    }

    if (name === 'mcp_call_external_tool') {
      const serverId = String(args.server_id || '').trim();
      const toolName = String(args.tool_name || '').trim();
      const entry = this.entries.get(serverId);
      if (!entry) throw new Error(`Unknown external MCP server: ${serverId}`);
      const res = await entry.client.callTool(toolName, args.arguments || {});
      return this._formatResult(res);
    }

    const mapping = this.directMap.get(name);
    if (!mapping) {
      // Refresh once in case tools/list wasn't called yet
      await this.getDynamicTools();
    }
    const resolved = this.directMap.get(name);
    if (!resolved) throw new Error(`Unknown external tool: ${name}`);
    const entry = this.entries.get(resolved.serverId);
    if (!entry) throw new Error(`External MCP "${resolved.serverId}" is not active`);
    const res = await entry.client.callTool(resolved.toolName, args || {});
    return this._formatResult(res);
  }

  getSummaryText() {
    if (!this.entries.size) return '';
    const items = [];
    for (const [id, entry] of this.entries.entries()) {
      const toolCount = (entry.client.tools || []).length;
      items.push(`${entry.config.name} (${id}, ${entry.config.transport}, ${entry.config.mode}${toolCount ? `, ${toolCount} tools` : ''})`);
    }
    return `Connected external MCPs / local LLMs: ${items.join('; ')}.`;
  }

  resetAuthForUrl(url = '') {
    const target = url ? normalizeResourceUrl(url) : '';
    for (const entry of this.entries.values()) {
      if (entry.config.transport !== 'http') continue;
      if (!target || normalizeResourceUrl(entry.config.url) === target) {
        entry.client.close();
      }
    }
  }

  closeAll() {
    for (const entry of this.entries.values()) {
      entry.client.close();
    }
    this.entries.clear();
    this.directMap.clear();
  }
}

async function testExternalMcpConfig(rawConfig, { bridgeHomeDir } = {}) {
  const [cfg] = sanitizeExternalMcps([{ ...rawConfig, enabled: true }]);
  if (!cfg) return { ok: false, error: 'Invalid configuration' };
  cfg.timeoutSec = Math.min(20, cfg.timeoutSec || 20);

  let client;
  if (cfg.transport === 'openai-http') client = new OpenAiHttpClient(cfg);
  else if (cfg.transport === 'http') client = new HttpMcpClient(cfg, { bridgeHomeDir });
  else client = new StdioMcpClient(cfg);

  try {
    await client.ensureConnected();
    return {
      ok: true,
      id: cfg.id,
      name: cfg.name,
      transport: cfg.transport,
      authType: cfg.authType,
      oauthStatus: cfg.authType === 'oauth' ? getOAuthStatus(cfg.url, { bridgeHomeDir }) : null,
      tools: (client.tools || []).map((t) => ({ name: t.name, description: t.description || '' })),
      models: client.models || []
    };
  } catch (err) {
    return {
      ok: false,
      error: err.message || String(err),
      oauthStatus: cfg.authType === 'oauth' ? getOAuthStatus(cfg.url, { bridgeHomeDir }) : null
    };
  } finally {
    client.close();
  }
}

module.exports = {
  McpHub,
  sanitizeExternalMcps,
  normalizeOpenAiBaseUrl,
  testExternalMcpConfig
};

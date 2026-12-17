// Streamable HTTP transport (httpmcp.mjs + `node server.mjs http`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpConfig, startHttpServer, MIN_TOKEN_LENGTH } from './httpmcp.mjs';
import { startOAuthHttpServer } from './httpoauth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = 'a'.repeat(64);

async function withServer(env, fn, handle) {
  const h = handle ?? (async (msg, out) => {
    if (msg.method === 'tools/list') return out({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'get_health_metrics' }, { name: 'add_event' }] } });
    if (msg.method === 'tools/call') return out({ jsonrpc: '2.0', id: msg.id, result: { called: msg.params.name } });
    if (msg.method === 'notifications/initialized') return;
    return out({ jsonrpc: '2.0', id: msg.id, result: { echo: msg.method } });
  });
  let server;
  await new Promise((resolve, reject) => {
    server = startHttpServer({ handle: h, writeTools: ['add_event'], env: { HEALTH_HTTP_TOKEN: TOKEN, HEALTH_HTTP_PORT: '0', ...env }, onListening: resolve });
    if (!server) reject(new Error('refused'));
  });
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  try { await fn(url); } finally { await new Promise((r) => server.close(r)); }
}

const post = (url, body, headers = {}) => fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${TOKEN}`, ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

test('config refuses a missing or short token and defaults to loopback', () => {
  assert.equal(httpConfig({}).ok, false);
  assert.equal(httpConfig({ HEALTH_HTTP_TOKEN: 'x'.repeat(MIN_TOKEN_LENGTH - 1) }).ok, false);
  const c = httpConfig({ HEALTH_HTTP_TOKEN: TOKEN });
  assert.equal(c.ok, true);
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.port, 27185);
  assert.equal(c.allowWrites, false);
  assert.equal(startHttpServer({ handle: () => {}, env: {} }), null);
});

test('auth: missing or wrong bearer is 401 with WWW-Authenticate; right one is 200', async () => {
  await withServer({}, async (url) => {
    const none = await post(url, { jsonrpc: '2.0', id: 1, method: 'ping' }, { authorization: '' });
    assert.equal(none.status, 401);
    assert.match(none.headers.get('www-authenticate'), /^Bearer/);
    const wrong = await post(url, { jsonrpc: '2.0', id: 1, method: 'ping' }, { authorization: 'Bearer ' + 'b'.repeat(64) });
    assert.equal(wrong.status, 401);
    const ok = await post(url, { jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type'), /application\/json/);
    assert.deepEqual(await ok.json(), { jsonrpc: '2.0', id: 1, result: { echo: 'ping' } });
  });
});

test('origin: a browser origin is 403 unless allowlisted', async () => {
  await withServer({ HEALTH_HTTP_ALLOWED_ORIGINS: 'https://allowed.example' }, async (url) => {
    assert.equal((await post(url, { jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await post(url, { jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://allowed.example' })).status, 200);
  });
});

test('protocol: notifications get 202, GET/DELETE 405, batches/bad JSON/bad version 400, wrong path 404', async () => {
  await withServer({}, async (url) => {
    const n = await post(url, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(n.status, 202);
    assert.equal(await n.text(), '');
    const g = await fetch(url, { headers: { authorization: `Bearer ${TOKEN}`, accept: 'text/event-stream' } });
    assert.equal(g.status, 405);
    assert.equal(g.headers.get('allow'), 'POST');
    assert.equal((await fetch(url, { method: 'DELETE', headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
    assert.equal((await post(url, [{ jsonrpc: '2.0', id: 1, method: 'ping' }])).status, 400);
    assert.equal((await post(url, '{not json')).status, 400);
    assert.equal((await post(url, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'mcp-protocol-version': '1999-01-01' })).status, 400);
    assert.equal((await post(url, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'mcp-protocol-version': '2025-06-18' })).status, 200);
    assert.equal((await post(url, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await post(url.replace('/mcp', '/other'), { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404);
  });
});

test('write tools are hidden and refused unless HEALTH_HTTP_ALLOW_WRITES=1', async () => {
  await withServer({}, async (url) => {
    const list = await (await post(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
    assert.deepEqual(list.result.tools.map((t) => t.name), ['get_health_metrics']);
    const call = await (await post(url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'add_event', arguments: {} } })).json();
    assert.equal(call.error.code, -32602);
    assert.match(call.error.message, /HEALTH_HTTP_ALLOW_WRITES/);
  });
  await withServer({ HEALTH_HTTP_ALLOW_WRITES: '1' }, async (url) => {
    const list = await (await post(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
    assert.deepEqual(list.result.tools.map((t) => t.name), ['get_health_metrics', 'add_event']);
  });
});

test('end to end: `server.mjs http --demo` initializes, lists read-only tools and answers a glucose call', async () => {
  const port = 27000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [path.join(HERE, 'server.mjs'), 'http', '--demo'], {
    env: { ...process.env, HEALTH_DEMO: '1', HEALTH_HTTP_TOKEN: TOKEN, HEALTH_HTTP_PORT: String(port), HEALTH_GARMIN: '0' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  try {
    await new Promise((resolve, reject) => {
      let err = '';
      const t = setTimeout(() => reject(new Error('server did not start: ' + err)), 10_000);
      child.stderr.on('data', (d) => { err += d; if (/ready \(http\)/.test(err) && /Streamable HTTP MCP on/.test(err)) { clearTimeout(t); resolve(); } });
      child.on('exit', (c) => { clearTimeout(t); reject(new Error(`exited ${c}: ${err}`)); });
    });
    const url = `http://127.0.0.1:${port}/mcp`;
    const init = await (await post(url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } })).json();
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'health-export-ai');
    const tools = (await (await post(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()).result.tools.map((t) => t.name);
    assert.ok(tools.includes('get_health_metrics'));
    assert.ok(!tools.includes('add_event') && !tools.includes('remove_event'));
    const call = await (await post(url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_health_metrics', arguments: { metric: 'glucose_time_in_range_pct' } } })).json();
    assert.equal(call.result.isError, false);
    assert.equal(call.result.structuredContent.demo, true);
    assert.ok(call.result.structuredContent.glucose_time_in_range_pct.points.length > 0);
  } finally {
    child.kill();
  }
});

test('refuses to start without a token (exit 1)', async () => {
  const child = spawn(process.execPath, [path.join(HERE, 'server.mjs'), 'http'], {
    env: { ...process.env, HEALTH_HTTP_TOKEN: '', HEALTH_HTTP_OAUTH: '', HEALTH_GARMIN: '0' }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 1);
  assert.match(err, /REFUSING/);
});

function pkcePair() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

test('oauth mode refuses a short static token and runs with none', async () => {
  assert.equal(startOAuthHttpServer({
    handle: async () => {},
    env: { HEALTH_HTTP_TOKEN: 'short', HEALTH_HTTP_PORT: '0', HEALTH_OAUTH_STATE_FILE: path.join(os.tmpdir(), 'mb-oauth-short.json') },
    log: () => {},
  }), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-oauth-none-'));
  const stateFile = path.join(dir, 'oauth-state.json');
  let server;
  await new Promise((resolve, reject) => {
    server = startOAuthHttpServer({
      handle: async (msg, out) => out({ jsonrpc: '2.0', id: msg.id, result: { ok: true, method: msg.method } }),
      env: { HEALTH_HTTP_TOKEN: '', HEALTH_HTTP_PORT: '0', HEALTH_OAUTH_STATE_FILE: stateFile, HEALTH_OAUTH_OWNER_LOGINS: 'owner@example' },
      log: () => {},
      onListening: resolve,
    });
    if (!server) reject(new Error('refused to start without a static token'));
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const none = await fetch(base + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(none.status, 401);
    assert.match(none.headers.get('www-authenticate'), new RegExp('resource_metadata="' + base + '/.well-known/oauth-protected-resource"'));
    const meta = await (await fetch(base + '/.well-known/oauth-protected-resource')).json();
    assert.equal(meta.resource, base + '/mcp');
    assert.equal(meta.resource_name, 'MetricBridge');
  } finally {
    server.flushOAuth();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('oauth mode swaps the client bearer, binds the resource, and keeps raw tokens out of the state file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-oauth-flow-'));
  const stateFile = path.join(dir, 'oauth-state.json');
  const staticToken = 'c'.repeat(64);
  let server;
  await new Promise((resolve, reject) => {
    server = startOAuthHttpServer({
      handle: async (msg, out) => out({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'health-export-ai', version: '0' }, method: msg.method } }),
      writeTools: ['add_event'],
      env: {
        HEALTH_HTTP_TOKEN: staticToken,
        HEALTH_HTTP_PORT: '0',
        HEALTH_HTTP_ALLOWED_ORIGINS: 'https://allowed.example/',
        HEALTH_OAUTH_STATE_FILE: stateFile,
        HEALTH_OAUTH_OWNER_LOGINS: 'Owner@Example',
      },
      log: () => {},
      onListening: resolve,
    });
    if (!server) reject(new Error('oauth server refused'));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const rpc = (token, origin) => fetch(base + '/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(origin ? { origin } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } }),
  });
  try {
    const withStatic = await rpc(staticToken);
    assert.equal(withStatic.status, 200);
    const body = await withStatic.json();
    assert.equal(body.result.serverInfo.name, 'health-export-ai');
    assert.equal(body.result.serverInfo.title, 'MetricBridge');
    assert.equal(body.result.serverInfo.websiteUrl, 'https://healthexport.dev');
    assert.deepEqual(body.result.serverInfo.icons, [{ src: base + '/oauth/logo.png', mimeType: 'image/png', sizes: ['512x512'] }]);

    assert.equal((await rpc(staticToken, 'https://evil.example')).status, 403);
    assert.equal((await rpc(staticToken, 'https://allowed.example')).status, 200);
    const bad = await rpc('not-the-token');
    assert.equal(bad.status, 401);
    assert.match(bad.headers.get('www-authenticate'), /error="invalid_token"/);

    const reg = await fetch(base + '/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Test', redirect_uris: ['https://client.example/cb'], token_endpoint_auth_method: 'none' }),
    });
    assert.equal(reg.status, 201);
    const client = await reg.json();
    const pkce = pkcePair();
    const qs = new URLSearchParams({
      response_type: 'code', client_id: client.client_id, redirect_uri: 'https://client.example/cb',
      code_challenge: pkce.challenge, code_challenge_method: 'S256', resource: base + '/mcp', state: 'st',
    });
    const page = await fetch(base + '/oauth/authorize?' + qs, { headers: { 'tailscale-user-login': 'owner@example' } });
    assert.equal(page.status, 200);
    const ticket = /name="ticket" value="([^"]+)"/.exec(await page.text());
    assert.ok(ticket, 'consent page has a one-time ticket');
    const approved = await fetch(base + '/oauth/authorize', {
      method: 'POST', redirect: 'manual',
      headers: { 'tailscale-user-login': 'owner@example', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ticket: ticket[1], decision: 'approve' }),
    });
    assert.equal(approved.status, 302);
    const loc = new URL(approved.headers.get('location'));
    assert.equal(loc.searchParams.get('iss'), base);
    const exchanged = await fetch(base + '/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code: loc.searchParams.get('code'), code_verifier: pkce.verifier,
        redirect_uri: 'https://client.example/cb', client_id: client.client_id, resource: base + '/mcp',
      }),
    });
    assert.equal(exchanged.status, 200, await exchanged.clone().text());
    const tokens = await exchanged.json();
    // httpmcp.mjs only accepts the in-memory token. A 200 here means the front door replaced the access token.
    const viaAccess = await rpc(tokens.access_token);
    assert.equal(viaAccess.status, 200);
    assert.equal((await rpc(staticToken)).status, 200);

    server.flushOAuth();
    const stored = fs.readFileSync(stateFile, 'utf8');
    assert.equal(stored.includes(tokens.access_token), false);
    assert.equal(stored.includes(tokens.refresh_token), false);
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);

    const health = await (await fetch(base + '/healthz')).json();
    assert.equal(health.ok, true);
    assert.equal(health.oauth.clients, 1);
  } finally {
    server.flushOAuth();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('end to end: `server.mjs http` with HEALTH_HTTP_OAUTH=1 advertises MetricBridge and serves the logo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-oauth-e2e-'));
  const stateFile = path.join(dir, 'oauth-state.json');
  const child = spawn(process.execPath, [path.join(HERE, 'server.mjs'), 'http', '--demo'], {
    env: {
      ...process.env,
      HEALTH_DEMO: '1',
      HEALTH_HTTP_OAUTH: '1',
      HEALTH_HTTP_TOKEN: TOKEN,
      HEALTH_HTTP_PORT: '0',
      HEALTH_OAUTH_STATE_FILE: stateFile,
      HEALTH_OAUTH_OWNER_LOGINS: 'owner@example',
      HEALTH_GARMIN: '0',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  try {
    const base = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('oauth server did not start: ' + err)), 15_000);
      child.stderr.on('data', (d) => {
        err += d;
        const m = /Streamable HTTP MCP on (http:\/\/127\.0\.0\.1:\d+)\/mcp/.exec(err);
        if (m && /ready \(http\)/.test(err)) { clearTimeout(t); resolve(m[1]); }
      });
      child.on('exit', (c) => { clearTimeout(t); reject(new Error(`exited ${c}: ${err}`)); });
    });
    const init = await (await post(base + '/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } })).json();
    assert.equal(init.result.serverInfo.name, 'health-export-ai');
    assert.equal(init.result.serverInfo.title, 'MetricBridge');
    assert.equal(init.result.serverInfo.websiteUrl, 'https://healthexport.dev');
    assert.equal(init.result.serverInfo.icons[0].src, base + '/oauth/logo.png');
    assert.deepEqual(init.result.serverInfo.icons[0].sizes, ['512x512']);
    const call = await (await post(base + '/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_health_metrics', arguments: { metric: 'glucose_time_in_range_pct' } } })).json();
    assert.equal(call.result.structuredContent.demo, true);
    const logo = await fetch(init.result.serverInfo.icons[0].src);
    assert.equal(logo.status, 200);
    assert.match(logo.headers.get('content-type'), /image\/png/);
    assert.equal(logo.headers.get('access-control-allow-origin'), '*');
    const bytes = Buffer.from(await logo.arrayBuffer());
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(bytes.readUInt32BE(16), 512);
    assert.equal(bytes.readUInt32BE(20), 512);
    const cached = await fetch(init.result.serverInfo.icons[0].src, { headers: { 'if-none-match': logo.headers.get('etag') } });
    assert.equal(cached.status, 304);
    const prm = await (await fetch(base + '/.well-known/oauth-protected-resource')).json();
    assert.equal(prm.resource, base + '/mcp');
    assert.equal(prm.logo_uri, base + '/oauth/logo.png');
  } finally {
    const exited = new Promise((r) => {
      if (child.exitCode !== null || child.signalCode !== null) return r();
      child.on('exit', r);
    });
    child.kill('SIGTERM');
    await exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

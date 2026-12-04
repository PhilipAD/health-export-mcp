// Streamable HTTP transport (httpmcp.mjs + `node server.mjs http`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpConfig, startHttpServer, MIN_TOKEN_LENGTH } from './httpmcp.mjs';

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
    env: { ...process.env, HEALTH_HTTP_TOKEN: '', HEALTH_GARMIN: '0' }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 1);
  assert.match(err, /REFUSING/);
});

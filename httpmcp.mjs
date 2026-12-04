// Streamable HTTP transport for health-export-mcp (MCP spec 2025-06-18 and 2025-11-25, "Streamable HTTP").
//
// WHY: stdio only reaches clients that launch the server as a subprocess on the same machine. The xAI
// API's remote MCP tool (Grok), and any client that only takes a URL, need an HTTP endpoint. This
// serves the SAME `handle()` as stdio over one endpoint, `POST /mcp`, with zero dependencies.
//
// Shape (deliberately the smallest conforming server):
// - Stateless: no Mcp-Session-Id. Each POST carries one JSON-RPC message; a request gets one
//   `application/json` response (the spec lets a server answer with JSON instead of an SSE stream),
//   a notification or response gets 202 with no body. Nothing here sends server-initiated messages,
//   so GET (the optional SSE stream) and DELETE (session end) answer 405, as the spec allows.
// - Auth is mandatory: `Authorization: Bearer <HEALTH_HTTP_TOKEN>`, at least 32 characters, compared in
//   constant time. There is no unauthenticated mode, even on loopback, because the point of this mode
//   is to sit behind a tunnel that makes it public.
// - Origin: a request that carries an Origin header is refused (403) unless that origin is listed in
//   HEALTH_HTTP_ALLOWED_ORIGINS. Server-to-server callers (the xAI API, Claude Code, scripts) send none;
//   browsers always do, which is what closes DNS rebinding (spec, "Security Warning").
// - Binds 127.0.0.1 by default. Publishing it is a deliberate second step (a tunnel or reverse proxy
//   that terminates HTTPS), never a side effect of starting it.
// - Read-only by default: add_event and remove_event (the only tools that write, and only to
//   health-events-agent.json) are hidden and refused over HTTP unless HEALTH_HTTP_ALLOW_WRITES=1.
import http from 'node:http';
import crypto from 'node:crypto';

export const MIN_TOKEN_LENGTH = 32;
export const MAX_BODY = 1024 * 1024;           // one JSON-RPC request; tool arguments are small
export const SUPPORTED_PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const BODY_READ_TIMEOUT = 30_000;

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

/// Validate the configuration. Returns { ok: true, ... } or { ok: false, reason }.
export function httpConfig(env = process.env) {
  const token = env.HEALTH_HTTP_TOKEN || '';
  if (!token) return { ok: false, reason: 'HEALTH_HTTP_TOKEN is not set. Make one with: openssl rand -hex 32' };
  if (token.length < MIN_TOKEN_LENGTH) {
    return { ok: false, reason: `HEALTH_HTTP_TOKEN is ${token.length} characters; use at least ${MIN_TOKEN_LENGTH} (openssl rand -hex 32)` };
  }
  const port = Number(env.HEALTH_HTTP_PORT || 27185);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return { ok: false, reason: `HEALTH_HTTP_PORT is not a port: ${env.HEALTH_HTTP_PORT}` };
  const origins = String(env.HEALTH_HTTP_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean);
  return {
    ok: true,
    token,
    host: env.HEALTH_HTTP_HOST || '127.0.0.1',
    port,
    origins,
    allowWrites: env.HEALTH_HTTP_ALLOW_WRITES === '1',
  };
}

/// Build the request listener. `handle(msg, out)` is server.mjs's dispatcher; `writeTools` names the
/// tools hidden unless writes are allowed. Exported separately so tests drive it without a socket.
export function createHttpHandler({ handle, config, writeTools = [], log = () => {} }) {
  const want = sha(config.token);
  const hidden = config.allowWrites ? new Set() : new Set(writeTools);

  const authorized = (req) => {
    const m = /^Bearer\s+(.+)$/i.exec(String(req.headers['authorization'] || '').trim());
    // Hash both sides first so the comparison is constant time AND length independent.
    return !!m && crypto.timingSafeEqual(sha(m[1].trim()), want);
  };
  const originOk = (req) => {
    const o = req.headers['origin'];
    if (o === undefined) return true;
    return config.origins.includes(String(o).replace(/\/+$/, '').toLowerCase());
  };
  const send = (res, code, obj, headers = {}) => {
    res.statusCode = code;
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    if (obj === undefined) return res.end();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(obj));
  };
  const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  // Run one message through handle() and capture what it would have written to stdout.
  const dispatch = async (msg) => {
    if (msg.method === 'tools/call' && hidden.has(msg.params?.name)) {
      return rpcError(msg.id, -32602, `tool ${msg.params.name} is disabled over HTTP (set HEALTH_HTTP_ALLOW_WRITES=1 to enable it)`);
    }
    let reply;
    await handle(msg, (m) => { reply = m; });
    if (reply && msg.method === 'tools/list' && Array.isArray(reply.result?.tools) && hidden.size) {
      reply = { ...reply, result: { ...reply.result, tools: reply.result.tools.filter((t) => !hidden.has(t.name)) } };
    }
    return reply;
  };

  return (req, res) => {
    const path = String(req.url || '').split('?')[0];
    if (path !== '/mcp') return send(res, 404, { error: 'not found: the MCP endpoint is /mcp' });
    if (!originOk(req)) return send(res, 403, rpcError(null, -32000, 'origin not allowed'));
    if (!authorized(req)) {
      return send(res, 401, rpcError(null, -32001, 'unauthorized: send Authorization: Bearer <HEALTH_HTTP_TOKEN>'),
        { 'www-authenticate': 'Bearer realm="health-export-mcp"' });
    }
    if (req.method !== 'POST') return send(res, 405, rpcError(null, -32000, 'method not allowed: this server is stateless and has no SSE stream; POST JSON-RPC to /mcp'), { allow: 'POST' });

    const pv = req.headers['mcp-protocol-version'];
    if (pv !== undefined && !SUPPORTED_PROTOCOLS.includes(String(pv))) {
      return send(res, 400, rpcError(null, -32600, `unsupported MCP-Protocol-Version: ${pv}`));
    }
    const ct = String(req.headers['content-type'] || '');
    if (!/^application\/json\b/i.test(ct)) return send(res, 415, rpcError(null, -32700, 'content-type must be application/json'));

    let body = '', done = false;
    const finish = (code, obj, headers) => { if (done) return; done = true; clearTimeout(idle); send(res, code, obj, headers); };
    const idle = setTimeout(() => { finish(408, rpcError(null, -32000, 'request read timeout')); req.destroy(); }, BODY_READ_TIMEOUT);
    req.setEncoding('utf8');
    req.on('data', (c) => {
      body += c;
      if (body.length > MAX_BODY) { finish(413, rpcError(null, -32600, 'request too large')); req.destroy(); }
    });
    req.on('error', () => finish(400, rpcError(null, -32700, 'request aborted')));
    req.on('end', async () => {
      if (done) return;
      let msg;
      try { msg = JSON.parse(body); } catch { return finish(400, rpcError(null, -32700, 'parse error')); }
      // JSON-RPC batching was removed from MCP in 2025-06-18; one message per POST.
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
        return finish(400, rpcError(null, -32600, 'invalid request: send one JSON-RPC 2.0 message per POST'));
      }
      // Notifications and client responses: accepted, nothing to return.
      if (msg.id === undefined || msg.id === null || msg.method === undefined) {
        if (msg.method !== undefined) { try { await handle(msg, () => {}); } catch (e) { log('notification failed', String(e)); } }
        return finish(202);
      }
      try {
        const reply = await dispatch(msg);
        finish(200, reply ?? rpcError(msg.id, -32603, 'no response'));
      } catch (e) {
        log('http handler crash', String(e?.message || e));
        finish(500, rpcError(msg.id, -32603, 'internal error'));
      }
    });
  };
}

/// Start listening. Returns the http.Server, or null when the configuration is refused.
export function startHttpServer({ handle, writeTools = [], env = process.env, log = () => {}, onListening } = {}) {
  const config = httpConfig(env);
  if (!config.ok) { log(`REFUSING to start the HTTP transport: ${config.reason}`); return null; }
  const server = http.createServer(createHttpHandler({ handle, config, writeTools, log }));
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;
  server.listen(config.port, config.host, () => {
    const a = server.address();
    log(`Streamable HTTP MCP on http://${a.address.includes(':') ? `[${a.address}]` : a.address}:${a.port}/mcp (bearer token required${config.allowWrites ? ', write tools ON' : ', read-only'}).`);
    log('Put it behind HTTPS (a tunnel or reverse proxy) before giving the URL to a remote client.');
    onListening?.(server);
  });
  return server;
}

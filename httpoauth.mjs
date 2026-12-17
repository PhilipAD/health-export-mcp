// Opt-in OAuth 2.1 front door for `node server.mjs http`.
//
// The default HTTP mode (httpmcp.mjs) stays a static bearer. Set HEALTH_HTTP_OAUTH=1 and this
// file is what listens: oauth.mjs is the authorization server, and a request that it accepts is
// forwarded to the same Streamable HTTP handler with a process-local token. The bearer the
// client sent is checked here and then replaced, so httpmcp.mjs never sees it.
//
// oauth.mjs is the deployed authorization server, unchanged. It reads logo-512.png from beside
// itself (the 512px rendition of assets/icon.png) and serves it at /oauth/logo.png.
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createHttpHandler, MIN_TOKEN_LENGTH } from './httpmcp.mjs';
import { createOAuth } from './oauth.mjs';

const formatHost = (host) => (host.includes(':') ? `[${host}]` : host);

/// Where clients and refresh-token hashes are stored. Mode 0600, written by oauth.mjs.
/// HEALTH_OAUTH_STATE_FILE wins. Otherwise HEALTH_OAUTH_SECRETS_DIR, or ~/.config/health-export-mcp/.
export function oauthStateFile(env = process.env) {
  if (env.HEALTH_OAUTH_STATE_FILE) return env.HEALTH_OAUTH_STATE_FILE;
  const dir = env.HEALTH_OAUTH_SECRETS_DIR || path.join(os.homedir(), '.config', 'health-export-mcp');
  return path.join(dir, 'oauth-state.json');
}

function bindConfig(env) {
  const token = env.HEALTH_HTTP_TOKEN || '';
  if (token && token.length < MIN_TOKEN_LENGTH) {
    return {
      ok: false,
      reason: `HEALTH_HTTP_TOKEN is ${token.length} characters; use at least ${MIN_TOKEN_LENGTH} (openssl rand -hex 32), or leave it unset to accept OAuth access tokens only`,
    };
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

/// Start the OAuth front door. Returns the http.Server, or null when the configuration is refused.
/// `server.flushOAuth()` writes any pending state. server.mjs calls it on SIGTERM and SIGINT.
export function startOAuthHttpServer({ handle, writeTools = [], env = process.env, log = () => {}, onListening } = {}) {
  const config = bindConfig(env);
  if (!config.ok) { log(`REFUSING to start the HTTP transport: ${config.reason}`); return null; }

  const stateFile = oauthStateFile(env);
  // Random per process. Only the handler below and httpmcp.mjs ever see it.
  const innerToken = crypto.randomBytes(32).toString('hex');
  let baseUrl = String(env.HEALTH_HTTP_BASE_URL || '').replace(/\/+$/, '');
  let oauth = null;

  const ensureOAuth = (actualPort) => {
    if (oauth) return oauth;
    if (!baseUrl) baseUrl = `http://${formatHost(config.host)}:${actualPort}`;
    oauth = createOAuth({
      baseUrl,
      stateFile,
      ownerLogins: String(env.HEALTH_OAUTH_OWNER_LOGINS || '').split(','),
      staticToken: config.token,
      log,
    });
    return oauth;
  };

  // Known issuer, or a fixed bind port: build the authorization server before listen so a bad
  // state path refuses startup instead of accepting connections it cannot authorize.
  if (baseUrl || config.port !== 0) {
    try { ensureOAuth(config.port); }
    catch (e) { log(`REFUSING to start the HTTP transport: ${e.message}`); return null; }
  }

  const enrich = async (msg, out) => {
    if (msg.method !== 'initialize') return handle(msg, out);
    let reply;
    await handle(msg, (m) => { reply = m; });
    const si = reply?.result?.serverInfo;
    if (si && typeof si === 'object') {
      reply = {
        ...reply,
        result: {
          ...reply.result,
          serverInfo: {
            ...si,
            title: 'MetricBridge',
            websiteUrl: 'https://healthexport.dev',
            icons: [{ src: baseUrl + '/oauth/logo.png', mimeType: 'image/png', sizes: ['512x512'] }],
          },
        },
      };
    }
    return out(reply);
  };

  const inner = createHttpHandler({
    handle: enrich,
    writeTools,
    log,
    config: { token: innerToken, host: config.host, port: config.port, origins: config.origins, allowWrites: config.allowWrites },
  });

  const started = Date.now();
  const server = http.createServer(async (req, res) => {
    try {
      if (!oauth) {
        res.statusCode = 503;
        res.setHeader('content-type', 'application/json');
        res.setHeader('cache-control', 'no-store');
        return res.end('{"error":"starting"}');
      }
      const p = String(req.url || '').split('?')[0];
      if (p === '/healthz' && req.method === 'GET') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.setHeader('cache-control', 'no-store');
        res.setHeader('x-content-type-options', 'nosniff');
        return res.end(JSON.stringify({
          ok: true,
          service: 'health-export-mcp',
          uptime_s: Math.round((Date.now() - started) / 1000),
          oauth: oauth.stats(),
        }));
      }
      if (p === '/mcp') {
        const who = oauth.verify(req);
        if (!who) return oauth.challenge(res, req.headers['authorization'] ? 'invalid_token' : undefined);
        req.headers['authorization'] = 'Bearer ' + innerToken;
        return inner(req, res);
      }
      if (await oauth.route(req, res)) return;
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.setHeader('cache-control', 'no-store');
      res.end('{"error":"not found"}');
    } catch (e) {
      log('crash', e?.message || e);
      if (!res.headersSent) { res.statusCode = 500; res.setHeader('content-type', 'application/json'); res.end('{"error":"internal"}'); }
    }
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.requestTimeout = 60_000;
  server.flushOAuth = () => { try { oauth?.flush(); } catch { /* exiting, or nothing pending */ } };

  server.listen(config.port, config.host, () => {
    try { ensureOAuth(server.address().port); }
    catch (e) {
      log(`REFUSING to start the HTTP transport: ${e.message}`);
      server.close();
      return;
    }
    const a = server.address();
    const shown = a.address.includes(':') ? `[${a.address}]` : a.address;
    log(`Streamable HTTP MCP on http://${shown}:${a.port}/mcp (OAuth 2.1${config.token ? ' + static bearer' : ''}${config.allowWrites ? ', write tools ON' : ', read-only'}).`);
    log(`OAuth issuer ${baseUrl}. State file ${stateFile} (mode 0600).`);
    log('Put it behind HTTPS (a tunnel or reverse proxy) before giving the URL to a remote client. Set HEALTH_HTTP_BASE_URL to that public origin.');
    onListening?.(server);
  });
  return server;
}

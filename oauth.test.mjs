// oauth.test.mjs - Comprehensive automated test suite for MetricBridge OAuth 2.1 P0+P1 hardening.
// Zero external dependencies; uses Node built-in node:test + node:assert/strict (Node 18+ compatible).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOAuth, REFRESH_FAMILY_MAX_S } from './oauth.mjs';

test('P1: default absolute refresh-family cap is 90 days', () => {
  assert.equal(REFRESH_FAMILY_MAX_S, 90 * 24 * 3600);
});

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const shaHex = (s) => sha256(s).toString('hex');

function makePkce() {
  const verifier = b64u(crypto.randomBytes(48));
  const challenge = b64u(sha256(verifier));
  return { verifier, challenge };
}

async function startHarness(opts = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-oauth-test-'));
  const stateFile = path.join(tmpDir, 'oauth-state.json');
  if (opts.seedState) {
    fs.writeFileSync(stateFile, JSON.stringify(opts.seedState), { mode: 0o600 });
  }
  let server;
  let baseUrl = '';
  let oauth;
  server = http.createServer(async (req, res) => {
    const p = String(req.url || '').split('?')[0];
    if (p === '/mcp') {
      const who = oauth.verify(req);
      if (!who) return oauth.challenge(res, req.headers['authorization'] ? 'invalid_token' : undefined);
      if (req.headers['x-require-scope']) return oauth.insufficientScope(res, String(req.headers['x-require-scope']));
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ ok: true, who }));
    }
    if (await oauth.route(req, res)) return;
    res.statusCode = 404;
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = 'http://127.0.0.1:' + port;
  oauth = createOAuth({
    baseUrl,
    stateFile,
    ownerLogins: ['owner@example'],
    staticToken: 's'.repeat(40),
    rateLimits: opts.rateLimits || {
      register: { max: 1000, windowMs: 60_000 },
      token: { max: 1000, windowMs: 60_000 },
      authorize: { max: 1000, windowMs: 60_000 },
      revoke: { max: 1000, windowMs: 60_000 },
    },
    maxClients: opts.maxClients,
    idleClientMs: opts.idleClientMs,
    refreshFamilyMaxS: opts.refreshFamilyMaxS,
    nowFn: opts.nowFn,
  });

  async function req(method, urlPath, { headers = {}, body } = {}) {
    const res = await fetch(baseUrl + urlPath, {
      method,
      headers,
      body,
      redirect: 'manual',
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, json };
  }

  async function registerClient(overrides = {}) {
    const payload = {
      client_name: 'Test Client',
      redirect_uris: ['https://client.example/cb'],
      token_endpoint_auth_method: 'none',
      ...overrides,
    };
    const r = await req('POST', '/oauth/register', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(r.status, 201, 'register failed: ' + r.text);
    return r.json;
  }

  async function authorizeAndGetCode(client, { redirect_uri, resource, scope = 'health:read', state = 'st1', pkce = makePkce() } = {}) {
    const ruri = redirect_uri || client.redirect_uris[0];
    const qs = new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: ruri,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      scope,
      state,
    });
    if (resource !== undefined) qs.set('resource', resource);
    const getRes = await req('GET', '/oauth/authorize?' + qs.toString(), {
      headers: { 'tailscale-user-login': 'owner@example' },
    });
    assert.equal(getRes.status, 200, 'authorize GET failed: ' + getRes.text);
    const m = /name="ticket" value="([^"]+)"/.exec(getRes.text);
    assert.ok(m, 'missing CSRF ticket in consent HTML');
    const postRes = await req('POST', '/oauth/authorize', {
      headers: {
        'tailscale-user-login': 'owner@example',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ ticket: m[1], decision: 'approve' }).toString(),
    });
    assert.equal(postRes.status, 302, 'authorize POST expected 302');
    const loc = new URL(postRes.headers.get('location'));
    const code = loc.searchParams.get('code');
    assert.ok(code, 'missing code in redirect: ' + loc.toString());
    return { code, pkce, redirect_uri: ruri, getRes, postRes };
  }

  async function exchangeCode(client, { code, verifier, redirect_uri, resource, headers = {} }) {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
    });
    if (redirect_uri !== undefined) form.set('redirect_uri', redirect_uri);
    if (resource !== undefined) form.set('resource', resource);
    if (!headers.authorization && client.token_endpoint_auth_method !== 'client_secret_basic') {
      form.set('client_id', client.client_id);
      if (client.token_endpoint_auth_method === 'client_secret_post' && client.client_secret) {
        form.set('client_secret', client.client_secret);
      }
    }
    if (!headers.authorization && client.token_endpoint_auth_method === 'client_secret_basic') {
      const cred = Buffer.from(encodeURIComponent(client.client_id) + ':' + encodeURIComponent(client.client_secret)).toString('base64');
      headers = { ...headers, authorization: 'Basic ' + cred };
    }
    return req('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: form.toString(),
    });
  }

  const close = async () => {
    oauth.flush();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { baseUrl, stateFile, oauth, req, registerClient, authorizeAndGetCode, exchangeCode, close };
}

// ---- 1. RFC 8707 Resource Binding ----
test('P0-1: RFC 8707 resource mismatch rejected with invalid_target on authorize, code exchange, and refresh', async () => {
  const h = await startHarness();
  try {
    const client = await h.registerClient();
    const pkce = makePkce();

    // 1a. Mismatch on /oauth/authorize -> 302 with error=invalid_target
    const qs = new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: client.redirect_uris[0],
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      resource: 'https://evil.example/mcp',
      state: 's1',
    });
    const rAuth = await h.req('GET', '/oauth/authorize?' + qs.toString(), {
      headers: { 'tailscale-user-login': 'owner@example' },
    });
    assert.equal(rAuth.status, 302);
    const loc = new URL(rAuth.headers.get('location'));
    assert.equal(loc.searchParams.get('error'), 'invalid_target');

    // 1b. Mismatch on /oauth/token authorization_code -> 400 invalid_target
    const flow1 = await h.authorizeAndGetCode(client, { resource: h.baseUrl + '/mcp' });
    const badEx = await h.exchangeCode(client, {
      code: flow1.code,
      verifier: flow1.pkce.verifier,
      redirect_uri: flow1.redirect_uri,
      resource: 'https://other.example/mcp',
    });
    assert.equal(badEx.status, 400);
    assert.equal(badEx.json.error, 'invalid_target');

    // 1c. Valid exchange -> valid /mcp -> mismatch on refresh_token -> 400 invalid_target
    const flow2 = await h.authorizeAndGetCode(client);
    const goodEx = await h.exchangeCode(client, {
      code: flow2.code,
      verifier: flow2.pkce.verifier,
      redirect_uri: flow2.redirect_uri,
    });
    assert.equal(goodEx.status, 200);
    const mcpOk = await h.req('GET', '/mcp', { headers: { authorization: 'Bearer ' + goodEx.json.access_token } });
    assert.equal(mcpOk.status, 200);
    assert.equal(mcpOk.json.who.resource, h.baseUrl + '/mcp');

    const badRef = await h.req('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: client.client_id,
        refresh_token: goodEx.json.refresh_token,
        resource: 'https://wrong-audience.example/mcp',
      }).toString(),
    });
    assert.equal(badRef.status, 400);
    assert.equal(badRef.json.error, 'invalid_target');

    // 1d. Compatibility: refresh with resource = canonical /mcp or the bare base URL still works
    const okRef = await h.req('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: goodEx.json.refresh_token, resource: h.baseUrl + '/mcp' }).toString(),
    });
    assert.equal(okRef.status, 200, okRef.text);
    const okRef2 = await h.req('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: okRef.json.refresh_token, resource: h.baseUrl }).toString(),
    });
    assert.equal(okRef2.status, 200, okRef2.text);

    // 1e. Access token bound to another audience is rejected by /mcp verification (401)
    const other = createOAuth({ baseUrl: 'http://other-audience.invalid', stateFile: path.join(os.tmpdir(), 'mb-other-' + process.pid + '.json'), ownerLogins: [] });
    assert.equal(other.verify({ headers: { authorization: 'Bearer ' + okRef2.json.access_token } }), null);
    fs.rmSync(path.join(os.tmpdir(), 'mb-other-' + process.pid + '.json'), { force: true });
  } finally {
    await h.close();
  }
});

// ---- 2. Access-token family revocation on refresh reuse + code replay ----
test('P0-2a: Refresh token reuse immediately invalidates live access tokens and whole family', async () => {
  const h = await startHarness();
  try {
    const client = await h.registerClient();
    const flow = await h.authorizeAndGetCode(client);
    const t1 = (await h.exchangeCode(client, { code: flow.code, verifier: flow.pkce.verifier, redirect_uri: flow.redirect_uri })).json;

    // Rotate refresh token -> t2
    const r2 = await h.req('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: t1.refresh_token }).toString(),
    });
    assert.equal(r2.status, 200);
    const t2 = r2.json;

    // Both t1 and t2 access tokens work right now
    assert.equal((await h.req('GET', '/mcp', { headers: { authorization: 'Bearer ' + t2.access_token } })).status, 200);

    // Replay OLD refresh token t1 -> must revoke entire family (including t2.refresh_token AND live access tokens!)
    const replay = await h.req('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: t1.refresh_token }).toString(),
    });
    assert.equal(replay.status, 400);
    assert.equal(replay.json.error, 'invalid_grant');

    // Live access tokens must now return 401!
    assert.equal((await h.req('GET', '/mcp', { headers: { authorization: 'Bearer ' + t2.access_token } })).status, 401);
    assert.equal((await h.req('GET', '/mcp', { headers: { authorization: 'Bearer ' + t1.access_token } })).status, 401);

    // t2.refresh_token must also be revoked!
    const r3 = await h.req('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: t2.refresh_token }).toString(),
    });
    assert.equal(r3.status, 400);
    assert.equal(r3.json.error, 'invalid_grant');
  } finally {
    await h.close();
  }
});

test('P0-2b: Authorization code replay revokes issued refresh and live access tokens', async () => {
  const h = await startHarness();
  try {
    const client = await h.registerClient();
    const flow = await h.authorizeAndGetCode(client);
    const t1 = (await h.exchangeCode(client, { code: flow.code, verifier: flow.pkce.verifier, redirect_uri: flow.redirect_uri })).json;
    assert.equal((await h.req('GET', '/mcp', { headers: { authorization: 'Bearer ' + t1.access_token } })).status, 200);

    // Replay the already-used authorization code
    const replay = await h.exchangeCode(client, { code: flow.code, verifier: flow.pkce.verifier, redirect_uri: flow.redirect_uri });
    assert.equal(replay.status, 400);
    assert.equal(replay.json.error, 'invalid_grant');

    // Issued access token must be dead (401)
    assert.equal((await h.req('GET', '/mcp', { headers: { authorization: 'Bearer ' + t1.access_token } })).status, 401);

    // Issued refresh token must be dead (400 invalid_grant)
    const refAfter = await h.req('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: t1.refresh_token }).toString(),
    });
    assert.equal(refAfter.status, 400);
    assert.equal(refAfter.json.error, 'invalid_grant');
  } finally {
    await h.close();
  }
});

// ---- 3. RFC 7009 Token Revocation ----
test('P0-3: POST /oauth/revoke revokes family (refresh + access) and returns 200 on unknown token', async () => {
  const h = await startHarness();
  try {
    const client = await h.registerClient();
    const flow = await h.authorizeAndGetCode(client);
    const t1 = (await h.exchangeCode(client, { code: flow.code, verifier: flow.pkce.verifier, redirect_uri: flow.redirect_uri })).json;
    assert.equal((await h.req('GET', '/mcp', { headers: { authorization: 'Bearer ' + t1.access_token } })).status, 200);

    // Revoke via refresh token
    const rev = await h.req('POST', '/oauth/revoke', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: client.client_id, token: t1.refresh_token, token_type_hint: 'refresh_token' }).toString(),
    });
    assert.equal(rev.status, 200);
    assert.equal(rev.headers.get('cache-control'), 'no-store');
    assert.equal(rev.headers.get('pragma'), 'no-cache');

    // Both access token and refresh token must be invalidated
    assert.equal((await h.req('GET', '/mcp', { headers: { authorization: 'Bearer ' + t1.access_token } })).status, 401);
    const refAfter = await h.req('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: t1.refresh_token }).toString(),
    });
    assert.equal(refAfter.status, 400);

    // Unknown / already-revoked token STILL returns 200 OK per RFC 7009 §2.2
    const revUnknown = await h.req('POST', '/oauth/revoke', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: client.client_id, token: 'does-not-exist-at-all' }).toString(),
    });
    assert.equal(revUnknown.status, 200);

    // Cross-client revocation must NOT revoke another client's token, still returns 200
    const client2 = await h.registerClient();
    const flow2 = await h.authorizeAndGetCode(client2);
    const t2 = (await h.exchangeCode(client2, { code: flow2.code, verifier: flow2.pkce.verifier, redirect_uri: flow2.redirect_uri })).json;
    const crossRev = await h.req('POST', '/oauth/revoke', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: client.client_id, token: t2.access_token }).toString(),
    });
    assert.equal(crossRev.status, 200);
    assert.equal((await h.req('GET', '/mcp', { headers: { authorization: 'Bearer ' + t2.access_token } })).status, 200);
  } finally {
    await h.close();
  }
});

// ---- 4. Rate Limiting, DCR Caps, & Idle Client Eviction ----
test('P0-4a: Per-IP rate limiting returns 429 with Retry-After', async () => {
  const h = await startHarness({
    rateLimits: {
      register: { max: 2, windowMs: 60_000 },
      token: { max: 2, windowMs: 60_000 },
      authorize: { max: 2, windowMs: 60_000 },
      revoke: { max: 2, windowMs: 60_000 },
    },
  });
  try {
    await h.registerClient();
    await h.registerClient();
    const r3 = await h.req('POST', '/oauth/register', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: '3rd', redirect_uris: ['https://c.example/cb'] }),
    });
    assert.equal(r3.status, 429);
    assert.ok(Number(r3.headers.get('retry-after')) >= 1, 'Retry-After header missing or invalid');
  } finally {
    await h.close();
  }
});

test('P0-4b: DCR caps (redirect_uris > 10, uri > 2048, state > 512) and idle client eviction', async () => {
  let fakeNow = Date.now();
  const h = await startHarness({
    maxClients: 2,
    idleClientMs: 1000,
    nowFn: () => fakeNow,
  });
  try {
    // > 10 redirect_uris rejected
    const tooMany = await h.req('POST', '/oauth/register', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'TooMany',
        redirect_uris: Array.from({ length: 11 }, (_, i) => 'https://c.example/cb' + i),
      }),
    });
    assert.equal(tooMany.status, 400);
    assert.equal(tooMany.json.error, 'invalid_redirect_uri');

    // URI > 2048 chars rejected
    const tooLong = await h.req('POST', '/oauth/register', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'TooLong',
        redirect_uris: ['https://c.example/' + 'a'.repeat(2050)],
      }),
    });
    assert.equal(tooLong.status, 400);

    // Fill maxClients=2: c1 idle, c2 has active refresh token
    const c1 = await h.registerClient({ client_name: 'Idle1' });
    const c2 = await h.registerClient({ client_name: 'Active2' });
    const flow2 = await h.authorizeAndGetCode(c2);
    await h.exchangeCode(c2, { code: flow2.code, verifier: flow2.pkce.verifier, redirect_uri: flow2.redirect_uri });

    // State > 512 chars rejected on authorize
    const pkce = makePkce();
    const bigState = await h.req('GET', '/oauth/authorize?' + new URLSearchParams({
      response_type: 'code',
      client_id: c2.client_id,
      redirect_uri: c2.redirect_uris[0],
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      state: 'x'.repeat(513),
    }).toString(), { headers: { 'tailscale-user-login': 'owner@example' } });
    assert.equal(bigState.status, 302);
    assert.equal(new URL(bigState.headers.get('location')).searchParams.get('error'), 'invalid_request');

    // Advance time past idleClientMs (1000ms) -> registering c3 should evict c1 (idle, no refresh) and succeed!
    fakeNow += 5000;
    const c3 = await h.registerClient({ client_name: 'New3' });
    assert.ok(c3.client_id);
    assert.equal(h.oauth.stats().clients, 2);
  } finally {
    await h.close();
  }
});

// ---- 5. Hardened Client Authentication ----
test('P0-5: Hardened client auth (malformed %, colon in secret, dual auth, wrong method, WWW-Authenticate)', async () => {
  const h = await startHarness();
  try {
    const basicClient = await h.registerClient({ token_endpoint_auth_method: 'client_secret_basic' });
    const postClient = await h.registerClient({ token_endpoint_auth_method: 'client_secret_post' });
    const pubClient = await h.registerClient({ token_endpoint_auth_method: 'none' });

    // 5a. Malformed percent-encoding in Basic header -> 401 invalid_client (NEVER 500) + WWW-Authenticate
    const badPct = await h.req('POST', '/oauth/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: 'Basic ' + Buffer.from(basicClient.client_id + ':%E0%A4%A').toString('base64'),
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'x' }).toString(),
    });
    assert.equal(badPct.status, 401);
    assert.equal(badPct.json.error, 'invalid_client');
    assert.equal(badPct.headers.get('www-authenticate'), 'Basic realm="MetricBridge"');

    // 5b. Secret containing ':' works when parsed via indexOf(':')
    // Seed a client whose secret literally contains ':'
    const colonSecret = 'part1:part2:part3';
    const h2 = await startHarness({
      seedState: {
        clients: {
          mbc_colon: {
            client_id: 'mbc_colon',
            client_name: 'Colon Secret Client',
            redirect_uris: ['https://colon.example/cb'],
            token_endpoint_auth_method: 'client_secret_basic',
            secret_hash: shaHex(colonSecret),
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            scope: 'health:read',
            client_id_issued_at: Math.floor(Date.now() / 1000),
          },
        },
        refresh: {},
      },
    });
    try {
      const flowC = await h2.authorizeAndGetCode({ client_id: 'mbc_colon', redirect_uris: ['https://colon.example/cb'] });
      const resC = await h2.req('POST', '/oauth/token', {
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: 'Basic ' + Buffer.from('mbc_colon:' + colonSecret).toString('base64'),
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: flowC.code,
          code_verifier: flowC.pkce.verifier,
          redirect_uri: flowC.redirect_uri,
        }).toString(),
      });
      assert.equal(resC.status, 200, 'Basic secret with colon should succeed: ' + resC.text);
    } finally {
      await h2.close();
    }

    // 5c. Dual auth (BOTH Basic header AND body client_secret) rejected with 401
    const dual = await h.req('POST', '/oauth/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: 'Basic ' + Buffer.from(basicClient.client_id + ':' + basicClient.client_secret).toString('base64'),
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'x',
        client_id: basicClient.client_id,
        client_secret: basicClient.client_secret,
      }).toString(),
    });
    assert.equal(dual.status, 401);
    assert.equal(dual.json.error, 'invalid_client');

    // 5d. Wrong auth method rejected: basicClient using client_secret_post -> 401 + WWW-Authenticate
    const wrong1 = await h.req('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'x',
        client_id: basicClient.client_id,
        client_secret: basicClient.client_secret,
      }).toString(),
    });
    assert.equal(wrong1.status, 401);
    assert.equal(wrong1.headers.get('www-authenticate'), 'Basic realm="MetricBridge"');

    // postClient using Basic -> 401
    const wrong2 = await h.req('POST', '/oauth/token', {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: 'Basic ' + Buffer.from(postClient.client_id + ':' + postClient.client_secret).toString('base64'),
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'x' }).toString(),
    });
    assert.equal(wrong2.status, 401);

    // pubClient supplying a secret -> 401
    const wrong3 = await h.req('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'x',
        client_id: pubClient.client_id,
        client_secret: 'unexpected',
      }).toString(),
    });
    assert.equal(wrong3.status, 401);
  } finally {
    await h.close();
  }
});

// ---- 6. Strict redirect_uri on token exchange ----
test('P0-6: Missing or mismatched redirect_uri on token exchange is rejected', async () => {
  const h = await startHarness();
  try {
    const client = await h.registerClient();
    const flow = await h.authorizeAndGetCode(client);
    // Omit redirect_uri on token exchange
    const missing = await h.exchangeCode(client, {
      code: flow.code,
      verifier: flow.pkce.verifier,
      redirect_uri: undefined,
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error, 'invalid_grant');

    // Mismatched redirect_uri also rejected
    const flowB = await h.authorizeAndGetCode(client);
    const mism = await h.exchangeCode(client, { code: flowB.code, verifier: flowB.pkce.verifier, redirect_uri: 'https://client.example/other' });
    assert.equal(mism.status, 400);
    assert.equal(mism.json.error, 'invalid_grant');
  } finally {
    await h.close();
  }
});

// ---- 7. P1: Security headers, metadata, consent anti-phishing, scope parsing, 90-day cap, insufficient_scope, legacy state compat ----
test('P1: Security headers, metadata, consent anti-phishing, scope whitespace, 90-day cap, 403 helper, legacy state compat', async () => {
  let fakeNow = Date.now();
  const legacyRt = 'legacy_refresh_token_for_existing_session';
  const h = await startHarness({
    refreshFamilyMaxS: 10, // 10 seconds for fast test
    nowFn: () => fakeNow,
    seedState: {
      clients: {
        mbc_legacy: {
          client_id: 'mbc_legacy',
          client_name: 'Cursor',
          redirect_uris: ['cursor://anysphere.cursor-retrieval/oauth/callback'],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          scope: 'health:read',
          client_id_issued_at: Math.floor(fakeNow / 1000) - 3600,
        },
      },
      refresh: {
        [shaHex(legacyRt)]: {
          client_id: 'mbc_legacy',
          scope: 'health:read',
          family: 'legacy_fam_1',
          exp: fakeNow + 30 * 24 * 3600 * 1000,
        },
      },
    },
  });
  try {
    // 7a. Metadata completeness + security headers + CORS
    const prmRes = await h.req('GET', '/.well-known/oauth-protected-resource');
    assert.equal(prmRes.status, 200);
    assert.equal(prmRes.headers.get('pragma'), 'no-cache');
    assert.equal(prmRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(prmRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(prmRes.json.resource_policy_uri, 'https://healthexport.dev/privacy');
    assert.equal(prmRes.json.resource_tos_uri, 'https://healthexport.dev/terms');
    assert.equal(prmRes.json.logo_uri, h.baseUrl + '/oauth/logo.png');

    const asmRes = await h.req('GET', '/.well-known/oauth-authorization-server');
    assert.equal(asmRes.status, 200);
    assert.equal(asmRes.headers.get('pragma'), 'no-cache');
    assert.equal(asmRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(asmRes.json.revocation_endpoint, h.baseUrl + '/oauth/revoke');
    assert.deepEqual(asmRes.json.revocation_endpoint_auth_methods_supported, ['none', 'client_secret_post', 'client_secret_basic']);
    assert.equal(asmRes.json.service_documentation, 'https://healthexport.dev/mcp');

    // 7b. HTML security headers + consent anti-phishing + custom app scheme + whitespace scope parsing
    const flow = await h.authorizeAndGetCode(
      { client_id: 'mbc_legacy', redirect_uris: ['cursor://anysphere.cursor-retrieval/oauth/callback'] },
      { scope: '  health:read   health:read  ' }
    );
    assert.equal(flow.getRes.headers.get('pragma'), 'no-cache');
    assert.equal(flow.getRes.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(flow.getRes.headers.get('content-security-policy').includes("base-uri 'none'"));
    assert.ok(flow.getRes.text.includes('Unverified app (dynamic registration)'));
    assert.ok(flow.getRes.text.includes('Only approve if you just started this connection.'));
    assert.ok(flow.getRes.text.includes('cursor://anysphere.cursor-retrieval'));

    // 7c. Legacy persisted refresh token (no resource / no family_created_at) rotates seamlessly!
    const legRot = await h.req('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'mbc_legacy',
        refresh_token: legacyRt,
      }).toString(),
    });
    assert.equal(legRot.status, 200, 'legacy refresh token must continue working: ' + legRot.text);

    // 7d. 403 insufficient_scope helper
    const scopeRes = await h.req('GET', '/mcp', {
      headers: {
        authorization: 'Bearer ' + legRot.json.access_token,
        'x-require-scope': 'health:write',
      },
    });
    assert.equal(scopeRes.status, 403);
    assert.ok(scopeRes.headers.get('www-authenticate').includes('error="insufficient_scope"'));
    assert.ok(scopeRes.headers.get('www-authenticate').includes('scope="health:write"'));

    // 7e. 90-day (here 10s) absolute family cap enforced on next refresh
    fakeNow += 11_000;
    const capRes = await h.req('POST', '/oauth/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'mbc_legacy',
        refresh_token: legRot.json.refresh_token,
      }).toString(),
    });
    assert.equal(capRes.status, 400);
    assert.equal(capRes.json.error, 'invalid_grant');
    assert.match(capRes.json.error_description, /maximum lifetime/i);
  } finally {
    await h.close();
  }
});

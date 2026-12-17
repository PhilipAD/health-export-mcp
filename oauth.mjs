// oauth.mjs - OAuth 2.1 authorization server + protected-resource gate for the MetricBridge MCP endpoint.
// Zero dependencies. Implements: RFC 9728 (protected resource metadata), RFC 8414 (AS metadata),
// RFC 7591 (dynamic client registration), RFC 7009 (token revocation), RFC 8707 (resource binding),
// OAuth 2.1 authorization code + PKCE S256 (no plain), refresh-token rotation with family revocation
// on reuse or auth-code replay, 90-day absolute family cap, per-IP rate limiting, and static bearer token.
// Access tokens are opaque 256-bit randoms held in memory keyed by SHA-256, so verification is a
// single Map lookup (microseconds). Clients and refresh-token hashes persist in a 0600 state file.
// Owner consent = one tap, gated on the Tailscale identity headers that tailscaled injects when it proxies a
// request from a device on the tailnet (Tailscale-User-Login). Funnel (public internet) requests carry
// Tailscale-Funnel-Request and never an identity, so a stranger can only ask; the owner approves on his device.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const now = () => Date.now();
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const rand = (n = 32) => b64u(crypto.randomBytes(n));
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const shaHex = (s) => sha(s).toString('hex');
const eq = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 24 * 3600;
export const REFRESH_FAMILY_MAX_S = 90 * 24 * 3600;
const CODE_TTL_MS = 120_000;
const USED_CODE_TTL_MS = 15 * 60_000;
const IDLE_CLIENT_MS = 30 * 24 * 3600 * 1000;
const MAX_CLIENTS = 200;
const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LEN = 2048;
const MAX_STATE_LEN = 512;
const SCOPE = 'health:read';

// Official MetricBridge app icon (the "spark heart"), 512x512 PNG. Served at /oauth/logo.png.
const LOGO_PNG = fs.readFileSync(new URL('./logo-512.png', import.meta.url));
const LOGO_ETAG = '"' + crypto.createHash('sha256').update(LOGO_PNG).digest('hex').slice(0, 16) + '"';

// Cross-origin access for the two public asset/metadata surfaces a browser connector fetches.
// The MCP endpoint itself stays origin-gated (pkg/httpmcp.mjs refuses any Origin it does not list).
const CORS = { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' };
const BRAND = '<header class="brand"><img src="/oauth/logo.png" width="56" height="56" alt="MetricBridge logo"><div class="wm"><div class="word">Metric<span>Bridge</span></div><div class="sub">Apple Health &#183; Read-only</div></div></header>';

export function createOAuth({
  baseUrl,
  stateFile,
  ownerLogins = [],
  staticToken = '',
  log = () => {},
  rateLimits = {},
  maxClients = MAX_CLIENTS,
  idleClientMs = IDLE_CLIENT_MS,
  refreshFamilyMaxS = REFRESH_FAMILY_MAX_S,
  nowFn = now,
}) {
  baseUrl = baseUrl.replace(/\/+$/, '');
  const resource = baseUrl + '/mcp';
  const refreshFamilyMaxMs = refreshFamilyMaxS * 1000;

  // ---- structured JSON audit log (stderr; never includes tokens, secrets, codes or verifiers) ----
  const audit = (event, fields = {}) => {
    try {
      process.stderr.write(JSON.stringify({ ts: new Date(nowFn()).toISOString(), component: 'metricbridge-oauth', event, ...fields }) + '\n');
    } catch {}
  };

  // ---- persistent state (clients + refresh token hashes) ----
  fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  let state = { clients: {}, refresh: {} };
  try { state = { clients: {}, refresh: {}, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch {}
  let saveTimer = null;
  const writeStateNow = () => {
    const tmp = stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  };
  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      writeStateNow();
    }, 50);
  };
  const flush = () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      writeStateNow();
    }
  };

  // ---- per-IP sliding-window rate limiter ----
  const limits = {
    register: { max: 10, windowMs: 15 * 60_000 },
    token: { max: 60, windowMs: 60_000 },
    authorize: { max: 30, windowMs: 60_000 },
    revoke: { max: 30, windowMs: 60_000 },
    ...rateLimits,
  };
  const rl = new Map(); // "bucket:ip" -> number[]
  const clientIp = (req) => {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
    return req.socket?.remoteAddress || 'unknown';
  };
  function checkRateLimit(bucket, req, res) {
    const cfg = limits[bucket];
    if (!cfg || !cfg.max) return true;
    const ip = clientIp(req);
    const key = bucket + ':' + ip;
    const t = nowFn();
    const cutoff = t - cfg.windowMs;
    let arr = rl.get(key);
    if (!arr) { arr = []; rl.set(key, arr); }
    while (arr.length && arr[0] <= cutoff) arr.shift();
    if (arr.length >= cfg.max) {
      const retryAfter = Math.max(1, Math.ceil((arr[0] + cfg.windowMs - t) / 1000));
      audit('rate_limit_exceeded', { bucket, ip, outcome: 'rejected', retry_after_s: retryAfter });
      json(res, 429, { error: 'temporarily_unavailable', error_description: 'rate limit exceeded' }, { 'retry-after': String(retryAfter) });
      return false;
    }
    arr.push(t);
    return true;
  }

  // ---- owner identity (Tailscale Serve/Funnel identity headers) ----
  const owners = new Set(ownerLogins.map((x) => String(x).trim().toLowerCase()).filter(Boolean));
  if (!owners.size) log('WARNING: MB_OWNER_LOGINS is empty; nobody can approve a connection');
  function identity(req) {
    const h = req.headers;
    if (h['tailscale-funnel-request'] !== undefined) return { route: 'funnel', owner: false };
    const login = String(h['tailscale-user-login'] || '').trim().toLowerCase();
    if (!login) return { route: 'direct', owner: false };
    return { route: 'tailnet', login, owner: owners.has(login) };
  }
  const tickets = new Map();    // one-time CSRF tickets: id -> { kind, login, params?, aid?, exp }
  const pending = new Map();    // approveId -> { waitId, params, match, status, code?, exp }
  const waits = new Map();      // waitId -> approveId
  const TICKET_TTL_MS = 5 * 60_000, PENDING_TTL_MS = 5 * 60_000, MAX_PENDING = 50;

  const access = new Map();     // sha256hex(token) -> { client_id, scope, resource, family, exp }
  const codes = new Map();      // code -> { client_id, redirect_uri, challenge, scope, resource, exp }
  const usedCodes = new Map();  // sha256hex(code) -> { family, client_id, exp }

  setInterval(() => {
    const t = nowFn();
    for (const [k, v] of access) if (v.exp < t) access.delete(k);
    for (const [k, v] of codes) if (v.exp < t) codes.delete(k);
    for (const [k, v] of usedCodes) if (v.exp < t) usedCodes.delete(k);
    for (const [k, v] of tickets) if (v.exp < t) tickets.delete(k);
    for (const [k, v] of pending) if (v.exp < t - 60_000) { pending.delete(k); waits.delete(v.waitId); }
    for (const [k, arr] of rl) {
      const bucket = k.split(':')[0];
      const w = limits[bucket]?.windowMs || 60_000;
      const cutoff = t - w;
      while (arr.length && arr[0] <= cutoff) arr.shift();
      if (!arr.length) rl.delete(k);
    }
    let dirty = false;
    for (const [k, v] of Object.entries(state.refresh)) if (v.exp < t) { delete state.refresh[k]; dirty = true; }
    if (dirty) save();
  }, 60_000).unref();

  // ---- helpers ----
  const json = (res, code, obj, headers = {}) => {
    res.statusCode = code;
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('pragma', 'no-cache');
    res.setHeader('x-content-type-options', 'nosniff');
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.end(JSON.stringify(obj));
  };
  const oerr = (res, code, error, desc, headers = {}) => json(res, code, { error, error_description: desc }, headers);
  const readBody = (req, max = 64 * 1024) => new Promise((resolve, reject) => {
    let b = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { b += c; if (b.length > max) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => resolve(b));
    req.on('error', reject);
  });
  const parseBody = async (req) => {
    const raw = await readBody(req);
    const ct = String(req.headers['content-type'] || '');
    if (/json/i.test(ct)) { try { return JSON.parse(raw || '{}'); } catch { return null; } }
    return Object.fromEntries(new URLSearchParams(raw));
  };
  const validRedirect = (u) => {
    if (typeof u !== 'string' || u.length === 0 || u.length > MAX_REDIRECT_URI_LEN) return false;
    try {
      const x = new URL(u);
      if (x.hash) return false;
      if (x.protocol === 'https:') return true;
      if (x.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname)) return true;
      // private-use / app schemes (RFC 8252), e.g. cursor://, com.example.app: ; never script-capable schemes
      return /^[a-z][a-z0-9+.-]*:$/i.test(x.protocol) && !['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'http:', 'ws:', 'wss:', 'ftp:'].includes(x.protocol.toLowerCase());
    } catch { return false; }
  };
  // RFC 8707 resource canonicalization: returns canonical resource URL or null if mismatched
  const normResource = (r) => {
    if (r === undefined || r === null || r === '') return resource;
    const s = String(r).replace(/\/+$/, '');
    if (s === resource || s === baseUrl) return resource;
    return null;
  };
  const touchClient = (id, persist = false) => {
    const c = state.clients[id];
    if (!c) return;
    const t = nowFn();
    const prev = c.last_used_at || 0;
    c.last_used_at = t;
    if (persist || t - prev > 60_000) save();
  };
  const evictIdleClients = () => {
    const t = nowFn();
    const activeClients = new Set();
    for (const r of Object.values(state.refresh)) {
      if (r.exp >= t) activeClients.add(r.client_id);
    }
    let evicted = 0;
    for (const [id, c] of Object.entries(state.clients)) {
      if (activeClients.has(id)) continue;
      const lastUsed = c.last_used_at || (c.client_id_issued_at ? c.client_id_issued_at * 1000 : 0);
      if (t - lastUsed > idleClientMs) {
        delete state.clients[id];
        evicted++;
      }
    }
    if (evicted > 0) {
      save();
      audit('clients_evicted', { count: evicted, outcome: 'ok' });
    }
    return evicted;
  };

  function revokeFamily(family, reason, meta = {}) {
    if (!family) return { refreshRevoked: 0, accessRevoked: 0 };
    let refreshRevoked = 0, accessRevoked = 0;
    for (const [k, v] of Object.entries(state.refresh)) {
      if (v.family === family) { delete state.refresh[k]; refreshRevoked++; }
    }
    for (const [k, v] of access) {
      if (v.family === family) { access.delete(k); accessRevoked++; }
    }
    if (refreshRevoked > 0) save();
    audit('token_family_revoked', { reason, refresh_revoked: refreshRevoked, access_revoked: accessRevoked, outcome: 'revoked', ...meta });
    return { refreshRevoked, accessRevoked };
  }

  function issueTokens(client_id, scope, family = rand(12), boundResource = resource, familyCreatedAt = nowFn()) {
    const t = nowFn();
    const at = rand(32), rt = rand(32);
    const maxFamilyExp = familyCreatedAt + refreshFamilyMaxMs;
    const rtExp = Math.min(t + REFRESH_TTL_S * 1000, maxFamilyExp);
    const atExp = Math.min(t + ACCESS_TTL_S * 1000, maxFamilyExp);
    const expiresIn = Math.max(1, Math.floor((atExp - t) / 1000));
    access.set(shaHex(at), { client_id, scope, resource: boundResource, family, exp: atExp });
    state.refresh[shaHex(rt)] = { client_id, scope, resource: boundResource, family, family_created_at: familyCreatedAt, exp: rtExp };
    touchClient(client_id, true);
    save();
    return { access_token: at, token_type: 'Bearer', expires_in: expiresIn, refresh_token: rt, scope, _family: family };
  }

  // ---- public: bearer verification for /mcp (hot path) ----
  function verify(req) {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers['authorization'] || ''));
    if (!m) return null;
    const tok = m[1];
    if (staticToken && staticToken.length >= 32 && eq(tok, staticToken)) return { kind: 'static', client_id: 'static', scope: SCOPE, resource };
    const rec = access.get(shaHex(tok));
    if (!rec || rec.exp < nowFn()) return null;
    if (rec.resource !== resource) return null;
    return { kind: 'oauth', ...rec };
  }
  const challenge = (res, error) => {
    const h = 'Bearer resource_metadata="' + baseUrl + '/.well-known/oauth-protected-resource", scope="' + SCOPE + '"' + (error ? ', error="' + error + '"' : '');
    json(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized: OAuth 2.1 bearer token required (see WWW-Authenticate)' } }, { 'www-authenticate': h });
  };
  const insufficientScope = (res, requiredScope = SCOPE) => {
    const h = 'Bearer error="insufficient_scope", scope="' + requiredScope + '", resource_metadata="' + baseUrl + '/.well-known/oauth-protected-resource"';
    json(res, 403, { jsonrpc: '2.0', id: null, error: { code: -32003, message: 'forbidden: insufficient_scope (' + requiredScope + ')' } }, { 'www-authenticate': h });
  };

  const prm = () => ({
    resource, authorization_servers: [baseUrl], scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'], resource_name: 'MetricBridge',
    logo_uri: baseUrl + '/oauth/logo.png',
    resource_documentation: 'https://github.com/PhilipAD/health-export-mcp',
    resource_policy_uri: 'https://healthexport.dev/privacy',
    resource_tos_uri: 'https://healthexport.dev/terms',
  });
  const asm = () => ({
    issuer: baseUrl,
    authorization_endpoint: baseUrl + '/oauth/authorize',
    token_endpoint: baseUrl + '/oauth/token',
    registration_endpoint: baseUrl + '/oauth/register',
    revocation_endpoint: baseUrl + '/oauth/revoke',
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: [SCOPE],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    logo_uri: baseUrl + '/oauth/logo.png',
    service_documentation: 'https://healthexport.dev/mcp',
  });

  const STYLE = '<style>:root{color-scheme:light dark;--bg:#F4F1FA;--bgimg:radial-gradient(1100px 700px at 78% -8%,#E9E4F7 0%,rgba(233,228,247,0) 60%),radial-gradient(900px 640px at 8% 4%,#EFF6F6 0%,rgba(239,246,246,0) 55%),linear-gradient(180deg,#F6F3FB 0%,#F1EDF8 100%);--card:#fff;--card-brd:rgba(91,92,230,.14);--card-sh:0 12px 32px rgba(28,28,30,.08),0 1px 2px rgba(13,15,20,.06);--ink:#1C1C1E;--ink2:#5B6473;--teal:#0B7A7C;--teal-ink:#086A6C;--pri:linear-gradient(150deg,#0B7A7C,#0E8E90);--pri-h:linear-gradient(150deg,#086A6C,#0B7A7C);--pri-ink:#fff;--pri-sh:0 12px 30px rgba(11,122,124,.30);--sec:transparent;--sec-ink:#1C1C1E;--sec-brd:rgba(28,28,30,.14);--sec-h:#F4F1FA;--pill:#5B5CE6;--pill-bg:rgba(91,92,230,.10);--pill-brd:rgba(91,92,230,.22);--soft:#F7F5FC;--soft-brd:rgba(91,92,230,.12);--code-bg:#fff;--code-brd:rgba(91,92,230,.32);--ok:#0B7A7C;--ok-bg:rgba(11,122,124,.10);--logo-sh:0 4px 12px rgba(66,51,196,.24);--focus:#5B5CE6}@media (prefers-color-scheme:dark){:root{--bg:#0D0F14;--bgimg:radial-gradient(900px 600px at 80% -10%,rgba(91,92,230,.16) 0%,rgba(91,92,230,0) 60%),radial-gradient(800px 560px at 5% 0%,rgba(18,163,165,.12) 0%,rgba(18,163,165,0) 55%),linear-gradient(180deg,#0D0F14 0%,#12151C 100%);--card:#12151C;--card-brd:rgba(255,255,255,.08);--card-sh:0 16px 40px rgba(0,0,0,.45);--ink:#F5F7FA;--ink2:#9AA3B2;--teal:#1AC9CB;--teal-ink:#1AC9CB;--pri:#12A3A5;--pri-h:#1AC9CB;--pri-ink:#081416;--pri-sh:0 12px 30px rgba(18,163,165,.22);--sec:rgba(255,255,255,.06);--sec-ink:#E5E9F0;--sec-brd:rgba(255,255,255,.14);--sec-h:rgba(255,255,255,.10);--pill:#1AC9CB;--pill-bg:rgba(26,201,203,.12);--pill-brd:rgba(26,201,203,.28);--soft:rgba(255,255,255,.04);--soft-brd:rgba(255,255,255,.08);--code-bg:rgba(255,255,255,.03);--code-brd:rgba(26,201,203,.40);--ok:#1AC9CB;--ok-bg:rgba(26,201,203,.12);--logo-sh:0 4px 14px rgba(0,0,0,.5);--focus:#1AC9CB}}*{box-sizing:border-box}html,body{margin:0}body{min-height:100vh;min-height:100svh;display:flex;align-items:center;justify-content:center;padding:24px 16px;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text","Inter",system-ui,"Segoe UI",sans-serif;font-size:16px;line-height:1.5;color:var(--ink);background:var(--bg);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}body::before{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;background:var(--bgimg)}.card{width:100%;max-width:420px;background:var(--card);border:1px solid var(--card-brd);border-radius:20px;box-shadow:var(--card-sh);padding:28px;text-align:left}.brand{display:flex;align-items:center;gap:14px;margin:0 0 22px;padding:0 0 18px;border-bottom:1px solid var(--soft-brd)}.brand img{width:56px;height:56px;border-radius:14px;display:block;flex:0 0 auto;box-shadow:var(--logo-sh)}.wm{min-width:0}.word{font-size:21px;font-weight:650;letter-spacing:-.02em;line-height:1.15;color:var(--ink)}.word span{color:var(--teal)}.sub{margin-top:3px;font-size:13px;font-weight:500;color:var(--ink2)}h1{font-size:22px;line-height:1.25;font-weight:700;letter-spacing:-.02em;margin:0 0 8px;color:var(--ink);overflow-wrap:anywhere}.lead{margin:0 0 18px;font-size:15px;color:var(--ink2)}.lead b{color:var(--ink);font-weight:600}.perm{background:var(--soft);border:1px solid var(--soft-brd);border-radius:14px;padding:4px 14px;margin:16px 0 14px}.row{display:flex;gap:12px;align-items:flex-start;padding:10px 0}.row+.row{border-top:1px solid var(--soft-brd)}.row .t{display:block;font-size:14px;font-weight:600;color:var(--ink)}.row .d{display:block;font-size:13.5px;color:var(--ink2);margin-top:1px}.ic{flex:0 0 auto;width:22px;height:22px;border-radius:50%;display:grid;place-items:center;font-size:12px;font-weight:700;margin-top:1px}.ic.y{color:var(--ok);background:var(--ok-bg)}.ic.n{color:var(--ink2);background:var(--soft-brd)}.who{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 18px;font-size:13px;color:var(--ink2)}.pill{display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:600;color:var(--pill);background:var(--pill-bg);border:1px solid var(--pill-brd);border-radius:999px;padding:4px 11px;overflow-wrap:anywhere}.ret{margin:10px 0 0;padding:10px 0 0;border-top:1px solid var(--soft-brd);font-size:12.5px;color:var(--ink2)}code{font-family:"SF Mono",ui-monospace,"JetBrains Mono",Menlo,Consolas,monospace;font-size:.92em;overflow-wrap:anywhere}.match{background:var(--code-bg);border:1.5px solid var(--code-brd);border-radius:14px;padding:14px 12px 16px;margin:0 0 16px;text-align:center}.mlabel{font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--teal-ink)}.m{display:block;margin-top:4px;font-family:"SF Mono",ui-monospace,"JetBrains Mono",Menlo,Consolas,monospace;font-variant-numeric:tabular-nums;font-size:44px;line-height:1.1;font-weight:700;letter-spacing:.28em;text-indent:.28em;color:var(--ink)}form{display:grid;gap:10px;margin:0}button{display:flex;align-items:center;justify-content:center;width:100%;min-height:50px;padding:13px 20px;border-radius:14px;border:1px solid transparent;font-family:inherit;font-size:16px;font-weight:600;letter-spacing:-.01em;cursor:pointer;transition:transform .15s,box-shadow .25s,background .25s}button:active{transform:scale(.975)}button:focus-visible,a:focus-visible{outline:3px solid var(--focus);outline-offset:2px}button.ok{color:var(--pri-ink);background:var(--pri);box-shadow:var(--pri-sh)}button.ok:hover{background:var(--pri-h)}button.deny{color:var(--sec-ink);background:var(--sec);border-color:var(--sec-brd)}button.deny:hover{background:var(--sec-h)}.linkbox{display:block;background:var(--soft);border:1px solid var(--soft-brd);border-radius:14px;padding:12px 14px;margin:0 0 16px;color:var(--teal-ink);text-decoration:none;font-size:13px;line-height:1.45;-webkit-user-select:all;user-select:all}.linkbox:hover{border-color:var(--code-brd)}.status{display:flex;align-items:center;justify-content:center;gap:9px;margin:0;font-size:13px;font-weight:500;color:var(--ink2)}.dot{width:8px;height:8px;border-radius:50%;background:var(--teal);box-shadow:0 0 0 3px var(--ok-bg);flex:0 0 auto}.msg{margin:0;font-size:15px;color:var(--ink2)}.msg.ok{display:flex;gap:12px;align-items:flex-start;background:var(--ok-bg);border:1px solid var(--pill-brd);border-radius:14px;padding:14px;color:var(--ink)}.msg.ok .ic{width:26px;height:26px;font-size:14px;background:var(--card)}.foot{margin:22px 0 0;padding:14px 0 0;border-top:1px solid var(--soft-brd);text-align:center;font-size:12.5px;font-weight:500;letter-spacing:.01em;color:var(--ink2)}@media (max-width:380px){.card{padding:22px 18px}h1{font-size:20px}.m{font-size:38px}}@media (prefers-reduced-motion:reduce){button{transition:none}}</style>';
  const FOOT = '<footer class="foot">Private &#183; Local-first &#183; Revoke anytime</footer></main></body></html>';
  const head = (t, refresh) => '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="theme-color" content="#F4F1FA" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#0D0F14" media="(prefers-color-scheme: dark)">' + (refresh ? '<meta http-equiv="refresh" content="' + refresh + '">' : '') + '<title>MetricBridge - ' + esc(t) + '</title><link rel="icon" type="image/png" href="/oauth/logo.png"><link rel="apple-touch-icon" href="/oauth/logo.png">' + STYLE + '</head><body><main class="card">' + BRAND;
  const clientName = (p) => esc(state.clients[p.client_id]?.client_name || p.client_id);
  const matchBlock = (label, code) => '<div class="match"><div class="mlabel">' + label + '</div><span class="m">' + esc(code) + '</span></div>';
  const redirectDisplay = (uri) => {
    try {
      const u = new URL(uri);
      if (u.origin && u.origin !== 'null') return u.host;
      return u.host ? (u.protocol + '//' + u.host) : u.protocol;
    } catch { return ''; }
  };
  // One tap: identity already proven by Tailscale; the form carries only a one-time ticket.
  function oneTapPage(p, who, ticket, action, match) {
    const retTarget = redirectDisplay(p.redirect_uri);
    return head('approve') + '<h1>Connect ' + clientName(p) + ' to MetricBridge</h1>'
      + '<p class="lead">Unverified app (dynamic registration) &#183; Review what this app will be able to see before you approve. Only approve if you just started this connection.</p>'
      + '<section class="perm" aria-label="Permissions">'
      + '<div class="row"><span class="ic y" aria-hidden="true">&#10003;</span><div><span class="t">Read-only Apple Health metrics</span><span class="d">Steps, sleep, HRV, workouts and other metrics you choose to export.</span></div></div>'
      + '<div class="row"><span class="ic n" aria-hidden="true">&#8211;</span><div><span class="t">No write access, no password needed</span><span class="d">Nothing is changed in Apple Health, and you never type a password here.</span></div></div>'
      + (retTarget ? '<p class="ret">After approval you return to <code>' + esc(retTarget) + '</code></p>' : '')
      + '</section>'
      + '<p class="who"><span>Signed in as</span><span class="pill">&#10003; ' + esc(who.login) + '</span><span>verified by Tailscale</span></p>'
      + (match ? matchBlock('Check that this code matches the other screen', match) : '')
      + '<form method="post" action="' + esc(action) + '"><input type="hidden" name="ticket" value="' + esc(ticket) + '">'
      + '<button class="ok" name="decision" value="approve">Approve &amp; Connect</button><button class="deny" name="decision" value="deny">Deny</button></form>'
      + FOOT;
  }
  // Public (Funnel) visitor: no way to approve here; owner approves on a tailnet device, this page polls.
  function waitPage(pd, waitId) {
    const link = baseUrl + '/oauth/approve/' + pd.aid;
    return head('waiting for approval', '2;url=/oauth/wait/' + waitId) + '<h1>Approve on your device</h1>'
      + '<p class="lead"><b>' + clientName(pd.params) + '</b> (unverified app, dynamic registration) wants read-only access to your Apple Health data through MetricBridge. Only approve if you just started this connection.</p>'
      + matchBlock('Match code', pd.match)
      + '<p class="lead">Open the approval link on your iPhone or Mac signed in to Tailscale, check that it shows this 4-digit code, then tap <b>Approve &amp; Connect</b>.</p>'
      + '<a class="linkbox" href="' + esc(link) + '"><code>' + esc(link) + '</code></a>'
      + '<p class="status"><span class="dot" aria-hidden="true"></span>Waiting for approval &#183; expires in 5 min</p>'
      + FOOT;
  }
  const msgPage = (t, body) => {
    const ok = t === 'Approved';
    return head(ok ? 'approved' : t) + '<h1>' + (ok ? 'Approved' : esc(t)) + '</h1>'
      + (ok
        ? '<div class="msg ok" role="status"><span class="ic y" aria-hidden="true">&#10003;</span><div><b>Connected to MetricBridge.</b> You can close this window; the other screen continues by itself.</div></div>'
        : '<p class="msg">' + body + '</p>')
      + FOOT;
  };
  function issueCode(p) {
    const code = rand(32);
    const boundResource = normResource(p.resource) || resource;
    codes.set(code, { client_id: p.client_id, redirect_uri: p.redirect_uri, challenge: p.code_challenge, scope: SCOPE, resource: boundResource, exp: nowFn() + CODE_TTL_MS });
    return code;
  }
  const html = (res, code, body) => {
    res.statusCode = code;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('pragma', 'no-cache');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    // No form-action: browsers apply it to the redirect after POST, which would block the hop to the client's redirect_uri.
    res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('referrer-policy', 'no-referrer');
    res.end(body);
  };
  const redirect = (res, uri, params) => {
    const u = new URL(uri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, v);
    res.statusCode = 302;
    res.setHeader('location', u.toString());
    res.setHeader('cache-control', 'no-store');
    res.setHeader('pragma', 'no-cache');
    res.setHeader('x-content-type-options', 'nosniff');
    res.end();
  };
  // Validate an authorize request. Returns { fatal } (show error, never redirect), { redirectErr } or { ok }.
  function checkAuthz(p) {
    const c = state.clients[p.client_id];
    if (!c) return { fatal: 'unknown client_id' };
    if (!p.redirect_uri || !c.redirect_uris.includes(p.redirect_uri)) return { fatal: 'redirect_uri does not match a registered URI' };
    const re = (e, d) => ({ redirectErr: { error: e, error_description: d, state: p.state, iss: baseUrl } });
    if (p.state !== undefined && String(p.state).length > MAX_STATE_LEN) return re('invalid_request', 'state exceeds ' + MAX_STATE_LEN + ' characters');
    if (p.response_type !== 'code') return re('unsupported_response_type', 'response_type must be code');
    if (!p.code_challenge || p.code_challenge_method !== 'S256') return re('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    if (!/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge)) return re('invalid_request', 'code_challenge must be a base64url SHA-256');
    if (!normResource(p.resource)) return re('invalid_target', 'resource must be ' + resource);
    const scopes = String(p.scope || '').trim().split(/\s+/).filter(Boolean);
    if (scopes.length && !scopes.every((s) => s === SCOPE)) return re('invalid_scope', 'only ' + SCOPE + ' is supported');
    return { ok: true, client: c };
  }

  function clientAuth(req, body) {
    const authHdr = String(req.headers['authorization'] || '');
    const hasBasic = /^Basic\s+/i.test(authHdr);
    const hasBodySecret = body.client_secret !== undefined && body.client_secret !== '';
    if (hasBasic && hasBodySecret) {
      return { ok: false, wwwAuth: true, desc: 'multiple client authentication methods supplied' };
    }
    let id = body.client_id;
    let secret = body.client_secret;
    let usedMethod = hasBodySecret ? 'client_secret_post' : 'none';
    if (hasBasic) {
      const m = /^Basic\s+(\S+)\s*$/i.exec(authHdr);
      if (!m) return { ok: false, wwwAuth: true, desc: 'malformed Basic authorization header' };
      const decoded = Buffer.from(m[1], 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx < 0) return { ok: false, wwwAuth: true, desc: 'malformed Basic credentials' };
      try {
        id = decodeURIComponent(decoded.slice(0, idx));
        secret = decodeURIComponent(decoded.slice(idx + 1));
      } catch {
        return { ok: false, wwwAuth: true, desc: 'malformed percent-encoding in Basic credentials' };
      }
      if (body.client_id && body.client_id !== id) {
        return { ok: false, wwwAuth: true, desc: 'client_id mismatch between Basic header and body' };
      }
      usedMethod = 'client_secret_basic';
    }
    const c = state.clients[id];
    if (!c) return { ok: false, wwwAuth: hasBasic, desc: 'unknown client or bad secret' };
    const regMethod = c.token_endpoint_auth_method || 'none';
    if (regMethod === 'none') {
      if (hasBasic || hasBodySecret) return { ok: false, wwwAuth: hasBasic, desc: 'client is registered with token_endpoint_auth_method=none' };
      return { ok: true, id, c, method: 'none' };
    }
    if (regMethod === 'client_secret_basic') {
      if (usedMethod !== 'client_secret_basic') return { ok: false, wwwAuth: true, desc: 'client requires client_secret_basic' };
      if (!secret || !c.secret_hash || !eq(shaHex(secret), c.secret_hash)) return { ok: false, wwwAuth: true, desc: 'invalid client credentials' };
      return { ok: true, id, c, method: 'client_secret_basic' };
    }
    if (regMethod === 'client_secret_post') {
      if (usedMethod !== 'client_secret_post') return { ok: false, wwwAuth: hasBasic, desc: 'client requires client_secret_post' };
      if (!secret || !c.secret_hash || !eq(shaHex(secret), c.secret_hash)) return { ok: false, wwwAuth: false, desc: 'invalid client credentials' };
      return { ok: true, id, c, method: 'client_secret_post' };
    }
    return { ok: false, wwwAuth: hasBasic, desc: 'unsupported client auth method' };
  }

  // ---- router: returns true when it handled the request ----
  async function route(req, res) {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const ip = clientIp(req);
    const WK = new Set(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp', '/.well-known/openid-configuration']);
    // CORS preflight for the public asset + metadata surfaces only (never /mcp, never the OAuth endpoints).
    if (req.method === 'OPTIONS' && (WK.has(p) || p === '/oauth/logo.png' || p === '/favicon.ico')) {
      res.statusCode = 204;
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('access-control-allow-methods', 'GET, HEAD, OPTIONS');
      res.setHeader('access-control-allow-headers', 'Content-Type, Authorization, MCP-Protocol-Version');
      res.setHeader('access-control-max-age', '86400');
      res.setHeader('cross-origin-resource-policy', 'cross-origin');
      res.setHeader('cache-control', 'public, max-age=86400');
      res.end();
      return true;
    }
    if (req.method === 'GET' && (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp')) return json(res, 200, prm(), CORS), true;
    if (req.method === 'GET' && (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/oauth-authorization-server/mcp' || p === '/.well-known/openid-configuration')) return json(res, 200, asm(), CORS), true;

    if (p === '/oauth/register' && req.method === 'POST') {
      if (!checkRateLimit('register', req, res)) return true;
      const b = await parseBody(req).catch(() => null);
      if (!b || typeof b !== 'object') return oerr(res, 400, 'invalid_client_metadata', 'JSON body required'), true;
      const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
      if (!uris.length || uris.length > MAX_REDIRECT_URIS || !uris.every(validRedirect)) {
        return oerr(res, 400, 'invalid_redirect_uri', 'redirect_uris must be 1..' + MAX_REDIRECT_URIS + ' valid URIs (<= ' + MAX_REDIRECT_URI_LEN + ' chars, https/loopback/private-use)'), true;
      }
      if (Object.keys(state.clients).length >= maxClients) {
        evictIdleClients();
        if (Object.keys(state.clients).length >= maxClients) {
          audit('client_register', { ip, outcome: 'rejected', reason: 'registry_full' });
          return oerr(res, 429, 'temporarily_unavailable', 'client registry full'), true;
        }
      }
      const method = ['none', 'client_secret_post', 'client_secret_basic'].includes(b.token_endpoint_auth_method) ? b.token_endpoint_auth_method : 'none';
      const id = 'mbc_' + rand(16);
      const t = nowFn();
      const rec = { client_id: id, client_name: String(b.client_name || 'MCP client').slice(0, 100), redirect_uris: uris, token_endpoint_auth_method: method, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: SCOPE, client_id_issued_at: Math.floor(t / 1000), last_used_at: t };
      const out = { ...rec };
      if (method !== 'none') { const s = rand(32); rec.secret_hash = shaHex(s); out.client_secret = s; out.client_secret_expires_at = 0; }
      state.clients[id] = rec; save();
      log('registered client ' + id + ' (' + rec.client_name + ')');
      audit('client_register', { client_id: id, auth_method: method, ip, outcome: 'ok' });
      return json(res, 201, out), true;
    }

    // Public, static brand asset (no auth, no state): used by the consent/approval pages and by logo_uri.
    if ((p === '/oauth/logo.png' || p === '/favicon.ico') && (req.method === 'GET' || req.method === 'HEAD')) {
      res.setHeader('content-type', 'image/png');
      res.setHeader('cache-control', 'public, max-age=86400');
      res.setHeader('etag', LOGO_ETAG);
      res.setHeader('x-content-type-options', 'nosniff');
      for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
      if (req.headers['if-none-match'] === LOGO_ETAG) { res.statusCode = 304; res.end(); return true; }
      res.statusCode = 200; res.setHeader('content-length', LOGO_PNG.length);
      res.end(req.method === 'HEAD' ? undefined : LOGO_PNG);
      return true;
    }
    if (p === '/oauth/whoami' && req.method === 'GET') {
      const w = identity(req);
      return json(res, 200, { route: w.route, login: w.login || null, owner: w.owner }), true;
    }
    if (p === '/oauth/authorize' && req.method === 'GET') {
      if (!checkRateLimit('authorize', req, res)) return true;
      const q = Object.fromEntries(u.searchParams);
      const v = checkAuthz(q);
      if (v.fatal) { audit('authorize', { client_id: q.client_id || null, ip, outcome: 'fatal', reason: v.fatal }); return html(res, 400, msgPage('Authorization error', esc(v.fatal))), true; }
      if (v.redirectErr) { audit('authorize', { client_id: q.client_id, ip, outcome: 'error', reason: v.redirectErr.error }); return redirect(res, q.redirect_uri, v.redirectErr), true; }
      touchClient(q.client_id);
      const params = Object.fromEntries(['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource', 'response_type'].map((k) => [k, q[k]]));
      const who = identity(req);
      if (who.owner) {
        const t = rand(24);
        tickets.set(t, { kind: 'authz', login: who.login, params, exp: nowFn() + TICKET_TTL_MS });
        audit('authorize', { client_id: params.client_id, ip, route: who.route, outcome: 'prompt' });
        return html(res, 200, oneTapPage(params, who, t, '/oauth/authorize')), true;
      }
      // Not the verified owner (public Funnel, or a tailnet user who is not the owner): park it for approval.
      if (pending.size >= MAX_PENDING) { const oldest = pending.keys().next().value; waits.delete(pending.get(oldest).waitId); pending.delete(oldest); }
      const aid = rand(16), waitId = rand(24);
      const pd = { aid, waitId, params, match: String(crypto.randomInt(0, 10000)).padStart(4, '0'), status: 'pending', exp: nowFn() + PENDING_TTL_MS };
      pending.set(aid, pd); waits.set(waitId, aid);
      log('authorize: pending device approval for ' + params.client_id + ' (route ' + who.route + ')');
      audit('authorize', { client_id: params.client_id, ip, route: who.route, outcome: 'pending_device_approval' });
      return html(res, 200, waitPage(pd, waitId)), true;
    }
    if (p === '/oauth/authorize' && req.method === 'POST') {
      if (!checkRateLimit('authorize', req, res)) return true;
      const who = identity(req);
      if (!who.owner) { log('authorize POST refused (route ' + who.route + ')'); audit('consent', { ip, route: who.route, outcome: 'refused' }); return html(res, 403, msgPage('Not allowed', 'Approval only works from the owner&#39;s device signed in to Tailscale.')), true; }
      const b = await parseBody(req).catch(() => null) || {};
      const t = tickets.get(b.ticket); tickets.delete(b.ticket);
      if (!t || t.kind !== 'authz' || t.exp < nowFn() || t.login !== who.login) return html(res, 400, msgPage('Expired', 'This approval screen expired or was already used. Start the connection again.')), true;
      const v = checkAuthz(t.params);
      if (!v.ok) return html(res, 400, msgPage('Authorization error', 'client or request no longer valid')), true;
      if (b.decision !== 'approve') { audit('consent', { client_id: t.params.client_id, ip, outcome: 'denied' }); return redirect(res, t.params.redirect_uri, { error: 'access_denied', state: t.params.state, iss: baseUrl }), true; }
      log('consent approved (one tap, ' + who.login + ') for ' + t.params.client_id);
      audit('consent', { client_id: t.params.client_id, ip, outcome: 'approved' });
      return redirect(res, t.params.redirect_uri, { code: issueCode(t.params), state: t.params.state, iss: baseUrl }), true;
    }
    const am = /^\/oauth\/approve\/([A-Za-z0-9_-]{10,64})$/.exec(p);
    if (am) {
      const who = identity(req);
      if (!who.owner) return html(res, 403, msgPage('Open this on your own device', 'This approval link only works on your iPhone or Mac while it is signed in to Tailscale as the owner.')), true;
      const pd = pending.get(am[1]);
      if (!pd || pd.exp < nowFn()) return html(res, 410, msgPage('Expired', 'This request expired. Start the connection again.')), true;
      if (pd.status !== 'pending') return html(res, 200, msgPage('Already ' + pd.status, 'Nothing more to do here.')), true;
      if (req.method === 'GET') {
        const t = rand(24);
        tickets.set(t, { kind: 'approve', login: who.login, aid: pd.aid, exp: nowFn() + TICKET_TTL_MS });
        return html(res, 200, oneTapPage(pd.params, who, t, '/oauth/approve/' + pd.aid, pd.match)), true;
      }
      if (req.method === 'POST') {
        const b = await parseBody(req).catch(() => null) || {};
        const t = tickets.get(b.ticket); tickets.delete(b.ticket);
        if (!t || t.kind !== 'approve' || t.aid !== pd.aid || t.exp < nowFn() || t.login !== who.login) return html(res, 400, msgPage('Expired', 'This approval screen expired or was already used.')), true;
        if (b.decision === 'approve') { pd.status = 'approved'; pd.code = issueCode(pd.params); log('device approval granted (' + who.login + ') for ' + pd.params.client_id); audit('device_approval', { client_id: pd.params.client_id, ip, outcome: 'approved' }); }
        else { pd.status = 'denied'; log('device approval denied for ' + pd.params.client_id); audit('device_approval', { client_id: pd.params.client_id, ip, outcome: 'denied' }); }
        return html(res, 200, msgPage(pd.status === 'approved' ? 'Approved' : 'Denied', pd.status === 'approved' ? 'Done. The other screen continues by itself.' : 'The request was denied.')), true;
      }
    }
    const wm = /^\/oauth\/(wait|status)\/([A-Za-z0-9_-]{10,64})$/.exec(p);
    if (wm && req.method === 'GET') {
      const pd = pending.get(waits.get(wm[2]));
      const status = !pd ? 'unknown' : pd.exp < nowFn() && pd.status === 'pending' ? 'expired' : pd.status;
      if (wm[1] === 'status') return json(res, 200, { status }), true;
      if (status === 'pending') return html(res, 200, waitPage(pd, wm[2])), true;
      if (status === 'approved') { pending.delete(pd.aid); waits.delete(wm[2]); return redirect(res, pd.params.redirect_uri, { code: pd.code, state: pd.params.state, iss: baseUrl }), true; }
      if (status === 'denied') { pending.delete(pd.aid); waits.delete(wm[2]); return redirect(res, pd.params.redirect_uri, { error: 'access_denied', state: pd.params.state, iss: baseUrl }), true; }
      return html(res, 410, msgPage('Expired', 'This request expired. Start the connection again.')), true;
    }

    if (p === '/oauth/token' && req.method === 'POST') {
      if (!checkRateLimit('token', req, res)) return true;
      const b = await parseBody(req).catch(() => null);
      if (!b) return oerr(res, 400, 'invalid_request', 'bad body'), true;
      const ca = clientAuth(req, b);
      if (!ca.ok) {
        audit('token', { ip, outcome: 'invalid_client', reason: ca.desc });
        return oerr(res, 401, 'invalid_client', ca.desc, ca.wwwAuth ? { 'www-authenticate': 'Basic realm="MetricBridge"' } : {}), true;
      }
      if (b.grant_type === 'authorization_code') {
        const codeHash = shaHex(b.code || '');
        const c = codes.get(b.code);
        if (!c) {
          const replayed = usedCodes.get(codeHash);
          if (replayed) {
            revokeFamily(replayed.family, 'auth_code_replay', { client_id: ca.id, ip });
            log('authorization code replay detected; family revoked');
          }
          audit('token', { grant_type: 'authorization_code', client_id: ca.id, ip, outcome: 'invalid_grant' });
          return oerr(res, 400, 'invalid_grant', 'code invalid, expired or used'), true;
        }
        codes.delete(b.code); // single use, even on failure
        if (c.exp < nowFn() || c.client_id !== ca.id) {
          audit('token', { grant_type: 'authorization_code', client_id: ca.id, ip, outcome: 'invalid_grant' });
          return oerr(res, 400, 'invalid_grant', 'code invalid, expired or used'), true;
        }
        if (c.redirect_uri && (!b.redirect_uri || b.redirect_uri !== c.redirect_uri)) {
          audit('token', { grant_type: 'authorization_code', client_id: ca.id, ip, outcome: 'invalid_grant', reason: 'redirect_uri' });
          return oerr(res, 400, 'invalid_grant', 'redirect_uri missing or mismatch'), true;
        }
        if (!b.code_verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(b.code_verifier)) {
          audit('token', { grant_type: 'authorization_code', client_id: ca.id, ip, outcome: 'invalid_grant', reason: 'pkce_format' });
          return oerr(res, 400, 'invalid_grant', 'code_verifier missing or malformed'), true;
        }
        if (b64u(sha(b.code_verifier)) !== c.challenge) {
          audit('token', { grant_type: 'authorization_code', client_id: ca.id, ip, outcome: 'invalid_grant', reason: 'pkce_mismatch' });
          return oerr(res, 400, 'invalid_grant', 'PKCE verification failed'), true;
        }
        const reqRes = normResource(b.resource);
        const boundRes = c.resource || resource;
        if (!reqRes || reqRes !== boundRes) {
          audit('token', { grant_type: 'authorization_code', client_id: ca.id, ip, outcome: 'invalid_target' });
          return oerr(res, 400, 'invalid_target', 'resource must be ' + resource), true;
        }
        const issued = issueTokens(ca.id, c.scope, rand(12), boundRes, nowFn());
        usedCodes.set(codeHash, { family: issued._family, client_id: ca.id, exp: nowFn() + USED_CODE_TTL_MS });
        if (usedCodes.size > 2000) usedCodes.delete(usedCodes.keys().next().value);
        delete issued._family;
        audit('token', { grant_type: 'authorization_code', client_id: ca.id, ip, outcome: 'ok' });
        return json(res, 200, issued), true;
      }
      if (b.grant_type === 'refresh_token') {
        const h = shaHex(b.refresh_token || '');
        const r = state.refresh[h];
        if (!r || r.client_id !== ca.id) {
          // reuse of a rotated token: revoke the whole family (both refresh tokens and live access tokens)
          const used = state.used?.[h];
          if (used) {
            revokeFamily(used, 'refresh_token_reuse', { client_id: ca.id, ip });
            log('refresh token reuse detected; family revoked');
          }
          audit('token', { grant_type: 'refresh_token', client_id: ca.id, ip, outcome: 'invalid_grant' });
          return oerr(res, 400, 'invalid_grant', 'refresh token invalid'), true;
        }
        const t = nowFn();
        // Legacy persisted tokens (pre-hardening) carry no family_created_at: their 90-day clock starts now.
        const fCreated = r.family_created_at || t;
        if (t - fCreated >= refreshFamilyMaxMs) {
          revokeFamily(r.family, 'refresh_family_max_age', { client_id: ca.id, ip });
          audit('token', { grant_type: 'refresh_token', client_id: ca.id, ip, outcome: 'family_max_age' });
          return oerr(res, 400, 'invalid_grant', 'refresh token family exceeded maximum lifetime'), true;
        }
        if (r.exp < t) {
          delete state.refresh[h]; save();
          audit('token', { grant_type: 'refresh_token', client_id: ca.id, ip, outcome: 'expired' });
          return oerr(res, 400, 'invalid_grant', 'refresh token expired'), true;
        }
        const reqRes = normResource(b.resource);
        const boundRes = r.resource || resource;
        if (!reqRes || reqRes !== boundRes) {
          audit('token', { grant_type: 'refresh_token', client_id: ca.id, ip, outcome: 'invalid_target' });
          return oerr(res, 400, 'invalid_target', 'resource must be ' + resource), true;
        }
        delete state.refresh[h];
        state.used = state.used || {}; state.used[h] = r.family;
        const keys = Object.keys(state.used); if (keys.length > 1000) for (const k of keys.slice(0, keys.length - 1000)) delete state.used[k];
        const issued = issueTokens(ca.id, r.scope, r.family, boundRes, fCreated);
        delete issued._family;
        audit('token', { grant_type: 'refresh_token', client_id: ca.id, ip, outcome: 'ok' });
        return json(res, 200, issued), true;
      }
      audit('token', { grant_type: String(b.grant_type || ''), client_id: ca.id, ip, outcome: 'unsupported_grant_type' });
      return oerr(res, 400, 'unsupported_grant_type', 'use authorization_code or refresh_token'), true;
    }

    if (p === '/oauth/revoke' && req.method === 'POST') {
      if (!checkRateLimit('revoke', req, res)) return true;
      const b = await parseBody(req).catch(() => null);
      if (!b) return oerr(res, 400, 'invalid_request', 'bad body'), true;
      const ca = clientAuth(req, b);
      if (!ca.ok) {
        audit('revoke', { ip, outcome: 'invalid_client', reason: ca.desc });
        return oerr(res, 401, 'invalid_client', ca.desc, ca.wwwAuth ? { 'www-authenticate': 'Basic realm="MetricBridge"' } : {}), true;
      }
      if (!b.token || typeof b.token !== 'string') {
        return oerr(res, 400, 'invalid_request', 'token parameter is required'), true;
      }
      touchClient(ca.id);
      const h = shaHex(b.token);
      const refRec = state.refresh[h];
      const accRec = access.get(h);
      if (refRec && refRec.client_id === ca.id) {
        revokeFamily(refRec.family, 'client_revoke_refresh', { client_id: ca.id, ip });
      } else if (accRec && accRec.client_id === ca.id) {
        revokeFamily(accRec.family, 'client_revoke_access', { client_id: ca.id, ip });
      } else {
        audit('revoke', { client_id: ca.id, ip, outcome: 'ok_noop' });
      }
      // RFC 7009 §2.2: always return 200 OK even for unknown or already-revoked tokens
      return json(res, 200, { revoked: true }), true;
    }

    return false;
  }

  return {
    route,
    verify,
    challenge,
    insufficientScope,
    flush,
    metadata: { prm, asm },
    stats: () => ({ clients: Object.keys(state.clients).length, live_access_tokens: access.size, refresh_tokens: Object.keys(state.refresh).length }),
  };
}

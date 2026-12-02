// Garmin Connect through the official Personal API (garmin.mjs): auth, sync, mapping, merge, and an
// end-to-end run of the real server over MCP stdio against a fake Garmin over real HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as g from './garmin.mjs';
import { startFakeGarmin, activity, dayValues, jwt } from './test/garmin-fake.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `hx-garmin-${p}-`));
const KEY = 'test-personal-key';

// ---- key resolution and base URL ----------------------------------------------------------------

test('key: env first, then an explicit file, then the gc-personal default; none means not configured', () => {
  assert.equal(g.resolveKey({ GARMIN_PERSONAL_API_KEY: ' abc ' }).key, 'abc');
  const d = tmp('key'); const f = path.join(d, 'k'); fs.writeFileSync(f, 'from-file\n');
  assert.equal(g.resolveKey({ GARMIN_PERSONAL_API_KEY_FILE: f }).key, 'from-file');
  assert.throws(() => g.resolveKey({ GARMIN_PERSONAL_API_KEY_FILE: path.join(d, 'missing') }), /cannot be read/);
  fs.writeFileSync(f, '  \n');
  assert.throws(() => g.resolveKey({ GARMIN_PERSONAL_API_KEY_FILE: f }), /empty/);
  assert.equal(g.resolveKey({ HEALTH_GARMIN: '0', GARMIN_PERSONAL_API_KEY: 'x' }).key, null);
  assert.equal(g.resolveKey({}, () => { throw Object.assign(new Error('no'), { code: 'ENOENT' }); }).key, null);
});

test('the key is only ever sent to Garmin\'s two hosts or this machine', () => {
  assert.equal(g.baseUrl({}), 'https://personal.connectapi.garmin.com');
  assert.equal(g.baseUrl({ GARMIN_PERSONAL_API_BASE_URL: 'https://personal.connectapi.garmin.cn/' }), 'https://personal.connectapi.garmin.cn');
  assert.equal(g.baseUrl({ GARMIN_PERSONAL_API_BASE_URL: 'http://127.0.0.1:8123' }), 'http://127.0.0.1:8123');
  for (const bad of ['https://evil.example', 'http://personal.connectapi.garmin.com', 'https://personal.connectapi.garmin.com.evil.io', 'http://10.0.0.5:80']) {
    assert.throws(() => g.baseUrl({ GARMIN_PERSONAL_API_BASE_URL: bad }), /must be/);
  }
});

// ---- token ----------------------------------------------------------------------------------

test('token body: bare JWT (what Garmin sends), quoted, or JSON; anything else is refused', () => {
  const t = jwt(2000000000);
  assert.equal(g.parseTokenBody(t).token, t);
  assert.equal(g.parseTokenBody(`"${t}"\n`).token, t);
  assert.deepEqual(g.parseTokenBody(JSON.stringify({ access_token: t, expires_in: 86400 })), { token: t, expiresIn: 86400 });
  assert.equal(g.jwtExpiryMs(t), 2000000000 * 1000);
  for (const bad of ['', '<html>error</html>', '{"error":"x"}', '{oops']) assert.throws(() => g.parseTokenBody(bad));
});

for (const tokenBody of ['plain', 'quoted', 'json']) {
  test(`token exchange (${tokenBody}) is cached with owner-only permissions and reused`, async () => {
    const fake = await startFakeGarmin({ tokenBody });
    const dir = tmp('tok');
    try {
      const c = new g.GarminClient({ apiKey: KEY, base: fake.base, dir });
      await c.get('/hrv-service/hrv/daily/2026-11-01/2026-11-02');
      const c2 = new g.GarminClient({ apiKey: KEY, base: fake.base, dir });
      await c2.get('/hrv-service/hrv/daily/2026-11-01/2026-11-02');
      assert.equal(fake.tokensIssued, 1, 'the second client reused the cached token');
      const mode = fs.statSync(path.join(dir, 'token.json')).mode & 0o777;
      if (process.platform !== 'win32') assert.equal(mode, 0o600);
      const other = new g.GarminClient({ apiKey: 'another-key', base: fake.base, dir });
      await assert.rejects(() => other.token(), /refused the Personal API key/);
    } finally { await fake.close(); }
  });
}

test('a refused key says how to fix it and never echoes the key; 401 on data retries once with a fresh token', async () => {
  const behaviour = {};
  const fake = await startFakeGarmin({ behaviour });
  try {
    const bad = new g.GarminClient({ apiKey: 'wrong-key-SECRET', base: fake.base, dir: tmp('401') });
    const e = await bad.get('/usersummary-service/v2/dailysummaries', { startDate: '2026-11-01', endDate: '2026-11-01' }).catch((x) => x);
    assert.equal(e.kind, 'key_refused');
    assert.match(e.message, /Settings > Personal API/);
    assert.doesNotMatch(e.message, /SECRET/);
    const c = new g.GarminClient({ apiKey: KEY, base: fake.base, dir: tmp('401b') });
    await c.token();
    let n = 0;
    behaviour.next = [(req, res) => { n++; res.writeHead(401); res.end(); }];   // the data call, after the token
    const r = await c.get('/hrv-service/hrv/daily/2026-11-01/2026-11-01');
    assert.equal(n, 1);
    assert.equal(fake.tokensIssued, 2, 'a fresh token was exchanged for the retry');
    assert.equal(r.hrvSummaries.length, 1, 'the retry with a fresh token succeeded');
  } finally { await fake.close(); }
});

test('429 and 5xx back off (honouring Retry-After) and retry; a third failure is reported', async () => {
  const waits = [];
  const behaviour = {};
  const fake = await startFakeGarmin({ behaviour });
  try {
    const c = new g.GarminClient({ apiKey: KEY, base: fake.base, dir: tmp('429'), sleep: async (ms) => { waits.push(ms); } });
    await c.token();
    behaviour.next = [(q, s) => { s.writeHead(429, { 'Retry-After': '7' }); s.end(); }, (q, s) => { s.writeHead(503); s.end(); }];
    const r = await c.get('/hrv-service/hrv/daily/2026-11-01/2026-11-01');
    assert.equal(r.hrvSummaries.length, 1);
    assert.deepEqual(waits, [7000, 2000]);
    behaviour.next = [0, 1, 2].map(() => (q, s) => { s.writeHead(429); s.end(); });
    await assert.rejects(() => c.get('/hrv-service/hrv/daily/2026-11-01/2026-11-01'), /rate-limiting/);
  } finally { await fake.close(); }
});

// ---- dates and mapping ----------------------------------------------------------------------

test('ranges are cut to each endpoint\'s documented maximum', () => {
  assert.deepEqual(g.windows('2026-01-01', '2026-01-01', 31), [['2026-01-01', '2026-01-01']]);
  const w = g.windows('2026-01-01', '2026-03-31', 31);
  assert.deepEqual(w, [['2026-01-01', '2026-01-31'], ['2026-02-01', '2026-03-03'], ['2026-03-04', '2026-03-31']]);
  for (const [s, e] of w) assert.ok((Date.parse(e) - Date.parse(s)) / 86400000 + 1 <= 31);
});

test('local start times carry the right UTC offset, east and west, and the end follows the duration', () => {
  assert.equal(g.localIso('2026-10-20 07:00:00', '2026-10-20 05:00:00'), '2026-10-20T07:00:00+02:00');
  assert.equal(g.localIso('2026-10-20 07:00:00', '2026-10-20 12:00:00'), '2026-10-20T07:00:00-05:00');
  assert.equal(g.localIso('2026-10-20 07:00:00', '2026-10-20 01:30:00'), '2026-10-20T07:00:00+05:30');
  assert.equal(g.localIso('junk', '2026-10-20 05:00:00'), null);
  const w = g.workoutFromActivity(activity(1, 'running', '2026-10-20 23:30:00', -5, 3600));
  assert.equal(w.start, '2026-10-20T23:30:00-05:00');
  assert.equal(w.end, '2026-10-21T00:30:00-05:00', 'crosses midnight in local time');
});

test('activities become export workouts: Apple activity type, no location or owner fields', () => {
  const w = g.workoutFromActivity(activity(42, 'trail_running', '2026-11-10 08:00:00', 1, 2700));
  assert.equal(w.id, 'garmin-42');
  assert.equal(w.activityType, 37);
  assert.equal(w.name, 'Running');
  assert.equal(w.source, 'Garmin Connect');
  assert.equal(w.distanceMeters, 10000);
  assert.equal(w.avgHeartRate, 148);
  for (const k of Object.keys(w)) assert.doesNotMatch(k, /lat|lon|owner/i, k);
  const types = { lap_swimming: 46, open_water_swimming: 46, indoor_cycling: 13, road_biking: 13, mountain_biking: 13,
    strength_training: 50, hiking: 24, walking: 52, indoor_rowing: 35, yoga: 57, resort_skiing_snowboarding_ws: 67,
    multi_sport: 82, elliptical: 16, treadmill_running: 37, virtual_ride: 13, padel: 3000 };
  for (const [k, v] of Object.entries(types)) assert.equal(g.activityTypeFor(k), v, k);
  assert.equal(g.workoutFromActivity({ activityId: 1 }), null);
  assert.equal(g.workoutFromActivity(null), null);
});

test('daily mapping: export units, RMSSD never in SDNN, Garmin\'s no-data markers dropped', () => {
  const cache = {
    summaries: { '2026-11-07': { calendarDate: '2026-11-07', movement: { steps: { value: 9000 }, floorsAscended: { value: 4 } },
      calories: { burnedActive: 600, burnedResting: 1650 }, heartRate: { restingValue: 51 }, respiration: { avgValue: 14 },
      pulseOx: { avgValue: 97 }, bodyBattery: { maxValue: 90, minValue: 15 }, stress: { avgLevel: -1 }, intensityMinutes: { moderate: 30, vigorous: 15 } },
      '2026-11-08': { calendarDate: '2026-11-08', movement: { steps: 7000 } } },
    hrv: { '2026-11-07': { calendarDate: '2026-11-07', lastNightAvg: 64, weeklyAvg: 61 } },
    sleep: { '2026-11-07': { calendarDate: '2026-11-07', sleepTimeSeconds: 27000, sleepScores: { overall: { value: 82 } } } },
    weight: { '2026-11-07': { summaryDate: '2026-11-07', latestWeight: { weight: 72350, bodyFat: 18.5 } },
      '2026-11-08': { summaryDate: '2026-11-08', latestWeight: { weight: 72.4 } } },
  };
  const d = g.dailyFromCache(cache);
  const v = (m, day = '2026-11-07') => d[m]?.find((p) => p.d === day)?.v;
  assert.equal(v('step_count'), 9000);
  assert.equal(v('step_count', '2026-11-08'), 7000, 'a bare-number steps field is accepted too');
  assert.equal(v('blood_oxygen_saturation'), 0.97, 'percent as a 0..1 fraction like the export');
  assert.equal(v('weight_body_mass'), 72.35, 'grams on the wire, kg in the export');
  assert.equal(v('weight_body_mass', '2026-11-08'), 72.4, 'an already-kg value is not divided again');
  assert.equal(v('body_fat_percentage'), 0.185);
  assert.equal(v('sleep_analysis'), 7.5);
  assert.equal(v('heart_rate_variability_rmssd'), 64);
  assert.equal(d.heart_rate_variability, undefined, 'Garmin HRV is never written into Apple\'s SDNN metric');
  assert.equal(v('garmin_stress_avg'), undefined, 'stress -1 means "not enough data", not a value');
  assert.equal(v('garmin_intensity_minutes'), 60, 'vigorous minutes count twice, as Garmin counts them');
  assert.equal(v('garmin_sleep_score'), 82);
});

test('merge: Apple Health always wins, Garmin fills only missing days, Garmin-only metrics come in whole', () => {
  const view = Object.assign(Object.create(null), {
    step_count: { unit: 'count', cumulative: true, daily: [{ d: '2026-11-07', v: 12000 }] },
    heart_rate_variability: { unit: 'ms', cumulative: false, daily: [{ d: '2026-11-07', v: 41 }] },
  });
  const garmin = { step_count: [{ d: '2026-11-07', v: 9000 }, { d: '2026-11-08', v: 7000 }],
    heart_rate_variability_rmssd: [{ d: '2026-11-07', v: 64 }], garmin_body_battery_high: [{ d: '2026-11-07', v: 90 }] };
  const m = g.mergeDaily(view, garmin);
  assert.deepEqual(m.step_count.daily, [{ d: '2026-11-07', v: 12000 }, { d: '2026-11-08', v: 7000, src: 'Garmin Connect' }]);
  assert.equal(m.step_count.garminFilledDays, 1);
  assert.deepEqual(m.heart_rate_variability.daily, [{ d: '2026-11-07', v: 41 }], 'SDNN untouched');
  assert.equal(m.heart_rate_variability_rmssd.garminOnly, true);
  assert.equal(m.garmin_body_battery_high.unit, 'score');
  assert.equal(view.step_count.daily.length, 1, 'the input view is not modified');
  assert.equal(Object.getPrototypeOf(m), null);
});

test('workouts: one run seen by Garmin\'s API and by Apple Health is one record, the copy kept; other types never merge', () => {
  const watch = { id: 'hk-1', name: 'Running', activityType: 37, start: '2026-11-10T08:00:00+01:00', end: '2026-11-10T08:45:00+01:00', duration: 2700, source: 'Apple Watch' };
  const garminViaHealth = { id: 'hk-2', name: 'Running', activityType: 37, start: '2026-11-10T08:00:30+01:00', end: '2026-11-10T08:44:30+01:00', duration: 2640, source: 'Garmin' };
  const strava = { id: 'hk-3', name: 'Running', activityType: 37, start: '2026-11-10T08:01:00+01:00', end: '2026-11-10T08:44:00+01:00', duration: 2580, source: 'Strava' };
  const api = g.workoutFromActivity(activity(99, 'running', '2026-11-10 08:00:00', 1, 2700));
  const walk = g.workoutFromActivity(activity(100, 'walking', '2026-11-10 08:00:00', 1, 2700));
  const out = g.dedupWorkouts([watch, garminViaHealth, strava, api, walk]);
  assert.equal(out.length, 2);
  const run = out.find((w) => w.activityType === 37);
  assert.equal(run.alsoRecordedBy.length, 3, 'four copies of one run, one record');
  assert.deepEqual(new Set([run.source, ...run.alsoRecordedBy.map((w) => w.source)]), new Set(['Apple Watch', 'Garmin', 'Strava', 'Garmin Connect']));
  assert.equal(run.alsoRecordedBy.at(-1).source, 'Strava', 'an app copy ranks below every watch copy');
  assert.deepEqual(g.dedupWorkouts(out), out, 'idempotent over an already merged list');
  const later = { ...watch, id: 'hk-9', start: '2026-11-10T08:30:00+01:00', end: '2026-11-10T10:00:00+01:00', duration: 5400, source: 'Garmin' };
  assert.equal(g.dedupWorkouts([watch, later]).length, 2, 'overlapping by less than half of the shorter one is two workouts');
  assert.equal(g.dedupWorkouts([{ ...watch, source: undefined }, api]).length, 2, 'no source, no merge');
});

// ---- sync -----------------------------------------------------------------------------------

test('sync: every part in windows within Garmin\'s limits, account fields stripped, re-sync replaces its window only', async () => {
  const acts = [];
  for (let i = 0; i < 150; i++) acts.push(activity(1000 + i, i % 2 ? 'running' : 'cycling', `2026-11-${String(1 + (i % 30)).padStart(2, '0')} 0${i % 9}:00:00`, 1, 1800));
  const fake = await startFakeGarmin({ activities: acts });
  const dir = tmp('sync');
  try {
    const c = new g.GarminClient({ apiKey: KEY, base: fake.base, dir });
    const now = Date.parse('2026-12-02T12:00:00Z');
    const r = await g.syncGarmin({ days: 63, client: c, dir, now });
    assert.deepEqual(r.window, { from: '2026-10-01', to: '2026-12-02', days: 63 });
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    assert.equal(r.fetched.summaries, 63);
    assert.equal(r.fetched.hrv, 63);
    assert.equal(r.fetched.sleep, 63);
    assert.equal(r.fetched.activities, 150, 'paged past the first 100');
    const paths = fake.calls.map((x) => x.path);
    assert.equal(paths.filter((p) => p.startsWith('/hrv-service')).length, 3, '63 days of HRV in three 31-day windows');
    assert.equal(paths.filter((p) => p === '/sleep-service/sleep/dailySleepSummariesByDate').length, 3);
    assert.equal(paths.filter((p) => p === '/activitylist-service/activities/search/activities').length, 2);
    const file = g.cacheFile(dir);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const text = fs.readFileSync(file, 'utf8');
    for (const leak of ['userProfilePk', 'ownerFullName', 'startLatitude', 'private note', 'uuid']) assert.ok(!text.includes(leak), `${leak} stored`);
    const cache = g.loadCache(dir);
    assert.equal(cache.summaries['2026-11-07'].movement.steps.value, dayValues('2026-11-07').steps);
    // A second, shorter sync replaces only its own days.
    cache.summaries['2026-10-01'].marker = 'kept';
    fs.writeFileSync(file, JSON.stringify(cache));
    await g.syncGarmin({ days: 7, client: c, dir, now });
    const after = g.loadCache(dir);
    assert.equal(after.summaries['2026-10-01'].marker, 'kept');
    assert.equal(Object.keys(after.summaries).length, 63);
    await assert.rejects(() => g.syncGarmin({ start: '2025-01-01', end: '2026-12-02', client: c, dir, now }), /at most 366/);
  } finally { await fake.close(); }
});

test('sync: one failing part is reported and the rest still lands; a refused key stops everything', async () => {
  const behaviour = {};
  const fake = await startFakeGarmin({ behaviour });
  const dir = tmp('part');
  try {
    const c = new g.GarminClient({ apiKey: KEY, base: fake.base, dir, sleep: async () => {} });
    await c.token();
    behaviour.next = [null, ...[0, 1, 2].map(() => (q, s) => { s.writeHead(500); s.end(); })];   // summaries ok, HRV fails 3x
    const r = await g.syncGarmin({ days: 5, client: c, dir, now: Date.parse('2026-12-02T12:00:00Z') });
    assert.equal(r.fetched.summaries, 5);
    assert.equal(r.fetched.hrv, 0);
    assert.equal(r.errors[0].part, 'hrv');
    assert.equal(r.fetched.sleep, 5);
    const bad = new g.GarminClient({ apiKey: 'nope', base: fake.base, dir: tmp('part2') });
    await assert.rejects(() => g.syncGarmin({ days: 5, client: bad, dir: tmp('part3') }), /refused/);
  } finally { await fake.close(); }
});

// ---- end to end: the real server, over MCP stdio --------------------------------------------

function rpc(env, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(HERE, 'server.mjs')], { env: { PATH: process.env.PATH, HOME: env.HOME, ...env } });
    let out = '', err = '';
    const want = new Map(calls.map((c, i) => [i + 2, c]));
    const results = {};
    child.stdout.on('data', (b) => {
      out += b;
      let i;
      while ((i = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, i); out = out.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (want.has(m.id)) { results[m.id] = m; if (Object.keys(results).length === want.size) { child.stdin.end(); } }
      }
    });
    child.stderr.on('data', (b) => { err += b; });
    child.on('close', () => resolve(calls.map((_, i) => results[i + 2])));
    child.on('error', reject);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'garmin-e2e', version: '0' } } }) + '\n');
    calls.forEach((c, i) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i + 2, method: 'tools/call', params: c }) + '\n'));
    setTimeout(() => { child.kill(); reject(new Error(`timeout; stderr: ${err}`)); }, 30000).unref();
  });
}
const body = (r) => { assert.ok(!r.error, JSON.stringify(r.error)); return r.result.structuredContent ?? JSON.parse(r.result.content[0].text); };
/** get_health_metrics answers { <metric>: { points: [{date, value}] } }. */
const series = (r, metric) => { const b = body(r); assert.ok(b[metric], `no ${metric} in ${Object.keys(b)}`); return b[metric].points; };

const cli = (env, args, input) => new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(HERE, 'server.mjs'), ...args], { env: { PATH: process.env.PATH, ...env } });
  let out = '', err = '';
  child.stdout.on('data', (b) => { out += b; });
  child.stderr.on('data', (b) => { err += b; });
  child.on('close', (code) => resolve({ code, out, err }));
  child.stdin.end(input ?? '');
});

test('CLI: garmin auth checks the key with Garmin before saving it, owner-only; a refused key is not saved', async () => {
  const fake = await startFakeGarmin();
  const home = tmp('auth-home'), keyFile = path.join(tmp('auth-key'), 'nested', 'key');
  const env = { HOME: home, HEALTH_GARMIN_DIR: tmp('auth-g'), GARMIN_PERSONAL_API_KEY_FILE: keyFile, GARMIN_PERSONAL_API_BASE_URL: fake.base };
  try {
    const bad = await cli(env, ['garmin', 'auth'], 'not-the-key\n');
    assert.equal(bad.code, 1);
    assert.match(bad.err, /refused/);
    assert.ok(!fs.existsSync(keyFile), 'a refused key is never written');
    const ok = await cli(env, ['garmin', 'auth'], `${KEY}\n`);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(fs.readFileSync(keyFile, 'utf8').trim(), KEY);
    if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    assert.doesNotMatch(ok.out + ok.err, new RegExp(KEY), 'the key is never printed');
  } finally { await fake.close(); }
});

test('end to end: garmin sync, then the server\'s tools read Garmin beside Apple Health over MCP', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const acts = [activity(7001, 'running', `${day(2)} 07:00:00`, 0, 2700), activity(7002, 'lap_swimming', `${day(3)} 18:00:00`, 0, 1800)];
  const fake = await startFakeGarmin({ activities: acts, from: day(40), to: today });
  const data = tmp('e2e-data'), gdir = tmp('e2e-garmin'), home = tmp('e2e-home');
  // An Apple Health export: steps on two days, SDNN, and the same run Garmin Connect wrote into Apple Health.
  fs.writeFileSync(path.join(data, '.health-cache.json'), JSON.stringify({
    step_count: { unit: 'count', cumulative: true, daily: [{ d: day(2), v: 11111 }, { d: day(1), v: 12222 }] },
    heart_rate_variability: { unit: 'ms', cumulative: false, daily: [{ d: day(2), v: 40 }] },
  }));
  fs.writeFileSync(path.join(data, '.health-workouts-cache.json'), JSON.stringify([
    { id: 'hk-run', name: 'Running', activityType: 37, start: `${day(2)}T07:00:20+00:00`, end: `${day(2)}T07:44:50+00:00`, duration: 2670, source: 'Garmin' },
  ]));
  const env = { HOME: home, HEALTH_DATA_DIR: data, HEALTH_GARMIN_DIR: gdir, GARMIN_PERSONAL_API_KEY: KEY, GARMIN_PERSONAL_API_BASE_URL: fake.base, HEALTH_GARMIN_SYNC_HOURS: '168' };
  try {
    const sync = await cli(env, ['garmin', 'sync', '--days', '30']);
    assert.equal(sync.code, 0, sync.err);
    const s = JSON.parse(sync.out);
    assert.equal(s.synced, true);
    assert.equal(s.fetched.summaries, 30);
    const [steps, rmssd, sdnn, wk, st, tools] = await rpc(env, [
      { name: 'get_health_metrics', arguments: { metric: 'step_count', start: day(5), end: day(1), granularity: 'day' } },
      { name: 'get_health_metrics', arguments: { metric: 'rmssd', start: day(5), end: day(1), granularity: 'day' } },
      { name: 'get_health_metrics', arguments: { metric: 'heart_rate_variability', granularity: 'day' } },
      { name: 'get_workouts', arguments: { start: day(5) } },
      { name: 'get_mcp_status', arguments: {} },
      { name: 'list_metrics', arguments: {} },
    ]);
    const pts = Object.fromEntries(series(steps, 'step_count').map((p) => [p.date, p.value]));
    assert.equal(pts[day(2)], 11111, 'Apple Health wins on a day it has');
    assert.equal(pts[day(1)], 12222);
    assert.equal(pts[day(3)], dayValues(day(3)).steps, 'Garmin fills a day Apple Health has nothing for');
    const r = series(rmssd, 'heart_rate_variability_rmssd');   // asked for "rmssd": its own metric
    assert.equal(r.length, 5);
    assert.equal(r.find((p) => p.date === day(2)).value, dayValues(day(2)).hrv);
    assert.deepEqual(series(sdnn, 'heart_rate_variability').map((p) => p.value), [40], 'SDNN is Apple Health\'s alone');
    const w = body(wk);
    assert.equal(w.summary.count, 2, 'the run Garmin also wrote into Apple Health is one workout');
    const run = w.workouts.find((x) => x.activityType === 37);
    assert.equal(run.alsoRecordedBy.length, 1);
    assert.deepEqual(new Set([run.source, run.alsoRecordedBy[0].source]), new Set(['Garmin', 'Garmin Connect']));
    assert.equal(w.workouts.find((x) => x.activityType === 46).source, 'Garmin Connect');
    const g1 = body(st).garmin;
    assert.equal(g1.synced, true);
    assert.equal(g1.days, 30);
    assert.equal(g1.activities, 2);
    assert.ok(body(tools).metrics.some((m) => m.name === 'garmin_body_battery_high'));
  } finally { await fake.close(); }
});

test('end to end: with a key and no cache, the running server syncs Garmin in the background by itself', async () => {
  const fake = await startFakeGarmin({ from: '2026-01-01', to: '2027-12-31' });
  const data = tmp('bg-data'), gdir = tmp('bg-garmin'), home = tmp('bg-home');
  fs.writeFileSync(path.join(data, '.health-cache.json'), JSON.stringify({}));
  const child = spawn(process.execPath, [path.join(HERE, 'server.mjs')], { env: { PATH: process.env.PATH, HOME: home, HEALTH_DATA_DIR: data, HEALTH_GARMIN_DIR: gdir, GARMIN_PERSONAL_API_KEY: KEY, GARMIN_PERSONAL_API_BASE_URL: fake.base } });
  let err = '';
  child.stderr.on('data', (b) => { err += b; });
  try {
    for (let i = 0; i < 100 && !fs.existsSync(g.cacheFile(gdir)); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(fs.existsSync(g.cacheFile(gdir)), `no background sync; stderr: ${err}`);
    for (let i = 0; i < 50 && !/garmin: synced/.test(err); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(err, /garmin: synced/);
    assert.equal(Object.keys(g.loadCache(gdir).summaries).length, 90, 'the first background sync reaches back 90 days');
    assert.doesNotMatch(err, new RegExp(KEY));
  } finally { child.kill(); await fake.close(); }
});

test('end to end: without a key Garmin stays off and says how to set it up; HEALTH_GARMIN=0 hides a synced cache', async () => {
  const data = tmp('e2e2-data'), home = tmp('e2e2-home'), gdir = tmp('e2e2-garmin');
  fs.writeFileSync(path.join(data, '.health-cache.json'), JSON.stringify({ step_count: { unit: 'count', cumulative: true, daily: [{ d: '2026-11-01', v: 5 }] } }));
  const noKey = await cli({ HOME: home, HEALTH_DATA_DIR: data, HEALTH_GARMIN_DIR: gdir }, ['garmin', 'sync']);
  assert.equal(noKey.code, 1);
  assert.match(JSON.parse(noKey.out).setup.join(' '), /Personal API/);
  const [st] = await rpc({ HOME: home, HEALTH_DATA_DIR: data, HEALTH_GARMIN_DIR: gdir }, [{ name: 'get_mcp_status', arguments: {} }]);
  assert.equal(body(st).garmin.configured, false);
  assert.ok(Array.isArray(body(st).garmin.setup));
  fs.writeFileSync(g.cacheFile(gdir), JSON.stringify({ version: 1, summaries: { '2026-11-02': { calendarDate: '2026-11-02', movement: { steps: { value: 9 } } } }, hrv: {}, sleep: {}, weight: {}, activities: {} }));
  const [on, off] = await Promise.all([
    rpc({ HOME: home, HEALTH_DATA_DIR: data, HEALTH_GARMIN_DIR: gdir }, [{ name: 'get_health_metrics', arguments: { metric: 'step_count', granularity: 'day' } }]),
    rpc({ HOME: home, HEALTH_DATA_DIR: data, HEALTH_GARMIN_DIR: gdir, HEALTH_GARMIN: '0' }, [{ name: 'get_health_metrics', arguments: { metric: 'step_count', granularity: 'day' } }]),
  ]);
  assert.equal(series(on[0], 'step_count').length, 2);
  assert.equal(series(off[0], 'step_count').length, 1);
});

test('demo mode never mixes in Garmin and refuses to sync', async () => {
  const gdir = tmp('demo-garmin'), home = tmp('demo-home');
  fs.writeFileSync(g.cacheFile(gdir), JSON.stringify({ version: 1, summaries: { '2026-08-10': { calendarDate: '2026-08-10', movement: { steps: { value: 1 } } } }, hrv: {}, sleep: {}, weight: {}, activities: {} }));
  const env = { HOME: home, HEALTH_DEMO: '1', HEALTH_GARMIN_DIR: gdir, GARMIN_PERSONAL_API_KEY: KEY };
  const sync = await cli(env, ['garmin', 'sync']);
  assert.equal(sync.code, 1);
  assert.match(sync.err, /demo mode/);
  const [st] = await rpc(env, [{ name: 'get_mcp_status', arguments: {} }]);
  assert.equal(body(st).garmin, undefined);
});

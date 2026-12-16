// Hevy through the user's own API key (hevy.mjs): key handling, paging, events with deletes, 429,
// mapping, the duplicate rule with a Watch strength workout, the strength-log merge, and end-to-end
// runs of the real server over MCP stdio against a fake Hevy over real HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `hx-hevy-${p}-`));
// In-process reads (getStrengthLog) use these; set before the store is imported.
const DATA = tmp('data'), HDIR = tmp('dir');
process.env.HEALTH_DATA_DIR = DATA;
process.env.HEALTH_HEVY_DIR = HDIR;
process.env.HEALTH_GARMIN = '0';
process.env.TZ = 'UTC';
const h = await import('./hevy.mjs');
const { dedupWorkouts } = await import('./garmin.mjs');
const ev = await import('./events.mjs');
const { startFakeHevy, hevyWorkout } = await import('./test/hevy-fake.mjs');
const KEY = 'test-hevy-key';

const SQUAT = { title: 'Squat (Barbell)', note: 'Belt on top sets', sets: [['warmup', 60, 5], ['normal', 100, 5, 8], ['dropset', 80, 8], ['failure', 100, 3]] };
const PULLUP = { title: 'Pull Up', superset: 0, sets: [['normal', null, 10], ['normal', null, 8]] };

// ---- key and base URL -----------------------------------------------------------------------

test('key: env first, then an owner-only file; a file others can read is refused; none means not configured', () => {
  assert.equal(h.resolveKey({ HEVY_API_KEY: ' abc ' }).key, 'abc');
  const d = tmp('key'); const f = path.join(d, 'k');
  fs.writeFileSync(f, 'from-file\n', { mode: 0o600 }); fs.chmodSync(f, 0o600);
  assert.equal(h.resolveKey({ HEVY_API_KEY_FILE: f }).key, 'from-file');
  if (process.platform !== 'win32') {
    fs.chmodSync(f, 0o644);
    assert.throws(() => h.resolveKey({ HEVY_API_KEY_FILE: f }), /readable by other users.*chmod 600/);
    fs.chmodSync(f, 0o600);
  }
  assert.throws(() => h.resolveKey({ HEVY_API_KEY_FILE: path.join(d, 'missing') }), /cannot be read/);
  fs.writeFileSync(f, ' \n');
  assert.throws(() => h.resolveKey({ HEVY_API_KEY_FILE: f }), /empty/);
  assert.equal(h.resolveKey({ HEALTH_HEVY: '0', HEVY_API_KEY: 'x' }).key, null);
  assert.equal(h.resolveKey({}, { read: () => { throw Object.assign(new Error('no'), { code: 'ENOENT' }); } }).key, null);
});

test('the key is only ever sent to api.hevyapp.com or this machine', () => {
  assert.equal(h.baseUrl({}), 'https://api.hevyapp.com');
  assert.equal(h.baseUrl({ HEVY_API_BASE_URL: 'http://127.0.0.1:9001/' }), 'http://127.0.0.1:9001');
  for (const bad of ['https://evil.example', 'http://api.hevyapp.com', 'https://api.hevyapp.com.evil.io', 'http://10.0.0.5:80']) {
    assert.throws(() => h.baseUrl({ HEVY_API_BASE_URL: bad }), /must be/);
  }
});

// ---- client ---------------------------------------------------------------------------------

test('an invalid key gives a clear error that says how to fix it and never echoes the key', async () => {
  const fake = await startFakeHevy();
  try {
    const c = new h.HevyClient({ apiKey: 'wrong-SECRET', base: fake.base });
    const e = await c.verify().catch((x) => x);
    assert.equal(e.kind, 'key_refused');
    assert.match(e.message, /Settings > Developer/);
    assert.match(e.message, /Hevy Pro/);
    assert.doesNotMatch(e.message, /SECRET/);
    const s = await h.syncHevy({ client: c, dir: tmp('bad') }).catch((x) => x);
    assert.equal(s.kind, 'key_refused');
    assert.ok(!fs.existsSync(h.cacheFile(tmp('bad2'))));
  } finally { await fake.close(); }
  const free = await startFakeHevy({ pro: false });
  try {
    await assert.rejects(() => new h.HevyClient({ apiKey: KEY, base: free.base }).verify(), /Hevy Pro/);
  } finally { await free.close(); }
});

test('429 honours Retry-After and retries; 5xx backs off; a third failure is reported', async () => {
  const waits = [], behaviour = {};
  const fake = await startFakeHevy({ behaviour, workouts: [hevyWorkout('w1', '2026-12-01T10:00:00Z', 60, [SQUAT])] });
  try {
    const c = new h.HevyClient({ apiKey: KEY, base: fake.base, sleep: async (ms) => { waits.push(ms); } });
    behaviour.next = [(q, s) => { s.writeHead(429, { 'Retry-After': '42' }); s.end(); }, (q, s) => { s.writeHead(503); s.end(); }];
    const r = await c.get('/v1/workouts', { page: 1, pageSize: 10 });
    assert.equal(r.workouts.length, 1);
    assert.deepEqual(waits, [42000, 2000]);
    assert.equal(c.requests, 3);
    behaviour.next = [0, 1, 2].map(() => (q, s) => { s.writeHead(429); s.end(); });
    await assert.rejects(() => c.get('/v1/workouts'), /rate-limiting/);
  } finally { await fake.close(); }
});

// ---- sync -----------------------------------------------------------------------------------

const many = (n) => Array.from({ length: n }, (_, i) => hevyWorkout(`w${i}`, new Date(Date.UTC(2026, 9, 1 + i, 17)).toISOString(), 55, [SQUAT]));

test('first sync pages through every workout, 10 a page, GET only, media and routine fields dropped, owner-only cache', async () => {
  const fake = await startFakeHevy({ workouts: many(23) });
  const dir = tmp('page');
  try {
    const c = new h.HevyClient({ apiKey: KEY, base: fake.base });
    const r = await h.syncHevy({ client: c, dir, now: Date.parse('2026-12-01T00:00:00Z') });
    assert.equal(r.mode, 'full');
    assert.equal(r.workouts, 23);
    assert.equal(r.requests, 3);
    assert.deepEqual(fake.calls.map((x) => [x.method, x.path, x.query.page, x.query.pageSize]),
      [['GET', '/v1/workouts', '1', '10'], ['GET', '/v1/workouts', '2', '10'], ['GET', '/v1/workouts', '3', '10']]);
    assert.ok(fake.calls.every((x) => x.key === KEY));
    const cache = h.loadCache(dir);
    assert.equal(Object.keys(cache.workouts).length, 23);
    const w = cache.workouts.w0;
    assert.equal(w.media, undefined);
    assert.equal(w.routine_id, undefined);
    assert.equal(w.exercises[0].notes, 'Belt on top sets', 'pinned notes are kept as text');
    if (process.platform !== 'win32') assert.equal(fs.statSync(h.cacheFile(dir)).mode & 0o777, 0o600);
    assert.equal(cache.eventsSince, '2026-12-01T00:00:00.000Z');
  } finally { await fake.close(); }
});

test('an account with no workouts syncs to an empty cache (Hevy answers 404 past the last page)', async () => {
  const fake = await startFakeHevy({ workouts: [] });
  try {
    const r = await h.syncHevy({ client: new h.HevyClient({ apiKey: KEY, base: fake.base }), dir: tmp('empty') });
    assert.equal(r.workouts, 0);
  } finally { await fake.close(); }
});

test('later syncs read events since the last one: edits replace, deletes remove, paging through events', async () => {
  const base = many(3);
  const edited = { ...base[1], title: 'Edited', exercises: [{ ...base[1].exercises[0], sets: [{ index: 0, type: 'normal', weight_kg: 120, reps: 3 }] }] };
  const added = Array.from({ length: 11 }, (_, i) => hevyWorkout(`n${i}`, new Date(Date.UTC(2026, 10, 1 + i, 7)).toISOString(), 40, [PULLUP]));
  const events = [
    { at: '2026-11-01T00:00:00Z', type: 'updated', workout: base[0] },   // before `since`: not served again
    { at: '2026-12-02T09:00:00Z', type: 'updated', workout: edited },
    { at: '2026-12-02T10:00:00Z', type: 'deleted', id: 'w2', deleted_at: '2026-12-02T10:00:00Z' },
    { at: '2026-12-02T10:00:00Z', type: 'deleted', id: 'never-synced' },
    ...added.map((w) => ({ at: '2026-12-02T11:00:00Z', type: 'updated', workout: w })),
  ];
  const fake = await startFakeHevy({ workouts: base, events });
  const dir = tmp('events');
  try {
    const c = new h.HevyClient({ apiKey: KEY, base: fake.base });
    await h.syncHevy({ client: c, dir, now: Date.parse('2026-12-02T08:00:00Z') });
    fake.calls.length = 0;
    const r = await h.syncHevy({ client: new h.HevyClient({ apiKey: KEY, base: fake.base }), dir, now: Date.parse('2026-12-03T08:00:00Z') });
    assert.equal(r.mode, 'events');
    assert.deepEqual(r.fetched, { updated: 12, deleted: 1 });
    assert.ok(fake.calls.every((x) => x.path === '/v1/workouts/events'));
    assert.equal(fake.calls[0].query.since, '2026-12-02T07:55:00.000Z', 'since is the last sync, minus a small overlap');
    assert.equal(fake.calls.length, 2, '12 events in two pages');
    const cache = h.loadCache(dir);
    assert.deepEqual(Object.keys(cache.workouts).sort(), ['n0', 'n1', 'n10', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9', 'w0', 'w1']);
    assert.equal(cache.workouts.w1.title, 'Edited');
    assert.equal(cache.workouts.w1.exercises[0].sets[0].weight_kg, 120);
    const full = await h.syncHevy({ client: new h.HevyClient({ apiKey: KEY, base: fake.base }), dir, full: true });
    assert.equal(full.mode, 'full');
    assert.equal(full.workouts, 3, '--full rebuilds the cache from /v1/workouts');
  } finally { await fake.close(); }
});

// ---- mapping --------------------------------------------------------------------------------

test('a Hevy workout is a strength workout record with its sets: warm-ups apart, dropset and failure working, kg', () => {
  const w = h.workoutFromHevy(h.trimWorkout(hevyWorkout('abc', '2026-12-01T10:00:00Z', 62, [SQUAT, PULLUP])));
  assert.equal(w.id, 'hevy:abc');
  assert.equal(w.source, 'Hevy');
  assert.equal(w.activityType, 50);
  assert.equal(w.name, 'Strength');
  assert.equal(w.start, '2026-12-01T10:00:00Z');
  assert.equal(w.duration, 62 * 60);
  const [sq, pu] = w.strength.exercises;
  assert.deepEqual(sq.sets, [
    { reps: 5, kg: 60, kind: 'warmup' },
    { reps: 5, kg: 100, kind: 'working', rpe: 8 },
    { reps: 8, kg: 80, kind: 'working', hevyType: 'dropset' },
    { reps: 3, kg: 100, kind: 'working', hevyType: 'failure' },
  ]);
  assert.equal(sq.volumeKg, 500 + 640 + 300, 'volume counts working sets only');
  assert.equal(sq.bestEstimateKg, 116.7, 'Epley over working sets of 10 reps or fewer');
  assert.deepEqual(pu.sets[0], { reps: 10, kind: 'working' }, 'bodyweight: no kg, never 0');
  assert.equal(pu.supersetId, 0);
  assert.equal(w.strength.workingSets, 5);
  assert.equal(h.workoutFromHevy({ id: 'x', start_time: 'nope' }), null);
});

// ---- the duplicate rule ---------------------------------------------------------------------

const hevyRec = (id, start, min) => h.workoutFromHevy(h.trimWorkout(hevyWorkout(id, start, min, [SQUAT])));
const watch = (id, type, start, min, extra = {}) => ({ id, name: type === 20 ? 'Functional Strength Training' : 'Strength', activityType: type, start,
  end: new Date(Date.parse(start) + min * 60000).toISOString(), duration: min * 60, source: 'Apple Watch', activeEnergyBurned: 310, avgHeartRate: 118, ...extra });

test('dedup: a Watch functional strength workout wins over the Hevy copy and carries its sets', () => {
  const out = dedupWorkouts([watch('hk1', 20, '2026-12-01T09:58:00Z', 66), hevyRec('a', '2026-12-01T10:00:00Z', 60)]);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'hk1');
  assert.equal(out[0].activeEnergyBurned, 310);
  assert.equal(out[0].strength.source, 'Hevy');
  assert.equal(out[0].strength.exercises[0].sets.length, 4, 'the sets are on the winner, not only under alsoRecordedBy');
  assert.deepEqual(out[0].alsoRecordedBy.map((x) => x.id), ['hevy:a']);
  assert.deepEqual(dedupWorkouts(out), out, 'idempotent');
});

test('dedup: traditional strength matches too; Hevy\'s own Apple Health envelope wins over the API copy; other types never merge', () => {
  const trad = dedupWorkouts([watch('hk2', 50, '2026-12-02T10:00:00Z', 60), hevyRec('b', '2026-12-02T10:05:00Z', 50)]);
  assert.equal(trad.length, 1);
  assert.equal(trad[0].strength.hevyWorkoutId, 'b');
  // Hevy's Apple Health sync writes the envelope with source "Hevy": the same session, not a second one.
  const env = { ...watch('hk3', 50, '2026-12-03T18:00:00Z', 45), source: 'Hevy', avgHeartRate: undefined };
  const viaHealth = dedupWorkouts([env, hevyRec('c', '2026-12-03T18:00:00Z', 45)]);
  assert.equal(viaHealth.length, 1);
  assert.equal(viaHealth[0].id, 'hk3', 'the Apple Health copy (energy) wins over the API copy');
  assert.ok(viaHealth[0].strength);
  const run = { ...watch('hk4', 37, '2026-12-04T07:00:00Z', 60), name: 'Running' };
  assert.equal(dedupWorkouts([run, hevyRec('d', '2026-12-04T07:00:00Z', 60)]).length, 2, 'a run is never a lifting session');
  assert.equal(dedupWorkouts([watch('hk5', 20, '2026-12-05T07:00:00Z', 60), hevyRec('e', '2026-12-05T07:40:00Z', 60)]).length, 2, 'less than half overlap: two sessions');
  // Without Hevy in the pair the rule is unchanged: functional and traditional stay apart.
  assert.equal(dedupWorkouts([watch('x1', 20, '2026-12-06T07:00:00Z', 60), { ...watch('x2', 50, '2026-12-06T07:00:00Z', 60), source: 'Garmin Connect' }]).length, 2);
});

// ---- get_strength_log -----------------------------------------------------------------------

let tick = 0;
function writeAt(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj));
  const t = new Date(Date.UTC(2026, 9, 1) + ++tick * 1000);
  fs.utimesSync(file, t, t);
}
const hevyCacheWith = (list) => ({ version: 1, source: 'Hevy', syncedAt: '2026-12-10T00:00:00.000Z', eventsSince: '2026-12-10T00:00:00.000Z', workouts: Object.fromEntries(list.map((w) => [w.id, h.trimWorkout(w)])) });

test('strength log: Hevy sessions join the app log tagged source Hevy; one overlapping an app session by half or more is skipped', async () => {
  writeAt(path.join(DATA, 'health-strength.json'), { schema: 1, unit: 'kg', formula: 'strength-v1', writtenAt: '2026-12-09T00:00:00Z', sessions: [
    { id: 'app1', start: '2026-12-01T10:10:00+00:00', day: '2026-12-01', minutes: 50, volumeKg: 1000, workingSets: 3,
      exercises: [{ name: 'Back squat', volumeKg: 1000, sets: [{ reps: 5, kg: 100, kind: 'working' }] }] },
    { id: 'app2', start: '2026-12-03T18:00:00+00:00', day: '2026-12-03', volumeKg: 500, workingSets: 1,
      exercises: [{ name: 'Bench press', volumeKg: 500, sets: [{ reps: 5, kg: 100, kind: 'working' }] }] },
  ], records: [{ exercise: 'Back squat', bestEstimateKg: 116.7, sessions: 1 }] });
  writeAt(h.cacheFile(HDIR), hevyCacheWith([
    hevyWorkout('dup', '2026-12-01T10:00:00Z', 60, [SQUAT]),          // 50 of 50 minutes inside app1: skipped
    hevyWorkout('dup2', '2026-12-03T18:10:00Z', 60, [SQUAT]),         // app2 has no minutes: compared over Hevy's 60, 50 min overlap: skipped
    hevyWorkout('keep', '2026-12-02T07:00:00Z', 45, [SQUAT, PULLUP]),
    hevyWorkout('late', '2026-12-04T23:30:00Z', 30, [PULLUP]),
  ]));
  const r = await ev.getStrengthLog({});
  assert.equal(r.available, true);
  assert.deepEqual(r.sessions.map((s) => s.id), ['app1', 'hevy:keep', 'app2', 'hevy:late']);
  const k = r.sessions[1];
  assert.equal(k.source, 'Hevy');
  assert.equal(k.day, '2026-12-02');
  assert.equal(k.minutes, 45);
  assert.deepEqual(k.exercises[0].sets.map((s) => s.kind), ['warmup', 'working', 'working', 'working']);
  assert.equal(k.exercises[0].sets[1].kg, 100);
  assert.equal(r.sessions[0].source, undefined, 'app sessions are unchanged');
  assert.deepEqual(r.hevy, { sessions: 2, skippedAsDuplicate: 2, syncedAt: '2026-12-10T00:00:00.000Z' });
  assert.match(r.note, /source "Hevy"/);
  assert.deepEqual(r.exercises.find((e) => e.name === 'Squat (Barbell)'), { name: 'Squat (Barbell)', sessions: 1 });
  const f = await ev.getStrengthLog({ exercise: 'pull up' });
  assert.deepEqual(f.sessions.map((s) => s.id), ['hevy:keep', 'hevy:late']);
});

test('strength log: with Hevy and no in-app file the answer is Hevy alone; with neither it is available:false', async () => {
  fs.rmSync(path.join(DATA, 'health-strength.json'), { force: true });
  const r = await ev.getStrengthLog({});
  assert.equal(r.available, true);
  assert.equal(r.count, 4);
  assert.ok(r.sessions.every((s) => s.source === 'Hevy'));
  assert.match(r.note, /every session here is from Hevy/);
  assert.doesNotMatch(r.note, /Logged by hand in the MetricBridge app/);
  process.env.HEALTH_HEVY = '0';
  try {
    const off = await ev.getStrengthLog({});
    assert.equal(off.available, false, 'HEALTH_HEVY=0 hides a synced cache');
  } finally { delete process.env.HEALTH_HEVY; }
  fs.rmSync(h.cacheFile(HDIR));
  assert.equal((await ev.getStrengthLog({})).available, false);
});

// ---- end to end: the real server over MCP stdio ----------------------------------------------

function rpc(env, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(HERE, 'server.mjs')], { env: { PATH: process.env.PATH, TZ: 'UTC', HEALTH_GARMIN: '0', ...env } });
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
        if (want.has(m.id)) { results[m.id] = m; if (Object.keys(results).length === want.size) child.stdin.end(); }
      }
    });
    child.stderr.on('data', (b) => { err += b; });
    child.on('close', () => resolve({ results: calls.map((_, i) => results[i + 2]), err }));
    child.on('error', reject);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'hevy-e2e', version: '0' } } }) + '\n');
    calls.forEach((c, i) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i + 2, method: 'tools/call', params: c }) + '\n'));
    setTimeout(() => { child.kill(); reject(new Error(`timeout; stderr: ${err}`)); }, 30000).unref();
  });
}
const body = (r) => { assert.ok(!r.error, JSON.stringify(r.error)); return r.result.structuredContent ?? JSON.parse(r.result.content[0].text); };
const cli = (env, args, input) => new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(HERE, 'server.mjs'), ...args], { env: { PATH: process.env.PATH, TZ: 'UTC', HEALTH_GARMIN: '0', ...env } });
  let out = '', err = '';
  child.stdout.on('data', (b) => { out += b; });
  child.stderr.on('data', (b) => { err += b; });
  child.on('close', (code) => resolve({ code, out, err }));
  child.stdin.end(input ?? '');
});

test('end to end: hevy sync, then get_workouts grafts the sets onto the Watch workout and get_strength_log lists them', async () => {
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const fake = await startFakeHevy({ workouts: [hevyWorkout('e1', `${day(2)}T17:00:00Z`, 60, [SQUAT, PULLUP]), hevyWorkout('e2', `${day(1)}T17:00:00Z`, 50, [SQUAT])] });
  const data = tmp('e2e-data'), dir = tmp('e2e-dir'), home = tmp('e2e-home');
  fs.writeFileSync(path.join(data, '.health-cache.json'), JSON.stringify({}));
  fs.writeFileSync(path.join(data, '.health-workouts-cache.json'), JSON.stringify([watch('hk-watch', 20, `${day(2)}T16:58:00Z`, 63)]));
  const env = { HOME: home, HEALTH_DATA_DIR: data, HEALTH_HEVY_DIR: dir, HEVY_API_KEY: KEY, HEVY_API_BASE_URL: fake.base, HEALTH_HEVY_SYNC_HOURS: '168' };
  try {
    const sync = await cli(env, ['hevy', 'sync']);
    assert.equal(sync.code, 0, sync.err);
    const s = JSON.parse(sync.out);
    assert.equal(s.synced, true);
    assert.equal(s.workouts, 2);
    const { results: [wk, wkDetail, log, st] } = await rpc(env, [
      { name: 'get_workouts', arguments: { start: day(5) } },
      { name: 'get_workouts', arguments: { start: day(5), detail: true } },
      { name: 'get_strength_log', arguments: {} },
      { name: 'get_mcp_status', arguments: {} },
    ]);
    const w = body(wk);
    assert.equal(w.summary.count, 2);
    const merged = w.workouts.find((x) => x.id === 'hk-watch');
    assert.equal(merged.alsoRecordedBy[0].source, 'Hevy');
    assert.deepEqual(merged.strength.exercises.map((e) => [e.name, e.sets, e.workingSets]), [['Squat (Barbell)', 4, 3], ['Pull Up', 2, 2]], 'a per-exercise summary by default');
    assert.equal(merged.alsoRecordedBy[0].strength, undefined, 'not repeated under alsoRecordedBy');
    assert.equal(w.detailAvailable, 2);
    const full = body(wkDetail).workouts.find((x) => x.id === 'hk-watch');
    assert.equal(full.strength.exercises[0].sets[1].kg, 100);
    const alone = w.workouts.find((x) => x.id === 'hevy:e2');
    assert.equal(alone.source, 'Hevy');
    const l = body(log);
    assert.equal(l.available, true);
    assert.deepEqual(l.sessions.map((x) => [x.id, x.source]), [['hevy:e1', 'Hevy'], ['hevy:e2', 'Hevy']]);
    const hs = body(st).hevy;
    assert.equal(hs.configured, true);
    assert.equal(hs.synced, true);
    assert.equal(hs.workouts, 2);
    assert.ok(fake.calls.every((c) => c.method === 'GET'), 'read-only: no write endpoint is ever called');
    assert.doesNotMatch(sync.out + sync.err, new RegExp(KEY));
  } finally { await fake.close(); }
});

test('end to end: with a key and no cache the running server syncs Hevy in the background', async () => {
  const fake = await startFakeHevy({ workouts: many(4) });
  const data = tmp('bg-data'), dir = tmp('bg-dir'), home = tmp('bg-home');
  fs.writeFileSync(path.join(data, '.health-cache.json'), JSON.stringify({}));
  const child = spawn(process.execPath, [path.join(HERE, 'server.mjs')], { env: { PATH: process.env.PATH, HOME: home, HEALTH_GARMIN: '0', HEALTH_DATA_DIR: data, HEALTH_HEVY_DIR: dir, HEVY_API_KEY: KEY, HEVY_API_BASE_URL: fake.base } });
  let err = '';
  child.stderr.on('data', (b) => { err += b; });
  try {
    for (let i = 0; i < 100 && !/hevy: synced/.test(err); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(err, /hevy: synced \(full, 4 updated/);
    assert.equal(Object.keys(h.loadCache(dir).workouts).length, 4);
    assert.doesNotMatch(err, new RegExp(KEY));
  } finally { child.kill(); await fake.close(); }
});

test('missing key: no sync, no network, tools unchanged, status says how to set it up', async () => {
  const data = tmp('nokey-data'), dir = tmp('nokey-dir'), home = tmp('nokey-home');
  fs.writeFileSync(path.join(data, '.health-cache.json'), JSON.stringify({}));
  fs.writeFileSync(path.join(data, '.health-workouts-cache.json'), JSON.stringify([watch('hk', 20, '2026-12-01T10:00:00Z', 60)]));
  const env = { HOME: home, HEALTH_DATA_DIR: data, HEALTH_HEVY_DIR: dir };
  const sync = await cli(env, ['hevy', 'sync']);
  assert.equal(sync.code, 1);
  assert.match(JSON.parse(sync.out).setup.join(' '), /Settings > Developer/);
  const { results: [st, wk, log] } = await rpc(env, [
    { name: 'get_mcp_status', arguments: {} },
    { name: 'get_workouts', arguments: {} },
    { name: 'get_strength_log', arguments: {} },
  ]);
  assert.equal(body(st).hevy.configured, false);
  assert.equal(body(st).hevy.synced, false);
  assert.deepEqual(body(wk).workouts.map((w) => w.id), ['hk']);
  assert.equal(body(wk).workouts[0].strength, undefined);
  assert.equal(body(log).available, false);
  assert.ok(!fs.existsSync(h.cacheFile(dir)));
});

test('CLI: hevy auth checks the key with Hevy before saving it, owner-only; a refused key is not saved', async () => {
  const fake = await startFakeHevy();
  const home = tmp('auth-home'), keyFile = path.join(tmp('auth-key'), 'nested', 'key');
  const env = { HOME: home, HEALTH_HEVY_DIR: tmp('auth-dir'), HEVY_API_KEY_FILE: keyFile, HEVY_API_BASE_URL: fake.base };
  try {
    const bad = await cli(env, ['hevy', 'auth'], 'not-the-key\n');
    assert.equal(bad.code, 1);
    assert.match(bad.err, /refused the API key/);
    assert.ok(!fs.existsSync(keyFile), 'a refused key is never written');
    const ok = await cli(env, ['hevy', 'auth'], `${KEY}\n`);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(fs.readFileSync(keyFile, 'utf8').trim(), KEY);
    if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    assert.doesNotMatch(ok.out + ok.err, new RegExp(KEY), 'the key is never printed');
  } finally { await fake.close(); }
});

test('demo mode never mixes in Hevy and refuses to sync', async () => {
  const dir = tmp('demo-dir'), home = tmp('demo-home');
  writeAt(h.cacheFile(dir), hevyCacheWith([hevyWorkout('d1', '2026-08-10T10:00:00Z', 60, [SQUAT])]));
  const env = { HOME: home, HEALTH_DEMO: '1', HEALTH_HEVY_DIR: dir, HEVY_API_KEY: KEY };
  const sync = await cli(env, ['hevy', 'sync']);
  assert.equal(sync.code, 1);
  assert.match(sync.err, /demo mode/);
  const { results: [st, wk] } = await rpc(env, [{ name: 'get_mcp_status', arguments: {} }, { name: 'get_workouts', arguments: { limit: 200 } }]);
  assert.equal(body(st).hevy, undefined);
  assert.ok(!body(wk).workouts.some((w) => w.source === 'Hevy'));
});

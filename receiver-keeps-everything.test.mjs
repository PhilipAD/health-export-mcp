// 1.18.0: the LAN receiver keeps everything the app writes to iCloud, and the tools surface it.
//
// Found by the 2026-12-17 protocol parity audit (the "Remind me when Apple Watch is off" report):
// a LAN push lost `_meta` (worn state, licence marker, schema minor), `lo` / `hi`, `stale` / `asOf`,
// turned `v: null` (Watch not worn) into 0, and dropped workout `intervals` / `distancesByType`; the
// tools never surfaced worn state, lo / hi or stale at all, from either path; and the receiver had
// no route for six files the iCloud export writes (profile, cycles, tags, check-ins, readings,
// intraday). Every test but the last (a guard that must keep passing) fails on 1.17.0.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.TZ = 'Europe/London';
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hx-keeps-'));
process.env.HEALTH_DATA_DIR = DIR;
const receiver = await import('./receiver.mjs');
const store = await import('./healthstore.mjs');
const { handle } = await import('./server.mjs');

const TOKEN = 'PAIR-CODE-K';
const PORT = 27397;
const server = receiver.startReceiver({ dir: DIR, host: '127.0.0.1', port: PORT, token: TOKEN });
after(() => server.close());

function post(body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/health-cache', method: 'POST',
      headers: { 'content-type': 'application/json', 'x-health-token': TOKEN, 'content-length': Buffer.byteLength(data), host: '127.0.0.1' } }, (res) => {
      let buf = ''; res.on('data', (c) => { buf += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(buf) }));
    });
    req.on('error', reject); req.end(data);
  });
}
async function tool(name, args = {}) {
  let res;
  await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, (m) => { res = m; });
  assert.equal(res.result.isError, false, `${name} failed: ${res.result.content?.[0]?.text}`);
  return res.result.structuredContent;
}
const CACHE = path.join(DIR, '.health-cache.json');
const onDisk = (f = '.health-cache.json') => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
const bump = (f) => { const t = Date.now() / 1000 + Math.random() * 10 + 1; fs.utimesSync(f, t, t); };
const local = (ms) => { const t = new Date(ms); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; };
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

const NOW = Date.now();
const TODAY = local(NOW);
const day = (n) => local(NOW - n * 86400000);
const SEEN = Math.floor((NOW - 2 * 3600000) / 1000) * 1000;   // whole seconds, as the app writes it

// The cache exactly as the app writes it to iCloud (schema 1, minor 4), every optional key present.
const FIXTURE = {
  _meta: {
    schema: 1, schemaMinor: 4, app: '1.35', writtenAt: iso(NOW - 60000),
    watch: { state: 'not_worn', lastSeenAt: iso(SEEN), source: 'heart_rate' },
    license: { state: 'trial', daysRemaining: 3 },
  },
  blood_glucose: { unit: 'mg/dL', cumulative: false, daily: [
    { d: day(3), v: 112, lo: 48, hi: 190, src: 'Dexcom' },
    { d: day(2), v: 104, lo: 71, hi: 160, src: 'Dexcom', r: '2026-12-15T08:00:00Z' },
    { d: day(1), v: 99, lo: 80, hi: 140, src: 'Dexcom', by: { Dexcom: 99, 'Health app': 101 } },
  ] },
  heart_rate: { unit: 'count/min', cumulative: false, daily: [
    { d: day(2), v: 70, lo: 48, hi: 170, src: 'Apple Watch' },
    { d: day(1), v: null },
    { d: TODAY, v: 66, lo: 55, hi: 91, src: 'Apple Watch', stale: true, asOf: iso(SEEN) },
  ] },
  resting_heart_rate: { unit: 'count/min', cumulative: false, daily: [
    { d: day(3), v: 60 }, { d: day(2), v: 62 }, { d: day(1), v: null },
  ] },
  active_energy: { unit: 'kcal', cumulative: true, daily: [
    { d: day(1), v: 540, by: { 'Apple Watch': 500, iPhone: 40 } },
    { d: TODAY, v: 310, stale: true, asOf: iso(SEEN) },
  ] },
};

// ---- 1 + 2: the daily cache round-trips key for key ---------------------------------------------

test('an iCloud-shaped cache pushed over the LAN is stored key for key, _meta included', async () => {
  const r = await post(FIXTURE);
  assert.equal(r.status, 200);
  assert.equal(r.body.metrics, 4, '_meta is not counted as a metric');
  assert.deepEqual(onDisk(), FIXTURE);
});

test('v: null stays null (never 0), and a bad v is still dropped', () => {
  const out = receiver.sanitize({ m: { unit: 'x', daily: [
    { d: '2026-12-01', v: null }, { d: '2026-12-02', v: 'abc' }, { d: '2026-12-03' }, { d: '2026-12-04', v: 0 },
  ] } });
  assert.deepEqual(out.m.daily, [{ d: '2026-12-01', v: null }, { d: '2026-12-04', v: 0 }]);
});

test('lo/hi/stale/asOf are validated, anything else is dropped', () => {
  const out = receiver.sanitize({ m: { daily: [
    { d: '2026-12-01', v: 1, lo: 'low', hi: Infinity, stale: 'yes', asOf: 'yesterday', x: 1 },
    { d: '2026-12-02', v: 1, lo: 0.5, hi: 2, stale: false, asOf: '2026-12-02T10:00:00+01:00' },
  ] } });
  assert.deepEqual(out.m.daily, [
    { d: '2026-12-01', v: 1 },
    { d: '2026-12-02', v: 1, lo: 0.5, hi: 2, stale: false, asOf: '2026-12-02T10:00:00+01:00' },
  ]);
});

test('lo/hi travel with an unchanged v; stale/asOf do not outlive the push that carried them', () => {
  const base = receiver.mergeCache({}, { hr: { daily: [{ d: '2026-12-01', v: 60, lo: 50, hi: 90, stale: true, asOf: '2026-12-01T10:00:00Z' }] } });
  const same = receiver.mergeCache(base, { hr: { daily: [{ d: '2026-12-01', v: 60 }] } });
  assert.deepEqual(same.hr.daily, [{ d: '2026-12-01', v: 60, lo: 50, hi: 90 }]);
  const changed = receiver.mergeCache(base, { hr: { daily: [{ d: '2026-12-01', v: 64 }] } });
  assert.deepEqual(changed.hr.daily, [{ d: '2026-12-01', v: 64 }], 'a new value makes the old range stale');
});

test('_meta: allowlisted shapes only, newest push wins, a push without _meta keeps it', () => {
  const m = receiver.sanitizeMeta({ _meta: {
    schema: 1, schemaMinor: 4, app: '1.35', writtenAt: '2026-12-17T10:00:00Z', secret: 'x', recompute: { capDays: 9 },
    watch: { state: 'not_worn', lastSeenAt: '2026-12-17T08:00:00Z', source: 'heart_rate', extra: 1 },
    license: { state: 'trial', daysRemaining: 3, productId: 'p' },
  } });
  assert.deepEqual(m, { schema: 1, schemaMinor: 4, app: '1.35', writtenAt: '2026-12-17T10:00:00Z',
    watch: { state: 'not_worn', lastSeenAt: '2026-12-17T08:00:00Z', source: 'heart_rate' },
    license: { state: 'trial', daysRemaining: 3 } });
  assert.equal(receiver.sanitizeMeta({ _meta: { watch: { state: 'maybe' }, license: { state: 'trial', daysRemaining: -1 } } }), null);
  assert.deepEqual(receiver.sanitizeMeta({ _meta: { license: { state: 'expired' }, watch: { state: 'unknown' } } }), { watch: { state: 'unknown' } });

  const first = receiver.mergeCache({}, { _meta: { writtenAt: '2026-12-17T10:00:00Z', license: { state: 'trial', daysRemaining: 1 }, watch: { state: 'worn' } } });
  const noMeta = receiver.mergeCache(first, { hr: { daily: [{ d: '2026-12-17', v: 1 }] } });
  assert.deepEqual(noMeta._meta, first._meta, 'a push without _meta leaves it');
  const older = receiver.mergeCache(first, { _meta: { writtenAt: '2026-12-17T09:00:00Z', watch: { state: 'not_worn' } } });
  assert.deepEqual(older._meta, first._meta, 'a delayed older push does not win');
  const newer = receiver.mergeCache(first, { _meta: { writtenAt: '2026-12-17T11:00:00Z', watch: { state: 'not_worn' } } });
  assert.deepEqual(newer._meta, { writtenAt: '2026-12-17T11:00:00Z', watch: { state: 'not_worn' } }, 'the licence the app stopped sending is gone');
  // The app's own file keeps its recompute block when the receiver shares its folder.
  const own = receiver.mergeCache({ _meta: { writtenAt: '2026-12-17T10:00:00Z', recompute: { capDays: 30 } } },
    { _meta: { writtenAt: '2026-12-17T11:00:00Z', schemaMinor: 4 } });
  assert.deepEqual(own._meta, { writtenAt: '2026-12-17T11:00:00Z', schemaMinor: 4, recompute: { capDays: 30 } });
});

// ---- 4: the tools surface it, the same from the LAN copy and the iCloud copy ---------------------

async function surfaces() {
  return {
    status: await tool('get_mcp_status'),
    fresh: await tool('get_freshness'),
    glucoseDay: await tool('get_health_metrics', { metric: 'blood_glucose', granularity: 'day' }),
    glucoseMin: await tool('get_health_metrics', { metric: 'blood_glucose', aggregation: 'min' }),
    glucoseMax: await tool('get_health_metrics', { metric: 'blood_glucose', aggregation: 'max' }),
    hr: await tool('get_health_metrics', { metric: 'heart_rate', granularity: 'day', aggregation: 'avg' }),
    rhr: await tool('get_health_metrics', { metric: 'resting_heart_rate', aggregation: 'avg' }),
    export: await tool('get_structured_export', { metrics: ['heart_rate', 'blood_glucose'], granularity: 'day' }),
  };
}

let fromLan;
test('worn state reaches get_mcp_status and get_freshness, with one plain sentence', async () => {
  fromLan = await surfaces();
  const w = fromLan.fresh.watch;
  assert.equal(w.state, 'not_worn');
  assert.equal(w.lastSeenAt, new Date(SEEN).toISOString());
  assert.equal(w.source, 'heart_rate');
  assert.deepEqual(w.staleToday, ['active_energy', 'heart_rate']);
  const t = new Date(SEEN);
  const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
  const sentence = `Apple Watch not worn since ${hm}${local(SEEN) === TODAY ? '' : ` on ${local(SEEN)}`}; today's heart rate, energy, exercise and stand are incomplete.`;
  assert.equal(w.note, sentence);
  assert.ok(fromLan.fresh.recommendation.includes(sentence), fromLan.fresh.recommendation);
  assert.deepEqual(fromLan.status.watch, w);
  assert.equal(fromLan.status.recompute.supported, true, 'schemaMinor survives the push');
  // The licence marker survived too: the mid-trial sentence is back on a LAN-only machine.
  assert.match(fromLan.fresh.recommendation, /free trial ends in 3 days/);
});

test('lo/hi, stale/asOf ride through at day granularity; null days stay missing', async () => {
  const g = fromLan.glucoseDay.blood_glucose.points;
  assert.deepEqual(g[0], { date: day(3), value: 112, src: 'Dexcom', lo: 48, hi: 190 });
  const hr = fromLan.hr.heart_rate;
  assert.deepEqual(hr.points.at(-1), { date: TODAY, value: 66, src: 'Apple Watch', lo: 55, hi: 91, stale: true, asOf: iso(SEEN) });
  assert.equal(hr.points[1].value, null);
  assert.equal(hr.aggregate, 68, 'mean of 70 and 66: the unworn day is not a 0');
  assert.equal(hr.missingValueDays, 1);
  assert.equal(fromLan.rhr.resting_heart_rate.aggregate, 61);
  const ex = fromLan.export.metrics.heart_rate.daily.at(-1);
  assert.deepEqual([ex.lo, ex.hi, ex.stale, ex.asOf], [55, 91, true, iso(SEEN)]);
});

test('min and max of a discrete metric are the lowest and highest single reading', () => {
  assert.equal(fromLan.glucoseMin.blood_glucose.aggregate, 48, 'the hypo, not the lowest daily mean (99)');
  assert.equal(fromLan.glucoseMin.blood_glucose.aggregateBasis, 'readings');
  assert.equal(fromLan.glucoseMax.blood_glucose.aggregate, 190);
  assert.match(fromLan.glucoseMax.blood_glucose.aggregateNote, /highest single reading/);
});

test('the iCloud copy of the same cache answers identically', async () => {
  fs.writeFileSync(CACHE, JSON.stringify(FIXTURE));
  bump(CACHE);
  const fromICloud = await surfaces();
  const strip = (o) => JSON.parse(JSON.stringify(o, (k, v) => (['checked_at', 'age_hours', 'generatedAt', 'lastWrite', 'newest_write', 'files', 'at'].includes(k) ? undefined : v)));
  assert.deepEqual(strip(fromICloud), strip(fromLan));
});

test('min with only some days carrying lo says so; buckets get lo/hi only when every day has them', async () => {
  fs.writeFileSync(CACHE, JSON.stringify({ spo2: { unit: '%', cumulative: false, daily: [
    { d: '2026-12-07', v: 0.97, lo: 0.86, hi: 0.99 }, { d: '2026-12-08', v: 0.95 },
    { d: '2026-12-14', v: 0.96, lo: 0.9, hi: 0.99 }, { d: '2026-12-15', v: 0.97, lo: 0.93, hi: 1 },
  ] } }));
  bump(CACHE);
  const min = (await tool('get_health_metrics', { metric: 'spo2', aggregation: 'min' })).spo2;
  assert.equal(min.aggregate, 0.86);
  assert.equal(min.aggregateBasis, 'readings_and_daily_values');
  const wk = (await tool('get_health_metrics', { metric: 'spo2', granularity: 'week' })).spo2.points;
  assert.equal(wk[0].lo, undefined, 'a week with a day lacking lo has no bucket lo');
  assert.deepEqual([wk[1].lo, wk[1].hi], [0.9, 1]);
});

test('an export with no worn state says so instead of guessing', async () => {
  fs.writeFileSync(CACHE, JSON.stringify({ _meta: { schema: 1, writtenAt: iso(NOW) }, hr: { unit: 'x', daily: [{ d: TODAY, v: 60 }] } }));
  bump(CACHE);
  const f = await tool('get_freshness');
  assert.equal(f.watch.state, null);
  assert.match(f.watch.note, /does not say whether the Apple Watch is worn/);
  assert.doesNotMatch(f.recommendation, /Apple Watch/);
});

// ---- 3: workout intervals and distancesByType ---------------------------------------------------

test('workout intervals and distancesByType survive the push and reach get_workouts', async () => {
  const intervals = [
    { start: '2026-12-10T08:00:00Z', end: '2026-12-10T08:20:00Z', duration: 1200, kind: 'activity:swimming',
      activeEnergyBurned: 210, avgHeartRate: 140, distanceMeters: 750, swimmingStrokeCount: 300, swimmingLocation: 'pool', lapLengthMeters: 25 },
    { start: '2026-12-10T08:05:00Z', end: '2026-12-10T08:05:30Z', duration: 30, kind: 'lap', swimmingStrokeStyle: 'freestyle', swolfScore: 38 },
    { start: '2026-12-10T08:21:00Z', end: '2026-12-10T09:20:00Z', duration: 3540, kind: 'activity:cycling', distanceMeters: 30000 },
  ];
  const distancesByType = { swimming: 750, cycling: 30000, running: 10000 };
  const w = { id: 'TRI-1', source: 'Apple Watch', name: 'Multisport', start: '2026-12-10T08:00:00Z', end: '2026-12-10T10:00:00Z',
    duration: 7200, intervals, distancesByType };
  const r = await post({ type: 'workouts', schema: 1, id: 'm1', app: '1.35', sentAt: iso(NOW), data: { metrics: [], workouts: [w] } });
  assert.equal(r.status, 200);
  const stored = onDisk(receiver.WORKOUTS_FILE).find((x) => x.id === 'TRI-1');
  assert.deepEqual(stored.intervals, intervals);
  assert.deepEqual(stored.distancesByType, distancesByType);
  const got = (await tool('get_workouts', { detail: true, start: '2026-12-10', end: '2026-12-10' })).workouts.find((x) => x.id === 'TRI-1');
  assert.deepEqual(got.intervals, intervals);
  assert.deepEqual(got.distancesByType, distancesByType);
  // Bounded and cleaned like everything else.
  const [clean] = receiver.sanitizeWorkouts({ data: { workouts: [{ start: '2026-12-10T08:00:00Z',
    intervals: [{ kind: 'lap', 'bad key': 1, nested: { deep: { deeper: { deepest: 1 } } } }, 'x', null],
    distancesByType: { running: 5, 'bad key': 3, cycling: 'far' } }] } });
  assert.deepEqual(clean.intervals, [{ kind: 'lap', nested: {} }], 'depth-capped');
  assert.deepEqual(clean.distancesByType, { running: 5 });
});

// ---- 5: the six whole-file documents ------------------------------------------------------------

const typed = (type, key, payload) => ({ type, schema: 1, id: `msg-${type}`, app: '1.35', sentAt: iso(NOW), data: { metrics: [], [key]: payload } });

test('profile, cycles, tags, check-ins, readings and intraday land as the iCloud files', async () => {
  const docs = [
    ['profile', 'profile', { fields: { conditions: ['Type 1 diabetes'], medications: ['Insulin'], notes: 'CGM since 2024' } }, 'health-profile.json', 3],
    ['cycles', 'cycles', { cycleStarts: ['2026-11-30', '2026-11-02', 'bad'] }, 'health-cycles.json', 2],
    ['tags', 'tags', { days: { '2026-12-15': ['Sauna', 'Creatine'], '2026-12-16': ['Creatine'], nope: ['x'] }, supplements: ['Creatine'] }, 'health-tags.json', 2],
    ['check-ins', 'checkIns', { scale: '1 = rough, 5 = great (self-rated)', checkIns: [{ date: '2026-12-16', feeling: 4, note: 'Slept well', intention: 'Walk', intentionMet: true, answeredAt: '2026-12-16T07:40:12Z' }] }, 'health-check-ins.json', 1],
    ['readings', 'readings', { bloodPressure: [{ id: 'BP1', t: `${day(1)}T08:05:00+00:00`, day: day(1), systolic: 128, diastolic: 82, unit: 'mmHg', source: 'Omron Connect', manual: false }] }, 'health-readings.json', 1],
    ['intraday', 'intraday', { data: { metrics: [{ name: 'heart_rate', units: 'count/min', data: [{ date: `${TODAY} 08:00:00 +0000`, qty: 72, Min: 60, Max: 95 }] }] } }, 'health-intraday.json', 1],
  ];
  for (const [type, key, payload, file, n] of docs) {
    const r = await post(typed(type, key, payload));
    assert.equal(r.status, 200, `${type}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.type, type);
    assert.equal(r.body.count, n, type);
    assert.ok(fs.existsSync(path.join(DIR, file)), file);
  }
  const profile = onDisk('health-profile.json');
  assert.deepEqual(profile.fields, docs[0][2].fields);
  assert.equal(profile.schema, 1);
  assert.deepEqual(onDisk('health-cycles.json').cycleStarts, ['2026-11-02', '2026-11-30']);
  assert.deepEqual(onDisk('health-tags.json').days, { '2026-12-15': ['Creatine', 'Sauna'], '2026-12-16': ['Creatine'] });
  assert.deepEqual(onDisk('health-tags.json').supplements, ['Creatine']);
  const ci = onDisk('health-check-ins.json');
  assert.equal(ci.scale, docs[3][2].scale);
  assert.deepEqual(ci.checkIns, docs[3][2].checkIns);
  assert.equal(typeof ci.generatedAt, 'string');
  assert.deepEqual(onDisk('health-readings.json').bloodPressure, docs[4][2].bloodPressure);
  assert.deepEqual(onDisk('health-intraday.json'), docs[5][2]);

  // ...and the tools that read those files answer from them.
  assert.deepEqual((await tool('get_profile')).fields, docs[0][2].fields);
  assert.deepEqual((await tool('get_cycle_context', { date: '2026-12-05' })).cycleStarts, ['2026-11-02', '2026-11-30']);
  const tags = await tool('list_tags', {});
  assert.equal(tags.available, true);
  assert.ok(tags.tags.some((t) => t.name === 'Creatine' && t.kind === 'supplement'));
  const checkIns = await tool('get_check_ins', {});
  assert.equal(checkIns.checkIns[0].feeling, 4);
  const intraday = await tool('get_intraday', { metric: 'heart_rate' });
  assert.deepEqual(intraday.metrics[0].points[0], { t: `${TODAY} 08:00:00 +0000`, v: 72, Min: 60, Max: 95 });
  fs.writeFileSync(CACHE, JSON.stringify({ blood_pressure_systolic: { unit: 'mmHg', daily: [{ d: day(1), v: 128 }] } }));
  bump(CACHE);
  const bp = await tool('get_health_metrics', { metric: 'blood_pressure_systolic', granularity: 'day' });
  assert.equal(bp.blood_pressure_systolic.readings[0].systolic, 128);
  const status = await tool('get_mcp_status');
  for (const k of ['profile', 'cycles', 'tags', 'readings']) assert.equal(status.contextFiles[k], true, k);
  assert.equal(status.intraday.present, true);
});

test('a whole-file document replaces the file, and data.<key>: null removes it', async () => {
  await post(typed('tags', 'tags', { days: { '2026-12-17': ['Sauna'] }, supplements: [] }));
  assert.deepEqual(onDisk('health-tags.json').days, { '2026-12-17': ['Sauna'] }, 'replaced, not merged');
  const r = await post(typed('tags', 'tags', null));
  assert.equal(r.status, 200);
  assert.ok(!fs.existsSync(path.join(DIR, 'health-tags.json')), 'switched off in the app: removed');
  assert.equal((await post(typed('tags', 'tags', null))).status, 200, 'removing an absent file is fine');
});

test('a whole-file document of the wrong shape is a 400 and leaves the file alone', async () => {
  const before = fs.readFileSync(path.join(DIR, 'health-profile.json'), 'utf8');
  for (const [type, key, bad] of [['profile', 'profile', { fields: [] }], ['cycles', 'cycles', { cycleStarts: 'x' }],
    ['check-ins', 'checkIns', [1]], ['readings', 'readings', {}], ['intraday', 'intraday', { metrics: 'x' }], ['profile', 'wrong', { fields: {} }]]) {
    const r = await post(typed(type, key, bad));
    assert.equal(r.status, 400, `${type}/${key}`);
  }
  assert.equal(fs.readFileSync(path.join(DIR, 'health-profile.json'), 'utf8'), before);
});

test('an unknown type is still ignored: no file, no metric', async () => {
  const before = fs.readdirSync(DIR).sort();
  const r = await post({ type: 'personal.context', schema: 1, data: { metrics: [], phone: { battery: 1 } } });
  assert.equal(r.status, 200);
  assert.deepEqual(fs.readdirSync(DIR).sort(), before);
  assert.equal(onDisk().phone, undefined);
});

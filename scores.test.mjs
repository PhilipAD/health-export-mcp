// The iOS app's own readiness estimate and training load (health-scores.json, contract section 18):
// read through get_health_metrics as `readiness` and `training_load` (no new tool), listed by
// list_metrics while the file exists, and written by the LAN receiver from the `scores.daily`
// document. The fixture is the app repo's published webhook example (site/schemas/webhook/v1/examples).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hx-scores-'));
process.env.HEALTH_DATA_DIR = DIR;
const store = await import('./healthstore.mjs');
const { TOOLS } = await import('./server.mjs');
const { startReceiver, scoresFile, SCORES_FILE } = await import('./receiver.mjs');

const here = path.dirname(new URL(import.meta.url).pathname);
const example = JSON.parse(fs.readFileSync(path.join(here, 'test/fixtures/daily-scores.json'), 'utf8'));
const FILE = path.join(DIR, SCORES_FILE);
const fileFrom = (doc) => {
  const { scores } = doc.data;
  return { schema: 1, app: doc.app, writtenAt: doc.sentAt, version: scores.version, formulas: scores.formulas,
           methods: scores.methods, note: scores.note, coverage: { fromDay: scores.coverage.fromDay, toDay: scores.coverage.toDay },
           days: scores.days };
};
function put(obj) {
  fs.writeFileSync(FILE, JSON.stringify(obj));
  const t = new Date(Date.now() + Math.floor(Math.random() * 100000));
  fs.utimesSync(FILE, t, t);
}

const PORT = 27397, TOKEN = 'PAIR-CODE-S';
const server = startReceiver({ dir: DIR, host: '127.0.0.1', port: PORT, token: TOKEN });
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

test('no file: available false, names the switch, no new tool and no listed metric', async () => {
  assert.equal(TOOLS.length, 21, 'exposed through get_health_metrics, not a new tool');
  const r = await store.getHealthMetrics({ metric: 'readiness' });
  assert.equal(r.readiness.available, false);
  assert.match(r.readiness.reason, /health-scores\.json/);
  assert.match(r.readiness.reason, /off by default/);
  assert.equal((await store.status()).contextFiles.scores, false);
  assert.ok(!(await store.listMetrics()).some((m) => m.name === 'readiness'));
});

test('readiness: one point per day, null where the app had not enough data, full records with inputs', async () => {
  put(fileFrom(example));
  const r = (await store.getHealthMetrics({ metric: 'readiness' })).readiness;
  assert.equal(r.available, true);
  assert.equal(r.estimate, true);
  assert.equal(r.formula, 'readiness-v1');
  assert.deepEqual(r.points.map((p) => [p.d, p.v, p.status]), [
    ['2026-12-01', null, 'not_enough_data'], ['2026-12-02', 62, 'estimate']]);
  assert.equal(r.aggregate, 62, 'the mean of the days with a number, never a null counted as 0');
  const today = r.days.at(-1);
  assert.equal(today.confidence, 'high');
  assert.deepEqual(today.inputs.map((i) => i.signal), ['hrv', 'restingHeartRate', 'sleep', 'respiratoryRate']);
  assert.equal(today.inputs[0].baselineMedian, 47.8);
  assert.deepEqual(today.missing.map((m) => [m.signal, m.reason]), [['wristTemperature', 'calibrating']]);
  assert.deepEqual(r.days[0].shortfalls, ['noSleep', 'lowWeight', 'lowConfidence']);
  assert.match(r.note, /not a diagnosis/);
  assert.equal((await store.status()).contextFiles.scores, true);
});

test('training_load: acute, chronic, ratio, band and zones; a date range narrows it; sum is not a thing', async () => {
  const r = (await store.getHealthMetrics({ metric: 'training_load', start: '2026-12-02', aggregation: 'sum' })).training_load;
  assert.deepEqual(r.points, [{ d: '2026-12-02', v: 282, chronic: 250.4, ratio: 1.126, status: 'band', band: 'steady',
    atl: 284.4, ctl: 249.8, tsb: -21.7, ewmaReady: true }]);
  assert.equal(r.days[0].unit, 'AU');
  assert.equal(r.days[0].windows.coupled, false);
  assert.match(r.note, /not TSS/);
  assert.equal(r.aggregation, 'avg');
  assert.match(r.aggregationAdjusted, /not summed/);
  assert.equal(r.days[0].zones.lowerBounds.length, 5);
  assert.deepEqual(r.coverage, { firstDate: '2026-12-01', lastDate: '2026-12-02', days: 2 });
  assert.match(r.note, /not an injury predictor/);
  // Aliases, and a bare call stays the cache's own metrics.
  assert.equal((await store.getHealthMetrics({ metric: 'Training-Load' })).training_load.available, true);
  assert.ok(!('readiness' in (await store.getHealthMetrics({}))));
});

test('list_metrics lists both while the file exists, marked as estimates from the file', async () => {
  const list = await store.listMetrics();
  const rd = list.find((m) => m.name === 'readiness');
  const tl = list.find((m) => m.name === 'training_load');
  assert.deepEqual([rd.days, rd.latest, rd.source, rd.estimate], [2, 62, 'health-scores.json', true]);
  assert.equal(tl.latest, 282);
});

test('the LAN receiver writes scores.daily to health-scores.json, replacing only the covered days', async () => {
  fs.rmSync(FILE, { force: true });
  // An older day already held, then the two-day document.
  const old = { ...example.data.scores.days[1], d: '2026-11-20' };
  put({ schema: 1, days: [old] });
  const r = await post(example);
  assert.equal(r.status, 200);
  assert.equal(r.body.type, 'scores.daily');
  assert.equal(r.body.count, 3);
  const onDisk = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  assert.deepEqual(onDisk.days.map((d) => d.d), ['2026-11-20', '2026-12-01', '2026-12-02']);
  assert.equal(onDisk.days[2].readiness.inputs[0].window.from, '2026-10-03', 'deep fields survive the cleaning');
  assert.deepEqual(onDisk.days[2].trainingLoad.zones.lowerBounds, [121.1, 134.1, 147.1, 160.2, 173.2]);
  assert.equal(onDisk.version, 'scores-v1');
  assert.deepEqual(onDisk.coverage, { fromDay: '2026-11-20', toDay: '2026-12-02' });
  // A resend of the same days with a changed estimate replaces them, it does not add copies.
  const again = structuredClone(example);
  again.data.scores.days[1].readiness.value = 64;
  await post(again);
  const after2 = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  assert.equal(after2.days.length, 3);
  assert.equal(after2.days[2].readiness.value, 64);
  const t = new Date(Date.now() + 200000); fs.utimesSync(FILE, t, t);
  assert.equal((await store.getHealthMetrics({ metric: 'readiness' })).readiness.points.at(-1).v, 64);
});

test('a malformed scores.daily is refused, not stored', async () => {
  assert.equal(scoresFile(null, { data: { scores: { days: [] } } }), null, 'no coverage');
  const r = await post({ type: 'scores.daily', schema: 1, id: 'msg_x', data: { scores: { coverage: { fromDay: 'x', toDay: 'y' }, days: [] } } });
  assert.equal(r.status, 400);
});

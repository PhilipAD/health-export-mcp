// Pins the fixes for the 2026-12-16 fan-out data audit (MCP defects M1 to M7). Each test failed on
// 1.16.0 and passes after the fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// M3 and M5 depend on the machine's time zone: pin one where the UTC and local dates differ in the
// evening. Set before anything reads the clock.
process.env.TZ = 'America/Los_Angeles';
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hx-audit-'));
process.env.HEALTH_DATA_DIR = DIR;

const store = await import('./healthstore.mjs');
const ev = await import('./events.mjs');
const norm = await import('./normalize.mjs');
const receiver = await import('./receiver.mjs');

function writeCache(cache) {
  const p = path.join(DIR, '.health-cache.json');
  fs.writeFileSync(p, JSON.stringify(cache));
  const t = Date.now() / 1000 + Math.random() * 10 + 1;
  fs.utimesSync(p, t, t);
}

// ---- M1: v:null is a missing day, never 0 --------------------------------------------------------

const RHR = { unit: 'count/min', cumulative: false, daily: [
  { d: '2026-12-01', v: 60 }, { d: '2026-12-02', v: 62 }, { d: '2026-12-03', v: null },
] };

test('M1: a null day is skipped by avg and min, and counted apart', async () => {
  writeCache({ resting_heart_rate: RHR });
  const avg = (await store.getHealthMetrics({ metric: 'resting_heart_rate', aggregation: 'avg' })).resting_heart_rate;
  assert.equal(avg.aggregate, 61);
  assert.equal(avg.missingValueDays, 1);
  assert.equal(avg.valueDays, 2);
  const min = (await store.getHealthMetrics({ metric: 'resting_heart_rate', aggregation: 'min' })).resting_heart_rate;
  assert.equal(min.aggregate, 60);
});

test('M1: roll-ups skip null days and report them as missing_days', async () => {
  writeCache({ resting_heart_rate: RHR });
  const wk = (await store.getHealthMetrics({ metric: 'resting_heart_rate', granularity: 'week' })).resting_heart_rate;
  assert.deepEqual(wk.points, [{ date: '2026-W49', value: 61, days: 2, missing_days: 1 }]);
  const ex = await store.getStructuredExport({ metrics: ['resting_heart_rate'], granularity: 'week' });
  assert.equal(ex.metrics.resting_heart_rate.daily[0].v, 61);
  assert.equal(ex.metrics.resting_heart_rate.daily[0].missing_days, 1);
});

test('M1: trends compare only days that carry a value', async () => {
  const daily = [];
  for (let i = 1; i <= 14; i++) daily.push({ d: `2026-11-${String(i).padStart(2, '0')}`, v: i % 2 ? 60 : null });
  writeCache({ resting_heart_rate: { unit: 'count/min', cumulative: false, daily } });
  const t = await store.getTrends({ metric: 'resting_heart_rate', window: 7 });
  assert.equal(t.recent, 60);
  assert.equal(t.prior, 60);
  assert.equal(t.direction, 'flat');
  assert.equal(t.missingValueDays, 7);
});

test('M1: compare_periods rates and correlations skip null days', async () => {
  writeCache({
    step_count: { unit: 'count', cumulative: true, daily: [
      { d: '2026-12-01', v: 10000 }, { d: '2026-12-02', v: null },
      { d: '2026-12-08', v: 10000 }, { d: '2026-12-09', v: 10000 },
    ] },
  });
  const r = await store.comparePeriods({ metric: 'step_count',
    periodA: { start: '2026-12-08', end: '2026-12-09' }, periodB: { start: '2026-12-01', end: '2026-12-02' } });
  assert.equal(r.changePercent, 0, 'an unworn day must not halve the per-day rate');

  const a = [], b = [];
  for (let i = 1; i <= 12; i++) {
    const d = `2026-10-${String(i).padStart(2, '0')}`;
    a.push({ d, v: i });
    b.push({ d, v: i === 6 ? null : i * 2 });
  }
  writeCache({ step_count: { unit: 'count', cumulative: true, daily: a }, active_energy: { unit: 'kcal', cumulative: true, daily: b } });
  const c = await store.correlateMetrics({ metricA: 'step_count', metricB: 'active_energy' });
  assert.equal(c.alignedPairs, 11);
  assert.equal(c.r, 1);
});

// ---- M2: micronutrients and BAC keep their value --------------------------------------------------

test('M2: values below 1 keep three significant figures', async () => {
  writeCache({
    dietary_vitamin_b12: { unit: 'g', cumulative: true, daily: [{ d: '2026-12-01', v: 2.4e-6 }, { d: '2026-12-02', v: 1.234567e-6 }] },
    blood_alcohol_content: { unit: '%', cumulative: false, daily: [{ d: '2026-12-01', v: 0.0004 }] },
    step_count: { unit: 'count', cumulative: true, daily: [{ d: '2026-12-01', v: 12345.6789 }] },
  });
  const get = async (metric) => (await store.getHealthMetrics({ metric, granularity: 'day' }))[metric];
  const out = { dietary_vitamin_b12: await get('dietary_vitamin_b12'), blood_alcohol_content: await get('blood_alcohol_content'), step_count: await get('step_count') };
  assert.deepEqual(out.dietary_vitamin_b12.points.map((p) => p.value), [2.4e-6, 1.23e-6]);
  assert.equal(out.dietary_vitamin_b12.aggregate, 3.63e-6);
  assert.equal(out.blood_alcohol_content.points[0].value, 0.0004);
  assert.equal(out.step_count.points[0].value, 12345.679, 'values of 1 and above keep three decimals');
});

// ---- M3: workouts land on their local day ------------------------------------------------------

test('M3: a UTC start is bucketed by the record\'s timeZone', async () => {
  // 17:30 PST on Dec 15 is 01:30Z on Dec 16.
  fs.writeFileSync(path.join(DIR, '.health-workouts-cache.json'), JSON.stringify([
    { id: 'run-pst', name: 'Running', activityType: 37, start: '2026-12-16T01:30:00Z', end: '2026-12-16T02:15:00Z', duration: 2700, timeZone: 'America/Los_Angeles' },
    // 07:00 in Tokyo on Dec 16 is 22:00Z on Dec 15.
    { id: 'run-tyo', name: 'Running', activityType: 37, start: '2026-12-15T22:00:00Z', end: '2026-12-15T22:40:00Z', duration: 2400, timeZone: 'Asia/Tokyo' },
    // No zone: the machine's (America/Los_Angeles here) is used.
    { id: 'run-nozone', name: 'Running', activityType: 37, start: '2026-12-16T03:00:00Z', end: '2026-12-16T03:30:00Z', duration: 1800 },
    // An explicit offset is already local.
    { id: 'run-offset', name: 'Running', activityType: 37, start: '2026-12-16T00:30:00+01:00', end: '2026-12-16T01:00:00+01:00', duration: 1800 },
  ]));
  const dec15 = await store.getWorkouts({ start: '2026-12-15', end: '2026-12-15' });
  assert.deepEqual(dec15.workouts.map((w) => w.id).sort(), ['run-nozone', 'run-pst']);
  const dec16 = await store.getWorkouts({ start: '2026-12-16', end: '2026-12-16' });
  assert.deepEqual(dec16.workouts.map((w) => w.id).sort(), ['run-offset', 'run-tyo']);
  assert.equal(store.workoutLocalDay({ start: '2026-12-16T01:30:00Z', timeZone: 'Not/AZone' }), '2026-12-15', 'an unknown zone falls back to the machine\'s');
});

// ---- M4: RMSSD is its own metric; only the conversion is refused ---------------------------------

test('M4: rmssd and hrv_rmssd resolve; RMSSD to SDNN conversion is refused with the reason', async () => {
  writeCache({ heart_rate_variability_rmssd: { unit: 'ms', cumulative: false, daily: [{ d: '2026-12-01', v: 42 }] },
    heart_rate_variability: { unit: 'ms', cumulative: false, daily: [{ d: '2026-12-01', v: 55 }] } });
  for (const name of ['rmssd', 'hrv_rmssd', 'RMSSD']) {
    const r = await store.resolveMetric({ name });
    assert.equal(r.metric, 'heart_rate_variability_rmssd', name);
    assert.equal(r.inExport, true, name);
  }
  assert.throws(() => norm.convertToCanonical('heart_rate_variability', 42, 'RMSSD'), /No conversion exists from RMSSD to SDNN/);
  assert.throws(() => norm.convertToCanonical('heart_rate_variability_rmssd', 55, 'sdnn'), /No conversion exists from SDNN to RMSSD/);
  const { TOOLS } = await import('./server.mjs');
  const desc = TOOLS.find((t) => t.name === 'resolve_metric').description;
  assert.doesNotMatch(desc, /RMSSD vs the SDNN that Apple Health stores\) is refused/);
  assert.match(desc, /heart_rate_variability_rmssd/);
});

// ---- M5: cycle context -------------------------------------------------------------------------

test('M5: an ongoing cycle past the longest logged one has no phase', async () => {
  fs.writeFileSync(path.join(DIR, 'health-cycles.json'), JSON.stringify({ schema: 1, writtenAt: '2026-12-01T00:00:00Z',
    cycleStarts: ['2026-04-01', '2026-04-29', '2026-05-30'] }));   // cycles of 28 and 31 days
  const d31 = await ev.getCycleContext({ date: '2026-06-29' });
  assert.equal(d31.context.dayInCycle, 31);
  assert.equal(d31.context.phase, 'luteal');
  const d32 = await ev.getCycleContext({ date: '2026-06-30' });
  assert.equal(d32.context.phase, null);
  assert.match(d32.context.phaseNote, /longest logged cycle \(31 days\)/);
  const d206 = await ev.getCycleContext({ date: '2026-12-21' });
  assert.equal(d206.context.dayInCycle, 206);
  assert.equal(d206.context.phase, null);
});

test('M5: with one logged start the limit is 45 days', async () => {
  fs.writeFileSync(path.join(DIR, 'health-cycles.json'), JSON.stringify({ schema: 1, writtenAt: '2026-12-01T00:00:00Z', cycleStarts: ['2026-10-01'] }));
  assert.equal((await ev.getCycleContext({ date: '2026-11-14' })).context.phase, 'luteal');   // day 45
  assert.equal((await ev.getCycleContext({ date: '2026-11-15' })).context.phase, null);       // day 46
});

test('M5: the default list says when it was cut at 120 days, and today is local', async () => {
  fs.writeFileSync(path.join(DIR, 'health-cycles.json'), JSON.stringify({ schema: 1, writtenAt: '2026-12-01T00:00:00Z', cycleStarts: ['2026-05-01', '2026-05-29'] }));
  // 03:00Z on Dec 16 is 19:00 on Dec 15 in California.
  const out = await ev.getCycleContext({ _now: new Date('2026-12-16T03:00:00Z') });
  assert.equal(out.today, '2026-12-15');
  assert.equal(out.lastCycle.totalDays, 201);
  assert.equal(out.lastCycle.days.length, 120);
  assert.equal(out.lastCycle.truncated, true);
  assert.equal(out.lastCycle.omittedDays, 81);
  assert.match(out.lastCycle.truncatedNote, /first 120/);
  const short = await ev.getCycleContext({ _now: new Date('2026-06-02T03:00:00Z') });
  assert.equal(short.today, '2026-06-01');
  assert.equal(short.lastCycle.days.at(-1).date, '2026-06-01');
  assert.equal(short.lastCycle.truncated, undefined);
});

// ---- M6: the LAN receiver re-runs the cross-source dedup ----------------------------------------

test('M6: a lower-priority copy pushed first is folded under the later winner', () => {
  const strava = { id: 'strava-1', source: 'Strava', name: 'Running', activityType: 37, start: '2026-12-15T07:00:00Z', end: '2026-12-15T07:45:00Z', duration: 2700 };
  const watch = { id: 'watch-1', source: 'Apple Watch', name: 'Running', activityType: 37, start: '2026-12-15T07:00:05Z', end: '2026-12-15T07:44:00Z', duration: 2635 };
  const first = receiver.mergeWorkouts([], [strava]);
  assert.deepEqual(first.map((w) => w.id), ['strava-1']);
  const second = receiver.mergeWorkouts(first, [{ ...watch, alsoRecordedBy: [strava] }]);
  assert.equal(second.length, 1, 'one run, not two');
  assert.equal(second[0].id, 'watch-1');
  assert.deepEqual(second[0].alsoRecordedBy.map((w) => w.id), ['strava-1']);
  // Same result when the winner arrives without the nested copy.
  const third = receiver.mergeWorkouts(first, [watch]);
  assert.equal(third.length, 1);
  assert.equal(third[0].id, 'watch-1');
  // Idempotent: pushing the same thing again changes nothing.
  assert.deepEqual(receiver.mergeWorkouts(second, [{ ...watch, alsoRecordedBy: [strava] }]), second);
});

// ---- M7: per-source values exist and survive roll-ups --------------------------------------------

test('M7: src/by on points count as attribution and survive roll-ups', async () => {
  // A LAN-pushed cache: no _meta, no health-sources.json, but points carry src/by.
  fs.rmSync(path.join(DIR, 'health-sources.json'), { force: true });
  writeCache({ step_count: { unit: 'count', cumulative: true, daily: [
    { d: '2026-12-01', v: 9000, src: 'Apple Watch', by: { 'Apple Watch': 9000, iPhone: 7000 } },
    { d: '2026-12-02', v: 8000, src: 'Apple Watch', by: { 'Apple Watch': 8000 } },
    { d: '2026-12-03', v: 5000, src: 'iPhone' },
  ] } });
  assert.equal(store.hasSourceAttribution(), true);
  const r = await store.resolveMetric({ name: 'steps' });
  assert.equal(r.sourceMerge.perSourceValuesInExport, true);
  assert.doesNotMatch(norm.SOURCE_MERGE.note, /holds one value per metric per day, not one per source/);

  const wk = (await store.getHealthMetrics({ metric: 'step_count', granularity: 'week' })).step_count.points[0];
  assert.equal(wk.value, 22000);
  assert.deepEqual(wk.src_days, { 'Apple Watch': 2, iPhone: 1 });
  assert.deepEqual(wk.by, { 'Apple Watch': 17000, iPhone: 7000 });
  assert.deepEqual(wk.by_days, { 'Apple Watch': 2, iPhone: 1 });

  const day = await store.getStructuredExport({ metrics: ['step_count'], granularity: 'day' });
  assert.equal(day.metrics.step_count.daily[0].src, 'Apple Watch');
  assert.deepEqual(day.metrics.step_count.daily[0].by, { 'Apple Watch': 9000, iPhone: 7000 });
  const month = await store.getStructuredExport({ metrics: ['step_count'], granularity: 'month' });
  assert.deepEqual(month.metrics.step_count.daily[0].src_days, { 'Apple Watch': 2, iPhone: 1 });

  // One winner for every day of a bucket reads as a plain src.
  writeCache({ step_count: { unit: 'count', cumulative: true, daily: [
    { d: '2026-12-01', v: 9000, src: 'Apple Watch' }, { d: '2026-12-02', v: 8000, src: 'Apple Watch' },
  ] } });
  const one = (await store.getHealthMetrics({ metric: 'step_count', granularity: 'week' })).step_count.points[0];
  assert.equal(one.src, 'Apple Watch');
  assert.equal(one.src_days, undefined);
});

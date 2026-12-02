// A simulated year of Garmin Connect (test/garmin-sim.mjs) synced end to end: fake Personal API over
// real HTTP -> `garmin sync` CLI -> local cache -> the server's tools over MCP stdio, next to an Apple
// Health export. Checks that every kind of data and metadata a real account produces arrives, in the
// export's units, merged by the rules, with nothing private stored.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as g from './garmin.mjs';
import { startFakeGarmin } from './test/garmin-fake.mjs';
import { simulateYear, healthCopiesOf, addDays } from './test/garmin-sim.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KEY = 'test-personal-key';
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `hx-gsim-${p}-`));
const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const sim = simulateYear({ end: yesterday, days: 365 });
const copies = healthCopiesOf(sim);
let fake, env, data, gdir, results;

function rpc(calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(HERE, 'server.mjs')], { env: { PATH: process.env.PATH, ...env } });
    let out = '', err = '';
    const got = {};
    child.stdout.on('data', (b) => {
      out += b;
      let i;
      while ((i = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, i); out = out.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.id >= 2) { got[m.id] = m; if (Object.keys(got).length === calls.length) child.stdin.end(); }
      }
    });
    child.stderr.on('data', (b) => { err += b; });
    child.on('close', () => resolve(calls.map((_, i) => got[i + 2])));
    child.on('error', reject);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gsim', version: '0' } } }) + '\n');
    calls.forEach((c, i) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i + 2, method: 'tools/call', params: c }) + '\n'));
    setTimeout(() => { child.kill(); reject(new Error(`timeout; ${err}`)); }, 60000).unref();
  });
}
const body = (r) => { assert.ok(r && !r.error && !r.result?.isError, JSON.stringify(r?.error ?? r?.result).slice(0, 400)); return r.result.structuredContent ?? JSON.parse(r.result.content[0].text); };
const series = (r, m) => { const b = body(r); assert.ok(b[m], `no ${m}: ${Object.keys(b)}`); return b[m]; };
const byDate = (pts) => Object.fromEntries(pts.map((p) => [p.date, p]));
const healthStepDays = new Set();

before(async () => {
  fake = await startFakeGarmin({ dataset: sim });
  data = tmp('data'); gdir = tmp('garmin');
  // Apple Health: steps on every 5th simulated day (Health wins there), SDNN, and Garmin's runs as Garmin Connect wrote them into Apple Health.
  const steps = sim.summaries.filter((_, i) => i % 5 === 0).map((s) => { healthStepDays.add(s.calendarDate); return { d: s.calendarDate, v: 4321 }; });
  fs.writeFileSync(path.join(data, '.health-cache.json'), JSON.stringify({
    step_count: { unit: 'count', cumulative: true, daily: steps },
    heart_rate_variability: { unit: 'ms', cumulative: false, daily: sim.hrv.slice(0, 30).map((h) => ({ d: h.calendarDate, v: 38 })) },
  }));
  fs.writeFileSync(path.join(data, '.health-workouts-cache.json'), JSON.stringify(copies));
  env = { HOME: tmp('home'), HEALTH_DATA_DIR: data, HEALTH_GARMIN_DIR: gdir, GARMIN_PERSONAL_API_KEY: KEY, GARMIN_PERSONAL_API_BASE_URL: fake.base, HEALTH_GARMIN_SYNC_HOURS: '168' };
  // Asynchronous on purpose: the fake Garmin answers from THIS process, so a blocking spawnSync would deadlock.
  const r = await new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(HERE, 'server.mjs'), 'garmin', 'sync', '--days', '366'], { env: { PATH: process.env.PATH, ...env } });
    let out = '', err = '';
    c.stdout.on('data', (b) => { out += b; }); c.stderr.on('data', (b) => { err += b; });
    c.on('close', (status) => resolve({ status, out, err }));
  });
  assert.equal(r.status, 0, r.err);
  results = JSON.parse(r.out);
});
after(async () => { await fake?.close(); });

test('a full year syncs within Garmin\'s range limits, every record kind counted', () => {
  assert.equal(results.synced, true);
  assert.equal(results.errors, undefined, JSON.stringify(results.errors));
  assert.deepEqual(results.fetched, { summaries: sim.summaries.length, hrv: sim.hrv.length, sleep: sim.sleep.length, weight: sim.weight.length, activities: sim.activities.length });
  const paths = fake.calls.map((c) => c.path);
  assert.equal(paths.filter((p) => p === '/sleep-service/sleep/dailySleepSummariesByDate').length, 12, '366 days of sleep in 31-day windows');
  assert.equal(paths.filter((p) => p.startsWith('/weight-service/')).length, 12);
  assert.ok(paths.filter((p) => p.startsWith('/activitylist-service/')).length >= 3, 'activities paged');
  assert.ok(!fake.calls.some((c) => c.status >= 400));
});

test('nothing private reaches the cache: ids, names, location, social, free-text notes', () => {
  const text = fs.readFileSync(g.cacheFile(gdir), 'utf8');
  for (const leak of ['99887766', '3469703076', 'Some One', '"someone"', '"Berlin"', 'private note', '"userProfilePk"', '"userProfilePK"', '"deviceId"',
    '"ownerId"', '"startLatitude"', '"startLongitude"', '"endLatitude"', '"locationName"', '"privacy"', '"userNote"'])
    assert.ok(!text.includes(leak), `cache holds ${leak}`);
  if (process.platform !== 'win32') assert.equal(fs.statSync(g.cacheFile(gdir)).mode & 0o777, 0o600);
});

test('field coverage on Garmin\'s real recorded responses and on every property in its OpenAPI document', () => {
  const r = spawnSync(process.execPath, [path.join(HERE, 'scripts', 'garmin-coverage.mjs'), '--json'], { encoding: 'utf8' });
  const rows = JSON.parse(r.stdout);
  assert.ok(rows.length >= 9, 'real and synthetic record kinds all audited');
  for (const row of rows) { assert.deepEqual(row.lostList, [], `${row.kind} lost`); assert.deepEqual(row.cachedList, [], `${row.kind} stored but not exposed`); }
  assert.equal(r.status, 0);
});

test('field coverage on the whole simulated year: nothing lost, nothing stored but hidden', () => {
  const dir = tmp('fx');
  fs.writeFileSync(path.join(dir, 'sim.json'), JSON.stringify({ body: sim }));
  const r = spawnSync(process.execPath, [path.join(HERE, 'scripts', 'garmin-coverage.mjs'), '--json'], { env: { ...process.env, GARMIN_FIXTURES_DIR: dir }, encoding: 'utf8' });
  const rows = JSON.parse(r.stdout);
  for (const row of rows) {
    assert.deepEqual(row.lostList, [], `${row.kind} lost`);
    assert.deepEqual(row.cachedList, [], `${row.kind} stored but not exposed`);
  }
  assert.equal(r.status, 0);
});

test('the data tools: Health wins, Garmin fills, units, and the metadata of every day', async () => {
  const day = (i) => sim.summaries[i].calendarDate;
  const all = { granularity: 'day', start: sim.start, end: yesterday, limit: 3000 };
  // detail:true returns each day's metadata; asked per quarter so each answer stays inside the budget.
  const q = (metric, from, to = addDays(from, 89)) => ({ name: 'get_health_metrics', arguments: { metric, granularity: 'day', start: from, end: to, detail: true } });
  const [steps, stress, dayMin, rmssd, deep, weight, bb, water, spo2, steps30, steps365, plainSleep] = await rpc([
    { name: 'get_health_metrics', arguments: { metric: 'step_count', ...all } },
    { name: 'get_health_metrics', arguments: { metric: 'garmin_stress_avg', ...all } },
    { name: 'get_health_metrics', arguments: { metric: 'garmin_day_minutes', ...all } },
    { name: 'get_health_metrics', arguments: { metric: 'rmssd', ...all } },
    { name: 'get_health_metrics', arguments: { metric: 'garmin_sleep_deep_hours', ...all } },
    q('weight_body_mass', sim.start, yesterday),
    q('garmin_body_battery_high', sim.summaries[0].calendarDate),
    { name: 'get_health_metrics', arguments: { metric: 'dietary_water', ...all } },
    { name: 'get_health_metrics', arguments: { metric: 'blood_oxygen_saturation', ...all } },
    { name: 'get_health_metrics', arguments: { metric: 'step_count', granularity: 'month', start: sim.start, end: yesterday } },
    { name: 'get_health_metrics', arguments: { metric: 'step_count', start: sim.start, end: yesterday } },
    { name: 'get_health_metrics', arguments: { metric: 'sleep_analysis' } },
  ]);
  // A plain call over everything stays inside the budget and says metadata exists.
  const ps = series(plainSleep, 'sleep_analysis');
  assert.ok(ps.points.length > 0);
  if (ps.granularity === 'day') assert.ok(ps.metaAvailable > 0);
  assert.equal(ps.points.some((p) => p.meta), false, 'no metadata unless asked for');
  // Sleep with its metadata, a quarter at a time.
  const months = Array.from({ length: 13 }, (_, k) => addDays(sim.start, k * 30)).filter((d) => d <= yesterday);
  const sleepParts = await rpc(months.map((f) => q('sleep_analysis', f, addDays(f, 29) > yesterday ? yesterday : addDays(f, 29))));
  const sl = Object.assign({}, ...sleepParts.map((r) => byDate(series(r, 'sleep_analysis').points)));
  // Steps: Apple Health's 4321 on its days, Garmin's own value on every other worn day, nothing on unworn days.
  const st = byDate(series(steps, 'step_count').points);
  for (const s of sim.summaries) {
    const p = st[s.calendarDate];
    assert.ok(p, `missing ${s.calendarDate}`);
    if (healthStepDays.has(s.calendarDate)) { assert.equal(p.value, 4321); assert.equal(p.src, undefined); }
    else { assert.equal(p.value, s.movement.steps.value); assert.equal(p.src, 'Garmin Connect'); }
  }
  for (const d of sim.truth.unworn) assert.equal(st[d], undefined, `unworn ${d} has steps`);
  // Monthly roll-up sums the merged days exactly.
  const month = series(steps30, 'step_count').points;
  const want = {};
  for (const s of sim.summaries) { const k = s.calendarDate.slice(0, 7); want[k] = (want[k] ?? 0) + (healthStepDays.has(s.calendarDate) ? 4321 : s.movement.steps.value); }
  for (const p of month) assert.equal(p.value, want[p.date.slice(0, 7)], `month ${p.date}`);
  // A whole year at auto granularity stays inside the answer budget.
  assert.ok(series(steps365, 'step_count').points.length > 0);
  // Stress: Garmin's -1 "not enough data" days are absent, the rest carry their qualifier and shares.
  const sr = byDate(series(stress, 'garmin_stress_avg').points);
  for (const d of sim.truth.stressMissing) assert.equal(sr[d], undefined, `stress -1 on ${d} became a value`);
  const [stressD, ...dstD] = await rpc([q('garmin_stress_avg', day(1), day(1)), ...sim.truth.dst.map(({ d }) => q('garmin_day_minutes', d, d)),
    q('garmin_day_minutes', sim.trip.from, sim.trip.to), q('rmssd', sim.trip.from, sim.trip.to)]);
  const sd = series(stressD, 'garmin_stress_avg').points[0];
  assert.equal(sd.meta.qualifier, 'balanced');
  assert.equal(sd.meta.highShare, 0.05);
  const tripDay = series(dstD.at(-2), 'garmin_day_minutes').points;
  const tripHrvPts = series(dstD.at(-1), 'heart_rate_variability_rmssd').points;
  // The day itself: 23 and 25 hours on the clock changes, the trip named while away, the window as metadata.
  const dm = byDate(series(dayMin, 'garmin_day_minutes').points);
  for (const { d, minutes } of sim.truth.dst) if (dm[d]) assert.equal(dm[d].value, minutes, `clock change ${d}`);
  for (const p of tripDay) assert.equal(p.meta.trip, 'New York');
  assert.ok(tripDay.length >= 5);
  sim.truth.dst.forEach(({ minutes }, i) => { const pts = series(dstD[i], 'garmin_day_minutes').points; if (pts[0]) { assert.equal(pts[0].value, minutes); assert.match(pts[0].meta.startLocal, /T00:00:00/); } });
  // HRV: RMSSD under its own name, status and baseline as metadata; SDNN stays Apple Health's.
  const hv = series(rmssd, 'heart_rate_variability_rmssd');
  assert.equal(hv.points.length, sim.hrv.length);
  const tripHrv = tripHrvPts.find((p) => p.date === sim.truth.tripDays[2]);
  assert.equal(tripHrv.meta.status, 'UNBALANCED');
  assert.equal(tripHrv.meta.baseline.balancedLow, 52);
  assert.equal(hv.points.some((p) => p.meta), false);
  // Sleep: hours, the window, score qualifiers, sleep need (without its device and account ids), naps.
  const s0 = sim.sleep[3];
  assert.equal(sl[s0.calendarDate].value, Math.round(s0.sleepTimeSeconds / 3600 * 1000) / 1000);
  assert.equal(sl[s0.calendarDate].meta.start, new Date(s0.sleepStartTimestampGMT).toISOString());
  assert.equal(sl[s0.calendarDate].meta.scores.overall.qualifier, 'GOOD');
  assert.equal(sl[s0.calendarDate].meta.need.actualMinutes, s0.sleepNeed.actual);
  assert.equal(JSON.stringify(sl[s0.calendarDate].meta).includes('3469703076'), false);
  for (const d of sim.truth.noSleep) assert.equal(sl[d], undefined);
  const napDay = sim.truth.napDays.find((d) => sl[d]);
  assert.equal(sl[napDay].meta.naps[0].minutes, 25);
  assert.equal(byDate(series(deep, 'garmin_sleep_deep_hours').points)[s0.calendarDate].value, Math.round(s0.deepSleepSeconds / 3.6) / 1000);
  // Weight: grams to kg, every weigh-in of a two-reading day, the evening manual one as latest.
  const wt = byDate(series(weight, 'weight_body_mass').points);
  const two = sim.truth.twoWeighIns[0];
  const wsim = sim.weight.find((w) => w.summaryDate === two);
  assert.equal(wt[two].value, Math.round(wsim.latestWeight.weight) / 1000);
  assert.equal(wt[two].meta.entries.length, 2);
  assert.deepEqual(wt[two].meta.entries.map((e) => e.source), ['INDEX_SCALE', 'MANUAL']);
  assert.equal(wt[two].meta.entries[0].muscleKg, 33.4);
  // Body Battery feedback and events, water only on days something was logged, SpO2 as a fraction.
  const bbp = byDate(series(bb, 'garmin_body_battery_high').points)[day(2)];
  assert.equal(bbp.meta.endOfDayFeedback.short, 'SLEEP_PREPARATION');
  assert.equal(bbp.meta.events[0].type, 'SLEEP');
  assert.equal(series(water, 'dietary_water').points.length, sim.summaries.filter((s) => s.hydration.consumedInFractionalMl > 0).length);
  assert.equal(byDate(series(spo2, 'blood_oxygen_saturation').points)[day(2)].value, 0.96);
});

test('workouts: one record per session, Apple Health copies kept, everything Garmin measured carried', async () => {
  // Paged the way an agent pages: the default 50, following nextCursor, then detail on a few.
  const all = [];
  let cursor, first;
  do {
    const [page] = await rpc([{ name: 'get_workouts', arguments: { start: sim.start, ...(cursor && { cursor }) } }]);
    const b = body(page);
    first ??= b;
    assert.equal(b.workouts.some((x) => x.garmin), false, 'no detail unless asked for');
    all.push(...b.workouts);
    cursor = b.nextCursor;
  } while (cursor);
  const [detailed, swims, tri] = await rpc([
    { name: 'get_workouts', arguments: { start: sim.start, limit: 20, detail: true, activityType: 'Running' } },
    { name: 'get_workouts', arguments: { activityType: 'Swimming', limit: 200 } },
    { name: 'get_workouts', arguments: { activityType: 'Multisport', limit: 10, detail: true } },
  ]).catch((e) => { throw e; });
  assert.ok(first.detailAvailable > 0);
  const w = { summary: first.summary, workouts: all };
  assert.equal(w.summary.count, sim.activities.length, 'every Apple Health copy merged into its Garmin activity');
  const merged = w.workouts.filter((x) => x.alsoRecordedBy?.length);
  assert.equal(merged.length, copies.length);
  for (const m of merged) assert.deepEqual(new Set([m.source, ...m.alsoRecordedBy.map((x) => x.source)]), new Set(['Garmin', 'Garmin Connect']));
  const runs = body(detailed).workouts;
  const garminRun = runs.flatMap((x) => [x, ...(x.alsoRecordedBy ?? [])]).find((x) => x.source === 'Garmin Connect' && x.garmin?.avgGroundContactTime);
  assert.equal(garminRun.garmin.avgGroundContactTime, 245);
  assert.equal(garminRun.garmin.hrTimeInZone_2 > 0, true);
  assert.equal(garminRun.garmin.splitSummaries[0].splitType, 'INTERVAL_ACTIVE');
  for (const k of Object.keys(garminRun.garmin)) assert.doesNotMatch(k, /^(startLatitude|startLongitude|endLatitude|endLongitude|owner\w*|privacy|locationName)$/);
  const [strengthR] = await rpc([{ name: 'get_workouts', arguments: { activityType: 'Strength', limit: 5, detail: true } }]);
  const strength = body(strengthR).workouts.find((x) => x.garmin?.summarizedExerciseSets);
  assert.equal(strength.garmin.summarizedExerciseSets[0].category, 'SQUAT');
  assert.equal(strength.name, 'Strength');
  assert.equal(body(swims).summary.count, sim.activities.filter((a) => /swim/.test(a.activityType.typeKey)).length);
  const t = body(tri).workouts[0];
  assert.equal(t.garmin.isParent, true);
  const [legsR] = await rpc([{ name: 'get_workouts', arguments: { start: t.start.slice(0, 10), end: t.start.slice(0, 10), detail: true } }]);
  const legs = body(legsR).workouts.filter((x) => x.garmin?.parentId === Number(t.id.slice(7)));
  assert.equal(legs.length, 3, 'the triathlon legs are separate workouts pointing at their parent');
  assert.equal(w.workouts.find((x) => x.manual)?.name, 'Yoga');
});

test('analysis tools run on Garmin metrics like any other', async () => {
  const [trend, cmp, cor, list] = await rpc([
    { name: 'get_trends', arguments: { metric: 'garmin_body_battery_high', window: 28 } },
    { name: 'compare_periods', arguments: { metric: 'rmssd', periodA: { start: sim.trip.from, end: sim.trip.to }, periodB: { start: addDays(sim.trip.to, 1), end: addDays(sim.trip.to, 9) } } },
    { name: 'correlate_metrics', arguments: { metricA: 'garmin_sleep_score', metricB: 'heart_rate_variability_rmssd' } },
    { name: 'list_metrics', arguments: {} },
  ]);
  assert.ok(body(trend));
  const c = body(cmp);
  assert.ok(JSON.stringify(c).includes('heart_rate_variability_rmssd'));
  assert.ok(body(cor));
  const names = new Set(body(list).metrics.map((m) => m.name));
  for (const m of Object.keys(g.GARMIN_METRICS).filter((m) => m !== 'garmin_wheelchair_pushes' && m !== 'garmin_heart_rate_alerts' && m !== 'dietary_energy'))
    assert.ok(names.has(m), `${m} missing from list_metrics`);
});

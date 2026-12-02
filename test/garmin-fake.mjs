// A fake Garmin Connect Personal API over real HTTP, for garmin.test.mjs and the end-to-end test.
// Shapes follow Garmin's Personal API OpenAPI document (developer.garmin.com/gc-developer-program/
// personal/swagger-docs, read 2026-12-02): UserDailySummaryV2DTO, HrvDailySummaryDTO, DailySleepDTO,
// WeightRangeDTO, SummarizedActivityDTO. Two documented quirks are reproduced on purpose: the token
// endpoint answers with the bare JWT as text/plain, and weights come back in GRAMS.
import http from 'node:http';

const DAY = 86400000;
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
export const jwt = (expSec) => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ exp: expSec, sub: 'personal-api' })}.c2lnbmF0dXJl`;

/** Deterministic per-day values, so a test can assert exact numbers. */
export function dayValues(d) {
  const n = Number(d.slice(8, 10));
  return {
    steps: 8000 + n * 10, floors: 5 + (n % 3), active: 500 + n, resting: 1600 + n, rhr: 50 + (n % 5),
    resp: 14, spo2: 96, bbHigh: 80 + (n % 10), bbLow: 20 + (n % 5), stress: n % 7 === 0 ? -1 : 25 + (n % 9),
    moderate: 20, vigorous: 10, hrv: 60 + (n % 6), hrvWeekly: 62, sleepSec: 7 * 3600 + n * 60, sleepScore: 70 + (n % 20),
    weightG: 72000 + n * 10, bodyFat: 18.5,
  };
}

export function startFakeGarmin({ key = 'test-personal-key', from = '2026-10-01', to = '2026-12-02', activities = [], tokenBody = 'plain', behaviour = {}, dataset = null } = {}) {
  const calls = [];
  let tokensIssued = 0;
  const inRange = (d) => d >= from && d <= to;
  const days = (s, e) => { const out = []; for (let d = s; d <= e; d = addDays(d, 1)) if (inRange(d)) out.push(d); return out; };
  const spanOk = (s, e, max) => (Date.parse(e) - Date.parse(s)) / DAY + 1 <= max;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization });
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (behaviour.next) { const b = behaviour.next.shift(); if (behaviour.next.length === 0) delete behaviour.next; if (b) return b(req, res); }
    if (url.pathname === '/personalapitoken-service/personal-api/personal-api-key/token') {
      if (req.method !== 'POST' || req.headers.authorization !== `ApiKey ${key}`) { res.writeHead(401, { 'Content-Type': 'text/plain' }); return res.end('Unauthorized'); }
      tokensIssued++;
      const t = jwt(Math.floor(Date.now() / 1000) + 24 * 3600) + (tokensIssued > 1 ? `x${tokensIssued}` : '');
      if (tokenBody === 'json') return json(200, { access_token: t, expires_in: 86400 });
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end(tokenBody === 'quoted' ? `"${t}"` : t);
    }
    if (!/^Bearer [A-Za-z0-9._~+/=-]+$/.test(req.headers.authorization ?? '')) return json(401, { message: 'unauthorized' });
    const p = url.pathname, q = url.searchParams;
    let m;
    if (dataset) {   // serve a simulated account (test/garmin-sim.mjs) by date range, with Garmin's range limits
      const between = (d, s, e) => d >= s && d <= e;
      if (p === '/usersummary-service/v2/dailysummaries') { const s = q.get('startDate'), e = q.get('endDate'); if (!spanOk(s, e, 366)) return json(400, {}); return json(200, { data: dataset.summaries.filter((x) => between(x.calendarDate, s, e)) }); }
      if ((m = p.match(/^\/hrv-service\/hrv\/daily\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})$/))) { if (!spanOk(m[1], m[2], 31)) return json(400, {}); const l = dataset.hrv.filter((x) => between(x.calendarDate, m[1], m[2])); if (!l.length) { res.writeHead(204); return res.end(); } return json(200, { userProfilePk: 99887766, hrvSummaries: l }); }
      if (p === '/sleep-service/sleep/dailySleepSummariesByDate') { const s = q.get('startDate'), e = q.get('endDate'); if (!spanOk(s, e, 31)) return json(400, {}); return json(200, dataset.sleep.filter((x) => between(x.calendarDate, s, e))); }
      if ((m = p.match(/^\/weight-service\/weight\/range\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})$/))) { if (!spanOk(m[1], m[2], 31)) return json(400, {}); return json(200, { dailyWeightSummaries: dataset.weight.filter((x) => between(x.summaryDate, m[1], m[2])), totalAverage: {}, previousDateWeight: {}, nextDateWeight: {} }); }
      if (p === '/activitylist-service/activities/search/activities') {
        const s = q.get('startDate'), e = q.get('endDate'), start = Number(q.get('start') ?? 0), limit = Number(q.get('limit') ?? 99);
        return json(200, dataset.activities.filter((a) => between(a.startTimeLocal.slice(0, 10), s, e)).slice(start, start + limit));
      }
    }
    if (p === '/usersummary-service/v2/dailysummaries') {
      const s = q.get('startDate'), e = q.get('endDate');
      if (!spanOk(s, e, 366)) return json(400, { message: 'range exceeds 1 year' });
      return json(200, { data: days(s, e).map((d) => { const v = dayValues(d); return {
        uuid: '0b6c0a9e-0000-4000-8000-000000000000', userProfilePk: 123456, calendarDate: d, source: 'DEVICE',
        includesWellnessData: true, includesActivityData: true,
        wellnessChronology: { startTimestampGmt: `${d}T00:00:00.0`, totalDurationInMillis: 86400000 },
        movement: { steps: { goal: 10000, value: v.steps, distanceInMeters: v.steps * 0.75 }, pushes: { goal: 0, value: 0 }, floorsAscended: { goal: 10, value: v.floors }, floorsDescended: { goal: 10, value: v.floors } },
        calories: { burnedResting: v.resting, burnedActive: v.active, burnedTotal: v.resting + v.active, consumedGoal: 2000, consumedValue: 0, consumedRemaining: 2000 },
        heartRate: { minValue: 45, maxValue: 160, restingValue: v.rhr, alertCount: 0 },
        intensityMinutes: { goal: 150, moderate: v.moderate, vigorous: v.vigorous },
        stress: { avgLevel: v.stress, maxLevel: 90, qualifier: 'balanced', totalDurationInMillis: 86400000 },
        bodyBattery: { minValue: v.bbLow, maxValue: v.bbHigh, chargedValue: 60, drainedValue: 55, latestValue: 40, endOfDayValue: 30, featureVersion: '3.0', activityEvents: [{ eventType: 'SLEEP' }] },
        hydration: { goalInMl: 2500, goalInFractionalMl: 2500, consumedInFractionalMl: 0 },
        respiration: { avgValue: v.resp, maxValue: 20, minValue: 10, latestValue: 14, algorithmVersion: 1 },
        pulseOx: { avgValue: v.spo2, minValue: 90, latestValue: 97 },
        jetLag: { tripName: null },
      }; }) });
    }
    if ((m = p.match(/^\/hrv-service\/hrv\/daily\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})$/))) {
      if (!spanOk(m[1], m[2], 31)) return json(400, { message: 'range exceeds 31 days' });
      return json(200, { userProfilePk: 123456, hrvSummaries: days(m[1], m[2]).map((d) => { const v = dayValues(d); return {
        calendarDate: d, weeklyAvg: v.hrvWeekly, lastNightAvg: v.hrv, lastNight5MinHigh: v.hrv + 20, status: 'BALANCED', feedbackPhrase: 'HRV_BALANCED_1',
        baseline: { lowUpper: 50, balancedLow: 55, balancedUpper: 70, markerValue: 0.5 }, createTimeStamp: `${d}T06:00:00.0` }; }) });
    }
    if (p === '/sleep-service/sleep/dailySleepSummariesByDate') {
      const s = q.get('startDate'), e = q.get('endDate');
      if (!spanOk(s, e, 31)) return json(400, { message: 'range exceeds 31 days' });
      return json(200, days(s, e).map((d) => { const v = dayValues(d); return {
        id: 1, userProfilePK: 123456, calendarDate: d, sleepTimeSeconds: v.sleepSec, napTimeSeconds: 0, sleepWindowConfirmed: true,
        sleepStartTimestampGMT: Date.parse(`${d}T00:00:00Z`) - 8 * 3600000, sleepEndTimestampGMT: Date.parse(`${d}T00:00:00Z`) - 3600000,
        deepSleepSeconds: 5000, lightSleepSeconds: 14000, remSleepSeconds: 6000, awakeSleepSeconds: 600, averageRespirationValue: 14,
        avgHeartRate: 52, sleepScores: { overall: { value: v.sleepScore, qualifierKey: 'GOOD' } }, userNote: 'private note' }; }));
    }
    if ((m = p.match(/^\/weight-service\/weight\/range\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})$/))) {
      if (!spanOk(m[1], m[2], 31)) return json(400, { message: 'range exceeds 31 days' });
      return json(200, { dailyWeightSummaries: days(m[1], m[2]).filter((d) => Number(d.slice(8)) % 3 === 0).map((d) => { const v = dayValues(d); const w = { date: `${d}T07:00:00.000`, calendarDate: d, weight: v.weightG, bmi: 22.1, bodyFat: v.bodyFat, timestampGMT: `${d}T06:00:00.000+0000` };
        return { summaryDate: d, numOfWeightEntries: 1, minWeight: v.weightG, maxWeight: v.weightG, latestWeight: w, allWeightMetrics: [w] }; }), totalAverage: {} });
    }
    if (p === '/activitylist-service/activities/search/activities') {
      const s = q.get('startDate'), e = q.get('endDate');
      const list = activities.filter((a) => a.startTimeLocal.slice(0, 10) >= s && a.startTimeLocal.slice(0, 10) <= e);
      const start = Number(q.get('start') ?? 0), limit = Number(q.get('limit') ?? 99);
      return json(200, list.slice(start, start + limit));
    }
    return json(404, { message: 'not found' });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({ base: `http://127.0.0.1:${port}`, calls, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }), get tokensIssued() { return tokensIssued; } });
  }));
}

/** A SummarizedActivityDTO the way Garmin lists it. */
export const activity = (id, typeKey, startLocal, offsetH, durationS, extra = {}) => {
  const gmt = new Date(Date.parse(startLocal.replace(' ', 'T') + 'Z') - offsetH * 3600000).toISOString().replace('T', ' ').slice(0, 19);
  return { activityId: id, activityName: `${typeKey} ${id}`, startTimeLocal: startLocal, startTimeGMT: gmt,
    activityType: { typeId: 1, typeKey, parentTypeId: 17 }, distance: 10000, duration: durationS, elapsedDuration: durationS + 60,
    calories: 650, averageHR: 148, maxHR: 172, elevationGain: 85, startLatitude: 48.2, startLongitude: 16.37,
    ownerDisplayName: 'someone', ownerFullName: 'Some One', activityTrainingLoad: 120.5, aerobicTrainingEffect: 3.2, ...extra };
};

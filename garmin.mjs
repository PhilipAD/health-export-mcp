// Garmin Connect, live, through Garmin's official Personal API (zero dependencies).
//
// The Personal API (developer.garmin.com/gc-developer-program/personal) lets a Garmin user create a
// key for their OWN data in Garmin Connect web (Settings > Personal API), exchange it for a 24-hour
// bearer token, and read their summaries and activities. No Garmin password, no scraping, and the
// key can be revoked at any time. This module:
//
//   1. resolves the key (GARMIN_PERSONAL_API_KEY, GARMIN_PERSONAL_API_KEY_FILE, or the file Garmin's
//      own `gc-personal` CLI uses), exchanges it for a token and caches the token beside the data;
//   2. syncs a window of days into a LOCAL cache (never the iCloud export folder, never any server
//      of ours): daily summaries, overnight HRV, sleep, weigh-ins and activities;
//   3. turns that cache into the export's own shapes, so every existing tool reads Garmin next to
//      Apple Health: daily metrics fill only days Apple Health has nothing for (Health always wins,
//      so a Garmin Connect that also syncs into Apple Health is never counted twice), and activities
//      join the workouts list under the app's duplicate rule (same activity type, overlapping by at
//      least half of the shorter one, different sources: one record, the others in alsoRecordedBy).
//
// Units follow the export, not Garmin: percentages are 0..1 fractions, weight in kg (Garmin returns
// grams), sleep in hours. Garmin's overnight HRV is RMSSD, so it is heart_rate_variability_rmssd,
// never Apple Health's SDNN heart_rate_variability: the two statistics are not interchangeable.
//
// Network calls happen only in syncGarmin: the server's background sync (when a key is set up) and the
// `garmin sync` CLI. Every tool is a pure read over the local cache, like every other tool.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const SOURCE_LABEL = 'Garmin Connect';
export const DEFAULT_BASE_URL = 'https://personal.connectapi.garmin.com';
export const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token';
const CACHE_VERSION = 1;
const TOKEN_TTL_FALLBACK_MS = 23 * 3600 * 1000;   // documented: 24 h; refreshed an hour early
const REFRESH_EARLY_MS = 3600 * 1000;
const TIMEOUT_MS = 30000;
export const MAX_SYNC_DAYS = 366;
export const DEFAULT_SYNC_DAYS = 30;
// Per-endpoint maximum range, from Garmin's OpenAPI descriptions (Personal API Swagger).
const MAX_RANGE = { dailySummaries: 366, sleep: 31, hrv: 31, weight: 31 };
const ACTIVITY_PAGE = 100;
const MAX_ACTIVITY_PAGES = 50;

// ---- configuration --------------------------------------------------------------------------

const expandHome = (p) => (p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

/** Where the Garmin cache and token live: never the iCloud export folder (that syncs to every
 *  device), always a folder only this user can read. */
export function garminDir(env = process.env) {
  return path.resolve(expandHome(env.HEALTH_GARMIN_DIR || path.join(os.homedir(), '.config', 'health-export-mcp', 'garmin')));
}

/** The key, and where it came from. Same precedence as Garmin's own client: explicit env var, then
 *  an explicit key file, then the default file `gc-personal` writes, so a key saved by either works
 *  for both. Returns { key: null } when there is none (Garmin simply is not configured). */
export function resolveKey(env = process.env, read = (p) => fs.readFileSync(p, 'utf8')) {
  if (env.HEALTH_GARMIN === '0') return { key: null, source: 'disabled (HEALTH_GARMIN=0)' };
  const fromEnv = (env.GARMIN_PERSONAL_API_KEY ?? '').trim();
  if (fromEnv) return { key: fromEnv, source: 'GARMIN_PERSONAL_API_KEY' };
  const explicit = env.GARMIN_PERSONAL_API_KEY_FILE;
  const file = expandHome(explicit || path.join('~', '.config', 'garmin', 'connect-personal-api-key'));
  let text;
  try { text = read(file); } catch (e) {
    if (explicit) throw new Error(`GARMIN_PERSONAL_API_KEY_FILE (${file}) cannot be read: ${e.code || e.message}`);
    return { key: null, source: null };
  }
  const key = String(text).trim();
  if (!key) {
    if (explicit) throw new Error(`GARMIN_PERSONAL_API_KEY_FILE (${file}) is empty`);
    return { key: null, source: null };
  }
  return { key, source: file };
}

export function baseUrl(env = process.env) {
  const u = (env.GARMIN_PERSONAL_API_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  // The key is sent to this host. Only Garmin's two documented hosts are accepted, so a typo or a
  // planted variable cannot send it anywhere else.
  // A loopback URL is allowed too, for testing against a local fake Garmin: the key then never
  // leaves this machine.
  if (!/^https:\/\/personal\.connectapi\.garmin\.(com|cn)$/.test(u) && !/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(u)) {
    throw new Error(`GARMIN_PERSONAL_API_BASE_URL must be https://personal.connectapi.garmin.com or .cn, not ${u}`);
  }
  return u;
}

// ---- token ----------------------------------------------------------------------------------

const fingerprint = (key, base) => crypto.createHash('sha256').update(`${base}\n${key}`).digest('hex').slice(0, 16);

/** `exp` from a JWT, in ms, or null. The token is never logged; only its claim is read. */
export function jwtExpiryMs(token) {
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return Number.isFinite(claims.exp) ? claims.exp * 1000 : null;
  } catch { return null; }
}

/** Garmin's token endpoint answers with the JWT as plain text; tolerate a quoted string and a JSON
 *  body too, as other Personal API clients have seen. Throws on anything that is not a token. */
export function parseTokenBody(text) {
  const body = String(text ?? '').trim();
  if (!body) throw new Error('Garmin returned an empty token response');
  let token, expiresIn = null;
  if (body.startsWith('{')) {
    let j;
    try { j = JSON.parse(body); } catch { throw new Error('Garmin returned a token response that is not valid JSON'); }
    token = j.access_token ?? j.accessToken ?? j.token;
    expiresIn = Number(j.expires_in ?? j.expiresIn) || null;
  } else {
    token = body.replace(/^"|"$/g, '');
  }
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/=-]+$/.test(token)) {
    throw new Error('Garmin returned a token response that does not contain a token');
  }
  return { token, expiresIn };
}

function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const redact = (s, ...secrets) => secrets.reduce((m, x) => (x ? m.split(x).join('***') : m), String(s));

export class GarminError extends Error {
  constructor(message, { status = null, kind = 'api' } = {}) { super(message); this.status = status; this.kind = kind; }
}

/**
 * A Personal API client. `fetch` and `now` are injectable so the tests drive a fake Garmin over
 * real HTTP and a fake clock; production uses the global fetch.
 */
export class GarminClient {
  constructor({ apiKey, base = DEFAULT_BASE_URL, dir = garminDir(), fetchImpl = globalThis.fetch, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    if (!apiKey) throw new GarminError('No Garmin Personal API key', { kind: 'no_key' });
    this.apiKey = apiKey; this.base = base; this.dir = dir;
    this.fetch = fetchImpl; this.now = now; this.sleep = sleep;
    this.tokenFile = path.join(dir, 'token.json');
    this.fp = fingerprint(apiKey, base);
    this.requests = 0;
  }

  #cached() {
    try {
      const c = JSON.parse(fs.readFileSync(this.tokenFile, 'utf8'));
      if (c.fingerprint === this.fp && typeof c.access_token === 'string' && c.expires_at - REFRESH_EARLY_MS > this.now()) return c.access_token;
    } catch { /* no cache, or unreadable: exchange */ }
    return null;
  }

  async #timed(url, init) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try { return await this.fetch(url, { ...init, signal: ac.signal }); }
    catch (e) {
      throw new GarminError(redact(`Could not reach Garmin (${e.name === 'AbortError' ? 'timed out' : e.message})`, this.apiKey, this.bearer), { kind: 'network' });
    } finally { clearTimeout(t); }
  }

  async token({ force = false } = {}) {
    if (!force) { const c = this.#cached(); if (c) return (this.bearer = c); }
    const res = await this.#timed(this.base + TOKEN_PATH, { method: 'POST', headers: { Authorization: `ApiKey ${this.apiKey}`, Accept: 'text/plain, application/json' } });
    const text = await res.text();
    if (res.status === 401 || res.status === 403) {
      throw new GarminError('Garmin refused the Personal API key: it is wrong, expired or was deleted. Create a new key in Garmin Connect (Settings > Personal API) and save it with `npx health-export-mcp garmin auth`.', { status: res.status, kind: 'key_refused' });
    }
    if (!res.ok) throw new GarminError(`Garmin's token service answered HTTP ${res.status}. Try again later.`, { status: res.status });
    const { token, expiresIn } = parseTokenBody(text);
    const exp = jwtExpiryMs(token) ?? (expiresIn ? this.now() + expiresIn * 1000 : this.now() + TOKEN_TTL_FALLBACK_MS);
    try { writePrivate(this.tokenFile, JSON.stringify({ fingerprint: this.fp, access_token: token, expires_at: exp })); }
    catch { /* an unwritable cache only costs an extra exchange next time */ }
    return (this.bearer = token);
  }

  /** GET a Personal API path. One retry with a fresh token on 401 (Garmin can revoke a token before
   *  it expires); 429 and 5xx back off and retry twice, honouring Retry-After. */
  async get(p, query = {}) {
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)]));
    const url = `${this.base}${p}${qs.size ? `?${qs}` : ''}`;
    let token = await this.token();
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      this.requests++;
      const res = await this.#timed(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
      if (res.status === 401 && !refreshed) { refreshed = true; token = await this.token({ force: true }); continue; }
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        const raw = res.headers.get('retry-after');
        const ra = raw == null || raw.trim() === '' ? NaN : Number(raw);   // Number(null) is 0: no header must not mean "retry now"
        await this.sleep(Number.isFinite(ra) && ra >= 0 ? Math.min(ra, 60) * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      const text = await res.text();
      if (res.status === 204 || (res.ok && !text.trim())) return null;
      if (!res.ok) {
        const why = res.status === 429 ? 'Garmin is rate-limiting this key; try again in a few minutes'
          : res.status === 401 ? 'Garmin refused the token twice; the key may have been deleted'
          : res.status === 404 ? 'not found' : 'Garmin returned an error';
        throw new GarminError(`GET ${p} answered HTTP ${res.status}: ${why}`, { status: res.status, kind: res.status === 401 ? 'key_refused' : 'api' });
      }
      try { return JSON.parse(text); } catch { throw new GarminError(`GET ${p} returned something that is not JSON`); }
    }
  }
}

// ---- dates ----------------------------------------------------------------------------------

const DAY = 86400000;
export const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (day, n) => isoDay(Date.parse(`${day}T00:00:00Z`) + n * DAY);
/** Local calendar day "today" on this machine (Garmin keys every summary by the user's local day). */
export const localToday = (now = Date.now()) => { const d = new Date(now); return isoDay(now - d.getTimezoneOffset() * 60000); };

/** [start, end] inclusive, cut into windows of at most `max` days. */
export function windows(start, end, max) {
  const out = [];
  for (let s = start; s <= end; s = addDays(s, max)) {
    const e = addDays(s, max - 1);
    out.push([s, e < end ? e : end]);
  }
  return out;
}

// ---- mapping Garmin to the export's shapes ----------------------------------------------------

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
/** `movement.steps` is { goal, value, distanceInMeters } in Garmin's schema; some clients have seen
 *  a bare number. Accept both, never guess anything else. */
const movementValue = (m) => (m && typeof m === 'object' ? num(m.value) : num(m));
const round = (n, p = 3) => (n == null ? null : Math.round(n * 10 ** p) / 10 ** p);

/** Garmin's typeKey to Apple's HKWorkoutActivityType raw value: the same table the app uses for
 *  imports (Sources/WorkoutImport/ActivityFiles.swift SportMapping), because the duplicate rule
 *  only pairs workouts of the SAME type. */
const HK = { running: 37, cycling: 13, walking: 52, hiking: 24, swimming: 46, rowing: 35, elliptical: 16, stairClimbing: 44,
  traditionalStrengthTraining: 50, crossTraining: 11, highIntensityIntervalTraining: 63, yoga: 57, pilates: 66,
  downhillSkiing: 61, crossCountrySkiing: 60, snowboarding: 67, snowSports: 40, skatingSports: 39, paddleSports: 31,
  surfingSports: 45, sailing: 38, climbing: 9, golf: 21, soccer: 41, tennis: 48, badminton: 4, squash: 43,
  tableTennis: 47, pickleball: 79, boxing: 8, mixedCardio: 73, cardioDance: 77, racquetball: 34, swimBikeRun: 82, other: 3000 };
const HK_NAME = { 37: 'Running', 13: 'Cycling', 52: 'Walking', 24: 'Hiking', 46: 'Swimming', 35: 'Rowing', 16: 'Elliptical',
  44: 'Stairs', 50: 'Strength', 11: 'Cross Training', 63: 'HIIT', 57: 'Yoga', 66: 'Pilates', 61: 'Downhill Skiing',
  60: 'Cross-Country Skiing', 67: 'Snowboarding', 40: 'Snow Sports', 39: 'Skating', 31: 'Paddling', 45: 'Surfing',
  38: 'Sailing', 9: 'Climbing', 21: 'Golf', 41: 'Football', 48: 'Tennis', 4: 'Badminton', 43: 'Squash',
  47: 'Table Tennis', 79: 'Pickleball', 8: 'Boxing', 73: 'Mixed Cardio', 77: 'Dance', 34: 'Racquetball',
  82: 'Multisport', 3000: 'Other' };
const EXACT = [['trailrun', 'running'], ['virtualrun', 'running'], ['treadmill', 'running'], ['running', 'running'], ['run', 'running'],
  ['ebikeride', 'cycling'], ['virtualride', 'cycling'], ['mountainbike', 'cycling'], ['cycling', 'cycling'], ['biking', 'cycling'],
  ['hike', 'hiking'], ['hiking', 'hiking'], ['mountaineering', 'hiking'], ['walk', 'walking'], ['walking', 'walking'],
  ['openwaterswim', 'swimming'], ['swim', 'swimming'], ['rowing', 'rowing'], ['elliptical', 'elliptical'],
  ['stairstepper', 'stairClimbing'], ['stair', 'stairClimbing'], ['weighttraining', 'traditionalStrengthTraining'],
  ['strength', 'traditionalStrengthTraining'], ['crossfit', 'crossTraining'], ['hiit', 'highIntensityIntervalTraining'],
  ['yoga', 'yoga'], ['pilates', 'pilates'], ['alpineskiing', 'downhillSkiing'], ['backcountryski', 'downhillSkiing'],
  ['crosscountryskiing', 'crossCountrySkiing'], ['snowboard', 'snowboarding'], ['snowshoe', 'snowSports'],
  ['kayaking', 'paddleSports'], ['canoeing', 'paddleSports'], ['standuppaddling', 'paddleSports'], ['paddling', 'paddleSports'],
  ['surfing', 'surfingSports'], ['sail', 'sailing'], ['rockclimbing', 'climbing'], ['climbing', 'climbing'], ['golf', 'golf'],
  ['soccer', 'soccer'], ['tennis', 'tennis'], ['badminton', 'badminton'], ['squash', 'squash'], ['tabletennis', 'tableTennis'],
  ['pickleball', 'pickleball'], ['boxing', 'boxing'], ['multisport', 'swimBikeRun'], ['triathlon', 'swimBikeRun']];
const INSIDE = [['swim', 'swimming'], ['cycling', 'cycling'], ['biking', 'cycling'], ['running', 'running'], ['walking', 'walking'],
  ['hiking', 'hiking'], ['rowing', 'rowing'], ['snowboard', 'snowboarding'], ['skiing', 'downhillSkiing'],
  ['strength', 'traditionalStrengthTraining'], ['cardio', 'mixedCardio'], ['yoga', 'yoga'], ['pilates', 'pilates'],
  ['paddl', 'paddleSports'], ['climb', 'climbing']];

export function activityTypeFor(typeKey) {
  const k = String(typeKey ?? '').toLowerCase().replace(/[^a-z]/g, '');
  const hit = EXACT.find(([w]) => k === w) ?? EXACT.find(([w]) => k.startsWith(w)) ?? INSIDE.find(([w]) => k.includes(w));
  return HK[hit ? hit[1] : 'other'];
}

/** "2026-10-20 07:00:00" local + "2026-10-20 05:00:00" GMT -> "2026-10-20T07:00:00+02:00": the ISO
 *  form with the local offset that every workout in the export carries. Null when either is unusable. */
export function localIso(local, gmt) {
  const l = Date.parse(String(local ?? '').replace(' ', 'T') + 'Z');
  const g = Date.parse(String(gmt ?? '').replace(' ', 'T') + (String(gmt ?? '').endsWith('Z') ? '' : 'Z'));
  if (!Number.isFinite(l) || !Number.isFinite(g)) return null;
  const off = Math.round((l - g) / 60000);
  if (Math.abs(off) > 14 * 60) return null;
  const sign = off < 0 ? '-' : '+';
  const a = Math.abs(off);
  return `${new Date(l).toISOString().slice(0, 19)}${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

/** A Garmin activity as an export workout record. Location, owner and social fields are dropped:
 *  only what a workout record in the export already carries goes out. */
export function workoutFromActivity(a) {
  if (!a || typeof a !== 'object' || a.activityId == null) return null;
  const typeKey = a.activityType && typeof a.activityType === 'object' ? a.activityType.typeKey : a.activityType;
  const start = localIso(a.startTimeLocal, a.startTimeGMT);
  const duration = num(a.duration) ?? num(a.elapsedDuration);
  if (!start || duration == null) return null;
  const offset = start.slice(19);                                   // "+02:00"
  const offMin = (offset[0] === '-' ? -1 : 1) * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4, 6)));
  const endInstant = Date.parse(start) + Math.round(duration * 1000);
  const end = `${new Date(endInstant + offMin * 60000).toISOString().slice(0, 19)}${offset}`;
  const activityType = activityTypeFor(typeKey);
  const w = {
    id: `garmin-${a.activityId}`,
    name: HK_NAME[activityType] ?? 'Other',
    activityType,
    start, end,
    duration: round(duration, 1),
    source: SOURCE_LABEL,
    garminActivityType: typeKey ?? null,
  };
  const put = (k, v) => { if (v != null) w[k] = v; };
  put('title', typeof a.activityName === 'string' && a.activityName.trim() ? a.activityName.trim() : null);
  put('distanceMeters', round(num(a.distance), 1));
  put('activeEnergyBurned', round(num(a.calories), 1));
  put('avgHeartRate', round(num(a.averageHR), 1));
  put('maxHeartRate', round(num(a.maxHR), 1));
  put('elevationAscendedMeters', round(num(a.elevationGain), 1));
  put('avgPowerWatts', round(num(a.avgPower), 1));
  put('avgRunningCadence', round(num(a.averageRunningCadenceInStepsPerMinute), 1));
  put('trainingLoad', round(num(a.activityTrainingLoad), 1));
  put('aerobicTrainingEffect', round(num(a.aerobicTrainingEffect), 1));
  put('anaerobicTrainingEffect', round(num(a.anaerobicTrainingEffect), 1));
  put('vo2Max', round(num(a.vO2MaxValue), 1));
  if (a.manualActivity === true || a.isManualActivity === true) w.manual = true;
  // Everything else Garmin recorded for the activity, verbatim (heart-rate and power zones, cadence,
  // running dynamics, splits, training effect labels, strength sets, swim and dive metrics), minus
  // the private fields trimActivity drops: nothing measured is held back from the agent.
  const rest = {};
  for (const [k, v] of Object.entries(trimActivity(a))) {
    if (v == null || GARMIN_TOP.has(k)) continue;
    if (Array.isArray(v) && !v.length) continue;
    rest[k] = v;
  }
  const at = a.activityType && typeof a.activityType === 'object' ? a.activityType : null;
  if (at?.typeId != null) rest.activityTypeId = at.typeId;
  if (at?.parentTypeId != null) rest.parentActivityTypeId = at.parentTypeId;
  if (Object.keys(rest).length) w.garmin = rest;
  return w;
}
// Fields already promoted to the workout record's own keys.
const GARMIN_TOP = new Set(['activityId', 'activityName', 'startTimeLocal', 'startTimeGMT', 'activityType', 'duration', 'distance',
  'calories', 'averageHR', 'maxHR', 'elevationGain', 'avgPower', 'averageRunningCadenceInStepsPerMinute', 'activityTrainingLoad',
  'aerobicTrainingEffect', 'anaerobicTrainingEffect', 'vO2MaxValue', 'manualActivity', 'isManualActivity']);

/** Metric name -> { unit, cumulative, title } for every metric this module can produce. The first
 *  group are the export's own metrics (Garmin fills days Apple Health lacks); the garmin_* ones exist
 *  only in Garmin. Every measured number in Garmin's daily summary, HRV, sleep and weigh-in records
 *  has a metric here; categorical metadata travels with each day as `x` (see dailyFromCache). */
const g_ = (unit, title, cumulative = false) => ({ unit, cumulative, title });
export const GARMIN_METRICS = {
  // Apple Health metrics Garmin can fill.
  step_count: { unit: 'count', cumulative: true },
  walking_running_distance: { unit: 'm', cumulative: true },
  active_energy: { unit: 'kcal', cumulative: true },
  basal_energy_burned: { unit: 'kcal', cumulative: true },
  dietary_energy: { unit: 'kcal', cumulative: true },
  dietary_water: { unit: 'mL', cumulative: true },
  flights_climbed: { unit: 'count', cumulative: true },
  resting_heart_rate: { unit: 'count/min', cumulative: false },
  respiratory_rate: { unit: 'count/min', cumulative: false },
  blood_oxygen_saturation: { unit: '%', cumulative: false },
  heart_rate_variability_rmssd: { unit: 'ms', cumulative: false },
  sleep_analysis: { unit: 'hr', cumulative: false },
  weight_body_mass: { unit: 'kg', cumulative: false },
  body_fat_percentage: { unit: '%', cumulative: false },
  body_mass_index: { unit: 'count', cumulative: false },
  // Daily summary.
  garmin_day_minutes: g_('min', 'Garmin day length (minutes; 1380 or 1500 on a clock change), with the day window and any trip as metadata'),
  garmin_steps_goal: g_('count', 'Garmin daily step goal'),
  garmin_floors_descended: g_('count', 'Garmin floors descended', true),
  garmin_wheelchair_pushes: g_('count', 'Garmin wheelchair pushes', true),
  garmin_calories_total: g_('kcal', 'Garmin total calories burned', true),
  garmin_calories_goal: g_('kcal', 'Garmin calorie intake goal'),
  garmin_heart_rate_min: g_('count/min', 'Garmin lowest heart rate of the day'),
  garmin_heart_rate_max: g_('count/min', 'Garmin highest heart rate of the day'),
  garmin_heart_rate_alerts: g_('count', 'Garmin abnormal heart rate alerts', true),
  garmin_intensity_minutes: g_('min', 'Garmin intensity minutes (vigorous counted twice)', true),
  garmin_intensity_moderate: g_('min', 'Garmin moderate intensity minutes', true),
  garmin_intensity_vigorous: g_('min', 'Garmin vigorous intensity minutes', true),
  garmin_intensity_goal: g_('min', 'Garmin weekly intensity minutes goal'),
  garmin_stress_avg: g_('score', 'Garmin stress level (daily average, 0-100)'),
  garmin_stress_max: g_('score', 'Garmin stress level (daily maximum, 0-100)'),
  garmin_stress_rest_minutes: g_('min', 'Garmin minutes at rest (stress)', true),
  garmin_stress_low_minutes: g_('min', 'Garmin minutes of low stress', true),
  garmin_stress_medium_minutes: g_('min', 'Garmin minutes of medium stress', true),
  garmin_stress_high_minutes: g_('min', 'Garmin minutes of high stress', true),
  garmin_stress_activity_minutes: g_('min', 'Garmin minutes too active to measure stress', true),
  garmin_stress_unmeasured_minutes: g_('min', 'Garmin minutes with stress not measured', true),
  garmin_body_battery_high: g_('score', 'Garmin Body Battery (daily high)'),
  garmin_body_battery_low: g_('score', 'Garmin Body Battery (daily low)'),
  garmin_body_battery_charged: g_('score', 'Garmin Body Battery charged during the day'),
  garmin_body_battery_drained: g_('score', 'Garmin Body Battery drained during the day'),
  garmin_body_battery_end: g_('score', 'Garmin Body Battery at the end of the day'),
  garmin_hydration_goal: g_('mL', 'Garmin hydration goal'),
  garmin_respiration_min: g_('count/min', 'Garmin lowest respiration rate'),
  garmin_respiration_max: g_('count/min', 'Garmin highest respiration rate'),
  garmin_spo2_min: g_('%', 'Garmin lowest SpO2 of the day'),
  garmin_spo2_altitude: g_('m', 'Garmin average altitude during SpO2 readings'),
  // HRV.
  garmin_hrv_weekly_avg: g_('ms', 'Garmin HRV 7-night average (RMSSD)'),
  garmin_hrv_5min_high: g_('ms', 'Garmin highest 5-minute HRV overnight (RMSSD)'),
  garmin_hrv_baseline_low: g_('ms', 'Garmin HRV balanced range, lower bound'),
  garmin_hrv_baseline_high: g_('ms', 'Garmin HRV balanced range, upper bound'),
  // Sleep.
  garmin_sleep_score: g_('score', 'Garmin sleep score (0-100)'),
  garmin_sleep_deep_hours: g_('hr', 'Garmin deep sleep'),
  garmin_sleep_light_hours: g_('hr', 'Garmin light sleep'),
  garmin_sleep_rem_hours: g_('hr', 'Garmin REM sleep'),
  garmin_sleep_awake_hours: g_('hr', 'Garmin time awake in the sleep window'),
  garmin_sleep_unmeasurable_hours: g_('hr', 'Garmin sleep that could not be staged'),
  garmin_sleep_awake_count: g_('count', 'Garmin times awake overnight'),
  garmin_nap_hours: g_('hr', 'Garmin naps'),
  garmin_sleep_need_minutes: g_('min', 'Garmin sleep need for the night'),
  garmin_sleep_heart_rate: g_('count/min', 'Garmin average heart rate asleep'),
  garmin_sleep_stress: g_('score', 'Garmin average stress asleep'),
  garmin_sleep_spo2_avg: g_('%', 'Garmin average SpO2 asleep'),
  garmin_sleep_spo2_low: g_('%', 'Garmin lowest SpO2 asleep'),
  garmin_sleep_spo2_high: g_('%', 'Garmin highest SpO2 asleep'),
  garmin_sleep_spo2_events: g_('count', 'Garmin SpO2 readings below the alert threshold asleep'),
  garmin_sleep_respiration_avg: g_('count/min', 'Garmin average respiration asleep'),
  garmin_sleep_respiration_low: g_('count/min', 'Garmin lowest respiration asleep'),
  garmin_sleep_respiration_high: g_('count/min', 'Garmin highest respiration asleep'),
  // Weigh-ins (body composition from a Garmin Index scale).
  garmin_body_water_percentage: g_('%', 'Garmin body water'),
  garmin_muscle_mass: g_('kg', 'Garmin muscle mass'),
  garmin_bone_mass: g_('kg', 'Garmin bone mass'),
  garmin_visceral_fat: g_('score', 'Garmin visceral fat rating'),
  garmin_metabolic_age: g_('years', 'Garmin metabolic age'),
  garmin_physique_rating: g_('score', 'Garmin physique rating'),
};

const minutes = (ms) => { const n = num(ms); return n == null ? null : round(n / 60000, 1); };
const hours = (sec) => { const n = num(sec); return n == null ? null : round(n / 3600, 3); };
const pct = (v) => { const n = num(v); return n != null && n > 0 && n <= 100 ? round(n / 100, 4) : null; };
const grams = (v) => { const n = num(v); return n == null || n <= 0 ? null : round(n >= 400 ? n / 1000 : n, 3); };
/** Epoch ms (Garmin's sleep and weigh-in timestamps) or an ISO-like string, as ISO; null otherwise. */
const isoOf = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v).toISOString();
  if (typeof v === 'string' && Number.isFinite(Date.parse(v))) return v;
  return null;
};
/** Local wall-clock ISO for a Garmin "local" epoch (local time encoded as if UTC), no offset. */
const localWall = (v) => (typeof v === 'number' && Number.isFinite(v) ? new Date(v).toISOString().slice(0, 19) : (typeof v === 'string' ? v : null));
const compact = (o) => { const out = {}; for (const [k, v] of Object.entries(o)) if (v != null && v !== '' && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length)) out[k] = v; return Object.keys(out).length ? out : null; };

/** The synced cache as { metric: [{d, v, x?}] } in the export's units. `x` is the day's categorical
 *  metadata (statuses, qualifiers, windows), served by the data tools as `meta` at day granularity. */
export function dailyFromCache(cache) {
  const out = Object.create(null);
  const put = (metric, d, v, x) => {
    if (v == null || !/^\d{4}-\d{2}-\d{2}$/.test(String(d))) return;
    (out[metric] ??= new Map()).set(d, x ? { v, x } : { v });
  };
  for (const s of Object.values(cache?.summaries ?? {})) {
    const d = s.calendarDate;
    const mv = s.movement ?? {};
    put('step_count', d, movementValue(mv.steps));
    put('walking_running_distance', d, num(mv.steps?.distanceInMeters) ?? num(mv.distanceMeters));
    put('garmin_steps_goal', d, num(mv.steps?.goal));
    put('flights_climbed', d, movementValue(mv.floorsAscended), compact({ goal: num(mv.floorsAscended?.goal) }));
    put('garmin_floors_descended', d, movementValue(mv.floorsDescended), compact({ goal: num(mv.floorsDescended?.goal) }));
    const pushes = movementValue(mv.pushes);
    put('garmin_wheelchair_pushes', d, pushes > 0 ? pushes : null, compact({ goal: num(mv.pushes?.goal) }));
    const c = s.calories ?? {};
    put('active_energy', d, num(c.burnedActive));
    put('basal_energy_burned', d, num(c.burnedResting));
    put('garmin_calories_total', d, num(c.burnedTotal));
    put('dietary_energy', d, num(c.consumedValue) > 0 ? num(c.consumedValue) : null);   // 0 means nothing logged
    put('garmin_calories_goal', d, num(c.consumedGoal), compact({ remaining: num(c.consumedRemaining) }));
    const hr = s.heartRate ?? {};
    put('resting_heart_rate', d, num(hr.restingValue));
    put('garmin_heart_rate_min', d, num(hr.minValue));
    put('garmin_heart_rate_max', d, num(hr.maxValue));
    put('garmin_heart_rate_alerts', d, num(hr.alertCount));
    const im = s.intensityMinutes ?? {};
    const mod = num(im.moderate), vig = num(im.vigorous);
    put('garmin_intensity_minutes', d, mod == null && vig == null ? null : (mod ?? 0) + 2 * (vig ?? 0));
    put('garmin_intensity_moderate', d, mod);
    put('garmin_intensity_vigorous', d, vig);
    put('garmin_intensity_goal', d, num(im.goal));
    const st = s.stress ?? {};
    const avgSt = num(st.avgLevel), maxSt = num(st.maxLevel);
    const stressMeta = compact({ qualifier: st.qualifier, restShare: num(st.restProportion), lowShare: num(st.lowStressProportion),
      mediumShare: num(st.mediumStressProportion), highShare: num(st.highStressProportion), activityShare: num(st.activityProportion),
      unmeasuredShare: num(st.uncategorizedProportion), measuredMinutes: minutes(st.totalDurationInMillis) });
    put('garmin_stress_avg', d, avgSt != null && avgSt >= 0 ? avgSt : null, stressMeta);   // Garmin uses -1/-2 for "not enough data"
    put('garmin_stress_max', d, maxSt != null && maxSt >= 0 ? maxSt : null);
    put('garmin_stress_rest_minutes', d, minutes(st.restDurationInMillis));
    put('garmin_stress_low_minutes', d, minutes(st.lowStressDurationInMillis));
    put('garmin_stress_medium_minutes', d, minutes(st.mediumStressDurationInMillis));
    put('garmin_stress_high_minutes', d, minutes(st.highStressDurationInMillis));
    put('garmin_stress_activity_minutes', d, minutes(st.activityDurationInMillis));
    put('garmin_stress_unmeasured_minutes', d, minutes(st.uncategorizedDurationInMillis));
    const bb = s.bodyBattery ?? {};
    const fb = (e) => (e && typeof e === 'object' ? compact({ at: isoOf(e.eventTimestampGmt), level: e.bodyBatteryLevel, short: e.feedbackShortType, long: e.feedbackLongType }) : null);
    const bbEvents = Array.isArray(bb.activityEvents) ? bb.activityEvents.map((e) => compact({ type: e.eventType, start: isoOf(e.eventStartTimeGmt), minutes: minutes(e.durationInMilliseconds),
      impact: num(e.bodyBatteryImpact), feedback: e.feedbackType ?? e.shortFeedback, activityName: e.activityName, activityType: e.activityType })).filter(Boolean) : [];
    put('garmin_body_battery_high', d, num(bb.maxValue), compact({ latest: num(bb.latestValue), version: bb.featureVersion,
      feedback: fb(bb.dynamicFeedbackEvent), endOfDayFeedback: fb(bb.endOfDayDynamicFeedbackEvent), events: bbEvents.length ? bbEvents : null }));
    put('garmin_body_battery_low', d, num(bb.minValue));
    put('garmin_body_battery_charged', d, num(bb.chargedValue));
    put('garmin_body_battery_drained', d, num(bb.drainedValue));
    put('garmin_body_battery_end', d, num(bb.endOfDayValue));
    const hy = s.hydration ?? {};
    const drank = num(hy.consumedInFractionalMl);
    put('dietary_water', d, drank > 0 ? round(drank, 1) : null);
    put('garmin_hydration_goal', d, num(hy.goalInFractionalMl) ?? num(hy.goalInMl), compact({ goalMl: num(hy.goalInMl) }));
    const rs = s.respiration ?? {};
    put('respiratory_rate', d, num(rs.avgValue), compact({ latest: num(rs.latestValue), latestAt: isoOf(rs.latestTimestampGmt), algorithm: num(rs.algorithmVersion) }));
    put('garmin_respiration_min', d, num(rs.minValue));
    put('garmin_respiration_max', d, num(rs.maxValue));
    const ox = s.pulseOx ?? {};
    put('blood_oxygen_saturation', d, pct(ox.avgValue), compact({ latest: pct(ox.latestValue), latestAt: isoOf(ox.latestTimestampGmt), latestAtLocal: ox.latestTimestampLocal }));
    put('garmin_spo2_min', d, pct(ox.minValue));
    put('garmin_spo2_altitude', d, num(ox.avgAltitudeInMeters));
    const wc = s.wellnessChronology ?? {};
    put('garmin_day_minutes', d, minutes(wc.totalDurationInMillis), compact({ startLocal: wc.startTimestampLocal, endLocal: wc.endTimestampLocal,
      startGmt: wc.startTimestampGmt, endGmt: wc.endTimestampGmt, trip: s.jetLag?.tripName, source: s.source,
      includesWellnessData: s.includesWellnessData, includesActivityData: s.includesActivityData }));
  }
  for (const h of Object.values(cache?.hrv ?? {})) {
    const d = h.calendarDate, b = h.baseline ?? {};
    put('heart_rate_variability_rmssd', d, num(h.lastNightAvg), compact({ status: h.status, feedback: h.feedbackPhrase,
      baseline: compact({ lowUpper: num(b.lowUpper), balancedLow: num(b.balancedLow), balancedUpper: num(b.balancedUpper), marker: num(b.markerValue) }),
      createdAt: h.createTimeStamp }));
    put('garmin_hrv_weekly_avg', d, num(h.weeklyAvg));
    put('garmin_hrv_5min_high', d, num(h.lastNight5MinHigh));
    put('garmin_hrv_baseline_low', d, num(b.balancedLow));
    put('garmin_hrv_baseline_high', d, num(b.balancedUpper));
  }
  for (const s of Object.values(cache?.sleep ?? {})) {
    const d = s.calendarDate;
    const secs = num(s.sleepTimeSeconds);
    const scores = s.sleepScores && typeof s.sleepScores === 'object' ? Object.fromEntries(Object.entries(s.sleepScores)
      .filter(([, v]) => v && typeof v === 'object').map(([k, v]) => [k, compact({ value: num(v.value), qualifier: v.qualifierKey,
        optimalStart: num(v.optimalStart), optimalEnd: num(v.optimalEnd), idealStartSeconds: num(v.idealStartInSeconds), idealEndSeconds: num(v.idealEndInSeconds) })])) : null;
    const need = (n) => (n && typeof n === 'object' ? compact({ day: n.calendarDate, baselineMinutes: num(n.baseline), actualMinutes: num(n.actual), feedback: n.feedback,
      training: n.trainingFeedback, sleepHistory: n.sleepHistoryAdjustment, hrv: n.hrvAdjustment, nap: n.napAdjustment,
      bedtimeStartMins: num(n.recommendedBedtimeStartMins), bedtimeEndMins: num(n.recommendedBedtimeEndMins),
      computedAt: n.timestampGmt, shownThatDay: n.displayedForTheDay, preferredTracker: n.preferredActivityTracker }) : null);
    const align = s.sleepAlignment && typeof s.sleepAlignment === 'object' ? compact({ status: s.sleepAlignment.status,
      needBaselineMinutes: num(s.sleepAlignment.sleepNeedBaselineMins), optimalStartMins: num(s.sleepAlignment.optimalSleepWindowStartMins),
      optimalEndMins: num(s.sleepAlignment.optimalSleepWindowEndMins), optimalMidpointMins: num(s.sleepAlignment.optimalSleepWindowMidpointMins),
      lastMidpointMins: num(s.sleepAlignment.lastSleepMidpointMins), day: s.sleepAlignment.calendarDate, preferredTracker: s.sleepAlignment.isPreferredActivityTracker }) : null;
    const naps = Array.isArray(s.dailyNapDTOS) ? s.dailyNapDTOS.map((n) => compact({ start: isoOf(n.napStartTimestampGMT), end: isoOf(n.napEndTimestampGMT),
      minutes: num(n.napTimeSec) == null ? null : round(n.napTimeSec / 60, 1), feedback: n.napFeedback, source: num(n.napSource),
      day: n.calendarDate, startOffsetMins: num(n.napStartTimeOffset), endOffsetMins: num(n.napEndTimeOffset),
      createdAt: isoOf(n.createTimestampGMT), updatedAt: isoOf(n.updateTimestampGMT) })).filter(Boolean) : [];
    put('sleep_analysis', d, secs != null && secs > 0 ? round(secs / 3600, 3) : null, compact({
      start: isoOf(s.sleepStartTimestampGMT), end: isoOf(s.sleepEndTimestampGMT), startLocal: localWall(s.sleepStartTimestampLocal), endLocal: localWall(s.sleepEndTimestampLocal),
      autoStart: isoOf(s.autoSleepStartTimestampGMT), autoEnd: isoOf(s.autoSleepEndTimestampGMT),
      confirmed: s.sleepWindowConfirmed, confirmation: s.sleepWindowConfirmationType, quality: s.sleepQualityTypePK, result: s.sleepResultTypePK,
      fromDevice: s.sleepFromDevice, remCapable: s.deviceRemCapable, retro: s.retro, version: num(s.sleepVersion), ageGroup: s.ageGroup,
      feedback: s.sleepScoreFeedback, insight: s.sleepScoreInsight, personalInsight: s.sleepScorePersonalizedInsight,
      breathingDisruption: s.breathingDisruptionSeverity, spo2Threshold: num(s.spo2Threshold), spo2SleepHeartRate: num(s.averageSpO2HRSleep), scores,
      // nextSleepNeed IS the following night's sleepNeed: kept only when that night is not synced.
      need: need(s.sleepNeed), nextNeed: cache.sleep?.[addDays(d, 1)]?.sleepNeed ? null : need(s.nextSleepNeed), alignment: align, naps: naps.length ? naps : null }));
    put('garmin_sleep_score', d, num(s.sleepScores?.overall?.value));
    put('garmin_sleep_deep_hours', d, hours(s.deepSleepSeconds));
    put('garmin_sleep_light_hours', d, hours(s.lightSleepSeconds));
    put('garmin_sleep_rem_hours', d, hours(s.remSleepSeconds));
    put('garmin_sleep_awake_hours', d, hours(s.awakeSleepSeconds));
    put('garmin_sleep_unmeasurable_hours', d, hours(s.unmeasurableSleepSeconds));
    put('garmin_sleep_awake_count', d, num(s.awakeCount));
    put('garmin_nap_hours', d, num(s.napTimeSeconds) > 0 ? hours(s.napTimeSeconds) : null);
    put('garmin_sleep_need_minutes', d, num(s.sleepNeed?.actual));
    put('garmin_sleep_heart_rate', d, num(s.avgHeartRate) ?? num(s.averageSpO2HRSleep));
    put('garmin_sleep_stress', d, num(s.avgSleepStress));
    put('garmin_sleep_spo2_avg', d, pct(s.averageSpO2Value));
    put('garmin_sleep_spo2_low', d, pct(s.lowestSpO2Value));
    put('garmin_sleep_spo2_high', d, pct(s.highestSpO2Value));
    put('garmin_sleep_spo2_events', d, num(s.numberOfEventsBelowThreshold));
    put('garmin_sleep_respiration_avg', d, num(s.averageRespirationValue));
    put('garmin_sleep_respiration_low', d, num(s.lowestRespirationValue));
    put('garmin_sleep_respiration_high', d, num(s.highestRespirationValue));
  }
  for (const w of Object.values(cache?.weight ?? {})) {
    const d = w.summaryDate;
    const all = Array.isArray(w.allWeightMetrics) ? w.allWeightMetrics : [];
    const latest = w.latestWeight && typeof w.latestWeight === 'object' ? w.latestWeight : all.at(-1);
    if (!latest) continue;
    // Every weigh-in of the day, not only the latest: a morning and an evening reading are both kept.
    const entries = all.map((e) => compact({ id: e.samplePk, day: e.calendarDate, at: isoOf(e.timestampGMT), local: localWall(e.date), kg: grams(e.weight), bmi: num(e.bmi),
      bodyFat: pct(e.bodyFat), bodyWater: pct(e.bodyWater), muscleKg: grams(e.muscleMass), boneKg: grams(e.boneMass),
      visceralFat: num(e.visceralFat), metabolicAge: num(e.metabolicAge), physique: num(e.physiqueRating), source: e.sourceType, deltaKg: num(e.weightDelta) == null ? null : round(e.weightDelta / 1000, 3) })).filter(Boolean);
    put('weight_body_mass', d, grams(latest.weight), compact({ count: num(w.numOfWeightEntries), minKg: grams(w.minWeight), maxKg: grams(w.maxWeight),
      source: latest.sourceType, at: isoOf(latest.timestampGMT), local: localWall(latest.date), day: latest.calendarDate, id: latest.samplePk,
      deltaKg: num(latest.weightDelta) == null ? null : round(latest.weightDelta / 1000, 3), entries: entries.length > 1 ? entries : null }));
    put('body_fat_percentage', d, pct(latest.bodyFat));
    put('body_mass_index', d, num(latest.bmi));
    put('garmin_body_water_percentage', d, pct(latest.bodyWater));
    put('garmin_muscle_mass', d, grams(latest.muscleMass));
    put('garmin_bone_mass', d, grams(latest.boneMass));
    put('garmin_visceral_fat', d, num(latest.visceralFat));
    put('garmin_metabolic_age', d, num(latest.metabolicAge));
    put('garmin_physique_rating', d, num(latest.physiqueRating));
  }
  const res = Object.create(null);
  for (const [m, map] of Object.entries(out)) {
    res[m] = [...map].sort(([a], [b]) => (a < b ? -1 : 1)).map(([d, p]) => ({ d, v: p.v, ...(p.x && { x: p.x }) }));
  }
  return res;
}

/**
 * Join Garmin's daily values into an export metrics view, Apple Health first. A metric Health has:
 * Garmin adds only days Health has no value for (`src: "Garmin Connect"` on each one). A metric
 * Health lacks: it comes in whole. Returns a NEW prototype-less view; the input is not modified.
 */
export function mergeDaily(view, garminDaily) {
  const out = Object.assign(Object.create(null), view);
  for (const [name, pts] of Object.entries(garminDaily)) {
    if (!pts.length) continue;
    const def = GARMIN_METRICS[name];
    const tagged = pts.map((p) => ({ d: p.d, v: p.v, src: SOURCE_LABEL, ...(p.x && { x: p.x }) }));
    const base = view[name];
    if (base && Array.isArray(base.daily)) {
      const have = new Set(base.daily.map((p) => p.d));
      const add = tagged.filter((p) => !have.has(p.d));
      if (!add.length) continue;
      out[name] = { ...base, daily: [...base.daily, ...add].sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0)), garminFilledDays: add.length };
    } else {
      out[name] = { unit: def?.unit ?? '', cumulative: !!def?.cumulative, daily: tagged, ...(def?.title && { title: def.title }), garminOnly: true };
    }
  }
  return out;
}

// ---- workout duplicate rule (port of SourceReconciliation.dedupWorkouts) ------------------------

const WORKOUT_PRIORITY = ['watch', 'band', 'ring', 'phone', 'app', 'manual', 'bed', 'scale', 'other'];
const LABEL_CLASS = { 'Apple Watch': 'watch', 'Apple device': 'watch', iPhone: 'phone', iPad: 'phone', 'Health app': 'manual',
  Apple: 'app', unknown: 'other', '': 'other', Garmin: 'watch', [SOURCE_LABEL]: 'watch', COROS: 'watch', Polar: 'watch',
  Suunto: 'watch', Amazfit: 'watch', Samsung: 'watch', Fitbit: 'band', WHOOP: 'band', Oura: 'ring', Ultrahuman: 'ring',
  'Eight Sleep': 'bed', Withings: 'scale', Renpho: 'scale', Eufy: 'scale', Strava: 'app', Hevy: 'app' };
const classOf = (w) => LABEL_CLASS[w.source] ?? (w.source == null ? 'other' : 'app');
const workoutKey = (w) => `${String(w.start ?? '')}#${String(w.id ?? '')}`;
// HKWorkoutActivityType functionalStrengthTraining (20) and traditionalStrengthTraining (50). A
// lifting app (Hevy) records every session as strength training while the Watch user may have
// started either one, so for a pair with a Hevy copy the two count as the same type.
const STRENGTH_TYPES = new Set([20, 50]);
const sameType = (A, B) => A.t === B.t || ((A.hevy || B.hevy) && STRENGTH_TYPES.has(A.t) && STRENGTH_TYPES.has(B.t));
const isHevyApi = (w) => typeof w.id === 'string' && w.id.startsWith('hevy:');

/** Same activity type, overlapping by at least half of the shorter one, from DIFFERENT sources: one
 *  record (the workouts-priority winner, then the longer recording, then the key), every other copy
 *  whole under `alsoRecordedBy`. Records without a source are never merged. Idempotent. A Hevy copy
 *  matches functional or traditional strength training, and its `strength` (sets) is grafted onto
 *  the winner. */
export function dedupWorkouts(workouts) {
  const flat = [], seen = new Set();
  const add = (w) => {
    if (!w || typeof w !== 'object') return;
    const { alsoRecordedBy, ...rest } = w;
    const k = workoutKey(rest);
    if (!seen.has(k)) { seen.add(k); flat.push(rest); }
  };
  for (const w of workouts) { add(w); for (const c of (Array.isArray(w?.alsoRecordedBy) ? w.alsoRecordedBy : [])) add(c); }
  // A Hevy API copy (id "hevy:…") and the envelope Hevy wrote into Apple Health share the label
  // "Hevy" but are two recordings of one session, so the API copy counts as its own source here.
  const srcOf = (w) => (w.source != null && isHevyApi(w) ? `${w.source} (API)` : w.source);
  const items = flat.map((w, i) => ({ i, s: Date.parse(w.start), e: Date.parse(w.end), t: Number(w.activityType ?? -1), src: srcOf(w), hevy: w.source === 'Hevy' }))
    .filter((x) => Number.isFinite(x.s) && Number.isFinite(x.e)).sort((a, b) => a.s - b.s);
  const parent = flat.map((_, i) => i);
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (let a = 0; a < items.length; a++) {
    const A = items[a];
    if (A.src == null) continue;
    for (let b = a + 1; b < items.length; b++) {
      const B = items[b];
      if (B.s >= A.e) break;
      if (B.src == null || B.src === A.src || !sameType(A, B)) continue;
      const overlap = Math.min(A.e, B.e) - Math.max(A.s, B.s);
      const shorter = Math.min(A.e - A.s, B.e - B.s);
      if (shorter > 0 && overlap >= shorter * 0.5) parent[find(B.i)] = find(A.i);
    }
  }
  const groups = new Map();
  flat.forEach((_, i) => { const r = find(i); groups.set(r, [...(groups.get(r) ?? []), i]); });
  // Within a class, a copy read live from Hevy's API ranks after a recording in Apple Health: the
  // Health copy carries the energy (and heart rate) Hevy wrote there; the API copy brings the sets.
  const rank = (i) => [WORKOUT_PRIORITY.indexOf(classOf(flat[i])), isHevyApi(flat[i]) ? 1 : 0, -(Number(flat[i].duration) || 0), workoutKey(flat[i])];
  const cmp = (x, y) => { const a = rank(x), b = rank(y); return a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || (a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0); };
  const out = [];
  for (const idx of groups.values()) {
    if (idx.length === 1) { out.push(flat[idx[0]]); continue; }
    const sorted = [...idx].sort(cmp);
    const win = { ...flat[sorted[0]], alsoRecordedBy: sorted.slice(1).map((i) => flat[i]) };
    // The winner (Apple Health or the Watch: heart rate, energy) carries the sets a lifting app
    // recorded for the same session, so they are not buried under alsoRecordedBy.
    if (!win.strength) { const lift = win.alsoRecordedBy.find((c) => c.strength); if (lift) win.strength = lift.strength; }
    out.push(win);
  }
  return out.sort((a, b) => (String(a.start) < String(b.start) ? -1 : String(a.start) > String(b.start) ? 1 : 0));
}

// ---- the local cache ------------------------------------------------------------------------

export const cacheFile = (dir = garminDir()) => path.join(dir, 'garmin-cache.json');

let _memo = { file: null, stamp: null, value: null };
/** The synced cache, memoized on (mtime, size) like every other file the server reads. Null when
 *  Garmin has never been synced on this machine. */
export function loadCache(dir = garminDir()) {
  const file = cacheFile(dir);
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const stamp = `${st.mtimeMs}:${st.size}`;
  if (_memo.file === file && _memo.stamp === stamp) return _memo.value;
  let value = null;
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (v && v.version === CACHE_VERSION) value = v;
  } catch { value = null; }
  _memo = { file, stamp, value };
  return value;
}

const emptyCache = () => ({ version: CACHE_VERSION, source: SOURCE_LABEL, syncedAt: null, firstDay: null, lastDay: null,
  summaries: {}, hrv: {}, sleep: {}, weight: {}, activities: {} });

/** A daily summary keeps every measured and metadata field; only the record and account ids go. */
export function trimSummary(s) {
  const { uuid, userProfilePk, ...rest } = s;
  return rest;
}
const ACTIVITY_DROP = /^(owner|activityLike|likedByUser|commentedByUser|comments$|requestorRelationship|privacy$|startLatitude$|startLongitude$|endLatitude$|endLongitude$|hasPolyline$|hasImages$|hasVideo$|videoUrl$|locationName$|userProfileId$|deviceDisplayUnitsDTO$)/;
/** Sleep keeps everything but free-text notes and account ids. */
export function trimSleep(x) {
  const { userNote, kidSleepNote, userProfilePK, id, ...keep } = x;
  const noIds = (o) => { if (!o || typeof o !== 'object') return o; const { userProfilePk, userProfilePK: u2, userId, deviceId, ...r } = o; return r; };
  for (const k of ['sleepNeed', 'nextSleepNeed', 'sleepAlignment']) if (keep[k]) keep[k] = noIds(keep[k]);
  if (Array.isArray(keep.dailyNapDTOS)) keep.dailyNapDTOS = keep.dailyNapDTOS.map(noIds);
  return keep;
}
/** HRV keeps every measured field; only the account id goes. */
export function trimHrv(x) { const { userProfilePk, ...keep } = x; return keep; }
export const trimActivity = (a) => Object.fromEntries(Object.entries(a).filter(([k]) => !ACTIVITY_DROP.test(k)));

/**
 * Fetch `days` days ending today (or [start, end]) from the Personal API and merge them into the
 * local cache: days in the window are replaced, days outside it are kept. Returns what was fetched.
 */
export async function syncGarmin({ days, start, end, client, dir = garminDir(), now = Date.now(), log = () => {} } = {}) {
  if (!client) throw new GarminError('No Garmin client', { kind: 'no_key' });
  const to = end ?? localToday(now);
  const n = Math.min(Math.max(1, Math.floor(Number(days) || DEFAULT_SYNC_DAYS)), MAX_SYNC_DAYS);
  const from = start ?? addDays(to, -(n - 1));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) throw new GarminError(`bad sync window ${from}..${to}`);
  const span = Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1;
  if (span > MAX_SYNC_DAYS) throw new GarminError(`at most ${MAX_SYNC_DAYS} days per sync (asked for ${span})`);

  const cache = loadCache(dir) ? structuredClone(loadCache(dir)) : emptyCache();
  const inWin = (d) => d >= from && d <= to;
  for (const k of ['summaries', 'hrv', 'sleep', 'weight']) for (const d of Object.keys(cache[k])) if (inWin(d)) delete cache[k][d];
  for (const [id, a] of Object.entries(cache.activities)) if (inWin(String(a.startTimeLocal ?? '').slice(0, 10))) delete cache.activities[id];

  const counts = { summaries: 0, hrv: 0, sleep: 0, weight: 0, activities: 0 };
  const errors = [];
  const step = async (name, fn) => { try { await fn(); } catch (e) { if (e.kind === 'key_refused' || e.kind === 'no_key') throw e; errors.push({ part: name, error: e.message }); log(`garmin ${name}: ${e.message}`); } };

  await step('dailySummaries', async () => {
    for (const [s, e] of windows(from, to, MAX_RANGE.dailySummaries)) {
      const r = await client.get('/usersummary-service/v2/dailysummaries', { startDate: s, endDate: e });
      for (const x of (Array.isArray(r?.data) ? r.data : Array.isArray(r) ? r : [])) {
        if (x?.calendarDate && inWin(x.calendarDate)) { cache.summaries[x.calendarDate] = trimSummary(x); counts.summaries++; }
      }
    }
  });
  await step('hrv', async () => {
    for (const [s, e] of windows(from, to, MAX_RANGE.hrv)) {
      const r = await client.get(`/hrv-service/hrv/daily/${s}/${e}`);
      for (const x of (Array.isArray(r?.hrvSummaries) ? r.hrvSummaries : [])) {
        if (x?.calendarDate && inWin(x.calendarDate)) { cache.hrv[x.calendarDate] = trimHrv(x); counts.hrv++; }
      }
    }
  });
  await step('sleep', async () => {
    for (const [s, e] of windows(from, to, MAX_RANGE.sleep)) {
      const r = await client.get('/sleep-service/sleep/dailySleepSummariesByDate', { startDate: s, endDate: e });
      for (const x of (Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : [])) {
        if (x?.calendarDate && inWin(x.calendarDate)) { cache.sleep[x.calendarDate] = trimSleep(x); counts.sleep++; }
      }
    }
  });
  await step('weight', async () => {
    for (const [s, e] of windows(from, to, MAX_RANGE.weight)) {
      const r = await client.get(`/weight-service/weight/range/${s}/${e}`, { includeAll: 'true' });
      for (const x of (Array.isArray(r?.dailyWeightSummaries) ? r.dailyWeightSummaries : [])) {
        if (x?.summaryDate && inWin(x.summaryDate)) { cache.weight[x.summaryDate] = x; counts.weight++; }
      }
    }
  });
  await step('activities', async () => {
    for (let page = 0; page < MAX_ACTIVITY_PAGES; page++) {
      const r = await client.get('/activitylist-service/activities/search/activities',
        { start: page * ACTIVITY_PAGE, limit: ACTIVITY_PAGE, startDate: from, endDate: to, sortOrder: 'asc', excludeChildren: 'false' });
      const list = Array.isArray(r) ? r : [];
      for (const a of list) {
        if (a?.activityId != null) { cache.activities[String(a.activityId)] = trimActivity(a); counts.activities++; }
      }
      if (list.length < ACTIVITY_PAGE) break;
    }
  });

  const allDays = [...Object.keys(cache.summaries), ...Object.keys(cache.sleep), ...Object.keys(cache.hrv), ...Object.keys(cache.weight)].sort();
  cache.syncedAt = new Date(now).toISOString();
  cache.firstDay = allDays[0] ?? null;
  cache.lastDay = allDays.at(-1) ?? null;
  cache.lastWindow = { from, to };
  writePrivate(cacheFile(dir), JSON.stringify(cache));
  return { window: { from, to, days: span }, fetched: counts, requests: client.requests, ...(errors.length && { errors }), syncedAt: cache.syncedAt };
}

export const SETUP_STEPS = [
  'Sign in to Garmin Connect on the web and open Settings > Personal API (https://connect.garmin.com/app/settings/personalApiToken).',
  'Create a key: accept Garmin\'s terms and pick how long it lasts (30 days to a year). Garmin shows it once.',
  'On this computer run `npx health-export-mcp garmin auth` and paste the key at the hidden prompt (or set GARMIN_PERSONAL_API_KEY in the MCP server\'s environment).',
  'Restart your MCP client. The server then syncs Garmin by itself; the key stays on this computer and is sent only to Garmin.',
];

/** Save a key (already verified with Garmin) where Garmin's own gc-personal CLI looks, owner-only. */
export function saveKey(key, env = process.env) {
  const file = expandHome(env.GARMIN_PERSONAL_API_KEY_FILE || path.join('~', '.config', 'garmin', 'connect-personal-api-key'));
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${key}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

/** Everything a status answer says about Garmin, without touching the network. */
export function status({ env = process.env, dir = garminDir(env), now = Date.now() } = {}) {
  let key;
  try { key = resolveKey(env); } catch (e) { return { configured: false, error: e.message }; }
  const cache = loadCache(dir);
  const base = {
    configured: !!key.key,
    ...(key.source && { keySource: key.source.startsWith('/') ? 'key file' : key.source }),
    synced: !!cache,
  };
  if (!cache) {
    return { ...base, ...(key.key ? { hint: 'Key found; the first sync runs in the background when the server starts (90 days). To pull now, run `npx health-export-mcp garmin sync`.' }
      : { hint: 'Not set up (optional).', setup: SETUP_STEPS }) };
  }
  const ageH = cache.syncedAt ? Math.round((now - Date.parse(cache.syncedAt)) / 36e5 * 10) / 10 : null;
  return {
    ...base, syncedAt: cache.syncedAt, ageHours: ageH, firstDay: cache.firstDay, lastDay: cache.lastDay,
    days: Object.keys(cache.summaries).length, activities: Object.keys(cache.activities).length,
    rule: 'Apple Health wins: Garmin fills only days Apple Health has no value for. Activities join workouts under the app\'s duplicate rule; a copy Garmin Connect also wrote into Apple Health is one workout, the other under alsoRecordedBy.',
    ...(ageH != null && ageH > 24 && { hint: `Last synced ${ageH} hours ago. The server resyncs every few hours while it runs; to pull now, run \`npx health-export-mcp garmin sync\`.` }),
  };
}

// Hevy, live, through Hevy's public API with the user's OWN API key (zero dependencies).
//
// Hevy's Apple Health sync writes only the workout envelope (type, duration, calories), never the
// exercises, sets, reps or loads, so an agent reading Apple Health cannot see what was lifted. Hevy
// Pro users can create a personal API key (Hevy > Settings > Developer). Hevy's developer terms
// (developers.hevy.com/terms, section 1) exempt a personal key that only reads its owner's account,
// which is exactly this setup: the key stays on this computer, is sent only to api.hevyapp.com, and
// nothing passes through any server of ours. This module:
//
//   1. resolves the key (HEVY_API_KEY, HEVY_API_KEY_FILE, or the default owner-only key file);
//   2. syncs every workout into a LOCAL cache (never the iCloud export folder): a full page-through
//      of /v1/workouts the first time, then /v1/workouts/events since the last sync, which applies
//      edits and deletions;
//   3. turns that cache into the export's shapes: each Hevy workout is a strength workout record
//      (source "Hevy") that joins get_workouts under the app's duplicate rule, Apple Health or the
//      Watch winning because they carry heart rate and energy, with Hevy's sets grafted onto the
//      winner; and each one is a session in get_strength_log beside the in-app log.
//
// Read-only: only GET endpoints are called. Hevy's limit is 1000 requests per 5 minutes per IP; a
// 429 is retried after its Retry-After.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SOURCE_LABEL = 'Hevy';
export const DEFAULT_BASE_URL = 'https://api.hevyapp.com';
const CACHE_VERSION = 1;
const TIMEOUT_MS = 30000;
const PAGE_SIZE = 10;            // Hevy's documented maximum for /v1/workouts and /v1/workouts/events
const MAX_PAGES = 2000;          // 20,000 workouts: a guard against a server that never says "last page"
const EVENTS_OVERLAP_MS = 5 * 60 * 1000;   // re-read a few minutes of events: clock skew must not lose an edit
const STRENGTH_TYPE = 50;        // HKWorkoutActivityType.traditionalStrengthTraining, as garmin.mjs maps strength
const STRENGTH_NAME = 'Strength';

// ---- configuration --------------------------------------------------------------------------

const expandHome = (p) => (p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

/** Where the Hevy cache lives: never the iCloud export folder, always a folder only this user reads. */
export function hevyDir(env = process.env) {
  return path.resolve(expandHome(env.HEALTH_HEVY_DIR || path.join(os.homedir(), '.config', 'health-export-mcp', 'hevy')));
}

export const defaultKeyFile = () => path.join(os.homedir(), '.config', 'health-export-mcp', 'hevy', 'api-key');

/** The key, and where it came from: HEVY_API_KEY, then HEVY_API_KEY_FILE, then the default file.
 *  A key file must be owner-only (0600) on POSIX: a key other users can read is refused, not used.
 *  Returns { key: null } when there is none (Hevy is simply not configured). */
export function resolveKey(env = process.env, { read = (p) => fs.readFileSync(p, 'utf8'), stat = (p) => fs.statSync(p) } = {}) {
  if (env.HEALTH_HEVY === '0') return { key: null, source: 'disabled (HEALTH_HEVY=0)' };
  const fromEnv = (env.HEVY_API_KEY ?? '').trim();
  if (fromEnv) return { key: fromEnv, source: 'HEVY_API_KEY' };
  const explicit = env.HEVY_API_KEY_FILE;
  const file = expandHome(explicit || defaultKeyFile());
  let text;
  try { text = read(file); } catch (e) {
    if (explicit) throw new Error(`HEVY_API_KEY_FILE (${file}) cannot be read: ${e.code || e.message}`);
    return { key: null, source: null };
  }
  if (process.platform !== 'win32') {
    let mode = null;
    try { mode = stat(file).mode & 0o777; } catch { /* raced away: treat as unreadable below */ }
    if (mode != null && (mode & 0o077)) {
      throw new Error(`The Hevy key file ${file} is readable by other users (mode ${mode.toString(8)}). Run \`chmod 600 ${file}\`.`);
    }
  }
  const key = String(text).trim();
  if (!key) {
    if (explicit) throw new Error(`HEVY_API_KEY_FILE (${file}) is empty`);
    return { key: null, source: null };
  }
  return { key, source: file };
}

/** The key goes only to Hevy's API host, or to a loopback fake in tests (it then never leaves
 *  this machine). A typo or a planted variable cannot send it anywhere else. */
export function baseUrl(env = process.env) {
  const u = (env.HEVY_API_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  if (u !== DEFAULT_BASE_URL && !/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(u)) {
    throw new Error(`HEVY_API_BASE_URL must be ${DEFAULT_BASE_URL}, not ${u}`);
  }
  return u;
}

function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const redact = (s, secret) => (secret ? String(s).split(secret).join('***') : String(s));

export class HevyError extends Error {
  constructor(message, { status = null, kind = 'api' } = {}) { super(message); this.status = status; this.kind = kind; }
}

export const KEY_REFUSED = 'Hevy refused the API key: it is wrong, was regenerated, or the account no longer has Hevy Pro (the API needs Pro). In Hevy open Settings > Developer, copy the key, and save it with `npx health-export-mcp hevy auth`.';

/** A read-only Hevy API client. `fetchImpl`, `sleep` are injectable so tests drive a fake Hevy. */
export class HevyClient {
  constructor({ apiKey, base = DEFAULT_BASE_URL, fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    if (!apiKey) throw new HevyError('No Hevy API key', { kind: 'no_key' });
    this.apiKey = apiKey; this.base = base; this.fetch = fetchImpl; this.sleep = sleep;
    this.requests = 0;
  }

  async #timed(url, init) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try { return await this.fetch(url, { ...init, signal: ac.signal }); }
    catch (e) {
      throw new HevyError(redact(`Could not reach Hevy (${e.name === 'AbortError' ? 'timed out' : e.message})`, this.apiKey), { kind: 'network' });
    } finally { clearTimeout(t); }
  }

  /** GET a path. 429 and 5xx back off and retry (twice), honouring Retry-After; 401/403 is a
   *  refused key. Returns null for a 404 (Hevy answers 404 past the last page). */
  async get(p, query = {}) {
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)]));
    const url = `${this.base}${p}${qs.size ? `?${qs}` : ''}`;
    for (let attempt = 0; ; attempt++) {
      this.requests++;
      const res = await this.#timed(url, { method: 'GET', headers: { 'api-key': this.apiKey, Accept: 'application/json' } });
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        const raw = res.headers.get('retry-after');
        const ra = raw == null || raw.trim() === '' ? NaN : Number(raw);
        await this.sleep(Number.isFinite(ra) && ra >= 0 ? Math.min(ra, 300) * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      const text = await res.text();
      if (res.status === 401 || res.status === 403) throw new HevyError(KEY_REFUSED, { status: res.status, kind: 'key_refused' });
      if (res.status === 404) return null;
      if (!res.ok) {
        const why = res.status === 429 ? 'Hevy is rate-limiting this address (1000 requests per 5 minutes); try again in a few minutes' : 'Hevy returned an error';
        throw new HevyError(`GET ${p} answered HTTP ${res.status}: ${why}`, { status: res.status });
      }
      if (!text.trim()) return null;
      try { return JSON.parse(text); } catch { throw new HevyError(`GET ${p} returned something that is not JSON`); }
    }
  }

  /** Checks the key (and Pro) without storing anything about the account. */
  async verify() {
    const r = await this.get('/v1/user/info');
    const info = r?.data ?? r;
    if (!info || typeof info !== 'object') throw new HevyError('Hevy did not return the account for this key', { kind: 'key_refused' });
    if (info.is_pro === false) throw new HevyError('This Hevy account does not have Hevy Pro, which the Hevy API requires.', { kind: 'key_refused' });
    return { weightUnit: info.weight_unit ?? null };
  }
}

// ---- mapping Hevy to the export's shapes ------------------------------------------------------

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round = (n, p = 1) => (n == null ? null : Math.round(n * 10 ** p) / 10 ** p);
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Hevy's set type to the strength log's kind: warm-ups are warm-ups, everything else is work. */
export const kindOf = (type) => (type === 'warmup' ? 'warmup' : 'working');

/** Only what a strength record needs: media, routine and account fields are not kept. */
export function trimWorkout(w) {
  return {
    id: String(w.id),
    title: str(w.title),
    description: str(w.description),
    start_time: w.start_time ?? null,
    end_time: w.end_time ?? null,
    updated_at: w.updated_at ?? null,
    created_at: w.created_at ?? null,
    exercises: (Array.isArray(w.exercises) ? w.exercises : []).map((e) => ({
      index: num(e?.index),
      title: str(e?.title),
      notes: str(e?.notes) ?? (Array.isArray(e?.pinned_notes) ? str(e.pinned_notes.map((n) => n?.content ?? '').filter(Boolean).join('\n')) : null),
      exercise_template_id: e?.exercise_template_id ?? null,
      superset_id: num(e?.superset_id),
      sets: (Array.isArray(e?.sets) ? e.sets : []).map((s) => ({
        index: num(s?.index), type: typeof s?.type === 'string' ? s.type : 'normal',
        weight_kg: num(s?.weight_kg), reps: num(s?.reps), distance_meters: num(s?.distance_meters),
        duration_seconds: num(s?.duration_seconds), rpe: num(s?.rpe), custom_metric: num(s?.custom_metric),
      })),
    })),
  };
}

/** One set in the strength log's shape: reps, kg (absent for bodyweight), kind, rpe, and Hevy's own
 *  type when it says more than "working" (dropset, failure). */
function setOf(s) {
  const out = {};
  if (num(s.reps) != null) out.reps = s.reps;
  if (num(s.weight_kg) != null) out.kg = round(s.weight_kg, 2);
  out.kind = kindOf(s.type);
  if (s.type === 'dropset' || s.type === 'failure') out.hevyType = s.type;
  if (num(s.rpe) != null) out.rpe = s.rpe;
  if (num(s.distance_meters) != null) out.distanceMeters = s.distance_meters;
  if (num(s.duration_seconds) != null) out.durationSeconds = s.duration_seconds;
  if (num(s.custom_metric) != null) out.customMetric = s.custom_metric;
  return out;
}

/** The app's StrengthMath: volume = reps x kg over working sets; Epley over working sets of 1 to 10 reps. */
function exerciseMath(sets) {
  let volume = 0, working = 0, best = null;
  for (const s of sets) {
    if (s.kind !== 'working') continue;
    working++;
    if (s.kg != null && s.reps != null) {
      volume += s.reps * s.kg;
      if (s.reps >= 1 && s.reps <= 10) {
        const e = s.reps === 1 ? s.kg : s.kg * (1 + s.reps / 30);
        if (best == null || e > best) best = e;
      }
    }
  }
  return { volumeKg: round(volume, 1), workingSets: working, bestEstimateKg: best == null ? null : round(best, 1) };
}

/** The exercises of a cached Hevy workout in the strength log's shape, with the app's derived numbers. */
export function strengthOf(w) {
  const exercises = [...(w.exercises ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((e) => {
    const sets = [...(e.sets ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map(setOf);
    const m = exerciseMath(sets);
    return {
      name: e.title ?? 'Exercise',
      volumeKg: m.volumeKg,
      ...(m.bestEstimateKg != null && { bestEstimateKg: m.bestEstimateKg }),
      ...(e.notes && { notes: e.notes }),
      ...(e.superset_id != null && { supersetId: e.superset_id }),
      ...(e.exercise_template_id && { hevyTemplateId: e.exercise_template_id }),
      sets,
    };
  });
  const volumeKg = round(exercises.reduce((t, e) => t + (e.volumeKg || 0), 0), 1);
  const workingSets = exercises.reduce((t, e) => t + e.sets.filter((s) => s.kind === 'working').length, 0);
  return { exercises, volumeKg, workingSets };
}

const durationSec = (w) => {
  const s = Date.parse(w.start_time), e = Date.parse(w.end_time);
  return Number.isFinite(s) && Number.isFinite(e) && e >= s ? Math.round((e - s) / 1000) : null;
};

/** A Hevy workout as an export workout record: a strength workout (the same type id and name
 *  garmin.mjs gives strength), its exercises and sets under `strength`. */
export function workoutFromHevy(w) {
  if (!w || typeof w !== 'object' || w.id == null) return null;
  const duration = durationSec(w);
  if (duration == null) return null;
  const st = strengthOf(w);
  return {
    id: `hevy:${w.id}`,
    name: STRENGTH_NAME,
    activityType: STRENGTH_TYPE,
    start: w.start_time,
    end: w.end_time,
    duration,
    source: SOURCE_LABEL,
    ...(w.title && { title: w.title }),
    strength: {
      source: SOURCE_LABEL, hevyWorkoutId: String(w.id),
      ...(w.title && { title: w.title }), ...(w.description && { notes: w.description }),
      volumeKg: st.volumeKg, workingSets: st.workingSets, exercises: st.exercises,
    },
  };
}

/** YYYY-MM-DD of an instant in this machine's time zone (or `tz`). */
export function localDay(iso, tz) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms));
    const get = (t) => parts.find((x) => x.type === t)?.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch { return String(iso).slice(0, 10); }
}

/** A Hevy workout as a get_strength_log session (contract section 14's shape, plus source). */
export function sessionFromHevy(w, tz) {
  if (!w || w.id == null || !Number.isFinite(Date.parse(w.start_time))) return null;
  const st = strengthOf(w);
  const d = durationSec(w);
  return {
    id: `hevy:${w.id}`,
    source: SOURCE_LABEL,
    start: w.start_time,
    ...(w.end_time && { end: w.end_time }),
    day: localDay(w.start_time, tz),
    ...(d != null && { minutes: Math.round(d / 60) }),
    ...(w.title && { title: w.title }),
    ...(w.description && { notes: w.description }),
    volumeKg: st.volumeKg,
    workingSets: st.workingSets,
    exercises: st.exercises,
  };
}

/** Overlap of two [s, e] ms intervals as a fraction of the shorter one (0 when either is empty). */
export function overlapFraction(a, b) {
  const shorter = Math.min(a[1] - a[0], b[1] - b[0]);
  if (!(shorter > 0)) return 0;
  return Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0])) / shorter;
}

/** Hevy sessions for get_strength_log, minus any that overlap an in-app session by half or more of
 *  the shorter one: the person logged the same workout twice, and the app's copy is theirs. An
 *  in-app session without `minutes` is taken to last as long as the Hevy session it is compared with. */
export function strengthSessions(cache, appSessions = [], tz) {
  const app = (Array.isArray(appSessions) ? appSessions : []).map((s) => ({ s: Date.parse(s?.start), m: Number(s?.minutes) }))
    .filter((x) => Number.isFinite(x.s));
  const out = [];
  let skipped = 0;
  for (const w of Object.values(cache?.workouts ?? {})) {
    const sess = sessionFromHevy(w, tz);
    if (!sess) continue;
    const hs = Date.parse(w.start_time);
    const he = Number.isFinite(Date.parse(w.end_time)) ? Date.parse(w.end_time) : hs + (sess.minutes ?? 60) * 60000;
    const dup = app.some((a) => overlapFraction([a.s, a.s + (a.m > 0 ? a.m * 60000 : he - hs)], [hs, he]) >= 0.5);
    if (dup) { skipped++; continue; }
    out.push(sess);
  }
  return { sessions: out, skipped };
}

// ---- the local cache ------------------------------------------------------------------------

export const cacheFile = (dir = hevyDir()) => path.join(dir, 'hevy-cache.json');

let _memo = { file: null, stamp: null, value: null };
/** The synced cache, memoized on (mtime, size). Null when Hevy has never been synced here. */
export function loadCache(dir = hevyDir()) {
  const file = cacheFile(dir);
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const stamp = `${st.mtimeMs}:${st.size}`;
  if (_memo.file === file && _memo.stamp === stamp) return _memo.value;
  let value = null;
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (v && v.version === CACHE_VERSION && v.workouts && typeof v.workouts === 'object') value = v;
  } catch { value = null; }
  _memo = { file, stamp, value };
  return value;
}

const emptyCache = () => ({ version: CACHE_VERSION, source: SOURCE_LABEL, syncedAt: null, eventsSince: null, workouts: {} });

/** Page through a list endpoint until its last page. */
async function pages(client, p, query, key, onItem) {
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await client.get(p, { ...query, page, pageSize: PAGE_SIZE });
    const list = Array.isArray(r?.[key]) ? r[key] : [];
    for (const x of list) onItem(x);
    const count = Number(r?.page_count);
    if (!list.length || (Number.isFinite(count) && page >= count)) return;
  }
}

/**
 * Sync Hevy into the local cache. The first sync (or `full`) reads every workout; later ones read
 * the update and delete events since the previous sync and apply them. Returns what changed.
 */
export async function syncHevy({ client, dir = hevyDir(), now = Date.now(), full = false } = {}) {
  if (!client) throw new HevyError('No Hevy client', { kind: 'no_key' });
  const prev = loadCache(dir);
  const incremental = !full && prev && prev.eventsSince;
  const cache = incremental ? structuredClone(prev) : emptyCache();
  const counts = { updated: 0, deleted: 0 };
  const startedAt = new Date(now).toISOString();
  if (incremental) {
    const since = new Date(Math.max(0, Date.parse(prev.eventsSince) - EVENTS_OVERLAP_MS)).toISOString();
    await pages(client, '/v1/workouts/events', { since }, 'events', (ev) => {
      if (ev?.type === 'deleted' && ev.id != null) {
        if (cache.workouts[String(ev.id)]) { delete cache.workouts[String(ev.id)]; counts.deleted++; }
      } else if (ev?.workout?.id != null) {
        cache.workouts[String(ev.workout.id)] = trimWorkout(ev.workout); counts.updated++;
      }
    });
  } else {
    await pages(client, '/v1/workouts', {}, 'workouts', (w) => {
      if (w?.id != null) { cache.workouts[String(w.id)] = trimWorkout(w); counts.updated++; }
    });
  }
  const starts = Object.values(cache.workouts).map((w) => w.start_time).filter(Boolean).sort();
  cache.syncedAt = startedAt;
  cache.eventsSince = startedAt;
  cache.firstWorkout = starts[0] ?? null;
  cache.lastWorkout = starts.at(-1) ?? null;
  writePrivate(cacheFile(dir), JSON.stringify(cache));
  return { mode: incremental ? 'events' : 'full', fetched: counts, workouts: Object.keys(cache.workouts).length, requests: client.requests, syncedAt: startedAt };
}

export const SETUP_STEPS = [
  'Hevy\'s API needs Hevy Pro. In the Hevy app (or hevy.com) open Settings > Developer and copy your API key.',
  'On this computer run `npx health-export-mcp hevy auth` and paste the key at the hidden prompt (or set HEVY_API_KEY in the MCP server\'s environment).',
  'Restart your MCP client. The server then syncs Hevy by itself; the key stays on this computer and is sent only to api.hevyapp.com.',
];

/** Save a key (already verified with Hevy) owner-only. */
export function saveKey(key, env = process.env) {
  const file = expandHome(env.HEVY_API_KEY_FILE || defaultKeyFile());
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${key}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

/** Everything a status answer says about Hevy, without touching the network. */
export function status({ env = process.env, dir = hevyDir(env), now = Date.now() } = {}) {
  let key;
  try { key = resolveKey(env); } catch (e) { return { configured: false, error: e.message }; }
  const cache = loadCache(dir);
  const base = { configured: !!key.key, ...(key.source && { keySource: key.source.startsWith('/') ? 'key file' : key.source }), synced: !!cache };
  if (!cache) {
    return { ...base, ...(key.key ? { hint: 'Key found; the first sync runs in the background when the server starts. To pull now, run `npx health-export-mcp hevy sync`.' }
      : { hint: 'Not set up (optional; needs Hevy Pro).', setup: SETUP_STEPS }) };
  }
  const ageH = cache.syncedAt ? Math.round((now - Date.parse(cache.syncedAt)) / 36e5 * 10) / 10 : null;
  return {
    ...base, syncedAt: cache.syncedAt, ageHours: ageH, workouts: Object.keys(cache.workouts).length,
    firstWorkout: cache.firstWorkout ?? null, lastWorkout: cache.lastWorkout ?? null,
    rule: 'Hevy workouts join get_workouts as strength workouts; where Apple Health or the Watch recorded the same session, that copy wins (it has heart rate and energy) and carries Hevy\'s sets under `strength`. get_strength_log lists Hevy sessions with source "Hevy", except one that overlaps a session logged in the MetricBridge app.',
    ...(ageH != null && ageH > 24 && { hint: `Last synced ${ageH} hours ago. The server resyncs every few hours while it runs; to pull now, run \`npx health-export-mcp hevy sync\`.` }),
  };
}

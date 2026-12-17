// healthstore.mjs — reads the health data the iOS app exported to iCloud Drive.
//
// The MetricBridge iOS app writes the cache directly into its iCloud Drive
// container; this server reads it locally. No receiver, no Docker, no HTTP bridge.
//
//   HEALTH_DATA_DIR=/path  → read <dir>/.health-cache.json (+ .health-workouts-cache.json); unset on a Mac:
//   the MetricBridge iCloud Drive folder if present, else the current directory
//   (default on macOS: ~/Library/Mobile Documents/iCloud~ai~healthexport~app/Documents)
//
// Cache shape (written by the iOS app's ICloudExporter / HealthCache):
//   { "<metric>": { unit, cumulative, daily: [ { d:"YYYY-MM-DD", v:Number } ] }, ... }
//
// Conventions agents should know:
//   • `d` is the device's LOCAL calendar day (not UTC) — the same day boundary the iOS dashboard
//     and the HAE webhook envelope use, so all three surfaces agree for "the same day".
//   • Percentage metrics (unit "%", e.g. blood_oxygen_saturation, body_fat_percentage) are stored
//     as 0–1 FRACTIONS (0.97 = 97%). The iOS dashboard multiplies by 100 for display only; values
//     served here are the raw fraction — don't ×100 again.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
// Only for the advisory iCloud status probe on macOS (osascript, stat); never for data.
import { execFileSync } from 'node:child_process';
// Sibling modules: demo.mjs is the deterministic synthetic dataset behind --demo; events.mjs reads
// the optional context files (events, profile, sessions, cycles, days). events.mjs imports helpers
// back from this file; the cycle is safe because both sides touch the other's bindings only inside
// functions, never at module-evaluation time.
import { DEMO, demoData } from './demo.mjs';
import * as ev from './events.mjs';
// Encrypted exports (opt-in in the iOS app): every data file may be a "metricbridge.enc" envelope.
// readJSON opens it with HEALTH_EXPORT_PASSPHRASE, so every reader below is transparent to it.
import { isEnvelope, openEnvelope, configuredPassphrase, EnvelopeError } from './envelope.mjs';
// Canonical metric naming and unit table (FR cross-source normalisation): lets the data tools
// accept "steps", "StepCount" or "HKQuantityTypeIdentifierStepCount" for step_count.
import * as norm from './normalize.mjs';
import * as garmin from './garmin.mjs';

// The folder the MetricBridge iOS app exports to, as iCloud Drive mirrors it on a Mac signed in to
// the same Apple Account.
export const ICLOUD_DIR = path.join(os.homedir(), 'Library', 'Mobile Documents', 'iCloud~ai~healthexport~app', 'Documents');

/** Which folder to read, and why (shown by --doctor and get_mcp_status).
 *
 *  HEALTH_DATA_DIR wins when set; a leading ~ is expanded (Node, unlike the shell, does not), so JSON
 *  configs can keep it. Unset, a Mac with the MetricBridge iCloud folder reads that folder: every
 *  config a registry or directory generates is `npx -y health-export-mcp` with no env block, and
 *  before 1.7.3 that read the client's working directory and reported "no data" to someone whose
 *  export was sitting in iCloud Drive. Anywhere else the default stays the current directory. */
export function resolveDataDir(env = process.env, platform = process.platform, exists = fs.existsSync) {
  const raw = env.HEALTH_DATA_DIR;
  if (raw) {
    const dir = (raw === '~' || raw.startsWith('~/')) ? path.join(os.homedir(), raw.slice(1)) : raw;
    return { dir, how: 'HEALTH_DATA_DIR' };
  }
  if (platform === 'darwin' && exists(ICLOUD_DIR)) return { dir: ICLOUD_DIR, how: 'default: the MetricBridge iCloud Drive folder' };
  return { dir: '.', how: 'default: current directory (HEALTH_DATA_DIR not set)' };
}
const RESOLVED = resolveDataDir();
const DATA_DIR = RESOLVED.dir;
export const dataDirReason = RESOLVED.how;

/** Resolve a data file inside the configured dir. Exported so events.mjs and the CLI (doctor,
 *  status) resolve against the SAME directory this module captured at import time; re-deriving it
 *  elsewhere would silently diverge the moment tilde expansion or env handling changed here. */
export const dataPath = (file) => path.join(DATA_DIR, file);

// THE INSTALL-INTENT -> UNLOCK MIDDLE, MADE VISIBLE (2026-10-13).
// The companion iOS app writes the export this server reads, and the funnel into it used to be
// unmeasurable: install intent runs orders of magnitude above unlocks, and no tool answer carried
// an attributable link to the app. This is that link. It is TEXT ONLY -- adding it changes no
// network behaviour, so the server still makes zero runtime calls and the offline privacy promise
// is untouched.
//
// `utm_campaign=mcp-unlock` names THIS surface, so a visit lands under one campaign in the site's
// first-party analytics (Umami) instead of the undifferentiated direct bucket. site/app.js then
// stamps the same value onto the App Store link's Apple campaign token (ct) on the way through, so
// App Store Connect attributes the DOWNLOAD, not just the click on our site. `utm_source=mcp` and
// `utm_medium=agent-tool` keep the surface separable from paid and organic traffic.
export const UNLOCK_URL = 'https://www.healthexport.dev/?utm_source=mcp&utm_medium=agent-tool&utm_campaign=mcp-unlock';

// The direct App Store link for the same wall, for a reader who would rather go straight to the
// store than through the website. `ct=mcpserver` is this surface's Apple campaign token (registered
// in the private repo's scripts/store-links.json), and `ppid` opens the builder-focused Custom
// Product Page (cpp-mcp: MCP server, agents, JSON) instead of the default listing, so someone who
// arrives from an MCP client sees the page written for them. Text only, like UNLOCK_URL.
export const APP_STORE_URL = 'https://apps.apple.com/app/apple-store/id6784185201?pt=129083290&ct=mcpserver&mt=8&ppid=2c28f88a-d94f-48f9-8e6a-74a8d89ce66e';

/** The user-facing app card. get_mcp_status (the tool agents call first) returns it on EVERY
 *  answer, not only when this machine has no usable export. The old gate (link only for no export /
 *  stale / demo) hid the one attributable link to the app exactly where it mattered: the common
 *  real-world order is buy the app, export, then wire up the server, so that user always had a
 *  usable export and never saw the payment surface. Measured result: 1 visit to the tagged link in
 *  90 days against ~290 npm installs/week. The card is text only and describes the companion app
 *  that wrote the export; the sole exception is status()'s encrypted early return, where the export
 *  came from the app and the fix is the passphrase, not a link. Exported so the tests read the same
 *  string. */
export const APP_INFO = {
  name: 'MetricBridge',
  unlockUrl: UNLOCK_URL,
  appStoreUrl: APP_STORE_URL,
  note: 'The companion iOS app writes the export this server reads. unlockUrl is its website and appStoreUrl its App Store page; both carry fixed campaign labels (utm_source, utm_medium, utm_campaign; pt, ct, ppid) that are the same for every user. One-time unlock, no subscription.',
};


// Guard against reading something pathological, but sized for a real full-history cache.
// Measured on this cache's exact shape (189 metrics x 3,653 days): 22.0 MB compact. The old
// 64 MB ceiling was within reach of a long history once workouts were included -- and worse, the
// old code SILENTLY returned the fallback when it was exceeded, so the server reported "no health
// data" and "unknown metric" for a user whose file was simply large. Oversize is now a thrown,
// explainable error; only genuinely absent or corrupt files fall back.
const MAX_BYTES = Number(process.env.HEALTH_MAX_CACHE_BYTES || 512 * 1024 * 1024);

class CacheTooLarge extends Error {}

// `info.encrypted` is set when the file was an envelope, so callers that memoize the parse (and
// `encryptionStatus`) know without parsing a tens-of-MB file a second time.
function readJSON(file, fallback, info = {}) {
  let st;
  try {
    st = fs.statSync(file);
  } catch { return fallback; }              // absent -> a normal first run
  if (!st.isFile()) return fallback;
  if (st.size > MAX_BYTES) {
    throw new CacheTooLarge(
      `health cache is ${(st.size / 1048576).toFixed(1)} MB, above the ${(MAX_BYTES / 1048576).toFixed(0)} MB read limit. ` +
      `Raise HEALTH_MAX_CACHE_BYTES if this is expected.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return fallback; }              // corrupt -> fall back rather than crash the server
  // An encrypted export is NOT corrupt and must never read as "no data": no passphrase, the wrong
  // passphrase and a failed integrity check each THROW an EnvelopeError whose message says exactly
  // what to do. The passphrase itself never appears in any message.
  if (isEnvelope(parsed)) {
    info.encrypted = true;
    const plain = openEnvelope(parsed);
    // An envelope that authenticates but holds bytes that are not JSON (a truncated write the app
    // sealed as raw bytes) is a damaged export, not a crash: reported as an EnvelopeError so
    // get_mcp_status explains it instead of rethrowing a bare SyntaxError.
    try { return JSON.parse(plain.toString('utf8')); }
    catch {
      throw new EnvelopeError('corrupt',
        'An encrypted health export opened with your passphrase but its contents are damaged. ' +
        'Run an export from the MetricBridge app to rewrite it.');
    }
  }
  return parsed;
}

/** What the data directory's encryption looks like, for get_mcp_status and `doctor`. Reads only
 *  the envelope header (no decryption is attempted beyond what loading the data already does). */
export function encryptionStatus() {
  if (DEMO) return { encrypted: false };
  const file = path.join(DATA_DIR, '.health-cache.json');
  // The cache was almost always just parsed (status() loads it first): reuse that answer rather
  // than parsing a file that reaches tens of MB again. Fall back to a header read when it was not.
  let encrypted;
  const hit = _memo.get(file);
  if (hit) {
    try {
      const st = fs.statSync(file);
      if (hit.stamp === `${st.mtimeMs}:${st.size}`) encrypted = hit.encrypted;
    } catch { return { encrypted: false }; }
  }
  if (encrypted === undefined) {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { return { encrypted: false }; }
    encrypted = isEnvelope(raw);
  }
  if (!encrypted) return { encrypted: false };
  let configured = false;
  try { configured = !!configuredPassphrase(); } catch { configured = false; }
  return { encrypted: true, passphraseConfigured: configured };
}

// Pairing gate: if the iOS app wrote `.health-pair.json`, the configured PAIRING_SECRET must
// hash (sha256) to the stored value before any data is served. A copied bundle / another iCloud
// user can't read without the secret.
//
// Fail-closed on a MISSING gate file once the operator has opted into pairing (PAIRING_SECRET
// set). The app writes `.health-pair.json` beside the cache on every export while paired, so the
// only ways this file is absent are (a) pairing was never configured, or (b) it was deleted or
// lost to a restore/sync glitch. Serving (b) open would silently hand the data to an agent that
// should have been gated — protection-by-presence instead of by identity. When the operator HAS a
// secret, a missing file is a misconfiguration (or the app has not exported since pairing), so we
// refuse until the app has written it. Without a configured secret the data stays open, exactly as
// before: unpaired local data has no second party to protect it from.
export function pairing() {
  // Demo mode serves synthetic data only; there is nothing real to protect, and a stray
  // .health-pair.json in the cwd must not lock a dataset it does not own.
  if (DEMO) return { required: false, ok: true };
  const pair = readJSON(path.join(DATA_DIR, '.health-pair.json'), null);
  const secret = process.env.PAIRING_SECRET || '';
  if (!pair || !pair.hash) {
    if (secret) return { required: true, ok: false,
      reason: 'PAIRING_SECRET is set but no .health-pair.json exists here - pair the iOS app (Settings > Agent pairing) and run one export before serving data' };
    return { required: false, ok: true };
  }
  const h = crypto.createHash('sha256').update(secret).digest('hex');
  let ok = false;
  if (secret.length > 0 && typeof pair.hash === 'string' && pair.hash.length === h.length) {
    ok = crypto.timingSafeEqual(Buffer.from(h), Buffer.from(pair.hash)); // constant-time
  }
  return { required: true, ok, reason: ok ? undefined : 'pairing secret mismatch: check PAIRING_SECRET matches the code shown in the iOS app' };
}

// Throw a clear "locked" error from the data tools when pairing is required but not satisfied,
// so an agent sees the real reason instead of a misleading "unknown metric". Exported: the
// events/profile/sessions/cycles readers in events.mjs sit behind the SAME gate, because those
// files carry exactly the context (medication, cycles) the gate exists to protect.
export function assertUnlocked() {
  const p = pairing();
  if (p.required && !p.ok) throw new Error(`Locked: ${p.reason || 'set PAIRING_SECRET to the code shown in the iOS app (Settings → Agent pairing).'}`);
}

// Parsing the cache is the single most expensive thing this server does, and every tool call used
// to redo it from scratch. MEASURED on a full 10-year cache (189 metrics x 3,653 days, 22 MB): 13.5
// seconds per call. Memoized on (mtime, size) so a re-read only happens when the iOS app has
// actually rewritten the file — which is exactly the signal we want, since the app writes
// atomically via a rename.
const _memo = new Map();
export function readJSONCached(file, fallback) {
  let st;
  try { st = fs.statSync(file); } catch { _memo.delete(file); return fallback; }
  const stamp = `${st.mtimeMs}:${st.size}`;
  const hit = _memo.get(file);
  if (hit && hit.stamp === stamp) return hit.value;
  const info = {};
  const value = readJSON(file, fallback, info);
  _memo.set(file, { stamp, value, encrypted: !!info.encrypted });
  return value;
}

/** Highest cache schema this server understands. The app writes `_meta.schema`; anything with a
 *  higher MAJOR is a newer app paired with an older `.mcpb`, which we refuse loudly rather than
 *  silently mis-reading. Absent `_meta` means a pre-1.2 cache, which is schema 1 by definition. */
export const SUPPORTED_SCHEMA = 1;

export async function loadMetrics() {
  if (!pairing().ok) return {};
  // Demo mode: the synthetic dataset takes the place of the file entirely. Nothing on disk is
  // read, so demo can never leak, mix in, or mask a real export.
  const raw = DEMO ? demoData().metrics : readJSONCached(path.join(DATA_DIR, '.health-cache.json'), {});
  const meta = raw._meta;
  if (meta && Number(meta.schema) > SUPPORTED_SCHEMA) {
    throw new Error(
      `This health cache was written by MetricBridge ${meta.app ?? 'a newer version'} using ` +
      `cache schema ${meta.schema}, but this MCP server only understands ${SUPPORTED_SCHEMA}. ` +
      // These are the two channels the site and SKILL.md actually document. (npm publishes
      // health-export-mcp too, but the pinned artifacts below are the checksum-verified path.)
      `Update the health-export-mcp server: reinstall the bundle from https://www.healthexport.dev/health-export.mcpb, or re-download https://www.healthexport.dev/mcp/healthstore.mjs. Reading it anyway ` +
      `could report wrong numbers.`);
  }
  // NULL PROTOTYPE. Every existence check here is `metrics[name]`, so inherited keys answered for
  // metrics that do not exist: `get_health_metrics({metric:"constructor"})` returned a fabricated
  // entry with an empty unit instead of "unknown metric", and so did "toString" and
  // "hasOwnProperty". An agent probing names — or a user typo — got a plausible empty result rather
  // than an error. A prototype-less object makes the whole class unreachable in one line, rather
  // than requiring every call site to remember Object.hasOwn.
  //
  // Derived ONCE per parsed file and memoized alongside it. Rebuilding it per call would have
  // silently defeated the (mtime, size) memoization — every caller would get a fresh object and
  // pay a full copy of a cache that reaches tens of MB.
  if (viewCache.raw !== raw) {
    const { _meta, ...rest } = raw;
    viewCache = { raw, view: Object.assign(Object.create(null), meta === undefined ? raw : rest) };
  }
  return withGarmin(viewCache.view);
}

// ---- Garmin Connect (garmin.mjs) ----
// Garmin joins only what the agent READS: nothing is written into the export folder. Off in demo
// mode, off while pairing is locked (loadMetrics/loadWorkouts return before this), and a no-op
// until Garmin has been synced on this machine, so an install that never uses it reads exactly
// what it always did.
let garminView = { base: null, cache: null, view: null };
function withGarmin(view) {
  if (DEMO || process.env.HEALTH_GARMIN === '0') return view;
  const cache = garmin.loadCache(garmin.garminDir());
  if (!cache) return view;
  if (garminView.base === view && garminView.cache === cache) return garminView.view;
  const merged = garmin.mergeDaily(view, garmin.dailyFromCache(cache));
  garminView = { base: view, cache, view: merged };
  return merged;
}
let garminWorkouts = { base: null, cache: null, list: null };
function workoutsWithGarmin(list) {
  if (DEMO || process.env.HEALTH_GARMIN === '0') return list;
  const cache = garmin.loadCache(garmin.garminDir());
  if (!cache) return list;
  if (garminWorkouts.base === list && garminWorkouts.cache === cache) return garminWorkouts.list;
  const fromGarmin = Object.values(cache.activities ?? {}).map(garmin.workoutFromActivity).filter(Boolean);
  const merged = fromGarmin.length ? garmin.dedupWorkouts([...(Array.isArray(list) ? list : []), ...fromGarmin]) : list;
  garminWorkouts = { base: list, cache, list: merged };
  return merged;
}
export const garminSynced = () => !DEMO && process.env.HEALTH_GARMIN !== '0' && !!garmin.loadCache(garmin.garminDir());
/** Garmin has synced at least one activity: only then does get_workouts have something without the app's file. */
const garminHasWorkouts = () => garminSynced() && Object.keys(garmin.loadCache(garmin.garminDir())?.activities ?? {}).length > 0;

/// The prototype-less view of the last parsed cache, keyed on the parsed object's identity so it is
/// invalidated exactly when `readJSONCached` re-reads the file.
let viewCache = { raw: null, view: Object.create(null) };

/** The cache's `_meta` (schema, app, writtenAt, schemaMinor, recompute), or null. Absent on caches
 *  written before app 1.2, and in demo mode (no file is read). */
export function cacheMeta() {
  if (DEMO || !pairing().ok) return null;
  const raw = readJSONCached(path.join(DATA_DIR, '.health-cache.json'), {});
  return raw && typeof raw._meta === 'object' ? raw._meta : null;
}

/** The per-source attribution file (Track B3, cache schema minor 2): which devices feed the
 *  export, which source won each metric, and the priority rules. Absent before app builds that
 *  ship source reconciliation, so every consumer treats it as optional and degrades to today's
 *  single-source behaviour when it is not there. */
export function loadSources() {
  if (DEMO || !pairing().ok) return null;
  return readJSONCached(path.join(DATA_DIR, 'health-sources.json'), null);
}

/** True when this export carries per-source attribution: either the app stamped schemaMinor 2 onto
 *  the cache (daily points then carry `src`/`by`) or a health-sources.json is present. Both are
 *  additive and independent, so either is enough to flip the sourceMerge surface from the
 *  "per-source values are not in the export" baseline to "available". */
export function hasSourceAttribution() {
  if (DEMO || !pairing().ok) return false;
  if (Number(cacheMeta()?.schemaMinor ?? 0) >= 2) return true;
  if (fileExists('health-sources.json')) return true;
  // A cache pushed over the LAN carries no `_meta` and no health-sources.json, but its points keep
  // `src`/`by`. Telling an agent that per-source values do not exist while they sit in the file
  // was wrong (M7), so the points themselves count as attribution.
  const raw = readJSONCached(path.join(DATA_DIR, '.health-cache.json'), {});
  if (!raw || typeof raw !== 'object') return false;
  for (const [k, m] of Object.entries(raw)) {
    if (k.startsWith('_') || !Array.isArray(m?.daily)) continue;
    if (m.daily.some((p) => p && (typeof p.src === 'string' || (p.by && typeof p.by === 'object')))) return true;
  }
  return false;
}

/** Compact per-source summary for tool answers (schema minor 2). Null when there is no attribution,
 *  so an answer stays byte-for-byte what a pre-B3 reader produced when the export predates it. */
export function sourcesBlock() {
  const s = loadSources();
  if (!s || typeof s !== 'object') return null;
  const metrics = {};
  for (const [name, m] of Object.entries(s.metrics ?? {})) {
    metrics[name] = {
      rule: m.rule,
      ...(m.priority && { priority: m.priority }),
      ...(m.comparableAcrossSources === false && { comparableAcrossSources: false }),
      ...(m.daysBySource && { daysBySource: m.daysBySource }),
      ...(m.multiSourceDays != null && { multiSourceDays: m.multiSourceDays }),
      ...(m.alsoRecordedDays != null && { alsoRecordedDays: m.alsoRecordedDays }),
      ...(m.mergedDays != null && { mergedDays: m.mergedDays }),
    };
  }
  return {
    sourceCount: s.sourceCount,
    sources: (s.sources ?? []).map((x) => ({ label: x.label, class: x.class, days: x.days, firstDay: x.firstDay, lastDay: x.lastDay })),
    metrics,
    ...(s.workouts && typeof s.workouts === 'object' && { workouts: s.workouts }),
    ...(s.rules && { rules: s.rules }),
  };
}

// ---- Late-arrival recompute provenance (cache schema minor 1, docs/SCHEMA-CONTRACTS.md s.9) ----
// The app re-reads only the trailing days on each run. When Apple Health later receives samples
// dated BEFORE that window (a scale or toothbrush syncing after a gap, a back-logged entry), or
// samples are deleted, the app rebuilds the affected past days from HealthKit and stamps each one
// with `r` (when it was rebuilt). Days older than its rebuild cap are not rebuilt; the app records
// that in `_meta.recompute.capped[metric]` instead of dropping it silently. Everything here is
// additive: an older cache has neither field and every answer is exactly what it was.
// A deletion marker has no dates and nothing resolves it, so it expires after this many days
// (the app drops it on its next write too).
const DELETION_MARKER_DAYS = 30;
const markerLive = (c) => !(c?.reason === 'deleted_samples'
  && (!c.at || Date.parse(c.at) < Date.now() - DELETION_MARKER_DAYS * 86400000));
const recomputeCapped = (name) => {
  const c = cacheMeta()?.recompute?.capped?.[name];
  return c && typeof c === 'object' && markerLive(c) ? c : null;
};

/** Rebuild provenance for `points` (already filtered to the caller's range) of metric `name`, or
 *  null when nothing in range was rebuilt and no cap marker applies. `rangeStart`/`rangeEnd` decide
 *  whether an un-rebuilt (capped) stretch overlaps what the caller asked about. */
export function recomputeOf(name, points, rangeStart, rangeEnd, explicitStart) {
  const rebuilt = points.filter((p) => typeof p.r === 'string');
  const capped = recomputeCapped(name);
  const capDays = cacheMeta()?.recompute?.capDays ?? null;
  // A capped marker only matters when the question reaches back before the rebuild window. A
  // deletion marker has no known dates at all, so it is shown only when the caller explicitly
  // asked about days before it; otherwise every default-range answer would carry it for ever.
  const isDeletion = capped?.reason === 'deleted_samples';
  const cappedApplies = capped
    && (!isDeletion || (!!explicitStart && !!capped.uncheckedBefore && explicitStart < capped.uncheckedBefore))
    && (!rangeStart || !capped.uncheckedBefore || rangeStart < capped.uncheckedBefore)
    && (!rangeEnd || !capped.oldest || rangeEnd >= capped.oldest);
  if (!rebuilt.length && !cappedApplies) return null;
  const latest = rebuilt.reduce((a, p) => (a == null || p.r > a ? p.r : a), null);
  const notes = [];
  if (rebuilt.length) {
    notes.push(`${rebuilt.length} day(s) in this range were rebuilt from Apple Health after samples arrived late or were deleted (recomputed_at is the most recent rebuild). Days not listed in rebuiltDays were not touched by a rebuild.`);
  }
  if (cappedApplies) {
    notes.push(capped.reason === 'deleted_samples'
      ? `Samples were deleted in Apple Health and the app could not tell which days they were on. Days before ${capped.uncheckedBefore} were not re-checked, so they may still include the deleted samples.`
      : `Samples dated ${capped.oldest ?? '?'} to ${capped.newest ?? '?'} arrived late but are older than the ${capDays ?? 'rebuild'}-day rebuild window, so those days were NOT rebuilt and may be stale. Exporting "Your full history" in the iOS app rebuilds them.`);
  }
  return {
    backfilled_days: rebuilt.length,
    recomputed_at: latest,
    ...(rebuilt.length && { rebuiltDays: rebuilt.slice(-31).map((p) => p.d) }),
    ...(rebuilt.length > 31 && { rebuiltDaysTruncated: rebuilt.length - 31 }),
    ...(cappedApplies && {
      capped: {
        reason: capped.reason ?? 'late_samples',
        ...(capped.oldest && { oldest: capped.oldest }),
        ...(capped.newest && { newest: capped.newest }),
        ...(capped.lastDays != null && { days: capped.lastDays }),
        ...(capped.uncheckedBefore && { uncheckedBefore: capped.uncheckedBefore }),
        ...(capped.at && { at: capped.at }),
      },
    }),
    note: notes.join(' '),
  };
}

export async function loadWorkouts() {
  if (!pairing().ok) return [];
  if (DEMO) return demoData().workouts;
  return workoutsWithGarmin(readJSONCached(path.join(DATA_DIR, '.health-workouts-cache.json'), []));
}

export function sourceLabel() {
  if (DEMO) return 'SYNTHETIC DEMO DATASET (--demo): no file is read, every value is generated';
  // Say how the folder was chosen when it wasn't configured, so a "no data" answer names the cause.
  return `file ${path.resolve(DATA_DIR, '.health-cache.json')}` + (RESOLVED.how === 'HEALTH_DATA_DIR' ? '' : ` (${RESOLVED.how})`);
}

// ---- helpers ----
const inRange = (d, start, end) => (!start || d >= start) && (!end || d <= end);

/** Resolve a requested metric name against the loaded export. An exact name is returned untouched
 *  (every pre-existing call answers exactly as before); an alias or alternate spelling of ONE
 *  present metric resolves to it and the caller reports `resolvedFrom`; anything else throws the
 *  same "unknown metric" error as before, now with the reason when the table knows one (ambiguous
 *  word, different measure, or a canonical metric this export does not contain). */
function resolveMetricName(metrics, name, label = 'metric') {
  if (metrics[name]) return { name, resolvedFrom: null };
  const r = norm.resolvePresent(metrics, name);
  if (r.name) return { name: r.name, resolvedFrom: r.resolved };
  throw new Error(`unknown ${label} "${name}"${r.reason ? ` (${r.reason})` : ''}. Use list_metrics to see available names, or resolve_metric to look a name up.`);
}

// Dates arrive as strings and were previously compared lexicographically with no validation, so
// "2026-8-1" or "last tuesday" silently matched nothing and the tool returned an empty series with
// isError:false -- an agent could not tell "no data" from "you typed the date wrong".
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export function assertDay(v, label) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !DAY_RE.test(v)) {
    throw new Error(`${label} must be YYYY-MM-DD (got ${JSON.stringify(v)})`);
  }
  const [y, m, d] = v.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error(`${label} is not a real date: ${v}`);
  }
  return v;
}

// How many daily points a caller gets before the server starts aggregating instead of enumerating.
// Claude Code caps tool responses at 25,000 tokens (MAX_MCP_OUTPUT_TOKENS) and warns above 10,000.
// One daily point serializes to roughly 30 characters, so ~365 points per metric is a comfortable
// ceiling for a single-metric answer and forces the multi-metric paths through `granularity`.
const DEFAULT_LIMIT = 365;
const MAX_LIMIT = 3000;

const GRANULARITIES = ['day', 'week', 'month', 'quarter', 'year'];

function bucketKey(day, granularity) {
  const [y, m, d] = day.split('-');
  switch (granularity) {
    case 'year': return y;
    case 'quarter': return `${y}-Q${Math.floor((Number(m) - 1) / 3) + 1}`;
    case 'month': return `${y}-${m}`;
    case 'week': {
      // ISO week, so a bucket label is unambiguous across year boundaries.
      const dt = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
      const dayNum = (dt.getUTCDay() + 6) % 7;
      dt.setUTCDate(dt.getUTCDate() - dayNum + 3);
      const firstThursday = new Date(Date.UTC(dt.getUTCFullYear(), 0, 4));
      const week = 1 + Math.round(((dt - firstThursday) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
      return `${dt.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
    }
    default: return day;
  }
}

// Pick the finest granularity whose bucket count fits the limit. This is what makes `auto` safe:
// "ten years of steps" returns ~120 monthly points instead of 3,653 daily ones, and the caller is
// told what happened rather than silently receiving a truncated series.
function resolveGranularity(pointCount, requested, limit) {
  if (requested && requested !== 'auto') {
    if (!GRANULARITIES.includes(requested)) {
      throw new Error(`granularity must be one of auto, ${GRANULARITIES.join(', ')}`);
    }
    return requested;
  }
  if (pointCount <= limit) return 'day';
  if (pointCount <= limit * 7) return 'week';
  if (pointCount <= limit * 31) return 'month';
  if (pointCount <= limit * 92) return 'quarter';
  return 'year';
}

// Roll daily points up to `granularity`. Cumulative metrics sum within a bucket, everything else
// averages -- the same rule HealthCache uses on the writing side, so a monthly step total and a
// monthly resting-HR average both mean what a reader expects.
function rollUp(points, granularity, cumulative, detail = false) {
  // A day rebuilt after late or deleted samples carries `recomputed_at`; an untouched day carries
  // nothing extra, so the two are distinguishable point by point (schema minor 1).
  if (granularity === 'day') {
    return points.map((p) => ({
      date: p.d,
      value: round(p.v),
      ...(typeof p.r === 'string' && { recomputed_at: p.r }),
      ...(typeof p.src === 'string' && { src: p.src }),
      ...(p.by && typeof p.by === 'object' && !Array.isArray(p.by) && { by: p.by }),
      // The day's lowest and highest single reading of a discrete metric (contract 11c), and the
      // Watch-off flag on today's points (contract 11b): `stale` with `asOf`, the latest Watch sample.
      ...(isValue(p.lo) && { lo: round(p.lo) }),
      ...(isValue(p.hi) && { hi: round(p.hi) }),
      ...(typeof p.stale === 'boolean' && { stale: p.stale }),
      ...(typeof p.asOf === 'string' && { asOf: p.asOf }),
      // A day's categorical metadata from a live source (Garmin: HRV status, sleep score qualifiers,
      // sleep window, weigh-ins of the day). Day granularity only; rolled-up buckets drop it.
      ...(detail && p.x && typeof p.x === 'object' && !Array.isArray(p.x) && { meta: p.x }),
    }));
  }
  const buckets = new Map();
  for (const p of points) {
    const k = bucketKey(p.d, granularity);
    if (!buckets.has(k)) buckets.set(k, { vs: [], missing: 0, rebuilt: 0, won: {}, by: {}, lo: [], hi: [] });
    const b = buckets.get(k);
    if (typeof p.r === 'string') b.rebuilt += 1;
    // A day without a value (`v: null`, e.g. the watch was not worn) is not a zero: it is left out
    // of the bucket's value and counted on its own, so 60, 62 and an unworn day average 61, not 40.7.
    if (!isValue(p.v)) { b.missing += 1; continue; }
    b.vs.push(p.v);
    if (isValue(p.lo)) b.lo.push(p.lo);
    if (isValue(p.hi)) b.hi.push(p.hi);
    // Source attribution survives the roll-up: which source won how many of the bucket's days, and
    // each source's own figure over the days it recorded (the same sum/mean rule as the bucket).
    if (typeof p.src === 'string') b.won[p.src] = (b.won[p.src] ?? 0) + 1;
    if (p.by && typeof p.by === 'object' && !Array.isArray(p.by)) {
      for (const [label, v] of Object.entries(p.by)) {
        if (!isValue(v)) continue;
        (b.by[label] ??= []).push(v);
      }
    }
  }
  const combine = (vs) => (vs.length ? (cumulative ? vs.reduce((a, b) => a + b, 0) : vs.reduce((a, b) => a + b, 0) / vs.length) : null);
  return [...buckets.entries()].map(([k, { vs, missing, rebuilt, won, by, lo, hi }]) => {
    const winners = Object.keys(won);
    const byLabels = Object.keys(by);
    return {
      date: k,
      value: round(combine(vs)),
      days: vs.length,
      ...(missing && { missing_days: missing }),
      ...(rebuilt && { backfilled_days: rebuilt }),
      // The bucket's lowest and highest single reading, only when every day with a value carries
      // its own (a day without one could hold a lower reading nobody exported).
      ...(!cumulative && vs.length && lo.length === vs.length && { lo: round(Math.min(...lo)) }),
      ...(!cumulative && vs.length && hi.length === vs.length && { hi: round(Math.max(...hi)) }),
      ...(winners.length === 1 && won[winners[0]] === vs.length && { src: winners[0] }),
      ...(winners.length && !(winners.length === 1 && won[winners[0]] === vs.length) && { src_days: won }),
      ...(byLabels.length && {
        by: Object.fromEntries(byLabels.map((l) => [l, round(combine(by[l]))])),
        by_days: Object.fromEntries(byLabels.map((l) => [l, by[l].length])),
      }),
    };
  });
}

/** min / max of a discrete metric answered from the day's own lowest / highest reading (`lo` / `hi`,
 *  contract 11c) instead of the lowest / highest daily MEAN: a 48 mg/dL hypo on a day averaging 112
 *  is the number a "lowest glucose" question is about. Days without `lo` / `hi` (older exports,
 *  stored before app 1.34) fall back to their daily value, and the answer says which it used. Returns
 *  the fields to spread over the answer: {} when nothing changes. */
function readingExtreme(points, how, cumulative) {
  if (cumulative || (how !== 'min' && how !== 'max')) return {};
  const key = how === 'min' ? 'lo' : 'hi';
  const valued = points.filter((p) => isValue(p.v));
  const withReading = valued.filter((p) => isValue(p[key])).length;
  if (!withReading) return {};
  const vals = valued.map((p) => (isValue(p[key]) ? p[key] : p.v));
  const word = how === 'min' ? 'lowest' : 'highest';
  return {
    aggregate: round(how === 'min' ? Math.min(...vals) : Math.max(...vals)),
    aggregateBasis: withReading === valued.length ? 'readings' : 'readings_and_daily_values',
    aggregateNote: withReading === valued.length
      ? `The ${word} single reading in range (each day's ${key}), not the ${word} daily average.`
      : `The ${word} single reading where the day carries one (${withReading} of ${valued.length} days, ${key}); the other days only hold a daily value, so a more extreme reading on those days cannot be ruled out.`,
  };
}

/** A recorded number. `v: null` marks a day the app knows about but has no value for. */
const isValue = (v) => typeof v === 'number' && Number.isFinite(v);
/** How many points carry no value. */
const missingOf = (points) => points.reduce((n, p) => n + (isValue(p.v) ? 0 : 1), 0);

// Coverage is the honest answer to "how much history is in this file?", and every data tool
// returns it so an agent can see when its question is deeper than the data.
function coverageOf(m) {
  const daily = m?.daily || [];
  return { firstDate: daily[0]?.d || null, lastDate: daily[daily.length - 1]?.d || null, days: daily.length };
}

/** True when `how` cannot be honoured for this metric and a different one was used instead. */
export function aggregationWasAdjusted(how, cumulative) {
  return how === 'sum' && !cumulative;
}

function aggregate(values, how, cumulative) {
  // Days without a value never count as 0 (M1): callers report how many were skipped.
  values = values.filter(isValue);
  if (!values.length) return null;
  switch (how) {
    // Summing a NON-cumulative series is arithmetic on the wrong axis: 365 daily resting heart
    // rates add up to ~22,000 bpm, a number that means nothing but renders like any other. The
    // Swift twin (`AskEngine.aggregate`) already fell back to the mean here; this side did not, so
    // the same question asked through the MCP server and through Ask returned different answers.
    // Callers are told via `aggregationAdjusted` rather than being silently corrected.
    case 'sum':   return round(cumulative
                    ? values.reduce((a, b) => a + b, 0)
                    : values.reduce((a, b) => a + b, 0) / values.length);
    case 'min':   return round(Math.min(...values));
    case 'max':   return round(Math.max(...values));
    case 'avg':   return round(values.reduce((a, b) => a + b, 0) / values.length);
    case 'latest':return round(values[values.length - 1]);
    default:      return round(cumulative
                    ? values.reduce((a, b) => a + b, 0)
                    : values.reduce((a, b) => a + b, 0) / values.length);
  }
}
// Three decimals for values of 1 and above (unchanged), three significant figures below 1. A fixed
// three decimals turned vitamin B12 (2.4e-6 g), vitamin D, folate, selenium and blood alcohol
// content into 0, a number that reads as a real measurement.
const round = (n) => {
  if (n == null || !Number.isFinite(n)) return n == null ? null : n;
  if (n === 0 || Math.abs(n) >= 1) return Math.round(n * 1000) / 1000;
  return Number(n.toPrecision(3));
};

// ---- query API used by the MCP tools ----

export async function status() {
  const p = pairing();
  let metrics, workouts;
  try {
    metrics = await loadMetrics();
    workouts = await loadWorkouts();
  } catch (e) {
    // An encrypted export this server cannot open is reported, not thrown: get_mcp_status is the
    // tool agents call first, and it is where the fix (the passphrase) has to be spelled out.
    if (!(e instanceof EnvelopeError)) throw e;
    return {
      ok: false,
      source: sourceLabel(),
      encrypted: true,
      encryptionError: e.code,
      note: e.message,
      paired: p.required,
      locked: p.required && !p.ok,
      metricCount: 0,
      workoutCount: 0,
      lastDataDate: null,
      // Write times are still readable when the contents are not.
      freshness: await freshness({ detail: false }),
      metrics: [],
      // No `app` block here: an export that exists but cannot be decrypted was written by the app,
      // so the fix is the passphrase in `note`, not a link to the app.
    };
  }
  const names = Object.keys(metrics);
  let lastDate = null;
  for (const m of Object.values(metrics)) {
    const d = m?.daily?.[m.daily.length - 1]?.d;
    if (d && (!lastDate || d > lastDate)) lastDate = d;
  }
  const fresh = await freshness({ detail: false });
  return {
    ok: names.length > 0 && p.ok,
    source: sourceLabel(),
    // The campaign-tagged companion-app link, on EVERY status answer (see APP_INFO). It is text
    // only and additive: no runtime network call is made, and the user's own data is untouched.
    app: APP_INFO,
    // Demo mode is reported LOUDLY and first-class here, not only in the per-answer watermark:
    // get_mcp_status is the tool agents are told to call first, so this is where a human debugging
    // "why do my numbers look wrong" finds out they are not their numbers at all.
    ...(DEMO && {
      demo: true,
      demoNote: 'SYNTHETIC DEMO DATA: this server is running with --demo (or HEALTH_DEMO=1). Every value is generated from a fixed seed; nothing comes from a real export. Restart without the flag to read real data.',
    }),
    paired: p.required,
    locked: p.required && !p.ok,
    // Additive: true when the app sealed the export with a passphrase (and this server opened it).
    encrypted: encryptionStatus().encrypted,
    // Garmin Connect through the Personal API (garmin.mjs): configured, last sync, coverage. Absent
    // in demo mode. Never touches the network; the server's background sync does that.
    ...(!DEMO && { garmin: garmin.status() }),
    note: (p.required && !p.ok)
      ? 'Locked: set PAIRING_SECRET to the code shown in the iOS app (Settings → Agent pairing → scan/paste).'
      : undefined,
    metricCount: names.length,
    workoutCount: Array.isArray(workouts) ? workouts.length : 0,
    lastDataDate: lastDate,
    // Additive: the Apple Watch worn state (contract 11b), also inside `freshness`. Absent in demo
    // mode; state null when the export does not record it.
    ...(fresh.watch && { watch: fresh.watch }),
    // Additive: the compact staleness signal (get_freshness has the per-file breakdown), so an
    // agent's first call already tells it whether to trust today's numbers.
    freshness: fresh,
    // Late-arrival recompute (cache schema minor 1). `supported: false` means the app that wrote
    // this cache predates it: past days are only as fresh as the run that last covered them;
    // `null` means the cache carries no _meta to tell (see `reason`).
    recompute: (() => {
      const meta = cacheMeta();
      const rec = meta?.recompute ?? null;
      let rebuiltDays = 0;
      const rebuiltMetrics = [];
      for (const [name, m] of Object.entries(metrics)) {
        const n = (m?.daily || []).filter((p) => typeof p.r === 'string').length;
        if (n) { rebuiltDays += n; rebuiltMetrics.push(name); }
      }
      const capped = Object.entries(rec?.capped ?? {}).filter(([, c]) => markerLive(c)).map(([metric, c]) => ({ metric, ...c }))
        .sort((x, y) => x.metric.localeCompare(y.metric));
      // A LAN receiver cache has no _meta but does carry `r` stamps pushed by the app. A cache with
      // no _meta and no stamps (hand-edited, a pre-1.2 app, a receiver that never saw a rebuild)
      // says nothing either way: `null` with the reason, not `false` ("this app cannot"), which
      // read as a defect in an app that may well support it (contract section 10.7).
      const supported = Number(meta?.schemaMinor ?? 0) >= 1 || rebuiltDays > 0 ? true : meta ? false : null;
      return {
        supported,
        ...(supported === null && {
          reason: 'This cache has no _meta block (written by an app older than 1.2, a LAN receiver, or edited by hand), so whether the app rebuilds days after late-arriving samples cannot be told from the file. No day in it carries a rebuild stamp.',
        }),
        ...(rec?.capDays != null && { capDays: rec.capDays }),
        ...(rec?.lastRebuiltAt && { recomputed_at: rec.lastRebuiltAt, lastRebuiltDays: rec.lastRebuiltDays ?? null }),
        backfilled_days: rebuiltDays,
        ...(rebuiltMetrics.length && { metricsWithRebuiltDays: rebuiltMetrics.sort() }),
        ...(capped.length && {
          capped,
          cappedNote: 'Some late samples (or deletions) affect days older than the app rebuilds per run, so those days may be stale. Data tools flag them per metric; exporting "Your full history" in the iOS app rebuilds them.',
        }),
      };
    })(),
    // Additive: lets an agent see whether a live hourly window exists without calling the tool.
    intraday: (() => {
      const st = intradayStat();
      return st ? { present: true, lastWrite: new Date(st.mtimeMs).toISOString() }
                : { present: false };
    })(),
    // Additive presence flags for the optional context files, so an agent knows which of the
    // context tools can answer before calling them. Absence means "not exported", never "none".
    contextFiles: DEMO
      ? { events: true, agentEvents: false, readings: false, manifest: false, profile: true, sessions: true, cycles: true, days: true, sources: false, strength: true, tags: true, scores: false }
      : {
          // Either events file: the app's health-events.json or the agent's health-events-agent.json.
          events: !!ev.loadEventsFile() || fileExists(ev.AGENT_EVENTS_FILE),
          agentEvents: fileExists(ev.AGENT_EVENTS_FILE),
          // health-readings.json (contract 10.4): individual blood pressure readings.
          readings: fileExists(READINGS_FILE),
          // .health-manifest.json (contract 10.1): what the phone last wrote, for the stale-copy check.
          manifest: fileExists(MANIFEST_FILE),
          profile: fileExists('health-profile.json'),
          sessions: fileExists('health-sessions.json'),
          cycles: fileExists('health-cycles.json'),
          days: !!ev.loadDaysFile(),
          // health-sources.json (schema minor 2): which devices feed the export and which won each
          // metric. False means the app build that wrote this export predates source attribution.
          sources: fileExists('health-sources.json'),
          // health-strength.json (contract section 14): the strength log, only when the user switched
          // its export on in the app.
          strength: fileExists(ev.STRENGTH_FILE),
          // health-tags.json (contract section 15): opt-in in the app, so false is the default.
          tags: fileExists(ev.TAGS_FILE),
          // health-scores.json (contract section 18): the app's readiness estimate and training load,
          // opt-in in the app. Read through get_health_metrics as readiness and training_load.
          scores: fileExists(SCORES_FILE),
        },
    // Additive: true when daily points carry src/by or health-sources.json exists, so an agent
    // knows before calling resolve_metric whether per-source disagreement is visible in this export.
    sourceAttribution: hasSourceAttribution(),
    metrics: names.sort(),
  };
}

function fileExists(name) {
  try { return fs.statSync(path.join(DATA_DIR, name)).isFile(); } catch { return false; }
}

// ---- Freshness (staleness signalling) --------------------------------------
// An agent pointed at an exported file cannot otherwise tell whether what it just read is this
// morning's data or three weeks old. Everything here is derived from what already exists: file
// write times, the cache's `_meta.writtenAt`, and the newest daily point. The rule that decides
// `stale` is the SAME one the `node server.mjs status --max-age N` cron gate uses (age of the
// newest write of the CORE files, plus the stale-copy check below), so a tool answer and the
// gate's exit code never disagree.

/** The complete file family one export can produce. Shared by doctor, the cron gate and
 *  `freshness()`, because "the cache is fresh but events are three weeks stale" is a real state. */
export const DATA_FILES = [
  '.health-cache.json',
  '.health-workouts-cache.json',
  'health-intraday.json',
  'health-events.json',
  'health-events-agent.json',
  'health-profile.json',
  'health-sessions.json',
  'health-cycles.json',
  'health-days.json',
  'health-sources.json',
  'health-readings.json',
  'health-strength.json',
  'health-tags.json',
  'health-check-ins.json',
  'health-scores.json',
];

/** The files that ARE the export: `stale` is judged on these alone (contract section 10.1).
 *  It used to be the newest write of the whole family, and the hourly intraday file (or an events
 *  file touched minutes ago) made a day-old cache and last week's sleep sessions read as fresh.
 *  Every other file is still reported per file; it just no longer vouches for the core. */
export const CORE_FILES = ['.health-cache.json', 'health-sessions.json'];

/** What the phone says it last wrote, per file (contract section 10.1). Hidden, written LAST. */
export const MANIFEST_FILE = '.health-manifest.json';

/** One daily automation run plus two hours of slack: iOS schedules background work loosely, so a
 *  24-hour threshold would flag a daily export that ran a few minutes late as stale. */
export const DEFAULT_STALE_AFTER_HOURS = 26;
const MAX_STALE_AFTER_HOURS = 8760;   // one year; anything larger is a typo, not a policy

const validHours = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= MAX_STALE_AFTER_HOURS;

/** The staleness threshold in hours: the caller's `maxAgeHours` when given (validated, throws on
 *  nonsense so an agent learns its argument was wrong), else HEALTH_STALE_AFTER_HOURS when it is a
 *  sane number, else the default. A malformed env value falls back rather than disabling the
 *  signal, mirroring HEALTH_MAX_RESULT_CHARS. */
export function staleAfterHours(maxAgeHours) {
  if (maxAgeHours !== undefined && maxAgeHours !== null) {
    if (!validHours(maxAgeHours)) {
      throw new Error(`maxAgeHours must be a number of hours greater than 0 and at most ${MAX_STALE_AFTER_HOURS}, got ${JSON.stringify(maxAgeHours)}`);
    }
    return maxAgeHours;
  }
  const raw = process.env.HEALTH_STALE_AFTER_HOURS;
  const env = raw == null || raw === '' ? NaN : Number(raw);
  return validHours(env) ? env : DEFAULT_STALE_AFTER_HOURS;
}

function statData(name) {
  try {
    const st = fs.statSync(path.join(DATA_DIR, name));
    return st.isFile() ? st : null;
  } catch { return null; }
}

/** The write `stale` is judged on, as {file, mtimeMs, at, basis}, or null when no file exists: the
 *  newest of the CORE files (`basis: 'core_files'`). A folder holding none of them (only an events
 *  or intraday file) falls back to the newest of the whole family (`basis: 'all_files'`), so an
 *  empty folder still reads as no_data and nothing else changes for it. */
export function newestWrite() {
  const newestOf = (names) => {
    let newest = null;
    for (const name of names) {
      const st = statData(name);
      if (st && (!newest || st.mtimeMs > newest.mtimeMs)) newest = { file: name, mtimeMs: st.mtimeMs };
    }
    return newest;
  };
  const core = newestOf(CORE_FILES);
  const newest = core ?? newestOf(DATA_FILES);
  return newest && { ...newest, at: new Date(newest.mtimeMs).toISOString(), basis: core ? 'core_files' : 'all_files' };
}

// ---- Export integrity: is this machine's copy the one the phone wrote? (contract 10.1) ----
// A Mac reads the export through iCloud Drive, which can sit on yesterday's version of a file for
// hours while the phone has long since written today's. File times cannot reveal that (the stale
// copy carries the time it was written, which was fine yesterday), so the app writes
// `.health-manifest.json` LAST in every run: per file, when it wrote it, its size and the sha256 of
// the exact bytes on disk (sealed bytes when encryption is on, so no passphrase is needed here).
// A local file whose size or hash differs and which is not newer than its entry is a stale copy.
// On macOS, iCloud's own per-file status is read as a second, advisory opinion.

// Hashing a full-history cache is tens of milliseconds; memoized on (mtime, size) like the parse,
// so repeated freshness and status calls stay cheap until the file actually changes.
const _hashMemo = new Map();
function fileSha256(file, st) {
  const stamp = `${st.mtimeMs}:${st.size}`;
  const hit = _hashMemo.get(file);
  if (hit && hit.stamp === stamp) return hit.hash;
  let hash = null;
  try { hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { hash = null; }
  _hashMemo.set(file, { stamp, hash });
  return hash;
}

/** The parsed manifest as {manifest} | {error} | null (absent). A sealed manifest opens with the
 *  passphrase like every other file; one that cannot be read is reported, never guessed around. */
function loadManifest() {
  let raw;
  try { raw = readJSONCached(path.join(DATA_DIR, MANIFEST_FILE), null); }
  catch (e) { return { error: e instanceof EnvelopeError ? e.code : String(e?.message || e) }; }
  if (raw == null) return null;
  if (typeof raw !== 'object' || !raw.files || typeof raw.files !== 'object' || Array.isArray(raw.files)) {
    return { error: 'malformed' };
  }
  // A higher schema may change what an entry means; refuse it rather than misjudge every file.
  if (Number(raw.schema) > 1) return { error: `unsupported_schema_${raw.schema}` };
  return { manifest: raw };
}

const isoOrNull = (s) => (typeof s === 'string' && Number.isFinite(Date.parse(s)) ? new Date(Date.parse(s)).toISOString() : null);

// iCloud's per-file download status, macOS only. `downloaded` means a local copy exists but iCloud
// knows of a newer version it has not fetched: exactly the stale copy, from the system's side.
export const ICLOUD_ROOT = path.join(os.homedir(), 'Library', 'Mobile Documents');
const ICLOUD_STATUS = {
  NSURLUbiquitousItemDownloadingStatusCurrent: 'current',
  NSURLUbiquitousItemDownloadingStatusDownloaded: 'downloaded',
  NSURLUbiquitousItemDownloadingStatusNotDownloaded: 'not_downloaded',
};
// JXA, so nothing is installed: reads NSURLUbiquitousItemDownloadingStatusKey for each path argument.
const ICLOUD_JXA = 'ObjC.import("Foundation");function run(argv){var o={};argv.forEach(function(p){var v=Ref(),s=null;'
  + 'try{if($.NSURL.fileURLWithPath(p).getResourceValueForKeyError(v,$.NSURLUbiquitousItemDownloadingStatusKey,null)&&v[0])s=ObjC.unwrap(v[0]);}catch(e){}'
  + 'o[p]=s===undefined?null:s;});return JSON.stringify(o);}';
const ICLOUD_TIMEOUT_MS = 1500;
// Cached per (mtime, size), and for at most a minute: iCloud can learn of a newer version without
// the local file changing at all, so the mtime alone would pin a `current` answer for ever.
const ICLOUD_TTL_MS = 60000;
const _icloudMemo = new Map();

/** Advisory iCloud status for `names` in the data folder: {name: {status, dataless}} with status
 *  current | downloaded | not_downloaded | null (unknown). Null (no probe at all) off macOS, or when
 *  the folder is not inside ~/Library/Mobile Documents. Never throws; each child process is capped
 *  at 1.5 s. Every dependency is injectable for tests. */
export function icloudStatus(names, { platform = process.platform, dir = DATA_DIR, root = ICLOUD_ROOT, exec = execFileSync, now = Date.now() } = {}) {
  if (platform !== 'darwin') return null;
  const abs = path.resolve(dir);
  if (!(abs + path.sep).startsWith(path.resolve(root) + path.sep)) return null;
  const present = [];
  for (const name of names) {
    try { const st = fs.statSync(path.join(abs, name)); if (st.isFile()) present.push({ name, file: path.join(abs, name), stamp: `${st.mtimeMs}:${st.size}` }); } catch {}
  }
  if (!present.length) return {};
  const cached = present.map((p) => _icloudMemo.get(p.file));
  if (cached.every((c, i) => c && c.stamp === present[i].stamp && now - c.at < ICLOUD_TTL_MS)) {
    return Object.fromEntries(present.map((p, i) => [p.name, cached[i].value]));
  }
  const files = present.map((p) => p.file);
  let statuses = {};
  try {
    const out = exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', ICLOUD_JXA, ...files],
      { encoding: 'utf8', timeout: ICLOUD_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] });
    statuses = JSON.parse(String(out).trim() || '{}') || {};
  } catch { statuses = {}; }
  // A dataless file is an evicted placeholder: its bytes live only in iCloud until something reads it.
  let flags = [];
  try {
    flags = String(exec('/usr/bin/stat', ['-f', '%Sf', ...files],
      { encoding: 'utf8', timeout: ICLOUD_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] })).split('\n');
  } catch { flags = []; }
  const result = {};
  present.forEach((p, i) => {
    const value = { status: ICLOUD_STATUS[statuses[p.file]] ?? null, dataless: /\bdataless\b/.test(flags[i] ?? '') };
    _icloudMemo.set(p.file, { stamp: p.stamp, at: now, value });
    result[p.name] = value;
  });
  return result;
}

/** Compare this machine's files with what the phone last wrote. Synchronous and cheap (hashes and
 *  the iCloud probe are memoized), shared by freshness() and the cron gate so they cannot disagree.
 *  `readContent:false` skips the one check that reads file contents (the sessions file), for a
 *  caller that is not past the pairing gate. `icloud` replaces the probe (tests). */
export function exportIntegrity({ now = Date.now(), readContent = true, icloud } = {}) {
  const loaded = loadManifest();
  const manifest = loaded?.manifest ?? null;
  const perFile = {};
  const staleCopy = [];
  const missingLocally = [];
  let manifestBehind = false;
  const flag = (file, st, phoneWrittenAt, reason) => {
    const seen = staleCopy.find((s) => s.file === file);
    if (seen) { if (reason === 'last_night_missing') seen.lastNightMissing = true; return; }
    staleCopy.push({
      file, core: CORE_FILES.includes(file),
      localWrittenAt: st ? new Date(st.mtimeMs).toISOString() : null,
      phoneWrittenAt: phoneWrittenAt ?? null,
      reason,
    });
  };

  // iCloud first: a dataless (evicted) file must not be hashed, because reading it makes the system
  // download it in the foreground, which can take far longer than a status call should.
  const probe = typeof icloud === 'function' ? icloud(CORE_FILES) : icloudStatus(CORE_FILES, { now });

  if (manifest) {
    for (const [file, entry] of Object.entries(manifest.files)) {
      if (!entry || typeof entry !== 'object' || file.includes('/') || file.includes('\\')) continue;
      const st = statData(file);
      const phoneAt = isoOrNull(entry.writtenAt) ?? isoOrNull(manifest.writtenAt);
      if (!st) { missingLocally.push(file); continue; }
      const sizeOk = !Number.isFinite(entry.bytes) || entry.bytes === st.size;
      const skipHash = !sizeOk || typeof entry.sha256 !== 'string' || probe?.[file]?.dataless;
      const hashOk = skipHash ? null : fileSha256(path.join(DATA_DIR, file), st) === entry.sha256.toLowerCase();
      const matches = sizeOk && hashOk !== false;
      const localNewer = !matches && phoneAt != null && st.mtimeMs > Date.parse(phoneAt);
      perFile[file] = {
        phoneWrittenAt: phoneAt,
        matchesPhone: matches,
        ...(hashOk === null && sizeOk && { verifiedBy: 'size' }),
        ...(localNewer && { localNewer: true }),
      };
      // Local NEWER than the entry: the manifest is the lagging file, not the data. Not stale.
      if (localNewer) manifestBehind = true;
      else if (!matches) flag(file, st, phoneAt, sizeOk ? 'hash_mismatch' : 'size_mismatch');
    }
    // The phone's last run had a night ending at lastNight.end; a local sessions file whose newest
    // session ends before that is yesterday's copy, even if its size happened to match.
    const lastNightEnd = Date.parse(manifest.lastNight?.end);
    const sst = statData('health-sessions.json');
    if (readContent && Number.isFinite(lastNightEnd) && sst && !perFile['health-sessions.json']?.localNewer) {
      const newestEnd = newestSessionEnd();
      if (newestEnd != null && newestEnd < lastNightEnd - 60000) {
        flag('health-sessions.json', sst, isoOrNull(manifest.files['health-sessions.json']?.writtenAt) ?? isoOrNull(manifest.writtenAt), 'last_night_missing');
      }
    }
  }
  // iCloud saying `downloaded` on a core file is the system's own word that a newer version exists.
  for (const file of CORE_FILES) {
    if (probe?.[file]?.status === 'downloaded') {
      flag(file, statData(file), perFile[file]?.phoneWrittenAt ?? null, 'icloud_newer_version');
    }
  }

  // Without a manifest, the one content signal left: does the sessions file hold a night ending
  // today? Advisory only. People skip nights, take the watch off, or have not slept yet.
  let sessionsLastNight;
  if (!manifest && readContent && statData('health-sessions.json')) {
    const days = sessionEndDays();
    if (days) sessionsLastNight = days.has(localDay(now)) ? 'present' : 'absent';
  }

  return {
    manifest: manifest
      ? { present: true, generation: manifest.generation ?? null, writtenAt: isoOrNull(manifest.writtenAt), app: manifest.app ?? null,
          lastNight: manifest.lastNight ?? null, ...(missingLocally.length && { missingLocally }) }
      : loaded?.error ? { present: true, readable: false, error: loaded.error } : { present: false },
    perFile,
    staleCopy,
    coreStaleCopy: staleCopy.some((s) => s.core),
    manifestBehind,
    sessionsLastNight,
    icloud: probe,
  };
}

function loadSessionsRaw() {
  try {
    const raw = readJSONCached(path.join(DATA_DIR, 'health-sessions.json'), null);
    return raw && Array.isArray(raw.sessions) ? raw.sessions : null;
  } catch { return null; }   // sealed without a passphrase: the content check is simply skipped
}

/** Epoch ms of the newest session end in the LOCAL sessions file, or null. */
function newestSessionEnd() {
  const sessions = loadSessionsRaw();
  if (!sessions) return null;
  let newest = null;
  for (const s of sessions) {
    const t = Date.parse(s?.end);
    if (Number.isFinite(t) && (newest == null || t > newest)) newest = t;
  }
  return newest;
}

/** The waking days sessions end on (the session's `day`, else the date part of its local `end`). */
function sessionEndDays() {
  const sessions = loadSessionsRaw();
  if (!sessions) return null;
  const days = new Set();
  for (const s of sessions) {
    const d = typeof s?.day === 'string' ? s.day : typeof s?.end === 'string' ? s.end.slice(0, 10) : null;
    if (d) days.add(d);
  }
  return days;
}

/** The plain-language fix for a stale copy. It never suggests a command that deletes anything:
 *  Finder's Remove Download drops only this Mac's local copy, and says so. */
function staleCopyAdvice(copies) {
  const names = copies.map((s) => s.file).join(', ');
  const phone = copies.map((s) => s.phoneWrittenAt).filter(Boolean).sort().pop();
  const local = copies.map((s) => s.localWrittenAt).filter(Boolean).sort()[0];
  const lastNight = copies.some((s) => s.reason === 'last_night_missing' || s.lastNightMissing);
  return `This Mac is reading an older copy of ${names} than the phone last wrote`
    + (phone ? ` (phone: ${phone}${local ? `, this Mac: ${local}` : ''})` : '')
    + (lastNight ? ', and last night\'s sleep is missing from this copy' : '')
    + '. iCloud Drive on this Mac has not downloaded the latest version yet, so answers would describe the older data. '
    + 'It usually catches up within minutes: wait, then check again. To hurry it, open the MetricBridge folder in iCloud Drive in Finder and choose Download Now on the file; '
    + 'if that does not help, choose Remove Download (this removes only this Mac\'s local copy, the phone and iCloud keep theirs) and let it download again.';
}

// Never negative: a file stamped slightly in the future (clock skew between the phone, the sync
// service and this machine) reads as "just written". `stale` is decided on the UNROUNDED age, the
// exact comparison the cron gate makes; only the reported number is rounded to one decimal.
const rawAgeHours = (ms, now) => Math.max(0, (now - ms) / 3600000);
const round1 = (h) => Math.round(h * 10) / 10;

function localDay(ms) {
  const t = new Date(ms);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}

// ---- Apple Watch worn state (contract 11b) -----------------------------------------------------
// The app infers whether the Watch is on the wrist from how recent its heart-rate samples are and
// stamps `_meta.watch` {state, lastSeenAt, source} onto the cache (iCloud and, since 1.18.0 of this
// server, the LAN receiver). Today's Watch-dependent points may carry `stale: true` and `asOf`. An
// agent reading "today's energy is 310 kcal" at 3 pm has no way to tell it is incomplete without this.
const WATCH_STATES = new Set(['worn', 'not_worn', 'unknown']);
const hhmm = (ms) => { const t = new Date(ms); return `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`; };

/** The worn-state block for get_mcp_status / get_freshness, or null in demo mode, while locked, or
 *  when there is no readable cache. `metrics` is the loaded cache (for today's stale points). */
export function watchBlock(metrics, now = Date.now()) {
  if (DEMO || !pairing().ok) return null;
  let meta;
  try { meta = cacheMeta(); } catch { return null; }
  const raw = readJSONCached(path.join(DATA_DIR, '.health-cache.json'), null);
  if (!raw || typeof raw !== 'object') return null;
  const today = localDay(now);
  const staleToday = Object.entries(metrics || {})
    .filter(([, m]) => { const last = m?.daily?.[m.daily.length - 1]; return last?.d === today && last.stale === true; })
    .map(([name]) => name).sort();
  const w = meta?.watch;
  if (!w || typeof w !== 'object' || !WATCH_STATES.has(w.state)) {
    return {
      state: null,
      note: 'This export does not say whether the Apple Watch is worn: it was written by an app build from before worn-state inference (or pushed by one over the local network). Treat today\'s Watch-based numbers as possibly incomplete.',
      ...(staleToday.length && { staleToday }),
    };
  }
  const seenMs = typeof w.lastSeenAt === 'string' ? Date.parse(w.lastSeenAt) : NaN;
  const seen = Number.isFinite(seenMs) ? new Date(seenMs).toISOString() : null;
  let note;
  if (w.state === 'not_worn') {
    const when = seen ? ` since ${hhmm(seenMs)}${localDay(seenMs) === today ? '' : ` on ${localDay(seenMs)}`}` : '';
    note = `Apple Watch not worn${when}; today's heart rate, energy, exercise and stand are incomplete.`;
  } else if (w.state === 'unknown') {
    note = 'Whether the Apple Watch is worn could not be told (no recent heart rate from it, or no Watch paired).';
  }
  return {
    state: w.state,
    lastSeenAt: seen,
    ...(typeof w.source === 'string' && { source: w.source }),
    ...(note && { note }),
    ...(staleToday.length && { staleToday }),
  };
}

/** Machine-readable freshness of the exported files. `detail:false` drops the per-file breakdown
 *  (used for the compact block inside get_mcp_status) but keeps the stale-copy verdict. `now` and
 *  `_icloud` (a stand-in for the macOS iCloud probe) are injectable for tests only. */
export async function freshness({ maxAgeHours, detail = true, now = Date.now(), _icloud } = {}) {
  const threshold = staleAfterHours(maxAgeHours);
  const base = { stale_after_hours: threshold, checked_at: new Date(now).toISOString() };
  if (DEMO) {
    // Nothing on disk is read in demo mode and the synthetic dataset is pinned to a fixed date, so
    // any age computed here would be meaningless. Say so instead of inventing one.
    return {
      state: 'demo', stale: null, ...base,
      recommendation: 'SYNTHETIC DEMO DATA: no export is read, so there is no real freshness to report. Restart without --demo to check a real export.',
    };
  }
  const p = pairing();
  if (p.required && !p.ok) {
    return {
      state: 'locked', stale: null, ...base,
      recommendation: 'Locked: set PAIRING_SECRET to the code shown in the iOS app (Settings → Agent pairing) before freshness can be reported.',
    };
  }

  const newest = newestWrite();
  const files = {};
  const staleFiles = [];
  for (const name of DATA_FILES) {
    const st = statData(name);
    if (!st) continue;
    const age = rawAgeHours(st.mtimeMs, now);
    files[name] = { lastWrite: new Date(st.mtimeMs).toISOString(), age_hours: round1(age), ...(CORE_FILES.includes(name) && { core: true }) };
    if (age > threshold) staleFiles.push(name);
  }
  const integrity = exportIntegrity({ now, icloud: _icloud });
  for (const [name, info] of Object.entries(integrity.perFile)) if (files[name]) Object.assign(files[name], info);

  // When the phone wrote the daily cache. `_meta.writtenAt` is the app's own stamp and survives a
  // slow iCloud sync; a cache without it (pre-1.2 app, LAN receiver) falls back to the file time.
  let asOf = null, asOfSource = null, lastDataDate = null, cacheReadError, loaded = null;
  const cacheStat = statData('.health-cache.json');
  try {
    const written = cacheMeta()?.writtenAt;
    if (typeof written === 'string' && Number.isFinite(Date.parse(written))) {
      asOf = new Date(Date.parse(written)).toISOString();
      asOfSource = 'cache_meta';
    }
    const metrics = await loadMetrics();
    loaded = metrics;
    for (const m of Object.values(metrics)) {
      const d = m?.daily?.[m.daily.length - 1]?.d;
      if (typeof d === 'string' && (!lastDataDate || d > lastDataDate)) lastDataDate = d;
    }
  } catch (e) {
    // An encrypted cache without its passphrase, an oversize file or a newer schema still has
    // meaningful write times; report those rather than failing the whole freshness answer.
    cacheReadError = e instanceof EnvelopeError ? e.code : String(e?.message || e);
  }
  if (!asOf && cacheStat) { asOf = new Date(cacheStat.mtimeMs).toISOString(); asOfSource = 'file_mtime'; }

  let dataLagDays = null;
  if (lastDataDate && /^\d{4}-\d{2}-\d{2}$/.test(lastDataDate)) {
    const today = localDay(now);
    dataLagDays = Math.max(0, Math.round((Date.parse(today + 'T00:00:00Z') - Date.parse(lastDataDate + 'T00:00:00Z')) / 86400000));
  }

  if (!newest) {
    return {
      state: 'no_data', stale: true, ...base,
      as_of: null, as_of_source: null, newest_write: null, age_hours: null,
      last_data_date: null, data_lag_days: null,
      ...(detail && { files: {}, stale_files: [] }),
      // The wall message. This is the highest-intent moment in the whole funnel: an agent that
      // cannot read a single metric has already installed the MCP server and hit the one thing
      // only the iOS app removes. The `app.unlockUrl` card below is correct but buried in
      // structuredContent, and agents summarise rather than echo deep JSON -- measured result:
      // 1 visit to that link in 90 days. So the tagged URL goes where the agent actually relays
      // it, inside the plain-language recommendation, with the SAME campaign tag (the test pins
      // the tag, not just presence, or a refactor can silently drop the campaign). The App Store
      // link rides beside it: this is an install moment, and it opens the builder-focused page.
      recommendation: `No export files were found in the data folder. Export from the MetricBridge iOS app, then check again. App Store: ${APP_STORE_URL} (website: ${UNLOCK_URL})`,
    };
  }
  const rawAge = rawAgeHours(newest.mtimeMs, now);
  const ageStale = rawAge > threshold;
  // A stale COPY of a core file is stale whatever its write time says: this machine is reading
  // data the phone has already replaced. A stale copy of another file (intraday, events) is listed
  // and named in the recommendation but, like that file's age, does not decide the verdict.
  const staleCopy = integrity.coreStaleCopy;
  const stale = ageStale || staleCopy;
  const age = round1(rawAge);
  // A cache that could not be read must not read as plainly usable even when its file is recent:
  // the data tools will fail on it. `state` stays a write-time verdict (stable values); the
  // recommendation carries the problem.
  // The trial hint (and its link) goes out on the SERVER's own staleness rule, never on a stricter
  // window a caller asked for: an agent passing maxAgeHours: 1 must not turn a paying user's
  // two-hour-old export into a purchase hint. It is also withheld when the cache exists but cannot
  // be read (an encrypted export without its passphrase): the app wrote that file, so the fix is
  // the passphrase, not the app -- the same rule as status()'s encrypted early return.
  // Never on a stale copy either: the phone IS exporting, this Mac just has not caught up.
  const trialHint = ageStale && !staleCopy && rawAge > Math.max(staleAfterHours(), DEFAULT_STALE_AFTER_HOURS) && !cacheReadError;
  // The other half of the money moment: a FRESH export written by an app still inside its 7-day
  // free trial (the stale/trialHint path above only reaches a trial that already ENDED). The app
  // stamps `_meta.license` (non-health metadata) onto the cache from 1.x onward; an older cache
  // simply lacks it and this degrades to the status quo. We add ONE sentence to the prose. The
  // neutral `app` card is returned on every status answer regardless (see APP_INFO); the trial
  // wording itself appears only here, only when the marker says trial, never for an unlocked app
  // or an older export without the marker.
  // Read the marker only when the cache is readable: cacheMeta() re-reads the file, which throws
  // for an encrypted export without its passphrase (status() has its own early return for that).
  let license = null;
  if (!stale && !cacheReadError) { try { license = cacheMeta()?.license ?? null; } catch { license = null; } }
  const midTrial = license?.state === 'trial' && Number.isInteger(license?.daysRemaining) && license.daysRemaining >= 0;
  const trialEnds = midTrial ? (license.daysRemaining === 0 ? 'ends today' : `ends in ${license.daysRemaining} day${license.daysRemaining === 1 ? '' : 's'}`) : '';
  const readNote = cacheReadError
    ? ` The daily cache could not be read (${cacheReadError}), so data tools will fail until that is fixed; run get_mcp_status for the details.`
    : '';
  // Advisory sentences that never change `state` on their own.
  const otherCopies = integrity.staleCopy.filter((c) => !c.core);
  const advisories = (otherCopies.length && !staleCopy
    ? ` This Mac also holds an older copy of ${otherCopies.map((c) => c.file).join(', ')} than the phone last wrote; iCloud Drive has not downloaded it yet.`
    : '')
    + (integrity.sessionsLastNight === 'absent'
      ? ' No sleep session in health-sessions.json ends today. If the user slept with a tracker last night, the phone may not have exported since, or this Mac\'s copy is behind; it can also simply mean no night was recorded.'
      : '');
  // Worn state, as of the export. Its sentence joins the recommendation only on a fresh export:
  // "today's numbers are incomplete" is about today, and a stale export already says it is old.
  const watch = cacheReadError ? null : watchBlock(loaded, now);
  const watchNote = !stale && watch?.state === 'not_worn' ? ` ${watch.note}` : '';
  return {
    state: staleCopy ? 'stale_copy' : stale ? 'stale' : 'fresh',
    stale,
    ...base,
    as_of: asOf,
    as_of_source: asOfSource,
    newest_write: { file: newest.file, at: newest.at },
    // Which files the age verdict was judged on: the core files, or (none present) the whole family.
    stale_basis: newest.basis,
    age_hours: age,
    last_data_date: lastDataDate,
    data_lag_days: dataLagDays,
    ...(cacheReadError && { cacheReadError }),
    ...(integrity.staleCopy.length && { stale_copy: integrity.staleCopy }),
    ...(integrity.manifestBehind && { manifest_behind: true }),
    ...(integrity.sessionsLastNight && { sessions_last_night: integrity.sessionsLastNight }),
    ...(watch && { watch }),
    ...(detail && { files, stale_files: staleFiles, manifest: integrity.manifest }),
    ...(detail && integrity.icloud && { icloud: integrity.icloud }),
    recommendation: (staleCopy
      ? staleCopyAdvice(integrity.staleCopy.filter((c) => c.core))
      : stale
      // A stale export is usually a sync the phone never finished or an ended free trial (the
      // app's LicenseGate stops exporting then) -- the second is the money moment. The app IS
      // installed here (only it writes these files), so the hint names the trial, not an install.
      // The unlock is an in-app purchase; the URL is labelled as the app's website so nobody reads
      // it as a payment link. `app.unlockUrl` is returned along the same path; repeating it in
      // prose is what makes the agent's answer carry the tagged link, not just the nested field.
      ? `The newest export is ${age} hours old, older than the ${threshold}-hour window. Answers only cover data up to ${lastDataDate ?? 'the last export'}; if current numbers matter, ask the user to open MetricBridge or run an export, then check again.`
        + (trialHint ? ` MetricBridge also stops exporting when its free trial ends; if that is why, the one-time unlock inside the iOS app resumes the exports (app website: ${UNLOCK_URL}).` : '')
      : `Within the ${threshold}-hour freshness window: the newest export landed ${age} hours ago.`
        + (midTrial
          ? ` MetricBridge's free trial ${trialEnds}; the one-time unlock inside the iOS app keeps exports running after that (app website: ${UNLOCK_URL}).`
          : ''))
      + watchNote
      + advisories
      + readNote,
  };
}

// ---- Intraday (hourly) ----------------------------------------------------
// The iOS app's HOURLY automations (app 1.4+) write their envelope to `health-intraday.json`
// beside the daily cache: HAE envelope shape, whole-file REPLACED on every run. It is a live
// within-day window, not an accumulating history — deliberately separate so hourly figures can
// never overwrite the daily statistics. Day-level questions belong to the daily tools.
const INTRADAY_FILE = 'health-intraday.json';

function intradayStat() {
  try {
    const st = fs.statSync(path.join(DATA_DIR, INTRADAY_FILE));
    return st.isFile() ? st : null;
  } catch { return null; }
}

export async function getIntraday({ metric } = {}) {
  assertUnlocked();
  if (DEMO) {
    return {
      available: false,
      note: 'The synthetic demo dataset has no intraday window: the hourly file is a live surface that only a real device produces. Every daily tool works in demo mode.',
    };
  }
  const st = intradayStat();
  const env = readJSON(path.join(DATA_DIR, INTRADAY_FILE), null);
  const rows = env?.data?.metrics;
  if (!st || !Array.isArray(rows) || rows.length === 0) {
    return {
      available: false,
      note: 'No intraday window yet. It appears when the iOS app (1.4 or later) runs an HOURLY automation, for example "Vitals (Intraday)" on the Schedule tab, with iCloud or a folder destination on. Daily data is unaffected: use get_health_metrics and the other tools for that.',
    };
  }
  let metrics = rows
    .filter((m) => m && typeof m.name === 'string')
    .map((m) => {
      const points = (Array.isArray(m.data) ? m.data : []).map(({ date, qty, ...rest }) => ({
        t: typeof date === 'string' ? date : null,
        v: qty ?? null,
        ...rest,
      }));
      return {
        name: m.name,
        unit: m.units || m.unit || '',
        points,
        latest: points.length ? points[points.length - 1] : null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  if (metric) {
    const hit = metrics.filter((m) => m.name === metric);
    if (!hit.length) {
      return {
        available: true,
        metric,
        found: false,
        note: `"${metric}" is not in the current intraday window: the window only holds what the hourly automation exports. Present: ${metrics.map((m) => m.name).join(', ') || 'none'}.`,
      };
    }
    metrics = hit;
  }
  return {
    available: true,
    file: INTRADAY_FILE,
    lastWrite: new Date(st.mtimeMs).toISOString(),
    replacedEachRun: true,
    metrics,
  };
}

export async function listMetrics() {
  // Locked returns {} from loadMetrics, so without this the tool answered {metrics: []} with
  // isError:false — telling an agent the user simply has no health data. get_mcp_status already
  // reports the lock correctly, which made the inconsistency worse.
  assertUnlocked();
  const metrics = await loadMetrics();
  const list = Object.entries(metrics).map(([name, m]) => ({
    name,
    unit: m.unit || '',
    cumulative: !!m.cumulative,
    days: m.daily?.length || 0,
    firstDate: m.daily?.[0]?.d || null,
    lastDate: m.daily?.[m.daily.length - 1]?.d || null,
    latest: m.daily?.[m.daily.length - 1]?.v ?? null,
  }));
  // The app's own estimates, while health-scores.json exists (ask get_health_metrics by these names).
  const scores = loadScoresFile();
  if (scores) {
    const days = scores.days.filter((d) => d && typeof d.d === 'string').sort((a, b) => a.d.localeCompare(b.d));
    for (const kind of Object.keys(SCORE_METRICS)) {
      if (metrics[kind]) continue;
      list.push({
        name: kind,
        unit: kind === 'readiness' ? 'score' : 'load',
        cumulative: false,
        days: days.length,
        firstDate: days[0]?.d ?? null,
        lastDate: days.at(-1)?.d ?? null,
        latest: days.length ? scorePoint(kind, days.at(-1)).v : null,
        source: SCORES_FILE,
        estimate: true,
      });
    }
  }
  return list.sort((a, b) => a.name.localeCompare(b.name));
}

const AGGREGATIONS = new Set(['sum', 'avg', 'min', 'max', 'latest']);

// ---- Individual readings (health-readings.json, contract 10.4) ----
const READINGS_FILE = 'health-readings.json';
const BP_READING_METRICS = new Set(['blood_pressure_systolic', 'blood_pressure_diastolic']);
// A reading serializes to ~110 characters and every answer goes out twice (text + structured), so
// 150 of them is ~33k on the wire beside a year of daily points: well inside the 100k default.
const READINGS_CAP = 150;

/** `readings` for the days in `points` (already range- and filter-limited), newest kept when over
 *  the cap. {} when the file is absent or holds no reading on those days. At a rolled-up
 *  granularity only a pointer is returned: readings belong next to the day they were taken. */
function bpReadings(points, gran) {
  if (DEMO) return {};
  const raw = readJSONCached(path.join(DATA_DIR, READINGS_FILE), null);
  const list = raw && Array.isArray(raw.bloodPressure) ? raw.bloodPressure : null;
  if (!list) return {};
  const days = new Set(points.map((p) => p.d));
  const hits = list
    .filter((r) => r && typeof r.t === 'string' && days.has(typeof r.day === 'string' ? r.day : r.t.slice(0, 10)))
    .sort((a, b) => (Date.parse(a.t) || 0) - (Date.parse(b.t) || 0));
  if (!hits.length) return {};
  if (gran !== 'day') {
    return { readingsNote: `${hits.length} individual blood pressure reading(s) fall in this range. They are attached at day granularity: pass granularity:"day" with a narrower range to see them.` };
  }
  const kept = hits.slice(-READINGS_CAP);
  return {
    readings: kept.map((r) => ({
      t: r.t, systolic: r.systolic ?? null, diastolic: r.diastolic ?? null,
      source: r.source ?? null, manual: r.manual === true,
    })),
    ...(hits.length > kept.length && {
      readingsOmitted: hits.length - kept.length,
      readingsNote: `${hits.length} readings in range; the ${kept.length} most recent are listed and ${hits.length - kept.length} older ones are omitted. Narrow start/end to see them.`,
    }),
  };
}

// ---- The app's own estimates (health-scores.json, contract section 18) ----
// Readiness and training load as the iOS app works them out, one record per day, opt-in in the app.
// Exposed through get_health_metrics as two named series, `readiness` and `training_load`, so the
// tool count stays what it is; list_metrics lists them while the file exists.
export const SCORES_FILE = 'health-scores.json';
export const SCORE_METRICS = { readiness: 'readiness', training_load: 'training_load' };
const SCORE_ALIASES = { readiness: 'readiness', readiness_estimate: 'readiness', training_load: 'training_load', trainingload: 'training_load', load: 'training_load' };
const SCORES_NOTE = "The MetricBridge app's own daily estimates, worked out on the iPhone exactly as its cards show them, against this person's own baseline: estimates, not a diagnosis or medical advice. Readiness 50 means at their usual, not 50% recovered. The acute:chronic load ratio describes training against their own usual and is not an injury predictor. Load is in AU (effort 1 to 10 x minutes), not TSS; the rolling 7 vs 28-day numbers are the app's published method, and atl/ctl/tsb (exponentially weighted, tau 7 and 42 days, over the same loads) are an industry convention the app does not show, settled only when ewmaReady is true. Each day lists the inputs used and the inputs missing, with the reason. Method: https://healthexport.dev/methods/";
const SCORES_DAYS_CAP = 31;

export function loadScoresFile() {
  if (DEMO) return null;
  const raw = readJSONCached(path.join(DATA_DIR, SCORES_FILE), null);
  return raw && typeof raw === 'object' && Array.isArray(raw.days) ? raw : null;
}

/** The canonical score series a metric name asks for, or null when it names something else. */
export function scoreMetricName(name) {
  if (typeof name !== 'string') return null;
  const key = name.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return Object.hasOwn(SCORE_ALIASES, key) ? SCORE_ALIASES[key] : null;
}

const scorePoint = (kind, day) => {
  if (kind === 'readiness') {
    const r = day.readiness || {};
    return { d: day.d, v: r.status === 'estimate' && Number.isFinite(r.value) ? r.value : null,
             status: r.status ?? null, ...(r.confidence && { confidence: r.confidence }) };
  }
  const l = day.trainingLoad || {};
  return { d: day.d, v: Number.isFinite(l.acute) ? l.acute : null, chronic: l.chronic ?? null,
           ratio: l.ratio ?? null, status: l.status ?? null, ...(l.band && { band: l.band }),
           // The exponentially weighted convention over the same loads (CTL/ATL/TSB), when the app sent it.
           ...(l.ewma && { atl: l.ewma.atl ?? null, ctl: l.ewma.ctl ?? null, tsb: l.ewma.tsb ?? null, ewmaReady: l.ewma.ready === true }) };
};

/** One score series for get_health_metrics, or available:false naming the switch. */
function scoresAnswer(kind, { start, end, aggregation }) {
  const file = loadScoresFile();
  if (!file) {
    return { [kind]: { available: false, file: SCORES_FILE,
      reason: `${kind} comes from ${SCORES_FILE}, which this export does not have. It appears when the user switches on "Readiness and training load" in the MetricBridge iOS app (on the Training screen, or Settings > Also send for the local network); it is off by default. The raw inputs (heart_rate_variability, resting_heart_rate, sleep_analysis, respiratory_rate, workouts) are still here.` } };
  }
  const all = file.days.filter((d) => d && typeof d.d === 'string').sort((a, b) => a.d.localeCompare(b.d));
  const days = all.filter((d) => inRange(d.d, start, end));
  const points = days.map((d) => scorePoint(kind, d));
  const values = points.map((p) => p.v).filter((v) => v !== null);
  const how = aggregation && aggregation !== 'sum' ? aggregation : 'avg';
  const key = kind === 'readiness' ? 'readiness' : 'trainingLoad';
  const detail = days.slice(-SCORES_DAYS_CAP).map((d) => ({ d: d.d, ...d[key] }));
  return { [kind]: {
    available: true,
    source: SCORES_FILE,
    estimate: true,
    unit: kind === 'readiness' ? 'score (0 to 100, 50 = your usual)' : 'load (effort 1 to 10 x minutes), mean per day over the last 7 days',
    formula: file.formulas?.[key] ?? null,
    version: file.version ?? null,
    writtenAt: file.writtenAt ?? null,
    granularity: 'day',
    points,
    aggregate: values.length ? aggregate(values, how, false) : null,
    aggregation: how,
    ...(aggregation === 'sum' && { aggregationAdjusted: 'A daily estimate is not summed; the mean was returned instead.' }),
    pointsInRange: points.length,
    days: detail,
    ...(days.length > detail.length && { daysNote: `${days.length} days in range; the full record (inputs, missing inputs, zones) is listed for the ${detail.length} most recent. Narrow start/end for older ones.` }),
    coverage: { firstDate: all[0]?.d ?? null, lastDate: all.at(-1)?.d ?? null, days: all.length },
    note: SCORES_NOTE,
  } };
}

export async function getHealthMetrics({ metric, start, end, aggregation, granularity, limit, filterDays, detail, _excludeDays } = {}) {
  assertUnlocked();
  // The tool schema declares an enum and nothing enforced it, so `aggregation:"median"` fell through
  // to the default branch, returned the MEAN, and echoed "median" back — a wrong number wearing a
  // label the caller chose.
  if (aggregation != null && !AGGREGATIONS.has(aggregation)) {
    throw new Error(`aggregation must be one of ${[...AGGREGATIONS].join(', ')} (got "${aggregation}")`);
  }
  start = assertDay(start, 'start');
  end = assertDay(end, 'end');
  if (start && end && start > end) throw new Error(`start (${start}) is after end (${end})`);
  const cap = Math.min(Number(limit) > 0 ? Number(limit) : DEFAULT_LIMIT, MAX_LIMIT);

  // filterDays restricts every metric to the days covered by matching logged events (endDate
  // ranges inclusive, point events their single day); negate inverts to the days NOT covered.
  // An absent events file is an ERROR here, not an empty match: silently matching zero days would
  // read exactly like "no data on shift days", which is the misreading this whole file family
  // exists to prevent.
  let filterSet = null;
  let filterNegate = false;
  if (filterDays != null) {
    if (typeof filterDays !== 'object' || Array.isArray(filterDays)) {
      throw new Error('filterDays must be an object: {eventType?, eventTag?, negate?}');
    }
    filterNegate = !!filterDays.negate;
    filterSet = ev.matchingEventDaySet({ eventType: filterDays.eventType, eventTag: filterDays.eventTag });
    if (filterSet === null) {
      throw new Error('filterDays needs logged events (health-events.json from the iOS app, or health-events-agent.json from add_event), and neither is present in the data dir. Log events in the iOS app (1.5 or later) and export, log one with add_event, or drop filterDays.');
    }
  }

  const metrics = await loadMetrics();
  // The app's own readiness estimate and training load (health-scores.json), by name only: a bare
  // call stays the cache's metrics. A cache metric of the same name, should one ever exist, wins.
  const score = metric && !metrics[metric] ? scoreMetricName(metric) : null;
  if (score) {
    if (filterSet) throw new Error('filterDays is not supported for readiness and training_load; pass start/end instead.');
    return scoresAnswer(score, { start, end, aggregation });
  }
  let resolvedFrom = null;
  if (metric) ({ name: metric, resolvedFrom } = resolveMetricName(metrics, metric));
  const names = metric ? [metric] : Object.keys(metrics);
  // Asking for every metric at once used to return every point of every metric. On a full history
  // that is tens of MB and blows any client's context window before the agent sees a single number.
  // Multi-metric calls get a proportionally smaller per-metric budget so the whole answer stays
  // readable; `granularity` (not truncation) is what absorbs the difference.
  const perMetric = metric ? cap : Math.max(24, Math.floor(cap / Math.max(1, names.length)));

  const out = {};
  for (const name of names) {
    const m = metrics[name];
    if (!m) continue;
    const all = m.daily || [];
    let points = all.filter((p) => inRange(p.d, start, end));
    if (filterSet) {
      // XOR keeps the two branches one expression: in the set when negate is false, out of it when
      // negate is true. The unfiltered count is reported alongside so a shrunken series is visible.
      points = points.filter((p) => filterSet.has(p.d) !== filterNegate);
    }
    let excludedDays = 0;
    if (_excludeDays) {
      const before = points.length;
      points = points.filter((p) => !_excludeDays.has(p.d));
      excludedDays = before - points.length;
    }
    const gran = resolveGranularity(points.length, granularity, perMetric);
    const rolled = rollUp(points, gran, !!m.cumulative, detail === true);
    // Per-day metadata from a live source (Garmin) is opt-in: a year of it would overflow the answer
    // budget, so a plain call says how many days carry it and `detail: true` returns it.
    const metaDays = gran === 'day' && detail !== true ? points.filter((p) => p.x).length : 0;
    out[name] = {
      ...(resolvedFrom && { resolvedFrom }),
      ...(metaDays > 0 && { metaAvailable: metaDays, metaNote: 'Pass detail:true (with a narrower range) for each day\'s metadata: statuses, qualifiers, sleep window, every weigh-in.' }),
      ...(_excludeDays && { excludedDays }),
      unit: m.unit || '',
      cumulative: !!m.cumulative,
      granularity: gran,
      points: rolled,
      // The aggregate is always computed over the FULL filtered range, never over the rolled-up
      // points, so rolling up can never change the answer to "what was my total".
      aggregate: aggregate(points.map((p) => p.v), aggregation, m.cumulative),
      ...readingExtreme(points, aggregation, m.cumulative),
      // Report what was ACTUALLY computed, not what was asked for.
      aggregation: aggregationWasAdjusted(aggregation, m.cumulative)
        ? 'avg' : (aggregation || (m.cumulative ? 'sum' : 'avg')),
      ...(aggregationWasAdjusted(aggregation, m.cumulative) && {
        aggregationAdjusted: `"${name}" is not a cumulative metric, so summing it would add values on the wrong axis (365 daily resting heart rates total ~22,000 bpm). The mean was returned instead.`,
      }),
      pointsInRange: points.length,
      ...(missingOf(points) && {
        valueDays: points.length - missingOf(points),
        missingValueDays: missingOf(points),
        missingValueNote: `${missingOf(points)} day(s) in range carry no value (v: null, for example the watch was not worn). They are left out of the aggregate and of every bucket, never counted as 0.`,
      }),
      coverage: coverageOf(m),
    };
    const rc = recomputeOf(name, points, start || all[0]?.d, end || all[all.length - 1]?.d, start);
    if (rc) out[name].recompute = rc;
    if (gran !== 'day') {
      out[name].note = `${points.length} daily values rolled up to ${gran}. Narrow start/end, or pass granularity:"day" with a smaller range, for day-level detail.`;
    }
    // Individual blood pressure readings (contract 10.4), single-metric day answers only: the
    // daily mean hides the reading a clinician asks about. Absent file, nothing added.
    if (metric && BP_READING_METRICS.has(name)) Object.assign(out[name], bpReadings(points, gran));
  }

  // Segment honesty (contract section 8), single-metric calls only: when point events sit inside
  // the analyzed window, say so IN the answer. An average across a boundary can be a number that
  // was true on no actual day, and nothing about the mean itself reveals that.
  if (metric && out[metric]) {
    const daily = metrics[metric].daily || [];
    const winStart = start || daily[0]?.d;
    const winEnd = end || daily[daily.length - 1]?.d;
    const bounds = ev.boundariesIn(winStart, winEnd);
    if (bounds && bounds.length) {
      out[metric].segmentBoundaries = bounds;
      out[metric].segmentNote = ev.SEGMENT_NOTE(bounds.length);
    }
  }

  // How many days the event filter actually matched is part of the answer: "0 recorded points on
  // shift days" and "there were no shift days" are different findings.
  if (filterSet) {
    out.filterDays = {
      ...(filterDays.eventType && { eventType: filterDays.eventType }),
      ...(filterDays.eventTag && { eventTag: filterDays.eventTag }),
      negate: filterNegate,
      matchedEventDays: filterSet.size,
      note: filterNegate
        ? `Matching events cover ${filterSet.size} day(s); negate:true keeps only days OUTSIDE that set. Each metric's pointsInRange counts recorded days after the filter.`
        : `Matching events cover ${filterSet.size} day(s); only those days are included. Each metric's pointsInRange counts recorded days after the filter.`,
    };
  }
  return out;
}

export async function getTrends({ metric, window = 7, excludeTravelDays } = {}) {
  if (!metric) throw new Error('metric is required');
  assertUnlocked();
  // Floor FIRST, then validate. `window: 0.5` passed `> 0` and floored to 0, producing an empty
  // result with no error — an agent asking for half a day was told, in effect, that there is no
  // data. A window is a whole number of days or it is not a window.
  if (!Number.isFinite(Number(window))) throw new Error(`window must be a number of days (got ${window})`);
  window = Math.floor(Number(window));
  if (!(window >= 1)) throw new Error(`window must be at least 1 whole day (got ${arguments[0].window})`);
  const metrics = await loadMetrics();
  let resolvedFrom;
  ({ name: metric, resolvedFrom } = resolveMetricName(metrics, metric));
  const m = metrics[metric];
  let daily = (m.daily || []).slice();
  // excludeTravelDays drops the days a timezone change landed on (health-days.json): those days
  // were not 24 hours long, so their totals are shortened or stretched by the clock itself, not by
  // the person. Dropped BEFORE windowing so the anchor day cannot itself be a travel day. An
  // absent log is reported, not treated as "no travel": the file only exists on app 1.5+.
  let travel = null, travelUnavailableNote = null;
  const preTravel = daily;
  if (excludeTravelDays) {
    travel = ev.travelDaySet();
    if (travel === null) {
      travelUnavailableNote = 'excludeTravelDays was requested but health-days.json is not present, so no timezone change log exists and no days were excluded. The log is written by iOS app 1.5 or later.';
    } else {
      daily = daily.filter((p) => !travel.has(p.d));
    }
  }
  // Windows are CALENDAR days, not "the last N recorded points". Slicing by count meant a 7-day
  // window on a sparse metric — body mass, VO2 max, anything logged weekly — silently spanned two
  // months, and the comparison was then between two arbitrary and unequal stretches of time
  // labelled "7 days". Anchored to the newest recorded day rather than today, so a metric that
  // stopped updating a month ago still compares its own last two windows instead of two empty ones.
  const dayMs = 86400000;
  const anchor = daily.length ? Date.parse(daily[daily.length - 1].d) : NaN;
  const recentFrom = anchor - (window - 1) * dayMs;
  const priorFrom  = anchor - (window * 2 - 1) * dayMs;
  const inSpan = (p, from, to) => {
    const t = Date.parse(p.d);
    return Number.isFinite(t) && t >= from && t <= to;
  };
  // Days without a value (v: null) are skipped, never averaged or summed as 0, and counted apart.
  const recentAll = Number.isFinite(anchor) ? daily.filter((p) => inSpan(p, recentFrom, anchor)) : [];
  const priorAll = Number.isFinite(anchor) ? daily.filter((p) => inSpan(p, priorFrom, recentFrom - dayMs)) : [];
  const recent = recentAll.map((p) => p.v).filter(isValue);
  const prior = priorAll.map((p) => p.v).filter(isValue);
  const missingValueDays = (recentAll.length - recent.length) + (priorAll.length - prior.length);
  // NORMALISE BY THE NUMBER OF POINTS ACTUALLY IN EACH SIDE. `slice(-window*2, -window)` clamps
  // silently, so a series shorter than 2*window gave a prior side with fewer points than recent —
  // and for a cumulative metric both sides are SUMMED, so ten identical 10,000-step days with
  // window: 7 returned changePercent: +133.3, direction: "up" for a perfectly flat series. The only
  // hint was windowSatisfied: false, which an agent reading `direction` never sees.
  //
  // Comparing per-day rates makes unequal sides honest: a sum over 7 days against a sum over 3 is
  // meaningless, but 10,000/day against 10,000/day is exactly right.
  const agg = (vs) => aggregate(vs, m.cumulative ? 'sum' : 'avg', m.cumulative);
  const rate = (vs) => {
    const a = agg(vs);
    if (a == null || vs.length === 0) return null;
    return m.cumulative ? a / vs.length : a;   // discrete metrics are already per-day means
  };
  const r = agg(recent), p = agg(prior);
  const rRate = rate(recent), pRate = rate(prior);
  const changePct = (rRate != null && pRate != null && pRate !== 0)
    ? round(((rRate - pRate) / Math.abs(pRate)) * 100) : null;
  // Travel days actually dropped INSIDE the compared span. Counting drops across the whole
  // history would report exclusions that never touched this comparison.
  const travelDropped = travel && Number.isFinite(anchor)
    ? preTravel.filter((p2) => travel.has(p2.d) && inSpan(p2, priorFrom, anchor)).length
    : 0;
  // Segment honesty: point events inside the compared span. A trend across a medication start is
  // two regimes averaged into one slope.
  const spanStart = Number.isFinite(anchor) ? new Date(priorFrom).toISOString().slice(0, 10) : null;
  const spanEnd = daily.length ? daily[daily.length - 1].d : null;
  const bounds = spanStart && spanEnd ? ev.boundariesIn(spanStart, spanEnd) : null;
  // Rebuilt days inside the compared span: a trend whose prior window was just rebuilt from late
  // samples is a different finding from one computed over settled days.
  const trendRc = Number.isFinite(anchor)
    ? recomputeOf(metric, daily.filter((p2) => inSpan(p2, priorFrom, anchor)), spanStart, spanEnd)
    : null;
  return {
    ...(resolvedFrom && { resolvedFrom }),
    ...(trendRc && { recompute: trendRc }),
    ...(bounds && bounds.length && {
      segmentBoundaries: bounds,
      segmentNote: ev.SEGMENT_NOTE(bounds.length),
    }),
    ...(excludeTravelDays && {
      travelDaysExcluded: travelUnavailableNote ? 0 : travelDropped,
      travelNote: travelUnavailableNote
        ?? `${travelDropped} recorded day(s) inside the compared windows were dropped because a timezone change landed on them (those days were not 24 hours long), per health-days.json.`,
    }),
    metric, unit: m.unit || '', window,
    recent: r, prior: p,
    // Point counts are part of the answer: without them a caller cannot tell a real change from an
    // artefact of one side being shorter.
    recentDays: recent.length, priorDays: prior.length,
    ...(missingValueDays && {
      missingValueDays,
      missingValueNote: `${missingValueDays} day(s) in the compared windows carry no value (v: null, for example the watch was not worn); they were left out, never counted as 0.`,
    }),
    change: (r != null && p != null && recent.length === prior.length) ? round(r - p) : null,
    changePercent: changePct,
    direction: changePct == null
      ? (r != null && p === 0 ? (r > 0 ? 'up' : 'flat') : 'unknown')   // rose from a 0 baseline
      : changePct > 1 ? 'up' : changePct < -1 ? 'down' : 'flat',
    recentRange: Number.isFinite(anchor)
      ? { from: new Date(recentFrom).toISOString().slice(0, 10), to: daily[daily.length - 1]?.d }
      : { from: undefined, to: undefined },
    // An agent asking for a 90-day trend against 12 days of data was previously given a confident
    // answer with no hint that the window was not met. Both numbers are now explicit.
    daysAvailable: daily.length,
    // The SPAN must be satisfied, not merely non-empty on both sides. A previous revision of this
    // relaxed it to `recent.length > 0 && prior.length > 0`, which made a 365-day window against
    // 400 days of history report satisfied while comparing 365 days to 35 — and the tool
    // description tells agents that false means insufficient history.
    windowSatisfied: Number.isFinite(anchor)
      && Date.parse(daily[0].d) <= priorFrom
      && recent.length > 0 && prior.length > 0,
    ...(recent.length !== prior.length && {
      note: `Windows are unequal (${recent.length} vs ${prior.length} recorded days). changePercent compares per-day rates; the raw change is omitted because the totals cover different spans.`,
    }),
    coverage: coverageOf(m),
  };
}

export async function comparePeriods({ metric, periodA, periodB, anchor, excludeTravelDays } = {}) {
  if (!metric) throw new Error('metric is required');
  assertUnlocked();   // before anchor resolution: the events file is behind the same gate
  // anchor derives BOTH periods from a logged event: [date-days, date-1] vs [date+1, date+days],
  // the event day itself excluded from both sides (it belongs to neither regime; on a medication
  // start day the person lived under both). Passing explicit periods AND an anchor is a
  // contradiction we refuse rather than silently picking a winner.
  let anchorInfo = null;
  if (anchor != null) {
    if (periodA || periodB) throw new Error('pass either periodA/periodB or anchor {eventId, days}, not both: anchor derives both periods from the event date.');
    if (typeof anchor !== 'object' || !anchor.eventId) throw new Error('anchor must be {eventId, days}. Get event ids from list_events.');
    const days = Math.floor(Number(anchor.days));
    if (!Number.isFinite(days) || days < 1) {
      throw new Error(`anchor.days must be a whole number of days, at least 1 (got ${JSON.stringify(anchor.days)})`);
    }
    const found = ev.findEvent(String(anchor.eventId));
    if (!found.available) {
      throw new Error('anchor needs logged events (health-events.json from the iOS app, or health-events-agent.json from add_event), and neither is present in the data dir. Log the event in the iOS app (1.5 or later) and export, or log it with add_event, first.');
    }
    if (!found.event) {
      throw new Error(`unknown eventId "${anchor.eventId}". Use list_events to see logged events and their ids.`);
    }
    const e = found.event;
    periodA = { start: ev.addDays(e.date, -days), end: ev.addDays(e.date, -1) };
    periodB = { start: ev.addDays(e.date, 1), end: ev.addDays(e.date, days) };
    anchorInfo = {
      eventId: e.id, date: e.date, ...(e.endDate && { endDate: e.endDate }),
      type: e.type ?? null, title: e.title ?? null, source: e.source, days,
      note: `periodA is the ${days} day(s) before the event, periodB the ${days} day(s) after. The event day itself (${e.date}) is excluded from both sides.`,
    };
  }
  if (!periodA || !periodB) throw new Error('metric plus either periodA {start,end} and periodB {start,end}, or anchor {eventId, days}, required');
  // Both bounds of both periods, explicitly. The old guard checked only truthiness, so `{}` or a
  // bare "2026-01" passed, start/end came out undefined, `inRange` then matched the ENTIRE history
  // for both sides, and the tool returned change: 0, changePercent: 0 with isError:false — an
  // agent cannot tell that from a genuine no-change result.
  for (const [label, p] of [['periodA', periodA], ['periodB', periodB]]) {
    if (typeof p !== 'object' || !p.start || !p.end) {
      throw new Error(`${label} must be an object with both start and end as YYYY-MM-DD dates`);
    }
  }
  // Same travel-day rule as get_trends: drop the days a timezone change landed on, and say how
  // many were dropped from EACH side, because an exclusion that hit only one period is itself a
  // finding the caller needs to see.
  let travel = null, travelUnavailableNote = null;
  if (excludeTravelDays) {
    travel = ev.travelDaySet();
    if (travel === null) {
      travelUnavailableNote = 'excludeTravelDays was requested but health-days.json is not present, so no timezone change log exists and no days were excluded. The log is written by iOS app 1.5 or later.';
    }
  }
  const exOpt = travel ? { _excludeDays: travel } : {};
  let resolvedFrom;
  ({ name: metric, resolvedFrom } = resolveMetricName(await loadMetrics(), metric));
  const a = await getHealthMetrics({ metric, start: periodA.start, end: periodA.end, ...exOpt });
  const b = await getHealthMetrics({ metric, start: periodB.start, end: periodB.end, ...exOpt });
  const av = a[metric]?.aggregate, bv = b[metric]?.aggregate;
  // Per-day rates divide by the days that carry a value: an unworn day (v: null) is not a 0 day.
  const na = a[metric]?.valueDays ?? a[metric]?.pointsInRange ?? 0, nb = b[metric]?.valueDays ?? b[metric]?.pointsInRange ?? 0;
  // Span lengths ride along: comparing a 31-day month against a 28-day one is a legitimate thing to
  // ask for and an illegitimate thing to do silently, especially for a cumulative metric.
  const spanDays = (p) => Math.round((Date.parse(p.end) - Date.parse(p.start)) / 86400000) + 1;
  const daysA = spanDays(periodA), daysB = spanDays(periodB);
  // Per-day RATES, matching get_trends, WeeklyBrief and AskEngine. Summing both sides made two
  // periods with different amounts of DATA look different even when the daily figures were
  // identical: a 31-day span missing three days read as a 10% decline. `comparable` used to test
  // span equality, which does not imply the totals are comparable — a gap inside an equal span is
  // exactly the case it missed.
  const cumulative = a[metric]?.cumulative ?? false;
  const rate = (v, n) => (v == null || n === 0) ? null : (cumulative ? v / n : v);
  const ra = rate(av, na), rb = rate(bv, nb);
  const changePct = (ra != null && rb != null && rb !== 0) ? round(((ra - rb) / Math.abs(rb)) * 100) : null;
  // Segment honesty across BOTH periods, deduplicated: a boundary inside either side means at
  // least one of the two aggregates mixes regimes. When the periods came from an anchor the
  // anchoring event itself can never appear here (its day is excluded from both sides).
  const seen = new Set();
  const bounds = [...(ev.boundariesIn(periodA.start, periodA.end) || []), ...(ev.boundariesIn(periodB.start, periodB.end) || [])]
    .filter((x) => { const k = `${x.date}|${x.type}|${x.title}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((x, y) => x.date.localeCompare(y.date));
  const travelA = a[metric]?.excludedDays ?? 0, travelB = b[metric]?.excludedDays ?? 0;
  return {
    ...(resolvedFrom && { resolvedFrom }),
    metric, unit: a[metric]?.unit || '',
    // Per side, so an agent can see WHICH period contains rebuilt (or un-rebuilt) days.
    ...((a[metric]?.recompute || b[metric]?.recompute) && {
      recompute: {
        ...(a[metric]?.recompute && { periodA: a[metric].recompute }),
        ...(b[metric]?.recompute && { periodB: b[metric].recompute }),
      },
    }),
    ...(anchorInfo && { anchor: anchorInfo }),
    ...(bounds.length && {
      segmentBoundaries: bounds,
      segmentNote: ev.SEGMENT_NOTE(bounds.length),
    }),
    ...(excludeTravelDays && {
      travelDaysExcluded: { periodA: travelA, periodB: travelB },
      travelNote: travelUnavailableNote
        ?? `Days on which a timezone change landed (not 24 hours long, per health-days.json) were dropped: ${travelA} from periodA, ${travelB} from periodB.`,
    }),
    // When coverage is UNEQUAL the reported value is the per-day rate, not the total — matching
    // `AskEngine.comparePeriods`, which switches to a daily average for exactly this case and says
    // so in its label. Reporting one side's total against the other's is the arithmetic that made a
    // 31-day span missing three days look like a 10% decline.
    periodA: { ...periodA, value: (na === nb ? av : ra), days: daysA, pointsInRange: na },
    periodB: { ...periodB, value: (na === nb ? bv : rb), days: daysB, pointsInRange: nb },
    // A non-cumulative metric's value is a MEAN whatever the coverage, so calling it a "total"
    // when the two spans happened to match was simply wrong for every such metric.
    valueBasis: !cumulative ? 'per-day average' : (na === nb ? 'total' : 'per-day average'),
    // The delta is stated on the SAME basis as the values above: totals when coverage matches,
    // per-day rates when it does not. Omitting it entirely was the more conservative choice and the
    // less useful one — "no difference in daily average" is a real answer, and it is what
    // AskEngine.comparePeriods has always given. What must never happen is a total minus a total
    // across different amounts of data.
    change: na === nb
      ? ((av != null && bv != null) ? round(av - bv) : null)      // same coverage ⇒ totals
      : ((ra != null && rb != null) ? round(ra - rb) : null),     // otherwise per-day, as above
    changePercent: changePct,
    comparable: daysA === daysB && na === nb,
    ...((daysA !== daysB || na !== nb) && {
      note: `Periods cover ${daysA} vs ${daysB} days and contain ${na} vs ${nb} recorded days. changePercent and change are both stated as PER-DAY rates, because the totals cover different amounts of data and are not comparable.`,
    }),
  };
}

export async function getStructuredExport({ metrics: names, start, end, granularity, limit, cursor } = {}) {
  assertUnlocked();
  start = assertDay(start, 'start');
  end = assertDay(end, 'end');
  if (start && end && start > end) throw new Error(`start (${start}) is after end (${end})`);
  const all = await loadMetrics();
  // Unknown names are an ERROR here too. `.filter((n) => all[n])` dropped them silently, so an
  // agent that asked for three metrics and got two had no way to tell which was missing — or that
  // anything had been dropped. `get_health_metrics` has always thrown for the same mistake.
  // Aliases resolve to their canonical name first (an exact name is untouched); two spellings of the
  // same metric collapse to one entry rather than being served twice.
  if (names != null && !Array.isArray(names)) throw new Error('metrics must be an array of metric names');
  const resolutions = [];
  if (names && names.length) {
    const unknown = [];
    const resolved = [];
    for (const n of names) {
      if (all[n]) { resolved.push(n); continue; }
      const r = norm.resolvePresent(all, n);
      if (r.name) { resolved.push(r.name); resolutions.push(r.resolved); }
      else unknown.push(r.reason ? `"${n}" (${r.reason})` : `"${n}"`);
    }
    if (unknown.length) {
      throw new Error(`unknown metric${unknown.length > 1 ? 's' : ''} ` +
        `${unknown.join(', ')}. Use list_metrics to see available names, or resolve_metric to look a name up.`);
    }
    names = [...new Set(resolved)];
  }
  const pick = (names && names.length ? names : Object.keys(all)).filter((n) => all[n]).sort();
  const cap = Math.min(Number(limit) > 0 ? Number(limit) : DEFAULT_LIMIT, MAX_LIMIT);

  // MCP paginates resources/list and tools/list at the protocol level, but NOT tools/call. The
  // 2026-07-28 spec's "Stateful Tools" section blesses the alternative used here: a server-minted
  // opaque cursor returned in the result and handed back as an ordinary argument. The cursor is a
  // metric name, so it stays valid even if the cache is rewritten between calls.
  // An unrecognised cursor must be an ERROR, not a silent restart. `indexOf` returns -1 for a
  // cursor whose metric is no longer in `pick` — because the caller narrowed `metrics` between
  // pages, or the cache was rewritten without it — and `Math.max(0, -1)` turned that into "start
  // from the beginning", so an agent paginating in a loop re-served page 1 forever and could never
  // finish. Failing loudly lets it restart deliberately instead of spinning.
  // Resume at the first metric AT OR AFTER the cursor, rather than requiring an exact hit.
  //
  // `indexOf` alone re-served page one for an unrecognised cursor (`-1` → `Math.max(0,-1)` → 0), so
  // an agent paginating in a loop could never finish. But rejecting an unrecognised cursor outright
  // has the opposite failure: `pick` is sorted, and the app syncing a new metric mid-pagination
  // inserts a name before the cursor — with a strict match the pages after it are fine, and the
  // newly inserted metric is skipped forever while the caller believes it received the full
  // catalogue. A successor search terminates in both cases and skips nothing.
  let startIdx = 0;
  if (cursor) {
    const c = String(cursor);
    const found = pick.findIndex((n) => n >= c);
    startIdx = found < 0 ? pick.length : found;   // cursor past the end ⇒ an empty final page
  }

  // Resolve granularity against each metric's SHARE of the budget, not the whole of it. Against the
  // whole budget a decade of daily data rolls up to ~120 monthly points per metric, so only three
  // metrics fit a page and a caller wanting the full catalogue needs ~60 round trips. Sharing the
  // budget makes `auto` pick a coarser bucket when many metrics are in play, which is what the
  // caller wanted: a broad, shallow answer rather than a deep one on three arbitrary metrics.
  const remaining = Math.max(1, pick.length - startIdx);
  const share = names && names.length ? cap : Math.max(12, Math.floor(cap / Math.min(remaining, 24)));

  const data = {};
  let used = 0, i = startIdx;
  for (; i < pick.length; i++) {
    const name = pick[i];
    const m = all[name];
    const points = (m.daily || []).filter((p) => inRange(p.d, start, end));
    const gran = resolveGranularity(points.length, granularity, share);
    const rolled = rollUp(points, gran, !!m.cumulative);
    // Stop BEFORE exceeding the budget, so a page is never half a metric.
    if (used > 0 && used + rolled.length > cap) break;
    const rc = recomputeOf(name, points, start || m.daily?.[0]?.d, end || m.daily?.[m.daily.length - 1]?.d, start);
    data[name] = {
      unit: m.unit || '', cumulative: !!m.cumulative, granularity: gran,
      // `r` mirrors the cache's own per-day key: present only on days rebuilt after late or
      // deleted samples (rolled-up buckets carry a count instead).
      daily: rolled.map((p) => ({
        d: p.date, v: p.value,
        ...(p.recomputed_at && { r: p.recomputed_at }),
        ...(p.backfilled_days && { backfilled_days: p.backfilled_days }),
        ...(p.missing_days && { missing_days: p.missing_days }),
        // Source attribution rides along as the cache has it (day) or rolled up (buckets).
        ...(p.src && { src: p.src }),
        ...(p.src_days && { src_days: p.src_days }),
        ...(p.by && { by: p.by }),
        ...(p.by_days && { by_days: p.by_days }),
        ...(p.lo != null && { lo: p.lo }),
        ...(p.hi != null && { hi: p.hi }),
        ...(typeof p.stale === 'boolean' && { stale: p.stale }),
        ...(p.asOf && { asOf: p.asOf }),
      })),
      pointsInRange: points.length,
      coverage: coverageOf(m),
      ...(rc && { recompute: rc }),
    };
    used += rolled.length;
  }

  const nextCursor = i < pick.length ? pick[i] : null;
  return {
    generatedAt: new Date().toISOString(),
    range: { start: start || null, end: end || null },
    metrics: data,
    returnedMetrics: Object.keys(data).length,
    totalMetrics: pick.length,
    ...(resolutions.length && { resolvedFrom: resolutions }),
    nextCursor,
    note: nextCursor
      ? `Returned ${Object.keys(data).length} of ${pick.length} metrics. Call again with cursor:"${nextCursor}" for the next page.`
      : undefined,
  };
}

// ---- Workouts query --------------------------------------------------------
const WORKOUTS_FILE = '.health-workouts-cache.json';
const WORKOUTS_DEFAULT_LIMIT = 50;
const WORKOUTS_MAX_LIMIT = 200;

// Sort key and cursor: (start instant, id). The id rides along because two workouts can share a
// start (paused-and-resumed sessions export that way), and a cursor that is only a timestamp
// would re-serve or skip one of the pair depending on tie order. Same successor-search contract
// as get_structured_export: the cursor stays valid across a cache rewrite, and a cursor past the
// end yields an empty final page instead of a silent restart from page one.
const workoutKey = (w) => `${String(w.start ?? '')}#${String(w.id ?? '')}`;

const hasDetail = (w) => !!w.garmin || (Array.isArray(w.alsoRecordedBy) && w.alsoRecordedBy.some((x) => x.garmin));
function stripDetail(w) {
  if (!hasDetail(w)) return w;
  const { garmin: _g, ...rest } = w;
  if (Array.isArray(rest.alsoRecordedBy)) rest.alsoRecordedBy = rest.alsoRecordedBy.map(({ garmin: _x, ...c }) => c);
  return rest;
}
/** YYYY-MM-DD of instant `ms` in IANA zone `tz` (undefined = this machine's zone), or null. */
function dayInZone(ms, tz) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms));
    const get = (t) => parts.find((x) => x.type === t)?.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch { return null; }   // an unknown zone name throws RangeError
}

/** The calendar day a workout belongs to where it happened: the record's `timeZone` (HealthKit's
 *  HKMetadataKeyTimeZone, written by the app), else the offset `start` carries (a `+01:00` start is
 *  already local), else, for a UTC `Z` start with no zone, the time zone of the machine running
 *  this server. */
export function workoutLocalDay(w) {
  const s = String(w?.start ?? '');
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return s.slice(0, 10);
  if (typeof w.timeZone === 'string' && w.timeZone) {
    const d = dayInZone(ms, w.timeZone);
    if (d) return d;
  }
  if (/[+-]\d{2}:?\d{2}$/.test(s)) return s.slice(0, 10);
  return dayInZone(ms, undefined) ?? s.slice(0, 10);
}

export async function getWorkouts({ activityType, start, end, limit, cursor, detail } = {}) {
  assertUnlocked();
  start = assertDay(start, 'start');
  end = assertDay(end, 'end');
  if (start && end && start > end) throw new Error(`start (${start}) is after end (${end})`);
  if (!DEMO && !fileExists(WORKOUTS_FILE) && !garminHasWorkouts()) {
    return {
      available: false,
      note: `No ${WORKOUTS_FILE} found beside the daily cache. It appears once the iOS app exports workouts. Absence means workouts were not exported, not that none happened.`,
    };
  }
  const rows = (await loadWorkouts()).filter((w) => w && typeof w === 'object');
  let filtered = rows;
  if (activityType != null && activityType !== '') {
    const q = String(activityType).trim();
    const asNum = Number(q);
    // Name or raw HealthKit id: "Running" and 37 select the same workouts. Matching the stored
    // strings case-insensitively means the caller does not have to know which form the cache used.
    filtered = filtered.filter((w) => Number.isFinite(asNum) && q !== ''
      ? Number(w.activityType) === asNum
      : (String(w.name ?? '').toLowerCase() === q.toLowerCase() || String(w.activityType ?? '').toLowerCase() === q.toLowerCase()));
  }
  // The workout's LOCAL calendar day (M3). The app writes UTC `Z` instants, so the first 10
  // characters put a 17:30 run in California on the next day. workoutLocalDay uses the record's own
  // `timeZone`, then an explicit offset in `start`, then this machine's time zone.
  if (start) filtered = filtered.filter((w) => workoutLocalDay(w) >= start);
  if (end) filtered = filtered.filter((w) => workoutLocalDay(w) <= end);

  const sorted = [...filtered].sort((x, y) => {
    const tx = Date.parse(x.start) || 0, ty = Date.parse(y.start) || 0;
    return tx - ty || String(x.id ?? '').localeCompare(String(y.id ?? ''));
  });

  const cap = Math.min(Math.max(1, Math.floor(Number(limit) > 0 ? Number(limit) : WORKOUTS_DEFAULT_LIMIT)), WORKOUTS_MAX_LIMIT);
  let startIdx = 0;
  if (cursor) {
    const c = String(cursor);
    const found = sorted.findIndex((w) => workoutKey(w) >= c);
    startIdx = found < 0 ? sorted.length : found;
  }
  const page = sorted.slice(startIdx, startIdx + cap);
  const nextCursor = sorted[startIdx + cap] ? workoutKey(sorted[startIdx + cap]) : null;

  const byActivityType = {};
  for (const w of sorted) {
    const k = String(w.name ?? w.activityType ?? 'unknown');
    byActivityType[k] = (byActivityType[k] || 0) + 1;
  }
  return {
    available: true,
    summary: { count: sorted.length, byActivityType },
    returned: page.length,
    // Records go out AS-IS. The newer optional keys (avgHeartRate, intervals, running dynamics,
    // hasRoute) exist only in caches written by app 1.5+; an older cache simply lacks them and
    // nothing here fabricates or defaults them.
    // Garmin's full activity detail (zones, power, cadence, splits, sets) is opt-in for the same
    // reason: fifty of them overflow the answer budget. `detail: true` returns it.
    workouts: detail === true ? page : page.map(stripDetail),
    ...(detail !== true && page.some(hasDetail) && { detailAvailable: page.filter(hasDetail).length, detailNote: 'Pass detail:true (with a smaller limit) for Garmin\'s full activity detail on each workout.' }),
    nextCursor,
    ...(nextCursor && {
      note: `Returned ${page.length} of ${sorted.length} matching workouts. Call again with cursor:"${nextCursor}" for the next page.`,
    }),
  };
}

// ---- Canonical naming and units (resolve_metric) ----------------------------

/**
 * Look a metric name up in the canonical naming and unit table: which canonical metric a spelling
 * means, its unit (and how each known unit variant converts into it), whether this export holds it,
 * and, given {value, unit}, that value in the canonical unit. Read-only and never adjusts stored
 * data. The table itself is static, so it answers while pairing is locked; only the "is it in this
 * export" part needs the export, and is reported as unknown (null) when locked.
 */
export async function resolveMetric({ name, value, unit } = {}) {
  if (name == null || String(name).trim() === '') throw new Error('name is required, e.g. "steps", "StepCount" or "Body Weight"');
  if ((value == null) !== (unit == null)) throw new Error('pass value and unit together to convert a value, or neither');
  const requested = String(name);
  const unlocked = pairing().ok;
  const present = unlocked ? await loadMetrics() : null;
  const inExport = (id) => (present ? !!present[id] : null);
  const lockedNote = unlocked ? undefined : 'Pairing is locked, so whether each metric is in this export is unknown (null). The naming and unit table itself does not depend on your data.';
  const sourceMerge = norm.sourceMerge(hasSourceAttribution());
  const sources = sourcesBlock();
  const r = norm.lookup(requested);
  // A name the export holds but the catalog does not (an older or newer app's metric) is still a
  // real metric: report it as present with its stored unit rather than "unknown".
  // The exact stored name always wins, exactly as it does in the data tools.
  if (present && present[requested] && !norm.CANONICAL[requested]) {
    const m = present[requested];
    return {
      requested, resolved: true, metric: requested, matchedBy: 'exact', inCatalog: false,
      unit: m.unit || '', cumulative: !!m.cumulative, inExport: true, coverage: coverageOf(m),
      note: 'This metric is in the export under exactly this name but is not in this server\'s canonical table (the export may come from a newer app or another tool), so no aliases or unit variants are listed for it.'
        + (r.status === 'resolved' ? ` The table maps this spelling to "${r.metric}", which is a separate entry; the data tools use the exact name "${requested}".` : ''),
      sourceMerge,
    };
  }
  if (r.status !== 'resolved') {
    const base = { requested, resolved: false, status: r.status };
    if (r.status === 'ambiguous') {
      return {
        ...base,
        candidates: r.candidates.map((id) => ({ metric: id, title: norm.CANONICAL[id].title, unit: norm.CANONICAL[id].unit, inExport: inExport(id) })),
        note: `"${requested}" names more than one metric. Pick one candidate explicitly; nothing was chosen for you.`,
        ...(lockedNote && { lockedNote }),
      };
    }
    if (r.status === 'not_equivalent') {
      return { ...base, nearest: r.nearest, inExport: inExport(r.nearest), note: r.reason, ...(lockedNote && { lockedNote }) };
    }
    const key = norm.nameKey(requested);
    const suggestions = key.length >= 3
      ? Object.keys(norm.CANONICAL).filter((id) => id.includes(key) || key.includes(id)).slice(0, 8)
      : [];
    return { ...base, ...(suggestions.length && { suggestions }), note: 'No metric in the canonical table matches this name. Call list_metrics to see what this export holds.', ...(lockedNote && { lockedNote }) };
  }
  const row = norm.CANONICAL[r.metric];
  const pct = row.unit === '%';
  const out = {
    requested, resolved: true, metric: row.id,
    matchedBy: requested === row.id ? 'exact' : r.matchedBy,
    title: row.title, healthkitIdentifier: row.hk || null, group: row.group,
    ...(!row.hk && { derived: 'Computed by the iOS app at export time rather than read from one HealthKit type.' }),
    unit: row.unit,
    ...(pct && { unitScale: 'fraction', unitNote: 'Stored as a 0 to 1 fraction (0.97 means 97 percent). Do not multiply by 100 again.' }),
    cumulative: row.cumulative,
    unitVariants: norm.unitVariantsFor(row.id),
    inExport: inExport(row.id),
    ...(present && present[row.id] && { coverage: coverageOf(present[row.id]) }),
    ...(present && present[row.id] && (present[row.id].unit || '') !== row.unit && {
      unitMismatch: `The export stores this metric in "${present[row.id].unit || ''}", not the canonical "${row.unit}". Values are served exactly as stored; nothing was converted.`,
    }),
    ...(row.id === 'heart_rate_variability' && { measureNote: 'SDNN in milliseconds, as Apple Health records it. Not comparable with RMSSD (heart_rate_variability_rmssd).' }),
    ...(row.id === 'heart_rate_variability_rmssd' && { measureNote: 'RMSSD in milliseconds: Apple Health on iOS 27 and later, and Garmin\'s overnight HRV. Not comparable with SDNN (heart_rate_variability); never mix the two in one trend.' }),
    sourceMerge,
    ...(sources && { sources }),
    ...(lockedNote && { lockedNote }),
  };
  if (value != null) out.conversion = { input: { value, unit: String(unit) }, ...norm.convertToCanonical(row.id, value, unit) };
  return out;
}

// ---- Cross-metric correlation ----------------------------------------------

export async function correlateMetrics({ metricA, metricB, lag = 0, start, end } = {}) {
  if (!metricA || !metricB) throw new Error('metricA and metricB are required');
  assertUnlocked();
  start = assertDay(start, 'start');
  end = assertDay(end, 'end');
  if (start && end && start > end) throw new Error(`start (${start}) is after end (${end})`);
  const lagN = Number(lag);
  if (!Number.isInteger(lagN) || lagN < 0 || lagN > 3) {
    throw new Error(`lag must be an integer between 0 and 3 (got ${JSON.stringify(lag)}). lag 1 pairs metricA on day d with metricB on the following day.`);
  }
  const metrics = await loadMetrics();
  const resA = resolveMetricName(metrics, metricA, 'metricA');
  const resB = resolveMetricName(metrics, metricB, 'metricB');
  metricA = resA.name; metricB = resB.name;
  const aPts = (metrics[metricA].daily || []).filter((p) => inRange(p.d, start, end));
  const bByDay = new Map((metrics[metricB].daily || []).map((p) => [p.d, p.v]));
  // Alignment: A's day d pairs with B's day d+lag. The range bounds apply to A's days; B's partner
  // day may fall just past `end`, which is correct, because with lag 1 the question is explicitly
  // about the following day.
  const pairs = [];
  for (const p of aPts) {
    const bd = ev.addDays(p.d, lagN);
    // A day without a value on either side (v: null) is not a pair.
    if (bByDay.has(bd) && isValue(p.v) && isValue(bByDay.get(bd))) pairs.push([p.v, bByDay.get(bd)]);
  }
  const n = pairs.length;
  const meanOf = (i) => (n ? round(pairs.reduce((s, pr) => s + pr[i], 0) / n) : null);
  let r = null, note;
  if (n < 10) {
    // Small-n correlations are noise wearing a decimal point. Refusing the number entirely beats
    // returning one with a warning an agent will drop on the floor.
    note = `Only ${n} aligned day pair(s). Fewer than 10 aligned days is not enough to correlate; r is withheld.`;
  } else {
    let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    for (const [x, y] of pairs) { sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; }
    const den = Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
    if (den === 0) {
      note = 'At least one of the two series is constant over the aligned days, so a correlation coefficient is undefined.';
    } else {
      r = round((n * sxy - sx * sy) / den);
    }
  }
  return {
    metricA: { name: metricA, unit: metrics[metricA].unit || '', mean: meanOf(0), ...(resA.resolvedFrom && { resolvedFrom: resA.resolvedFrom }) },
    metricB: { name: metricB, unit: metrics[metricB].unit || '', mean: meanOf(1), ...(resB.resolvedFrom && { resolvedFrom: resB.resolvedFrom }) },
    lag: lagN,
    alignedPairs: n,
    r,
    attribution: lagN === 0
      ? 'Same-day pairing: both metrics are compared on the same calendar day.'
      : `metricA on day d is compared with metricB on day d+${lagN}. lag=1 means metricA on day d is compared with metricB on the FOLLOWING day.`,
    caveat: "Association, not causation. A correlation here reflects alignment in this file's daily values only.",
    ...(note && { note }),
    range: { start: start || null, end: end || null },
  };
}

// Lightweight NL router: detect metric + time range + intent from a question.
const ALIASES = {
  steps: 'step_count', step: 'step_count', 'heart rate': 'heart_rate', hr: 'heart_rate',
  hrv: 'heart_rate_variability', 'resting heart rate': 'resting_heart_rate', rhr: 'resting_heart_rate',
  sleep: 'sleep_analysis', 'vo2': 'vo2_max', 'vo2 max': 'vo2_max', weight: 'weight_body_mass',
  'blood oxygen': 'blood_oxygen_saturation', spo2: 'blood_oxygen_saturation', oxygen: 'blood_oxygen_saturation',
  'respiratory rate': 'respiratory_rate', distance: 'walking_running_distance',
  'active energy': 'active_energy', calories: 'active_energy', energy: 'active_energy',
};
export async function queryHealthData({ question } = {}) {
  if (!question) throw new Error('question is required');
  assertUnlocked();   // same reason as list_metrics: locked must not read as "no data"

  const q = question.toLowerCase();
  const all = await loadMetrics();
  let metric = null;
  // longest alias first so "hrv" beats the "hr" substring, etc.
  const aliases = Object.entries(ALIASES).sort((a, b) => b[0].length - a[0].length);
  for (const [alias, name] of aliases) if (q.includes(alias)) { metric = name; break; }
  if (!metric) for (const name of Object.keys(all)) if (q.includes(name.replace(/_/g, ' '))) { metric = name; break; }

  const wantsTrend = /(trend|compare|vs|versus|last month|this month|change|improv|better|worse)/.test(q);
  const wantsAvg = /(average|avg|mean|typical)/.test(q);
  if (!metric) return { interpreted: 'no specific metric detected', suggestion: 'Call list_metrics, then get_health_metrics.', available: Object.keys(all).sort() };
  if (wantsTrend) return { interpreted: `trend for ${metric}`, result: await getTrends({ metric, window: 30 }) };
  const agg = wantsAvg ? 'avg' : undefined;
  // Bounded on purpose: this convenience path used to return the metric's ENTIRE history, which on
  // a full-history cache is ~119k tokens for a single metric. `granularity:'auto'` keeps the answer
  // proportionate and the accompanying coverage tells the agent what it did not see.
  return {
    interpreted: `${agg || 'summary'} for ${metric}`,
    result: await getHealthMetrics({ metric, aggregation: agg, granularity: 'auto' }),
  };
}

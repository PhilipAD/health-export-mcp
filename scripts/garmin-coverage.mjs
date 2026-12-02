#!/usr/bin/env node
// Field-by-field capture audit for garmin.mjs. Every payload in test/fixtures/garmin (real Garmin
// Connect recordings from garth's test cassettes, MIT, and one synthetic payload with every property
// in Garmin's Personal API OpenAPI document) goes through the same path a sync does: the cache trim,
// then the mapping the tools read. A Proxy records every field the mapping touches, so each leaf is:
//   read      the mapping reads it (a metric value, a workout field, or a deliberate check)
//   cached    kept in the local cache, not mapped (still on disk for a later version)
//   private   dropped on purpose (account ids, names, social, location, free-text notes)
//   ui        Garmin Connect display flags, not measurements (activityType.isHidden/restricted/trimmable)
//   lost      dropped without a reason: a gap.
//   node scripts/garmin-coverage.mjs [--json]   exit 1 when anything is lost
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as g from '../garmin.mjs';

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FX = process.env.GARMIN_FIXTURES_DIR || path.join(HERE, 'test', 'fixtures', 'garmin');
const PRIVATE = /(^|\.)(uuid|userProfilePk|userProfilePK|userProfileId|ownerId|ownerDisplayName|ownerFullName|ownerProfileImageUrl\w*|activityLike\w*|likedByUser|commentedByUser|comments|requestorRelationship|privacy|startLatitude|startLongitude|endLatitude|endLongitude|hasPolyline|hasImages|hasVideo|videoUrl|locationName|userNote|kidSleepNote|deviceDisplayUnitsDTO|deviceId|userId|id)(\.|\[|$)/;

function leaves(x, p = '', out = []) {
  if (x && typeof x === 'object') {
    const entries = Array.isArray(x) ? (x.length ? [['[]', x[0]]] : []) : Object.entries(x);
    if (!entries.length) out.push(p);
    for (const [k, v] of entries) leaves(v, k === '[]' ? `${p}[]` : (p ? `${p}.${k}` : k), out);
  } else out.push(p);
  return out;
}
// Proxies handed out, so an object the mapping copies into its output WHOLE (the activity passthrough)
// counts as read with everything under it.
const handed = new Map();
function tracked(obj, seen, p = '') {
  if (!obj || typeof obj !== 'object') return obj;
  const px = new Proxy(obj, { get(t, k) {
    if (typeof k !== 'string') return t[k];
    if (!Object.hasOwn(t, k) && !Array.isArray(t)) return t[k];
    const np = Array.isArray(t) && /^\d+$/.test(k) ? `${p}[]` : (p ? `${p}.${k}` : k);
    if (!(Array.isArray(t) && (k === 'length' || /^\d+$/.test(k)))) seen.add(np);
    return tracked(t[k], seen, np);
  } });
  handed.set(px, p);
  return px;
}
function wholeReads(out, seen) {
  const walk = (v) => {
    if (!v || typeof v !== 'object') return;
    if (handed.has(v)) { seen.add(`${handed.get(v)}\u0000whole`); return; }
    for (const x of Object.values(v)) walk(x);
  };
  walk(out);
}
// Exact reads only: touching a parent object to reach one child does not cover its siblings.
const covered = (leaf, seen) => seen.has(leaf)
  || [...seen].some((s) => s.endsWith('\u0000whole') && (leaf.startsWith(`${s.slice(0, -6)}.`) || leaf.startsWith(`${s.slice(0, -6)}[]`)));

// One record of each kind, as the API returns it, and how a sync stores and maps it.
const KINDS = {
  dailySummary: { trim: g.trimSummary, map: (r) => g.dailyFromCache({ summaries: { [r.calendarDate]: r } }) },
  hrv: { trim: g.trimHrv, map: (r) => g.dailyFromCache({ hrv: { [r.calendarDate]: r } }) },
  sleep: { trim: g.trimSleep, map: (r) => g.dailyFromCache({ sleep: { [r.calendarDate]: r } }) },
  weightDay: { trim: (x) => x, map: (r) => g.dailyFromCache({ weight: { [r.summaryDate]: r } }) },
  activity: { trim: g.trimActivity, map: (r) => g.workoutFromActivity(r) },
};
function recordsOf(name, body, uri = '') {
  if (name === 'sim') return [...body.summaries.map((r) => ['dailySummary', r]), ...body.hrv.map((r) => ['hrv', r]), ...body.sleep.map((r) => ['sleep', r]),
    ...body.weight.map((r) => ['weightDay', r]), ...body.activities.map((r) => ['activity', r])];
  if (name === 'openapi') return [['dailySummary', body.dailysummaries.data[0]], ['hrv', body.hrv.hrvSummaries[0]],
    ['sleep', body.sleep[0]], ['weightDay', body.weight.dailyWeightSummaries[0]], ['activity', body.activities[0]]];
  if (uri.includes('/hrv-service/hrv/daily/')) return (body.hrvSummaries ?? []).map((r) => ['hrv', r]);
  if (uri.includes('/weight-service/weight/range/')) return (body.dailyWeightSummaries ?? []).map((r) => ['weightDay', r]);
  if (uri.includes('/activitylist-service/')) return (Array.isArray(body) ? body : []).map((r) => ['activity', r]);
  if (uri.includes('/sleep-service/sleep/dailySleepData') && body.dailySleepDTO) return [['sleep', body.dailySleepDTO]];
  return [];
}

const isEmptyElement = (rec, leaf) => {
  let v = rec;
  for (const part of leaf.replace(/\[\]/g, '.[]').split('.').filter(Boolean)) v = part === '[]' ? (Array.isArray(v) ? v[0] : undefined) : v?.[part];
  return v && typeof v === 'object' && !Object.keys(v).length;
};
const report = {};
for (const f of fs.readdirSync(FX).filter((x) => x.endsWith('.json')).sort()) {
  const raw = JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));
  const name = f.startsWith('openapi') ? 'openapi' : f.startsWith('sim') ? 'sim' : 'real';
  for (const [kind, rec] of recordsOf(name, raw.body ?? raw, raw.uri)) {
    const k = KINDS[kind];
    const kept = k.trim(structuredClone(rec));
    const seen = new Set();
    wholeReads(k.map(tracked(kept, seen)), seen);
    const r = (report[`${kind} (${name})`] ??= { fields: new Set(), read: new Set(), cached: new Set(), private: new Set(), ui: new Set(), lost: new Set() });
    const keptLeaves = new Set(leaves(kept));
    for (const leaf of leaves(rec)) {
      r.fields.add(leaf);
      if (covered(leaf, seen)) r.read.add(leaf);
      else if (/^activityType\.(isHidden|restricted|trimmable)$/.test(leaf)) r.ui.add(leaf);
      else if (/\[\]$/.test(leaf) && isEmptyElement(rec, leaf)) r.ui.add(leaf);   // an empty placeholder element: no fields
      else if (keptLeaves.has(leaf)) r.cached.add(leaf);
      else if (PRIVATE.test(leaf)) r.private.add(leaf);
      else r.lost.add(leaf);
    }
  }
}
const rows = Object.entries(report).map(([k, r]) => ({ kind: k, fields: r.fields.size, read: r.read.size, cached: r.cached.size, private: r.private.size, ui: r.ui.size, lost: r.lost.size,
  cachedList: [...r.cached].sort(), privateList: [...r.private].sort(), uiList: [...r.ui].sort(), lostList: [...r.lost].sort() }));
if (process.argv.includes('--json')) process.stdout.write(JSON.stringify(rows, null, 1) + '\n');
else {
  for (const r of rows) console.log(`${r.kind.padEnd(26)} ${String(r.fields).padStart(4)} fields  read ${String(r.read).padStart(3)}  cached ${String(r.cached).padStart(3)}  private ${String(r.private).padStart(3)}  ui ${String(r.ui).padStart(2)}  LOST ${r.lost}`);
  for (const r of rows) if (r.lost) console.log(`\nLOST in ${r.kind}: ${r.lostList.join(', ')}`);
}
// Anything stored but not exposed is a gap too: the audit fails on it, like on a lost field.
process.exit(rows.some((r) => r.lost || r.cached) ? 1 : 0);

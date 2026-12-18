# Schema contracts: events, profile, sessions, cycles, days, workouts (2026-08-19)

The single source of truth for the file formats added by the NOW+NEXT feature wave. Both the iOS
app (writer) and the MCP server (reader) implement against this document. All additions here are
**additive**: the daily cache stays schema 1, the workouts cache stays a bare array with new
optional keys, and every new file carries its own independent `schema` integer so either side can
version them separately.

House rules that apply to every payload below:
- Dates are `YYYY-MM-DD` local calendar days (same bucketing as the daily cache) unless a field is
  explicitly an ISO 8601 timestamp.
- No em dashes or en dashes in any user-visible string, note, or template.
- Caveats travel IN the payload (an agent or PDF recipient strips surrounding context).
- Absence semantics: a consumer must never read a missing file as "no data recorded"; every reader
  reports present/absent explicitly.

## 1. `health-events.json` (NEW, visible filename)

The one logging surface. Medication starts, habit changes, doctor visits, life events, shift
blocks, episodes, travel: all are event types in this one file. Whole-file replace on every export
(the app owns CRUD; the file is small).

```json
{
  "schema": 1,
  "app": "1.5",
  "writtenAt": "2026-08-19T10:00:00Z",
  "events": [
    {
      "id": "UUID",
      "date": "2026-06-03",
      "endDate": "2026-06-05",
      "type": "medication",
      "title": "Started propranolol 40mg",
      "note": "free text, optional",
      "tags": ["propranolol"]
    }
  ]
}
```

- `type` enum (app UI + server both know it, unknown types must pass through unharmed):
  `medication` | `habit` | `visit` | `life` | `shift` | `episode` | `travel` | `other`.
- `endDate` optional; present = the event covers a closed day range (shift block, trip, episode).
  Absent = a point-in-time boundary (med start, quit date, visit).
- `tags` optional, free strings, used by day-filtered queries.
- Events are sorted by `date` ascending in the file. IDs are stable across exports (edit/delete
  propagate by whole-file replace).

## 2. `health-profile.json` (NEW, visible filename)

Per-field opt-in context the user chose to share with agents. A field the user did not enable is
ABSENT (not null). The reader reports which fields are present and never invents defaults.

```json
{
  "schema": 1,
  "writtenAt": "2026-08-19T10:00:00Z",
  "fields": {
    "conditions": ["..."],
    "medications": ["..."],
    "goals": ["..."],
    "allergies": [".."],
    "notes": "free text"
  }
}
```

Age/sex/height/weight stay OUT of the profile (they are already HealthKit metrics in the cache).
The profile is context that HealthKit cannot hold.

## 3. `health-sessions.json` (NEW, visible filename)

Sleep sessions: the clustered sessions the app already computes for daily attribution (v1.2 sleep
fix), serialized. Sessions are attributed to the WAKING day (`day`), matching the daily cache's
`sleep_analysis` attribution so the two never disagree.

```json
{
  "schema": 1,
  "writtenAt": "...",
  "sessions": [
    {
      "start": "2026-08-18T23:04:00+01:00",
      "end": "2026-08-19T06:52:00+01:00",
      "day": "2026-08-19",
      "hours": 7.8,
      "stages": {"core": 4.1, "deep": 1.2, "rem": 1.9, "awake": 0.6}
    }
  ]
}
```

- Timestamps carry the LOCAL UTC offset at the time of the sample (this is the tz honesty channel
  for sleep; the daily cache cannot carry it).
- `stages` present only when stage data exists; hours are the unioned (not summed) durations.
- Split nights = multiple sessions with the same `day`.

## 4. `health-cycles.json` (NEW, visible filename)

Cycle context from user-logged menstrual flow only (no ovulation estimates; Apple exposes no
public type for its retrospective estimates, and prediction is regulated territory).

```json
{
  "schema": 1,
  "writtenAt": "...",
  "cycleStarts": ["2026-06-02", "2026-06-30", "2026-07-29"]
}
```

The SERVER derives day-in-cycle and coarse phase labels at query time with stated assumptions
(follicular = day 1 to 14 or observed midpoint, luteal = remainder), always labelled as derived
from logged periods, never predictive. The app writes only observed starts.

## 5. `health-days.json` (NEW, visible filename)

Per-day annotations the {d,v} cache cannot hold: the timezone change log. Coverage begins the day
the feature ships (historic tz is unknowable from the cache; the file says so).

```json
{
  "schema": 1,
  "writtenAt": "...",
  "currentTz": "Europe/London",
  "changes": [
    {"from": "2026-08-12", "tz": "America/New_York", "utcOffsetMin": -240}
  ],
  "note": "Timezone history is recorded from 2026-08-19 onward. Days before the first change entry were bucketed in the timezone current at export time."
}
```

- `changes` is a sparse ascending log: each entry says "from this local day onward the device was
  in `tz`". A travel day = any day on which a change lands (day length was not 24h).
- Server exposes `excludeTravelDays` on trend/compare paths using this file.

## 6. Workouts cache: additive keys (`.health-workouts-cache.json` stays a bare array)

Existing keys unchanged: `id,name,activityType,start,end,duration,activeEnergyBurned,
distanceMeters,distanceSource`. New OPTIONAL keys per workout:

- `avgHeartRate`, `maxHeartRate` (bpm)
- `elevationAscendedMeters`
- `runningPowerAvgWatts`, `strideLengthAvgMeters`, `verticalOscillationAvgCm`,
  `groundContactTimeAvgMs` (running dynamics, when present)
- `cyclingPowerAvgWatts`, `cadenceAvg`
- `intervals`: `[{start, end, duration, kind}]` from HKWorkoutEvents/activities
  (`kind`: `segment` | `lap` | `pause` | `activity:<subtype>`), the per-interval structure HAE
  loses (their open issue #54)
- `hasRoute`: true when a workout route exists (GPX exported separately on demand as
  `workout-<id>.gpx`)
- `minHeartRate`; `distancesByType` (metres per kind, multisport only). Activity legs inside
  `intervals` carry their own energy, heart rate, distance and swim fields. The LAN receiver keeps
  `intervals` (up to 1000 records, each rebuilt from allowlisted keys) and `distancesByType` (finite
  numbers only) since server 1.18.0; before that it dropped both.

Readers ignore unknown keys; old files simply lack them. No `_meta` is added (shape compatibility
with every existing consumer).

## 7. Derived daily metrics (inside the EXISTING daily cache, schema stays 1)

New metric names, computed on-device at export time from raw samples. Names are catalog-style
snake case; units in the entry as usual:

- `glucose_time_in_range_pct` (fraction 0..1, 70-180 mg/dL, consensus TIR)
- `glucose_time_below_range_pct` (fraction, <70)
- `glucose_time_above_range_pct` (fraction, >180)
- `glucose_cv_pct` (fraction: SD/mean of the day's readings)
- `glucose_gmi_pct` (fraction: GMI = 3.31 + 0.02392 x mean mg/dL, per Bergenstal 2018; stored /100)

Only written on days with >= 24 glucose readings (a sparse fingerstick day must not masquerade as
CGM coverage; the threshold is stated in the methods page). Values follow the existing rule that
percentage metrics are 0..1 fractions.

## 8. Server surfaces added against these files

- `list_events` (reads 1), `get_profile` (reads 2), `get_workouts` (reads 6, query+pagination),
  `get_sleep_sessions` (reads 3), `get_cycle_context` (reads 4)
- Segment honesty: `get_trends`/`compare_periods`/`get_health_metrics` gain `segmentBoundaries`
  (events inside the window) + a note recommending an event-anchored comparison; `compare_periods`
  gains optional `anchor: {eventId, days}` building equal before/after windows.
- Day filters: `get_health_metrics` gains `filterDays: {eventType?, eventTag?, negate?}` (shift
  work: "HRV on night blocks vs days off").
- `correlate_metrics(metricA, metricB, lag 0..3, start, end)`: aligned-pair counts, direction of
  attribution stated, association-not-causation caveat IN the payload.
- `excludeTravelDays` boolean on trends/compare (reads 5).
- MCP `prompts/list` + `prompts/get` (prompt library, shared source of truth `prompts.mjs`).
- Tool annotations: `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: false` on every
  tool.
- `--demo`: deterministic synthetic dataset for every file above; every payload watermarked
  `demo: true` and every text answer prefixed `[SYNTHETIC DEMO DATA]`.
- CLI: `--doctor` (diagnostics), `status --max-age <hours>` (freshness gate, exit code for cron),
  `receive` (standalone receiver, localhost bind by default).
- 1.6.0: `get_freshness` (stale flag against `HEALTH_STALE_AFTER_HOURS`, default 26 h, or `maxAgeHours`;
  same rule as `status --max-age`) and `get_mcp_status.freshness`; `resolve_metric` plus alias
  resolution (`resolvedFrom`) in the data tools, from the canonical naming and unit table
  (`normalize.mjs`, generated `metric-catalog.mjs`). No file format changed.

## 9. Late-arrival recompute provenance (daily cache schema 1, MINOR 1) (2026-10-02, PR #14)

Why: the daily automation re-reads only the trailing days (today and the two before it; seven
after a timezone move). Apps that write samples into Apple Health long after the moment they
describe (a scale or toothbrush syncing after a gap, a back-logged entry, a resting heart rate
written hours later) left those older days stale in the cache for ever. The app now detects added
and deleted samples with `HKAnchoredObjectQuery` (HealthKit exposes no write date on a sample; the
anchor is the supported "changed since" mechanism), RE-READS every affected local day from
HealthKit statistics (the value is replaced, never appended to), and records provenance here.

Versioning: `_meta.schema` stays **1** (every addition is optional, so a schema-1 reader keeps
working and must not refuse the file). `_meta.schemaMinor: 1` declares that the writer knows this
section. A cache without `schemaMinor` was written before it: no day carries `r`, and past days are
only as fresh as the run that last covered them.

Per point, inside `daily`:

```json
{ "d": "2026-09-20", "v": 1250, "r": "2026-10-02T08:15:00Z" }
```

- `r` (optional): ISO 8601 UTC instant at which this past day was rebuilt because samples arrived
  late or were deleted. ABSENT on every untouched day. Survives later ordinary merges of the same day
  (the rebuild still happened); replaced by a newer rebuild.
- Readers that do not know `r` ignore it (it sits beside `d` and `v`).

In `_meta`:

```json
"_meta": {
  "schema": 1, "schemaMinor": 1, "app": "1.9", "writtenAt": "...",
  "recompute": {
    "capDays": 90,
    "lastRebuiltAt": "2026-10-02T08:15:00Z",
    "lastRebuiltDays": 3,
    "lastRebuiltMetrics": ["step_count", "weight_body_mass"],
    "capped": {
      "weight_body_mass": {
        "at": "2026-10-02T08:15:00Z",
        "reason": "late_samples",
        "oldest": "2025-01-10", "newest": "2025-03-01", "lastDays": 4,
        "uncheckedBefore": "2026-07-04"
      }
    }
  }
}
```

- `capDays`: how far back one run rebuilds. Older affected days are NOT rebuilt (a multi-year bulk
  write must not turn a background wake into a years-long recompute); instead:
- `capped[metric]`: the explicit marker. `reason` is `late_samples` (with the affected date range
  `oldest`..`newest`, widened across runs, and `lastDays` from the most recent detection) or
  `deleted_samples` (HealthKit does not reveal a deleted sample's dates, so only
  `uncheckedBefore` is known: days before it were not re-checked; recorded only when the metric has
  stored days before it; nothing can resolve a dateless marker, so it EXPIRES 30 days after `at`,
  in the app on its next write and in the server when reading). Carried forward on every write. A clean full-history export clears the
  `late_samples` markers set before it started; `deleted_samples` markers stay, because that walk
  merges without a prune and cannot remove a fully deleted day. Purging a metric drops its marker.
- `lastRebuilt*`: the most recent run that rebuilt at least one day.

Writer rules (iOS app, `Sources/BackfillRecompute.swift`):
- Day keys are LOCAL calendar days, the same bucketing as `daily[].d` and the statistics query.
- A day inside the trailing window is never treated as late (that window is re-read anyway).
- Deletions and anchor loss (first run, reinstall, restore onto another phone, unreadable anchor)
  re-read the whole capped window once and stamp only days whose value actually changed; they never
  extend a metric's history backwards past its oldest stored day. No re-read rewrites a day
  bucketed in an earlier time zone (from the timezone log, contract section 5) unless late samples
  were detected on that very day.
- The window's oldest day stays eligible for a detected late sample (detection runs after the
  window read; this closes the race between the two reads at no cost when nothing moved).
- A stored day is REMOVED only when HealthKit reported deletions for that metric. An empty re-read
  (revoked read permission, a new phone still syncing Health) changes nothing.
- Sleep is filed under the waking day, so a late pre-midnight segment also dirties the next day.
- Anchors advance only after the rebuilt days reached every destination that carries them (iCloud,
  folder, local network), so a failed write loses nothing. They are bound to a backup-excluded
  install token, so a backup restore re-bootstraps instead of trusting another store's position.
- No network: every read is a local HealthKit query.
- Local-network (receiver) destination: only the detected late-sample days are pushed, with `r`; the
  receiver keeps a valid ISO `r` and cannot prune, so deletions reach the iCloud and folder caches only.
- Webhook destination: receives the window envelope only, never rebuilt days. A receiver that missed
  days uses Settings > Resend past days instead (section 10).

Reader surfaces (MCP server, `mcp/healthstore.mjs`):
- `get_health_metrics` (day granularity): each point may carry `recomputed_at`; rolled-up buckets
  carry `backfilled_days` (how many of their days were rebuilt). Per metric, a `recompute` block
  `{backfilled_days, recomputed_at, rebuiltDays, capped?, note}` appears only when the range holds
  rebuilt days or reaches back before an applicable `capped.uncheckedBefore` (a `deleted_samples`
  marker only when the caller passed an explicit `start` before it).
- `get_structured_export`: per-day `r` passes through; same per-metric `recompute` block.
- `get_trends`: `recompute` over the compared span; `compare_periods`: `recompute.periodA` /
  `recompute.periodB`, so an agent sees which side holds rebuilt days.
- `get_mcp_status`: `recompute: {supported, capDays, recomputed_at, lastRebuiltDays,
  backfilled_days, metricsWithRebuiltDays, capped[], cappedNote}`.
- Notes are plain mechanics (no judgement about the values, no dashes).

## 10. Export integrity and the long-term-user report (2026-10-27, additive)

A user two months into daily use (ring + running watch, iCloud folder read by the MCP server on a
Mac) reported, with dates, six failures. Every one was reproduced before this section was written;
the reproductions are the app's export-integrity tests and the server's
`test/export-integrity.test.mjs`. All changes are additive: no existing field changes meaning, and a
reader that ignores the new files behaves exactly as before.

### 10.1 `.health-manifest.json` (NEW, hidden): what the phone last wrote

Written by the app LAST in every run that writes any data file, after those files are on disk, so
a reader whose iCloud copy lags behind can tell. One entry per file the app has ever written to
this destination; a run updates only the entries for the files it wrote.

```json
{
  "schema": 1,
  "app": "1.20",
  "generation": 1834,
  "writtenAt": "2026-10-27T11:02:13Z",
  "files": {
    ".health-cache.json":   { "writtenAt": "2026-10-27T11:02:12Z", "bytes": 2210443, "sha256": "<hex of the bytes on disk>" },
    "health-sessions.json": { "writtenAt": "2026-10-27T11:02:12Z", "bytes": 48211,   "sha256": "<hex>" }
  },
  "lastNight": { "day": "2026-10-27", "end": "2026-10-27T06:40:00-05:00" }
}
```

- `generation` increases by one per run on this device; `sha256` hashes the bytes exactly as
  written (sealed bytes when encryption is on), so the reader never needs the passphrase.
- `lastNight` is the newest session in `health-sessions.json` as written, or `null`.
- Reader rule (server `get_freshness` / `get_mcp_status`): for each listed file present locally,
  a size or hash mismatch means **this machine has an older copy than the phone wrote** (a lagging
  iCloud download), unless the local file is NEWER than the manifest entry (then the manifest is
  the one lagging). Freshness is judged on the core files (`.health-cache.json`,
  `health-sessions.json`), never on the newest of all files: the hourly intraday file used to make
  a day-old cache read as fresh.
- On macOS the server may also read iCloud's own per-file status (`downloaded` = a local copy
  exists but is not the latest the Mac knows of; `not_downloaded`; `current`). Advisory only.

### 10.2 `health-events-agent.json` (NEW, visible): events an agent logged

The app owns `health-events.json` and replaces it whole (section 1). Events an agent logs from the
Mac go to this SEPARATE file, written only by the MCP server (`add_event` / `remove_event`), so the
two writers never touch the same iCloud file (iCloud resolves conflicts per file, not per record).

```json
{
  "schema": 1,
  "writer": "health-export-mcp",
  "writtenAt": "2026-10-27T14:00:00Z",
  "events": [
    { "id": "agent-6f1c…", "date": "2026-08-24", "type": "medication", "title": "Started magnesium",
      "note": "optional", "tags": ["magnesium"], "endDate": "optional", "createdAt": "2026-10-27T14:00:00Z",
      "clientEventId": "optional idempotency key" }
  ]
}
```

- Same event shape as section 1; ids start with `agent-`. Removal deletes the entry (the file is
  small and has one writer). Sealed with the destination passphrase when the server has one and
  the destination is encrypted.
- Readers merge both files (`list_events`, `compare_periods` anchors) and label each event
  `source: "app" | "agent"`. The app shows agent events read-only and removes this file in
  "Delete all exports".

### 10.3 Intraday: a 48-hour window, and the hour's range (changes section 7's intraday file)

- `health-intraday.json` now covers **yesterday 00:00 local to now** (it was today only), still
  replaced whole each run, so the morning report can read last night's hours.
- Discrete quantity metrics (heart rate, SpO2, respiratory rate, HRV, resting HR) carry the hour's
  `Min` and `Max` beside `qty` (the hour's mean), from HealthKit `.discreteMin/.discreteMax`.
  Cumulative metrics are unchanged. The server passes both through as `Min` / `Max`.

### 10.4 `health-readings.json` (NEW, visible): individual readings

Daily values hide the reading a clinician asks about. Blood pressure is exported per reading, from
`HKCorrelationType(.bloodPressure)` (systolic and diastolic paired by the correlation):

```json
{
  "schema": 1,
  "writtenAt": "2026-10-27T11:02:12Z",
  "bloodPressure": [
    { "id": "<correlation UUID>", "t": "2026-10-26T08:05:00-05:00", "day": "2026-10-26",
      "systolic": 128, "diastolic": 82, "unit": "mmHg", "source": "Omron Connect", "manual": false }
  ]
}
```

- Accumulates by `id`; a re-read window is authoritative for the readings inside it (a reading
  deleted in Health disappears on the next run that covers its day).
- The daily `blood_pressure_systolic` / `_diastolic` averages stay as they were. The server's
  `get_health_metrics` adds `readings` for those two metrics at day granularity when present.

### 10.5 Sleep sessions (changes section 3)

- The sessions read starts one day before the window and keeps only sessions that END inside it,
  so a night is never rebuilt from its post-midnight half (that produced a second row: later
  start, same end, fewer hours).
- Merging replaces any existing session that overlaps an incoming one (not only an exact start
  match), so a re-read never stores a night twice.
- A manually entered `inBed` sample (`HKWasUserEntered`) with no overlapping asleep sample from any
  source counts as asleep, flagged `"manualInBed": true` (the Health app's Add Data sheet saves
  "In Bed" as `inBed`).
- Days rebuilt by the late-arrival recompute (section 9) for `sleep_analysis` also re-read their
  sessions, so a nap added later in Health reaches the file.
- Server: sessions already in old files that share an end time and are contained in another
  session are collapsed on read (the longer one wins), reported as `collapsedDuplicates`.

### 10.6 History protection (no file format change)

The app never lets a routine run replace accumulated history with its short read window: an absent
hidden cache is rebuilt from `health-export.json` (same metrics) or `.health-cache.prev.json` (a
one-generation, at most daily, backup of the cache, sealed like it) before merging, and a write that
would drop most of the metrics or years of span recorded by the last successful write is refused
while any history file is still on disk. `.health-cache.prev.json` holds health data: it follows the
encryption setting and "Delete all exports" removes it.

### 10.7 Recompute status wording (server)

A cache without `_meta` (hand-edited, or written by an older app) reports
`recompute.supported: null` with a reason, instead of `false` ("not supported").

## 14. `health-strength.json` (NEW, visible): the strength log (2026-10-29, #401, additive)

The sets, reps and load the person types into Training > Strength (`StrengthStore`), for agents
that read the export. **Opt-in, off by default** (`AppSettings.exportsStrengthLog`, Training >
Include in exports): the log was typed into the app and, before this file, never left it. Written
into iCloud Drive and the picked folder beside the other context files, sealed when that
destination is encrypted, excluded from device backup like every other export file, and removed by
"Delete all exports". The webhook has its own opt-in (`strength.log`, app contract section 10). The
local network destination has one too (2026-11-02, #501, additive): see "LAN delivery" below.

Whole-file replace, like `health-events.json`: an edit or a delete in the app rewrites the file at
once, and switching the export off deletes it from every destination.

```json
{
  "schema": 1,
  "app": "1.20",
  "writtenAt": "2026-10-29T18:00:00Z",
  "unit": "kg",
  "formula": "strength-v1",
  "sessions": [
    {
      "id": "8C1F…", "start": "2026-10-28T18:05:00+00:00", "day": "2026-10-28",
      "minutes": 55, "effort": 7, "workoutId": "optional HealthKit workout UUID", "notes": "optional",
      "volumeKg": 3765, "workingSets": 9,
      "exercises": [
        { "name": "Back squat", "volumeKg": 1275, "bestEstimateKg": 99.2,
          "sets": [ { "reps": 8, "kg": 40, "kind": "warmup" },
                    { "reps": 5, "kg": 85, "kind": "working", "rpe": 8 } ] },
        { "name": "Pull-up", "volumeKg": 0, "sets": [ { "reps": 8, "kind": "working" } ] }
      ]
    }
  ],
  "records": [
    { "exercise": "Back squat", "bestEstimateKg": 99.2, "bestEstimateDay": "2026-10-28",
      "heaviestKg": 85, "sessions": 9, "lastDay": "2026-10-28" }
  ],
  "routines": [
    { "id": "5D2E…", "name": "Squat day", "createdAt": "2026-10-01T09:00:00Z", "lastUsedDay": "2026-10-28",
      "exercises": [
        { "name": "Back squat", "sets": [ { "reps": 8, "kg": 40, "kind": "warmup" },
                                          { "reps": 5, "kg": 85, "kind": "working" } ] },
        { "name": "Pull-up", "sets": [ { "reps": 8, "kind": "working" } ] }
      ] }
  ]
}
```

- `sessions` oldest first. `start` is ISO 8601 in the device's time zone at export time, with the
  offset that zone had on that date (so a summer session keeps its summer offset); `day` is the
  local day the session was logged for. The logging time zone is not stored, so a session logged
  while travelling can show a `start` whose date differs from `day`: `day` is the one to group by.
- Every set is listed as entered. `kg` is absent for a bodyweight set with nothing added (never 0);
  `rpe` (1 to 10, half steps) is absent unless entered. `kind` is `warmup` or `working`.
- Derived numbers use the app's own maths (`StrengthMath`, `formula` names its version):
  `volumeKg` = sum of reps x kg over working sets; `workingSets` counts working sets;
  `bestEstimateKg` = Epley, kg x (1 + reps / 30), the best over working sets of 1 to 10 reps (a
  single rep is its own maximum), absent when no set qualifies. An estimate, never a load to attempt.
- `minutes`, `effort` (session RPE 1 to 10), `workoutId` and `notes` are absent unless entered.
- `name` is the person's own text or a preset's English key ("Back squat"), never a translation,
  so one exercise keeps one name whatever the phone's language.
- `records`: one per exercise with at least one working set, all time, newest `lastDay` first.
  `heaviestKg` is the heaviest working set; both best fields are absent for bodyweight-only work.
- `routines` (added 2026-10-29, #401 PR 5, additive; absent in files written before it): the
  routines the person saved (`RoutineStore`, the app's `routines.json`), in their own order. Each
  is a template: `name` as typed, `createdAt` (UTC), `lastUsedDay` (the local day a session started
  from it was last saved, absent until then), and each exercise's planned sets (`reps`, `kind`, `kg`
  absent for bodyweight). A session started from a routine carries `routineId`; a deleted routine
  leaves that id pointing at nothing, and its sessions are unchanged. Routines are the person's
  own plans, never a programme the app writes.
- Starting a session from a routine (app behaviour, not in the file): each set takes the weight of
  the set at the same position among sets of the same kind in the most recent session with that
  exercise, else the routine's weight; reps and set count are the routine's.
- LAN delivery (2026-11-02, #501, additive; needs a receiver from the release that adds it): with
  Settings > Local network > Strength log on (`AppSettings.lanSendsStrength`, OFF by default, its own
  switch, independent of the file export and of the webhook switch), the app POSTs the `strength.log`
  typed document (the webhook body, app contract section 10) to the same `/health-cache` route, or
  sends it as the one text frame of `/health-cache-ws`, after the run's daily summary was accepted. The
  receiver validates it, rebuilds it field by field from an allowlist (unknown keys dropped, strings
  length-capped, numbers finite, sizes bounded) and replaces `<HEALTH_DATA_DIR>/health-strength.json`
  with the file shape above (`schema`, `app`, `writtenAt` = the document's `sentAt`, `unit`, `formula`,
  `sessions`, `records`, `routines`), so `get_strength_log` reads it exactly as it reads the file
  export. Whole-state replace: a session deleted in the app disappears on the next push. It is sealed
  when the leg is encrypted (an existing sealed file keeps its salt; `HEALTH_REQUIRE_ENCRYPTED=1`
  seals a fresh one). Answers `200 {ok,hae,type:"strength.log",sessions}`, `400` when the document has
  no `data.strengthLog.sessions`. Backward compatible both ways: an older receiver merges the body
  as a daily summary, finds no metric in it and changes nothing (it still answers 200), and the daily
  cache is never touched by a `strength.log`.
- Server: `get_strength_log {exercise?, start?, end?}` (read-only). `exercise` matches a name
  exactly, ignoring case; an unknown name returns `count: 0` with `knownExercises`. A missing file
  answers `available: false`, which means the export is switched off, not that the person does not
  train. Above 150 matching sessions the newest 150 are returned with `sessionsOmitted`. `routines`
  come back whole (never date-filtered); with `exercise`, only the routines that include it.

## 15. `health-tags.json` (2026-10-29, #401 PR 8, opt-in, visible filename)

The tag log from the app's Tags & patterns sheet, written only while **Include tags in exports** is
on (OFF by default; `AppSettings.exportTags`). Whole-file replace from the app's own tag store on
every context write; switching the setting off removes the file from every destination, and
"Delete all exports" removes it (`ContextFiles.destinationFileNames`). Sealed like every other
context file when the destination encrypts.

```json
{
  "schema": 1,
  "writtenAt": "2026-10-29T08:00:00Z",
  "days": { "2026-10-28": ["Creatine", "Sauna"], "2026-10-29": ["Creatine", "Magnesium"] },
  "supplements": ["Creatine", "Magnesium"]
}
```

- `days`: local day to the tag names logged that day, sorted. Names are the stored keys: a preset
  is its English key whatever the phone's language ("Vitamin D"), a custom tag is as typed.
- `supplements`: the names in `days` that are supplements (a supplement preset, or a custom tag
  the person marked as one). Every other name is a lifestyle tag.
- Names never carry an amount: the app refuses "Vitamin D 1000 IU" and asks for the name alone,
  and refuses medication-class names (melatonin included). A melatonin tag logged before that rule
  stays in `days` but is never analysed by Tag patterns.
- Sensitive tags are left out unless **Include sensitive categories** is on, the switch that
  gates the alcohol metric: the "Alcohol" preset and any tag naming alcohol, sexual activity or
  reproductive health (`TagLog.sensitiveWords`). A day left with no tags is left out. Switching
  sensitive categories off rewrites the file without them.
- Server: `list_tags {kind: all | supplement | lifestyle, start, end}`; `get_mcp_status`
  `contextFiles.tags`. Absent is the default state and is reported as such.

## 16. `health-check-ins.json` (NEW, visible): morning check-ins (2026-10-29, #401 item 22, additive, opt-in)

Morning check-ins the person typed in the app. Written only while Settings > Check-in and reminders >
"Include check-ins in exports" is on (off by default), whole-file replace on every change and every
export, and DELETED from each destination when the switch goes off. Listed in
`ContextFiles.destinationFileNames`, so "Delete all exports" removes it too. Sealed like the rest of
the export when the destination is encrypted. Not sent over the local network or to the webhook.

```json
{
  "schema": 1,
  "scale": "1 = rough, 5 = great (self-rated)",
  "generatedAt": "2026-10-29T07:41:00Z",
  "checkIns": [
    { "date": "2026-10-28", "feeling": 4, "note": "Slept well after the evening walk.",
      "intention": "Walk at lunch", "intentionMet": true, "answeredAt": "2026-10-28T07:40:12Z" }
  ]
}
```

- `date` is the local morning the check-in belongs to: the day the notification was delivered, even
  when it is answered after midnight.
- Every key but `date` is optional. `intentionMet` answers that day's own intention, the next morning.
- A self-rating, never a measurement: the server's `get_check_ins` says so on every answer, and an
  absent file reads as "not shared", never "felt nothing".

## 18. `health-scores.json` (NEW, visible): the app's readiness estimate and training load (2026-12-02, app 1.31, server 1.15.0, additive, opt-in)

The readiness estimate and training load the iOS app shows on its Today and Training cards, one record
per local day, so an agent gets the app's own numbers instead of recomputing them from
https://healthexport.dev/methods/. Derived values: estimates against the person's own baseline, never a
diagnosis. The raw inputs (HRV, resting heart rate, sleep, respiratory rate, workouts) stay where they
always were.

- **Opt-in, off by default.** One switch, "Readiness and training load" (Training screen, and Settings >
  Also send), UserDefaults key `scores.export`. Switching it off removes the file from every destination
  on the next write, and is part of "Delete all exports".
- **Where.** iCloud Drive and a picked folder (beside `.health-cache.json`, written after the daily
  cache so last night is in it, in the destination's codec: encrypted when that destination is); the
  webhook as the typed document `scores.daily`; the local network receiver as the same document, which
  it writes back to `health-scores.json`.
- **File: whole-file replace**, the last 28 days ending today, oldest first. The receiver instead
  REPLACES the days in `coverage` and keeps older ones (up to 400), so its copy grows a day a day.
- **Each day is worked out as the card works it out for that day**, from data up to that day only.

```json
{ "schema": 1, "version": "scores-v1", "app": "1.31", "writtenAt": "2026-12-02T07:20:11Z",
  "formulas": { "readiness": "readiness-v1", "trainingLoad": "training-load-v1" },
  "methods": "https://healthexport.dev/methods/",
  "note": "Estimates from your own data against your own baseline. Not a diagnosis or medical advice.",
  "coverage": { "fromDay": "2026-11-05", "toDay": "2026-12-02" },
  "days": [ { "d": "2026-12-02",
    "readiness": { "formula": "readiness-v1", "status": "estimate", "value": 62, "z": 0.306,
      "confidence": "high", "confidenceValue": 0.861, "sensitivity": [57, 66],
      "inputs": [ { "signal": "hrv", "metric": "heart_rate_variability", "unit": "ms", "weight": 0.35,
        "validDays": 52, "value": 52.4, "baselineMedian": 47.8, "z": 0.611, "contribution": 0.611,
        "baseline": "mature", "window": { "from": "2026-10-03", "to": "2026-12-01" } } ],
      "missing": [ { "signal": "wristTemperature", "metric": "apple_sleeping_wrist_temperature",
        "reason": "calibrating", "validDays": 10, "value": 34.58 } ] },
    "trainingLoad": { "formula": "training-load-v1", "status": "band", "band": "steady",
      "changePercent": 12.6, "acute": 282, "chronic": 250.4, "ratio": 1.126, "dayLoad": 360,
      "ratedWorkouts": 22, "unratedWorkouts": 1, "partial": false,
      "effortMethods": { "apple": 15, "user": 5, "hrPopulation": 2 }, "unit": "AU", "kind": "estimate",
      "zones": { "restingHR": 56, "maxHR": 186.2, "maxSource": "age",
                 "lowerBounds": [121.1, 134.1, 147.1, 160.2, 173.2] } } } ] }
```

Readiness (`readiness-v1`, methods section 2):

| Field | Meaning |
|---|---|
| `status` | `estimate`, or `not_enough_data` with `shortfalls` (`noSleep`, `noCardiac`, `tooFewSignals`, `lowWeight`, `lowConfidence`). No `value` is ever written without an estimate. |
| `value` | 0 to 100 via the normal CDF of `z`; 50 = the person's usual, not "50% recovered". |
| `confidence`, `confidenceValue` | `low`/`medium`/`high` and the 0 to 1 value behind it. |
| `sensitivity` | Lowest and highest value with any one used input left out. |
| `inputs[]` | Each input used: `signal` (`hrv`, `restingHeartRate`, `sleep`, `respiratoryRate`, `wristTemperature`), the daily-cache `metric`, `unit` (`ms`, `count/min`, `hr`, `degC`; HRV is Apple's SDNN), fixed `weight`, last night's `value`, the 60-day `baselineMedian`, robust `z`, its `contribution` after the readiness mapping, `baseline` maturity, the baseline `window`. |
| `missing[]` | Each input not used, with `reason`: `noValueLastNight`, `calibrating` (under 14 valid days), `stale`, `implausible`; `value` when there was one. |

Training load (`training-load-v1`, methods section 5):

| Field | Meaning |
|---|---|
| `status` | `band`, `building_baseline` (with `historyDays` of the 35 needed and `ratedInChronic`), or `no_workouts`. |
| `acute`, `chronic` | Mean daily load (effort 1 to 10 x minutes) over the last 7 days, and over the 28 days before them. |
| `ratio` | `acute / chronic`, absent when `chronic` is 0. Describes training against the person's usual; not an injury predictor. |
| `band`, `changePercent` | With `status: band`: `wellBelow` (≤ -50%), `below`, `steady` (±20%), `above`, `wellAbove` (≥ +50%). MetricBridge's cut points. |
| `dayLoad` | That day's own load. |
| `ratedWorkouts`, `unratedWorkouts`, `partial`, `effortMethods` | Workouts in the 35 days with and without an effort, whether over 30% of the last 7 days' minutes had none, and how many took their effort from the person's rating (`user`), Apple's estimate (`apple`), or heart rate (`hrPersonal`, `hrPopulation`). |
| `zones` | Heart-rate reserve zones for that day: `restingHR`, `maxHR`, `maxSource` (`age` or `observed`), `lowerBounds` of zones 1 to 5. Absent without a resting heart rate and a maximum. Time in zones per day is the `exertion` key of `health-days.json` (section 5). |

Labels and conventions (added after a review of WHOOP, Oura, Garmin, Polar, Apple Training Load,
TrainingPeaks and intervals.icu, and of the load literature; sources in the PR):

| Field | Meaning |
|---|---|
| `readiness.kind`, `trainingLoad.kind` | Always `estimate`. Not a recovery percentage and not a diagnosis. |
| `readiness.scale`, `readiness.baselineDays` | How to read the number (50 = usual), and the 60-day baseline. Do not apply another vendor's bands to it. |
| `inputs[].statistic`, `inputs[].transform` | HRV only: `SDNN` (HealthKit's statistic, never RMSSD) on `ln`. |
| `trainingLoad.unit` | `AU`, arbitrary units of effort x minutes (UCUM `[arb'U]`). Not TSS, not TRIMP. |
| `trainingLoad.windows` | `acuteDays` 7, `chronicDays` 28, `chronicEndsDaysBefore` 7, `coupled: false`, rolling means. |
| `zones.maxFormula`, `zones.method` | How the maximum was set, and the reserve fractions. |
| `trainingLoad.ewma` | The exponentially weighted convention over the SAME daily loads, for agents that speak it: `atl` (tau 7), `ctl` (tau 42), `tsb` (yesterday's ctl minus atl), `ratio` (atl/ctl, Williams 2017), `k = 1 - exp(-1/tau)`, starting at 0 on the first workout day, `ready` false before 84 days of history. Not shown in the app and not the app's band; the rolling comparison stays the published method. |

FHIR, for a receiver that stores these as Observations: the score is `valueQuantity`, `formula` is
`method`, each entry of `inputs` is a `component` (and `derivedFrom` the source Observation), and each
`missing` reason maps to `dataAbsentReason` (`noValueLastNight` to `not-performed`, `calibrating` and
`stale` to `unknown`, `implausible` to `error`).

**Webhook / LAN document** `scores.daily` (section 10; schema `site/schemas/webhook/v1/daily-scores.json`):
the file payload without `schema`, `app` and `writtenAt` under `data.scores`, with
`coverage.mode: "replace_days"`. Sent with a daily run when its content changed, else at most every
20 hours; "Send these now" and Resend send it regardless. History counts its days.

**Server.** No new tool: `get_health_metrics` answers `metric: "readiness"` and `metric: "training_load"`
from this file (points per day, an aggregate over the days with a number, and the full records for
the latest 31 days), `list_metrics` lists both while the file exists, and `get_mcp_status` reports
`contextFiles.scores`. Absent file: `available: false` naming the switch.

## 11b / 11c. `_meta.watch`, daily `lo` / `hi`, `stale` / `asOf` and `v: null` (app 1.34, server 1.18.0, additive)

Written by the app into `.health-cache.json` (iCloud, a folder) and, from the app release after
1.35, in the LAN push. The server reads them from either; the LAN receiver keeps them (before 1.18.0
it dropped `_meta` and these point keys, and turned `v: null` into 0).

```json
"_meta": { "schema": 1, "schemaMinor": 4, "app": "1.35", "writtenAt": "2026-12-17T10:00:00Z",
           "watch": { "state": "not_worn", "lastSeenAt": "2026-12-17T08:00:00Z", "source": "heart_rate" },
           "license": { "state": "trial", "daysRemaining": 3 } }
"heart_rate": { "daily": [ { "d": "2026-12-16", "v": null },
                           { "d": "2026-12-17", "v": 66, "lo": 55, "hi": 91, "stale": true, "asOf": "2026-12-17T08:00:00Z" } ] }
```

- `watch.state` is `worn`, `not_worn` or `unknown` (inferred from how recent the Watch's heart-rate
  samples are); `lastSeenAt` and `source` are omitted when unknown.
- `v: null` is a day with no data (the Watch was not worn), never 0. `lo` / `hi` are the day's lowest
  and highest single reading of a discrete metric, from the same source as `v`. `stale: true` with
  `asOf` marks today's Watch-dependent points the Watch could not complete.
- Receiver: every point key is validated (`lo` / `hi` finite numbers, `stale` boolean, `asOf` an ISO
  instant); `lo` / `hi` stay with an unchanged `v` across later pushes like `src` / `by`, `stale` /
  `asOf` only describe the push that carried them. `_meta` is rebuilt from an allowlist (`schema`,
  `schemaMinor`, `app`, `writtenAt`, `watch`, `license` in its two shapes) and the newest push wins
  as a whole (a push written before the stored one, or with no `_meta`, leaves it alone).
- Server: `get_mcp_status` and `get_freshness` return `watch` {state, lastSeenAt, source, note,
  staleToday}; on a fresh export with the Watch not worn the recommendation adds "Apple Watch not
  worn since HH:MM; today's heart rate, energy, exercise and stand are incomplete." An export
  without `_meta.watch` gives `state: null` with a note. `get_health_metrics` and
  `get_structured_export` pass `lo`, `hi`, `stale`, `asOf` through per day; rolled-up buckets carry
  `lo` / `hi` only when every day with a value has them; `aggregation: min` / `max` of a discrete
  metric answer from `lo` / `hi` (`aggregateBasis: readings`, or `readings_and_daily_values` when
  some days lack them). Null days are counted apart (`missingValueDays`), never as 0.

## 19. LAN whole-file documents (server 1.18.0, additive)

The files below were written only to iCloud and a folder, so a machine fed by the LAN receiver had
no profile, cycles, tags, check-ins, blood pressure readings or intraday window. The receiver now
takes each as a typed document with the usual envelope, `{type, schema: 1, id, app, sentAt,
data: {metrics: [], <key>: <payload>}}`, and writes the file whole, in the shape the app writes to
iCloud (`writtenAt` / `generatedAt` is the receiver's write time):

| `type` | `data.<key>` payload | File written |
|---|---|---|
| `profile` | `profile`: `{fields}` (section 2) | `health-profile.json` `{schema, writtenAt, fields}` |
| `cycles` | `cycles`: `{cycleStarts}` (section 4) | `health-cycles.json` `{schema, writtenAt, cycleStarts}` (valid days, sorted, unique) |
| `tags` | `tags`: `{days, supplements}` (section 15) | `health-tags.json` `{schema, writtenAt, days, supplements}` |
| `check-ins` | `checkIns`: `{scale, checkIns}` (section 16) | `health-check-ins.json` `{schema, scale, generatedAt, checkIns}` |
| `readings` | `readings`: `{bloodPressure}` (section 10.4) | `health-readings.json` `{schema, writtenAt, bloodPressure}` |
| `intraday` | `intraday`: `{data: {metrics}}` or `{metrics}` (section 10.3) | `health-intraday.json` `{data: {metrics}}` |

- Every value is rebuilt from allowlisted keys with capped strings and arrays, as for the other
  context documents. The reply is `200 {"ok": true, "type": ..., "count": N}`, or `400` when the
  payload is missing or has the wrong shape (the file is left alone).
- `data.<key>: null` means the export was switched off in the app: the receiver removes the file,
  as the app removes it from iCloud.
- An older receiver merges these as a summary with no metrics and answers 200, so the app cannot
  tell; an unknown `type` is still ignored by this one.

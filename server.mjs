#!/usr/bin/env node
// MetricBridge — MCP server (zero-dependency, stdio JSON-RPC 2.0).
//
// Exposes your exported Apple Health data to any MCP-compatible agent
// (Claude Desktop, OpenClaw, Hermes, Cursor, …). Local-first by default.
//
//   HEALTH_DATA_DIR=/path/to/icloud/folder node server.mjs      # reads .health-cache.json
//   node server.mjs --demo                                      # synthetic dataset, no data needed
//   node server.mjs --doctor                                    # human-readable diagnostics
//   node server.mjs status --max-age 24                         # freshness gate for cron (exit 0/1)
//   node server.mjs receive                                     # standalone LAN receiver, no MCP
//
// Protocol: MCP over stdio — newline-delimited JSON-RPC 2.0. stdout is reserved
// for protocol messages; all logging goes to stderr. The CLI subcommands above run
// INSTEAD of the protocol loop, so their stdout is theirs to print to.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as store from './healthstore.mjs';
import * as ev from './events.mjs';
import { PROMPTS } from './prompts.mjs';
import { DEMO } from './demo.mjs';
import * as garmin from './garmin.mjs';
import * as hevy from './hevy.mjs';

const SERVER = { name: 'health-export-ai', version: '1.17.0' };
const DEFAULT_PROTOCOL = '2025-06-18';
const log = (...a) => process.stderr.write('[mcp] ' + a.join(' ') + '\n');

// ~25,000 tokens at the usual ~4 chars/token, matching Claude Code's MAX_MCP_OUTPUT_TOKENS default.
// Override with HEALTH_MAX_RESULT_CHARS when a host allows more.
// A NON-NUMERIC override used to disable the gate entirely: Number("200k") is NaN, and every
// `wireChars > NaN` comparison is false, so an unbounded result shipped. Fall back to the default
// rather than trusting whatever was set.
const BUDGET_CHARS = (() => {
  const raw = process.env.HEALTH_MAX_RESULT_CHARS;
  const n = raw == null ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 100000;
})();

// ---- tool definitions ----------------------------------------------------
const DATE = { type: 'string', description: 'YYYY-MM-DD' };
const GRANULARITY = {
  type: 'string', enum: ['auto', 'day', 'week', 'month', 'quarter', 'year'],
  description: "Roll daily values up before returning them. 'auto' (default) picks the finest granularity that fits the response budget, so a multi-year range returns monthly points instead of thousands of daily ones.",
};
const LIMIT = { type: 'integer', description: 'Maximum data points to return (default 365, max 3000). The server rolls up rather than truncating.' };
const EXCLUDE_TRAVEL = {
  type: 'boolean',
  description: 'Drop days on which a timezone change landed (health-days.json): those days were not 24 hours long, so their totals are stretched or shortened by the clock. The answer reports how many days were excluded and why.',
};
// Data-heavy tools declare a larger persist-to-disk threshold so a legitimately big answer is
// written to a file and referenced, instead of being cut off mid-JSON.
const BIG_RESULT_META = { 'anthropic/maxResultSizeChars': 400000 };
// Every read tool is a pure read over local files: nothing is written, repeated calls with the
// same arguments return the same answer (until the iOS app rewrites a file), and no tool reaches
// beyond the configured data dir. Declared once and attached to every tool that does not declare
// its own. The two exceptions are add_event and remove_event (1.8.0), which write one file,
// health-events-agent.json, and nothing else: never Apple Health, never a file the app writes.
const ANNOTATIONS = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
const WRITE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const REMOVE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const TOOLS = [
  {
    name: 'get_mcp_status',
    description: 'Health check: data source, how many metrics/workouts are available, which optional context files exist, the most recent data date, a compact `freshness` block (its `state` is stale_copy, with a `stale_copy` list, when this machine holds an older copy of the export than the phone last wrote), and a `recompute` summary of past days rebuilt after late-arriving samples (with any days too old to rebuild; `supported: null` when the cache cannot tell). Call this first to confirm the bridge is connected. The result also includes `app.unlockUrl` and `app.appStoreUrl`, the website and App Store page of the companion iOS app that writes the export; both links carry fixed campaign attribution labels.',
    inputSchema: { type: 'object', properties: {} },
    handler: () => store.status(),
  },
  {
    name: 'get_freshness',
    description: `How current the exported files are, so you can decide whether to trust what you read or ask the user to refresh. \`stale\` is judged on the core files (the daily cache and health-sessions.json), never on the hourly intraday file: true when their newest write is older than \`stale_after_hours\` (default ${store.DEFAULT_STALE_AFTER_HOURS}, or HEALTH_STALE_AFTER_HOURS, or your maxAgeHours), or when this machine holds a stale copy. \`state\` is fresh, stale, stale_copy, no_data, locked or demo. stale_copy means the phone's manifest (.health-manifest.json) or iCloud says the phone wrote a newer version of a core file than the one on this machine (\`stale_copy\` lists each file with localWrittenAt, phoneWrittenAt and reason); relay the recommendation, which says how to make iCloud Drive download it. Also returns \`age_hours\`, \`as_of\` (when the phone wrote the daily cache), \`last_data_date\`, \`data_lag_days\`, per-file write times with each file's match against the manifest, \`stale_files\`, \`manifest_behind\` (the manifest lags the data, not stale), \`sessions_last_night\` (present or absent; without a manifest, advisory only, people skip nights) and, on a Mac, an advisory \`icloud\` status per core file. Same rule as the \`status --max-age\` cron gate. When no export is found, \`recommendation\` also names the companion iOS app's App Store page and website (the same links as \`app.appStoreUrl\` and \`app.unlockUrl\`); when the newest readable export is older than the server's own window (not a stricter maxAgeHours), it names the website. Both carry fixed campaign labels. Cheap: call it again before a long analysis.`,
    inputSchema: {
      type: 'object',
      properties: {
        maxAgeHours: { type: 'number', exclusiveMinimum: 0, maximum: 8760, description: `Treat the data as stale when the newest write is older than this many hours (greater than 0, at most 8760). Default ${store.DEFAULT_STALE_AFTER_HOURS}, or HEALTH_STALE_AFTER_HOURS when set.` },
      },
    },
    handler: (a) => store.freshness({ maxAgeHours: a.maxAgeHours }),
  },
  {
    name: 'list_metrics',
    description: 'List every available Apple Health metric with its unit, day count, and date range. Use this to discover metric names before querying.',
    inputSchema: { type: 'object', properties: {} },
    // structuredContent must be a JSON object (MCP spec) — wrap the list so strict
    // clients (e.g. opencode) accept it rather than rejecting a top-level array.
    handler: async () => ({ metrics: await store.listMetrics() }),
  },
  {
    name: 'get_health_metrics',
    description: "Get values for a metric (or all metrics) over an optional date range, with an aggregate (avg/sum/min/max/latest). The core data-retrieval tool. Every result carries a `coverage` block giving the metric's real firstDate/lastDate/days: check it before trusting a long window, and note that `aggregate` is always computed over the full range even when `points` are rolled up. Single-metric answers also list any logged point events inside the window as segmentBoundaries. For blood_pressure_systolic or blood_pressure_diastolic at day granularity, the individual readings behind the daily mean are attached as `readings` [{t, systolic, diastolic, source, manual}] when the app exported them (health-readings.json), the most recent 150 in range, with `readingsOmitted` counting the rest. A day the app rebuilt after samples arrived late (or were deleted) carries `recomputed_at`, and a metric with rebuilt or possibly stale past days carries a `recompute` block (backfilled_days, recomputed_at, capped); untouched days carry neither. Two more names read the iOS app\'s own daily estimates (health-scores.json, opt-in in the app, listed by list_metrics when present): `readiness` (0 to 100, 50 = the person\'s usual; each day with confidence, the inputs used with value, baseline and z, and the inputs missing with the reason) and `training_load` (acute and chronic load in AU over 7 vs the 28 days before, their ratio, the band, heart-rate zones, and atl/ctl/tsb as the exponentially weighted convention). Ask for them by name; they are estimates, not a diagnosis, and the ratio is not an injury predictor.",
    inputSchema: {
      type: 'object',
      properties: {
        metric: { type: 'string', description: 'Metric name, e.g. step_count, heart_rate, sleep_analysis. Omit for all.' },
        start: DATE, end: DATE,
        aggregation: { type: 'string', enum: ['avg', 'sum', 'min', 'max', 'latest'] },
        granularity: GRANULARITY, limit: LIMIT,
        detail: { type: 'boolean', description: 'At day granularity, add each day\'s metadata from a live source (Garmin Connect) as `meta`: HRV status and baseline, sleep window, score qualifiers and naps, every weigh-in of the day, Body Battery feedback, the day\'s clock window and trip. Off by default; the answer then says how many days carry it. Use with a narrower range.' },
        filterDays: {
          type: 'object',
          description: 'Restrict to days covered by matching logged events (health-events.json and health-events-agent.json): endDate ranges cover every day inclusive, point events cover their single day, negate:true keeps only days NOT covered. The answer states how many days matched. Example: HRV on night-shift blocks vs days off.',
          properties: {
            eventType: { type: 'string', description: 'Event type to match, e.g. shift, medication, travel.' },
            eventTag: { type: 'string', description: 'Event tag to match, e.g. nights.' },
            negate: { type: 'boolean', description: 'Keep only days NOT covered by matching events.' },
          },
        },
      },
    },
    _meta: BIG_RESULT_META,
    handler: (a) => store.getHealthMetrics(a),
  },
  {
    name: 'get_trends',
    description: 'Compare the most recent N-day window against the prior N days for a metric: change, percent change and direction (up/down/flat). Also returns `daysAvailable` and `windowSatisfied`: if windowSatisfied is false the file does not hold enough history for the window you asked for, and the comparison is over less data than requested. Logged point events inside the compared span are listed as segmentBoundaries.',
    inputSchema: {
      type: 'object',
      properties: {
        metric: { type: 'string' },
        window: { type: 'integer', description: 'days per window (default 7)' },
        excludeTravelDays: EXCLUDE_TRAVEL,
      },
      required: ['metric'],
    },
    handler: (a) => store.getTrends(a),
  },
  {
    name: 'compare_periods',
    description: 'Compare a metric between two arbitrary date periods (A vs B): each aggregate plus the change and percent change. Pass periodA/periodB explicitly, or pass anchor {eventId, days} to build both periods around a logged event (the before/after question, with the event day excluded from both sides).',
    inputSchema: {
      type: 'object',
      properties: {
        metric: { type: 'string' },
        periodA: { type: 'object', properties: { start: DATE, end: DATE } },
        periodB: { type: 'object', properties: { start: DATE, end: DATE } },
        anchor: {
          type: 'object',
          description: 'Build both periods around a logged event instead of passing dates: periodA is the {days} days before the event date, periodB the {days} days after, the event day itself excluded from both. Get event ids from list_events (app and agent-logged events both work). Pass either anchor or periodA/periodB, not both.',
          properties: {
            eventId: { type: 'string', description: 'Event id from list_events.' },
            days: { type: 'integer', description: 'Days on each side of the event.' },
          },
        },
        excludeTravelDays: EXCLUDE_TRAVEL,
      },
      required: ['metric'],
    },
    handler: (a) => store.comparePeriods(a),
  },
  {
    name: 'get_structured_export',
    description: "Return clean structured JSON for the chosen metrics/date range. Paginated: the result carries `nextCursor` when more metrics remain; pass it back as `cursor` for the next page. Prefer naming the metrics you need and a date range; calling it bare over a full history is a lot of data.",
    inputSchema: {
      type: 'object',
      properties: {
        metrics: { type: 'array', items: { type: 'string' } }, start: DATE, end: DATE,
        granularity: GRANULARITY, limit: LIMIT,
        cursor: { type: 'string', description: 'Opaque cursor from a previous call\'s nextCursor.' },
      },
    },
    _meta: BIG_RESULT_META,
    handler: (a) => store.getStructuredExport(a),
  },
  {
    name: 'get_intraday',
    description: "The current hour-by-hour window from the iOS app's HOURLY automations (health-intraday.json, app 1.4+): each metric's hourly points (t, v = the hour's value) plus its latest value. The window covers a 48-hour span, yesterday 00:00 local to now, and the file is REPLACED on every run, so this is a live recent view, not history; use get_health_metrics for day-level questions. Discrete metrics (heart rate, SpO2, respiratory rate, HRV, resting heart rate) carry the hour's Min and Max beside v (the hour's mean) when the app version writes them; older exports cover today only and have no Min/Max. Returns available:false with setup guidance when no hourly automation has delivered yet.",
    inputSchema: {
      type: 'object',
      properties: {
        metric: { type: 'string', description: 'Metric name to filter, e.g. heart_rate. Omit for every metric in the window.' },
      },
    },
    handler: (a) => store.getIntraday(a),
  },
  {
    name: 'query_health_data',
    description: 'Natural-language convenience: pass a question and get routed structured results. Prefer the specific tools above when you can, and call list_metrics first to see how much history exists, since this tool answers over whatever the file holds.',
    inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    handler: (a) => store.queryHealthData(a),
  },
  // ---- context tools (optional files; absence is reported, never guessed) ----
  {
    name: 'list_events',
    description: 'Logged context events: medication starts, habit changes, doctor visits, life events, shift blocks, episodes, travel, and any type a newer app adds. Merges the app\'s health-events.json with health-events-agent.json (events logged with add_event); every event carries source "app" or "agent". Optional {type, tag, start, end} filters; a range event matches a window it overlaps. Sorted ascending by date. Returns available:false when neither file exists; absence means nothing was logged or exported, not that nothing happened.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', description: 'Event type, e.g. medication, habit, visit, life, shift, episode, travel, other. Unknown types pass through and can be filtered by their stored string.' },
        tag: { type: 'string', description: 'Match events carrying this tag.' },
        start: DATE, end: DATE,
      },
    },
    handler: (a) => ev.listEvents(a),
  },
  {
    name: 'add_event',
    description: `Log a context event the user tells you about (a medication start, a habit change, a visit, a trip) so later analysis can segment around it. Writes ONLY health-events-agent.json in the export folder, never Apple Health and never a file the iOS app writes; the app shows these events read-only. Returns the stored event with its id (starting "agent-"). Idempotent: repeating a call with the same clientEventId (or, without one, the same date, type, title and endDate) returns the event already logged instead of adding a duplicate. Ask the user before logging anything they did not state. Refused in demo mode, when the folder is not writable, and on an encrypted export without HEALTH_EXPORT_PASSPHRASE (the file is sealed like the rest of the export when the passphrase is set).`,
    inputSchema: {
      type: 'object',
      properties: {
        date: { ...DATE, description: 'Local day the event happened or started, YYYY-MM-DD.' },
        type: { type: 'string', enum: ev.KNOWN_EVENT_TYPES, description: 'Event type: medication, habit, visit, life, shift, episode, travel or other. Range types (shift, travel, episode) usually carry an endDate.' },
        title: { type: 'string', description: 'Short description, e.g. "Started magnesium 300 mg". At most 200 characters.' },
        endDate: { ...DATE, description: 'Last day of a range event (inclusive), YYYY-MM-DD, not before date. Omit for a point event.' },
        note: { type: 'string', description: 'Optional longer note, at most 2000 characters.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags for filtering, e.g. ["magnesium"]. At most 20.' },
        clientEventId: { type: 'string', description: 'Optional idempotency key: the same key never logs a second event.' },
      },
      required: ['date', 'type', 'title'],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
    handler: (a) => ev.addEvent(a),
  },
  {
    name: 'remove_event',
    description: 'Remove an event that was logged with add_event (id starting "agent-", source "agent" in list_events) from health-events-agent.json. Events logged in the iOS app are refused: they are edited in the app. Removing an id that is already gone changes nothing and says so. Refused in demo mode and when the folder is not writable.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The agent event id from list_events or add_event.' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: REMOVE_ANNOTATIONS,
    handler: (a) => ev.removeEvent(a),
  },
  {
    name: 'get_profile',
    description: 'The context fields the user explicitly opted in to sharing (health-profile.json): conditions, medications, goals, allergies, notes. Returns the fields plus a presentFields list. An absent field was withheld by the user or never enabled; absence must never be read as "none".',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ev.getProfile(),
  },
  {
    name: 'get_check_ins',
    description: 'Morning check-ins the user chose to share (health-check-ins.json): per day a self-rated feeling (1 rough to 5 great), an optional note, an intention for the day and whether it happened (answered the next morning). Optional {start, end} filters. Returns the rows plus a summary (rated, averageFeeling, intentionsAnswered, intentionsMet). Opt-in in the iOS app and off by default, so available:false is the usual answer and means not shared, never "felt nothing". A self-rating is the person\'s own words, not a measurement.',
    inputSchema: { type: 'object', properties: { start: DATE, end: DATE }, additionalProperties: false },
    handler: (a) => ev.getCheckIns(a),
  },
  {
    name: 'get_workouts',
    description: 'Query the workouts cache with {activityType (a name like Running, or a raw HealthKit id like 37), start, end} filters and pagination ({limit} default 50 max 200, {cursor} from a previous nextCursor). Records are returned exactly as stored, including the newer optional keys (avgHeartRate, maxHeartRate, running dynamics, cycling power, intervals, hasRoute) when the app exported them; older caches simply lack those keys and nothing is fabricated. Also returns summary {count, byActivityType} over everything that matched. start/end match the local day of each workout: its own timeZone, else the offset in its start, else the time zone of this machine.',
    inputSchema: {
      type: 'object',
      properties: {
        activityType: { type: 'string', description: 'Activity name (e.g. Running) or raw HealthKit activity id (e.g. 37).' },
        start: DATE, end: DATE,
        limit: { type: 'integer', description: 'Workouts per page (default 50, max 200).' },
        cursor: { type: 'string', description: 'Opaque cursor from a previous call\'s nextCursor.' },
        detail: { type: 'boolean', description: 'Include each Garmin Connect workout\'s full detail under `garmin` (heart-rate and power zones, cadence, running dynamics, splits, training effect, strength sets) and every Hevy set under `strength` (without it, a per-exercise summary). Off by default; the answer says how many workouts have it. Use with a smaller limit.' },
      },
    },
    _meta: BIG_RESULT_META,
    handler: (a) => store.getWorkouts(a),
  },
  {
    name: 'get_sleep_sessions',
    description: "Clustered sleep sessions from health-sessions.json with {start, end, day} filters. Sessions are attributed to the WAKING day, matching the daily cache's sleep_analysis, so the two surfaces never disagree; a split night appears as separate sessions with the same day. Duplicate copies of one night left by older app versions (sharing an end time with, or lying inside, a longer session on the same day) are collapsed to the longer one and counted in `collapsedDuplicates`. A session with manualInBed:true was built from an In Bed entry typed into the Health app with no asleep sample. Timestamps carry the local UTC offset at the time of the sample.",
    inputSchema: {
      type: 'object',
      properties: {
        start: { ...DATE, description: 'First waking day (inclusive), YYYY-MM-DD.' },
        end: { ...DATE, description: 'Last waking day (inclusive), YYYY-MM-DD.' },
        day: { ...DATE, description: 'A single waking day, YYYY-MM-DD.' },
      },
    },
    handler: (a) => ev.getSleepSessions(a),
  },
  {
    name: 'get_strength_log',
    description: "The strength log the user keeps in the MetricBridge app (health-strength.json, opt-in, off by default): each session with its exercises and every set as entered (reps, kg, warmup or working, RPE), plus volumeKg, workingSets and an Epley bestEstimateKg per exercise, all-time records per exercise, and the routines the user saved (their own templates). Filters: {exercise (exact name, case-insensitive, e.g. \"Back squat\"), start, end (local days, inclusive)}. Sessions come oldest first; above 150 matches the most recent 150 are listed and `sessionsOmitted` counts the rest. An unknown exercise returns count 0 with `knownExercises`. Logged by hand, never read from Apple Health. When the user synced Hevy with their own key, Hevy sessions join with source \"Hevy\". When neither exists the answer is available:false, which means the user has not switched the export on, not that they do not train.",
    inputSchema: {
      type: 'object',
      properties: {
        exercise: { type: 'string', description: 'One exercise, by the exact name in the log (case-insensitive), e.g. Back squat. Omit for every exercise.' },
        start: { ...DATE, description: 'First day (inclusive), YYYY-MM-DD.' },
        end: { ...DATE, description: 'Last day (inclusive), YYYY-MM-DD.' },
      },
    },
    _meta: BIG_RESULT_META,
    handler: (a) => ev.getStrengthLog(a),
  },
  {
    name: 'list_tags',
    description: 'Tags the user logged in the iOS app (health-tags.json): lifestyle tags such as Alcohol or Sauna, and supplements such as Creatine or Magnesium, by name only and never an amount. Optional {kind: all | supplement | lifestyle, start, end}. Returns one row per tag (kind, days logged, firstDay, lastDay, most logged first) and the tag names per day. Tag export is opt-in in the app and off by default, so available:false is the usual answer and means the file was not exported, not that nothing was tagged. Treat any difference after tagged days as an association in this person\'s own data, never as evidence that a supplement works.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ev.TAG_KINDS, description: "Which tags: 'all' (default), 'supplement' or 'lifestyle'." },
        start: DATE, end: DATE,
      },
      additionalProperties: false,
    },
    handler: (a) => ev.listTags(a),
  },
  {
    name: 'get_cycle_context',
    description: 'Cycle context derived from user-logged period starts (health-cycles.json): day-in-cycle and a coarse phase label (follicular from day 1 to the observed midpoint of that cycle, luteal for the remainder; phase is null once an ongoing cycle runs past the longest logged one, or 45 days). Derived from logged periods only, never predictive, and no ovulation estimate is made. Optional {date} for a single day; default returns per-day context for the last cycle up to today (local), at most 120 days, with truncated:true when cut.',
    inputSchema: { type: 'object', properties: { date: DATE } },
    handler: (a) => ev.getCycleContext(a),
  },
  {
    name: 'correlate_metrics',
    description: "Pearson correlation between two metrics' daily values: {metricA, metricB, lag (0 to 3, default 0), start, end}. lag pairs metricA on day d with metricB on day d+lag, so lag 1 compares against the FOLLOWING day. Returns alignedPairs, r (withheld below 10 aligned pairs), and both means. The answer always carries the association-not-causation caveat; treat every r as alignment in this file, not mechanism.",
    inputSchema: {
      type: 'object',
      properties: {
        metricA: { type: 'string' },
        metricB: { type: 'string' },
        lag: { type: 'integer', description: '0 to 3 days. lag 1 pairs metricA on day d with metricB on the following day.' },
        start: DATE, end: DATE,
      },
      required: ['metricA', 'metricB'],
    },
    handler: (a) => store.correlateMetrics(a),
  },
  // ---- canonical naming and units (cross-source normalisation, first slice) ----
  {
    name: 'resolve_metric',
    description: "Look a metric name up in the canonical naming and unit table. Accepts the export's own name (step_count), a HealthKit identifier (StepCount, HKQuantityTypeIdentifierStepCount), a display title (Step Count) or a common alias (steps, hrv, spo2, weight) and returns the canonical metric, its unit (percentages are 0 to 1 fractions), the unit variants other apps use with the exact formula into the canonical unit, and whether this export holds it. Pass {value, unit} to convert one value, e.g. 180 lb to kg. A word naming several metrics (distance, calories) comes back ambiguous with candidates: nothing is guessed. RMSSD (rmssd, hrv_rmssd) resolves to its own metric, heart_rate_variability_rmssd; only converting an RMSSD value into SDNN (heart_rate_variability, Apple Health's HRV) or back is refused, because no conversion exists. get_health_metrics, get_trends, compare_periods, get_structured_export and correlate_metrics accept the same aliases and report `resolvedFrom` when they used one; other tools take the export's own names. Each daily point is the value of the source that won that day; current app builds record which source that was (`src`) and every source's own value (`by`), which the data tools pass through, rolled-up buckets included, and this tool adds a `sources` block. sourceMerge says whether this export carries that attribution (older exports do not) rather than inventing it.",
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Any spelling of a metric, e.g. steps, StepCount, Body Weight, VO2 max.' },
        value: { type: 'number', description: 'Optional value to convert into the canonical unit. Pass with unit.' },
        unit: { type: 'string', description: 'Unit of value, e.g. lb, mmol/L, degF, km, %. Unknown units are refused, never guessed.' },
      },
      required: ['name'],
    },
    handler: (a) => store.resolveMetric(a),
  },
];
const TOOL_MAP = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

// ---- JSON-RPC plumbing ---------------------------------------------------
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function result(id, res) { send({ jsonrpc: '2.0', id, result: res }); }
function error(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

// `out` receives the one response message. stdio writes it to stdout; the Streamable HTTP transport
// (httpmcp.mjs) passes its own sink and returns the message as the HTTP response body.
async function handle(msg, out = send) {
  const result = (i, res) => out({ jsonrpc: '2.0', id: i, result: res });
  const error = (i, code, message) => out({ jsonrpc: '2.0', id: i, error: { code, message } });
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  switch (method) {
    case 'initialize':
      return result(id, {
        protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL,
        capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
        serverInfo: SERVER,
        instructions: 'Apple Health export bridge. Call get_mcp_status (its `freshness` block says whether the export is stale; get_freshness has the detail), then list_metrics, then the data tools (get_health_metrics, get_trends, compare_periods, get_structured_export, get_workouts, correlate_metrics). The context tools (list_events, get_profile, get_check_ins, get_sleep_sessions, get_strength_log, get_cycle_context, list_tags) read optional files: absence is reported explicitly, never read as "no data". add_event and remove_event are the only tools that write, and only health-events-agent.json: log an event only when the user stated it. prompts/list serves ready-made analysis prompts.',
      });

    case 'notifications/initialized':
    case 'notifications/cancelled':
      return; // notifications: no response

    case 'ping':
      return result(id, {});

    case 'tools/list':
      return result(id, {
        tools: TOOLS.map(({ name, description, inputSchema, _meta, annotations }) => ({
          name, description, inputSchema,
          annotations: annotations ?? ANNOTATIONS,
          ...(_meta && { _meta }),
        })),
      });

    // Prompts are authored in prompts.mjs as a plain, JSON-serializable array (the iOS app vendors
    // the same file). Arguments substitute {{name}} placeholders; a missing optional argument
    // becomes an instruction to pick sensibly rather than a dangling template hole.
    case 'prompts/list':
      return result(id, {
        prompts: PROMPTS.map(({ name, description, arguments: args }) =>
          args && args.length ? { name, description, arguments: args } : { name, description }),
      });

    case 'prompts/get': {
      const p = PROMPTS.find((x) => x.name === params?.name);
      if (!p) return error(id, -32602, `unknown prompt: ${params?.name}`);
      const args = params?.arguments || {};
      const text = p.text.replace(/\{\{(\w+)\}\}/g, (_, k) =>
        args[k] != null && String(args[k]).length ? String(args[k]) : `(${k} not specified: pick sensibly from the data)`);
      return result(id, {
        description: p.description,
        messages: [{ role: 'user', content: { type: 'text', text } }],
      });
    }

    case 'tools/call': {
      const tool = TOOL_MAP[params?.name];
      if (!tool) return error(id, -32602, `unknown tool: ${params?.name}`);
      try {
        let out = await tool.handler(params.arguments || {});
        // Demo watermark on EVERY answer, in both copies: `demo: true` leads the structured object
        // and the text copy is prefixed. Either copy alone, screenshotted or pasted, still says
        // synthetic. The flag is injected here rather than in each store function so no future
        // tool can forget it.
        if (DEMO) out = { demo: true, ...out };
        // Compact, not pretty-printed. The spec asks a tool returning structuredContent to ALSO
        // return the serialized JSON as text for older clients, so the payload is unavoidably sent
        // twice — pretty-printing made each copy ~2x larger again for nothing.
        let text = JSON.stringify(out);
        if (DEMO) text = '[SYNTHETIC DEMO DATA] ' + text;
        // Universal budget gate. Claude Code caps tool responses at 25,000 tokens
        // (MAX_MCP_OUTPUT_TOKENS) and warns above 10,000; other hosts have their own limits. The
        // per-tool `granularity`/`limit` handling should keep results well under this, so crossing
        // it means the caller asked for something genuinely huge. Say so, with the arguments that
        // would fix it — never truncate JSON mid-structure, which yields unparseable output and an
        // agent that cannot tell a cut-off answer from a complete one.
        // Gate the WIRE size, not one copy of it. The comment above records that the payload goes
        // out twice — once as content[0].text and once as structuredContent — and the gate then
        // measured a single copy, so a 99k result sailed through a 100k budget and delivered ~198k
        // to a host that had been told 100k was the limit.
        const wireChars = text.length * 2;
        if (wireChars > BUDGET_CHARS) {
          const advice = {
            ...(DEMO && { demo: true }),
            error: 'result_too_large',
            tool: tool.name,
            chars: wireChars,
            budgetChars: BUDGET_CHARS,
            approxTokens: Math.round(wireChars / 4),
            fix: 'Narrow the request: name a single metric, pass start/end, set granularity to "month" or "year", lower limit, or page with cursor.',
          };
          log(`result too large for ${tool.name}: ${wireChars} chars on the wire (${text.length} x2)`);
          return result(id, {
            content: [{ type: 'text', text: JSON.stringify(advice) }],
            structuredContent: advice,
            isError: true,
          });
        }
        return result(id, {
          content: [{ type: 'text', text }],
          structuredContent: out,
          isError: false,
        });
      } catch (e) {
        log('tool error', tool.name, String(e?.message || e));
        return result(id, {
          content: [{ type: 'text', text: (DEMO ? '[SYNTHETIC DEMO DATA] ' : '') + `Error: ${e?.message || e}` }],
          isError: true,
        });
      }
    }

    default:
      if (!isNotification) error(id, -32601, `method not found: ${method}`);
  }
}

// ---- CLI (runs INSTEAD of the protocol loop; stdout is safe to print to) ----

// The complete file family one export can produce lives in healthstore.mjs (DATA_FILES), so doctor,
// the cron gate below and the get_freshness tool all look at exactly the same files.
const { DATA_FILES } = store;

function statFile(name) {
  try {
    const st = fs.statSync(store.dataPath(name));
    return st.isFile() ? st : null;
  } catch { return null; }
}

const fmtBytes = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;

function printHelp() {
  console.log(`health-export-mcp ${SERVER.version}
Zero-dependency MCP server for Apple Health data exported by the MetricBridge iOS app.

Usage:
  node server.mjs                     run the MCP server on stdio (the default)
  node server.mjs --demo              serve a deterministic SYNTHETIC dataset; every answer is watermarked
  node server.mjs --doctor            print a diagnostics report and exit 0
  node server.mjs status --max-age N  exit 0 if the newest write of the core files (daily cache, sleep
                                      sessions) is within N hours and no stale iCloud copy is detected,
                                      else 1 (cron gate)
  node server.mjs http                serve MCP over Streamable HTTP at /mcp instead of stdio, for clients
                                      that take a URL (the xAI API's remote MCP tool for Grok, Claude Code
                                      --transport http). Bearer token required; binds 127.0.0.1; put HTTPS
                                      (a tunnel or reverse proxy) in front before exposing it
  node server.mjs receive             run the LAN receiver standalone (no MCP; binds 127.0.0.1 by default)
  node server.mjs receive --print-systemd
                                      print a systemd user service that keeps the receiver running (Linux)
  node server.mjs garmin auth         save a Garmin Personal API key (hidden prompt or stdin), checked with Garmin first
  node server.mjs garmin sync [--days N]
                                      pull the last N days (default 30) from Garmin Connect into the local cache
  node server.mjs garmin status       what is synced, and when
  node server.mjs hevy auth           save a Hevy API key (Hevy Pro > Settings > Developer), checked with Hevy first
  node server.mjs hevy sync [--full]  pull new, edited and deleted Hevy workouts into the local cache (--full: all again)
  node server.mjs hevy status         what is synced, and when
  node server.mjs --help              this text

Environment:
  HEALTH_DATA_DIR            folder holding .health-cache.json (default: the MetricBridge iCloud
                             Drive folder on a Mac if it exists, else the current directory)
  PAIRING_SECRET             pairing code from the iOS app, when Agent pairing is on
  HEALTH_DEMO=1              same as --demo
  HEALTH_LISTEN=1            also accept LAN pushes inside the MCP process (see receiver.mjs)
  HEALTH_LISTEN_HOST/PORT    receiver bind address (default 127.0.0.1:27184) and port
  HEALTH_LISTEN_TOKEN        receiver auth token, MANDATORY on a non-loopback bind
  HEALTH_HTTP_TOKEN          bearer token for \`http\` mode, MANDATORY, 32+ characters (openssl rand -hex 32)
  HEALTH_HTTP_HOST/PORT      \`http\` bind address (default 127.0.0.1:27185)
  HEALTH_HTTP_ALLOWED_ORIGINS  comma-separated browser origins allowed in \`http\` mode (default none)
  HEALTH_HTTP_ALLOW_WRITES=1 expose add_event / remove_event over \`http\` (default: hidden, read-only)
  HEALTH_MAX_RESULT_CHARS    per-answer wire budget (default 100000)
  HEALTH_STALE_AFTER_HOURS   hours after which get_freshness reports stale (default ${store.DEFAULT_STALE_AFTER_HOURS})
  GARMIN_PERSONAL_API_KEY    Garmin Personal API key (else GARMIN_PERSONAL_API_KEY_FILE, else
                             ~/.config/garmin/connect-personal-api-key, the file Garmin's gc-personal uses)
  GARMIN_PERSONAL_API_BASE_URL  https://personal.connectapi.garmin.cn for Garmin China accounts
  HEALTH_GARMIN_DIR          where the Garmin cache and token live (default ~/.config/health-export-mcp/garmin)
  HEALTH_GARMIN_SYNC_HOURS   background Garmin sync interval while the server runs (default 6)
  HEALTH_GARMIN=0            ignore Garmin entirely
  HEVY_API_KEY               Hevy API key (else HEVY_API_KEY_FILE, else ~/.config/health-export-mcp/hevy/api-key, mode 600)
  HEALTH_HEVY_DIR            where the Hevy cache lives (default ~/.config/health-export-mcp/hevy)
  HEALTH_HEVY_SYNC_HOURS     background Hevy sync interval while the server runs (default 6)
  HEALTH_HEVY=0              ignore Hevy entirely`);
}

async function doctor() {
  const dir = store.dataPath('');
  console.log(`health-export-mcp doctor (${SERVER.version})`);
  console.log(`  node:            ${process.version}`);
  console.log(`  data dir:        ${dir}${fs.existsSync(dir) ? '' : '   (DOES NOT EXIST)'}`);
  console.log(`  chosen by:       ${store.dataDirReason}`);
  if (DEMO) console.log('  mode:            SYNTHETIC DEMO DATA (--demo / HEALTH_DEMO=1); the report below still describes the real directory');
  const p = store.pairing();
  console.log(`  pairing:         ${!p.required ? 'not required (no .health-pair.json, no PAIRING_SECRET)' : p.ok ? 'required, unlocked' : 'required, LOCKED: ' + (p.reason || 'check PAIRING_SECRET')}`);
  console.log('  files:');
  let newest = null;
  for (const name of DATA_FILES) {
    const st = statFile(name);
    if (!st) { console.log(`    ${name.padEnd(30)} absent`); continue; }
    if (!newest || st.mtimeMs > newest.mtimeMs) newest = { name, mtimeMs: st.mtimeMs };
    console.log(`    ${name.padEnd(30)} ${fmtBytes(st.size).padStart(9)}   ${new Date(st.mtimeMs).toISOString()}`);
  }
  const enc = store.encryptionStatus();
  console.log(`  encryption:      ${!enc.encrypted ? 'off (plaintext export)' : enc.passphraseConfigured ? 'on, passphrase configured' : 'on, NO PASSPHRASE: set HEALTH_EXPORT_PASSPHRASE to the passphrase from the iOS app'}`);
  let raw = null;
  try {
    raw = statFile('.health-cache.json') ? store.readJSONCached(store.dataPath('.health-cache.json'), null) : null;
  } catch (e) {
    console.log(`  cache:           cannot be read: ${e.message}`);
  }
  const meta = raw?._meta;
  console.log(`  cache schema:    ${meta?.schema ?? (raw ? '1 (no _meta: pre-1.2 app)' : 'no cache file')}${meta?.schemaMinor != null ? `.${meta.schemaMinor}` : ''}${meta?.app ? ` (app ${meta.app})` : ''}`);
  if (meta?.recompute?.capped && Object.keys(meta.recompute.capped).length) console.log(`  recompute:       days older than the ${meta.recompute.capDays ?? '?'}-day rebuild cap may be stale for: ${Object.keys(meta.recompute.capped).sort().join(', ')}`);
  try {
    const metrics = p.ok ? await store.listMetrics() : null;
    if (metrics) {
      let last = null;
      for (const m of metrics) if (m.lastDate && (!last || m.lastDate > last)) last = m.lastDate;
      console.log(`  metrics:         ${metrics.length}`);
      console.log(`  last data date:  ${last ?? 'none'}`);
    } else {
      console.log('  metrics:         unavailable while locked');
    }
  } catch (e) {
    console.log(`  metrics:         ERROR: ${e.message}`);
  }
  const core = store.newestWrite();
  console.log(`  freshness:       ${core ? `${((Date.now() - core.mtimeMs) / 3600000).toFixed(1)} hours since the newest ${core.basis === 'core_files' ? 'core ' : ''}write (${core.file})` : 'no data files present'}`);
  if (newest && core && newest.name !== core.file) console.log(`                   (newest of any file: ${newest.name}, ${((Date.now() - newest.mtimeMs) / 3600000).toFixed(1)} hours)`);
  if (p.ok) {
    const integ = store.exportIntegrity();
    const m = integ.manifest;
    console.log(`  phone manifest:  ${!m.present ? 'absent (app predates it, or no export yet)' : m.readable === false ? `present but unreadable (${m.error})` : `generation ${m.generation ?? '?'}, written ${m.writtenAt ?? '?'}`}`);
    for (const c of integ.staleCopy) console.log(`  STALE COPY:      ${c.file} (${c.reason}): this Mac ${c.localWrittenAt ?? '?'}, phone ${c.phoneWrittenAt ?? '?'}`);
    if (integ.icloud) for (const [f, v] of Object.entries(integ.icloud)) console.log(`  icloud:          ${f.padEnd(24)} ${v.status ?? 'unknown'}${v.dataless ? ', not downloaded (dataless)' : ''}`);
  }
}

// Freshness gate for cron: let a scheduled agent skip its run (and its tokens) when the phone has
// not delivered anything new. Exit code is the contract; the single line is for the log.
function statusCommand(argv) {
  const i = argv.indexOf('--max-age');
  const hours = i >= 0 ? Number(argv[i + 1]) : NaN;
  if (!Number.isFinite(hours) || hours <= 0) {
    console.log('usage: node server.mjs status --max-age <hours>');
    process.exit(2);
  }
  // store.newestWrite() (the core files) and store.exportIntegrity() (the stale-copy check) are the
  // same helpers get_freshness decides `stale` with, so the exit code and the tool answer cannot
  // drift apart. The content half of the integrity check (last night's session) reads a data file,
  // so it runs only past the pairing gate, like the tool.
  const newest = store.newestWrite();
  if (!newest) {
    console.log(`stale: no data files found in ${store.dataPath('')}`);
    process.exit(1);
  }
  const copies = store.exportIntegrity({ readContent: store.pairing().ok }).staleCopy.filter((c) => c.core);
  if (copies.length) {
    console.log(`stale: this machine holds an older copy of ${copies.map((c) => c.file).join(', ')} than the phone last wrote (${copies.map((c) => c.reason).join(', ')}); iCloud Drive has not downloaded the latest version`);
    process.exit(1);
  }
  const age = (Date.now() - newest.mtimeMs) / 3600000;
  if (age <= hours) {
    console.log(`fresh: newest write ${age.toFixed(1)}h ago (${newest.file}), within --max-age ${hours}h`);
    process.exit(0);
  }
  console.log(`stale: newest write ${age.toFixed(1)}h ago (${newest.file}) exceeds --max-age ${hours}h`);
  process.exit(1);
}

// ---- stdio loop (newline-delimited JSON) ---------------------------------

function serveStdio() {
  // Optional LAN push: when HEALTH_LISTEN=1, also accept HTTP/WebSocket pushes from the iOS app
  // (the "WebSocket" path) in THIS same process — no separate daemon. Logs only to stderr so the
  // stdio MCP stream stays clean. Token = HEALTH_LISTEN_TOKEN (the iOS pairing code).
  if (process.env.HEALTH_LISTEN === '1') {
    import('./receiver.mjs').then((r) => r.startReceiver()).catch((e) => log('receiver failed:', e.message));
  }
  startGarminSync();
  startHevySync();
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { log('bad JSON line'); continue; }
      Promise.resolve(handle(msg)).catch((e) => log('handler crash', String(e)));
    }
  });
  process.stdin.on('end', () => process.exit(0));
  log(`ready: ${TOOLS.length} tools, ${PROMPTS.length} prompts, source: ${store.sourceLabel()}`);
}

// ---- Garmin (garmin.mjs) ----
// No tool reaches the network. With a Garmin Personal API key set up, the server syncs Garmin in the
// background: at start when the local cache is missing or older than HEALTH_GARMIN_SYNC_HOURS (6),
// then on that interval while it runs. Reads stay local; get_mcp_status says when it last synced.
async function syncGarminNow({ days, env = process.env, fetchImpl, now = Date.now() } = {}) {
  if (DEMO) throw new Error('Garmin is not synced in demo mode: it would mix real data into synthetic data.');
  const k = garmin.resolveKey(env);
  if (!k.key) return { synced: false, setup: garmin.SETUP_STEPS };
  const dir = garmin.garminDir(env);
  const client = new garmin.GarminClient({ apiKey: k.key, base: garmin.baseUrl(env), dir, ...(fetchImpl && { fetchImpl }), now: () => now });
  const r = await garmin.syncGarmin({ days, client, dir, now, log });
  return { synced: true, ...r, status: garmin.status({ env, dir, now }) };
}

function startGarminSync(env = process.env) {
  if (DEMO || env.HEALTH_GARMIN === '0') return;
  let k;
  try { k = garmin.resolveKey(env); } catch (e) { log('garmin:', e.message); return; }
  if (!k.key) return;
  const hours = Math.min(Math.max(Number(env.HEALTH_GARMIN_SYNC_HOURS) || 6, 1), 168);
  let running = false, stop = false;
  const tick = async () => {
    if (running || stop) return;
    const c = garmin.loadCache(garmin.garminDir(env));
    const age = c?.syncedAt ? (Date.now() - Date.parse(c.syncedAt)) / 36e5 : Infinity;
    if (age < hours) return;
    running = true;
    try {
      // First sync reaches back 90 days; later ones refresh the last week, which catches late uploads.
      const r = await syncGarminNow({ days: c ? 7 : 90, env });
      log(`garmin: synced ${r.window?.from}..${r.window?.to} (${r.requests} requests)${r.errors ? `, ${r.errors.length} part(s) failed` : ''}`);
    } catch (e) {
      log('garmin sync failed:', e.message);
      if (e.kind === 'key_refused') stop = true;   // a refused key will not start working by itself
    } finally { running = false; }
  };
  tick();
  setInterval(tick, 15 * 60 * 1000).unref();
}

// ---- Hevy (hevy.mjs) ----
// Same shape as Garmin: no tool reaches the network; with the user's own Hevy API key the server
// syncs in the background (full the first time, then edit and delete events since the last sync).
// The interval check runs at a random minute offset per process so many servers do not hit Hevy's
// per-IP limit (1000 requests per 5 minutes) on the same minute.
async function syncHevyNow({ full = false, env = process.env, fetchImpl, now = Date.now() } = {}) {
  if (DEMO) throw new Error('Hevy is not synced in demo mode: it would mix real data into synthetic data.');
  const k = hevy.resolveKey(env);
  if (!k.key) return { synced: false, setup: hevy.SETUP_STEPS };
  const dir = hevy.hevyDir(env);
  const client = new hevy.HevyClient({ apiKey: k.key, base: hevy.baseUrl(env), ...(fetchImpl && { fetchImpl }) });
  const r = await hevy.syncHevy({ client, dir, now, full });
  return { synced: true, ...r, status: hevy.status({ env, dir, now }) };
}

function startHevySync(env = process.env) {
  if (DEMO || env.HEALTH_HEVY === '0') return;
  let k;
  try { k = hevy.resolveKey(env); } catch (e) { log('hevy:', e.message); return; }
  if (!k.key) return;
  const hours = Math.min(Math.max(Number(env.HEALTH_HEVY_SYNC_HOURS) || 6, 1), 168);
  const jitterMs = Math.floor(Math.random() * 60) * 60000;   // 0 to 59 minutes, fixed for this process
  let running = false, stop = false;
  const tick = async (first = false) => {
    if (running || stop) return;
    const c = hevy.loadCache(hevy.hevyDir(env));
    const ageMs = c?.syncedAt ? Date.now() - Date.parse(c.syncedAt) : Infinity;
    // At start a missing or stale cache syncs at once; after that, the interval plus this process's offset.
    if (ageMs < hours * 36e5 + (first ? 0 : jitterMs)) return;
    running = true;
    try {
      const r = await syncHevyNow({ env });
      log(`hevy: synced (${r.mode}, ${r.fetched.updated} updated, ${r.fetched.deleted} deleted, ${r.workouts} workouts, ${r.requests} requests)`);
    } catch (e) {
      log('hevy sync failed:', e.message);
      if (e.kind === 'key_refused') stop = true;   // a refused key will not start working by itself
    } finally { running = false; }
  };
  tick(true);
  setInterval(tick, 15 * 60 * 1000).unref();
}

async function hevyCommand(argv) {
  const sub = argv[1];
  const out = (o) => process.stdout.write(JSON.stringify(o, null, 2) + '\n');
  try {
    if (sub === 'auth') {
      const key = await readSecret('Paste your Hevy API key (Hevy > Settings > Developer; input hidden): ');
      if (!key || /\s/.test(key)) { process.stderr.write('No key, or the key contains spaces. Nothing saved.\n'); process.exit(1); }
      const client = new hevy.HevyClient({ apiKey: key, base: hevy.baseUrl() });
      await client.verify();   // checked with Hevy BEFORE it is saved
      const file = hevy.saveKey(key);
      process.stderr.write(`Hevy accepted the key. Saved to ${file} (readable only by you).\nThe MCP server now syncs Hevy by itself; to pull now, run \`npx health-export-mcp hevy sync\`.\n`);
      process.exit(0);
    } else if (sub === 'sync') {
      const r = await syncHevyNow({ full: argv.includes('--full') });
      out(r); process.exit(r.synced ? 0 : 1);
    } else if (sub === 'status') {
      out(hevy.status()); process.exit(0);
    }
    process.stderr.write('Usage: health-export-mcp hevy auth | sync [--full] | status\n');
    process.exit(2);
  } catch (e) {
    process.stderr.write(`Hevy: ${e.message}\n`);
    process.exit(1);
  }
}

async function readSecret(prompt) {
  if (!process.stdin.isTTY) {
    let data = '';
    for await (const c of process.stdin) data += c;
    return data.trim();
  }
  process.stderr.write(prompt);
  process.stdin.setRawMode(true);
  let key = '';
  return await new Promise((resolve) => {
    process.stdin.on('data', (b) => {
      for (const ch of b.toString('utf8')) {
        if (ch === '\r' || ch === '\n') { process.stdin.setRawMode(false); process.stdin.pause(); process.stderr.write('\n'); resolve(key.trim()); return; }
        if (ch === '\u0003') { process.stdin.setRawMode(false); process.exit(130); }
        if (ch === '\u007f') key = key.slice(0, -1); else key += ch;
      }
    });
  });
}

async function garminCommand(argv) {
  const sub = argv[1];
  const out = (o) => process.stdout.write(JSON.stringify(o, null, 2) + '\n');
  try {
    if (sub === 'auth') {
      const key = await readSecret('Paste your Garmin Personal API key (input hidden): ');
      if (!key || /\s/.test(key)) { process.stderr.write('No key, or the key contains spaces. Nothing saved.\n'); process.exit(1); }
      const dir = garmin.garminDir();
      const client = new garmin.GarminClient({ apiKey: key, base: garmin.baseUrl(), dir });
      await client.token({ force: true });   // verified with Garmin BEFORE it is saved
      const file = garmin.saveKey(key);
      process.stderr.write(`Garmin accepted the key. Saved to ${file} (readable only by you).\nThe MCP server now syncs Garmin by itself; to pull now, run \`npx health-export-mcp garmin sync\`.\n`);
      process.exit(0);
    } else if (sub === 'sync') {
      const i = argv.indexOf('--days');
      const r = await syncGarminNow({ days: i > 0 ? Number(argv[i + 1]) : undefined });
      out(r); process.exit(r.synced ? 0 : 1);
    } else if (sub === 'status') {
      out(garmin.status()); process.exit(0);
    }
    process.stderr.write('Usage: health-export-mcp garmin auth | sync [--days N] | status\n');
    process.exit(2);
  } catch (e) {
    process.stderr.write(`Garmin: ${e.message}\n`);
    process.exit(1);
  }
}

// Importable on purpose (tests read TOOLS/SERVER; a future embedder reads handle): the protocol
// loop and the CLI run only when this file IS the entry point, mirroring receiver.mjs.
// `npx pkg` and `npm i -g pkg` BOTH invoke the bin through a SYMLINK, so process.argv[1] is the
// link (…/node_modules/.bin/health-export-mcp) while import.meta.url is the real file. Comparing
// the two directly made this false under npx: the protocol loop never started, the process exited
// 0 with no stdout and no stderr, and an MCP client saw only "connection closed" ~700 ms in.
// Reported 2026-08-19 by a user whose client failed four times in a row, working only when he
// bypassed the shim with a direct `node …/server.mjs`. Resolve BOTH sides to real paths.
const IS_MAIN = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;          // argv[1] deleted mid-flight, or an unreadable path: not the entry point
  }
})();
if (IS_MAIN) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    process.exit(0);
  } else if (argv.includes('--doctor')) {
    await doctor();
    process.exit(0);
  } else if (argv[0] === 'status') {
    statusCommand(argv);
  } else if (argv[0] === 'garmin') {
    await garminCommand(argv);
  } else if (argv[0] === 'hevy') {
    await hevyCommand(argv);
  } else if (argv[0] === 'http') {
    // Streamable HTTP instead of stdio. Same handle(), same tools; write tools hidden unless
    // HEALTH_HTTP_ALLOW_WRITES=1. Refuses to start without a strong token.
    const { startHttpServer } = await import('./httpmcp.mjs');
    const writeTools = TOOLS.filter((t) => t.annotations && t.annotations.readOnlyHint === false).map((t) => t.name);
    if (!startHttpServer({ handle, writeTools, log })) process.exit(1);
    if (process.env.HEALTH_LISTEN === '1') {
      import('./receiver.mjs').then((r) => r.startReceiver()).catch((e) => log('receiver failed:', e.message));
    }
    startGarminSync();
    startHevySync();
    log(`ready (http): ${TOOLS.length} tools, ${PROMPTS.length} prompts, source: ${store.sourceLabel()}`);
  } else if (argv[0] === 'receive') {
    // Standalone receiver: no MCP stdio, just the LAN listener. receiver.mjs binds 127.0.0.1
    // unless HEALTH_LISTEN_HOST says otherwise, and refuses a non-loopback bind without a token.
    const r = await import('./receiver.mjs');
    if (argv.includes('--print-systemd')) {
      // Printed, never installed: the person reads the service file and runs the lines themselves.
      process.stdout.write(r.systemdSetup() + '\n');
      process.exit(0);
    }
    if (!r.startReceiver()) process.exit(1);
  } else {
    serveStdio();
  }
}

export { TOOLS, SERVER, ANNOTATIONS, WRITE_ANNOTATIONS, REMOVE_ANNOTATIONS, handle, syncGarminNow, syncHevyNow };

# health-export-mcp

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-philipad-health-export-mcp-8b786689/badge.svg)](https://www.tensorblock.co/mcp/servers/github-philipad-health-export-mcp-8b786689)

**An MCP server for your own Apple Health data.** 194 metrics, 21 tools (19 read-only, plus two that log events to their own file) and 23 prompts over local stdio, with zero dependencies, no account and no server of ours in the path. Your agent gets JSON with units, date ranges and coverage, and answers from your numbers.

<p align="center">
  <a href="https://www.npmjs.com/package/health-export-mcp"><img alt="npm" src="https://img.shields.io/npm/v/health-export-mcp?color=cb3837" /></a>
  <a href="https://github.com/PhilipAD/health-export-mcp/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/PhilipAD/health-export-mcp/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="SECURITY.md"><img alt="npm provenance" src="https://img.shields.io/badge/npm-provenance-2ea44f" /></a>
  <img alt="dependencies: 0" src="https://img.shields.io/badge/dependencies-0-2ea44f" />
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue" /></a>
  <a href="https://glama.ai/mcp/servers/PhilipAD/health-export-mcp"><img alt="Glama score" src="https://glama.ai/mcp/servers/PhilipAD/health-export-mcp/badges/score.svg" /></a>
</p>

Docs and per-client config: **[healthexport.dev/mcp](https://www.healthexport.dev/mcp/)** · agents can run the setup from **[SKILL.md](https://www.healthexport.dev/SKILL.md)** · privacy: the server reads a local file and makes no network requests, so your health data never reaches us or a cloud AI through it.

## Install: one command

```bash
claude mcp add health-export -- npx -y health-export-mcp
```

On a Mac that is the whole install: since 1.7.3 the server finds the MetricBridge app's iCloud Drive folder by itself. On Windows or Linux, or for an export in another folder, add `--env "HEALTH_DATA_DIR=/path/to/folder"` before the `--`. Needs Node.js 18 or later. **Claude Desktop:** open [`health-export.mcpb`](https://github.com/PhilipAD/health-export-mcp/releases/latest/download/health-export.mcpb) instead (no JSON, no Node on your PATH). Cursor, VS Code, opencode, OpenClaw, Hermes: [AGENTS.md](AGENTS.md).

Then ask *"Use health-export: how did my HRV this week compare with last week?"* The agent calls `get_trends` and gets numbers that carry their own provenance: unit, exact date ranges, whether each window was complete, and how much history the export holds. This is the real output on 1.7.3 (from the built-in `--demo` dataset, which is synthetic so it can be published; a real export answers with the same fields and without the watermark):

```json
[SYNTHETIC DEMO DATA] {"metric":"heart_rate_variability","unit":"ms","window":7,"recent":50.859,"prior":51.306,
 "change":-0.447,"changePercent":-0.871,"direction":"flat","recentRange":{"from":"2026-08-12","to":"2026-08-18"},
 "recentDays":7,"priorDays":7,"windowSatisfied":true,"coverage":{"firstDate":"2025-07-15","lastDate":"2026-08-18","days":400}}
```

**No iPhone yet?** `claude mcp add health-export-demo -- npx -y health-export-mcp --demo` serves that watermarked synthetic dataset, so you can try every tool in 30 seconds before installing anything on a phone.

## Use your real data (about 5 minutes the first time, needs an iPhone)

1. **Export.** Install [MetricBridge](https://apps.apple.com/app/apple-store/id6784185201?pt=129083290&ct=githubreadme&mt=8&ppid=2c28f88a-d94f-48f9-8e6a-74a8d89ce66e) on the iPhone, allow Health read access and tap **Export now**. It writes `.health-cache.json` to iCloud Drive (or a folder, or your LAN). The app has a 7-day free trial, then one purchase ($24.99), no subscription. This server is MIT and free.
2. **Connect.** The one command above (Claude Code), the `.mcpb` (Claude Desktop), or the block for your client in [AGENTS.md](AGENTS.md).
3. **Check it arrived.** `npx -y health-export-mcp --doctor` prints the folder it chose and why, each file's age, and freshness. iCloud can take a few minutes to bring a new export to the Mac.

<p align="center">
  <img src="assets/architecture.svg" alt="Apple Health exports to iCloud, a folder, or your LAN; health-export-mcp reads it and serves 21 tools to your AI agent" width="100%" />
</p>

---

## What is health-export-mcp?

It's an MCP server that turns your Apple Health export into tools your AI agent can query in natural language: HRV, sleep, resting heart rate, steps, workouts, VO₂ max and 180+ more.

- **Who it's for:** anyone who wants their AI to reason over their *real* health data instead of a stale CSV.
- **What it isn't:** a cloud service. There's no developer server in the path, your data goes only where *you* point it.
- **Setup:** point the server at your exported data and add it to your AI client.
- **Where the data comes from:** the [MetricBridge](https://www.healthexport.dev) iOS app (formerly Health Export AI), [available on the App Store](https://apps.apple.com/app/apple-store/id6784185201?pt=129083290&ct=githubreadme&mt=8&ppid=2c28f88a-d94f-48f9-8e6a-74a8d89ce66e), writes the export this server reads. The server still reports itself as `health-export-ai` in `serverInfo`, and the npm package and repository names are unchanged.

> **Just exported and the Mac has not seen it yet?** iCloud can take a few minutes to sync the
> file across, so a check 60 seconds after tapping Run in the app can still show the old
> timestamp. `get_mcp_status` reports `lastDataDate` and the intraday `lastWrite`, which is the
> quickest way to tell "still syncing" from "never arrived".

> **Try it with no iPhone needed:** `npx -y health-export-mcp --demo` (or `node server.mjs --demo` in a clone) serves a deterministic synthetic dataset (400 days, workouts, events, sleep sessions) with every answer watermarked as synthetic. Or run `npm test` to write a sample cache and exercise every tool.

---

## Connect Apple Health to your AI agent: quickstart

### 1. Get your Apple Health data flowing

The companion iOS app **[MetricBridge](https://www.healthexport.dev)** exports your Apple Health data, read-only, automatic, private. For this MCP server, export to a destination it can read:

<p align="center"><a href="https://apps.apple.com/app/apple-store/id6784185201?pt=129083290&ct=githubreadme&mt=8&ppid=2c28f88a-d94f-48f9-8e6a-74a8d89ce66e"><img alt="Download MetricBridge on the App Store" src="https://img.shields.io/badge/Download_on_the-App_Store-0D96F6?style=for-the-badge&logo=apple&logoColor=white" height="38" /></a></p>

| Destination | Notes |
|---|---|
| **iCloud Drive** (default) | Your Mac reads the synced folder automatically |
| **Local folder** | Any folder that syncs to your Mac (Dropbox, Google Drive, OneDrive, …) |
| **LAN** (HTTP / WebSocket) | Direct push to the server, great over Tailscale. Carries the daily summary, your workouts (merged into `.health-workouts-cache.json`), sleep sessions, time zones and events (since 1.12) and, when you switch on Settings > Local network > Strength log, the strength log (written to `health-strength.json`), and, when you switch on Readiness and training load, the app's daily estimates (since 1.15, written to `health-scores.json`). Since 1.18 it keeps everything the iCloud copy has: `_meta` (Apple Watch worn state, licence marker), `lo` / `hi`, `stale` / `asOf`, `v: null` days, workout `intervals` and `distancesByType`, and it takes the profile, cycles, tags, check-ins, readings and intraday documents |

> Using a non-MCP tool (ChatGPT, n8n, Home Assistant)? The app can also POST to a **webhook** those tools read directly, see [Works with](#works-with-claude-cursor-chatgpt-openclaw-hermes).

### 2. Add the server to your agent

**Fastest, one command (Claude Code):**

```bash
claude mcp add health-export -- npx -y health-export-mcp
# Windows, Linux, or an export outside iCloud Drive:
claude mcp add health-export --env "HEALTH_DATA_DIR=/path/to/folder" -- npx -y health-export-mcp
```

Everything before `--` is an option for `claude mcp add`, everything after it is the command that starts the server. On a Mac the server reads the app's iCloud Drive folder when `HEALTH_DATA_DIR` is unset (1.7.3+); if you set it to that folder by hand, double-quote it (the folder name contains a space) and use `$HOME`, because a quoted `~` is not expanded by the shell. Add `--scope user` to make the server available in every project (the default scope is the current project only). Check it with `claude mcp list`.

**Claude Desktop** (`~/Library/Application Support/Claude/claude_desktop_config.json`), and any client that takes an `mcpServers` block:

```json
{
  "mcpServers": {
    "health-export": {
      "command": "npx",
      "args": ["-y", "health-export-mcp"]
    }
  }
}
```

> Off a Mac, or for another folder, add `"env": { "HEALTH_DATA_DIR": "/path/to/folder" }` to the entry (a leading `~` is expanded by the server). `npx -y` fetches the published package at run time without an install prompt (npm verifies package integrity), so it runs anywhere with no clone or absolute path. The server expands a leading `~` in `HEALTH_DATA_DIR` itself, so the JSON form can keep it. Prefer to pin a vetted local checkout instead? Use `"command": "node", "args": ["REPLACE_WITH_ABSOLUTE_PATH/server.mjs"]`, get the path with `node -e "console.log(process.cwd()+'/server.mjs')"` inside the repo.
> Or skip JSON entirely, drag **`health-export.mcpb`** into **Claude Desktop → Settings → Extensions**.

**Auto-configure from a clone:**

```bash
git clone https://github.com/PhilipAD/health-export-mcp.git
cd health-export-mcp
node apply-mcp-config.mjs     # detects installed clients and writes the config for you
```

**Cursor / VS Code:** `node gen-deeplinks.mjs` prints one-click install links.
**opencode / OpenClaw / Hermes:** see **[AGENTS.md](AGENTS.md)** for the exact block, same shape, one per client.

### 3. Ask your agent

Restart the client and try:

> *"Use health-export: what's my average HRV this week vs last week?"*

---

## Works with Claude, Cursor, ChatGPT, OpenClaw, Hermes

| Client / Agent | Integration | How |
|---|---|---|
| **Claude Code** | Native MCP | `claude mcp add ... -- npx -y health-export-mcp` |
| **Claude Desktop** | Native MCP | `.mcpb` bundle, or `mcpServers` block |
| **Cursor** | Native MCP | One-click deeplink, or `~/.cursor/mcp.json` |
| **opencode** | Native MCP | `opencode.json` `mcp` block |
| **OpenClaw** | Native MCP | Add the server block to your MCP config |
| **Hermes Agent** | Native MCP | `mcp_servers` entry in `~/.hermes/config.yaml` |
| **VS Code** (Copilot / Continue) | Native MCP | One-click deeplink |
| **Grok (xAI API remote MCP)** | Streamable HTTP | `node server.mjs http` behind HTTPS, see [Remote MCP](#remote-mcp-streamable-http-grok-and-url-only-clients) |
| **ChatGPT · Gemini · Grok app** | Webhook* | Consume the app's webhook export |
| **n8n · Home Assistant** | Webhook* | Trigger automations on the exported JSON |

<sub>*Local MCP clients query this server over stdio. Clients that only take a URL can reach it over Streamable HTTP (`node server.mjs http`, 1.16+). ChatGPT / Gemini / n8n / Home Assistant otherwise consume the same Apple Health data via the iOS app's token-authenticated **webhook** export.</sub>

## Remote MCP (Streamable HTTP): Grok and URL-only clients

stdio needs the client to launch the server on the same machine. Since 1.16, `node server.mjs http` serves the same tools over [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#streamable-http) at `/mcp`, for clients that take a URL, such as the xAI API's [remote MCP tool](https://docs.grok.com/developers/tools/remote-mcp) (a Grok bot you build) or `claude mcp add --transport http`.

```bash
export HEALTH_HTTP_TOKEN="$(openssl rand -hex 32)"   # mandatory, 32+ characters; keep it secret
npx -y health-export-mcp http                        # http://127.0.0.1:27185/mcp, read-only
```

Run it on the machine that holds the export (a Mac with the app's iCloud Drive folder needs no `HEALTH_DATA_DIR`), then put HTTPS in front of it: a tunnel (Cloudflare Tunnel, Tailscale Funnel, ngrok) or your own reverse proxy pointing at `127.0.0.1:27185`. A remote client needs a public `https://` URL; Grok refuses localhost and private addresses.

Grok, through the xAI Responses API:

```json
"tools": [{
  "type": "mcp",
  "server_url": "https://health.example.com/mcp",
  "server_label": "health",
  "authorization": "<HEALTH_HTTP_TOKEN>"
}]
```

Claude Code: `claude mcp add --transport http health-export https://health.example.com/mcp --header "Authorization: Bearer <HEALTH_HTTP_TOKEN>"`.

What this mode does and does not do:

- **Bearer token, always.** In the default mode every request needs `Authorization: Bearer <HEALTH_HTTP_TOKEN>`. There is no unauthenticated mode, even on loopback, and it refuses to start without a token of 32+ characters. With `HEALTH_HTTP_OAUTH=1` the bearer is an OAuth access token, and `HEALTH_HTTP_TOKEN` when that is also set.
- **Read-only by default.** `add_event` and `remove_event` are hidden and refused over HTTP unless `HEALTH_HTTP_ALLOW_WRITES=1`.
- **Browsers refused.** A request with an `Origin` header gets 403 unless that origin is in `HEALTH_HTTP_ALLOWED_ORIGINS` (DNS-rebinding protection, as the spec requires). Server-to-server callers send no Origin.
- **Binds 127.0.0.1** (`HEALTH_HTTP_HOST` / `HEALTH_HTTP_PORT` change it). It speaks plain HTTP; HTTPS is the tunnel's or proxy's job.
- **Stateless.** One JSON-RPC message per POST, answered as `application/json`; no session id, no SSE stream (GET answers 405).
- **Static bearer by default.** Clients that accept a header or token (the xAI API, Claude Code, scripts) use `HEALTH_HTTP_TOKEN`. Connector dialogs that sign in with OAuth use the opt-in mode below.
- `HEALTH_LISTEN=1` and Garmin sync work in this mode as they do on stdio.

Anyone with the URL and the token can read your health data, so treat the token like a password, rotate it by restarting with a new one, and stop the tunnel when you do not need it. Prefer the webhook if you would rather not run a server at all: the iOS app pushes the data to your endpoint instead.

### OAuth 2.1 (opt-in)

Set `HEALTH_HTTP_OAUTH=1` to serve an OAuth 2.1 authorization server in front of the same `/mcp` handler. The default mode above stays a static bearer when the variable is unset. This is the path for a connector that discovers an authorization server, registers itself, and signs the user in (PKCE, no pasted token).

```bash
export HEALTH_HTTP_OAUTH=1
export HEALTH_HTTP_BASE_URL="https://health.example.com"   # public origin, no path, no trailing slash
export HEALTH_OAUTH_OWNER_LOGINS="you@example.com"        # Tailscale logins allowed to approve
export HEALTH_HTTP_TOKEN="$(openssl rand -hex 32)"        # optional; also accepted as a static bearer
npx -y health-export-mcp http                              # http://127.0.0.1:27185/mcp
```

Environment:

| Variable | Role |
|---|---|
| `HEALTH_HTTP_OAUTH=1` | Turn the authorization server on. Any other value leaves HTTP in static-bearer mode. |
| `HEALTH_HTTP_BASE_URL` | Public origin clients use, no path and no trailing slash. This is the issuer. Tokens are bound to the resource `{base}/mcp`. Include the port when the public URL has one (`https://host.ts.net:10000`). Unset, the issuer is `http://HOST:PORT`, which is right only when clients use that exact origin. |
| `HEALTH_OAUTH_OWNER_LOGINS` | Comma-separated Tailscale logins (`Tailscale-User-Login`) allowed to approve. Comparison is case-insensitive. Empty: nobody can approve, and the process logs that. |
| `HEALTH_HTTP_TOKEN` | Optional in this mode. When set it must be at least 32 characters and is accepted as a static bearer next to OAuth access tokens. A shorter value refuses startup. Unset: only OAuth access tokens are accepted. |
| `HEALTH_OAUTH_STATE_FILE` | File for the client registry and refresh-token hashes. Mode `0600`. Default: `~/.config/health-export-mcp/oauth-state.json`. |
| `HEALTH_OAUTH_SECRETS_DIR` | Directory for that file when `HEALTH_OAUTH_STATE_FILE` is unset. |
| `HEALTH_HTTP_HOST`, `HEALTH_HTTP_PORT`, `HEALTH_HTTP_ALLOWED_ORIGINS`, `HEALTH_HTTP_ALLOW_WRITES` | Same as static-token mode. |

The process checks the client bearer, then replaces `Authorization` with a random token that lives only in that process, and `httpmcp.mjs` checks that. The client token is dropped on the way in. `SIGTERM` and `SIGINT` flush the state file before exit.

Approval uses the identity headers Tailscale injects. A request whose `Tailscale-User-Login` is an owner gets a one-tap consent screen. A public Funnel request (`Tailscale-Funnel-Request`) waits; the owner opens the approval link on a tailnet device and confirms a 4-digit code. The consent page tells the owner the app is unverified (dynamic registration) and shows where the browser will return.

On `initialize`, `serverInfo` keeps `name: "health-export-ai"` and gains `title: "MetricBridge"`, `websiteUrl: "https://healthexport.dev"`, and `icons` pointing at `{base}/oauth/logo.png` (512×512, `logo-512.png`, the rendition of `assets/icon.png` the consent pages and discovery `logo_uri` use). Discovery and the logo send `Access-Control-Allow-Origin: *`. `/mcp` stays origin-gated.

The authorization server, in `oauth.mjs`:

- Authorization code with PKCE S256. Redirects include `iss` (RFC 9207).
- Protected-resource and authorization-server metadata (RFC 9728, RFC 8414), including the `/mcp` suffix forms, and `/.well-known/openid-configuration`.
- Dynamic client registration, `POST /oauth/register` (RFC 7591): `none`, `client_secret_basic`, or `client_secret_post`.
- Resource binding (RFC 8707). The resource is `{base}/mcp`. A request that sends the bare base URL is canonicalized to that; anything else is `invalid_target`.
- Revocation, `POST /oauth/revoke` (RFC 7009). The response is 200, including for an unknown token, and a token this client owns revokes the whole family.
- Refresh tokens rotate. Reuse of a rotated refresh token, or replay of an authorization code, revokes the family (the refresh tokens and the live access tokens). A family cannot be refreshed after 90 days.
- Per-IP limits on register, authorize, token, and revoke. The address is the first `X-Forwarded-For` hop, otherwise the socket address.
- The only scope is `health:read`.
- The state file holds clients and refresh-token hashes. Access tokens stay in memory. Do not commit the file. `secrets/` and `oauth-state.json` are gitignored for a checkout-local path.

`GET /healthz` needs no credential. It reports uptime and OAuth counts (clients, live access tokens, refresh tokens) and no health data.

`HEALTH_LISTEN=1` and Garmin sync work in this mode as they do on stdio.

---

## The 21 MCP tools

Full reference with request/response examples: **[healthexport.dev/mcp](https://www.healthexport.dev/mcp/#tools)**.

| Tool | What it does |
|---|---|
| `get_mcp_status` | Health check: source, metric/workout counts, which context files exist, latest data date, and a `freshness` summary. **Call first.** |
| `get_freshness` | How current the export is: `stale` judged on the core files (daily cache, sleep sessions) against a stated threshold (26 h by default, `HEALTH_STALE_AFTER_HOURS`, or `maxAgeHours`), `age_hours`, `as_of`, `last_data_date`, per-file write times. `state: "stale_copy"` (with a `stale_copy` list) when the phone's `.health-manifest.json` or iCloud says this Mac holds an older copy of a core file than the phone wrote. Same rule as the `status --max-age` cron gate. |
| `list_metrics` | Every available metric with unit, day count, and date range. |
| `get_health_metrics` | Daily values for a metric (or all) over a date range + an aggregate (avg/sum/min/max/latest). Supports `filterDays` (restrict to days covered by logged events, with `negate`). Blood pressure at day granularity also lists the individual `readings` (`health-readings.json`). Two more names, `readiness` and `training_load`, return the iOS app's own daily estimates from `health-scores.json` (opt-in in the app): readiness with its confidence and the inputs used and missing, training load with acute, chronic, ratio, band and heart-rate zones. Estimates, not a diagnosis. |
| `get_trends` | Recent N-day window vs the prior N days: change, % change, direction. Supports `excludeTravelDays`. |
| `compare_periods` | A metric across two arbitrary date periods (A vs B), or around a logged event via `anchor: {eventId, days}` (the event day excluded from both sides). |
| `get_structured_export` | Clean JSON for chosen metrics/range, paginated with a cursor. |
| `get_intraday` | The hour-by-hour window from the app's hourly automations (`health-intraday.json`, app 1.4+): yesterday and today, replaced each run, with each hour's `Min`/`Max` for discrete metrics when the app writes them. |
| `query_health_data` | Natural-language convenience: *"average HRV last month"* routed to structured results. |
| `list_events` | Logged context events (medication, habit, visit, life, shift, episode, travel) with type/tag/date filters, from the app and from `add_event`, each labelled `source: "app"` or `"agent"`. |
| `add_event` | Log an event the user states (a medication start, a trip) into `health-events-agent.json`, the one file this server writes. Idempotent by `clientEventId`. |
| `remove_event` | Remove an event logged with `add_event`. Events logged in the iOS app are edited there. |
| `get_profile` | Opted-in context fields (conditions, medications, goals, allergies, notes) plus `presentFields`. Absent fields were withheld, never "none". |
| `get_workouts` | Workouts by activity/date with pagination; includes heart rate, running dynamics, cycling power, intervals and `hasRoute` when exported. |
| `get_sleep_sessions` | Clustered sleep sessions attributed to the waking day; split nights returned as separate sessions, duplicate copies of one night collapsed (`collapsedDuplicates`). |
| `get_strength_log` | The strength log typed into the iOS app (`health-strength.json`, opt-in, off by default, from the iCloud or folder export or from the LAN push): each session with every set as entered, `volumeKg`, `workingSets`, an Epley `bestEstimateKg` per exercise, all-time records, and the user's saved routines. Filter by `exercise`, `start`, `end`. Missing file → `available:false`. |
| `get_check_ins` | Morning check-ins the user chose to share (`health-check-ins.json`, off by default in the app): self-rated feeling 1 to 5, note, intention and whether it happened, plus a summary. A self-rating, not a measurement. |
| `get_cycle_context` | Day-in-cycle and coarse phase derived from logged period starts. Never predictive. |
| `list_tags` | Tags logged in the app (`health-tags.json`, opt-in there and off by default): lifestyle tags and supplements by name, never an amount. `{kind: all, supplement or lifestyle, start, end}`; one row per tag plus the names per day. |
| `correlate_metrics` | Pearson correlation between two metrics with a 0..3 day lag. Association, not causation, always stated. |
| `resolve_metric` | Canonical name and unit for any spelling (`steps`, `StepCount`, `Body Weight`, `hrv`), unit variants with exact formulas, an optional `{value, unit}` conversion, and whether the export holds it. Ambiguous words come back with candidates, never guessed. The data tools accept the same aliases and report `resolvedFrom`. When the export carries per-source attribution (app builds that write `src`/`by` on daily points and a `health-sources.json`, cache schema minor 2), the answer adds a `sources` block naming the devices that fed the export, which one won each metric and the priority rules, and `sourceMerge` reports disagreement as visible; older exports report it as not available. |

**Coverage:** 194 Apple Health metrics across activity, heart, HRV, mobility, respiratory, body, sleep, hearing, and nutrition, plus workouts. Data answers carry honest `coverage` blocks, and single-metric answers list logged events inside the window as `segmentBoundaries` so an average across a medication start or life change cannot masquerade as one regime.

### Data files

The daily cache (`.health-cache.json`) and workouts cache are joined by optional context files, all optional: `health-events.json` (the logging surface), `health-profile.json` (opt-in context), `health-sessions.json` (sleep sessions), `health-cycles.json` (observed cycle starts), `health-days.json` (timezone change log), `health-readings.json` (individual blood pressure readings), `health-check-ins.json` (morning check-ins, opt-in), `health-strength.json` (the strength log, when its export is switched on, or pushed by the app over LAN when Local network > Strength log is on), `health-tags.json` (logged tags with supplements marked, opt-in in the app), `health-scores.json` (the app's daily readiness estimate and training load, opt-in in the app, read through `get_health_metrics`) and `.health-manifest.json` (what the phone last wrote, for the stale-copy check). The server reads all of them and writes only `health-events-agent.json` (events logged with `add_event`). An absent file is reported as `available:false` with a note, never as "no data". Formats: [docs/SCHEMA-CONTRACTS.md](docs/SCHEMA-CONTRACTS.md).

Two patterns worth knowing: [query a parent's Apple Health from your own AI](docs/caregiver-setup.md) (consent-first, the parent's phone is the authority) and [logging data into Apple Health via Shortcuts](docs/shortcuts-write-bridge.md) (the server never writes to Apple Health).

### MCP prompts

The server ships 23 prompts over `prompts/list` / `prompts/get`: daily brief, weekly review, doctor visit prep, what changed since my last visit, sleep quality and regularity, HRV trend, training and race week reviews, zone minutes, n-of-1 experiment, medication before/after, GLP-1 dose-step compare, sobriety milestone, shift block compare, travel-honest monthly review, cycle-aware trend read, caregiver check-in, glucose day summary, long-term activity narrative, data coverage audit, a nutrition week summary, and a profile-aware context bootstrap. Every prompt leads with coverage honesty and never turns data into diagnosis.

### Demo mode

`node server.mjs --demo` (or `HEALTH_DEMO=1`) serves a deterministic synthetic dataset: ~15 metrics over 400 days, 30 workouts with intervals, 8 events, a profile, 60 sleep sessions, cycle starts, a timezone change and 30 days of tags, anchored to a fixed date with a seeded PRNG. Every answer carries `demo: true` and a `[SYNTHETIC DEMO DATA]` text prefix, so demo output can never pass for a real export.

### CLI

```bash
node server.mjs --doctor            # diagnostics: files, sizes, schema, freshness, pairing
node server.mjs status --max-age 24 # exit 0 if data is fresh, 1 if stale or a stale iCloud copy (cron gate)
node server.mjs http                # Streamable HTTP at /mcp (static bearer, or OAuth 2.1 with HEALTH_HTTP_OAUTH=1)
node server.mjs receive             # standalone LAN receiver (binds 127.0.0.1 by default)
node server.mjs receive --print-systemd   # Linux: print a service that keeps the receiver running
node server.mjs --help
```

---

## Example AI queries

```text
"What has my resting heart rate done over the last 30 days?"
"Compare my deep sleep this week vs last week."
"Is my VO₂ max trending up or down this quarter?"
"Give me a clean JSON export of HRV, RHR and sleep for the last 14 days."
"Correlate my step count with my sleep duration this month."
```

---

## Use cases

- **AI health coach:** let an agent reason over your real HRV, resting heart rate, and sleep to suggest when to push and when to recover, grounded in your actual numbers instead of generic advice.
- **Training-load analysis:** pull workouts, VO₂ max, and heart-rate trends so your agent can flag overreaching, plot fitness progression, and pace a training block.
- **Sleep correlations:** have your agent correlate deep-sleep duration against steps, caffeine, late workouts, or screen time to see what tends to go with your better nights (associations, not causes).
- **Quantified-self dashboards:** feed clean JSON for any metric set and date range straight into a notebook, spreadsheet, or LLM-built dashboard for your own self-tracking.
- **Personal research & experiments:** run n-of-1 experiments (supplement, routine, or protocol changes) and let an agent compare before/after periods across 194 metrics to see what changed.

---

## Building a wellness or coaching product?

This server reads a file the MetricBridge iOS app writes **on the user's own device**, with no central
health-data processor in the path. The same app can POST signed JSON (Standard Webhooks v1, published
JSON Schemas) straight to **your** endpoint, so your users bring their own Apple Health to your product
without an SDK in your app and without any vendor server holding the data. The offer, flat pricing and
boundaries: [healthexport.dev/platforms](https://www.healthexport.dev/platforms/). The integration guide
and the zero-dependency conformance kit: [healthexport.dev/docs/platforms](https://www.healthexport.dev/docs/platforms/).
Wellness-scoped and end-user-directed; no clinical or HIPAA work.

---

## The app that feeds it

<p align="center">
  <img src="assets/screenshot-dashboard.png" alt="MetricBridge dashboard" width="240" />
  &nbsp;&nbsp;
  <img src="assets/screenshot-metrics.png" alt="194 Apple Health metrics" width="240" />
  &nbsp;&nbsp;
  <img src="assets/screenshot-destinations.png" alt="Export to iCloud, folder, LAN, or webhook" width="240" />
</p>

<p align="center"><sub><a href="https://www.healthexport.dev">MetricBridge</a> exports your Apple Health to your agent, automatically.</sub></p>

<p align="center"><a href="https://apps.apple.com/app/apple-store/id6784185201?pt=129083290&ct=githubreadme&mt=8&ppid=2c28f88a-d94f-48f9-8e6a-74a8d89ce66e"><b>Download on the App Store →</b></a></p>

---

## Garmin Connect, live

Garmin, Strava and Apple Health each hold part of the picture, and an agent stitching them together has to decide which copy of a run counts. Since 1.13 the server reads Garmin Connect directly, through **Garmin's official [Personal API](https://developer.garmin.com/gc-developer-program/personal/)**, and merges it with your Apple Health export so every tool sees one picture.

1. Sign in to Garmin Connect on the web, open **Settings > Personal API** and create a key (Garmin shows it once; it lasts 30 days to a year and you can delete it at any time).
2. Run `npx health-export-mcp garmin auth` and paste it at the hidden prompt. The server checks it with Garmin before saving it, owner-only, where Garmin's own `gc-personal` tool keeps it.
3. Restart your MCP client. The server syncs the last 90 days in the background, then refreshes every 6 hours while it runs. `npx health-export-mcp garmin sync --days 30` pulls on demand; `get_mcp_status` shows the last sync.

What you get, and the rules:

- **Apple Health wins.** Garmin fills only days your Apple Health export has nothing for (each such day carries `src: "Garmin Connect"`), so a Garmin Connect that also syncs into Apple Health is never counted twice.
- **One workout, not three.** Garmin activities join `get_workouts` under the app's duplicate rule: same activity type, overlapping by at least half of the shorter one, from different sources. The run your watch, Strava and Garmin all recorded is one record; the other copies sit under `alsoRecordedBy`, each with its `source`.
- **RMSSD stays RMSSD.** Garmin's overnight HRV is RMSSD, so it is `heart_rate_variability_rmssd` (the same metric Apple Health writes on iOS 27), never mixed into Apple's SDNN `heart_rate_variability`.
- **Everything Garmin measures.** Every number in Garmin's daily summary, HRV, sleep and weigh-in records is a metric (`list_metrics` shows about 70 `garmin_*` ones next to Apple Health's: Body Battery high, low, charged, drained and end of day; stress average, maximum and minutes per level; sleep stages, sleep SpO2, respiration and heart rate; naps; sleep need; muscle, bone and body water from a Garmin Index scale; intensity minutes; the day's length). Every Garmin activity carries all its measured fields (heart-rate and power zones, cadence, running dynamics, splits, training effect, strength sets, swim and dive metrics).
- **Metadata on request.** `get_health_metrics` with `detail: true` adds each day's metadata at day granularity: HRV status and baseline, the sleep window, score qualifiers, naps, every weigh-in of the day, Body Battery feedback, the day's clock window and any trip. `get_workouts` with `detail: true` adds each Garmin activity's full detail under `garmin`. Both are off by default so a plain answer stays small; the answer says how much detail is available.
- **Checked field by field.** `scripts/garmin-coverage.mjs` runs Garmin's real recorded responses and a record with every property in its OpenAPI document through the sync and fails if any field is lost or stored without being exposed. `test/garmin-sim.mjs` simulates a full year (clock changes, a trip abroad, unworn days, two weigh-ins a day, naps, a triathlon) and the tests sync it end to end.
- **Local.** The key and the synced cache live in `~/.config` on your computer, owner-only, never in the iCloud folder and never on any server of ours. Location, profile and social fields are dropped before anything is stored. `HEALTH_GARMIN=0` ignores Garmin entirely.

Garmin's Personal API is for one person's own data in their own tools, which is exactly this setup. Read the terms Garmin shows when you create the key: they are yours to accept.

**Strava** is deliberately not read live. Strava's API Policy (2026, sections 5.3 and 5.16) forbids any MCP server other than Strava's own from exposing Strava data, and forbids putting it into an AI's context. Two ways that stay inside the rules: Strava's official MCP, if you subscribe, next to this server; and the app's **Settings > Past workouts** import of your Strava account export, which is your file, not API data.

## Privacy & security

The one non-health thing the server reads from the export is `_meta.license`, a marker the app writes
with exactly two shapes: `{"state": "trial", "daysRemaining": N}` or `{"state": "unlocked"}`. A fresh
export from a trial adds one sentence to `get_freshness` naming when the trial ends; an unlocked export
adds nothing. No network call is involved and nothing is sent anywhere.

- **Reads your export, never Apple Health.** The server never touches HealthKit. Its only write is `health-events-agent.json`, the events an agent logs with `add_event` / `remove_event`; it never modifies a file the app writes. Both tools are refused in demo mode and on a read-only folder, and the file is sealed like the rest of an encrypted export.
- **Local-first.** It runs on your machine over stdio. There is **no developer server** in the path. The optional `http` mode serves your own machine's data to clients you give the URL and token to, read-only and token-gated (see [Remote MCP](#remote-mcp-streamable-http-grok-and-url-only-clients)).
- **Optional pairing.** Set `PAIRING_SECRET` to the code the iOS app shows (Settings → Agent pairing) to gate access.
- **Encrypted exports (optional).** If you switch on Export encryption in the iOS app, set `HEALTH_EXPORT_PASSPHRASE` (or `HEALTH_EXPORT_PASSPHRASE_FILE`) to the same passphrase and the server decrypts on your machine. See [Encrypted exports](#encrypted-exports).
- **No telemetry.** The server makes no network requests of its own. The one exception is opt-in: once you save a Garmin Personal API key (see [Garmin Connect, live](#garmin-connect-live)), it calls Garmin's official API with your key, and nothing else. `get_mcp_status` always includes one static link to the companion app's website (and its App Store page), so the bridge is attributable back to install. Both links carry fixed campaign labels (`utm_source=mcp`, `utm_medium=agent-tool`, `utm_campaign=mcp-unlock`; `ct=mcpserver`, `ppid=…`) that are identical for every user and contain nothing about you or your data; they only count if you choose to open one.
- **Auditable.** Zero runtime dependencies, about 4,000 lines of plain ES modules and no build step: what's on npm is what's in this repo, and npm provenance links each tarball to the commit and workflow that built it.
- **Signed releases.** Hosted artifacts are minisign-signed and checksummed, see [Verifying releases](#verifying-releases).

---

## Encrypted exports

The iOS app can encrypt what it exports with a passphrase you choose (Settings > Export encryption,
switched on per destination: iCloud Drive, a folder, your server, the local network). Give the server
the same passphrase and every file is decrypted transparently, in memory, on this machine:

```bash
HEALTH_EXPORT_PASSPHRASE='your passphrase' HEALTH_DATA_DIR=... node server.mjs
# or keep it out of your shell history and process list:
HEALTH_EXPORT_PASSPHRASE_FILE=~/.config/metricbridge/passphrase HEALTH_DATA_DIR=... node server.mjs
```

If both are set, `HEALTH_EXPORT_PASSPHRASE` wins; one trailing newline in the file is ignored and an
empty value counts as unset. The `.mcpb` bundle has an optional **Export passphrase** field. Plaintext
exports keep working either way. A missing or wrong passphrase, or a file that fails its integrity
check, is reported as such (`get_mcp_status` says `encrypted: true` plus the reason, `--doctor` prints
an `encryption:` line), never as "no data". The passphrase is never logged or echoed.

**LAN receiver, workouts, context documents and the strength log.** `POST /health-cache` (and the single text frame of `/health-cache-ws`) takes these bodies. Since 1.12 it also takes the webhook's context documents and writes the same files the app writes for iCloud and a folder: `events` → `health-events.json` and `timezone.changes` → `health-days.json` (whole-state replace), `sleep.sessions` → `health-sessions.json` (replaces exactly the waking days in `data.coverage`), and since 1.15 `scores.daily` → `health-scores.json` (replaces exactly the days in `data.scores.coverage`, keeps older ones). Since 1.18 six more, each a whole-file replace written in the exact shape the app writes to iCloud: `profile` (`data.profile`) → `health-profile.json`, `cycles` (`data.cycles`) → `health-cycles.json`, `tags` (`data.tags`) → `health-tags.json`, `check-ins` (`data.checkIns`) → `health-check-ins.json`, `readings` (`data.readings`) → `health-readings.json` and `intraday` (`data.intraday`) → `health-intraday.json`; `data.<key>: null` removes the file (the export was switched off in the app). Shapes: [docs/SCHEMA-CONTRACTS.md](docs/SCHEMA-CONTRACTS.md) section 19. Their values are rebuilt from allowlisted keys with capped strings, arrays and depth; the reply is `200 {"ok":true,"type":...,"count":N}`, `400` for the right type with the wrong shape. A document with `"type": "workouts"` (`data.workouts`, the same records the app writes to `.health-workouts-cache.json` for iCloud and a folder) is rebuilt from scalar fields only and merged by HealthKit `id` into `.health-workouts-cache.json`, which `get_workouts` reads; history sent in pieces (the app's Export all, or a resend) accumulates and a re-sent workout replaces itself. The reply is `200 {"ok":true,"type":"workouts","workouts":N}` with N the total now stored (1.12+; an older receiver treats it as an empty summary). The daily summary is merged into `.health-cache.json` as before; since 1.18 every point keeps `lo` / `hi`, `stale` / `asOf` and a `v: null` (no data, never 0) as well as `r`, `src` and `by`, and the push's `_meta` (`watch`, `license`, `schema`, `schemaMinor`, `app`, `writtenAt`, allowlisted) is stored, the newest push winning, so `get_mcp_status` and `get_freshness` report the Apple Watch worn state on a LAN-only machine too. A document with `"type": "strength.log"` (the app's opt-in, off-by-default Local network > Strength log switch; same body as the webhook's `strength.log`, see [docs/SCHEMA-CONTRACTS.md](docs/SCHEMA-CONTRACTS.md) sections 10 and 14) is validated, rebuilt from an allowlist and written whole to `health-strength.json` in `HEALTH_DATA_DIR`, which `get_strength_log` already reads. It is a replace, never a merge, so a session deleted in the app disappears on the next push. The reply is `200 {"ok":true,"type":"strength.log","sessions":N}`, or `400` for a document with no `data.strengthLog.sessions`. Tokens, the Host/Origin checks, `HEALTH_EXPORT_PASSPHRASE` and `HEALTH_REQUIRE_ENCRYPTED=1` apply exactly as for the summary. No new tool and no new endpoint; an older receiver ignores the document.

The LAN receiver (`HEALTH_LISTEN=1`) decrypts encrypted pushes with the same variable and answers
`422` with a machine `reason` (`passphrase_missing`, `passphrase_mismatch`, `tampered`, `malformed`,
`unsupported_version`, `passphrase_file_unreadable`, `encryption_required`). The pairing token rides
in a plain `http` header on that leg, so set `HEALTH_REQUIRE_ENCRYPTED=1` to refuse plaintext pushes
once the app encrypts that leg. To decrypt one body yourself (a webhook you run, a script):

```bash
HEALTH_EXPORT_PASSPHRASE='...' node envelope.mjs open body.json     # prints the decrypted JSON
```

**Format** (`metricbridge.enc` v1, `envelope.mjs`, `node:crypto` only): a JSON object
`{format, v, alg: "A256GCM", kdf: "PBKDF2-HMAC-SHA256", iter, salt, kcv, nonce, ct}`.
`master = PBKDF2-HMAC-SHA256(NFC(passphrase), salt[16], iter)` (600,000 iterations, the OWASP
figure); an AES-256-GCM key and an 8-byte key-check value come off it with HKDF-SHA256; each message
gets a random 12-byte nonce; every header field is bound in as AAD as the string
`metricbridge.enc|v=1|alg=A256GCM|kdf=PBKDF2-HMAC-SHA256|iter=<n>|salt=<b64>|kcv=<b64>|nonce=<b64>`.
Base64 is canonical with padding. `test/fixtures/` holds envelopes made by the iOS app's Swift encoder
and by this module; `envelope.test.mjs` proves both open and regenerate byte for byte.

**What it protects:** the export at rest in the destination (iCloud Drive, a synced folder, a
webhook host's storage) and the LAN push on the wire, plus integrity of every sealed file. **What it
does not:** an unlocked phone, this computer (it holds the passphrase), metadata (sizes, timing),
rollback or replay of a whole sealed file, files you share by hand from the app, or a weak passphrase
(anyone with the files can guess offline; the app requires at least 8 characters).

---

## Verifying releases

The server artifacts hosted at `healthexport.dev/mcp/` (used by the [setup skill](https://healthexport.dev/SKILL.md)) are **minisign-signed**, and every download is **SHA-256 checksummed**. The signing public key is published **in this repo** (`minisign.pub`) and in `SKILL.md`, **pin it from here, not only from the website**, so a compromise of the website alone cannot swap both an artifact and its key.

```bash
PUBKEY='RWS6TxVWSKUblYkx7Db6ZpmvHALwHpznZpjaED/FlZj+PpxSlel0MxHZ'   # = minisign.pub in this repo
curl -fsSL https://healthexport.dev/mcp/SHA256SUMS         -o SHA256SUMS
curl -fsSL https://healthexport.dev/mcp/SHA256SUMS.minisig -o SHA256SUMS.minisig
minisign -Vm SHA256SUMS -P "$PUBKEY" || { echo "signature INVALID, do not run"; exit 1; }   # fail closed
curl -fsSL https://healthexport.dev/mcp/server.mjs -o server.mjs
shasum -a 256 --ignore-missing -c SHA256SUMS || { echo "checksum mismatch, do not run"; exit 1; }
```

The pinned, checksum-verified download above is the locked-down path. `npx -y health-export-mcp` instead resolves the latest version published to npm at run time (npm provides its own package integrity). GitHub releases carry a `SHA256SUMS` file and a CycloneDX SBOM (`*.cdx.json`); a `SHA256SUMS.minisig` made with the same key is attached once the maintainer has signed that release locally, so check for it before relying on it. Full policy, including npm provenance and how to report a vulnerability privately: **[SECURITY.md](SECURITY.md)**. Security overview: <https://healthexport.dev/security>.

---

## Requirements

- **Node.js ≥ 18** (`node -v`).
- A folder containing a `.health-cache.json` exported by [MetricBridge](https://www.healthexport.dev), or run `npm test` to generate a sample one.
- An MCP-compatible client (Claude Desktop, Cursor, opencode, OpenClaw, Hermes, VS Code), or any tool that can read the webhook export.

---

## FAQ

**How do I get my Apple Health data into Claude / ChatGPT / my AI agent?**
Install `health-export-mcp`, export your Apple Health data with the [MetricBridge](https://www.healthexport.dev) iOS app (to iCloud, a folder, or your LAN), then add the MCP server to your AI client. Your agent can then query your Apple Health metrics in natural language. (Non-MCP tools like ChatGPT read the app's webhook export instead.)

**Is my health data sent to a server?**
Not to us. The MCP server runs locally and reads only the export files or endpoints you configure, there's no developer server in the path. Where your iOS export is delivered (iCloud, your LAN, a webhook) is entirely your choice.

**Which agents are supported?**
Any MCP client, Claude Desktop, Cursor, opencode, OpenClaw, Hermes, VS Code, natively over stdio. Clients that take a URL, such as a Grok bot on the xAI API, over Streamable HTTP (`node server.mjs http`, a static bearer or `HEALTH_HTTP_OAUTH=1`). ChatGPT, Gemini, n8n, and Home Assistant consume the same data via webhook.

**Do I need the iOS app?**
For your own data, yes: the server reads the file the MetricBridge app writes and never talks to HealthKit itself. To evaluate first, `--demo` serves a watermarked synthetic dataset with no app and no iPhone.

---

## Troubleshooting

- **"No metrics found":** run `npx -y health-export-mcp --doctor`. It prints the folder the server chose and why (`HEALTH_DATA_DIR`, the iCloud default on a Mac, or the current directory) and whether `.health-cache.json` is there. Confirm the app has exported at least once; `get_mcp_status` shows the same source and the latest date.
- **Server not visible in the client:** run `npx -y health-export-mcp --doctor` in a terminal. If it works there, the client can't find `npx` (common for Claude Desktop with Node from nvm or Homebrew): use the `.mcpb`, or set `"command"` to the full path from `which npx`. Then fully quit and reopen the client.
- **Exports stopped after a week:** the app's free trial ended. `get_freshness` reports the export as stale and links the unlock page; once the app is unlocked, exports resume with no change on this side.
- **Answers miss last night, or `state: "stale_copy"`:** this Mac's iCloud Drive has an older copy of the export than the phone wrote. Wait a few minutes, or open the MetricBridge folder in iCloud Drive in Finder and choose Download Now on the file (Remove Download drops only this Mac's local copy, and it downloads again). `--doctor` lists each stale copy.
- **Locked data error:** the export file is protected until first unlock after reboot; unlock your device once.

---

## Run it locally

```bash
# Node ≥18, no install needed
HEALTH_DATA_DIR=~/Library/Mobile\ Documents/iCloud~ai~healthexport~app/Documents node server.mjs

# integration test, writes a 14-day sample cache and exercises every tool
npm test
```

stdio transport (newline-delimited JSON-RPC 2.0), the universal MCP transport, or Streamable HTTP with `node server.mjs http` (see [Remote MCP](#remote-mcp-streamable-http-grok-and-url-only-clients)). Optionally set `HEALTH_LISTEN=1` to also accept LAN pushes from the iOS app in the same process (see [`receiver.mjs`](receiver.mjs)).

---

## How it works

The iOS app reads Apple Health (read-only) and writes a compact `.health-cache.json` (plus optional context files) to the destination you choose. This server reads those files and exposes the 21 tools above over MCP. No bridge, no Docker, no database: just files and stdio.

```
Apple Health → MetricBridge (iOS) → .health-cache.json → health-export-mcp → MCP client → you
```

---

## Related projects

Other Apple Health MCP servers in the ecosystem, worth a look depending on your setup:

- **[neiltron/apple-health-mcp](https://github.com/neiltron/apple-health-mcp):** an MCP server that runs SQL-style queries over an Apple Health export.
- **[the-momentum/apple-health-mcp-server](https://github.com/the-momentum/apple-health-mcp-server):** an MCP server for analyzing Apple Health data exported from the Health app.
- **[HealthyApps/health-auto-export-mcp-server](https://github.com/HealthyApps/health-auto-export-mcp-server):** an MCP server for the Health Auto Export app's data.

**How `health-export-mcp` differs:** the iPhone app keeps the export current in the background, so there's no manual `export.xml` and no re-import; the server has zero dependencies and needs no Docker, database or Mac app; every answer carries its units, date range and coverage; and it never writes to Apple Health: its only write is the events file your agent logs to.

---

## Related

- **Companion iOS app:** [MetricBridge](https://www.healthexport.dev), exports 194 Apple Health metrics to your agent, automatically.
- **Model Context Protocol:** [modelcontextprotocol.io](https://modelcontextprotocol.io)
- **Per-agent setup:** [AGENTS.md](AGENTS.md)

If this helps your setup, a ⭐ makes it easier for others to find.

## License

MIT, see [LICENSE](LICENSE). Contributions welcome.

---


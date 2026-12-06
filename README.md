# usage-api

Public, no-auth, always-cached aggregator for AI service usage. Polls
Claude / Codex / Z.ai / OpenRouter / OpenAI in the background and serves
the latest snapshot from memory — every request is O(0) network.

## Antigravity subscription quota

Usage API can reuse CPA Manager's stored observations for one explicitly
selected Antigravity credential. Set `ANTIGRAVITY_CPA_AUTH_FILE` and
`ANTIGRAVITY_CPA_AUTH_INDEX` to the matching Manager credential metadata
after verifying the intended account. A missing half leaves the lookup off.
This adds one account to the existing stored-window query batch. It starts no
new jobs and does not ask the proxy or provider to refresh quota. The public
response contains only a fixed account slot and allowlisted group/window
labels, percentages, observation times, and exact resets when present.
Plan stays unknown because the Manager frontend's Antigravity snapshot write
does not persist it. Quota stays unavailable until a matching stored record exists.

`GET /api/usage` and unfiltered MCP `list_accounts` include
`native_usage.antigravity` for Gemini 4 Neon (native model `gemini-4-neon-high`).
It reports `telemetry: "unavailable"`. The runtime identity is catalog
metadata. Requests, token categories, account identity, quota windows, resets,
cost, observation time and host coverage are unknown to this service.
T3 Code can summarize usage locally, but its native records have no producer or
transport into Usage API. The entry stays outside proxy and account totals.

For a local trial, set `ANTIGRAVITY_QUOTA_SNAPSHOT_FILE` to an operator-prepared
JSON file and start the API. Leave it unset for the normal unavailable response.
The operator must verify the official Antigravity view is for the intended personal
subscription and that the named quota group covers Neon. Use the fixed account
slot below and omit all Google account identifiers and credentials. Example
shape with fictional values:

```json
{
  "account": "antigravity-personal",
  "model_id": "gemini-4-neon-high",
  "group": "Gemini Models",
  "observed_at": "2026-01-12T15:00:00Z",
  "windows": {
    "five_hour": { "remaining_percent": 75, "resets_at": "2026-01-12T18:00:00Z" },
    "weekly": { "remaining_percent": 40, "resets_at": null }
  }
}
```

The file is read at startup and affects only the optional
`native_usage.antigravity.quota` object. Use explicit-offset date/times and
omit any window the source did not report. A snapshot becomes stale after
30 minutes. A passed reset clears that window's percentages until a new
observation is supplied. `used_percent` is the complement of the reported
remaining percentage. The quota is shared by the named group, and never
feeds request totals, token totals, billing or provider rankings.

For a reading transcribed from a screenshot, the same local file setting accepts
`source: "antigravity_screenshot"`, `account: "antigravity-personal"`,
`plan: "Pro"`, and a `groups` object keyed by `gemini_models` and
`claude_gpt_models`. Within each group, give the reported remaining percentage
for `five_hour` or `weekly` as a number. The API returns one
`native_usage.antigravity.subscription` with distinct shared groups.
It keeps the observation and reset timestamps null, including when the screenshot
shows countdowns. The previous model and timed-quota keys remain compatible.

## Claude and Codex accounts are read-only (since 2026-11-20)

usage-api makes **no** quota or usage request to Anthropic or ChatGPT, neither directly nor
through CLIProxyAPI's `api-call`. Account numbers are read only from state that already
exists on the network, as often as wanted:

| Source | Read | Gives | Age |
|---|---|---|---|
| CLIProxyAPI account list | `GET /v0/management/auth-files`, every 15 s | Weekly / 5-hour / 24-hour % and reset times from the headers of the account's latest real request; credential status and cooldowns | Seconds while in use; in the proxy's memory only |
| CPA Manager quota snapshots | `POST /v0/management/quota-snapshots/query` (a database read), every 30 s | Claude weekly and 5-hour windows recorded by its auto-ping worker; Codex windows it saved from headers | About 5 min for accounts on auto-ping; survives a proxy restart |
| CPA Manager auto-ping status | `GET /v0/management/auto-ping`, every 30 s | Weekly % of the latest quota check; whether that check was rejected | About 5 min |

The freshest observation wins, and every window carries `as_of` and `source`
(`proxy_headers`, `manager_snapshot`, `auto_ping`). `fetchedAt` / `ageSec` are the age of the
numbers themselves, not of the last local read: `little_stale` from 10 min, `stale` from
30 min. A window whose reset time has passed is dropped rather than shown as 0%.

Not available from these sources, and therefore `null`: Claude per-model weekly windows
(Fable, Design, Sonnet, Opus), current manual reset balances, the Claude plan label, Codex additional limits
and credit balance, and provider-reported renewal / expiry dates (manual dates still apply).
An account that is neither in use nor on CPA Manager's auto-ping has no fresh source.
An expired sign-in is reported from the proxy's credential status or auto-ping's last answer
(`loginExpired`, `error`), and nothing is retried. `refresh_usage` re-reads local state.

Sections below that describe "active checks", `api-call`, usage endpoints, 429 backoff or
9router predate this and are kept for history only. `src/providers/local.ts` and
`src/account-poller.ts` are current, and `test/local.test.ts` fails if a provider usage
endpoint or `api-call` reappears in the source.

Set `CLIPROXYAPI_URL` (default `http://etzminisforumx1pro.lan:8317`) and
`CLIPROXYAPI_MANAGEMENT_KEY`. Optional `CLIPROXYAPI_ACCOUNT_ALIASES` is a JSON map
from old connection IDs to `provider:email` or `provider:email:workspaceId`,
preserving account numbers, history and monitor visibility during migration.
`CLIPROXYAPI_CLAUDE_EMAIL` and `CLIPROXYAPI_CLAUDE2_EMAIL` select the first two
Claude slots on a fresh install. Keep the management key server-side.

For the monitor's recent-model strip, set `CPA_MANAGER_URL` (default
`http://etzminisforumx1pro.lan:18317`) and `CPA_MANAGER_KEY`. `/api/recent` returns
only model, time, effort and outcome for the last 20 recorded requests within
seven days. It does not return credentials, account identities, IPs or prompts.
Concurrent monitor reads share a five-second cache. In-progress requests are
not in the recorded history; unused slots remain grey in the monitor.

Without that key, the legacy source remains available for rollback:
Claude and Codex usage comes straight from Anthropic and OpenAI, using the
OAuth token [9router](https://github.com/9cat/9router) already holds and
refreshes for those accounts. This service manages no Claude/Codex
credential of its own: it reads the current token out of 9router's
connection store and calls the providers' own usage endpoints — see
[9router source](#9router-source-for-claudecodex) below. Z.ai, OpenRouter,
and OpenAI are unaffected and still poll directly with their own API keys.

## Endpoint

```
GET /api/usage
```

Returns per-provider:

- `data` — provider-specific shape (utilization %, reset times, credits, etc.).
  A failed poll keeps the last good value here instead of clearing it; it is
  also saved to `usage-last.json` beside the history file (`USAGE_LAST_FILE`)
  so it survives restarts.
- `fetchedAt` — ISO date-time the numbers in `data` were true (for Claude/Codex
  accounts this is the observed request time when `dataSource` is `passive`)
- `lastAttemptAt` — ISO date-time of the latest poll, success or failure
- `ageSec` — seconds since `fetchedAt`
- `staleness` — `fresh` (< 5 min), `little_stale` (< 1 h), or `stale`; tune
  with `STALE_LITTLE_SECONDS` / `STALE_SECONDS`. Claude/Codex accounts use
  3 min / 30 min instead (`ACCOUNT_STALE_LITTLE_SECONDS` /
  `ACCOUNT_STALE_SECONDS`): their data is normally at most 1–2 min old, so
  `little_stale` means checks are being missed or slowed (429 backoff, errors).
  Clients should use this rather than their own age rules.
- `error` — null when the latest poll succeeded
- `intervalSec` — current polling interval (self-tunes)
- `nextFetchAt` — when the next refresh fires
- Claude/Codex accounts also have `dataSource` (`passive` | `active`),
  `observedAt` (latest CPA header observation) and `activeFetchedAt` (latest
  successful usage-endpoint check); see below.

Codex usage exposes semantic `five_hour`, `one_day` and `seven_day` windows,
each filed by its length (`window_minutes`), never by OpenAI's raw slot: up to
12 h is `five_hour`, up to 3 days `one_day`, longer `seven_day`. Any of them may
be `null` when OpenAI is not reporting that limit; `one_day` usually is. Each
window carries pacing (`expected_percent` /
`slack`) over its own length. The deprecated `primary` and `secondary` fields
remain as compatibility aliases for `five_hour` and `seven_day`; they do not
mirror OpenAI's variable raw slot positions, and the 24-hour window is only in
`one_day`. Results saved before `one_day` existed are re-filed by length when
served, so no extra upstream check is needed.

Claude usage also has `five_hour` (`utilization`, `resets_at`, plus pacing
`expected_percent` / `slack` over a 5-hour window). Only some Claude accounts
have a 5-hour limit, so it is `null` for accounts without one, while no session
is open, and once its reset time has passed; never read `null` as 0%.

### Manual resets

Each Claude and Codex entry in `/api/usage` has a `manual_resets` object, even
without a quota reading. The API dashboard and monitor use this field. The
existing `data.reset_credits` field remains for older consumers.

| Provider | Current local source coverage | Missing entitlement data |
|---|---|---|
| Claude | CPA snapshots, auto-ping, and proxy headers report quota windows | `cedar_ember.eligible`, `ineligible_reason`, and `grants[]` with `resets_left`, `clears`, expiry and usability. The legacy Claude usage response carried these fields. A live local producer is unverified. |
| Codex | CPA snapshots and proxy headers report quota windows. `X-Codex-Credits-*` describe spending credits. | `rate_limit_reset_credits.available_count` from the legacy Codex usage response. The legacy reset detail response carried `credits[]` with status and grant/expiry dates. A live local producer is unverified. |
| Antigravity, Z.ai, OpenRouter, OpenAI API, Jev | Stored windows or billing/usage fields | An actual manual reset entitlement source is unverified. |

Current balances are `unavailable` with a null count. If the existing last-good
cache has account-bound reset data and a reset-specific observation timestamp,
`last_observation` retains the reported count and any eligibility, scope, expiry,
and grant details. A different account in the same display slot cannot inherit
the reading. Archived observations have their own date and remain historical
after quota traffic or a restart. A historical zero, ineligible result, and
missing count are distinct. Historical aggregate counts and their detail lists
represent the same balance. A list can be absent or partial and must never be
added to the aggregate. A Claude grant clearing the account-wide week and
Fable is counted once as weekly. Fable-only grants clear
`seven_day_overage_included`. Older Codex rows without a connection ID cannot
be safely attributed. The Antigravity snapshot import supplies quota windows.

## Subscription renewal dates

Each Claude/Codex account's next billing date. `/api/usage` account entries,
the dashboard cards, and the MCP's `list_accounts` / `get_usage` include:

```json
"renewal": { "renews_at": "2026-12-07", "billing_cycle": "monthly", "days_until_renewal": 24, "source": "provider" }
```

Where it comes from:

- **`source: "provider"`**: the provider's own next billing date, used whenever
  it reports one. Codex: `entitlement.renews_at` and `billing_period` from
  ChatGPT's `accounts/check` (see expiry below), as an `America/Chicago`
  calendar date. It overrides the manual date.
- **`source: "manual"`**: the date entered by hand (below), used only when the
  provider gives none. That is every Claude account: Anthropic's OAuth
  endpoints carry no billing date (`/api/oauth/profile` and
  `/api/oauth/account` have none; `subscription_details` refuses OAuth tokens;
  checked 2026-11-13).

`renewal` is `null` when no date is known, and also when the provider says the
plan will not renew (`expiry` is shown instead). Dates are calendar dates in
`America/Chicago` (`RENEWAL_TIME_ZONE`). Once a stored (or cached provider) date passes, output rolls
it forward by whole monthly or yearly cycles. The stored anchor is left unchanged, so a
31st renewal returns to the 31st after short months.

Settings live in `usage-renewals.json` beside the history file
(`/home/node/data` in Dokploy; override with `USAGE_RENEWALS_FILE`), keyed by
account key. Hand edits are picked up on the next request. Set or update one
with the MCP owner key:

```bash
curl -X PUT https://usage.etdofresh.com/api/renewals/codex \
  -H "Authorization: Bearer $USAGE_MCP_OWNER_KEY" -H "Content-Type: application/json" \
  -d '{"renews_at":"2026-12-10","billing_cycle":"monthly"}'
curl -X DELETE https://usage.etdofresh.com/api/renewals/codex -H "Authorization: Bearer $USAGE_MCP_OWNER_KEY"
curl https://usage.etdofresh.com/api/renewals      # public, read-only
```

Without `USAGE_MCP_OWNER_KEY`, edits return 503. On first start, the current
dates for claude, claude3, claude4, codex, codex2 and codex3 are added only for
keys absent from the file. A `DELETE` stores `null`, so seeding never
restores a cleared date. No MCP tool can change these dates.

## Subscription end dates (expiry)

When an account will end instead of renewing, `/api/usage` account entries and
the MCP's `list_accounts` / `get_usage` carry:

```json
"expiry": { "expires_at": "2026-12-09", "days_until_expiry": 26, "source": "provider", "ends_at": "2026-12-09T06:15:18.000Z" }
```

`expiry` is `null` while the plan renews. The dashboard card then shows
"⚠ expires in 26d (Dec 9, 2026)" in place of the renewal line: amber, red in
the last 7 days and once passed ("expired 3d ago").

Every Claude/Codex card says when the account ends: the expiry if it will
not renew, else "renews in Xd (date)", else "expiry unknown" when neither the
provider nor a manual entry gives a date. Dates entered by hand carry a small
**MANUAL** tag; provider dates have none.

Where the date comes from:

- **Codex: from ChatGPT.** usage-api calls
  `chatgpt.com/backend-api/accounts/check/v4-2023-04-27` through CPA (at most
  every 6 h per account; `CODEX_SUBSCRIPTION_SECONDS`) and keeps the result as
  `data.subscription` (`status`, `will_renew`, `renews_at`, `expires_at`,
  `cancels_at`, `billing_period`). If `will_renew` is false, `cancels_at` is set,
  or the plan is no longer active, `expiry` is `cancels_at`, else `expires_at`,
  as an `America/Chicago` calendar date.
- **Claude: entered by hand.** Anthropic's `/api/oauth/profile` reports only
  `organization.subscription_status` (kept as `data.subscription.status`): no
  end date and no will-renew flag. A cancelled plan stays "active" until it
  ends. Enter the date manually (below). A status other than `active` with no
  date shows "⚠ subscription <status>" on the card.

A provider end date wins over a manual one. Manual dates live in
`usage-expiries.json` beside the history file (override with
`USAGE_EXPIRIES_FILE`) and work like renewal dates, including hand edits:

```bash
curl -X PUT https://usage.etdofresh.com/api/expiries/claude3 \
  -H "Authorization: Bearer $USAGE_MCP_OWNER_KEY" -H "Content-Type: application/json" \
  -d '{"expires_at":"2026-11-27"}'
curl -X DELETE https://usage.etdofresh.com/api/expiries/claude3 -H "Authorization: Bearer $USAGE_MCP_OWNER_KEY"
curl https://usage.etdofresh.com/api/expiries      # public, read-only
```

The 9router fallback path (no `CLIPROXYAPI_MANAGEMENT_KEY`) does not read
subscription state, so only manual dates apply there.

## MCP (owner-only; read tools plus one narrow write)

`https://usage.etdofresh.com/mcp` is a stateless Streamable HTTP MCP server for
Claude / Duet custom connectors. Its read tools use the same in-memory snapshot as
`/api/usage`. The one write tool, `clear_proxy_cooldown`, clears CLIProxyAPI's
runtime cooldown for one named account. No tool can pause accounts, spend reset
credits, change priorities or change any other CLIProxyAPI setting.

| Tool | What it returns |
| --- | --- |
| `list_accounts(provider?)` | Each Claude/Codex account: weekly %, reset time, pace (`weekly` is `null` for an account with no weekly limit), 5-hour window (Codex, and Claude accounts that have one; `null` otherwise), 24-hour window (`one_day`, Codex only; `null` where there is none), reset-credit count (read-only; Claude also split into weekly/Fable/other), freshness, proxy status; accounts paused on the proxy; other providers with data |
| `get_usage(account)` | Full detail for one key (`claude3`, `codex`, `zai`, ...) |
| `suggest_account(provider?)` | Accounts ranked by room for more work (blocked last); an account with no weekly limit is ranked by its 24-hour window (`ranked_by`) |
| `usage_history(account, days?, granularity?)` | Weekly (and 5-hour / 24-hour, where the account has them) % over time |
| `recent_requests(hours?)` | Per-account request/error/token counts from CPA Manager, plus the latest 20 requests |
| `list_models()` | Fresh `GET /v1/models` on CLIProxyAPI every call (not cached): model ids with owner/type, count, fetch time. Not a forced upstream catalog refresh. Needs `CLIPROXYAPI_CLIENT_KEY` |
| `refresh_usage(account)` | One on-demand usage check for one account through its normal poller; returns when it ran, per-window observation times, and `fresh` / `stale` (with age and reason) / `unavailable`. Only reads usage |
| `clear_proxy_cooldown(account)` | **Write.** Clears CPA's runtime cooldown / quota-exceeded routing state for exactly one account key; returns provider, auth file name, `auth_index` and cooldown state before/after. Use only when ET names the account |

Sign-in uses the single-owner OAuth module shared with imessage-mcp and
memory-database (`oauth/`), with endpoints under `/mcp/oauth` and scope
`usage.read`. Consent requires `USAGE_MCP_OWNER_KEY`; a copy is kept at
`~/.secrets/usage-mcp-owner-key` (0600) on etzminisforumx1pro. Grants and token
hashes live in `mcp-oauth.db` on the `usage-api-data` volume. Without the key
the MCP is off and `/mcp` returns 503. Connector URL:
`https://usage.etdofresh.com/mcp` (client ID blank, or `usage-claude`).

### clear_proxy_cooldown

One account key per call (`claude3`, `codex2`, ...); no batch, `all` or wildcard.
The key's CPA identity (provider + email, plus the ChatGPT workspace for Codex) is
matched against a fresh `GET /v0/management/auth-files`, enabled and disabled files
alike. Exactly one match is required: none, several (named in the error) or a disabled
(paused) credential is refused and nothing is sent. The reset is
`POST /v8/management/routing/cooldown/reset {"auth_index": ...}`, the maintained v8
route for v0's `POST /v0/management/reset-quota` (same handler; verified in
CLIProxyAPI v8.0.62, commit 4b3f2c7e). It clears CPA's per-credential and per-model
cooldowns and marks the credential active unless it has an auth (401) failure. CPA
then re-saves the credential's existing metadata, the same save it makes after every
request result; the reset changes no metadata, and cooldowns are not stored in the file. Upstream Anthropic/OpenAI quota is untouched, so an account that is still
out of quota goes back into cooldown on its next request. Uses the existing
`CLIPROXYAPI_MANAGEMENT_KEY`; the key and tokens never appear in results or logs. Each
call logs `mcp_tool_call` with the account and `proxy_cooldown_cleared` with the auth
file and `auth_index`.

### list_models

`/v1/models` accepts only a client API key from CPA's `access.api-keys`, not the
management key, so this tool reads `CLIPROXYAPI_CLIENT_KEY` from usage-api's env.
Without it the tool answers `unavailable` and calls nothing. The key is sent only
as the `Authorization` header and is redacted from any error text.

There is deliberately no catalog-refresh tool. CPA v8.0.62 (4b3f2c7e) has
`POST /v8/management/models/refresh` (same handler as
`/v8/management/routing/model-definitions/refresh`, `RefreshModelDefinitions`). It
re-downloads the remote catalogs, and when a provider's catalog changed, the model
refresh callback (`sdk/cliproxy/service_plugins.go`, `registerModelRefreshCallback`)
re-registers models and executors for every enabled credential of that provider and
reconciles their model states, rebuilding per-auth availability "instead of
preserving prior registry suppression state", and refreshes scheduler entries.
That reaches into routing, so it is not a narrow model-list refresh. On its own,
CPA loads the catalogs at startup (`StartModelCatalogUpdaters` in
`service_lifecycle.go`), re-fetches them every `ModelsRefreshInterval` (3 h,
`internal/registry/model_updater.go`), and reconfigures them on a config reload
(`UpdateModelCatalogSources` in `service_config.go`). The deployed config has no
`models:` section, so it uses the default remote catalogs.

### refresh_usage

Calls `AccountPoller.refreshNow()`, which runs the same check as a scheduled one
(`tick()`: shared 5 s spacer, 429 and error backoff, Retry-After). It sends nothing
while the account is in backoff or within `ACCOUNT_REFRESH_MIN_SECONDS` (60 s) of
its last check, scheduled or on-demand; the result then gives `skipped_reason` and
`next_allowed_at`. A scheduled check already in flight is joined, not duplicated.
`freshness` is `fresh` only when this call's check succeeded. Otherwise it is
`stale`, with the last values, each window's `observed_at` and age, and the poll
error, or `unavailable` when there is no data. Passive CPA headers cover only the
main windows (weekly, 5-hour, 24-hour); per-model windows date from the last active
check. An all-accounts variant was left out: one call would queue up to 8 checks
5 s apart.

Per-account counts in `recent_requests` come from CPA Manager's
`account_snapshot`; they are only served behind OAuth. The public
`/api/recent` still omits account identities.

## Adaptive polling

Active Claude and Codex connections are discovered in the configured source every 15 seconds.
Existing primary/secondary environment mappings retain `claude`, `claude2`,
`codex`, and `codex2`; further accounts receive `claude3`, `codex3`, etc.
Numbers are persisted in `usage-accounts.json` beside the history file, so
account order changes do not mix usage history. Removed/disabled connections
stop polling and disappear. Each snapshot includes `account.id`, `account.name`,
`account.family`, and `account.priority` (CLIProxyAPI's routing priority, re-read
every 15 s; `null` when unset or when accounts come from 9router); clients can use
the ID to persist visibility preferences.
The website supports all account cards and history series automatically.

### Claude/Codex accounts: about a minute old

CLIProxyAPI keeps the rate-limit headers from each account's latest real
request (`quota.signals` / `quota.observed_at` in `/v0/management/auth-files`),
which usage-api already reads every 15 s for account discovery. Anthropic's
`anthropic-ratelimit-unified-{7d,5h}-*` and OpenAI's `x-codex-{primary,secondary}-*`
headers carry the account's current weekly (and 5-hour) usage, so these
numbers are used whenever they are newer than the last active check
(`dataSource: "passive"`). Codex windows are classified by
`window-minutes`, not header slot (promax reports its weekly window as
`primary`). Codex headers are only read as the account's limits when
`x-codex-active-limit` is `premium` (or absent). An image request reports
`imagegen_premium` and the 24-hour image quota instead; those headers are
ignored, and the account keeps its last active check (they also do not slow the
backup checks down). On 2026-11-03 such headers had briefly replaced the promax
account's weekly window with the image quota. Claude headers for an account with no 5-hour limit (or that
has hit its weekly limit) carry no `5h` fields; the last active check's
`five_hour` is kept then. Headers round down, so within the same window the higher of the
passive and last active value is shown.

Headers do not carry Fable/Design windows, Spark, Claude plan labels or reset
credits, and only exist while an account is used through CPA. The active check
covers both: one upstream GET per check through CPA's `api-call`
(Claude `GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1`, which
also returns reset grants; Codex `GET https://chatgpt.com/backend-api/wham/usage`).
Extra calls are rare: the Claude plan label (`/api/oauth/profile`) every 12 h,
and Codex reset-credit detail (`/wham/rate-limit-reset-credits`) only when the
summary count changes or every 3 h (`CODEX_RESET_CREDITS_SECONDS`).

- Codex every 60 s, Claude every 120 s (`ACCOUNT_IDLE_SECONDS_CODEX` /
  `ACCOUNT_IDLE_SECONDS_CLAUDE`; `ACCOUNT_IDLE_SECONDS` sets the 60 s base),
  counted from the newer of the last check and the passive data shown: an idle
  account is re-checked on that cadence (catching use outside CPA), and one in
  use through CPA is not, because its headers keep it seconds old. So shown
  data is at most 1 min (Codex) / 2 min (Claude) old. Claude is slower because
  Anthropic 429s some accounts at 60 s (see below).
- every 5 min (`ACCOUNT_BUSY_SECONDS`) at most, even while headers keep
  arriving, for the fields headers lack (Fable/Design, Spark, reset credits).
  `intervalSec` reports that while passive data is < 2 min old
  (`ACCOUNT_PASSIVE_FRESH_SECONDS`), else the idle interval.
- once, 90 s after any known window reset (`ACCOUNT_AFTER_RESET_SECONDS`),
  except Claude's 5-hour window: it rolls several times a day and a reset only
  means no session is open, so it is shown as `null` without a check
- checks from all accounts are at least 5 s apart (`ACCOUNT_SPACING_SECONDS`),
  so 8 accounts spread across the minute instead of bursting; each cadence counts
  from when its check really started, so they stay spread
- on 429: that account's cadence doubles (e.g. Claude 2 → 4 → 8 min, at most
  15 min, `ACCOUNT_429_MAX_INTERVAL_SECONDS`) and its next check waits that
  long, doubling for consecutive 429s up to 1 h (`ACCOUNT_429_MAX_SECONDS`),
  never sooner than `Retry-After`. Each hour without a 429
  (`ACCOUNT_429_RELAX_SECONDS`) halves the cadence again, back to the provider's
  normal pace, so an account settles at the fastest pace its provider accepts. `rateLimitLevel`
  (0 = normal pace) and `lastRateLimitedAt` show this per account.
- other errors: retried after 60 s doubling to 15 min
  (`ACCOUNT_ERROR_BASE_SECONDS` / `ACCOUNT_ERROR_MAX_SECONDS`); the first success
  restores the normal cadence
- on restart, an account whose saved data is recent waits for its normal
  cadence instead of being re-checked immediately; first checks are staggered

Upstream rate limits seen so far: Anthropic's `/api/oauth/usage` returned 429s
(e.g. `Retry-After: 252`) in Oct–Nov 2026 when accounts were polled every
1–4 min, and on 2026-11-12 two of five accounts (claude3, claude4) got 429s
(no `Retry-After`) after ~12 checks at 60 s, while 5-min checks had run clean.
The limits are per account: one account got 429 while others got 200 from the
same host at the same moment, and other accounts ran clean at 60 s. Codex
`/wham/usage` has run at 60–90 s without 429s.

Z.ai, OpenRouter, OpenAI and Jev each run an independent `Poller`:

- starts at `POLL_TARGET_SECONDS` (default 2.5 min)
- after 3 consecutive successes, walks toward `POLL_FLOOR_SECONDS` (1 min)
- on 429 with `Retry-After`: retries exactly then (+1 s), even past the
  ceiling, then resumes the normal interval; without it, doubles
- on other errors: doubles, capped at `POLL_CEILING_SECONDS` (10 min)

usage-api is the only service that polls provider usage endpoints. 9gate,
codex-remote, and Usage Monitor read `/api/usage`, so they share one set of
rate limits.

## Auth

API keys load from the shared `/home/node/workspace/.env` on startup. Override
the path with `SHARED_ENV_FILE`. Existing `process.env` values win, so Dokploy
env vars still override the file.

| Provider     | Source                                                  |
|--------------|---------------------------------------------------------|
| Claude Max   | 9router `claude` connection (named via `NINEROUTER_CLAUDE_ACCOUNT`, or auto-picked if only one exists) |
| Claude Max #2 (optional) | 9router `claude` connection matching `NINEROUTER_CLAUDE2_ACCOUNT` |
| Codex        | 9router `codex` connection matching `NINEROUTER_CODEX_ACCOUNT` |
| Codex #2 (optional) | 9router `codex` connection matching `NINEROUTER_CODEX2_ACCOUNT` |
| Z.ai         | `ZAI_API_KEY` env                                       |
| OpenRouter   | `OPENROUTER_API_KEY` env                                |
| Jev spend    | `OPENROUTER_MANAGEMENT_KEY` env                          |
| OpenAI       | `OPENAI_ADMIN_KEY` env                                  |

### 9router source for Claude/Codex

`src/providers/ninerouter.ts` reads 9router's SQLite connection store and
returns the access token it currently holds for an account. Nothing else is
taken from 9router; the usage numbers come from the providers themselves:

- Claude: `GET https://api.anthropic.com/api/oauth/usage`, the same endpoint
  Claude Code calls. Per-model weekly limits (Fable) arrive as
  `weekly_scoped` entries in `limits[]`, which is a genuinely different
  figure from the account-wide weekly window.
- Codex: `GET https://chatgpt.com/backend-api/wham/usage`. Five-hour vs.
  seven-day is decided by `limit_window_seconds`, never by slot order —
  OpenAI routinely puts a seven-day window in `primary_window` with
  `secondary_window` null.
- Claude's subscription tier needs a second call to
  `api/oauth/profile`, since the usage payload carries no tier at all. It is
  cached for 30 minutes because the tier changes about never.

Deliberately *not* read: 9router's own `/api/usage/<connectionId>`. It maps
OpenAI's positional window slots to names like `session` and drops
`limit_window_seconds`, so a seven-day window at 100% would be reported as a
five-hour one with nothing left in the payload to catch the error.

The database is opened read-only, which SQLite's WAL mode permits from a
separate process without disturbing 9router.

Required env var:

```
NINEROUTER_DB_PATH=/mnt/9router/data.sqlite   # default shown
```

On the Dokploy host this is a read-only bind mount of `~/.9router/db`.

Optional account-selection overrides (only needed when 9router has more than
one connection per provider, or the defaults below don't match). An account
is named by whichever identifier 9router records for it — Codex connections
carry an email, Claude ones may only have a display name:

```
NINEROUTER_CLAUDE_ACCOUNT=      # unset = auto-pick the sole "claude" connection
NINEROUTER_CLAUDE2_ACCOUNT=     # unset = claude2 stays disabled
NINEROUTER_CODEX_ACCOUNT=etdofresh@gmail.com
NINEROUTER_CODEX2_ACCOUNT=etdofresh+dev@gmail.com
```

`CLAUDE2_ENABLED=false` / `CODEX2_ENABLED=false` still work as hard kill
switches, same as before.

### Second Claude account

A second Claude account is opt-in. At startup the server reads 9router's
connections and checks for a `claude` one matching
`NINEROUTER_CLAUDE2_ACCOUNT`:

- A matching connection exists in 9router → a `claude2` poller runs and `/api/usage`
  includes a `claude2` key right after `claude`, same shape. The dashboard
  shows a "claude #2" card and "Claude #2 …" history series.
- `NINEROUTER_CLAUDE2_ACCOUNT` unset, or no matching 9router connection → the `claude2` key is entirely absent from the response (not
  null, not an error) and nothing about a second account appears in the UI.
- `CLAUDE2_ENABLED=false` (or `0`/`no`/`off`) → hard kill switch: the account is
  fully disabled and absent even when a matching 9router connection exists. Use this to
  turn the second account off from the environment without removing the connection.

### Second Codex account

A second Codex account is opt-in and never shares tokens or usage totals with
the primary account. At startup the server checks 9router for a `codex`
connection matching `NINEROUTER_CODEX2_ACCOUNT` (default `etdofresh+dev@gmail.com`):

- A matching connection exists in 9router → `/api/usage` includes a
  separate `codex2` provider and the dashboard labels both Codex accounts.
- No matching 9router connection → `codex2` is absent from the API, dashboard, and monitor.
- `CODEX2_ENABLED=false` (or `0`/`no`/`off`) → hard kill switch.

## Run locally

```bash
npm install
cp .env.example .env   # edit
npm run dev
curl http://localhost:3000/api/usage
```

## Dokploy

App: `usage-api`
Domain: `usage.etdofresh.com`
Mounts:

- `usage-api-auth`, previously mounted at `/home/node/auth` — **no longer
  used.** The image no longer declares this path as a volume and nothing in
  the app reads or writes it now that Claude/Codex go through 9router.
  Dokploy's own mount config for this volume can be removed at any time;
  leaving it in place is harmless (the container just gets an empty,
  ignored mount).
- `usage-api-data` mounted at `/home/node/data` for usage history
- `~/.9router/db` bind-mounted **read-only** at `/mnt/9router`, so the app
  can read the access token 9router keeps refreshed. Read-only is enough:
  SQLite's WAL mode lets a separate process read a live database without
  disturbing the writer.

### Renewing OAuth credentials (moved to 9router)

This container used to bundle the Claude Code and Codex CLIs and a
`usage-auth status|claude|claude2|codex|codex2` helper script so its own
Dokploy terminal could renew the OAuth files it read directly. Both are
removed: Claude/Codex accounts live entirely in 9router, and renewing them
is 9router's job (its Providers page, or the OAuth flows behind it). This
also dropped the slowest, most failure-prone layer of this image's build —
the global `npm install -g` of both CLIs.

If a token ever goes stale, the symptom is an `anthropic oauth/usage HTTP
401` or `codex usage HTTP 401` in the poller's error field; re-authorising
that connection in 9router is the fix, and the next poll picks the new token
up on its own.

## OpenRouter account credits and trailing spending

OpenRouter retains the configured key's `usage`, `limit` and `limit_remaining`. It additionally reads `/api/v1/credits` for `credits_balance` (USD account credits minus account usage). If `OPENROUTER_MANAGEMENT_KEY` is configured, analytics provides `spend_7d` for the exact rolling seven-day `spend_start`/`spend_end` period. Account balance and spending are independent from API-key usage/allowance. Missing/denied/malformed/truncated financial data is null, with `balance_error` / `spend_error`; it is not reported as zero and does not discard a successful key read. Requests use bounded timeouts.

The financial tests use mocked provider responses and do not query real accounts. This change is prepared on a branch because pushing production main auto-deploys this service.

## ETbot analytics

The owner-only `list_accounts` result includes optional `analytics.ranges`
(1, 7, 30 days; UTC hourly/daily buckets) from CPA Manager's persisted
monitoring analytics, using the existing server-side CPA_MANAGER configuration.
No events, account identities or credentials are forwarded by this adapter.
Costs are CPA rate-table estimates, not billed subscription spending. Pricing
coverage is unknown unless an active zero-priced model proves it incomplete;
in that case aggregate/chart costs are known priced subtotals, excluding
unpriced activity; if no active model has a positive known estimate, cost is null. Source retention is unknown unless
CPA explicitly reports partial coverage. Missing values remain null. This does
not reconstruct requests that CPA never recorded. Reads cache for 60 seconds
and share an in-flight background refresh; initial reads may have no analytics. Analytics failures leave quotas available.

Video parity follow-up: ranges also include 90 days. Provider totals come from
CPA channel_share and hourly/daily provider series from credential_timeline,
pooled server-side by auth_provider_snapshot; no credential/account identifiers
are forwarded. Unpriced request counts identify active model rows with no
positive estimate; zero may mean an unknown rate or a free model, so this is
conservative. Cache savings and cost-by-type/speed are explicitly unavailable:
this deployed source does not report those amounts, and no rates are invented.

### Configured priority in MCP account summaries

`list_accounts.accounts[].priority` and `get_usage.priority` expose the existing
snapshot's `account.priority` as a finite number or null. Explicit zero is
preserved; absent or invalid values remain null. This is the configured CPA
routing priority already read during account discovery, never a computed rank
or headroom score. Both structured content and JSON text carry the same value.
Reading it does not alter priorities, routing, quota polling or reset credits.

#### Saving the CLIProxyAPI panel’s reset readings

The LAN CLIProxyAPI panel can send Usage API the already-decoded result of its
normal Codex quota view. The bridge does not request provider data. It signs
only the reset balance, observation time, grant dates and credential identity;
the management key does not leave the browser. The API verifies that signature
against its configured proxy key and resolves the credential by auth index
and workspace before storing a dated reading. This evidence is independent of
weekly quota windows. When the same panel already reads Claude's grant status,
the bridge stores its eligibility and individual grants using the exact Claude
credential index. The API reports weekly and Fable balances separately. The
dashboard and monitors display the last saved observation, including an
explicit zero, with its original time.

The panel is a separately served static asset. To rebuild the bridge for the
pinned panel bundle, run `node scripts/patch-codex-panel.mjs ORIGINAL PATCHED`
after `npm ci`. The script rejects other panel revisions. Keep the original
asset for rollback and verify the served asset after replacement.

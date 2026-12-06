import { AnalyticsReader } from "./analytics.js";
import { antigravitySnapshotTarget, nativeUsageAt, readAntigravityQuota } from "./native-usage.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { Poller } from "./cache.js";
import { AccountPoller, UpstreamSpacer } from "./account-poller.js";
import { CodexPanelResetStore, installCodexPanelResets } from "./codex-panel-resets.js";
import { manualResets, readStoredResets } from "./manual-resets.js";
import { HistoryGranularity, HistoryStore } from "./history.js";
import { assignAccounts } from "./accounts.js";
import { CliProxyClient, CooldownError } from "./providers/cliproxy.js";
import { RecentRequests, AccountActivityReader } from "./recent.js";
import { installMcp } from "./mcp.js";
import { fetchProxyModels } from "./proxy-models.js";
import { RenewalStore, ExpiryStore, SEED_RENEWALS, installRenewals } from "./renewals.js";
import { OAuthStore } from "../oauth/oauth-store.mjs";

// Load env from the shared volume (same .env that ai-sessions uses) so secrets
// live alongside the OAuth credentials instead of in Dokploy. Run before any
// `process.env.*` reads below.
const ENV_FILE = process.env.SHARED_ENV_FILE ?? "/home/node/workspace/.env";
try {
  const raw = await fs.readFile(ENV_FILE, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
  console.log(`loaded env from ${ENV_FILE}`);
} catch (err: any) {
  if (err?.code !== "ENOENT") console.warn(`could not read ${ENV_FILE}: ${err?.message ?? err}`);
}
import { openFiveHour } from "./providers/anthropic.js";
import { ManagerClient, ManagerAccount, LocalState, buildLocalUsage, loginRejected } from "./providers/local.js";
import { CodexWindow, reclassifyCodexWindows } from "./codex-windows.js";
import { listConnections } from "./providers/ninerouter.js";
import { fetchZaiUsage } from "./providers/zai.js";
import { fetchOpenRouterUsage } from "./providers/openrouter.js";
import { fetchOpenAiUsage } from "./providers/openai.js";
import { fetchJevUsage } from "./providers/jev.js";

const app = express();
const PORT = Number(process.env.PORT ?? 3000);
function parseHistoryRetentionMs(value: string | undefined) {
  if (value == null || value === "" || value === "forever" || value === "infinite" || value === "0") return Infinity;
  const days = Number(value);
  return Number.isFinite(days) && days > 0 ? days * 24 * 60 * 60 * 1000 : Infinity;
}
const HISTORY_RETENTION_MS = parseHistoryRetentionMs(process.env.USAGE_HISTORY_RETENTION_DAYS);
const HISTORY_FILE = process.env.USAGE_HISTORY_FILE ?? "/home/node/workspace/usage-history.jsonl";
const history = new HistoryStore({ retentionMs: HISTORY_RETENTION_MS, filePath: HISTORY_FILE });
await history.load();

// Last good raw value per provider, so a restart followed by a 429 still
// serves the previous numbers (with their real fetchedAt) instead of null.
const LAST_FILE = process.env.USAGE_LAST_FILE ?? path.join(path.dirname(HISTORY_FILE), "usage-last.json");
type SavedUsage = {
  data: unknown; fetchedAt: string;
  resetEvidence?: { connectionId: string; data: unknown };
};
let lastGood: Record<string, SavedUsage> = {};
try {
  lastGood = JSON.parse(await fs.readFile(LAST_FILE, "utf8"));
} catch (err: any) {
  if (err?.code !== "ENOENT") console.warn(`could not read ${LAST_FILE}: ${err?.message ?? err}`);
}
let lastWrite: Promise<void> = Promise.resolve();
function saveLast(provider: string, data: unknown, fetchedAt: Date) {
  const resetEvidence = lastGood[provider]?.resetEvidence;
  lastGood[provider] = { data, fetchedAt: fetchedAt.toISOString(), ...(resetEvidence ? { resetEvidence } : {}) };
  const body = JSON.stringify(lastGood);
  lastWrite = lastWrite
    .then(async () => {
      await fs.writeFile(`${LAST_FILE}.tmp`, body, "utf8");
      await fs.rename(`${LAST_FILE}.tmp`, LAST_FILE);
    })
    .catch((err) => console.warn(`could not write ${LAST_FILE}: ${err?.message ?? err}`));
}

// Window lengths for pacing. Declared before the first account sync, which can record
// passive history (and so enrich data) while this module is still initializing.
const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAY_MS = 7 * 24 * 60 * 60 * 1000;
const THIRTY_DAY_MS = 30 * 24 * 60 * 60 * 1000;

function remember<T>(provider: string): (data: T, fetchedAt: Date) => void {
  return (data: T, fetchedAt: Date) => {
    saveLast(provider, data, fetchedAt);
    recordHistory(provider, data, fetchedAt);
  };
}

// Claude/Codex accounts are checked about once a minute; unchanged samples are kept only every
// 5 min so the (unpruned) history file grows at roughly its old rate.
const ACCOUNT_HISTORY_UNCHANGED_MS = 5 * 60_000;

function recordHistory(provider: string, data: unknown, fetchedAt: Date) {
  const enriched = enrichProviderData(provider, data);
  const options = /^(claude|codex)\d*$/.test(provider) ? { unchangedEveryMs: ACCOUNT_HISTORY_UNCHANGED_MS } : {};
  if (!/^codex\d*$/.test(provider) || !enriched || typeof enriched !== "object") {
    history.recordProvider(provider, enriched, fetchedAt, options);
    return;
  }
  // Codex retains primary/secondary as compatibility aliases in /api/usage.
  // Do not duplicate those same values in history alongside the canonical
  // five_hour/seven_day series.
  const { primary: _primary, secondary: _secondary, ...codexData } = enriched as any;
  codexData.additional = (codexData.additional ?? []).map((a: any) => {
    const { primary: _p, secondary: _s, ...rest } = a;
    return rest;
  });
  history.recordProvider(provider, codexData, fetchedAt, options);
}

// Accept the workspace .env's existing names as fallbacks.
const ZAI_KEY = process.env.ZAI_API_KEY ?? process.env.ZAI_TOKEN;
const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY ?? process.env.OPENROUTER_TOKEN;
const OPENAI_KEY = process.env.OPENAI_ADMIN_KEY; // requires sk-admin-* — keep explicit
const OPENROUTER_MANAGEMENT_KEY = process.env.OPENROUTER_MANAGEMENT_KEY;

// Claude/Codex accounts are the credentials on CLIProxyAPI. usage-api holds no provider token
// and makes no request to Anthropic or ChatGPT: account numbers are read from local state only
// (CLIProxyAPI's account list and CPA Manager; see providers/local.ts).
const CLAUDE_ACCOUNT = process.env.CLIPROXYAPI_CLAUDE_EMAIL?.trim() || process.env.NINEROUTER_CLAUDE_ACCOUNT?.trim() || undefined;
const CLAUDE2_ACCOUNT = process.env.CLIPROXYAPI_CLAUDE2_EMAIL?.trim() || process.env.NINEROUTER_CLAUDE2_ACCOUNT?.trim() || undefined;
const CODEX_ACCOUNT = process.env.NINEROUTER_CODEX_ACCOUNT?.trim() || "etdofresh@gmail.com";
const CODEX2_ACCOUNT = process.env.NINEROUTER_CODEX2_ACCOUNT?.trim() || "etdofresh+dev@gmail.com";

// Legacy second-account kill switches remain supported. Other active
// connections are discovered automatically and assigned persistent numbers.
const CLAUDE2_OFF = /^(0|false|no|off)$/i.test((process.env.CLAUDE2_ENABLED ?? "").trim());
const CODEX2_OFF = /^(0|false|no|off)$/i.test((process.env.CODEX2_ENABLED ?? "").trim());

const cliProxy = process.env.CLIPROXYAPI_MANAGEMENT_KEY
  ? new CliProxyClient(process.env.CLIPROXYAPI_URL ?? "http://etzminisforumx1pro.lan:8317",
    process.env.CLIPROXYAPI_MANAGEMENT_KEY, JSON.parse(process.env.CLIPROXYAPI_ACCOUNT_ALIASES ?? "{}"))
  : null;

if (!cliProxy) try {
  const connections = listConnections();
  console.log(`9router connections: ${connections.map((c) => `${c.provider}:${c.email ?? c.name}`).join(", ") || "none"}`);
} catch (err: any) {
  console.warn(`could not read 9router's connection store at startup: ${err?.message ?? err}`);
}

// Manually set renewal dates, keyed like the account numbers below.
const RENEWALS_FILE = process.env.USAGE_RENEWALS_FILE ?? path.join(path.dirname(HISTORY_FILE), "usage-renewals.json");
const renewals = new RenewalStore(RENEWALS_FILE, process.env.RENEWAL_TIME_ZONE?.trim() || undefined);
await renewals.load(SEED_RENEWALS);
// Manual subscription end dates (Claude reports none); a Codex end date comes from ChatGPT.
const EXPIRIES_FILE = process.env.USAGE_EXPIRIES_FILE ?? path.join(path.dirname(HISTORY_FILE), "usage-expiries.json");
const expiries = new ExpiryStore(EXPIRIES_FILE, process.env.RENEWAL_TIME_ZONE?.trim() || undefined);
await expiries.load();

const MANAGER_URL = process.env.CPA_MANAGER_URL ?? "http://etzminisforumx1pro.lan:18317";
// Stored quota state (auto-ping results, saved snapshots). Reads only; see providers/local.ts.
const manager = process.env.CPA_MANAGER_KEY ? new ManagerClient(MANAGER_URL, process.env.CPA_MANAGER_KEY) : null;
const antigravityTarget = antigravitySnapshotTarget(process.env.ANTIGRAVITY_CPA_AUTH_FILE, process.env.ANTIGRAVITY_CPA_AUTH_INDEX);
let managerAccounts: ManagerAccount[] = [];
let localState: LocalState | null = null;
const codexPanelResets = new CodexPanelResetStore(path.join(path.dirname(HISTORY_FILE), "codex-panel-resets.json"));
await codexPanelResets.load().catch(() => console.warn("Could not read stored Codex panel reset observations"));
installCodexPanelResets(app, codexPanelResets, process.env.CLIPROXYAPI_MANAGEMENT_KEY,
  new Set(["http://etzminisforumx1pro.lan:8317", ...(process.env.CLIPROXYAPI_URL ? [new URL(process.env.CLIPROXYAPI_URL).origin] : [])]),
  () => managerAccounts);
const SIGN_IN_EXPIRED = "sign-in expired on the proxy; sign in again there (nothing is retried upstream)";
async function readLocalUsage(id: string): Promise<unknown> {
  if (!manager) throw new Error("no local quota source: CPA Manager is not configured (CPA_MANAGER_KEY)");
  const account = managerAccounts.find(a => a.id === id);
  if (!account) throw new Error("CLIProxyAPI account is no longer active");
  localState = await manager.state(antigravityTarget ? [...managerAccounts, antigravityTarget] : managerAccounts);
  const data = buildLocalUsage(account, localState);
  if (!data) throw new Error("no stored quota data for this account yet (not in use and not on auto-ping)");
  return data;
}

const ACCOUNTS_FILE = path.join(path.dirname(HISTORY_FILE), "usage-accounts.json");
let assignments: Record<string, string> = {};
try { assignments = JSON.parse(await fs.readFile(ACCOUNTS_FILE, "utf8")); }
catch (err: any) { if (err?.code !== "ENOENT") throw err; }
const accountPollers = new Map<string, { connectionId: string; name: string; family: string; priority: number | null; poller: AccountPoller; resets: ReturnType<typeof readStoredResets> }>();
// Reads are local and share one cached CPA Manager answer, so they need no spacing.
const upstreamSpacer = new UpstreamSpacer(0);
async function syncAccounts() {
  // Without CLIProxyAPI there is no local source of account state, so no accounts are tracked.
  const connections = cliProxy ? await cliProxy.listAccounts() : [];
  managerAccounts = connections.map(c => ({ id: c.id, provider: c.provider, email: c.email, fileName: c.fileName,
    authIndex: c.authIndex, accountId: c.accountId }));
  const next = assignAccounts(connections, assignments, {
    claude: CLAUDE_ACCOUNT, claude2: CLAUDE2_ACCOUNT, codex: CODEX_ACCOUNT, codex2: CODEX2_ACCOUNT,
  });
  if (JSON.stringify(next) !== JSON.stringify(assignments)) {
    await fs.writeFile(ACCOUNTS_FILE, JSON.stringify(next), "utf8");
    assignments = next;
  }
  const active = new Set<string>();
  for (const [key, id] of Object.entries(assignments)) {
    const connection = connections.find(c => c.id === id);
    if (!connection || (key === "claude2" && CLAUDE2_OFF) || (key === "codex2" && CODEX2_OFF)) continue;
    active.add(key);
    const priority = connection.priority;
    const observation = connection.observation;
    // Expired sign-ins are read from local state (proxy credential status, auto-ping's last answer).
    const expired = loginRejected(connection.loginExpired, connection.fileName ? localState?.autoPing.get(connection.fileName) : undefined);
    const existing = accountPollers.get(key);
    if (existing?.connectionId === id) {
      existing.name = connection.email ?? connection.name;
      existing.priority = priority;
      existing.poller.loginExpired = expired;
      existing.poller.observe(observation);
      continue;
    }
    existing?.poller.stop();
    const family = connection.provider;
    // Local reads only: CPA Manager's stored state, plus the proxy's headers (see account-poller.ts).
    const poller = new AccountPoller(key, family, () => readLocalUsage(id),
      { onActive: remember(key), onPassive: (data, at) => recordHistory(key, data, at), spacer: upstreamSpacer });
    poller.loginExpired = expired;
    const last = lastGood[key];
    if (last && !existing) poller.seed(last.data, last.fetchedAt);
    const saved = last?.resetEvidence?.connectionId === id ? last.resetEvidence.data : last?.data;
    const resets = readStoredResets(family, id, saved);
    if (last && resets) {
      // Carry reset evidence through subsequent quota-only writes, preserving its original timestamp.
      const raw = saved as Record<string, unknown>;
      last.resetEvidence = { connectionId: id, data: {
        connection_id: id, reset_credits_checked_at: raw.reset_credits_checked_at,
        reset_credits: raw.reset_credits, cedar_ember: raw.cedar_ember, rate_limit_reset_credits: raw.rate_limit_reset_credits,
      } };
    }
    poller.observe(observation);
    accountPollers.set(key, { connectionId: id, name: connection.email ?? connection.name, family, priority, poller, resets });
    // Reads are local and share one cached CPA Manager answer, so every account starts at once.
    poller.start();
  }
  for (const [key, account] of accountPollers) {
    if (!active.has(key)) { account.poller.stop(); accountPollers.delete(key); }
  }
}
await syncAccounts();
// CPA's account listing is a local call and carries the passive headers, so read it often.
// A slow listing (25 s timeout) must not overlap the next one, which could start duplicate pollers.
let syncing = false;
setInterval(() => {
  if (syncing) return;
  syncing = true;
  void syncAccounts().catch(err => console.warn("account discovery failed:", err.message)).finally(() => { syncing = false; });
}, 15_000);
const zai = ZAI_KEY ? new Poller("zai", () => fetchZaiUsage(ZAI_KEY), remember("zai")) : null;
const openrouter = OPENROUTER_KEY ? new Poller("openrouter", () => fetchOpenRouterUsage(OPENROUTER_KEY, OPENROUTER_MANAGEMENT_KEY), remember("openrouter")) : null;
const openai = OPENAI_KEY ? new Poller("openai", () => fetchOpenAiUsage(OPENAI_KEY), remember("openai")) : null;
const jev = OPENROUTER_MANAGEMENT_KEY
  ? new Poller("jev", () => fetchJevUsage(OPENROUTER_MANAGEMENT_KEY))
  : null;

for (const p of [zai, openrouter, openai, jev]) {
  const last = p ? lastGood[p.name] : undefined;
  if (p && last) (p as Poller<any>).seed(last.data, last.fetchedAt);
}
zai?.start();
openrouter?.start();
openai?.start();
jev?.start();

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

const analyticsReader = process.env.CPA_MANAGER_KEY ? new AnalyticsReader(process.env.CPA_MANAGER_URL ?? "http://etzminisforumx1pro.lan:18317", process.env.CPA_MANAGER_KEY) : null;
const recentRequests = process.env.CPA_MANAGER_KEY
  ? new RecentRequests(process.env.CPA_MANAGER_URL ?? "http://etzminisforumx1pro.lan:18317", process.env.CPA_MANAGER_KEY)
  : null;
const accountActivity = process.env.CPA_MANAGER_KEY
  ? new AccountActivityReader(process.env.CPA_MANAGER_URL ?? "http://etzminisforumx1pro.lan:18317", process.env.CPA_MANAGER_KEY)
  : null;
app.get("/api/recent", async (_req, res) => {
  if (!recentRequests) { res.json({ source: "cliproxyapi", exchanges: [] }); return; }
  try { res.json({ source: "cliproxyapi", exchanges: await recentRequests.get() }); }
  catch { res.status(503).json({ error: "Recent request history is unavailable", exchanges: [] }); }
});

// Pacing math: given a window of length windowMs ending at resetAt, compute
// what used% would be on a perfectly linear burn from windowStart to now.
// slack = expected − used (positive = under pace, negative = over pace).
function pacing(usedPct: number, resetIso: string | null, windowMs: number) {
  if (!resetIso) return { expected_percent: null, slack: null };
  const reset = Date.parse(resetIso);
  if (!Number.isFinite(reset)) return { expected_percent: null, slack: null };
  const elapsedMs = Date.now() - (reset - windowMs);
  const expected = Math.max(0, Math.min(100, (elapsedMs / windowMs) * 100));
  return { expected_percent: expected, slack: expected - usedPct };
}


function enrichClaude(snap: { data?: any }) {
  if (!snap.data) return snap;
  const d = snap.data;
  const enrichSeven = <T extends { utilization: number; resets_at: string | null } | null>(w: T): T =>
    (w ? { ...w, ...pacing(w.utilization, w.resets_at, SEVEN_DAY_MS) } : w) as T;
  // Only some accounts have a 5-hour window; absent or already reset reads as null, not 0%.
  const f = openFiveHour(d.five_hour);
  return {
    ...snap,
    data: {
      ...d,
      five_hour: f ? { ...f, ...pacing(f.utilization, f.resets_at, FIVE_HOUR_MS) } : null,
      // No weekly number from any local source stays null; it is never shown as 0%.
      seven_day: enrichSeven(d.seven_day ?? null),
      seven_day_sonnet: enrichSeven(d.seven_day_sonnet),
      seven_day_opus: enrichSeven(d.seven_day_opus),
      seven_day_design: enrichSeven(d.seven_day_design),
      seven_day_fable: enrichSeven(d.seven_day_fable),
    },
  };
}

function enrichCodex(snap: { data?: any }) {
  if (!snap.data) return snap;
  const d = snap.data;
  const enrichWin = (w: CodexWindow | null, fallbackMin: number) => {
    if (!w) return null;
    const ms = (w.window_minutes || fallbackMin) * 60 * 1000;
    return { ...w, ...pacing(w.used_percent, w.resets_at, ms) };
  };
  // Filed by length, so results saved before the 24-hour slot existed (a 1440-minute window
  // under five_hour) read correctly without another upstream check.
  const enrichAll = (raw: any) => {
    const w = reclassifyCodexWindows(raw);
    return { five_hour: enrichWin(w.five_hour, 300), one_day: enrichWin(w.one_day, 1440), seven_day: enrichWin(w.seven_day, 10080) };
  };
  const windows = enrichAll(d);
  return {
    ...snap,
    data: {
      ...d,
      ...windows,
      // Preserve the old API fields, but keep their historical semantic
      // meanings rather than mirroring OpenAI's now-variable raw slots.
      // The 24-hour window has no legacy alias; it is only in one_day.
      primary: windows.five_hour,
      secondary: windows.seven_day,
      additional: (d.additional ?? []).map((a: any) => {
        const additional = enrichAll(a);
        return {
          ...a,
          ...additional,
          primary: additional.five_hour,
          secondary: additional.seven_day,
        };
      }),
    },
  };
}

function enrichZai(snap: { data?: any }) {
  if (!("data" in snap) || !snap.data) return snap;
  const d = snap.data;
  return {
    ...snap,
    data: {
      ...d,
      five_hour: d.five_hour
        ? { ...d.five_hour, ...pacing(d.five_hour.used_percent, d.five_hour.resets_at, FIVE_HOUR_MS) }
        : null,
      monthly: d.monthly
        ? { ...d.monthly, ...pacing(d.monthly.used_percent, d.monthly.resets_at, THIRTY_DAY_MS) }
        : null,
    },
  };
}

function enrichProviderData(provider: string, data: unknown): unknown {
  if (/^claude\d*$/.test(provider)) return enrichClaude({ data }).data;
  if (/^codex\d*$/.test(provider)) return enrichCodex({ data }).data;
  if (provider === "zai") return enrichZai({ data }).data;
  return data;
}

function currentProviders(): Record<string, any> {
  const providers: Record<string, any> = {};
  for (const [key, account] of accountPollers) {
    const snapshot = account.poller.snapshot();
    const data = enrichProviderData(key, snapshot.data) as Record<string, unknown> | null;
    const panelResets = account.family === "codex" ? codexPanelResets.get(account.connectionId) : null;
    const savedResets = panelResets && (!account.resets || panelResets.observed_at >= account.resets.observed_at)
      ? panelResets : account.resets;
    providers[key] = {
      ...snapshot, data: data?.reset_credits ? { ...data, reset_credits: null, reset_credits_checked_at: null } : data,
      ...(snapshot.loginExpired ? { error: SIGN_IN_EXPIRED } : {}),
      manual_resets: manualResets(account.family, savedResets),
      account: { id: account.connectionId, name: account.name, family: account.family, priority: account.priority },
      renewal: renewals.resolve(key, (snapshot.data as any)?.subscription),
      expiry: expiries.resolve(key, (snapshot.data as any)?.subscription),
      source: "local",
    };
  }
  providers.zai = zai ? enrichZai(zai.snapshot()) : { data: null, error: "ZAI_API_KEY not set" };
  providers.openrouter = openrouter?.snapshot() ?? { data: null, error: "OPENROUTER_API_KEY not set" };
  providers.openai = openai?.snapshot() ?? { data: null, error: "OPENAI_ADMIN_KEY not set" };
  providers.jev = jev?.snapshot() ?? { data: null, error: "OPENROUTER_MANAGEMENT_KEY not set" };
  return providers;
}

const antigravityQuota = await readAntigravityQuota(process.env.ANTIGRAVITY_QUOTA_SNAPSHOT_FILE);
const currentNativeUsage = (now = Date.now()) => nativeUsageAt(antigravityQuota, now,
  antigravityTarget ? localState?.snapshots.get(antigravityTarget.id) : undefined);
app.get("/api/usage", (_req, res) => {
  res.json({
    timestamp: new Date().toISOString(),
    providers: currentProviders(),
    native_usage: currentNativeUsage(),
  });
});

app.get("/api/history", (req, res) => {
  const requested = typeof req.query.granularity === "string" ? req.query.granularity : "daily";
  const granularity: HistoryGranularity = requested === "fine" || requested === "hourly" || requested === "daily"
    ? requested
    : "daily";
  res.json(history.toSeries(granularity));
});

const OWNER_KEY = process.env.USAGE_MCP_OWNER_KEY?.trim() || undefined;
installRenewals(app, renewals, OWNER_KEY, expiries);

// Read-only MCP at /mcp (owner-key OAuth). Off unless USAGE_MCP_OWNER_KEY is set.
const mcpEnabled = installMcp(app, {
  ownerKey: OWNER_KEY,
  publicOrigin: process.env.USAGE_MCP_PUBLIC_ORIGIN?.trim() || "https://usage.etdofresh.com",
  store: OWNER_KEY
    ? new OAuthStore(process.env.USAGE_MCP_OAUTH_DB ?? path.join(path.dirname(HISTORY_FILE), "mcp-oauth.db"))
    : undefined,
  getAnalytics: async () => analyticsReader ? await analyticsReader.get() : null,
  getProviders: currentProviders,
  getNativeUsage: currentNativeUsage,
  getProxyAccounts: () => cliProxy?.proxyAccounts ?? null,
  ...(cliProxy ? { clearProxyCooldown: async (key: string) => {
    const account = accountPollers.get(key);
    if (!account) throw new CooldownError("not_found", "No tracked account with that key. Use list_accounts.");
    const cleared = await cliProxy.clearCooldown(account.connectionId);
    console.log(JSON.stringify({ event: "proxy_cooldown_cleared", account: key, provider: cleared.provider,
      auth_file: cleared.auth_file, auth_index: cleared.auth_index, models_reset: cleared.models_reset.length }));
    return cleared;
  } } : {}),
  ...(cliProxy ? { listModels: () => fetchProxyModels(process.env.CLIPROXYAPI_URL ?? "http://etzminisforumx1pro.lan:8317",
    process.env.CLIPROXYAPI_CLIENT_KEY?.trim() || undefined) } : {}),
  refreshUsage: async (key: string) => {
    const account = accountPollers.get(key);
    if (!account) return null;
    const outcome = await account.poller.refreshNow();
    console.log(JSON.stringify({ event: "usage_refresh", account: key, attempted: outcome.attempted, ok: outcome.ok,
      skipped: outcome.skippedReason }));
    const snapshot = currentProviders()[key];
    return snapshot ? { outcome, snapshot } : null;
  },
  getHistory: (granularity) => history.toSeries(granularity),
  getActivity: async (hours) => {
    if (!accountActivity) return null;
    try { return await accountActivity.get(hours); } catch { return null; }
  },
  getRecent: async () => {
    if (!recentRequests) return null;
    try { return await recentRequests.get(); } catch { return null; }
  },
});
console.log(`usage MCP ${mcpEnabled ? "enabled at /mcp" : "off (USAGE_MCP_OWNER_KEY not set)"}`);

// Serve the dashboard UI from /public.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
// dist/server.js -> ../public ; src/server.ts (tsx) -> ../public
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");
app.use(express.static(PUBLIC_DIR, { index: "index.html" }));

app.listen(PORT, () => {
  console.log(`usage-api listening on http://localhost:${PORT}`);
});

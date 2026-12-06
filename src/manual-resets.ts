import { classifyClaudeGrant } from "./providers/anthropic.js";

type Family = "claude" | "codex";
type Grant = {
  id: string | null; label: string | null; type: string; scope: string[];
  remaining_count: number | null; status: string | null; usable_now: boolean | null;
  starts_at: string | null; expires_at: string | null;
};
type ResetType = { type: string; available_count: number | null; scope: string[] };
type Observation = {
  observed_at: string; source: "stored_usage" | "cliproxy_panel"; eligible: boolean | null; eligibility_reason: string | null;
  available_count: number | null; next_expires_at: string | null; types: ResetType[]; grants: Grant[] | null;
};

const record = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
const str = (v: unknown) => typeof v === "string" && v.length > 0 ? v : null;
const bool = (v: unknown) => typeof v === "boolean" ? v : null;
const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
function date(v: unknown) {
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function grant(g: Record<string, unknown>, family: Family, rawClaude: boolean): Grant {
  const scope = Array.isArray(g.clears) ? [...new Set(g.clears.filter((v): v is string => typeof v === "string"))].sort() : [];
  const remaining = rawClaude ? count(g.resets_left) : g.status === "available" || g.status === "paused" ? 1 : null;
  return {
    id: family === "claude" ? str(rawClaude ? g.id : g.grant_id) : null, label: family === "claude" ? str(g.label) : null,
    type: family === "codex" ? "banked" : classifyClaudeGrant({ clears: scope }),
    scope, remaining_count: remaining, usable_now: bool(g.usable_now),
    status: rawClaude ? g.paused === true ? "paused" : remaining === 0 ? "exhausted" : null : str(g.status),
    starts_at: date(rawClaude ? g.starts_at : g.granted_at), expires_at: date(rawClaude ? g.ends_at : g.expires_at),
  };
}

function rawState(g: Grant, at: string): boolean {
  return g.status !== "paused" && (!g.starts_at || g.starts_at <= at) && (!g.expires_at || g.expires_at > at);
}

/** Read only observations already saved with their account, using the reset's own time. */
export function readStoredResets(family: string, connectionId: string, data: unknown): Observation | null {
  if (family !== "claude" && family !== "codex") return null;
  const d = record(data);
  if (!d || d.connection_id !== connectionId) return null;
  const observed_at = date(d.reset_credits_checked_at);
  if (!observed_at) return null;
  const raw = family === "claude" ? record(d.cedar_ember) : null;
  const summary = record(d.reset_credits) ?? (family === "codex" ? record(d.rate_limit_reset_credits) : null);
  if (!raw && !summary) return null;

  const eligible = raw ? bool(raw.eligible) : family === "claude" && summary ? true : null;
  const list = raw ? raw.grants : summary?.credits;
  const entries = Array.isArray(list) ? list.map(record) : null;
  let grants = entries?.flatMap(g => g ? [grant(g, family, raw !== null)] : []) ?? null;
  // The Claude legacy list contains one entry per reset, even when several came from the same grant.
  // Raw Claude records carry the balance per grant. Repeated IDs there are duplicate observations.
  if (grants && family === "claude") {
    const grouped = new Map<string, Grant>();
    for (const g of grants) {
      const key = g.id ?? JSON.stringify(g);
      const previous = grouped.get(key);
      if (!previous) grouped.set(key, g);
      else if (!raw) {
        previous.remaining_count = previous.remaining_count === null || g.remaining_count === null
          ? null : previous.remaining_count + g.remaining_count;
      } else if (JSON.stringify(previous) !== JSON.stringify(g)) {
        // Conflicting balances for the same grant do not establish a count.
        previous.remaining_count = null;
      }
    }
    grants = [...grouped.values()];
  }

  const types = family === "claude"
    ? [{ type: "weekly", scope: ["seven_day"] }, { type: "fable", scope: ["seven_day_overage_included"] }, { type: "other", scope: [] }]
    : [{ type: "banked", scope: [] }];
  const countable = grants?.filter(g => raw ? rawState(g, observed_at) : g.status === "available");
  const complete = entries !== null && entries.every(g => g !== null) && countable?.every(g => g.remaining_count !== null);
  const total = (groups: Grant[] | undefined) => groups?.reduce((sum, g) => sum + (g.remaining_count ?? 0), 0) ?? 0;
  const available_count = eligible === false ? null : raw
    ? eligible === true && complete ? total(countable) : null
    : count(summary?.available_count);
  const perType = (type: string) => {
    if (available_count === null) return null;
    if (family === "codex") return available_count;
    return raw ? total(countable?.filter(g => g.type === type)) : count(summary?.[type + "_available"]);
  };
  return {
    observed_at, source: "stored_usage", eligible, eligibility_reason: str(raw?.ineligible_reason),
    available_count, next_expires_at: date(summary?.next_expires_at)
      ?? countable?.flatMap(g => g.expires_at && (g.remaining_count ?? 0) > 0 ? [g.expires_at] : []).sort()[0] ?? null,
    types: types.map(t => ({ ...t, available_count: perType(t.type) })), grants,
  };
}

export function manualResets(family: string, saved: Observation | null, now = Date.now()) {
  const last = saved && Date.parse(saved.observed_at) <= now
    ? { ...saved, status: saved.eligible === false ? "ineligible"
      : saved.available_count === null ? "unavailable" : saved.available_count === 0 ? "zero" : "available", freshness: "historical" as const }
    : null;
  return {
    status: "unavailable" as const,
    available_count: null,
    missing_field: family === "claude" ? "cedar_ember.eligible and cedar_ember.grants[].resets_left" : "rate_limit_reset_credits.available_count",
    last_observation: last,
  };
}

import { createHmac, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import express from "express";
import { readStoredResets } from "./manual-resets.js";

const CODEX_PATH = "/api/codex-panel-reset-observation";
const CLAUDE_PATH = "/api/claude-panel-reset-observation";
const PATHS = [CODEX_PATH, CLAUDE_PATH];
const SIGNING_DOMAIN = "usage-api:codex-panel-reset-observation:v1\n";
const MAX_DELAY = 5 * 60_000;

type Credit = { granted_at: string | null; expires_at: string };
type ClaudeGrant = {
  id: string; label?: string; resets_left: number; clears: string[];
  starts_at?: string; ends_at?: string; paused?: boolean; usable_now?: boolean;
};
type Reading = { observed_at: string } & (
  { available_count: number; credits: Credit[] | null } |
  { cedar_ember: { eligible: boolean; ineligible_reason?: string; grants?: ClaudeGrant[] } }
);
type Account = { id: string; provider: string; authIndex: string; accountId: string | null };

function instant(v: unknown) {
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function reading(raw: unknown): Reading | null {
  if (raw && typeof raw === "object" && "cedar_ember" in raw) {
    const row = raw as { observed_at?: unknown; cedar_ember?: Record<string, unknown> };
    const observed_at = instant(row.observed_at);
    const source = row.cedar_ember;
    if (!observed_at || typeof source?.eligible !== "boolean") return null;
    const grants: ClaudeGrant[] = [];
    if (source.grants !== undefined) {
      if (!Array.isArray(source.grants) || source.grants.length > 32) return null;
      for (const g of source.grants) {
        if (typeof g?.id !== "string" || !/^[a-z0-9_-]{1,40}$/i.test(g.id) ||
            !Number.isSafeInteger(g.resets_left) || g.resets_left < 0 || g.resets_left > 100 ||
            !Array.isArray(g.clears) || g.clears.length > 20 ||
            g.clears.some((k: unknown) => typeof k !== "string" || !/^[a-z0-9_]{1,80}$/i.test(k))) return null;
        const starts = instant(g.starts_at), ends = instant(g.ends_at);
        if ((g.starts_at != null && !starts) || (g.ends_at != null && !ends)) return null;
        grants.push({
          id: g.id, resets_left: g.resets_left, clears: g.clears,
          label: typeof g.label === "string" ? g.label.slice(0, 120) : undefined,
          starts_at: starts ?? undefined, ends_at: ends ?? undefined,
          paused: typeof g.paused === "boolean" ? g.paused : undefined,
          usable_now: typeof g.usable_now === "boolean" ? g.usable_now : undefined,
        });
      }
    }
    return { observed_at, cedar_ember: {
      eligible: source.eligible,
      ineligible_reason: typeof source.ineligible_reason === "string" ? source.ineligible_reason.slice(0, 80) : undefined,
      grants: source.grants === undefined ? undefined : grants,
    } };
  }
  const r = raw as { available_count?: unknown; observed_at?: unknown; credits?: Credit[] } | null;
  if (!r || typeof r.available_count !== "number" || !Number.isSafeInteger(r.available_count) ||
      r.available_count < 0 || r.available_count > 1000) return null;
  const observed_at = instant(r.observed_at);
  if (!observed_at) return null;
  const credits: Credit[] | null = Array.isArray(r.credits) && r.credits.length <= 100
    ? r.credits.flatMap(g => {
      const expires_at = instant(g?.expires_at);
      return expires_at ? [{ expires_at, granted_at: instant(g.granted_at) }] : [];
    })
    : null;
  return { observed_at, available_count: r.available_count, credits };
}

export class CodexPanelResetStore {
  private saved = new Map<string, Reading>();
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string) {}

  async load() {
    try {
      const rows = JSON.parse(await fs.readFile(this.file, "utf8"));
      for (const [id, row] of Object.entries(rows)) {
        const parsed = reading(row);
        if (parsed) this.saved.set(id, parsed);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }

  get(id: string) {
    const saved = this.saved.get(id);
    if (!saved) return null;
    const meta = { connection_id: id, reset_credits_checked_at: saved.observed_at };
    const decoded = "cedar_ember" in saved
      ? readStoredResets("claude", id, { ...meta, cedar_ember: saved.cedar_ember })
      : readStoredResets("codex", id, { ...meta, reset_credits: {
        available_count: saved.available_count,
        credits: saved.credits?.map(g => ({ ...g, status: "available" })) ?? null,
      } });
    return decoded ? { ...decoded, source: "cliproxy_panel" as const } : null;
  }

  set(id: string, row: Reading): Promise<void> {
    const write = this.pending.then(async () => {
      const previous = this.saved.get(id);
      if (previous && previous.observed_at >= row.observed_at) return;
      const contents = Object.fromEntries(this.saved);
      contents[id] = row;
      await fs.writeFile(this.file + ".tmp", JSON.stringify(contents), { mode: 0o600 });
      await fs.rename(this.file + ".tmp", this.file);
      this.saved.set(id, row);
    });
    this.pending = write.catch(() => undefined);
    return write;
  }
}

export function signPanelReading(key: string, body: string) {
  return createHmac("sha256", key).update(SIGNING_DOMAIN).update(body).digest();
}

export function installCodexPanelResets(app: express.Express, store: CodexPanelResetStore,
  key: string | undefined, origins: ReadonlySet<string>, accounts: () => Account[], now = Date.now) {
  const originGuard: express.RequestHandler = (req, res, next) => {
    const origin = req.get("Origin");
    if (!key || !origin || !origins.has(origin)) { res.sendStatus(403); return; }
    res.vary("Origin");
    res.set("Access-Control-Allow-Origin", origin);
    next();
  };
  app.options(PATHS, originGuard, (_req, res) => {
    res.set("Access-Control-Allow-Methods", "POST");
    res.set("Access-Control-Allow-Headers", "Content-Type, X-Reset-Observation-Signature");
    res.sendStatus(204);
  });
  app.post(PATHS, originGuard, express.text({ type: "application/json", limit: "16kb" }), async (req, res) => {
    const signature = req.get("X-Reset-Observation-Signature") ?? "";
    if (typeof req.body !== "string" || !/^[0-9a-f]{64}$/.test(signature) ||
        !timingSafeEqual(signPanelReading(key!, req.body), Buffer.from(signature, "hex"))) {
      res.sendStatus(401); return;
    }
    let data;
    try { data = JSON.parse(req.body); } catch { res.sendStatus(400); return; }
    const row = reading(data);
    const age = row ? now() - Date.parse(row.observed_at) : Infinity;
    if (!row || age < -30_000 || age > MAX_DELAY) { res.sendStatus(400); return; }
    const family = "cedar_ember" in row ? "claude" : "codex";
    if ((req.path === CLAUDE_PATH) !== (family === "claude")) { res.sendStatus(400); return; }
    const matches = accounts().filter(a => a.provider === family && a.authIndex && a.authIndex === data.auth_index &&
      (family === "claude" || (a.accountId && a.accountId === data.workspace_id)));
    if (matches.length !== 1) { res.sendStatus(404); return; }
    try { await store.set(matches[0].id, row); }
    catch { res.sendStatus(503); return; }
    res.sendStatus(204);
  });
}

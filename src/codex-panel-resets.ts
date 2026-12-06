import { createHmac, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import express from "express";
import { readStoredResets } from "./manual-resets.js";

const PATH = "/api/codex-panel-reset-observation";
const SIGNING_DOMAIN = "usage-api:codex-panel-reset-observation:v1\n";
const MAX_DELAY = 5 * 60_000;

type Credit = { granted_at: string | null; expires_at: string };
type Reading = { observed_at: string; available_count: number; credits: Credit[] | null };
type Account = { id: string; provider: string; authIndex: string; accountId: string | null };

function instant(v: unknown) {
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function reading(raw: unknown): Reading | null {
  const r = raw as Partial<Reading> | null;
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
    const decoded = readStoredResets("codex", id, {
      connection_id: id, reset_credits_checked_at: saved.observed_at,
      reset_credits: {
        available_count: saved.available_count,
        credits: saved.credits?.map(g => ({ ...g, status: "available" })) ?? null,
      },
    });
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
  app.options(PATH, originGuard, (_req, res) => {
    res.set("Access-Control-Allow-Methods", "POST");
    res.set("Access-Control-Allow-Headers", "Content-Type, X-Reset-Observation-Signature");
    res.sendStatus(204);
  });
  app.post(PATH, originGuard, express.text({ type: "application/json", limit: "16kb" }), async (req, res) => {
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
    const matches = accounts().filter(a => a.provider === "codex" && a.authIndex &&
      a.authIndex === data.auth_index && a.accountId && a.accountId === data.workspace_id);
    if (matches.length !== 1) { res.sendStatus(404); return; }
    try { await store.set(matches[0].id, row); }
    catch { res.sendStatus(503); return; }
    res.sendStatus(204);
  });
}

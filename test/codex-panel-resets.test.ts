import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import express from "express";
import { build } from "esbuild";
import { CodexPanelResetStore, installCodexPanelResets, signPanelReading } from "../src/codex-panel-resets.js";
import { manualResets } from "../src/manual-resets.js";

test("panel signs its existing result, Usage API binds and persists it, and zero survives restart", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "usage-codex-panel-"));
  const file = path.join(scratch, "resets.json");
  const store = new CodexPanelResetStore(file);
  await store.load();
  const app = express();
  const key = "synthetic-management-key";
  const origin = "http://etzminisforumx1pro.lan:8317";
  const now = Date.parse("2026-12-06T12:00:00Z");
  const account = { id: "fixture-account", provider: "codex", authIndex: "fixture-index", accountId: "fixture-workspace" };
  const claude = { id: "fixture-claude", provider: "claude", authIndex: "claude-index", accountId: null };
  installCodexPanelResets(app, store, key, new Set([origin]), () => [account, claude], () => now);

  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/api/codex-panel-reset-observation`;
    const response = (body: string, sig: string, sender = origin, endpoint = url) => fetch(endpoint, {
      method: "POST", body,
      headers: { Origin: sender, "Content-Type": "application/json", "X-Reset-Observation-Signature": sig },
      signal: AbortSignal.timeout(3000),
    });
    const fixture = { auth_index: account.authIndex, workspace_id: account.accountId, observed_at: new Date(now).toISOString(),
      available_count: 0, credits: null };
    const fixtureBody = JSON.stringify(fixture);
    assert.equal((await response(fixtureBody, "0".repeat(64))).status, 401);
    assert.equal((await response(fixtureBody, signPanelReading(key, fixtureBody).toString("hex"), "https://other.example")).status, 403);
    const wrongAccount = JSON.stringify({ ...fixture, workspace_id: "foreign" });
    assert.equal((await response(wrongAccount, signPanelReading(key, wrongAccount).toString("hex"))).status, 404);

    const bridge = await build({ entryPoints: ["scripts/codex-panel-reset-bridge.mjs"], bundle: true, write: false });
    const requests: number[] = [];
    const browser = {
      URL, TextEncoder, Date, Uint8Array, AbortSignal,
      location: { origin, href: origin + "/management.html" },
      fetch: async (_url: string, opts: RequestInit) => {
        assert.ok(typeof opts.body === "string");
        assert.ok(!opts.body.includes(key));
        const headers = opts.headers as Record<string, string>;
        assert.ok(!("Authorization" in headers));
        const endpoint = _url.includes("/claude-panel-") ? url.replace("/codex-panel-", "/claude-panel-") : url;
        const result = await response(opts.body, headers["X-Reset-Observation-Signature"], origin, endpoint);
        requests.push(result.status);
        return result;
      },
      usageApiSaveCodexReset: undefined as unknown as (...args: unknown[]) => Promise<void>,
      usageApiSaveClaudeReset: undefined as unknown as (...args: unknown[]) => Promise<void>,
    };
    vm.runInNewContext(bridge.outputFiles[0].text, browser);
    const client = { managementKey: key, apiBase: origin, getConnectionRevision: () => 2 };
    await browser.usageApiSaveCodexReset(client, 1, account.authIndex, account.accountId, 2, now, { credits: [] });
    assert.deepEqual(requests, []);
    await browser.usageApiSaveCodexReset(client, 2, account.authIndex, account.accountId, 2, now - 1000,
      { credits: [], error: "detail unavailable" });
    assert.deepEqual(requests, [204]);
    assert.equal(store.get(account.id)?.available_count, 2);
    assert.equal(store.get(account.id)?.source, "cliproxy_panel");
    assert.equal(store.get(account.id)?.grants, null);
    assert.equal((await response(fixtureBody, signPanelReading(key, fixtureBody).toString("hex"))).status, 204);
    const older = JSON.stringify({ ...fixture, available_count: 15, observed_at: new Date(now - 5000).toISOString() });
    assert.equal((await response(older, signPanelReading(key, older).toString("hex"))).status, 204);
    const grants = [
      { id: "full", resetsLeft: 1, clears: ["seven_day", "seven_day_overage_included"] },
      { id: "fable", resetsLeft: 2, clears: ["seven_day_overage_included"], usableNow: false },
      { id: "paused", resetsLeft: 1, clears: ["seven_day"], paused: true },
    ];
    await browser.usageApiSaveClaudeReset(client, 2, claude.authIndex, now - 1000, { eligible: true, grants }, { grants });
    assert.equal(requests.at(-1), 204);
    assert.equal(store.get(claude.id)?.available_count, 3);
    assert.deepEqual(store.get(claude.id)?.types.map(t => t.available_count), [1, 2, 0]);
    await browser.usageApiSaveClaudeReset(client, 2, claude.authIndex, now,
      { eligible: false, ineligibleReason: "plan_changed", grants: [] }, { grants: [] });
    assert.equal(requests.at(-1), 204);
    const reopened = new CodexPanelResetStore(file);
    await reopened.load();
    assert.equal(manualResets("codex", reopened.get(account.id), now).last_observation?.status, "zero");
    assert.equal(manualResets("claude", reopened.get(claude.id), now).last_observation?.status, "ineligible");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(scratch, { recursive: true, force: true });
  }
});

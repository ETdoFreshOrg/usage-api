import assert from "node:assert/strict";
import test from "node:test";
import { manualResets, readStoredResets } from "../src/manual-resets.js";

const checked = "2026-11-11T14:22:31Z";
const now = Date.parse("2026-12-05T20:00:00Z");
const stored = { connection_id: "id", reset_credits_checked_at: checked };
const claude = (cedar_ember: unknown) => manualResets("claude", readStoredResets("claude", "id", { ...stored, cedar_ember }), now);

test("historic Claude grants count once by cleared scope and retain exhausted or blocked details", () => {
  const fable = { id: "launch-2610-fable", type: "full", resets_left: 2,
    clears: ["seven_day_overage_included"], ends_at: "2027-03-09T07:59:00Z", usable_now: false };
  const result = claude({ eligible: true, grants: [
    { id: "full-reset-2611", resets_left: 1, clears: ["seven_day", "seven_day_overage_included"] },
    fable, { ...fable },
    { id: "spent", clears: ["seven_day"], resets_left: 0 },
    { id: "future", clears: ["seven_day"], resets_left: 1, starts_at: "2026-11-12T00:00:00Z" },
    { id: "other", clears: ["seven_day_design"], resets_left: 1 },
    { id: "paused", clears: ["seven_day"], resets_left: 1, paused: true },
    { id: "expired", clears: ["seven_day"], resets_left: 1, ends_at: checked },
  ] });
  assert.equal(result.available_count, null);
  assert.equal(result.status, "unavailable");
  assert.equal(result.last_observation?.available_count, 4);
  assert.deepEqual(result.last_observation?.types.map(x => [x.type, x.available_count]), [["weekly", 1], ["fable", 2], ["other", 1]]);
  assert.equal(result.last_observation?.freshness, "historical");
  assert.equal(result.last_observation?.grants?.length, 7);
  assert.equal(result.last_observation?.grants?.find(x => x.type === "fable")?.usable_now, false);
  assert.equal(result.last_observation?.grants?.find(x => x.id === "spent")?.status, "exhausted");
});

test("distinguishes explicit zero, ineligible, and missing or conflicting evidence", () => {
  assert.equal(claude({ eligible: true, grants: [] }).last_observation?.status, "zero");
  assert.equal(claude({ eligible: true }).last_observation?.status, "unavailable");
  assert.equal(claude({ eligible: true, grants: [{ id: "x" }] }).last_observation?.available_count, null);
  assert.equal(claude({ eligible: true, grants: [{ id: "x", resets_left: 1 }, { id: "x", resets_left: 2 }] }).last_observation?.available_count, null);
  const last = claude({ eligible: false, ineligible_reason: "plan_changed", grants: [] }).last_observation;
  assert.equal(last?.status, "ineligible");
  assert.equal(last?.eligibility_reason, "plan_changed");
  assert.equal(last?.available_count, null);
});

test("Codex summary is authoritative and separate from the available grant details and spending credits", () => {
  const observed = (data: object) => manualResets("codex", readStoredResets("codex", "id", { ...stored, ...data }), now);
  assert.equal(observed({ credits_balance: "100", rate_limit: { reset_at: 123 } }).last_observation, null);
  assert.equal(observed({ rate_limit_reset_credits: { available_count: 0 } }).last_observation?.status, "zero");
  const x = observed({ reset_credits: { available_count: 4,
    credits: [{ status: "available", expires_at: "2026-11-12T00:00:00Z" }, { status: "used" }] } }).last_observation;
  assert.equal(x?.available_count, 4);
  assert.deepEqual(x?.types, [{ type: "banked", scope: [], available_count: 4 }]);
  assert.equal(x?.grants?.length, 2);
  assert.equal(x?.next_expires_at, "2026-11-12T00:00:00.000Z");
  assert.equal(x?.eligible, null);
});

test("legacy decoded balances require exact account binding and an independent observation time", () => {
  const data = { ...stored, reset_credits: { available_count: 2, fable_available: 2,
    credits: Array(2).fill({ grant_id: "f", status: "available", clears: ["seven_day_overage_included"] }) } };
  assert.equal(readStoredResets("claude", "new-id", data), null);
  assert.equal(readStoredResets("claude", "id", { ...data, reset_credits_checked_at: null }), null);
  const last = readStoredResets("claude", "id", data)!;
  assert.equal(last.grants?.length, 1);
  assert.equal(last.grants?.[0].remaining_count, 2);
  assert.equal(last.available_count, 2);
  assert.equal(manualResets("claude", last, Date.parse(checked) - 1).last_observation, null);
});

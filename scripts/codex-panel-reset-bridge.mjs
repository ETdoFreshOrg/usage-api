import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

const PANEL_ORIGIN = "http://etzminisforumx1pro.lan:8317";
const DESTINATION = "https://usage.etdofresh.com/api/codex-panel-reset-observation";
const DOMAIN = "usage-api:codex-panel-reset-observation:v1\n";

function maySave(client, revision, authIndex) {
  return location.origin === PANEL_ORIGIN &&
    new URL(client.apiBase, location.href).origin === PANEL_ORIGIN &&
    client.getConnectionRevision() === revision && client.managementKey && authIndex;
}

async function save(client, destination, row) {
  const body = JSON.stringify(row);
  const signature = bytesToHex(hmac(sha256, utf8ToBytes(client.managementKey), utf8ToBytes(DOMAIN + body)));
  await fetch(destination, {
    method: "POST", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(8_000),
    headers: { "Content-Type": "application/json", "X-Reset-Observation-Signature": signature }, body,
  });
}

// Called only after the panel's existing Codex quota reads finish.
globalThis.usageApiSaveCodexReset = async (client, revision, authIndex, workspace,
  count, summaryAt, detail) => {
  try {
    if (!maySave(client, revision, authIndex) ||
        !workspace || !Number.isSafeInteger(count) || count < 0) return;
    const hasDetails = !detail.error && detail.credits.length > 0;
    const usesDedicatedCount = !detail.error && (detail.availableCount != null || hasDetails);
    await save(client, DESTINATION, {
      auth_index: authIndex,
      workspace_id: workspace,
      observed_at: new Date(usesDedicatedCount ? Date.now() : summaryAt).toISOString(),
      available_count: count,
      credits: hasDetails ? detail.credits.map(credit => ({
        granted_at: credit.grantedAt || null, expires_at: credit.expiresAt,
      })) : null,
    });
  } catch {
    // A bridge outage must not disrupt the panel or change its quota display.
  }
};


// Called after the panel validates a response to its existing grant read.
globalThis.usageApiSaveClaudeReset = async (client, revision, authIndex, now, result, raw) => {
  try {
    if (!maySave(client, revision, authIndex)) return;
    await save(client, DESTINATION.replace("/codex-panel-", "/claude-panel-"), {
      auth_index: authIndex, observed_at: new Date(now).toISOString(),
      cedar_ember: {
        eligible: result.eligible, ineligible_reason: result.ineligibleReason,
        grants: Array.isArray(raw.grants) ? result.grants.map(g => ({
          id: g.id, label: g.label, resets_left: g.resetsLeft, clears: g.clears,
          starts_at: g.startsAt, ends_at: g.endsAt, paused: g.paused, usable_now: g.usableNow,
        })) : undefined,
      },
    });
  } catch {
    // Recording is independent of the quota view and its controls.
  }
};

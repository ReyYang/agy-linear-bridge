import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  computeAlertNotifications,
  evaluateHealth,
  probeHindsightUi,
  pushSnapshotToDash,
  readKitRevisionsSummary,
} from "../../scripts/ops_health_snapshot.mjs";

const HEALTHY_INPUT = {
  collectedAt: "2026-12-01T14:00:00.000Z",
  workers: [
    {
      id: "edge-ezios",
      label: "Edge Ezios",
      name: "agy-linear-bridge",
      url: "https://agy-linear.viblab.dev/health",
      httpStatus: 200,
      ok: true,
      hasToken: true,
      pmWebhookConfigured: true,
      runnerOnline: true,
      pendingJobsCount: 0,
      projectsCount: 15,
      activeWatchers: 0,
      latencyMs: 120,
    },
    {
      id: "edge-lina",
      label: "Edge Lina",
      name: "agy-linear-linear",
      url: "https://agy-linear-linear.viblab.dev/health",
      httpStatus: 200,
      ok: true,
      hasToken: true,
      pmWebhookConfigured: true,
      runnerOnline: true,
      pendingJobsCount: 0,
      projectsCount: 14,
      activeWatchers: 0,
      latencyMs: 130,
    },
  ],
  services: [
    { scope: "system", name: "hindsight-ui.service", active: true, status: "active" },
    { scope: "system", name: "cloudflared.service", active: true, status: "active" },
    { scope: "system", name: "openbot.service", active: true, status: "active" },
    { scope: "ubuntu", name: "agy-linear-runner.service", active: true, status: "active" },
    { scope: "linear", name: "agy-linear-runner.service", active: true, status: "active" },
  ],
  hindsightUi: {
    localHttpStatus: 307,
    localOk: true,
    externalHttpStatus: 302,
    accessGateOk: true,
    accessBypassed: false,
  },
  hindsightApi: { ok: true, latencyMs: 380, banksCount: 8 },
  parity: {
    checkedAt: "2026-12-01T14:00:00.000Z",
    inSync: true,
    agyPinned: true,
    agyVersion: { ubuntu: "1.5.21", linear: "1.5.21" },
    hindsightMemVersion: { ubuntu: "3.0.1", linear: "3.0.1" },
    gitSha: { ubuntu: "80e49a7", linear: "80e49a7" },
    ghAuthOk: { ubuntu: true, linear: true },
    effortXHigh: { ubuntu: true, linear: true },
    projectsCount: { ubuntu: 15, linear: 14 },
  },
  host: { diskPct: 64, diskAvailGb: 71, memAvailGb: 7.9, memTotalGb: 11 },
  kit: { latestRevisionId: "rev-abc", updatedAt: "2026-12-01T14:00:00Z", revisionsCount: 2 },
};

test("evaluateHealth returns ok with 6 green lights and 0 anomalies on healthy stack", () => {
  const out = evaluateHealth(HEALTHY_INPUT);
  assert.equal(out.status, "ok");
  assert.equal(out.anomalies.length, 0);
  assert.equal(out.lights.length, 6);
  for (const light of out.lights) {
    assert.equal(light.state, "ok", `expected light ${light.id} to be ok`);
  }
});

test("evaluateHealth flags crit on Cloudflare Access bypass (HTTP 200), runner offline, and warn on parity/gh drift", () => {
  const out = evaluateHealth({
    ...HEALTHY_INPUT,
    workers: [
      { ...HEALTHY_INPUT.workers[0], runnerOnline: false },
      HEALTHY_INPUT.workers[1],
    ],
    hindsightUi: {
      localHttpStatus: 307,
      localOk: true,
      externalHttpStatus: 200,
      accessGateOk: false,
      accessBypassed: true,
    },
    parity: {
      ...HEALTHY_INPUT.parity,
      inSync: false,
      agyPinned: false,
      ghAuthOk: { ubuntu: true, linear: false },
    },
  });
  assert.equal(out.status, "crit");
  const keys = new Set(out.anomalies.map((a) => a.dedupeKey));
  assert.ok(keys.has("hindsight-access-bypass"));
  assert.ok(keys.has("runner-offline:agy-linear-bridge"));
  assert.ok(keys.has("agy-pin-missing"));
  assert.ok(keys.has("gh-auth-expired"));
  const accessLight = out.lights.find((l) => l.id === "access-gate");
  assert.equal(accessLight?.state, "err");
});

test("probeHindsightUi recognizes 302 Access redirect as healthy and 200 as Access bypass", async () => {
  const healthy = await probeHindsightUi({
    fetchImpl: async (url) => {
      if (url.includes("127.0.0.1")) {
        return { status: 307, headers: new Headers({ location: "/banks" }) };
      }
      return {
        status: 302,
        headers: new Headers({
          location: "https://example.cloudflareaccess.com/cdn-cgi/access/login/hindsight.viblab.dev",
        }),
      };
    },
  });
  assert.equal(healthy.localOk, true);
  assert.equal(healthy.accessGateOk, true);
  assert.equal(healthy.accessBypassed, false);

  const bypassed = await probeHindsightUi({
    fetchImpl: async () => ({ status: 200, headers: new Headers() }),
  });
  assert.equal(bypassed.accessGateOk, false);
  assert.equal(bypassed.accessBypassed, true);
});

test("probeHindsightUi retries transient local failure once before failing", async () => {
  let localCalls = 0;
  const recovered = await probeHindsightUi({
    localRetries: 1,
    retryDelayMs: 0,
    fetchImpl: async (url) => {
      if (url.includes("127.0.0.1")) {
        localCalls += 1;
        if (localCalls === 1) throw new Error("The operation was aborted");
        return { status: 307, headers: new Headers({ location: "/banks" }) };
      }
      return {
        status: 302,
        headers: new Headers({
          location: "https://example.cloudflareaccess.com/cdn-cgi/access/login/hindsight.viblab.dev",
        }),
      };
    },
  });
  assert.equal(localCalls, 2);
  assert.equal(recovered.localOk, true);
  assert.equal(recovered.localHttpStatus, 307);

  let failingCalls = 0;
  const stillDown = await probeHindsightUi({
    localRetries: 1,
    retryDelayMs: 0,
    fetchImpl: async (url) => {
      if (url.includes("127.0.0.1")) {
        failingCalls += 1;
        throw new Error("connect ECONNREFUSED");
      }
      return {
        status: 302,
        headers: new Headers({
          location: "https://example.cloudflareaccess.com/cdn-cgi/access/login/hindsight.viblab.dev",
        }),
      };
    },
  });
  assert.equal(failingCalls, 2);
  assert.equal(stillDown.localOk, false);
  assert.equal(stillDown.localHttpStatus, 0);
});

test("computeAlertNotifications deduplicates within cooldown, fires newCrits once, and emits RESOLVED", () => {
  const t0 = 1_000_000;
  const critA = { dedupeKey: "runner-offline:agy-linear-bridge", severity: "crit", summary: "Runner offline" };
  const warnB = { dedupeKey: "gh-auth-expired", severity: "warn", summary: "gh auth expired" };

  // T0: both brand new -> both notify, critA in newCrits
  const r1 = computeAlertNotifications({ anomalies: [critA, warnB], prevActiveAlerts: {}, nowMs: t0 });
  assert.equal(r1.toNotify.length, 2);
  assert.equal(r1.newCrits.length, 1);
  assert.equal(r1.resolved.length, 0);

  // T0 + 5m: both suppressed within cooldown
  const r2 = computeAlertNotifications({
    anomalies: [critA, warnB],
    prevActiveAlerts: r1.nextActiveAlerts,
    nowMs: t0 + 5 * 60_000,
  });
  assert.equal(r2.toNotify.length, 0);
  assert.equal(r2.newCrits.length, 0);

  // T0 + 20m: critA past 15m cooldown (notifies, NOT a newCrit), warnB still suppressed
  const r3 = computeAlertNotifications({
    anomalies: [critA, warnB],
    prevActiveAlerts: r2.nextActiveAlerts,
    nowMs: t0 + 20 * 60_000,
  });
  assert.equal(r3.toNotify.length, 1);
  assert.equal(r3.toNotify[0].dedupeKey, critA.dedupeKey);
  assert.equal(r3.newCrits.length, 0);

  // T0 + 25m: both cleared -> 2 RESOLVED, 0 active
  const r4 = computeAlertNotifications({
    anomalies: [],
    prevActiveAlerts: r3.nextActiveAlerts,
    nowMs: t0 + 25 * 60_000,
  });
  assert.equal(r4.resolved.length, 2);
  assert.equal(Object.keys(r4.nextActiveAlerts).length, 0);
});

test("pushSnapshotToDash attaches X-Ops-Token from token file and readKitRevisionsSummary parses jsonl", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-health-test-"));
  try {
    const tokenFile = path.join(tmpDir, "push.token");
    fs.writeFileSync(tokenFile, "fake-local-token-xyz\n", { mode: 0o600 });
    let capturedHeaders = null;
    const res = await pushSnapshotToDash({
      snapshot: { status: "ok" },
      dashUrl: "http://127.0.0.1:8099/api/ops-health",
      tokenFile,
      fetchImpl: async (_url, opts) => {
        capturedHeaders = opts.headers;
        return { ok: true, status: 200 };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(capturedHeaders["X-Ops-Token"], "fake-local-token-xyz");

    const revFile = path.join(tmpDir, "kit-revisions.jsonl");
    fs.writeFileSync(
      revFile,
      `${JSON.stringify({ revisionId: "rev-1", modifiedTime: "2026-12-01T09:00:00Z" })}\n${JSON.stringify({
        revisionId: "rev-2",
        modifiedTime: "2026-12-01T14:00:00Z",
      })}\n`
    );
    const summary = readKitRevisionsSummary(revFile);
    assert.deepEqual(summary, {
      latestRevisionId: "rev-2",
      updatedAt: "2026-12-01T14:00:00Z",
      revisionsCount: 2,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

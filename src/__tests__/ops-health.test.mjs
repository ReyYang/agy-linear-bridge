import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  computeAlertNotifications,
  evaluateHealth,
  isDebouncedExternalProbeKey,
  probeHindsightUi,
  pushSnapshotToDash,
  readKitRevisionsSummary,
  runOpsHealthCollector,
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

test("computeAlertNotifications debounces external transient probes until 2 consecutive failures and resets on recovery", () => {
  const t0 = 2_000_000;
  const hindsightExt = {
    dedupeKey: "hindsight-ui-external",
    severity: "crit",
    summary: "hindsight.viblab.dev 外网探活异常 (HTTP 0)",
  };
  const workerDown = {
    dedupeKey: "worker-down:agy-linear-bridge",
    severity: "crit",
    summary: "Worker agy-linear-bridge 不可达 (HTTP 0)",
  };
  const hindsightApiDown = {
    dedupeKey: "hindsight-api-down",
    severity: "warn",
    summary: "Hindsight Cloud Run API (hindsight-mem banks) 探测失败",
  };
  const accessBypass = {
    dedupeKey: "hindsight-access-bypass",
    severity: "crit",
    summary: "高危：hindsight.viblab.dev 返回 HTTP 200（Cloudflare Access 门禁失效！）",
  };

  assert.equal(isDebouncedExternalProbeKey("hindsight-ui-external"), true);
  assert.equal(isDebouncedExternalProbeKey("worker-down:agy-linear-bridge"), true);
  assert.equal(isDebouncedExternalProbeKey("worker-down:agy-linear-linear"), true);
  assert.equal(isDebouncedExternalProbeKey("hindsight-api-down"), true);
  assert.equal(isDebouncedExternalProbeKey("hindsight-access-bypass"), false);
  assert.equal(isDebouncedExternalProbeKey("runner-offline:agy-linear-bridge"), false);

  // 1st failure: suppressed (streak=1), no wx-notify and no activeAlert
  const r1 = computeAlertNotifications({
    anomalies: [hindsightExt, workerDown, hindsightApiDown],
    prevActiveAlerts: {},
    prevFailureStreaks: {},
    nowMs: t0,
  });
  assert.equal(r1.toNotify.length, 0);
  assert.equal(r1.newCrits.length, 0);
  assert.equal(r1.resolved.length, 0);
  assert.equal(r1.debounced.length, 3);
  assert.equal(Object.keys(r1.nextActiveAlerts).length, 0);
  assert.equal(r1.nextFailureStreaks["hindsight-ui-external"]?.count, 1);
  assert.equal(r1.nextFailureStreaks["worker-down:agy-linear-bridge"]?.count, 1);
  assert.equal(r1.nextFailureStreaks["hindsight-api-down"]?.count, 1);

  // Recovery after single transient blip: streak clears to 0 and NO phantom RESOLVED alert fires
  const r2 = computeAlertNotifications({
    anomalies: [],
    prevActiveAlerts: r1.nextActiveAlerts,
    prevFailureStreaks: r1.nextFailureStreaks,
    nowMs: t0 + 15 * 60_000,
  });
  assert.equal(r2.toNotify.length, 0);
  assert.equal(r2.resolved.length, 0);
  assert.deepEqual(r2.nextFailureStreaks, {});

  // Next single failure after recovery starts fresh at streak=1 (still suppressed)
  const r3 = computeAlertNotifications({
    anomalies: [hindsightExt, workerDown],
    prevActiveAlerts: r2.nextActiveAlerts,
    prevFailureStreaks: r2.nextFailureStreaks,
    nowMs: t0 + 30 * 60_000,
  });
  assert.equal(r3.toNotify.length, 0);
  assert.equal(r3.debounced.length, 2);
  assert.equal(r3.nextFailureStreaks["hindsight-ui-external"]?.count, 1);

  // 2nd consecutive failure: fires toNotify + newCrits and enters activeAlerts
  const r4 = computeAlertNotifications({
    anomalies: [hindsightExt, workerDown],
    prevActiveAlerts: r3.nextActiveAlerts,
    prevFailureStreaks: r3.nextFailureStreaks,
    nowMs: t0 + 45 * 60_000,
  });
  assert.equal(r4.toNotify.length, 2);
  assert.equal(r4.newCrits.length, 2);
  assert.equal(r4.debounced.length, 0);
  assert.equal(r4.toNotify[0].streak, 2);
  assert.equal(r4.nextFailureStreaks["hindsight-ui-external"]?.count, 2);
  assert.ok(r4.nextActiveAlerts["hindsight-ui-external"]);
  assert.ok(r4.nextActiveAlerts["worker-down:agy-linear-bridge"]);

  // 3rd consecutive failure inside 15m cooldown: cooldown suppresses re-notify, streak increments
  const r5 = computeAlertNotifications({
    anomalies: [hindsightExt, workerDown],
    prevActiveAlerts: r4.nextActiveAlerts,
    prevFailureStreaks: r4.nextFailureStreaks,
    nowMs: t0 + 50 * 60_000,
  });
  assert.equal(r5.toNotify.length, 0);
  assert.equal(r5.newCrits.length, 0);
  assert.equal(r5.nextFailureStreaks["hindsight-ui-external"]?.count, 3);

  // Recovery after active alert: emits RESOLVED and clears streaks + activeAlerts
  const r6 = computeAlertNotifications({
    anomalies: [],
    prevActiveAlerts: r5.nextActiveAlerts,
    prevFailureStreaks: r5.nextFailureStreaks,
    nowMs: t0 + 60 * 60_000,
  });
  assert.equal(r6.resolved.length, 2);
  assert.deepEqual(r6.nextActiveAlerts, {});
  assert.deepEqual(r6.nextFailureStreaks, {});

  // Security-critical Cloudflare Access bypass (HTTP 200) must NEVER be debounced
  const rBypass = computeAlertNotifications({
    anomalies: [accessBypass],
    prevActiveAlerts: {},
    prevFailureStreaks: {},
    nowMs: t0 + 75 * 60_000,
  });
  assert.equal(rBypass.toNotify.length, 1);
  assert.equal(rBypass.newCrits.length, 1);
  assert.equal(rBypass.debounced.length, 0);
  assert.equal(rBypass.toNotify[0].dedupeKey, "hindsight-access-bypass");

  // Mixed anomalies: non-debounced warn notifies immediately while 1st debounced failure stays silent
  const parityWarn = {
    dedupeKey: "parity-git-sha",
    severity: "warn",
    summary: "双账号桥接代码版本漂移",
  };
  const rMixed = computeAlertNotifications({
    anomalies: [hindsightExt, parityWarn],
    prevActiveAlerts: {},
    prevFailureStreaks: {},
    nowMs: t0 + 90 * 60_000,
  });
  assert.deepEqual(
    rMixed.toNotify.map((a) => a.dedupeKey),
    ["parity-git-sha"]
  );
  assert.equal(rMixed.newCrits.length, 0);
  assert.equal(rMixed.debounced.length, 1);
  assert.equal(rMixed.debounced[0].dedupeKey, "hindsight-ui-external");

  // Legacy state migration: pre-existing activeAlert without failureStreaks stays active & respects cooldown
  const rLegacy = computeAlertNotifications({
    anomalies: [hindsightExt],
    prevActiveAlerts: {
      "hindsight-ui-external": {
        firstSeenAt: t0,
        lastNotifiedAt: t0,
        severity: "crit",
        summary: hindsightExt.summary,
      },
    },
    prevFailureStreaks: {},
    nowMs: t0 + 5 * 60_000,
  });
  assert.equal(rLegacy.toNotify.length, 0);
  assert.equal(rLegacy.debounced.length, 0);
  assert.ok(rLegacy.nextActiveAlerts["hindsight-ui-external"]);
  assert.equal(rLegacy.nextFailureStreaks["hindsight-ui-external"]?.count, 3);
});

test("runOpsHealthCollector persists external failureStreaks and mocks wx-notify end-to-end (1st fail silent, 2nd triggers, recovery resets)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-health-debounce-"));
  const stateFile = path.join(tmpDir, "ops-health-state.json");
  const kitFile = path.join(tmpDir, "kit-revisions.jsonl");
  const wxCalls = [];

  // Seed a fresh healthy parityCache so collector does not touch host git/gh/agy during self-test
  const baseNow = Date.parse("2026-12-03T03:00:00.000Z");
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      updatedAt: new Date(baseNow).toISOString(),
      parityCache: {
        ...HEALTHY_INPUT.parity,
        checkedAt: new Date(baseNow).toISOString(),
      },
      activeAlerts: {},
      failureStreaks: {},
      lastPushOk: true,
    })
  );

  let failHindsightExternal = false;
  let failEziosWorker = false;

  const mockFetch = async (url) => {
    if (url.includes("127.0.0.1:9999")) {
      return { status: 307, headers: new Headers({ location: "/banks" }) };
    }
    if (url.includes("hindsight.viblab.dev")) {
      if (failHindsightExternal) {
        throw new Error("The operation was aborted");
      }
      return {
        status: 302,
        headers: new Headers({
          location: "https://example.cloudflareaccess.com/cdn-cgi/access/login/hindsight.viblab.dev",
        }),
      };
    }
    if (url.includes("agy-linear.viblab.dev/health")) {
      if (failEziosWorker) {
        throw new Error("fetch failed");
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          hasToken: true,
          pmWebhookConfigured: true,
          runnerOnline: true,
          pendingJobsCount: 0,
          projectsCount: 16,
          activeWatchers: 0,
        }),
      };
    }
    if (url.includes("agy-linear-linear.viblab.dev/health")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          hasToken: true,
          pmWebhookConfigured: true,
          runnerOnline: true,
          pendingJobsCount: 0,
          projectsCount: 15,
          activeWatchers: 0,
        }),
      };
    }
    throw new Error(`unexpected fetch URL in test: ${url}`);
  };

  const mockRunCmd = async (bin, args) => {
    if (bin === "sudo" && args.includes("/usr/local/bin/wx-notify")) {
      wxCalls.push(args[args.length - 1]);
      return { ok: true, code: 0, stdout: "mocked-wx-sent", stderr: "", ms: 1 };
    }
    if (bin === "/usr/local/bin/wx-notify") {
      wxCalls.push(args[0]);
      return { ok: true, code: 0, stdout: "mocked-wx-sent", stderr: "", ms: 1 };
    }
    if (bin === "id") {
      return { ok: true, code: 0, stdout: args[1] === "linear" ? "1004" : "1001", stderr: "", ms: 1 };
    }
    if (bin === "systemctl" || (bin === "sudo" && args.includes("systemctl"))) {
      return { ok: true, code: 0, stdout: "active", stderr: "", ms: 1 };
    }
    if (String(bin).includes("hindsight-mem")) {
      return { ok: true, code: 0, stdout: JSON.stringify({ banks: new Array(12).fill({}) }), stderr: "", ms: 10 };
    }
    if (bin === "df") {
      return { ok: true, code: 0, stdout: "Use% Avail\n67% 65G", stderr: "", ms: 1 };
    }
    return { ok: true, code: 0, stdout: "", stderr: "", ms: 1 };
  };

  try {
    // Run 1: single transient HTTP 0 on hindsight.viblab.dev -> recorded in snapshot, NO wx-notify
    failHindsightExternal = true;
    const run1 = await runOpsHealthCollector({
      noPush: true,
      noNotify: false,
      stateFile,
      kitRevisionsFile: kitFile,
      fetchImpl: mockFetch,
      runCmd: mockRunCmd,
      nowMs: baseNow + 15 * 60_000,
    });
    assert.equal(run1.snapshot.status, "crit");
    assert.equal(run1.snapshot.anomalies.some((a) => a.dedupeKey === "hindsight-ui-external"), true);
    assert.equal(run1.alertSummary.notified, 0);
    assert.equal(run1.alertSummary.debounced, 1);
    assert.equal(wxCalls.length, 0);
    const state1 = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(state1.failureStreaks["hindsight-ui-external"]?.count, 1);
    assert.deepEqual(state1.activeAlerts, {});

    // Run 2: recovers on next tick -> streak resets to 0, still NO wx-notify
    failHindsightExternal = false;
    const run2 = await runOpsHealthCollector({
      noPush: true,
      noNotify: false,
      stateFile,
      kitRevisionsFile: kitFile,
      fetchImpl: mockFetch,
      runCmd: mockRunCmd,
      nowMs: baseNow + 30 * 60_000,
    });
    assert.equal(run2.snapshot.status, "ok");
    assert.equal(run2.alertSummary.notified, 0);
    assert.equal(run2.alertSummary.resolved, 0);
    assert.equal(wxCalls.length, 0);
    const state2 = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.deepEqual(state2.failureStreaks, {});

    // Run 3: both hindsight.viblab.dev and Worker fail once -> debounced, still NO wx-notify
    failHindsightExternal = true;
    failEziosWorker = true;
    const run3 = await runOpsHealthCollector({
      noPush: true,
      noNotify: false,
      stateFile,
      kitRevisionsFile: kitFile,
      fetchImpl: mockFetch,
      runCmd: mockRunCmd,
      nowMs: baseNow + 45 * 60_000,
    });
    assert.equal(run3.alertSummary.notified, 0);
    assert.equal(run3.alertSummary.debounced, 2);
    assert.equal(wxCalls.length, 0);

    // Run 4: 2nd consecutive failure -> triggers mocked wx-notify once with [OPS CRIT] and [连续失败 2 次]
    const run4 = await runOpsHealthCollector({
      noPush: true,
      noNotify: false,
      stateFile,
      kitRevisionsFile: kitFile,
      fetchImpl: mockFetch,
      runCmd: mockRunCmd,
      nowMs: baseNow + 60 * 60_000,
    });
    assert.equal(run4.alertSummary.notified, 2);
    assert.equal(run4.alertSummary.newCrits, 2);
    assert.equal(wxCalls.length, 1);
    assert.match(wxCalls[0], /\[OPS CRIT\]/);
    assert.match(wxCalls[0], /hindsight\.viblab\.dev/);
    assert.match(wxCalls[0], /agy-linear-bridge/);
    assert.match(wxCalls[0], /连续失败 2 次/);

    // Run 5: both recover -> emits [OPS RESOLVED] and clears failureStreaks + activeAlerts
    failHindsightExternal = false;
    failEziosWorker = false;
    const run5 = await runOpsHealthCollector({
      noPush: true,
      noNotify: false,
      stateFile,
      kitRevisionsFile: kitFile,
      fetchImpl: mockFetch,
      runCmd: mockRunCmd,
      nowMs: baseNow + 75 * 60_000,
    });
    assert.equal(run5.alertSummary.resolved, 2);
    assert.equal(wxCalls.length, 2);
    assert.match(wxCalls[1], /\[OPS RESOLVED\]/);
    const state5 = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.deepEqual(state5.failureStreaks, {});
    assert.deepEqual(state5.activeAlerts, {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

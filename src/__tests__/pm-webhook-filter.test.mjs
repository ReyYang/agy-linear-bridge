import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  compactTriageStateSnapshot,
  computeTriageStateSignature,
  evaluatePmWebhookFilter,
  evaluateTriageSuppression,
  isChatterOrNoopSummary,
} from "../pm-webhook-filter.mjs";
import { createEdgeWorkerHandler, notifyPmWebhook, resolvePmWebhookTarget } from "../edge/worker.mjs";
import { parseGitHubEvent } from "../github-webhook.mjs";
import { EdgeRunner } from "../runner.mjs";

function createSqliteD1Binding() {
  const db = new DatabaseSync(":memory:");
  function wrapStatement(sql, params = []) {
    return {
      bind(...values) {
        return wrapStatement(sql, values);
      },
      async first() {
        const stmt = db.prepare(sql);
        return stmt.get(...params) ?? null;
      },
      async all() {
        const stmt = db.prepare(sql);
        return { results: stmt.all(...params) };
      },
      async run() {
        const stmt = db.prepare(sql);
        const info = stmt.run(...params);
        return {
          success: true,
          changes: Number(info?.changes ?? 0),
          meta: { changes: Number(info?.changes ?? 0) },
        };
      },
    };
  }
  return {
    prepare(sql) {
      return wrapStatement(sql);
    },
    async batch(statements) {
      const results = [];
      for (const s of statements) {
        results.push(await s.run());
      }
      return results;
    },
  };
}

function signGitHub(secret, rawBody) {
  return `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

test("evaluatePmWebhookFilter drops non-actionable kinds, draft PRs, pending-CI pr_opened, and chatter", () => {
  for (const kind of [
    "heartbeat",
    "thought",
    "action",
    "status",
    "progress",
    "keepalive",
    "webhook_connectivity_test",
    "pr_merged",
  ]) {
    const res = evaluatePmWebhookFilter({ event: { kind, issueIdentifier: "PER-100" } });
    assert.equal(res.forward, false, `expected ${kind} to be dropped`);
    assert.equal(res.reason, "non_actionable_kind");
  }

  const draftRes = evaluatePmWebhookFilter({
    event: { kind: "pr_opened", isDraft: true, ciState: "ok", issueIdentifier: "PER-101" },
  });
  assert.equal(draftRes.forward, false);
  assert.equal(draftRes.reason, "draft_pr");

  const pendingCi = evaluatePmWebhookFilter({
    event: { kind: "pr_opened", isDraft: false, ciState: "pending", issueIdentifier: "PER-102" },
  });
  assert.equal(pendingCi.forward, false);
  assert.equal(pendingCi.reason, "awaiting_ci_green");

  const greenPr = evaluatePmWebhookFilter({
    event: { kind: "pr_opened", isDraft: false, ciState: "ok", issueIdentifier: "PER-102" },
  });
  assert.equal(greenPr.forward, true);
  assert.equal(greenPr.reason, "actionable");

  for (const noisy of [
    "",
    "   ",
    "Working on PER-103...",
    "🔄 Cloud session is still running in the background...",
    "Queued on Cloudflare Edge (Runner is currently offline)...",
    "✅ Forwarded follow-up to cloud Remote Agent session.",
    "🛑 Received Linear stop signal.",
    "heartbeat",
    "routine_no_update",
  ]) {
    assert.equal(isChatterOrNoopSummary(noisy), true, `expected chatter: ${JSON.stringify(noisy)}`);
    const r = evaluatePmWebhookFilter({
      event: { kind: "agent_response", issueIdentifier: "PER-103", summary: noisy },
    });
    assert.equal(r.forward, false);
    assert.equal(r.reason, "chatter_or_noop");
  }

  const realDone = evaluatePmWebhookFilter({
    event: {
      kind: "agent_response",
      issueIdentifier: "PER-104",
      summary: "Completed PER-104 in PR #15 with all 157 tests and Verify CI green.",
    },
  });
  assert.equal(realDone.forward, true);
});

test("evaluateTriageSuppression matches viblab-triage-check semantics for ack, snooze, mute, and T0 escalation", () => {
  const nowMs = Date.parse("2026-12-02T15:30:00.000Z");
  const triageState = {
    version: 1,
    revision: 6,
    updatedAt: "2026-12-02T11:41:24.136Z",
    entries: {
      "linear:PER-1177": {
        key: "linear:PER-1177",
        domain: "linear",
        status: "ack",
        fingerprint: "in_review|non_fail",
        until: null,
      },
      "linear:PER-1250": {
        key: "linear:PER-1250",
        domain: "linear",
        status: "ack",
        fingerprint: "human_triage|non_fail",
        until: null,
      },
      "linear:PER-2000": {
        key: "linear:PER-2000",
        domain: "linear",
        status: "snooze",
        fingerprint: "in_review|non_fail",
        until: "2026-12-03T15:30:00.000Z",
      },
      "linear:PER-2001": {
        key: "linear:PER-2001",
        domain: "linear",
        status: "snooze",
        fingerprint: "in_review|non_fail",
        until: "2026-12-02T12:00:00.000Z",
      },
      "pr:anilpixel/jianghu#500": {
        key: "pr:anilpixel/jianghu#500",
        domain: "pr",
        status: "mute",
        fingerprint: "ready|non_fail",
        until: null,
      },
    },
  };

  // 1) Acked in_review|non_fail -> normal agent_response & pr_ready suppressed
  const ackSame = evaluateTriageSuppression({
    event: { kind: "agent_response", issueIdentifier: "PER-1177", ciState: "ok" },
    triageState,
    nowMs,
  });
  assert.equal(ackSame.suppressed, true);
  assert.equal(ackSame.reason, "acked_unchanged");
  assert.equal(ackSame.matchedKey, "linear:PER-1177");

  // 2) Acked in_review|non_fail -> CI failure escalates!
  const ackEsc = evaluateTriageSuppression({
    event: { kind: "ci_failure_escalated", issueIdentifier: "PER-1177", ciState: "fail" },
    triageState,
    nowMs,
  });
  assert.equal(ackEsc.suppressed, false);
  assert.equal(ackEsc.escalated, true);
  assert.equal(ackEsc.reason, "escalated_from_ack");

  // 3) Acked human_triage|non_fail -> completing into in_review|non_fail escalates
  const ackProgressed = evaluateTriageSuppression({
    event: { kind: "agent_response", issueIdentifier: "PER-1250", ciState: "ok" },
    triageState,
    nowMs,
  });
  assert.equal(ackProgressed.suppressed, false);
  assert.equal(ackProgressed.escalated, true);

  // 4) Active snooze suppresses non-T0, but escalates on agent_elicitation (T0)
  const snoozed = evaluateTriageSuppression({
    event: { kind: "pr_ready", issueIdentifier: "PER-2000", ciState: "ok" },
    triageState,
    nowMs,
  });
  assert.equal(snoozed.suppressed, true);
  assert.equal(snoozed.reason, "snoozed_until");

  const snoozeT0 = evaluateTriageSuppression({
    event: {
      kind: "agent_elicitation",
      agentSessionId: "ase-2000",
      issueIdentifier: "PER-2000",
    },
    triageState,
    nowMs,
  });
  assert.equal(snoozeT0.suppressed, false);
  assert.equal(snoozeT0.escalated, true);
  assert.equal(snoozeT0.reason, "snooze_escalated_to_t0");

  // 5) Expired snooze allows normal events
  const snoozeExpired = evaluateTriageSuppression({
    event: { kind: "agent_response", issueIdentifier: "PER-2001", ciState: "ok" },
    triageState,
    nowMs,
  });
  assert.equal(snoozeExpired.suppressed, false);
  assert.equal(snoozeExpired.reason, "snooze_expired");

  // 6) Muted PR suppresses even T0 CI failures
  const muted = evaluateTriageSuppression({
    event: {
      kind: "ci_failure_escalated",
      prUrl: "https://github.com/anilpixel/jianghu/pull/500",
      ciState: "fail",
    },
    triageState,
    nowMs,
  });
  assert.equal(muted.suppressed, true);
  assert.equal(muted.reason, "muted_in_dash");
});

test("evaluatePmWebhookFilter deduplicates same-SHA and burst responses while allowing T0 escalations", () => {
  const t0 = 1_760_000_000_000;
  const session = {
    linearSessionId: "ase-dedupe",
    prHeadSha: "sha-aaa",
    lastPmNotification: {
      kind: "agent_response",
      sha: "sha-aaa",
      prUrl: "https://github.com/anilpixel/acnh-hanzi-ipad/pull/13",
      atMs: t0,
      summaryHash: "12345678",
    },
  };

  // Same SHA -> dropped even 30 minutes later
  const dupSha = evaluatePmWebhookFilter({
    event: {
      kind: "pr_ready",
      ciState: "ok",
      headSha: "sha-aaa",
      issueIdentifier: "PER-1257",
    },
    session,
    nowMs: t0 + 30 * 60_000,
  });
  assert.equal(dupSha.forward, false);
  assert.equal(dupSha.reason, "duplicate_pr_sha");

  // 3-second burst without new SHA -> dropped
  const burst = evaluatePmWebhookFilter({
    event: {
      kind: "agent_response",
      issueIdentifier: "PER-1257",
      summary: "Fixed review comment #2",
    },
    session: { ...session, prHeadSha: null, lastPmNotification: { ...session.lastPmNotification, sha: null } },
    nowMs: t0 + 3_000,
  });
  assert.equal(burst.forward, false);
  assert.equal(burst.reason, "duplicate_cooldown");

  // T0 agent_error breaks through cooldown immediately
  const t0Break = evaluatePmWebhookFilter({
    event: {
      kind: "agent_error",
      issueIdentifier: "PER-1257",
      summary: "Runner execution failed",
    },
    session,
    nowMs: t0 + 5_000,
  });
  assert.equal(t0Break.forward, true);
});

test("resolvePmWebhookTarget supports projectNames matching (e.g. 小岛每日委托 · 动森识字游戏 / acnh-hanzi-ipad)", () => {
  const pmWebhook = {
    url: "https://signal.openbot.run/v1/webhooks/default-bot",
    secret: "sec-default",
    routes: [
      {
        name: "acnh-hanzi-ipad",
        repos: ["anilpixel/acnh-hanzi-ipad"],
        projectKeys: ["acnh-hanzi-ipad"],
        projectNames: ["小岛每日委托 · 动森识字游戏"],
        url: "https://signal.openbot.run/v1/webhooks/828ce58c-7ebb-4abb-b09f-159e59a0a720",
        secret: "sec-acnh",
      },
    ],
  };

  const hitByName = resolvePmWebhookTarget(pmWebhook, {
    projectName: "小岛每日委托 · 动森识字游戏",
  });
  assert.equal(hitByName.routeName, "acnh-hanzi-ipad");
  assert.equal(
    hitByName.url,
    "https://signal.openbot.run/v1/webhooks/828ce58c-7ebb-4abb-b09f-159e59a0a720"
  );
});

test("End-to-end EdgeRunner triage sync -> Edge Worker D1 -> zero-LLM suppression of acked issue & escalation on CI fail", async () => {
  const db = createSqliteD1Binding();
  let nowMs = Date.parse("2026-12-02T15:30:00.000Z");
  const pmDeliveries = [];

  const env = {
    DB: db,
    PUBLIC_BASE_URL: "https://bridge.example.com",
    LINEAR_CLIENT_ID: "cid",
    LINEAR_CLIENT_SECRET: "csec",
    LINEAR_WEBHOOK_SECRET: "lin-sec",
    GITHUB_WEBHOOK_SECRET: "gh-sec",
    RUNNER_SHARED_SECRET: "runner-sec",
    PM_WEBHOOK_URL: "https://signal.example.com/pm",
    PM_WEBHOOK_SECRET: "pm-sec",
  };

  const handler = createEdgeWorkerHandler({
    nowFn: () => nowMs,
    pmWebhookRetryDelayMs: 1,
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u === "https://api.linear.app/graphql") {
        const { query, variables } = JSON.parse(init.body);
        if (query.includes("AgentActivityCreate")) {
          return Response.json({
            data: { agentActivityCreate: { success: true, agentActivity: { id: "act-1" } } },
          });
        }
        return Response.json({
          data: { agentSessionUpdate: { success: true, agentSession: { id: variables.id } } },
        });
      }
      if (u === "https://signal.example.com/pm") {
        pmDeliveries.push(JSON.parse(init.body));
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    },
  });

  // Seed token + active session for PER-1177
  await handler(
    new Request("https://bridge.example.com/api/runner/bootstrap", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer runner-sec",
      },
      body: JSON.stringify({
        token: {
          accessToken: "tok",
          refreshToken: "ref",
          expiresAt: nowMs + 3_600_000,
          authMode: "oauth",
        },
        sessions: [
          {
            linearSessionId: "ase-1177",
            issueIdentifier: "PER-1177",
            projectKey: "jianghu",
            githubRepo: "anilpixel/jianghu",
            prUrl: "https://github.com/anilpixel/jianghu/pull/496",
            prRepo: "anilpixel/jianghu",
            prNumber: 496,
            prBranch: "feat/per-1177",
            agyConversationId: "conv-1177",
            status: "complete",
            ciFixAttempts: 3,
          },
        ],
      }),
    }),
    env
  );

  // Write a temporary triage-state.json marking PER-1177 as acked
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-triage-sync-"));
  const triagePath = path.join(tmpDir, "triage-state.json");
  fs.writeFileSync(
    triagePath,
    JSON.stringify({
      ok: true,
      version: 1,
      revision: 6,
      updatedAt: "2026-12-02T11:41:24.136Z",
      entries: {
        "linear:PER-1177": {
          key: "linear:PER-1177",
          domain: "linear",
          status: "ack",
          fingerprint: "in_review|non_fail",
          until: null,
        },
      },
    })
  );

  try {
    const pollBodies = [];
    const runner = new EdgeRunner({
      config: {
        edge: { baseUrl: "https://bridge.example.com", runnerSecret: "runner-sec", runnerId: "r-triage" },
        launcher: { maxConcurrentLaunches: 2, agyBin: "agy", pythonBin: "python3" },
        watcher: { enabled: false },
        triage: { enabled: true, stateFile: triagePath, stateUrl: "", pollIntervalMs: 1_000 },
        projectsConfig: { projects: [] },
      },
      nowFn: () => nowMs,
      logger: { log() {}, warn() {}, error() {} },
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/api/runner/poll")) {
          pollBodies.push(JSON.parse(init.body));
        }
        return handler(new Request(url, init), env);
      },
    });

    // Poll 1 -> syncs triageState to Edge D1
    await runner.pollOnce();
    assert.equal(pollBodies.length, 1);
    assert.ok(pollBodies[0].triageState, "first poll should include triageState");
    assert.equal(pollBodies[0].triageState.revision, 6);

    // Poll 2 (after pollIntervalMs, unchanged file) -> does NOT resend triageState
    nowMs += 5_000;
    await runner.pollOnce();
    assert.equal(pollBodies.length, 2);
    assert.equal(pollBodies[1].triageState, undefined);

    // /health reports synced triage state
    const health = await (await handler(new Request("https://bridge.example.com/health"), env)).json();
    assert.equal(health.pmWebhookFilterEnabled, true);
    assert.equal(health.triageEntriesCount, 1);
    assert.ok(health.triageStateSyncedAt);

    // Non-escalated agent_response on acked PER-1177 -> ZERO PM webhook POSTs!
    const actRes = await handler(
      new Request("https://bridge.example.com/api/runner/sessions/ase-1177/activity", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer runner-sec",
        },
        body: JSON.stringify({
          activity: {
            content: { type: "response", body: "Pushed v12 animation tweak to PR #496" },
          },
        }),
      }),
      env
    );
    assert.equal(actRes.status, 200);
    assert.equal(pmDeliveries.length, 0, "suppressed PER-1177 must NOT wake OpenBot");

    // CI failure escalated on PER-1177 -> BREAKS THROUGH ack with triageEscalated=true!
    const rawCiFail = Buffer.from(
      JSON.stringify({
        action: "completed",
        repository: { full_name: "anilpixel/jianghu" },
        workflow_run: {
          name: "Godot CI",
          event: "pull_request",
          conclusion: "failure",
          head_branch: "feat/per-1177",
          head_sha: "sha-fail-496",
          html_url: "https://github.com/anilpixel/jianghu/actions/runs/777",
          pull_requests: [{ number: 496 }],
        },
      }),
      "utf8"
    );
    const ghRes = await handler(
      new Request("https://bridge.example.com/webhooks/github", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "workflow_run",
          "X-GitHub-Delivery": "del-ci-fail-1177",
          "X-Hub-Signature-256": signGitHub("gh-sec", rawCiFail),
        },
        body: rawCiFail,
      }),
      env
    );
    assert.equal(ghRes.status, 200);
    assert.equal(pmDeliveries.length, 1);
    assert.equal(pmDeliveries[0].type, "agy.ci_failure_escalated");
    assert.equal(pmDeliveries[0].data.triageEscalated, true);
    assert.equal(pmDeliveries[0].data.issueIdentifier, "PER-1177");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("compactTriageStateSnapshot strips non-triage fields and computeTriageStateSignature is deterministic", () => {
  const snap = compactTriageStateSnapshot({
    ok: true,
    version: 1,
    revision: 6,
    updatedAt: "2026-12-02T11:41:24.136Z",
    entries: {
      "linear:PER-1177": {
        key: "linear:PER-1177",
        domain: "linear",
        status: "ack",
        fingerprint: "in_review|non_fail",
        until: null,
        title: "Long UI title stripped",
        url: "https://linear.app/...",
      },
      invalid: { status: "bogus" },
    },
  });
  assert.deepEqual(Object.keys(snap.entries), ["linear:PER-1177"]);
  assert.equal(snap.entries["linear:PER-1177"].title, undefined);
  const sig1 = computeTriageStateSignature(snap);
  const sig2 = computeTriageStateSignature(snap);
  assert.equal(sig1, sig2);
  assert.ok(sig1.startsWith("6:2026-12-02T11:41:24.136Z:"));
});

test("EdgeRunner triage sync falls back to TRIAGE_STATE_URL HTTP loopback and fails soft on network error", async () => {
  let nowMs = 1_760_000_000_000;
  const pollBodies = [];
  let triageMode = "ok";

  const runner = new EdgeRunner({
    config: {
      edge: { baseUrl: "https://bridge.example.com", runnerSecret: "sec", runnerId: "r-http" },
      launcher: { maxConcurrentLaunches: 2, agyBin: "agy", pythonBin: "python3" },
      watcher: { enabled: false },
      triage: {
        enabled: true,
        stateFile: "/nonexistent/path/triage-state.json",
        stateUrl: "http://127.0.0.1:8099/api/triage-state",
        pollIntervalMs: 1_000,
      },
      projectsConfig: { projects: [] },
    },
    nowFn: () => nowMs,
    logger: { log() {}, warn() {}, error() {} },
    triageFetchImpl: async () => {
      if (triageMode === "error") {
        throw new Error("ECONNREFUSED");
      }
      return Response.json({
        ok: true,
        version: 1,
        revision: 9,
        updatedAt: "2026-12-02T15:00:00.000Z",
        entries: {
          "linear:PER-1250": {
            key: "linear:PER-1250",
            domain: "linear",
            status: "ack",
            fingerprint: "human_triage|non_fail",
            until: null,
          },
        },
      });
    },
    fetchImpl: async (_url, init) => {
      pollBodies.push(JSON.parse(init.body));
      return Response.json({ ok: true, jobs: [], stopWatcherSessionIds: [] });
    },
  });

  await runner.pollOnce();
  assert.equal(pollBodies.length, 1);
  assert.equal(pollBodies[0].triageState?.revision, 9);
  assert.ok(pollBodies[0].triageState?.entries?.["linear:PER-1250"]);

  // Fail-soft on error: pollOnce still succeeds cleanly
  triageMode = "error";
  nowMs += 5_000;
  await runner.pollOnce();
  assert.equal(pollBodies.length, 2);
  assert.equal(pollBodies[1].triageState, undefined);
});

test("parseGitHubEvent captures draft/ready_for_review and PR workflow_run success while ignoring main push success", () => {
  const draftPr = parseGitHubEvent({
    eventName: "pull_request",
    deliveryId: "d-draft",
    payload: {
      action: "opened",
      repository: { full_name: "anilpixel/acnh-hanzi-ipad" },
      pull_request: {
        number: 14,
        draft: true,
        html_url: "https://github.com/anilpixel/acnh-hanzi-ipad/pull/14",
        title: "WIP PER-1300",
        head: { ref: "feat/per-1300", sha: "sha-d1" },
      },
    },
  });
  assert.equal(draftPr.kind, "pr_sync");
  assert.equal(draftPr.isDraft, true);
  assert.equal(draftPr.action, "opened");

  const readyPr = parseGitHubEvent({
    eventName: "pull_request",
    deliveryId: "d-ready",
    payload: {
      action: "ready_for_review",
      repository: { full_name: "anilpixel/acnh-hanzi-ipad" },
      pull_request: {
        number: 14,
        draft: false,
        html_url: "https://github.com/anilpixel/acnh-hanzi-ipad/pull/14",
        title: "PER-1300 ready",
        head: { ref: "feat/per-1300", sha: "sha-d1" },
      },
    },
  });
  assert.equal(readyPr.kind, "pr_sync");
  assert.equal(readyPr.isDraft, false);
  assert.equal(readyPr.action, "ready_for_review");

  const prCiOk = parseGitHubEvent({
    eventName: "workflow_run",
    deliveryId: "d-wf-ok",
    payload: {
      action: "completed",
      repository: { full_name: "anilpixel/acnh-hanzi-ipad" },
      workflow_run: {
        name: "Verify",
        event: "pull_request",
        conclusion: "success",
        head_branch: "feat/per-1300",
        head_sha: "sha-d1",
        html_url: "https://github.com/anilpixel/acnh-hanzi-ipad/actions/runs/999",
        pull_requests: [{ number: 14 }],
      },
    },
  });
  assert.equal(prCiOk.kind, "ci_success");
  assert.deepEqual(prCiOk.prNumbers, [14]);

  // Post-merge push workflow on main (no pull_requests) is ignored
  const mainPushOk = parseGitHubEvent({
    eventName: "workflow_run",
    deliveryId: "d-wf-main",
    payload: {
      action: "completed",
      repository: { full_name: "anilpixel/acnh-hanzi-ipad" },
      workflow_run: {
        name: "Deploy",
        event: "push",
        conclusion: "success",
        head_branch: "main",
        head_sha: "sha-main",
        html_url: "https://github.com/anilpixel/acnh-hanzi-ipad/actions/runs/1000",
        pull_requests: [],
      },
    },
  });
  assert.equal(mainPushOk, null);
});

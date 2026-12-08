import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createEdgeWorkerHandler, notifyPmWebhook } from "../edge/worker.mjs";
import { D1BridgeStore, ensureEdgeSchema } from "../edge/d1-store.mjs";
import { EdgeRunner } from "../runner.mjs";
import { createSessionCallbackToken } from "../webhook.mjs";

/**
 * Minimal Cloudflare D1-compatible adapter backed by Node's built-in `node:sqlite` (`DatabaseSync`).
 */
function createSqliteD1Binding() {
  const sqlite = new DatabaseSync(":memory:");

  class PreparedStatement {
    constructor(sql, boundValues = []) {
      this.sql = sql;
      this.boundValues = boundValues;
    }

    bind(...values) {
      for (const v of values) {
        if (v === undefined) {
          throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported");
        }
      }
      return new PreparedStatement(this.sql, values);
    }

    async first(colName) {
      const stmt = sqlite.prepare(this.sql);
      const row = stmt.get(...this.boundValues) ?? null;
      if (!row) return null;
      return colName ? row[colName] ?? null : row;
    }

    async all() {
      const stmt = sqlite.prepare(this.sql);
      const results = stmt.all(...this.boundValues);
      return { success: true, results, meta: {} };
    }

    async run() {
      const stmt = sqlite.prepare(this.sql);
      const info = stmt.run(...this.boundValues);
      return {
        success: true,
        meta: {
          changes: Number(info.changes || 0),
          last_row_id: Number(info.lastInsertRowid || 0),
        },
      };
    }
  }

  return {
    prepare(sql) {
      return new PreparedStatement(sql);
    },
    async batch(statements) {
      const out = [];
      sqlite.exec("BEGIN");
      try {
        for (const st of statements) {
          if (/^\s*SELECT\b/i.test(st.sql)) {
            out.push(await st.all());
          } else {
            out.push(await st.run());
          }
        }
        sqlite.exec("COMMIT");
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
      return out;
    },
  };
}

function signLinear(secret, rawBody) {
  return crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
}

function signGitHub(secret, rawBody) {
  return `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

test("Cloudflare Edge Worker + D1 + Outbound EdgeRunner end-to-end: offline queueing, runner claim, watcher proxy, lid-closed callback, GitHub CI/Review loop, and stop signal", async () => {
  const db = createSqliteD1Binding();
  let nowMs = 1_760_000_000_000;
  const nowFn = () => nowMs;

  const env = {
    DB: db,
    PUBLIC_BASE_URL: "https://bridge.example.com",
    LINEAR_CLIENT_ID: "lin-cid",
    LINEAR_CLIENT_SECRET: "lin-csec",
    LINEAR_WEBHOOK_SECRET: "lin-wh-sec",
    GITHUB_WEBHOOK_SECRET: "gh-wh-sec",
    GITHUB_CI_AUTO_FIX: "true",
    GITHUB_REVIEW_AUTO_RESUME: "true",
    GITHUB_MAX_CI_FIX_ROUNDS: "1",
    RUNNER_SHARED_SECRET: "runner-super-secret",
  };

  const linearActivities = [];
  const linearSessionUpdates = [];

  // Mock external Linear GraphQL calls made by the Edge Worker.
  // Enforce `this === undefined` just like Cloudflare Workers `globalThis.fetch` (WebIDL Illegal invocation check).
  const linearFetchMock = async function strictWorkerdFetch(url, init) {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError(
        "Illegal invocation: function called with incorrect `this` reference."
      );
    }
    const u = String(url);
    if (u === "https://api.linear.app/graphql") {
      const { query, variables } = JSON.parse(init.body);
      if (query.includes("IssueContext")) {
        return Response.json({
          data: {
            issue: {
              id: variables.id,
              identifier: "ENG-500",
              title: "Optimize worker queue",
              url: "https://linear.app/acme-workspace/issue/ENG-500",
              branchName: "antigravity/eng-500-optimize-worker-queue",
              priorityLabel: "High",
              description: "Fix worker queue latency",
              team: { id: "t-1", key: "ENG", name: "Engineering" },
              project: { id: "lin-proj-1", name: "backend-app", slugId: "slug-backend-01" },
              labels: { nodes: [] },
              state: { name: "Todo", type: "unstarted" },
            },
          },
        });
      }
      if (query.includes("AgentActivityCreate")) {
        linearActivities.push(variables.input);
        return Response.json({
          data: {
            agentActivityCreate: {
              success: true,
              agentActivity: { id: `act-${linearActivities.length}` },
            },
          },
        });
      }
      if (query.includes("AgentSessionUpdate")) {
        linearSessionUpdates.push(variables);
        return Response.json({
          data: { agentSessionUpdate: { success: true, agentSession: { id: variables.id } } },
        });
      }
    }
    throw new Error(`Unexpected external fetch: ${u}`);
  };

  const backgroundPromises = [];
  const makeCtx = () => ({
    waitUntil(p) {
      backgroundPromises.push(p);
    },
  });
  const flushEdgeBackground = async () => {
    while (backgroundPromises.length > 0) {
      const batch = backgroundPromises.splice(0, backgroundPromises.length);
      await Promise.all(batch);
    }
  };

  const edgeHandler = createEdgeWorkerHandler({ fetchImpl: linearFetchMock, nowFn });
  const callEdge = async (path, init = {}) => {
    const req = new Request(`https://bridge.example.com${path}`, init);
    const res = await edgeHandler(req, env, makeCtx());
    await flushEdgeBackground();
    return res;
  };

  // 1) Seed token into D1 via /api/runner/bootstrap (rejects unauthorized first)
  const unauthBoot = await callEdge("/api/runner/bootstrap", {
    method: "POST",
    headers: { Authorization: "Bearer wrong" },
  });
  assert.equal(unauthBoot.status, 401);

  const bootRes = await callEdge("/api/runner/bootstrap", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer runner-super-secret",
    },
    body: JSON.stringify({
      token: {
        accessToken: "lin-app-access-token",
        refreshToken: "lin-app-refresh-token",
        expiresAt: nowMs + 3_600_000,
        authMode: "oauth",
      },
      sessions: [],
    }),
  });
  assert.equal(bootRes.status, 200);
  assert.deepEqual(await bootRes.json(), {
    ok: true,
    tokenImported: true,
    sessionsImported: 0,
  });

  // 2) Laptop is asleep (runner offline) -> Linear webhook arrives!
  const createdPayload = {
    type: "AgentSessionEvent",
    action: "created",
    webhookTimestamp: nowMs - 2_000,
    promptContext: '<issue identifier="ENG-500"><title>Optimize worker queue</title></issue>',
    agentSession: {
      id: "ase-edge-1",
      status: "pending",
      creator: { name: "Alice", displayName: "alice" },
      issue: { id: "iss-500", identifier: "ENG-500", title: "Optimize worker queue" },
    },
  };
  const createdRaw = Buffer.from(JSON.stringify(createdPayload), "utf8");
  const whRes = await callEdge("/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "lin-del-1",
      "Linear-Signature": signLinear("lin-wh-sec", createdRaw),
    },
    body: createdRaw,
  });
  assert.equal(whRes.status, 200);

  // Duplicate webhook delivery ID is ignored cleanly
  const dupRes = await callEdge("/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "lin-del-1",
      "Linear-Signature": signLinear("lin-wh-sec", createdRaw),
    },
    body: createdRaw,
  });
  assert.equal((await dupRes.json()).duplicate, true);

  // Linear got an immediate offline-aware ephemeral thought within the 10s rule!
  assert.equal(linearActivities.length, 1);
  assert.equal(linearActivities[0].content.type, "thought");
  assert.equal(linearActivities[0].ephemeral, true);
  assert.match(linearActivities[0].content.body, /Runner is currently offline or asleep/);

  const healthOffline = await (await callEdge("/health")).json();
  assert.equal(healthOffline.mode, "cloudflare-edge");
  assert.equal(healthOffline.hasToken, true);
  assert.equal(healthOffline.runnerOnline, false);
  assert.equal(healthOffline.pendingJobsCount, 1);

  // 3) Laptop wakes up -> Outbound EdgeRunner polls and launches `agy --remote-agent`
  const launches = [];
  const resumes = [];
  const cancels = [];
  const watcherStarts = [];
  const watcherStops = [];

  const runnerConfig = {
    edge: {
      baseUrl: "https://bridge.example.com",
      runnerSecret: "runner-super-secret",
      runnerId: "macbook-runner-1",
      pollIntervalMs: 1000,
    },
    router: { mode: "rules" },
    launcher: { remoteMode: "accept-edits", agyBin: "agy", maxConcurrentLaunches: 2 },
    workflow: { enabled: false },
    paths: {},
    projectsConfig: {
      defaultRemoteProject: "",
      defaultMode: "accept-edits",
      projects: [
        {
          key: "backend-app",
          name: "Backend App",
          githubRepo: "acme/backend-app",
          remoteProject: "remote-backend-uuid",
          linear: {
            projectIds: ["lin-proj-1"],
            projectSlugs: ["slug-backend-01"],
            projectNames: ["backend-app"],
            teamKeys: ["ENG"],
            labels: [],
          },
          extraInstructions: "Follow AGENTS.md",
        },
      ],
    },
  };

  let runnerRef = null;
  const mockWatcher = {
    activeCount() {
      return watcherStarts.length - watcherStops.length;
    },
    start(args) {
      watcherStarts.push(args);
    },
    stop(id) {
      watcherStops.push(id);
    },
    stopAll() {},
  };

  runnerRef = new EdgeRunner({
    config: runnerConfig,
    watcher: mockWatcher,
    launcher: {
      async launchNew(args) {
        launches.push(args);
        return {
          ok: true,
          conversationId: "conv-edge-500",
          aceUvmId: "uvm-500",
          logFile: "/tmp/edge.log",
        };
      },
      async resume(args) {
        resumes.push(args);
        return { ok: true, conversationId: args.conversationId, logFile: "/tmp/res.log" };
      },
      async cancel(args) {
        cancels.push(args);
        return { ok: true, wasRunning: true, cancelled: true, stillRunning: false };
      },
    },
    fetchImpl: (url, init) => callEdge(new URL(url).pathname, init),
    logger: { log() {}, warn() {}, error() {} },
  });

  const claimedCount = await runnerRef.pollOnce();
  assert.equal(claimedCount, 1);
  // Handoff launch should NOT spam a permanent boilerplate activity into Linear
  assert.equal(linearActivities.length, 1);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].remoteProject, "remote-backend-uuid");
  assert.match(
    launches[0].prompt,
    /Suggested branch name: antigravity\/eng-500-optimize-worker-queue/
  );
  assert.match(launches[0].prompt, /## Linear Agent Session Callback Protocol/);
  assert.ok(launches[0].prompt.includes("Authorization: Bearer"));
  assert.equal(watcherStarts.length, 1);
  assert.equal(watcherStarts[0].conversationId, "conv-edge-500");

  const healthOnline = await (await callEdge("/health")).json();
  assert.equal(healthOnline.runnerOnline, true);
  assert.equal(healthOnline.pendingJobsCount, 0);
  assert.equal(healthOnline.projectsCount, 1);

  // Watcher proxies status thoughts through Edge without local Linear token
  await runnerRef.linearProxy.createAgentActivity({
    agentSessionId: "ase-edge-1",
    content: { type: "thought", body: "🔄 Running vitest" },
    ephemeral: true,
  });
  assert.match(linearActivities.at(-1).content.body, /Running vitest/);

  // 4) Backward-compatible cloud callback still works even though prompt stays clean!
  const callbackToken = createSessionCallbackToken({
    agentSessionId: "ase-edge-1",
    secret: "lin-wh-sec",
  });

  const cloudCbRes = await callEdge("/api/sessions/ase-edge-1/activity", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${callbackToken}`,
    },
    body: JSON.stringify({
      type: "response",
      body: "Optimized worker queue: https://github.com/acme/backend-app/pull/501",
    }),
  });
  assert.equal(cloudCbRes.status, 200);
  assert.equal(linearActivities.at(-1).content.type, "response");
  assert.deepEqual(linearSessionUpdates.at(-1).input.externalUrls, [
    { label: "Antigravity Remote", url: "https://antigravity.google.com" },
    { label: "PR #501", url: "https://github.com/acme/backend-app/pull/501" },
  ]);

  // Next Runner poll learns session completed on edge and stops local watcher
  await runnerRef.pollOnce();
  assert.ok(watcherStops.includes("ase-edge-1"));

  // Duplicate runner proxy `response` after terminal session hits 409 without double-posting to Linear
  const activityCountBeforeDup = linearActivities.length;
  const dupWatcherResp = await runnerRef.linearProxy.createAgentActivity({
    agentSessionId: "ase-edge-1",
    content: { type: "response", body: "Duplicate watcher mirror" },
    ephemeral: false,
  });
  assert.equal(dupWatcherResp.success, false);
  assert.equal(dupWatcherResp.terminal, true);
  assert.equal(linearActivities.length, activityCountBeforeDup);
  assert.equal(runnerRef.sessionMirror.get("ase-edge-1").status, "complete");

  // 5) GitHub CI fails -> Edge enqueues github_feedback -> Runner resumes -> second failure hits maxCiFixRounds=1 on Edge!
  const postGitHub = async (eventName, deliveryId, payload) => {
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    return callEdge("/webhooks/github", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": eventName,
        "X-GitHub-Delivery": deliveryId,
        "X-Hub-Signature-256": signGitHub("gh-wh-sec", raw),
      },
      body: raw,
    });
  };

  const ciRes1 = await postGitHub("check_run", "gh-del-1", {
    action: "completed",
    repository: { full_name: "acme/backend-app" },
    check_run: {
      name: "test-suite",
      conclusion: "failure",
      head_sha: "sha-ci-1",
      html_url: "https://github.com/acme/backend-app/runs/1",
      pull_requests: [{ number: 501, head: { ref: "antigravity/eng-500-optimize-worker-queue" } }],
    },
  });
  assert.equal(ciRes1.status, 200);
  const resumedJobs = await runnerRef.pollOnce();
  assert.equal(resumedJobs, 1);
  assert.equal(resumes.length, 1);
  assert.equal(resumes[0].conversationId, "conv-edge-500");

  // Second CI failure on new SHA hits maxCiFixRounds=1 directly on Edge -> sends elicitation
  await postGitHub("check_run", "gh-del-2", {
    action: "completed",
    repository: { full_name: "acme/backend-app" },
    check_run: {
      name: "test-suite",
      conclusion: "failure",
      head_sha: "sha-ci-2",
      html_url: "https://github.com/acme/backend-app/runs/2",
      pull_requests: [{ number: 501, head: { ref: "antigravity/eng-500-optimize-worker-queue" } }],
    },
  });
  assert.equal(linearActivities.at(-1).content.type, "elicitation");

  // 6) Linear stop signal -> Edge locks callback (409), confirms stop immediately, and Runner executes stop_session
  const stopPayload = {
    type: "AgentSessionEvent",
    action: "prompted",
    webhookTimestamp: nowMs,
    agentSession: {
      id: "ase-edge-1",
      issue: { id: "iss-500", identifier: "ENG-500" },
    },
    agentActivity: { id: "act-stop", type: "prompt", body: "Stop", signal: "stop" },
  };
  const stopRaw = Buffer.from(JSON.stringify(stopPayload), "utf8");
  const stopWhRes = await callEdge("/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "lin-del-stop",
      "Linear-Signature": signLinear("lin-wh-sec", stopRaw),
    },
    body: stopRaw,
  });
  assert.equal(stopWhRes.status, 200);
  assert.equal(linearActivities.at(-1).content.type, "response");
  assert.match(linearActivities.at(-1).content.body, /Received Linear stop signal/);

  const lateCb = await callEdge("/api/sessions/ase-edge-1/activity", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${callbackToken}`,
    },
    body: JSON.stringify({ type: "thought", body: "Should be blocked" }),
  });
  assert.equal(lateCb.status, 409);

  const stopJobCount = await runnerRef.pollOnce();
  assert.equal(stopJobCount, 1);
  assert.equal(cancels.length, 1);
  assert.equal(cancels[0].conversationId, "conv-edge-500");
});

test("notifyPmWebhook signs HMAC-SHA256, emits type/data schema, retries 5xx/network once, skips 4xx retry, and isolates errors", async () => {
  const secret = "pm-webhook-test-secret";
  const cfg = { pmWebhook: { url: "https://signal.example.com/hook", secret } };

  // 1) 502 then 200 -> retries once with identical deliveryId and valid HMAC signature
  const attempts = [];
  const okAfterRetry = await notifyPmWebhook({
    cfg,
    retryDelayMs: 1,
    timeoutMs: 2000,
    event: {
      kind: "pr_merged",
      agentSessionId: "ase-pm-1",
      issueIdentifier: "ENG-900",
      projectKey: "backend-app",
      githubRepo: "acme/backend-app",
      prNumber: 77,
    },
    fetchImpl: async (url, init) => {
      attempts.push({ url: String(url), init });
      if (attempts.length === 1) {
        return new Response("bad gateway", { status: 502 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  assert.equal(okAfterRetry, true);
  assert.equal(attempts.length, 2);
  assert.ok(attempts[0].init.signal, "expected AbortSignal.timeout to be attached");

  const headers1 = attempts[0].init.headers;
  const headers2 = attempts[1].init.headers;
  assert.equal(headers1["X-OpenBot-Delivery-Id"], headers2["X-OpenBot-Delivery-Id"]);

  const rawBody = attempts[1].init.body;
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`${headers2["X-OpenBot-Timestamp"]}.${headers2["X-OpenBot-Delivery-Id"]}.${rawBody}`, "utf8")
    .digest("hex");
  assert.equal(headers2["X-OpenBot-Signature"], `sha256=${expectedSig}`);

  const parsed = JSON.parse(rawBody);
  assert.equal(parsed.type, "agy.pr_merged");
  assert.equal(parsed.data.source, "agy-linear-bridge");
  assert.ok(typeof parsed.data.timestamp === "string" && parsed.data.timestamp.length > 0);
  assert.equal(parsed.data.agentSessionId, "ase-pm-1");
  assert.equal(parsed.data.issueIdentifier, "ENG-900");
  assert.equal(parsed.data.projectKey, "backend-app");
  assert.equal(parsed.data.githubRepo, "acme/backend-app");
  assert.equal(parsed.data.prNumber, 77);

  // 2) 400 -> does NOT retry
  let badReqCount = 0;
  const ok400 = await notifyPmWebhook({
    cfg,
    retryDelayMs: 1,
    event: { kind: "agent_error", agentSessionId: "ase-pm-2" },
    fetchImpl: async () => {
      badReqCount += 1;
      return new Response("invalid payload", { status: 400 });
    },
  });
  assert.equal(ok400, false);
  assert.equal(badReqCount, 1);

  // 3) Network error -> retries once and isolates error without throwing
  let netErrCount = 0;
  const okNetErr = await notifyPmWebhook({
    cfg,
    retryDelayMs: 1,
    event: { kind: "agent_response", agentSessionId: "ase-pm-3" },
    fetchImpl: async () => {
      netErrCount += 1;
      throw new Error("ECONNRESET");
    },
  });
  assert.equal(okNetErr, false);
  assert.equal(netErrCount, 2);
});

test("Edge Worker exposes /health pmWebhookConfigured, dispatches PM webhook non-blocking, and emits pr_opened & pr_merged via injected fetchImpl", async () => {
  const db = createSqliteD1Binding();
  const nowMs = 1_760_000_000_000;
  const baseEnv = {
    DB: db,
    PUBLIC_BASE_URL: "https://bridge.example.com",
    LINEAR_CLIENT_ID: "lin-cid",
    LINEAR_CLIENT_SECRET: "lin-csec",
    LINEAR_WEBHOOK_SECRET: "lin-wh-sec",
    GITHUB_WEBHOOK_SECRET: "gh-wh-sec",
    RUNNER_SHARED_SECRET: "runner-super-secret",
  };
  const pmEnv = {
    ...baseEnv,
    PM_WEBHOOK_URL: "https://signal.example.com/pm",
    PM_WEBHOOK_SECRET: "pm-sec-123",
  };

  const pmDeliveries = [];
  let releaseSlowPm = null;
  let blockNextPm = false;

  const fetchMock = async (url, init = {}) => {
    const u = String(url);
    if (u === "https://api.linear.app/graphql") {
      const { query, variables } = JSON.parse(init.body);
      if (query.includes("AgentActivityCreate")) {
        return Response.json({
          data: {
            agentActivityCreate: { success: true, agentActivity: { id: "act-pm-1" } },
          },
        });
      }
      if (query.includes("AgentSessionUpdate")) {
        return Response.json({
          data: { agentSessionUpdate: { success: true, agentSession: { id: variables.id } } },
        });
      }
    }
    if (u === "https://signal.example.com/pm") {
      if (blockNextPm) {
        blockNextPm = false;
        await new Promise((resolve) => {
          releaseSlowPm = resolve;
        });
      }
      pmDeliveries.push({
        headers: init.headers,
        body: JSON.parse(init.body),
      });
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected external fetch: ${u}`);
  };

  const backgroundPromises = [];
  const makeCtx = () => ({
    waitUntil(p) {
      backgroundPromises.push(p);
    },
  });
  const flushBg = async () => {
    while (backgroundPromises.length > 0) {
      const batch = backgroundPromises.splice(0, backgroundPromises.length);
      await Promise.all(batch);
    }
  };

  const handler = createEdgeWorkerHandler({
    fetchImpl: fetchMock,
    nowFn: () => nowMs,
    pmWebhookRetryDelayMs: 1,
  });

  // 1) /health pmWebhookConfigured flag
  const healthUnconf = await (
    await handler(new Request("https://bridge.example.com/health"), baseEnv, makeCtx())
  ).json();
  assert.equal(healthUnconf.pmWebhookConfigured, false);

  const healthConf = await (
    await handler(new Request("https://bridge.example.com/health"), pmEnv, makeCtx())
  ).json();
  assert.equal(healthConf.pmWebhookConfigured, true);

  // Seed token and a session via /api/runner/bootstrap
  await handler(
    new Request("https://bridge.example.com/api/runner/bootstrap", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer runner-super-secret",
      },
      body: JSON.stringify({
        token: {
          accessToken: "lin-tok",
          refreshToken: "lin-ref",
          expiresAt: nowMs + 3_600_000,
          authMode: "oauth",
        },
        sessions: [
          {
            linearSessionId: "ase-pm-edge",
            issueIdentifier: "ENG-777",
            projectKey: "game-proj",
            githubRepo: "acme/game-repo",
            suggestedBranchName: "antigravity/eng-777",
            agyConversationId: "conv-pm-777",
            status: "active",
          },
        ],
      }),
    }),
    pmEnv,
    makeCtx()
  );

  // 2) Runner job complete dispatches PM webhook non-blocking via waitUntil
  blockNextPm = true;
  const completeRes = await handler(
    new Request("https://bridge.example.com/api/runner/jobs/job-pm-1/complete", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer runner-super-secret",
      },
      body: JSON.stringify({
        status: "completed",
        agentSessionId: "ase-pm-edge",
        sessionPatch: {
          issueIdentifier: "ENG-777",
          projectKey: "game-proj",
          githubRepo: "acme/game-repo",
          status: "complete",
        },
        linearActivity: {
          content: { type: "response", body: "Finished ENG-777" },
        },
      }),
    }),
    pmEnv,
    makeCtx()
  );
  // HTTP response returned BEFORE slow PM webhook resolved!
  assert.equal(completeRes.status, 200);
  assert.equal(pmDeliveries.length, 0);
  assert.ok(typeof releaseSlowPm === "function", "expected slow PM webhook to be in-flight");
  releaseSlowPm();
  await flushBg();

  assert.equal(pmDeliveries.length, 1);
  assert.equal(pmDeliveries[0].body.type, "agy.agent_response");
  assert.equal(pmDeliveries[0].body.data.agentSessionId, "ase-pm-edge");
  assert.equal(pmDeliveries[0].body.data.issueIdentifier, "ENG-777");
  assert.equal(pmDeliveries[0].body.data.projectKey, "game-proj");
  assert.equal(pmDeliveries[0].body.data.githubRepo, "acme/game-repo");

  // 3) GitHub PR opened + PR merged -> both delivered via injected fetchImpl
  const postGh = async (deliveryId, payload) => {
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    const res = await handler(
      new Request("https://bridge.example.com/webhooks/github", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "pull_request",
          "X-GitHub-Delivery": deliveryId,
          "X-Hub-Signature-256": signGitHub("gh-wh-sec", raw),
        },
        body: raw,
      }),
      pmEnv,
      makeCtx()
    );
    await flushBg();
    return res;
  };

  const openRes = await postGh("gh-pm-open", {
    action: "opened",
    repository: { full_name: "acme/game-repo" },
    pull_request: {
      number: 42,
      html_url: "https://github.com/acme/game-repo/pull/42",
      title: "feat(ENG-777): add boss fight",
      head: { ref: "antigravity/eng-777", sha: "sha-open" },
    },
  });
  assert.equal(openRes.status, 200);
  assert.equal(pmDeliveries.length, 2);
  assert.equal(pmDeliveries[1].body.type, "agy.pr_opened");
  assert.equal(pmDeliveries[1].body.data.projectKey, "game-proj");
  assert.equal(pmDeliveries[1].body.data.githubRepo, "acme/game-repo");

  const mergeRes = await postGh("gh-pm-merge", {
    action: "closed",
    repository: { full_name: "acme/game-repo" },
    pull_request: {
      number: 42,
      merged: true,
      merge_commit_sha: "merge-sha-42",
      merged_by: { login: "alice" },
      html_url: "https://github.com/acme/game-repo/pull/42",
      title: "feat(ENG-777): add boss fight",
      head: { ref: "antigravity/eng-777", sha: "sha-open" },
    },
  });
  assert.equal(mergeRes.status, 200);
  assert.equal((await mergeRes.json()).kind, "pr_merged");
  assert.equal(pmDeliveries.length, 3);
  assert.equal(pmDeliveries[2].body.type, "agy.pr_merged");
  assert.equal(pmDeliveries[2].body.data.agentSessionId, "ase-pm-edge");
  assert.equal(pmDeliveries[2].body.data.issueIdentifier, "ENG-777");
  assert.equal(pmDeliveries[2].body.data.projectKey, "game-proj");
  assert.equal(pmDeliveries[2].body.data.githubRepo, "acme/game-repo");
  assert.equal(pmDeliveries[2].body.data.mergedBy, "alice");
  assert.equal(pmDeliveries[2].body.data.mergeCommitSha, "merge-sha-42");
});

test("notifyPmWebhook routes matching repo/projectKey to specialist PM webhook and falls back to default", async () => {
  const deliveries = [];
  const fakeFetch = async (url, init) => {
    deliveries.push({
      url,
      headers: init.headers,
      rawBody: init.body,
    });
    return new Response("", { status: 202 });
  };

  const cfg = {
    pmWebhook: {
      url: "https://signal.openbot.run/v1/webhooks/chief-default",
      secret: "whsec_chief_default",
      routes: [
        {
          name: "jianghu",
          repos: ["anilpixel/jianghu"],
          projectKeys: ["jianghu"],
          url: "https://signal.openbot.run/v1/webhooks/jianghu-bot",
          secret: "whsec_jianghu_bot",
        },
      ],
    },
  };

  // 1) Matched by repo -> routes to jianghu-bot and signs with whsec_jianghu_bot
  const ok1 = await notifyPmWebhook({
    cfg,
    fetchImpl: fakeFetch,
    event: { kind: "pr_opened", githubRepo: "anilpixel/jianghu", issueIdentifier: "PER-1200" },
  });
  assert.equal(ok1, true);
  assert.equal(deliveries[0].url, "https://signal.openbot.run/v1/webhooks/jianghu-bot");
  const expectedSig1 = crypto
    .createHmac("sha256", "whsec_jianghu_bot")
    .update(
      `${deliveries[0].headers["X-OpenBot-Timestamp"]}.${deliveries[0].headers["X-OpenBot-Delivery-Id"]}.${deliveries[0].rawBody}`,
      "utf8"
    )
    .digest("hex");
  assert.equal(deliveries[0].headers["X-OpenBot-Signature"], `sha256=${expectedSig1}`);

  // 2) Matched by projectKey -> routes to jianghu-bot
  const ok2 = await notifyPmWebhook({
    cfg,
    fetchImpl: fakeFetch,
    event: { kind: "agent_response", projectKey: "jianghu", issueIdentifier: "PER-1201" },
  });
  assert.equal(ok2, true);
  assert.equal(deliveries[1].url, "https://signal.openbot.run/v1/webhooks/jianghu-bot");

  // 3) Unmatched project -> falls back to chief-default and signs with whsec_chief_default
  const ok3 = await notifyPmWebhook({
    cfg,
    fetchImpl: fakeFetch,
    event: { kind: "pr_opened", githubRepo: "anilpixel/food-deck", projectKey: "food-deck" },
  });
  assert.equal(ok3, true);
  assert.equal(deliveries[2].url, "https://signal.openbot.run/v1/webhooks/chief-default");
  const expectedSig3 = crypto
    .createHmac("sha256", "whsec_chief_default")
    .update(
      `${deliveries[2].headers["X-OpenBot-Timestamp"]}.${deliveries[2].headers["X-OpenBot-Delivery-Id"]}.${deliveries[2].rawBody}`,
      "utf8"
    )
    .digest("hex");
  assert.equal(deliveries[2].headers["X-OpenBot-Signature"], `sha256=${expectedSig3}`);
});

test("EdgeD1Store throttles identical runner_heartbeat writes within 60s and writes on change or expiry", async () => {
  const rawDb = createSqliteD1Binding();
  let heartbeatWrites = 0;
  const db = {
    prepare(sql) {
      const stmt = rawDb.prepare(sql);
      if (sql.includes("INSERT INTO kv_state") && sql.includes("runner_heartbeat")) {
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...vals) => {
          const bound = origBind(...vals);
          const origRun = bound.run.bind(bound);
          bound.run = async () => {
            heartbeatWrites += 1;
            return origRun();
          };
          return bound;
        };
      }
      return stmt;
    },
    batch: (stmts) => rawDb.batch(stmts),
  };

  let nowMs = 1_760_000_000_000;
  const handler = createEdgeWorkerHandler({ nowFn: () => nowMs });
  const env = {
    DB: db,
    PUBLIC_BASE_URL: "https://bridge.example.com",
    RUNNER_SHARED_SECRET: "runner-secret",
  };

  const poll = (body) =>
    handler(
      new Request("https://bridge.example.com/api/runner/poll", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer runner-secret",
        },
        body: JSON.stringify(body),
      }),
      env
    );

  // 1) First poll writes heartbeat
  assert.equal((await poll({ runnerId: "r1", activeWatchers: 0, projectsCount: 3 })).status, 200);
  assert.equal(heartbeatWrites, 1);

  // 2) Identical poll 10s later skips D1 write
  nowMs += 10_000;
  assert.equal((await poll({ runnerId: "r1", activeWatchers: 0, projectsCount: 3 })).status, 200);
  assert.equal(heartbeatWrites, 1);

  // 3) State change (activeWatchers changed) writes immediately
  nowMs += 10_000;
  assert.equal((await poll({ runnerId: "r1", activeWatchers: 1, projectsCount: 3 })).status, 200);
  assert.equal(heartbeatWrites, 2);

  // 4) After >=60s unchanged poll writes again
  nowMs += 60_000;
  assert.equal((await poll({ runnerId: "r1", activeWatchers: 1, projectsCount: 3 })).status, 200);
  assert.equal(heartbeatWrites, 3);
});

test("D1BridgeStore.findByPullRequest resolves matches past 250 rows across all 3 SQL tiers", async () => {
  const db = createSqliteD1Binding();
  let nowMs = 1_760_000_000_000;
  const store = new D1BridgeStore(db, { nowFn: () => nowMs });

  await store.upsertSession("sess-old-target", {
    issueIdentifier: "OLD-42",
    githubRepo: "acme/legacy-repo",
    agyConversationId: "conv-old-42",
    prUrl: "https://github.com/acme/legacy-repo/pull/42",
    prRepo: "acme/legacy-repo",
    prNumber: 42,
    prBranch: "Feat/Old-Branch",
    suggestedBranchName: "antigravity/old-42-fix",
    status: "complete",
  });

  // Insert 250 newer unrelated sessions so `sess-old-target` sits well past row #200
  for (let i = 1; i <= 250; i += 1) {
    nowMs += 1_000;
    await store.upsertSession(`sess-new-${i}`, {
      issueIdentifier: `NEW-${i}`,
      githubRepo: "acme/other-repo",
      agyConversationId: `conv-new-${i}`,
      prNumber: 1000 + i,
      prRepo: "acme/other-repo",
      prBranch: `feat/new-${i}`,
      status: "complete",
    });
  }

  // Tier 1: PR number + repo
  const byPr = await store.findByPullRequest({ repo: "ACME/legacy-repo", prNumber: 42 });
  assert.equal(byPr?.linearSessionId, "sess-old-target");

  // Tier 2: case-insensitive branch match
  const byBranch = await store.findByPullRequest({
    repo: "acme/legacy-repo",
    branch: "feat/old-branch",
  });
  assert.equal(byBranch?.linearSessionId, "sess-old-target");

  // Tier 3: issue identifier match
  const byIssue = await store.findByPullRequest({
    repo: "acme/legacy-repo",
    issueIdentifiers: ["old-42"],
  });
  assert.equal(byIssue?.linearSessionId, "sess-old-target");
});

test("D1BridgeStore.claimJobs serializes per session without head-of-line blocking and allows stop_session preemption", async () => {
  const db = createSqliteD1Binding();
  let nowMs = 1_760_000_000_000;
  const store = new D1BridgeStore(db, { nowFn: () => nowMs });

  const s1j1 = await store.enqueueJob({ agentSessionId: "sess-A", kind: "dispatch_linear", payload: { n: 1 } });
  nowMs += 10;
  const s1j2 = await store.enqueueJob({ agentSessionId: "sess-A", kind: "github_feedback", payload: { n: 2 } });
  nowMs += 10;
  const s1j3 = await store.enqueueJob({ agentSessionId: "sess-A", kind: "github_feedback", payload: { n: 3 } });
  nowMs += 10;
  const s2j1 = await store.enqueueJob({ agentSessionId: "sess-B", kind: "dispatch_linear", payload: { n: 4 } });

  // Single batch with maxJobs=2 must claim sess-A job1 + sess-B job1 (never 2 for sess-A, no HOL block on sess-B)
  const batch1 = await store.claimJobs({ runnerId: "r1", maxJobs: 2, leaseMs: 60_000 });
  assert.deepEqual(
    batch1.map((j) => j.id),
    [s1j1.id, s2j1.id]
  );

  // While sess-A job1 holds an active lease, sess-A job2/job3 cannot be claimed
  const batch2 = await store.claimJobs({ runnerId: "r1", maxJobs: 2, leaseMs: 60_000 });
  assert.equal(batch2.length, 0);

  // stop_session MUST preempt even while sess-A job1 is actively claimed
  const stopJob = await store.enqueueJob({ agentSessionId: "sess-A", kind: "stop_session", payload: {} });
  const batchStop = await store.claimJobs({ runnerId: "r1", maxJobs: 0, leaseMs: 60_000 });
  assert.deepEqual(
    batchStop.map((j) => j.id),
    [stopJob.id]
  );

  // Completing sess-A job1 unlocks sess-A job2 next (and still not job3 in the same batch)
  await store.completeJob(s1j1.id, { status: "completed" });
  const batch3 = await store.claimJobs({ runnerId: "r1", maxJobs: 2, leaseMs: 60_000 });
  assert.deepEqual(
    batch3.map((j) => j.id),
    [s1j2.id]
  );
  assert.notEqual(batch3[0].id, s1j3.id);
});

test("Edge Runner hydrates active watchers on restart (bounded by maxConcurrent, ISO cutoff, non-local) and guards terminal callbacks + resolvedMode persistence", async () => {
  const db = createSqliteD1Binding();
  let nowMs = 1_760_000_000_000;
  const nowFn = () => nowMs;
  const store = new D1BridgeStore(db, { nowFn });

  const env = {
    DB: db,
    PUBLIC_BASE_URL: "https://bridge.example.com",
    LINEAR_CLIENT_ID: "cid",
    LINEAR_CLIENT_SECRET: "csec",
    LINEAR_WEBHOOK_SECRET: "lin-sec",
    GITHUB_WEBHOOK_SECRET: "gh-sec",
    RUNNER_SHARED_SECRET: "runner-sec",
  };

  const linearSessionUpdates = [];
  const linearFetch = async (url, init) => {
    const { query, variables } = JSON.parse(init.body);
    if (query.includes("IssueContext")) {
      return Response.json({
        data: {
          issue: {
            id: variables.id,
            identifier: "PER-200",
            title: "Persist mode and guard callbacks",
            team: { id: "t-1", key: "PER", name: "Perf" },
            project: { id: "p-1", name: "Jianghu", slugId: "slug-jh" },
            labels: { nodes: [] },
            state: { name: "Todo", type: "unstarted" },
          },
        },
      });
    }
    if (query.includes("AgentActivityCreate")) {
      return Response.json({
        data: { agentActivityCreate: { success: true, agentActivity: { id: "act-x" } } },
      });
    }
    if (query.includes("AgentSessionUpdate")) {
      linearSessionUpdates.push(variables);
      return Response.json({
        data: { agentSessionUpdate: { success: true, agentSession: { id: variables.id } } },
      });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  const handler = createEdgeWorkerHandler({ fetchImpl: linearFetch, nowFn });
  const callEdge = async (pathname, init = {}) => {
    const bg = [];
    const res = await handler(new Request(`https://bridge.example.com${pathname}`, init), env, {
      waitUntil(p) {
        bg.push(p);
      },
    });
    await Promise.all(bg);
    return res;
  };

  // Seed token + 4 sessions: 2 fresh active cloud, 1 fresh active local, 1 expired active cloud
  await callEdge("/api/runner/bootstrap", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer runner-sec" },
    body: JSON.stringify({
      token: { accessToken: "tok", expiresAt: nowMs + 3_600_000, authMode: "oauth" },
      sessions: [],
    }),
  });

  // Expired active session (3h ago)
  nowMs -= 3 * 3_600_000;
  await store.upsertSession("sess-expired", {
    agyConversationId: "conv-exp",
    issueIdentifier: "OLD-1",
    status: "active",
  });
  nowMs = 1_760_000_000_000;
  await store.upsertSession("sess-local-active", {
    agyConversationId: "conv-loc",
    issueIdentifier: "LOC-1",
    execution: "local",
    status: "active",
  });
  nowMs += 1_000;
  await store.upsertSession("sess-cloud-1", {
    agyConversationId: "conv-c1",
    issueIdentifier: "JH-1",
    status: "active",
  });
  nowMs += 1_000;
  await store.upsertSession("sess-cloud-2", {
    agyConversationId: "conv-c2",
    issueIdentifier: "JH-2",
    lastMirroredTextHash: "hash-cloud-2",
    status: "active",
  });

  // Fresh Runner with watcher.maxConcurrent = 1 hydrates ONLY newest cloud session (`sess-cloud-2`) and does NOT leak `sess-cloud-1` into sessionMirror
  const activeWatcherMap = new Map();
  const pollBodies = [];
  const capWatcher = {
    active: activeWatcherMap,
    activeCount() {
      return activeWatcherMap.size;
    },
    start(args) {
      if (activeWatcherMap.size >= 1) return false;
      activeWatcherMap.set(args.agentSessionId, args);
      return true;
    },
    stop(id) {
      activeWatcherMap.delete(id);
    },
    stopAll() {
      activeWatcherMap.clear();
    },
  };

  const launches = [];
  const resumes = [];
  const runner = new EdgeRunner({
    config: {
      edge: { baseUrl: "https://bridge.example.com", runnerSecret: "runner-sec", runnerId: "r-hyd" },
      router: { mode: "rules" },
      launcher: { remoteMode: "accept-edits", agyBin: "agy", maxConcurrentLaunches: 2 },
      watcher: { enabled: true, maxConcurrent: 1, maxDurationSec: 7200 },
      workflow: { enabled: false },
      projectsConfig: {
        projects: [
          {
            key: "jianghu",
            name: "Jianghu",
            githubRepo: "anilpixel/jianghu",
            remoteProject: "remote-jh",
            mode: "auto",
            linear: { projectIds: ["p-1"], projectSlugs: [], projectNames: ["Jianghu"], teamKeys: [], labels: [] },
          },
        ],
      },
    },
    watcher: capWatcher,
    memoryClient: {
      async prefetchContext({ bank }) {
        return {
          bank,
          projectInitialized: true,
          markdown: "## Global Preferences\nPrefetched OK.",
        };
      },
    },
    launcher: {
      async launchNew(args) {
        launches.push(args);
        return { ok: true, conversationId: "conv-per-200", logFile: "/tmp/l.log" };
      },
      async resume(args) {
        resumes.push(args);
        return { ok: true, conversationId: args.conversationId, logFile: "/tmp/r.log" };
      },
    },
    fetchImpl: async (url, init) => {
      const p = new URL(url).pathname;
      if (p === "/api/runner/poll" && init?.body) {
        pollBodies.push(JSON.parse(init.body));
      }
      return callEdge(p, init);
    },
    logger: { log() {}, warn() {}, error() {} },
  });

  await runner.pollOnce();
  assert.equal(pollBodies[0].hydrateActiveSessions, true);
  assert.deepEqual(Array.from(activeWatcherMap.keys()), ["sess-cloud-2"]);
  assert.equal(activeWatcherMap.get("sess-cloud-2").previousTextHash, "hash-cloud-2");
  assert.equal(runner.sessionMirror.get("sess-cloud-1"), null, "unwatched session must not leak into sessionMirror");

  // Second poll omits hydrateActiveSessions and reports only actually watched session
  await runner.pollOnce();
  assert.equal(pollBodies[1].hydrateActiveSessions, undefined);
  assert.deepEqual(pollBodies[1].activeSessionIds, ["sess-cloud-2"]);
  capWatcher.stopAll();

  // Now test: resolvedMode + memoryBank persistence, fast cloud callback terminal guard, and Turn 2 reset
  nowMs += 5_000;
  const createdRaw = Buffer.from(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "created",
      webhookTimestamp: nowMs,
      agentSession: {
        id: "ase-mode-guard",
        issue: { id: "iss-200", identifier: "PER-200", title: "Persist mode" },
      },
    }),
    "utf8"
  );
  await callEdge("/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "del-mode-1",
      "Linear-Signature": signLinear("lin-sec", createdRaw),
    },
    body: createdRaw,
  });

  // Intercept launcher.launchNew to fire a fast cloud `elicitation` callback WITH a PR URL BEFORE job/complete arrives!
  const origLaunch = runner.launcher.launchNew;
  runner.launcher.launchNew = async (args) => {
    const out = await origLaunch(args);
    assert.ok(args.prompt.includes("## Linear Agent Session Callback Protocol"));
    assert.ok(args.prompt.includes("Authorization: Bearer"));
    const cbToken = createSessionCallbackToken({
      agentSessionId: "ase-mode-guard",
      secret: "lin-sec",
    });
    nowMs += 500;
    await callEdge("/api/sessions/ase-mode-guard/activity", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cbToken}`,
      },
      body: JSON.stringify({
        type: "elicitation",
        body: "Draft PR ready; need confirmation before proceeding.",
        prUrl: "https://github.com/anilpixel/jianghu/pull/555",
      }),
    });
    return out;
  };

  await runner.pollOnce();
  assert.equal(launches.length, 1);
  assert.equal(launches[0].mode, "auto");
  assert.ok(launches[0].prompt.includes('<memory_context bank="jianghu" prefetched="true"'));

  const afterFastElicit = await store.getSession("ase-mode-guard");
  assert.equal(afterFastElicit.status, "awaiting_clarification", "terminal elicitation must not be overwritten back to active");
  assert.equal(afterFastElicit.agyConversationId, "conv-per-200", "conversationId metadata must still merge");
  assert.equal(afterFastElicit.resolvedMode, "auto");
  assert.equal(afterFastElicit.memoryBank, "jianghu");
  assert.equal(activeWatcherMap.has("ase-mode-guard"), false, "must NOT start zombie watcher on terminal session");
  assert.ok(
    afterFastElicit.externalUrls.some((u) => u.url === "https://github.com/anilpixel/jianghu/pull/555"),
    "job/complete must merge externalUrls and NEVER wipe PR link attached by fast callback"
  );

  // Watcher response arriving after Callback `elicitation` (`awaiting_clarification`) must be rejected (409)
  const lateWatcherAfterElicit = await callEdge("/api/runner/sessions/ase-mode-guard/activity", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer runner-sec",
    },
    body: JSON.stringify({
      activity: {
        content: { type: "response", body: "Late watcher fallback should not overwrite elicitation" },
      },
      sessionPatch: { status: "complete", lastActivityType: "response", completionSource: "watcher" },
    }),
  });
  assert.equal(lateWatcherAfterElicit.status, 409);
  const lateWatcherData = await lateWatcherAfterElicit.json();
  assert.equal(lateWatcherData.terminal, true);
  assert.equal(lateWatcherData.status, "awaiting_clarification");
  assert.equal((await store.getSession("ase-mode-guard")).status, "awaiting_clarification");
  assert.ok(
    linearSessionUpdates.at(-1).input.externalUrls.some(
      (u) => u.url === "https://github.com/anilpixel/jianghu/pull/555"
    ),
    "Linear AgentSessionUpdate must preserve PR link on fast callback + job/complete race"
  );

  // Turn 2 follow-up (`prompted`) resets lastActivityType and reuses persisted `resolvedMode: "auto"`
  nowMs += 2_000;
  const promptedRaw = Buffer.from(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "prompted",
      webhookTimestamp: nowMs,
      agentSession: {
        id: "ase-mode-guard",
        issue: { id: "iss-200", identifier: "PER-200" },
      },
      agentActivity: { id: "act-p2", type: "prompt", body: "Confirmed, go ahead" },
    }),
    "utf8"
  );
  await callEdge("/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "del-mode-2",
      "Linear-Signature": signLinear("lin-sec", promptedRaw),
    },
    body: promptedRaw,
  });

  await runner.pollOnce();
  assert.equal(resumes.length, 1);
  assert.equal(resumes[0].mode, "auto", "follow-up resume must preserve resolvedMode=auto");
  assert.equal((await store.getSession("ase-mode-guard")).status, "active");
  assert.equal(activeWatcherMap.has("ase-mode-guard"), true);

  // GitHub CI failure resume also preserves `resolvedMode: "auto"` and passes `memoryBank: "jianghu"`
  nowMs += 2_000;
  const ciRaw = Buffer.from(
    JSON.stringify({
      action: "completed",
      repository: { full_name: "anilpixel/jianghu" },
      check_run: {
        name: "godot-tests",
        conclusion: "failure",
        head_sha: "sha-999",
        pull_requests: [{ number: 555, head: { ref: "antigravity/per-200" } }],
      },
    }),
    "utf8"
  );
  await store.upsertSession("ase-mode-guard", { prNumber: 555, prRepo: "anilpixel/jianghu" });
  await callEdge("/webhooks/github", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "check_run",
      "X-GitHub-Delivery": "gh-del-mode-1",
      "X-Hub-Signature-256": signGitHub("gh-sec", ciRaw),
    },
    body: ciRaw,
  });

  await runner.pollOnce();
  assert.equal(resumes.length, 2);
  assert.equal(resumes[1].mode, "auto", "CI failure resume must preserve resolvedMode=auto");
  assert.ok(resumes[1].prompt.includes("hindsight-mem retain --bank jianghu --doc-id wip-PER-200"));
});

test("Edge worker allows configured review bots, ignores Codex receipts, deduplicates multi-comment reviews atomically, and sends lean self-fetch/resolve prompt", async () => {
  const db = createSqliteD1Binding();
  const nowMs = Date.parse("2026-12-01T08:00:00Z");
  const nowFn = () => nowMs;
  const linearActivities = [];
  const resumes = [];

  const env = {
    DB: db,
    PUBLIC_BASE_URL: "https://agy-linear.viblab.dev",
    LINEAR_CLIENT_ID: "cid",
    LINEAR_CLIENT_SECRET: "csec",
    LINEAR_WEBHOOK_SECRET: "lin-sec",
    GITHUB_WEBHOOK_SECRET: "gh-sec",
    GITHUB_ALLOWED_BOT_ACTORS: "chatgpt-codex-connector[bot]",
    RUNNER_SHARED_SECRET: "run-sec",
  };

  const linearFetch = async (url, init) => {
    const parsed = JSON.parse(String(init?.body || "{}"));
    const query = String(parsed.query || "");
    const variables = parsed.variables || {};
    if (query.includes("AgentActivityCreate")) {
      linearActivities.push(variables.input);
      return Response.json({
        data: { agentActivityCreate: { success: true, agentActivity: { id: `act-${linearActivities.length}` } } },
      });
    }
    if (query.includes("AgentSessionUpdate")) {
      return Response.json({
        data: { agentSessionUpdate: { success: true, agentSession: { id: variables.id } } },
      });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  const handler = createEdgeWorkerHandler({ fetchImpl: linearFetch, nowFn });
  const callEdge = async (pathname, init = {}) => {
    const bg = [];
    const res = await handler(new Request(`https://agy-linear.viblab.dev${pathname}`, init), env, {
      waitUntil(p) {
        bg.push(p);
      },
    });
    await Promise.all(bg);
    return res;
  };

  await callEdge("/api/runner/bootstrap", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer run-sec" },
    body: JSON.stringify({
      token: { accessToken: "tok", expiresAt: nowMs + 3_600_000, authMode: "oauth" },
      sessions: [],
    }),
  });

  const store = new D1BridgeStore(db, { nowFn });
  await store.upsertSession("ase-codex-1", {
    issueIdentifier: "PER-1212",
    projectKey: "viblab-dash",
    githubRepo: "anilpixel/viblab-dash",
    prRepo: "anilpixel/viblab-dash",
    prNumber: 1,
    prUrl: "https://github.com/anilpixel/viblab-dash/pull/1",
    prBranch: "antigravity/per-1212-refactor",
    agyConversationId: "conv-per-1212",
    resolvedMode: "auto",
    status: "complete",
  });

  const postGitHub = async (eventName, deliveryId, payload) => {
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    const res = await callEdge("/webhooks/github", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": eventName,
        "X-GitHub-Delivery": deliveryId,
        "X-Hub-Signature-256": signGitHub("gh-sec", raw),
      },
      body: raw,
    });
    return { status: res.status, json: await res.json() };
  };

  const pr = {
    number: 1,
    html_url: "https://github.com/anilpixel/viblab-dash/pull/1",
    title: "feat(vibmatrix): PER-1212 refactor",
    head: { ref: "antigravity/per-1212-refactor" },
  };
  const codexUser = { login: "chatgpt-codex-connector[bot]", type: "Bot" };

  // 1) Unlisted bot stays ignored
  const otherBotRes = await postGitHub("pull_request_review_comment", "del-bot-other", {
    action: "created",
    repository: { full_name: "anilpixel/viblab-dash" },
    pull_request: pr,
    comment: {
      id: 100,
      pull_request_review_id: 500,
      body: "Noise",
      user: { login: "dependabot[bot]", type: "Bot" },
    },
  });
  assert.equal(otherBotRes.status, 200);
  assert.equal(otherBotRes.json.accepted, false);

  // 2) Codex top-level receipt review is ignored
  const receiptRes = await postGitHub("pull_request_review", "del-codex-receipt", {
    action: "submitted",
    repository: { full_name: "anilpixel/viblab-dash" },
    pull_request: pr,
    review: {
      id: 6126983835,
      state: "commented",
      body: "<!-- codex-review-receipt:v1 -->\n### Codex Review",
      user: codexUser,
    },
  });
  assert.equal(receiptRes.status, 200);
  assert.equal(receiptRes.json.accepted, false);
  assert.equal(await store.countPendingJobs(), 0);

  // 3) Codex inline comment #1 & #2 from the SAME review -> enqueues ONLY 1 job & 1 thought
  const c1 = await postGitHub("pull_request_review_comment", "del-codex-c1", {
    action: "created",
    repository: { full_name: "anilpixel/viblab-dash" },
    pull_request: pr,
    comment: {
      id: 4750777576,
      pull_request_review_id: 6126983835,
      body: "P1: Use Base UI Button instead of native button",
      path: "src/components/vibmatrix/DataTable.tsx",
      line: 94,
      user: codexUser,
    },
  });
  assert.equal(c1.status, 200);
  assert.equal(c1.json.accepted, true);

  const c2 = await postGitHub("pull_request_review_comment", "del-codex-c2", {
    action: "created",
    repository: { full_name: "anilpixel/viblab-dash" },
    pull_request: pr,
    comment: {
      id: 4750777582,
      pull_request_review_id: 6126983835,
      body: "P2: Check Promise.allSettled before success toast",
      path: "src/pages/DashboardPage.tsx",
      line: 188,
      user: codexUser,
    },
  });
  assert.equal(c2.status, 200);
  assert.equal(await store.countPendingJobs(), 1, "multiple inline comments in one review must enqueue only 1 job");
  assert.equal(linearActivities.length, 1);

  // 4) Runner claims and resumes with lean prompt (no raw comment text dumped, asks to fetch & resolve)
  const runner = new EdgeRunner({
    config: {
      publicBaseUrl: "https://agy-linear.viblab.dev",
      edge: { baseUrl: "https://agy-linear.viblab.dev", runnerSecret: "run-sec", runnerId: "r-codex", pollIntervalMs: 1000 },
      launcher: { remoteMode: "accept-edits", agyBin: "agy", pythonBin: "python3" },
      projectsConfig: { projects: [] },
    },
    launcher: {
      async resume(args) {
        resumes.push(args);
        return { ok: true, conversationId: args.conversationId };
      },
      async launchNew() {
        throw new Error("unexpected launchNew");
      },
      async cancel() {
        return { ok: true };
      },
    },
    watcher: {
      activeCount() {
        return 0;
      },
      start() {},
      stop() {},
    },
    fetchImpl: async (url, init) => callEdge(new URL(url).pathname + new URL(url).search, init),
    logger: { log() {}, warn() {}, error() {} },
  });

  const handled = await runner.pollOnce();
  assert.equal(handled, 1);
  assert.equal(resumes.length, 1);
  assert.equal(resumes[0].conversationId, "conv-per-1212");
  assert.match(resumes[0].prompt, /PR: #1/);
  assert.match(resumes[0].prompt, /Reviewer: @chatgpt-codex-connector\[bot\]/);
  assert.match(resumes[0].prompt, /Review ID: 6126983835/);
  assert.match(resumes[0].prompt, /resolveReviewThread/);
  assert.doesNotMatch(resumes[0].prompt, /Use Base UI Button instead of native button/);
  assert.doesNotMatch(resumes[0].prompt, /DataTable\.tsx:94/);

  // 5) Subsequent Codex review with a NEW pull_request_review_id triggers a fresh resume job
  const c3 = await postGitHub("pull_request_review_comment", "del-codex-c3", {
    action: "created",
    repository: { full_name: "anilpixel/viblab-dash" },
    pull_request: pr,
    comment: {
      id: 4750999999,
      pull_request_review_id: 6126999999,
      body: "Follow-up finding on second review",
      path: "src/App.tsx",
      line: 10,
      user: codexUser,
    },
  });
  assert.equal(c3.status, 200);
  assert.equal(await store.countPendingJobs(), 1);
});

test("Edge Worker enforces GITHUB_MAX_REVIEW_ROUNDS cap and rejects callbacks with 409 after terminal response/error", async () => {
  const db = createSqliteD1Binding();
  let nowMs = 1_760_000_000_000;
  const linearActivities = [];
  const env = {
    DB: db,
    PUBLIC_BASE_URL: "https://bridge.example.com",
    LINEAR_CLIENT_ID: "lin-cid",
    LINEAR_CLIENT_SECRET: "lin-csec",
    LINEAR_WEBHOOK_SECRET: "lin-wh-sec",
    GITHUB_WEBHOOK_SECRET: "gh-wh-sec",
    GITHUB_REVIEW_AUTO_RESUME: "true",
    GITHUB_MAX_REVIEW_ROUNDS: "1",
    RUNNER_SHARED_SECRET: "run-sec",
  };

  const linearFetchMock = async (url, init) => {
    const parsed = JSON.parse(init.body);
    if (parsed.query?.includes("agentActivityCreate")) {
      linearActivities.push(parsed.variables.input);
      return new Response(
        JSON.stringify({ data: { agentActivityCreate: { success: true, agentActivity: { id: `act-${linearActivities.length}` } } } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({ data: { agentSessionUpdate: { success: true } } }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const handler = createEdgeWorkerHandler({ fetchImpl: linearFetchMock, nowFn: () => nowMs });
  const store = new D1BridgeStore(db, { nowFn: () => nowMs });
  const bootRes = await handler(
    new Request("https://bridge.example.com/api/runner/bootstrap", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer run-sec",
      },
      body: JSON.stringify({
        token: {
          accessToken: "tok",
          refreshToken: "ref-tok",
          expiresAt: nowMs + 3_600_000,
          authMode: "oauth",
        },
        sessions: [],
      }),
    }),
    env
  );
  assert.equal(bootRes.status, 200);
  await store.upsertSession("ase-rev-cap", {
    issueIdentifier: "ENG-888",
    githubRepo: "acme/app",
    agyConversationId: "conv-rev-cap",
    prRepo: "acme/app",
    prNumber: 88,
    prBranch: "antigravity/eng-888",
    status: "complete",
  });

  // 1) Terminal session callback is rejected with 409
  const { createSessionCallbackToken } = await import("../webhook.mjs");
  const cbTok = createSessionCallbackToken({ agentSessionId: "ase-rev-cap", secret: "lin-wh-sec" });
  const terminalCb = await handler(
    new Request("https://bridge.example.com/api/sessions/ase-rev-cap/activity", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cbTok}`,
      },
      body: JSON.stringify({ type: "thought", body: "Late update after completion" }),
    }),
    env
  );
  assert.equal(terminalCb.status, 409);

  const postReview = async (deliveryId, reviewId) => {
    const body = Buffer.from(
      JSON.stringify({
        action: "submitted",
        repository: { full_name: "acme/app" },
        pull_request: {
          number: 88,
          html_url: "https://github.com/acme/app/pull/88",
          head: { ref: "antigravity/eng-888" },
        },
        review: {
          id: reviewId,
          state: "changes_requested",
          body: "Please refine",
          html_url: `https://github.com/acme/app/pull/88#pullrequestreview-${reviewId}`,
          user: { login: "alice", type: "User" },
        },
      }),
      "utf8"
    );
    return handler(
      new Request("https://bridge.example.com/webhooks/github", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "pull_request_review",
          "X-GitHub-Delivery": deliveryId,
          "X-Hub-Signature-256": signGitHub("gh-wh-sec", body),
        },
        body,
      }),
      env
    );
  };

  // 2) First review resumes (round 1/1)
  const r1 = await postReview("del-rev-1", 101);
  assert.equal(r1.status, 200);
  assert.equal(await store.countPendingJobs(), 1);
  assert.equal((await store.getSession("ase-rev-cap")).reviewFixAttempts, 1);

  // Callback works again while queued_followup / active!
  const activeCb = await handler(
    new Request("https://bridge.example.com/api/sessions/ase-rev-cap/activity", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cbTok}`,
      },
      body: JSON.stringify({ type: "thought", body: "Addressing review" }),
    }),
    env
  );
  assert.equal(activeCb.status, 200);

  // 3) Second distinct review exceeds GITHUB_MAX_REVIEW_ROUNDS=1 -> sends elicitation and does NOT enqueue
  const r2 = await postReview("del-rev-2", 102);
  assert.equal(r2.status, 200);
  assert.equal(await store.countPendingJobs(), 1);
  assert.equal(linearActivities.at(-1).content.type, "elicitation");
  assert.match(linearActivities.at(-1).content.body, /maxReviewRounds=1/);
});

test("ensureEdgeSchema migrates legacy runner_jobs without target column", async () => {
  const db = createSqliteD1Binding();
  await db
    .prepare(
      `CREATE TABLE runner_jobs (
        id TEXT PRIMARY KEY,
        agent_session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        claimed_by TEXT,
        lease_until INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`
    )
    .run();

  await ensureEdgeSchema(db);
  const cols = await db.prepare("PRAGMA table_info(runner_jobs)").all();
  const targetCol = cols.results.find((c) => c.name === "target");
  assert.ok(targetCol, "expected ALTER TABLE migration to add target column");

  const store = new D1BridgeStore(db);
  await store.enqueueJob({
    agentSessionId: "ase-mig-1",
    kind: "dispatch_linear",
    target: "mac",
    payload: { hello: "mac" },
  });
  assert.equal(await store.countPendingJobs({ target: "cloud" }), 0);
  assert.equal(await store.countPendingJobs({ target: "mac" }), 1);

  const cloudClaim = await store.claimJobs({ runnerId: "r-cloud", targets: ["cloud"] });
  assert.equal(cloudClaim.length, 0);
  const macClaim = await store.claimJobs({ runnerId: "r-mac", targets: ["mac"] });
  assert.equal(macClaim.length, 1);
  assert.equal(macClaim[0].agentSessionId, "ase-mig-1");
});

test("Edge Worker 3-layer anti-loop guards: drops automated actors, breaks 6-dispatch/10m loops, and sanitizes outgoing mentions", async () => {
  const db = createSqliteD1Binding();
  let nowMs = 1_760_000_000_000;
  const nowFn = () => nowMs;
  const env = {
    DB: db,
    PUBLIC_BASE_URL: "https://bridge.example.com",
    LINEAR_CLIENT_ID: "lin-cid",
    LINEAR_CLIENT_SECRET: "lin-csec",
    LINEAR_WEBHOOK_SECRET: "lin-wh-sec",
    RUNNER_SHARED_SECRET: "runner-super-secret",
  };
  const linearActivities = [];
  const fetchMock = async (url, init) => {
    if (String(url) === "https://api.linear.app/graphql") {
      const { query, variables } = JSON.parse(init.body);
      if (query.includes("IssueContext")) {
        return Response.json({
          data: {
            issue: {
              id: variables.id,
              identifier: "ENG-99",
              title: "Anti-loop check",
              labels: { nodes: [] },
            },
          },
        });
      }
      if (query.includes("AgentActivityCreate")) {
        linearActivities.push(variables.input);
        return Response.json({
          data: {
            agentActivityCreate: {
              success: true,
              agentActivity: { id: `act-${linearActivities.length}` },
            },
          },
        });
      }
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const background = [];
  const edgeHandler = createEdgeWorkerHandler({ fetchImpl: fetchMock, nowFn });
  const callEdge = async (urlPath, init = {}) => {
    const res = await edgeHandler(new Request(`https://bridge.example.com${urlPath}`, init), env, {
      waitUntil(p) {
        background.push(p);
      },
    });
    while (background.length > 0) {
      await Promise.all(background.splice(0, background.length));
    }
    return res;
  };

  // Seed Linear OAuth token
  await callEdge("/api/runner/bootstrap", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer runner-super-secret",
    },
    body: JSON.stringify({
      token: {
        accessToken: "lin-tok",
        refreshToken: "lin-ref",
        expiresAt: nowMs + 3_600_000,
        authMode: "oauth",
      },
    }),
  });

  // Layer 1: Non-human/app actor webhook is ignored without enqueueing
  const botPayload = {
    type: "AgentSessionEvent",
    action: "created",
    webhookTimestamp: nowMs - 1_000,
    agentSession: {
      id: "ase-bot-1",
      creator: { id: "bot-1", app: true, email: "codex@oauthapp.linear.app", name: "Codex" },
      issue: { id: "iss-99", identifier: "ENG-99", title: "Anti-loop check" },
    },
  };
  const botRaw = Buffer.from(JSON.stringify(botPayload), "utf8");
  const botRes = await callEdge("/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "del-bot-1",
      "Linear-Signature": signLinear("lin-wh-sec", botRaw),
    },
    body: botRaw,
  });
  assert.equal(botRes.status, 200);
  assert.deepEqual(await botRes.json(), {
    ok: true,
    accepted: false,
    ignored: "non_human_actor",
  });
  const store = new D1BridgeStore(db, { nowFn });
  assert.equal(await store.countPendingJobs(), 0);

  // Layer 2: 6 human dispatches on ENG-99 pass, 7th within 10m trips circuit breaker
  for (let i = 1; i <= 7; i++) {
    nowMs += 1_000;
    const p = {
      type: "AgentSessionEvent",
      action: "created",
      webhookTimestamp: nowMs,
      agentSession: {
        id: `ase-loop-${i}`,
        creator: { id: "human-1", name: "Alice", app: false },
        issue: { id: "iss-99", identifier: "ENG-99", title: "Anti-loop check" },
      },
    };
    const raw = Buffer.from(JSON.stringify(p), "utf8");
    const r = await callEdge("/webhooks/linear", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Linear-Delivery": `del-loop-${i}`,
        "Linear-Signature": signLinear("lin-wh-sec", raw),
      },
      body: raw,
    });
    assert.equal(r.status, 200);
  }
  assert.equal(await store.countPendingJobs(), 6);
  const breakerAct = linearActivities.find((a) =>
    a.content?.body?.includes("Anti-loop circuit breaker tripped")
  );
  assert.ok(breakerAct, "expected circuit breaker warning activity");
  assert.match(breakerAct.content.body, /reached 6 dispatches/);

  // Layer 3: Outgoing activity mentions are sanitized before hitting Linear GraphQL
  const actRes = await callEdge("/api/runner/sessions/ase-loop-1/activity", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer runner-super-secret",
    },
    body: JSON.stringify({
      activity: {
        content: {
          type: "response",
          body: "Done. Ping [Bot](https://linear.app/acme-workspace/profiles/bot) next.",
        },
      },
    }),
  });
  assert.equal(actRes.status, 200);
  const lastAct = linearActivities.at(-1);
  assert.ok(!lastAct.content.body.includes("linear.app/acme-workspace/profiles/bot"));
  assert.ok(lastAct.content.body.includes("`@bot`"));
});

test("Edge Worker multi-app /apps/mac isolation, /health apps.{cloud,mac}, and follow-up getIssueContext refresh", async () => {
  const db = createSqliteD1Binding();
  let nowMs = 1_760_000_000_000;
  const nowFn = () => nowMs;
  const env = {
    DB: db,
    PUBLIC_BASE_URL: "https://bridge.example.com",
    LINEAR_CLIENT_ID: "cloud-cid",
    LINEAR_CLIENT_SECRET: "cloud-csec",
    LINEAR_WEBHOOK_SECRET: "cloud-wh-sec",
    MAC_LINEAR_CLIENT_ID: "mac-cid",
    MAC_LINEAR_CLIENT_SECRET: "mac-csec",
    MAC_LINEAR_WEBHOOK_SECRET: "mac-wh-sec",
    RUNNER_SHARED_SECRET: "runner-super-secret",
  };

  let labelSeq = 0;
  const issueContextCalls = [];
  const fetchMock = async (url, init) => {
    if (String(url) === "https://api.linear.app/graphql") {
      const { query, variables } = JSON.parse(init.body);
      if (query.includes("IssueContext")) {
        issueContextCalls.push({ auth: init.headers.Authorization, id: variables.id });
        labelSeq += 1;
        const labelNodes =
          labelSeq === 1
            ? [{ id: "l1", name: "sample-app" }, { id: "l2", name: "model:neon" }]
            : [{ id: "l1", name: "sample-app" }, { id: "l3", name: "model:opus" }, { id: "l4", name: "effort:high" }];
        return Response.json({
          data: {
            issue: {
              id: variables.id,
              identifier: "ENG-6",
              title: "Mac task",
              labels: { nodes: labelNodes },
            },
          },
        });
      }
      if (query.includes("AgentActivityCreate")) {
        return Response.json({
          data: { agentActivityCreate: { success: true, agentActivity: { id: "act-mac-1" } } },
        });
      }
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const background = [];
  const edgeHandler = createEdgeWorkerHandler({ fetchImpl: fetchMock, nowFn });
  const callEdge = async (urlPath, init = {}) => {
    const res = await edgeHandler(new Request(`https://bridge.example.com${urlPath}`, init), env, {
      waitUntil(p) {
        background.push(p);
      },
    });
    while (background.length > 0) {
      await Promise.all(background.splice(0, background.length));
    }
    return res;
  };

  // Seed separate cloud and mac tokens
  await callEdge("/api/runner/bootstrap", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer runner-super-secret" },
    body: JSON.stringify({
      target: "cloud",
      token: { accessToken: "cloud-tok", refreshToken: "r1", expiresAt: nowMs + 3_600_000, authMode: "oauth" },
    }),
  });
  await callEdge("/api/runner/bootstrap", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer runner-super-secret" },
    body: JSON.stringify({
      target: "mac",
      token: { accessToken: "mac-tok", refreshToken: "r2", expiresAt: nowMs + 3_600_000, authMode: "oauth" },
    }),
  });

  // 1) Initial webhook sent to /apps/mac/webhooks/linear
  const createdRaw = Buffer.from(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "created",
      webhookTimestamp: nowMs,
      agentSession: {
        id: "ase-mac-1",
        creator: { id: "h1", name: "Alice", app: false },
        issue: { id: "iss-eng-6", identifier: "ENG-6", title: "Mac task" },
      },
    }),
    "utf8"
  );
  const macWhRes = await callEdge("/apps/mac/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "del-mac-1",
      "Linear-Signature": signLinear("mac-wh-sec", createdRaw),
    },
    body: createdRaw,
  });
  assert.equal(macWhRes.status, 200);
  assert.deepEqual(await macWhRes.json(), { ok: true, accepted: true });

  // Cloud runner poll gets 0 jobs AND marks cloud runnerOnline=true
  const cloudPoll = await (
    await callEdge("/api/runner/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer runner-super-secret" },
      body: JSON.stringify({ runnerId: "cloud-runner-1", targets: ["cloud"], waitMs: 0 }),
    })
  ).json();
  assert.equal(cloudPoll.jobs.length, 0);

  const healthBeforeMacPoll = await (await callEdge("/health")).json();
  assert.equal(healthBeforeMacPoll.apps.cloud.hasToken, true);
  assert.equal(healthBeforeMacPoll.apps.cloud.pendingJobsCount, 0);
  assert.equal(healthBeforeMacPoll.apps.cloud.runnerOnline, true);
  assert.equal(healthBeforeMacPoll.apps.mac.hasToken, true);
  assert.equal(healthBeforeMacPoll.apps.mac.pendingJobsCount, 1);
  assert.equal(healthBeforeMacPoll.apps.mac.runnerOnline, false);

  // Mac runner poll claims the mac job and marks mac runnerOnline=true
  const macPoll = await (
    await callEdge("/api/runner/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer runner-super-secret" },
      body: JSON.stringify({ runnerId: "macbook", targets: ["mac"], waitMs: 0 }),
    })
  ).json();
  assert.equal(macPoll.jobs.length, 1);
  assert.equal(macPoll.jobs[0].agentSessionId, "ase-mac-1");

  const healthAfterMacPoll = await (await callEdge("/health")).json();
  assert.equal(healthAfterMacPoll.apps.mac.runnerOnline, true);
  assert.equal(healthAfterMacPoll.apps.mac.pendingJobsCount, 1);

  // Complete initial mac job with conversationId so follow-up enters isFollowUp=true
  await callEdge(`/api/runner/jobs/${macPoll.jobs[0].id}/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer runner-super-secret" },
    body: JSON.stringify({
      status: "completed",
      agentSessionId: "ase-mac-1",
      sessionPatch: { execution: "local-cli", agyConversationId: "conv-mac-1", status: "complete" },
    }),
  });

  const healthAfterMacComplete = await (await callEdge("/health")).json();
  assert.equal(healthAfterMacComplete.apps.mac.pendingJobsCount, 0);

  // 2) Follow-up prompted webhook must STILL fetch fresh getIssueContext labels!
  nowMs += 2_000;
  const followRaw = Buffer.from(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "prompted",
      webhookTimestamp: nowMs,
      agentSession: {
        id: "ase-mac-1",
        creator: { id: "h1", name: "Alice", app: false },
        issue: { id: "iss-eng-6", identifier: "ENG-6", title: "Mac task" },
      },
      agentActivity: { content: { type: "prompt", body: "Continue with new label" } },
    }),
    "utf8"
  );
  const followWh = await callEdge("/apps/mac/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "del-mac-2",
      "Linear-Signature": signLinear("mac-wh-sec", followRaw),
    },
    body: followRaw,
  });
  assert.equal(followWh.status, 200);
  assert.equal(issueContextCalls.length, 2);
  assert.equal(issueContextCalls[1].auth, "Bearer mac-tok");

  const followPoll = await (
    await callEdge("/api/runner/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer runner-super-secret" },
      body: JSON.stringify({ runnerId: "macbook", targets: ["mac"], waitMs: 0 }),
    })
  ).json();
  assert.equal(followPoll.jobs.length, 1);
  assert.deepEqual(
    followPoll.jobs[0].payload.issueContext.labels.nodes.map((n) => n.name),
    ["sample-app", "model:opus", "effort:high"]
  );
});

test("Edge worker isolates hydrateActiveSessions by runner targets and skips local-cli auto-resume on GitHub feedback", async () => {
  const db = createSqliteD1Binding();
  const nowMs = 1_760_000_000_000;
  const store = new D1BridgeStore(db, { nowFn: () => nowMs });
  const env = {
    DB: db,
    PUBLIC_BASE_URL: "https://bridge.example.com",
    LINEAR_CLIENT_ID: "cid",
    LINEAR_CLIENT_SECRET: "csec",
    LINEAR_WEBHOOK_SECRET: "lin-sec",
    GITHUB_WEBHOOK_SECRET: "gh-sec",
    RUNNER_SHARED_SECRET: "runner-sec",
  };

  await store.upsertSession("sess-cloud-remote", {
    target: "cloud",
    appKey: "cloud",
    execution: "remote",
    agyConversationId: "conv-cloud-1",
    status: "active",
  });
  await store.upsertSession("sess-mac-remote", {
    target: "mac",
    appKey: "mac",
    execution: "remote",
    agyConversationId: "conv-mac-rem-1",
    lastMirroredTextHash: "hash-mac-rem-1",
    prRepo: "octocat-demo/sample-app",
    prNumber: 12,
    status: "active",
  });
  await store.upsertSession("sess-mac-local-cli", {
    target: "mac",
    appKey: "mac",
    execution: "local-cli",
    agyConversationId: "conv-mac-cli-1",
    prRepo: "octocat-demo/sample-app",
    prNumber: 15,
    status: "active",
  });

  const handler = createEdgeWorkerHandler({ nowFn: () => nowMs });
  const pollAs = async (targets, runnerId) => {
    const res = await handler(
      new Request("https://bridge.example.com/api/runner/poll", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer runner-sec",
        },
        body: JSON.stringify({
          runnerId,
          targets,
          hydrateActiveSessions: true,
        }),
      }),
      env
    );
    return res.json();
  };

  const cloudRes = await pollAs(["cloud"], "r-cloud");
  assert.deepEqual(
    cloudRes.activeSessions.map((s) => s.linearSessionId),
    ["sess-cloud-remote"]
  );

  const macRes = await pollAs(["mac"], "r-mac");
  assert.deepEqual(
    macRes.activeSessions.map((s) => s.linearSessionId),
    ["sess-mac-remote"]
  );
  assert.equal(macRes.activeSessions[0].lastMirroredTextHash, "hash-mac-rem-1");

  // GitHub review webhook on local-cli session must NOT enqueue cloud github_feedback resume
  const ghReviewPayload = Buffer.from(
    JSON.stringify({
      action: "submitted",
      repository: { full_name: "octocat-demo/sample-app" },
      pull_request: {
        number: 15,
        html_url: "https://github.com/octocat-demo/sample-app/pull/15",
        head: { ref: "eng-15-fix" },
      },
      review: {
        id: 501,
        state: "changes_requested",
        body: "Please add tests",
        user: { login: "reviewer1", type: "User" },
        html_url: "https://github.com/octocat-demo/sample-app/pull/15#pullrequestreview-501",
      },
    }),
    "utf8"
  );
  const ghRes = await handler(
    new Request("https://bridge.example.com/webhooks/github", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": "pull_request_review",
        "X-GitHub-Delivery": "gh-del-local-15",
        "X-Hub-Signature-256": signGitHub("gh-sec", ghReviewPayload),
      },
      body: ghReviewPayload,
    }),
    env
  );
  assert.equal(ghRes.status, 200);
  const macJobsAfterGh = await pollAs(["mac"], "r-mac");
  assert.equal(macJobsAfterGh.jobs.length, 0);
});

test("POST /api/runner/sessions/:id/activity preserves active status in D1 when Linear activity creation fails", async () => {
  const db = createSqliteD1Binding();
  const nowMs = 1_760_500_000_000;
  const env = {
    DB: db,
    PUBLIC_BASE_URL: "https://bridge.example.com",
    LINEAR_CLIENT_ID: "cid",
    LINEAR_CLIENT_SECRET: "csec",
    LINEAR_WEBHOOK_SECRET: "whsec",
    GITHUB_WEBHOOK_SECRET: "ghsec",
    RUNNER_SHARED_SECRET: "runner-sec",
  };
  const store = new D1BridgeStore(db, { nowFn: () => nowMs });
  await ensureEdgeSchema(db);
  await db
    .prepare("INSERT OR REPLACE INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?)")
    .bind(
      "linear_oauth_token",
      JSON.stringify({
        accessToken: "lin-tok",
        refreshToken: "lin-ref",
        expiresAt: nowMs + 3_600_000,
        authMode: "oauth",
      }),
      nowMs
    )
    .run();
  await store.upsertSession("sess-atomic-1", {
    appKey: "cloud",
    target: "cloud",
    agyConversationId: "conv-atomic-1",
    status: "active",
  });

  const handler = createEdgeWorkerHandler({
    nowFn: () => nowMs,
    fetchImpl: async (url) => {
      if (String(url) === "https://api.linear.app/graphql") {
        return new Response("Linear upstream 500", { status: 500 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
  });

  const res = await handler(
    new Request("https://bridge.example.com/api/runner/sessions/sess-atomic-1/activity", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer runner-sec",
      },
      body: JSON.stringify({
        activity: {
          content: { type: "response", body: "Final answer" },
          ephemeral: false,
        },
        sessionPatch: {
          status: "complete",
          lastActivityType: "response",
        },
      }),
    }),
    env
  );

  assert.equal(res.status, 500);
  const after = await store.getSession("sess-atomic-1");
  assert.equal(after?.status, "active");
});

test("Mid-turn follow-up failure preserves active session in D1, restarts Watcher, and allows in-progress callback to complete (YHU-8 regression)", async () => {
  const db = createSqliteD1Binding();
  const nowMs = 1_760_600_000_000;
  const env = {
    DB: db,
    PUBLIC_BASE_URL: "https://bridge.example.com",
    LINEAR_CLIENT_ID: "cid",
    LINEAR_CLIENT_SECRET: "csec",
    LINEAR_WEBHOOK_SECRET: "lin-wh-sec",
    GITHUB_WEBHOOK_SECRET: "gh-wh-sec",
    RUNNER_SHARED_SECRET: "runner-sec",
  };
  const linearActivities = [];
  const linearFetchMock = async (url, init) => {
    const u = String(url);
    if (u === "https://api.linear.app/graphql") {
      const { query, variables } = JSON.parse(init.body);
      if (query.includes("IssueContext")) {
        return Response.json({
          data: {
            issue: {
              id: "iss-yhu-8",
              identifier: "YHU-8",
              title: "Amount calculation fix",
              url: "https://linear.app/acme/issue/YHU-8",
              branchName: "antigravity/yhu-8",
              team: { id: "t-1", key: "YHU", name: "Yubai" },
              project: { id: "p-1", name: "yubai", slugId: "yubai" },
              labels: { nodes: [] },
              state: { name: "In Progress", type: "started" },
            },
          },
        });
      }
      if (query.includes("AgentActivityCreate")) {
        linearActivities.push(variables.input);
        return Response.json({
          data: {
            agentActivityCreate: {
              success: true,
              agentActivity: { id: `act-${linearActivities.length}` },
            },
          },
        });
      }
      if (query.includes("AgentSessionUpdate")) {
        return Response.json({
          data: { agentSessionUpdate: { success: true, agentSession: { id: variables.id } } },
        });
      }
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const store = new D1BridgeStore(db, { nowFn: () => nowMs });
  await ensureEdgeSchema(db);
  await db
    .prepare("INSERT OR REPLACE INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?)")
    .bind(
      "linear_oauth_token",
      JSON.stringify({
        accessToken: "lin-tok",
        refreshToken: "lin-ref",
        expiresAt: nowMs + 3_600_000,
        authMode: "oauth",
      }),
      nowMs
    )
    .run();

  await store.upsertSession("ase-active-turn", {
    appKey: "cloud",
    target: "cloud",
    issueId: "iss-yhu-8",
    issueIdentifier: "YHU-8",
    projectKey: "yubai",
    execution: "remote",
    agyConversationId: "conv-yhu-8",
    lastMirroredTextHash: "hash-turn-14",
    status: "active",
  });

  const handler = createEdgeWorkerHandler({ fetchImpl: linearFetchMock, nowFn: () => nowMs });
  const callEdge = async (reqPath, init = {}) =>
    handler(new Request(`https://bridge.example.com${reqPath}`, init), env);

  // 1) Mid-turn Linear follow-up arrives while Turn 15 is still active
  const followUpBody = Buffer.from(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "prompted",
      webhookTimestamp: nowMs - 1_000,
      agentSession: {
        id: "ase-active-turn",
        status: "active",
        issue: { id: "iss-yhu-8", identifier: "YHU-8", title: "Amount calculation fix" },
      },
      agentActivity: {
        content: { type: "prompt", body: "Also keep the bottom tab bar hidden during search" },
      },
    }),
    "utf8"
  );
  const whRes = await callEdge("/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "del-mid-turn-1",
      "Linear-Signature": signLinear("lin-wh-sec", followUpBody),
    },
    body: followUpBody,
  });
  assert.equal(whRes.status, 200);

  // D1 MUST stay active (not queued_followup) so existing watchers are not killed on poll
  const sessionAfterQueue = await store.getSession("ase-active-turn");
  assert.equal(sessionAfterQueue?.status, "active");

  // 2) EdgeRunner polls and fails to inject the follow-up into PTY
  const watcherStarts = [];
  const watcherStops = [];
  const activeWatchers = new Map([["ase-active-turn", {}]]);
  const runner = new EdgeRunner({
    config: {
      edge: {
        baseUrl: "https://bridge.example.com",
        runnerSecret: "runner-sec",
        runnerId: "racknerd-runner",
        pollIntervalMs: 1000,
      },
      router: { mode: "rules" },
      launcher: { remoteMode: "accept-edits", agyBin: "agy", maxConcurrentLaunches: 2 },
      workflow: { enabled: false },
      paths: {},
      projectsConfig: { defaultRemoteProject: "", defaultMode: "accept-edits", projects: [] },
    },
    launcher: {
      async resume() {
        throw new Error(
          "Prompt was injected into PTY but Sending user message was not observed in log"
        );
      },
    },
    watcher: {
      active: activeWatchers,
      activeCount: () => activeWatchers.size,
      start(opts) {
        watcherStarts.push(opts);
        activeWatchers.set(opts.agentSessionId, opts);
        return true;
      },
      stop(sid) {
        watcherStops.push(sid);
        activeWatchers.delete(sid);
      },
      stopAll() {
        activeWatchers.clear();
      },
    },
    fetchImpl: (url, init) => callEdge(new URL(String(url)).pathname, init),
    logger: { log() {}, info() {}, warn() {}, error() {} },
  });

  const claimed = await runner.pollOnce({ waitForJobs: true });
  assert.equal(claimed, 1);

  // Session MUST remain active in D1, Linear gets a warning thought (NOT error), and Watcher is restarted!
  const sessionAfterFail = await store.getSession("ase-active-turn");
  assert.equal(sessionAfterFail?.status, "active");
  assert.match(sessionAfterFail?.lastError || "", /Sending user message was not observed/);

  const lastAct = linearActivities.at(-1);
  assert.equal(lastAct.content.type, "thought");
  assert.match(lastAct.content.body, /Could not deliver follow-up while the previous turn is still active/);

  assert.equal(watcherStops.length, 1);
  assert.equal(watcherStarts.length, 1);
  assert.equal(watcherStarts[0].agentSessionId, "ase-active-turn");
  assert.equal(watcherStarts[0].conversationId, "conv-yhu-8");
  assert.equal(watcherStarts[0].isResume, true);
  assert.equal(watcherStarts[0].previousTextHash, "hash-turn-14");
  assert.equal(watcherStarts[0].promptAnchor, undefined);

  // 3) In-progress Turn 15 finishes and sends its Callback -> accepted with 200 OK (not 409!)
  const cbTok = createSessionCallbackToken({
    agentSessionId: "ase-active-turn",
    secret: "lin-wh-sec",
  });
  const cbRes = await callEdge("/api/sessions/ase-active-turn/activity", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cbTok}`,
    },
    body: JSON.stringify({ type: "response", body: "Turn 15 finished cleanly with all tests green." }),
  });
  assert.equal(cbRes.status, 200);
  const finalSession = await store.getSession("ase-active-turn");
  assert.equal(finalSession?.status, "complete");
  assert.equal(finalSession?.lastActivityType, "response");

  // 4) Non-active follow-up failure (from complete -> queued_followup) still marks error normally
  const followUpAfterComplete = Buffer.from(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "prompted",
      webhookTimestamp: nowMs - 500,
      agentSession: {
        id: "ase-active-turn",
        status: "complete",
        issue: { id: "iss-yhu-8", identifier: "YHU-8", title: "Amount calculation fix" },
      },
      agentActivity: {
        content: { type: "prompt", body: "Follow-up after complete" },
      },
    }),
    "utf8"
  );
  const whRes2 = await callEdge("/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "del-after-complete-1",
      "Linear-Signature": signLinear("lin-wh-sec", followUpAfterComplete),
    },
    body: followUpAfterComplete,
  });
  assert.equal(whRes2.status, 200);
  assert.equal((await store.getSession("ase-active-turn"))?.status, "queued_followup");

  const watcherStartsBefore = watcherStarts.length;
  await runner.pollOnce({ waitForJobs: true });
  assert.equal((await store.getSession("ase-active-turn"))?.status, "error");
  assert.equal(linearActivities.at(-1).content.type, "error");
  assert.equal(watcherStarts.length, watcherStartsBefore);
});

test("Edge /api/runner/jobs/:id/complete preserves active status and downgrades error activity when job has preserveActiveOnFailure", async () => {
  const db = createSqliteD1Binding();
  const nowMs = 1_760_700_000_000;
  const env = {
    DB: db,
    PUBLIC_BASE_URL: "https://bridge.example.com",
    LINEAR_CLIENT_ID: "cid",
    LINEAR_CLIENT_SECRET: "csec",
    LINEAR_WEBHOOK_SECRET: "lin-wh-sec",
    GITHUB_WEBHOOK_SECRET: "gh-wh-sec",
    RUNNER_SHARED_SECRET: "runner-sec",
  };
  const linearActivities = [];
  const handler = createEdgeWorkerHandler({
    nowFn: () => nowMs,
    fetchImpl: async (url, init) => {
      if (String(url) === "https://api.linear.app/graphql") {
        const { variables } = JSON.parse(init.body);
        linearActivities.push(variables.input);
        return Response.json({
          data: { agentActivityCreate: { success: true, agentActivity: { id: "act-guard" } } },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
  });
  const store = new D1BridgeStore(db, { nowFn: () => nowMs });
  await ensureEdgeSchema(db);
  await db
    .prepare("INSERT OR REPLACE INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?)")
    .bind(
      "linear_oauth_token",
      JSON.stringify({
        accessToken: "lin-tok",
        refreshToken: "lin-ref",
        expiresAt: nowMs + 3_600_000,
        authMode: "oauth",
      }),
      nowMs
    )
    .run();
  await store.upsertSession("ase-guard-1", {
    appKey: "cloud",
    target: "cloud",
    agyConversationId: "conv-guard-1",
    status: "active",
  });
  const job = await store.enqueueJob({
    agentSessionId: "ase-guard-1",
    kind: "dispatch_linear",
    target: "cloud",
    payload: { preserveActiveOnFailure: true },
  });

  // Simulate an older runner posting status: "error" + linearActivity type: "error"
  const res = await handler(
    new Request(`https://bridge.example.com/api/runner/jobs/${job.id}/complete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer runner-sec",
      },
      body: JSON.stringify({
        status: "failed",
        agentSessionId: "ase-guard-1",
        lastError: "Transient injection error",
        sessionPatch: { status: "error", lastError: "Transient injection error" },
        linearActivity: {
          content: { type: "error", body: "❌ Runner execution failed: Transient injection error" },
        },
      }),
    }),
    env
  );
  assert.equal(res.status, 200);
  assert.equal((await store.getSession("ase-guard-1"))?.status, "active");
  assert.equal(linearActivities.length, 1);
  assert.equal(linearActivities[0].content.type, "thought");
});

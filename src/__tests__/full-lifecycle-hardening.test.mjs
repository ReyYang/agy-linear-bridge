import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import EventEmitter from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ensureProjectProvisioned } from "../auto-provision.mjs";
import { loadConfig, loadProjectsConfig } from "../config.mjs";
import {
  D1BridgeStore,
  D1OAuthStateStore,
  D1TokenStore,
  ensureEdgeSchema,
} from "../edge/d1-store.mjs";
import { createEdgeWorkerHandler } from "../edge/worker.mjs";
import { LinearTokenManager } from "../linear-auth.mjs";
import { HindsightMemoryClient, sanitizeBankId } from "../memory.mjs";
import {
  normalizeModelSpec,
  parseModelDirective,
  resolveModelSelection,
} from "../model-selection.mjs";
import { routeIssue } from "../router.mjs";
import { EdgeRunner } from "../runner.mjs";
import { KeyedQueue } from "../store.mjs";
import { RemoteStreamWatcher } from "../watcher.mjs";
import { createSessionCallbackToken } from "../webhook.mjs";
import { parseWorkflowDocument, WorkflowLoader } from "../workflow.mjs";
import {
  evaluateHealth,
  probeHindsightUi,
  runOpsHealthCollector,
} from "../../scripts/ops_health_snapshot.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const WATCH_SCRIPT = path.join(REPO_ROOT, "scripts", "watch_remote_agent.py");
const LAUNCH_SCRIPT = path.join(REPO_ROOT, "scripts", "launch_remote_agent.py");
const PROVISION_SCRIPT = path.join(REPO_ROOT, "scripts", "provision_remote_projects.py");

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
      return colName ? (row[colName] ?? null) : row;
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

function createFakeEdgeFetchHarness() {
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
    RUNNER_SHARED_SECRET: "runner-secret",
  };
  const linearActivities = [];
  const linearSessionUpdates = [];

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u === "https://api.linear.app/graphql") {
      const body = JSON.parse(String(init.body || "{}"));
      const query = String(body.query || "");
      if (query.includes("agentActivityCreate")) {
        linearActivities.push(body.variables.input);
        return Response.json({
          data: {
            agentActivityCreate: {
              success: true,
              agentActivity: { id: `act-${linearActivities.length}` },
            },
          },
        });
      }
      if (query.includes("agentSessionUpdate")) {
        linearSessionUpdates.push(body.variables);
        return Response.json({
          data: { agentSessionUpdate: { success: true } },
        });
      }
      if (query.includes("issue(id:")) {
        return Response.json({
          data: {
            issue: {
              id: body.variables.id,
              identifier: "YHU-8",
              title: "Hardening test issue",
              description: "desc",
              branchName: "antigravity/yhu-8",
              state: { id: "st-1", name: "Todo", type: "unstarted" },
              team: {
                id: "team-1",
                key: "YHU",
                states: {
                  nodes: [
                    { id: "st-1", name: "Todo", type: "unstarted" },
                    { id: "st-2", name: "In Progress", type: "started" },
                    { id: "st-3", name: "In Review", type: "started" },
                  ],
                },
              },
              project: { id: "proj-1", name: "yubai", slugId: "yubai" },
              labels: { nodes: [] },
            },
          },
        });
      }
      return Response.json({ data: {} });
    }
    throw new Error(`Unexpected external fetch: ${u}`);
  };

  const handler = createEdgeWorkerHandler({ fetchImpl, nowFn });

  async function seedToken() {
    await ensureEdgeSchema(db);
    const tokenStore = new D1TokenStore(db, nowFn);
    await tokenStore.save({
      accessToken: "lin-access-tok",
      refreshToken: "lin-refresh-tok",
      expiresAt: nowMs + 3_600_000,
    });
  }

  async function callWorker(reqPath, { method = "GET", headers = {}, body = undefined } = {}) {
    const waitPromises = [];
    const req = new Request(`https://bridge.example.com${reqPath}`, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    const res = await handler(req, env, {
      waitUntil(p) {
        waitPromises.push(Promise.resolve(p));
      },
    });
    await Promise.all(waitPromises);
    return res;
  }

  return {
    db,
    env,
    nowFn,
    advanceTime: (ms) => {
      nowMs += ms;
    },
    linearActivities,
    linearSessionUpdates,
    seedToken,
    callWorker,
  };
}

test("Edge Worker blocks ALL late watcher activity types (action/thought/response) with 409 after terminal callback, preventing Linear Stop-square resurrection", async () => {
  const h = createFakeEdgeFetchHarness();
  await h.seedToken();
  const store = new D1BridgeStore(h.db, h.nowFn);

  await store.upsertSession("sess-yhu8", {
    issueId: "iss-8",
    issueIdentifier: "YHU-8",
    agyConversationId: "conv-yhu8",
    status: "active",
    turnSeq: 1,
  });

  // 1) Direct callback completes Turn 1
  const tokTurn1 = createSessionCallbackToken({
    agentSessionId: "sess-yhu8",
    secret: "lin-wh-sec",
    turnSeq: 1,
  });
  const cbRes = await h.callWorker("/api/sessions/sess-yhu8/activity", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokTurn1}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      type: "response",
      body: "收尾清理完成 (9553d44)",
    }),
  });
  assert.equal(cbRes.status, 200);
  assert.equal(h.linearActivities.length, 1);
  assert.equal(h.linearActivities[0].content.type, "response");

  // 2) Late Watcher action/thought/response arriving AFTER completion must ALL be blocked with 409
  //    and NEVER call Linear createAgentActivity!
  for (const lateActivity of [
    { type: "action", action: "Ran", parameter: "5 commands (git status)" },
    { type: "thought", body: "Cleaning up temp files" },
    { type: "response", body: "Duplicate idle reply" },
  ]) {
    const res = await h.callWorker("/api/runner/sessions/sess-yhu8/activity", {
      method: "POST",
      headers: {
        Authorization: "Bearer runner-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ activity: lateActivity }),
    });
    assert.equal(
      res.status,
      409,
      `expected 409 for late runner activity type=${lateActivity.type}`
    );
    const json = await res.json();
    assert.equal(json.terminal, true);
  }
  assert.equal(
    h.linearActivities.length,
    1,
    "Linear must not receive any late activity after session completion"
  );

  // 3) awaiting_clarification also blocks runner action/thought/response with 409
  await store.upsertSession("sess-elicit", {
    issueId: "iss-9",
    issueIdentifier: "YHU-9",
    status: "awaiting_clarification",
    turnSeq: 1,
  });
  const elicitActionRes = await h.callWorker("/api/runner/sessions/sess-elicit/activity", {
    method: "POST",
    headers: {
      Authorization: "Bearer runner-secret",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      activity: { type: "action", action: "Ran", parameter: "ls" },
    }),
  });
  assert.equal(elicitActionRes.status, 409);

  // Direct callback thought/action is also blocked on awaiting_clarification
  const tokElicit = createSessionCallbackToken({
    agentSessionId: "sess-elicit",
    secret: "lin-wh-sec",
    turnSeq: 1,
  });
  const directThoughtRes = await h.callWorker("/api/sessions/sess-elicit/activity", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokElicit}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ type: "thought", body: "late thought" }),
  });
  assert.equal(directThoughtRes.status, 409);
});

test("Edge Worker multi-turn turnSeq isolates stale Turn-1 callbacks, allows Turn-2 completion, cancels stale stop_session, and enqueues Turn-1 local stop_session without conversationId", async () => {
  const h = createFakeEdgeFetchHarness();
  await h.seedToken();
  const store = new D1BridgeStore(h.db, h.nowFn);

  // 1) Turn 1 webhook arrives
  const sendLinearWebhook = async (payload) => {
    const raw = JSON.stringify({
      ...payload,
      webhookTimestamp: h.nowFn(),
    });
    return h.callWorker("/webhooks/linear", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Linear-Signature": signLinear("lin-wh-sec", raw),
        "Linear-Delivery": `del-${crypto.randomUUID()}`,
      },
      body: raw,
    });
  };

  let res = await sendLinearWebhook({
    type: "AgentSessionEvent",
    action: "created",
    agentSession: { id: "sess-mt-1", issue: { id: "iss-8", identifier: "YHU-8" } },
    comment: { body: "Turn 1 task" },
  });
  assert.equal(res.status, 200);
  let sess = await store.getSession("sess-mt-1");
  assert.equal(sess.turnSeq, 1);

  // 2) Turn 1 stop signal works even when agyConversationId is null (Turn 1 local-cli)
  res = await sendLinearWebhook({
    type: "AgentSessionEvent",
    action: "prompted",
    agentSession: { id: "sess-mt-1", issue: { id: "iss-8", identifier: "YHU-8" } },
    agentActivity: { signal: "stop" },
  });
  assert.equal(res.status, 200);
  let pendingStops = await h.db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM runner_jobs WHERE agent_session_id = ? AND kind = 'stop_session' AND status = 'pending'"
    )
    .bind("sess-mt-1")
    .first("cnt");
  assert.equal(Number(pendingStops), 1);

  // 3) Turn 2 follow-up arrives: increments turnSeq to 2 AND cancels stale pending stop_session!
  res = await sendLinearWebhook({
    type: "AgentSessionEvent",
    action: "prompted",
    agentSession: { id: "sess-mt-1", issue: { id: "iss-8", identifier: "YHU-8" } },
    agentActivity: { content: { type: "prompt", body: "Turn 2 follow-up" } },
  });
  assert.equal(res.status, 200);
  sess = await store.getSession("sess-mt-1");
  assert.equal(sess.turnSeq, 2);
  pendingStops = await h.db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM runner_jobs WHERE agent_session_id = ? AND kind = 'stop_session' AND status = 'pending'"
    )
    .bind("sess-mt-1")
    .first("cnt");
  assert.equal(Number(pendingStops), 0, "non-stop follow-up must cancel stale pending stop_session");

  // 4) Stale Turn-1 callback token is rejected with 409 staleTurn and does NOT close Turn 2
  const staleTok1 = createSessionCallbackToken({
    agentSessionId: "sess-mt-1",
    secret: "lin-wh-sec",
    turnSeq: 1,
  });
  const staleCb = await h.callWorker("/api/sessions/sess-mt-1/activity", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${staleTok1}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ type: "response", body: "Late Turn 1 reply" }),
  });
  assert.equal(staleCb.status, 409);
  const staleJson = await staleCb.json();
  assert.equal(staleJson.staleTurn, true);

  // 5) Turn-2 callback token SUCCEEDS even if Turn 1 had previously set terminalTurnSeq = 1
  await store.upsertSession("sess-mt-1", { terminalTurnSeq: 1, status: "active" });
  const tok2 = createSessionCallbackToken({
    agentSessionId: "sess-mt-1",
    secret: "lin-wh-sec",
    turnSeq: 2,
  });
  const cb2 = await h.callWorker("/api/sessions/sess-mt-1/activity", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tok2}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ type: "response", body: "Fresh Turn 2 reply" }),
  });
  assert.equal(cb2.status, 200);
  sess = await store.getSession("sess-mt-1");
  assert.equal(sess.status, "complete");
  assert.equal(sess.terminalTurnSeq, 2);
});

test("D1 atomic upsertSession, job claiming/fencing/dead-letter, OAuth state consume, and token CAS/coalescing", async () => {
  const db = createSqliteD1Binding();
  let nowMs = 1_760_000_000_000;
  const nowFn = () => nowMs;
  await ensureEdgeSchema(db);
  const store = new D1BridgeStore(db, nowFn);

  // 1) Concurrent upsertSession preserves disjoint column & extra_json patches
  await store.upsertSession("sess-race", { issueIdentifier: "YHU-1", status: "active" });
  await Promise.all([
    store.upsertSession("sess-race", {
      prUrl: "https://github.com/ReyYang/yubai/pull/159",
      prNumber: 159,
      prRepo: "ReyYang/yubai",
    }),
    store.upsertSession("sess-race", {
      status: "complete",
      completionSource: "callback",
      terminalTurnSeq: 1,
    }),
  ]);
  const merged = await store.getSession("sess-race");
  assert.equal(merged.prUrl, "https://github.com/ReyYang/yubai/pull/159");
  assert.equal(merged.prNumber, 159);
  assert.equal(merged.status, "complete");
  assert.equal(merged.completionSource, "callback");
  assert.equal(merged.terminalTurnSeq, 1);

  // 2) claimJobs prioritizes stop_session, enforces single-session exclusion, and fences completeJob
  const jDispatch = await store.enqueueJob({
    agentSessionId: "sess-q1",
    kind: "linear_dispatch",
    payload: { a: 1 },
  });
  const jStop = await store.enqueueJob({
    agentSessionId: "sess-q2",
    kind: "stop_session",
    payload: { b: 2 },
  });
  const jDispatchSame = await store.enqueueJob({
    agentSessionId: "sess-q1",
    kind: "github_feedback",
    payload: { c: 3 },
  });
  const claimed = await store.claimJobs({ runnerId: "r-1", maxJobs: 5 });
  assert.equal(claimed.length, 2, "must exclude second job on already-claimed sess-q1");
  assert.equal(claimed[0].id, jStop.id, "stop_session must be claimed first");
  assert.equal(claimed[1].id, jDispatch.id);

  // Stale runner cannot complete a job owned by r-1
  const wrongRunnerComplete = await store.completeJob(jDispatch.id, {
    status: "completed",
    runnerId: "r-stale",
  });
  assert.equal(wrongRunnerComplete.applied, false);
  const rightRunnerComplete = await store.completeJob(jDispatch.id, {
    status: "completed",
    runnerId: "r-1",
  });
  assert.equal(rightRunnerComplete.applied, true);
  // Now sess-q1's second job can be claimed
  const claimed2 = await store.claimJobs({ runnerId: "r-1", maxJobs: 5 });
  assert.equal(claimed2.length, 1);
  assert.equal(claimed2[0].id, jDispatchSame.id);

  // 3) Single-use atomic OAuth state consume
  const oauthStore = new D1OAuthStateStore(db, nowFn);
  const stateKey = await oauthStore.create({ returnTo: "/ok" });
  const [c1, c2] = await Promise.all([oauthStore.consume(stateKey), oauthStore.consume(stateKey)]);
  assert.equal([c1, c2].filter(Boolean).length, 1);

  // 4) Token CAS prevents stale write from overwriting newer expiresAt, and LinearTokenManager coalesces refreshes
  const tokenStore = new D1TokenStore(db, nowFn);
  await tokenStore.save({ accessToken: "old-tok", refreshToken: "rt-1", expiresAt: nowMs - 1000 });
  await tokenStore.save({ accessToken: "newer-tok", refreshToken: "rt-2", expiresAt: nowMs + 900_000 });
  await tokenStore.save({ accessToken: "stale-tok", refreshToken: "rt-0", expiresAt: nowMs + 100_000 });
  assert.equal((await tokenStore.load()).accessToken, "newer-tok");

  // Coalesce concurrent refreshes
  await tokenStore.save(
    { accessToken: "expiring-tok", refreshToken: "rt-exp", expiresAt: nowMs + 1000 },
    { force: true }
  );
  let refreshHttpCalls = 0;
  const tm = new LinearTokenManager({
    linearConfig: {
      clientId: "cid",
      clientSecret: "csec",
      authMode: "oauth",
    },
    tokenStore,
    nowFn,
    sharedLockKey: "test-coalesce",
    fetchImpl: async () => {
      refreshHttpCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return Response.json({
        access_token: "fresh-tok",
        refresh_token: "rt-fresh",
        expires_in: 3600,
      });
    },
  });
  const [t1, t2] = await Promise.all([tm.getAccessToken(), tm.getAccessToken()]);
  assert.equal(t1, "fresh-tok");
  assert.equal(t2, "fresh-tok");
  assert.equal(refreshHttpCalls, 1);

  // Two distinct LinearTokenManager instances (simulating two separate Worker requests) coordinate via D1 lock
  await tokenStore.save(
    { accessToken: "expiring-tok-2", refreshToken: "rt-exp-2", expiresAt: nowMs + 1000 },
    { force: true }
  );
  let distRefreshCalls = 0;
  const makeRequestTm = () =>
    new LinearTokenManager({
      linearConfig: { clientId: "cid", clientSecret: "csec", authMode: "oauth" },
      tokenStore,
      nowFn,
      fetchImpl: async () => {
        distRefreshCalls += 1;
        await new Promise((r) => setTimeout(r, 30));
        return Response.json({
          access_token: "dist-fresh-tok",
          refresh_token: "rt-dist-fresh",
          expires_in: 3600,
        });
      },
    });
  const [dt1, dt2] = await Promise.all([
    makeRequestTm().getAccessToken(),
    makeRequestTm().getAccessToken(),
  ]);
  assert.equal(dt1, "dist-fresh-tok");
  assert.equal(dt2, "dist-fresh-tok");
  assert.equal(distRefreshCalls, 1);
});

test("KeyedQueue rejection isolation, config localTimeoutSec=0 preservation, and EdgeRunner _reportJobComplete / mirror sync", async () => {
  // 1) KeyedQueue rejection does not cause unhandled rejection or stall subsequent tasks
  const queue = new KeyedQueue();
  await assert.rejects(
    queue.enqueue("k1", async () => {
      throw new Error("boom");
    }),
    /boom/
  );
  const okVal = await queue.enqueue("k1", async () => "recovered");
  assert.equal(okVal, "recovered");

  // 2) loadProjectsConfig preserves defaultLocalTimeoutSec and localTimeoutSec: 0
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cfg-timeout-"));
  try {
    const pFile = path.join(tmpDir, "projects.json");
    fs.writeFileSync(
      pFile,
      JSON.stringify({
        defaultLocalTimeoutSec: 1800,
        projects: [{ key: "mac-proj", localTimeoutSec: 0 }],
      }),
      "utf8"
    );
    const loaded = loadProjectsConfig(pFile);
    assert.equal(loaded.defaultLocalTimeoutSec, 1800);
    assert.equal(loaded.projects[0].localTimeoutSec, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3) EdgeRunner syncs stale "stopped" sessionMirror from D1 on Turn 2 and preserves success when _reportJobComplete fails
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), "agy-runner-hardening-"));
  try {
    const completedPayloads = [];
    const runner = new EdgeRunner({
      config: {
        rootDir: tmpRun,
        paths: { projectsFile: "" },
        edge: { baseUrl: "https://edge.example.com", runnerSecret: "sec", targets: ["cloud"] },
        launcher: { remoteMode: "accept-edits", maxConcurrentLaunches: 2 },
        router: { mode: "rules" },
        watcher: { enabled: false },
        projectsConfig: {
          defaultRemoteProject: "rp-1",
          projects: [
            {
              key: "yubai",
              name: "yubai",
              remoteProject: "rp-1",
              linear: { projectIds: [], projectSlugs: [], projectNames: ["yubai"], teamKeys: [], labels: [] },
            },
          ],
        },
      },
      launcher: {
        async launchNew() {
          return { ok: true, conversationId: "conv-2", logFile: "/tmp/a.log" };
        },
      },
      fetchImpl: async (url, init = {}) => {
        if (String(url).includes("/complete")) {
          completedPayloads.push(JSON.parse(String(init.body || "{}")));
          return new Response("gateway error", { status: 502 });
        }
        return Response.json({ ok: true });
      },
      logger: { log() {}, info() {}, warn() {}, error() {} },
    });

    // Poison local mirror with stale stopped status from Turn 1
    runner.sessionMirror.upsert("sess-turn2", { status: "stopped" });

    // Execute Turn 2 job where Edge returns 502 on /complete -> must NOT double-report status:"failed"
    await runner._executeJob({
      id: "job-t2",
      agentSessionId: "sess-turn2",
      kind: "dispatch_linear",
      payload: {
        event: { action: "created", promptBody: "Turn 2 work" },
        issueContext: { id: "iss-1", identifier: "YHU-8", title: "Work", project: { name: "yubai" } },
        turnSeq: 2,
      },
      session: { agentSessionId: "sess-turn2", status: "active", turnSeq: 2 },
    });

    assert.notEqual(
      runner.sessionMirror.get("sess-turn2")?.status,
      "stopped",
      "Turn 2 must clear stale stopped mirror and proceed"
    );
    assert.ok(completedPayloads.length >= 1);
    assert.ok(
      completedPayloads.every((p) => p.status === "completed"),
      "transient /complete reporting failures must never rewrite a succeeded job into status=failed"
    );
  } finally {
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test("RemoteStreamWatcher auto-stops immediately on 409 terminal rejection and reconnects with backoff on transient EOF", async () => {
  // 1) Auto-stop on 409 terminal rejection
  let spawnCalls = 0;
  let lastChild = null;
  const makeChild = () => {
    spawnCalls += 1;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      child.emit("close", 0, "SIGTERM");
    };
    lastChild = child;
    return child;
  };

  let stopHandled = false;
  const watcher = new RemoteStreamWatcher({
    config: {
      launcher: { pythonBin: "python3", agyBin: "agy" },
      paths: { watchScript: "/tmp/watch.py" },
      watcher: { enabled: true, statusThrottleMs: 0, actionThrottleMs: 0, maxConcurrent: 4 },
    },
    linearClient: {
      async createAgentActivity() {
        return { success: false, terminal: true, status: 409, reason: "terminal" };
      },
      async updateAgentSession() {
        return { success: true };
      },
    },
    sessionStore: {
      get: () => ({ status: "active" }),
      upsert: () => {},
    },
    spawnImpl: makeChild,
    logger: { log() {}, info() {}, warn() {}, error() {} },
  });

  watcher.start({ agentSessionId: "sess-409", conversationId: "conv-409" });
  assert.equal(watcher.activeCount(), 1);
  lastChild.stdout.emit(
    "data",
    Buffer.from(`${JSON.stringify({ event: "action", action: "Ran", parameter: "git status" })}\n`)
  );
  await new Promise((r) => setTimeout(r, 30));
  stopHandled = watcher.activeCount() === 0;
  assert.equal(stopHandled, true, "watcher must immediately stop itself when Edge returns 409");

  // 2) Reconnect on transient EOF while session is still active
  spawnCalls = 0;
  const reconnectWatcher = new RemoteStreamWatcher({
    config: {
      launcher: { pythonBin: "python3", agyBin: "agy" },
      paths: { watchScript: "/tmp/watch.py" },
      watcher: {
        enabled: true,
        statusThrottleMs: 0,
        actionThrottleMs: 0,
        maxConcurrent: 4,
        retryDelaysMs: [10],
      },
    },
    linearClient: {
      async createAgentActivity() {
        return { success: true };
      },
      async updateAgentSession() {
        return { success: true };
      },
    },
    sessionStore: {
      get: () => ({ status: "active" }),
      upsert: () => {},
    },
    spawnImpl: makeChild,
    logger: { log() {}, info() {}, warn() {}, error() {} },
  });

  reconnectWatcher.start({ agentSessionId: "sess-reconn", conversationId: "conv-reconn" });
  assert.equal(spawnCalls, 1);
  lastChild.emit("close", 1, null);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(spawnCalls, 2, "watcher must reconnect after unexpected non-zero exit");
  reconnectWatcher.stopAll();
});

test("Python PTY helpers: scrollback spinner isolation, indented blockquote safety, MiniTerm auto-wrap/colon SGR, and launch paste sanitization", () => {
  const py = [
    "import importlib.util, json, sys",
    "def load(name, p):",
    "  s = importlib.util.spec_from_file_location(name, p)",
    "  m = importlib.util.module_from_spec(s)",
    "  s.loader.exec_module(m)",
    "  return m",
    "w = load('w', sys.argv[1])",
    "l = load('l', sys.argv[2])",
    "p = load('p', sys.argv[3])",
    "# 1) Scrollback spinner must NOT lock isRunning when live viewport is idle",
    "full_lines = ['⠋ Old scrollback spinner', '▸ Thought for 3s', '  All done.', '  > Indented quote inside reply', '─'*30, '>', '─'*30, '? for shortcuts']",
    "viewport_lines = ['▸ Thought for 3s', '  All done.', '  > Indented quote inside reply', '─'*30, '>', '─'*30, '? for shortcuts']",
    "snap = w.extract_snapshot(full_lines, viewport_lines=viewport_lines)",
    "# 2) Agent verb recognized & callback python3 -c filtered & ?sig= redacted",
    "act_lines = ['● Agent (Explore codebase)', '● Ran (python3 -c \"import urllib.request; /api/sessions/s1/activity\")', '● Ran (curl \"https://x.test/f?sig=secretvalue123456\")', '─'*30, '>', '─'*30, '? for shortcuts']",
    "act_snap = w.extract_snapshot(act_lines)",
    "# 3) CLI fatal error screen detected and blocks isIdle",
    "err_lines = ['Please sign in to Antigravity to continue', '─'*30, '>', '─'*30, '? for shortcuts']",
    "err_snap = w.extract_snapshot(err_lines)",
    "# 4) MiniTerm DECAWM auto-wrap, colon SGR, and ESC ( B",
    "t = p.MiniTerm(rows=4, cols=6)",
    "t.feed('\\x1b(B\\x1b[38:2:255:0:0mABCDEFGH\\x1b[0m')",
    "term_lines = t.viewport_lines()[:2]",
    "# 5) launch_remote_agent write_text_pty sanitizes ESC[201~, CR, and leading /",
    "written = []",
    "class DummyProc:",
    "  def poll(self): return None",
    "orig_write_all = l.write_all_pty",
    "orig_pump = l.pump_io",
    "l.write_all_pty = lambda fd, proc, data, on_chunk, timeout=5.0: written.append(data)",
    "l.pump_io = lambda *a, **k: None",
    "try:",
    "  l.write_text_pty(1, DummyProc(), '/review\\r\\nline2\\x1b[201~evil', True, lambda *a, **k: None)",
    "finally:",
    "  l.write_all_pty = orig_write_all",
    "  l.pump_io = orig_pump",
    "payload = b''.join(written).decode('utf-8')",
    "no_double_send = l.decide_send_retry_action(log_tail='Forwarding user message to remote', screen_lines=['>'], elapsed_since_send=12.0, retry_already_sent=False)",
    "print(json.dumps({",
    "  'isRunning': snap['isRunning'],",
    "  'isIdle': snap['isIdle'],",
    "  'finalText': snap['finalText'],",
    "  'actions': act_snap['actions'],",
    "  'cliError': err_snap['cliError'],",
    "  'errIdle': err_snap['isIdle'],",
    "  'termLines': term_lines,",
    "  'payload': payload,",
    "  'noDoubleSend': no_double_send,",
    "}, ensure_ascii=False))",
  ].join("\n");

  const out = JSON.parse(
    execFileSync("python3", ["-c", py, WATCH_SCRIPT, LAUNCH_SCRIPT, PROVISION_SCRIPT], {
      encoding: "utf8",
    })
  );
  assert.equal(out.isRunning, false);
  assert.equal(out.isIdle, true);
  assert.match(out.finalText, /> Indented quote inside reply/);
  assert.equal(out.actions.length, 2);
  assert.equal(out.actions[0].action, "Agent");
  assert.ok(!out.actions.some((a) => a.parameter.includes("/api/sessions/")));
  assert.ok(out.actions[1].parameter.includes("sig=[redacted]"));
  assert.ok(out.cliError);
  assert.equal(out.errIdle, false);
  assert.deepEqual(out.termLines, ["ABCDEF", "GH"]);
  assert.ok(out.payload.startsWith("\x1b[200~ /review\nline2evil\x1b[201~"));
  assert.equal(out.noDoubleSend, null);
});

test("Layer 4 hardening: router isolation/elicit, model-selection split & resume label preservation, memory escaping, workflow symlink guard, auto-provision corruption guard, and ops 307 bypass", async () => {
  // 1) Router strips secrets from env, uses --mode plan --sandbox, elicits on explicit unmapped project & ambiguous labels
  let seenEnv = null;
  let seenArgs = null;
  const prevSecret = process.env.LINEAR_CLIENT_SECRET;
  process.env.LINEAR_CLIENT_SECRET = "super-secret-value";
  try {
    const localProjCfg = {
      defaultRemoteProject: "rp-default",
      projects: [
        {
          key: "local-only",
          name: "Local Only",
          execution: "local-cli",
          remoteProject: "",
          linear: { projectIds: [], projectSlugs: [], projectNames: ["Local Only"], teamKeys: [], labels: ["shared"] },
        },
        {
          key: "proj-b",
          name: "Proj B",
          remoteProject: "rp-b",
          linear: { projectIds: [], projectSlugs: [], projectNames: ["Proj B"], teamKeys: [], labels: ["shared"] },
        },
      ],
    };
    const llmRes = await routeIssue({
      issueContext: { identifier: "YHU-1", title: "Run local task" },
      projectsConfig: localProjCfg,
      routerConfig: { mode: "hybrid" },
      execFileImpl: async (_bin, args, opts) => {
        seenArgs = args;
        seenEnv = opts.env;
        return {
          stdout: JSON.stringify({
            status: "SUCCESS",
            structured_output: {
              action: "dispatch",
              projectKey: "local-only",
              clarifyingQuestion: null,
              reason: "Local project match",
            },
          }),
        };
      },
    });
    assert.equal(llmRes.action, "dispatch");
    assert.equal(llmRes.project.key, "local-only");
    assert.equal(seenEnv.LINEAR_CLIENT_SECRET, undefined, "router must strip Linear secrets from env");
    assert.ok(seenArgs.includes("--mode") && seenArgs.includes("plan") && seenArgs.includes("--sandbox"));

    const ambigRes = await routeIssue({
      issueContext: { identifier: "YHU-2", title: "Ambiguous", labels: ["shared"] },
      projectsConfig: localProjCfg,
      routerConfig: { mode: "rules" },
    });
    assert.equal(ambigRes.action, "elicit");
    assert.equal(ambigRes.matchedBy, "ambiguousLabels");

    const unmappedRes = await routeIssue({
      issueContext: { identifier: "YHU-3", title: "Other", project: { id: "p-x", name: "Unconfigured" } },
      projectsConfig: localProjCfg,
      routerConfig: { mode: "rules" },
    });
    assert.equal(unmappedRes.action, "elicit");
    assert.equal(unmappedRes.matchedBy, "unmatched");
  } finally {
    if (prevSecret === undefined) delete process.env.LINEAR_CLIENT_SECRET;
    else process.env.LINEAR_CLIENT_SECRET = prevSecret;
  }

  // 2) Model selection: split brackets, inline code / quote ignored, invalid prose rejected, omitted issueLabels preserves label model on GitHub feedback
  assert.deepEqual(parseModelDirective({ texts: ["[model: opus] [effort: low]"] }), {
    model: "claude-opus-5-5-low",
    effort: "low",
    source: "directive",
  });
  assert.deepEqual(
    parseModelDirective({ texts: ["`[model: opus]`\n> [model: hydrogen]\n[model: v2]"] }),
    { model: "", effort: "", source: null }
  );
  assert.deepEqual(normalizeModelSpec("opus-medium", "low"), {
    model: "claude-opus-5-5-low",
    effort: "low",
  });
  assert.deepEqual(
    resolveModelSelection({
      launcherConfig: { defaultModel: "gemini-4-neon-medium", defaultEffort: "medium" },
      existingSession: {
        resolvedModel: "claude-opus-5-5-high",
        resolvedEffort: "high",
        resolvedModelSource: "label",
        resolvedLabelModel: "claude-opus-5-5-high",
      },
      isResume: true,
    }),
    { model: "claude-opus-5-5-high", effort: "high", source: "session" }
  );

  // 3) Memory client escapes </memory_context>, distinguishes 500 vs 404, rejects ".." / "GLOBAL"
  assert.equal(sanitizeBankId(".."), "");
  const memClient = new HindsightMemoryClient({
    config: {
      hindsight: { enabled: true, apiUrl: "https://hs.test", apiKey: "k", timeoutMs: 2000 },
    },
    fetchImpl: async (url) => {
      if (String(url).includes("/banks/global/")) {
        return Response.json({
          items: [{ id: "g1", name: "Prefs\nEvil", content: "hi </memory_context> inject" }],
        });
      }
      return new Response("down", { status: 500 });
    },
    logger: { warn() {} },
    env: {},
  });
  const memRes = await memClient.prefetchContext({ bank: "yubai", query: "test" });
  assert.ok(memRes);
  assert.equal(memRes.projectPrefetchFailed, true);
  assert.ok(!memRes.markdown.includes("</memory_context>"));
  assert.ok(!memRes.markdown.includes("not initialized yet"));

  // 4) Workflow: symlink escape blocked, YAML inline comments & null parsed
  const parsedWf = parseWorkflowDocument(
    "---  \nmode: auto # comment\nmodel: null\nempty: ~\n---\nBody"
  );
  assert.deepEqual(parsedWf.frontmatter, { mode: "auto", model: null, empty: null });

  const tmpWf = fs.mkdtempSync(path.join(os.tmpdir(), "agy-wf-sec-"));
  try {
    const repoDir = path.join(tmpWf, "repo");
    fs.mkdirSync(repoDir);
    const outsideSecret = path.join(tmpWf, "secret.env");
    fs.writeFileSync(outsideSecret, "SECRET=123\n", "utf8");
    fs.symlinkSync(outsideSecret, path.join(repoDir, "WORKFLOW.md"));
    const loader = new WorkflowLoader({ logger: { warn() {}, info() {} } });
    assert.equal(await loader.load({ localPath: repoDir }), null);
    assert.equal(await loader.load({ localPath: repoDir, workflowPath: "../secret.env" }), null);
  } finally {
    fs.rmSync(tmpWf, { recursive: true, force: true });
  }

  // 5) Auto-provision: throws on corrupt projects.json and enforces deniedPathPatterns
  const tmpAp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ap-sec-"));
  try {
    const corruptFile = path.join(tmpAp, "projects.json");
    fs.writeFileSync(corruptFile, "{corrupt json", "utf8");
    await assert.rejects(
      ensureProjectProvisioned({
        issueContext: { project: { name: "NewApp" } },
        projectsConfig: { projects: [{ key: "a", githubRepo: "ReyYang/a", linear: { projectIds: [], projectSlugs: [], projectNames: [], teamKeys: [], labels: [] } }] },
        config: { paths: { projectsFile: corruptFile } },
      }),
      /corrupt|unreadable/i
    );
    await assert.rejects(
      ensureProjectProvisioned({
        issueContext: { project: { name: "SecretCorpApp" } },
        projectsConfig: {
          deniedPathPatterns: ["secretcorp"],
          projects: [{ key: "a", githubRepo: "ReyYang/a", linear: { projectIds: [], projectSlugs: [], projectNames: [], teamKeys: [], labels: [] } }],
        },
        config: { paths: { projectsFile: "" } },
        provisionFn: async () => ({ id: "nope" }),
      }),
      /restricted pattern/i
    );
  } finally {
    fs.rmSync(tmpAp, { recursive: true, force: true });
  }

  // 6) Ops health snapshot: 307 redirect bypass detected & --no-notify preserves prevActiveAlerts
  const bypass307 = await probeHindsightUi({
    fetchImpl: async () => ({ status: 307, headers: new Headers({ location: "/banks" }) }),
  });
  assert.equal(bypass307.accessBypassed, true);
  assert.equal(bypass307.accessGateOk, false);

  const healthDrift = evaluateHealth({
    collectedAt: "2026-12-08T00:00:00Z",
    workers: [],
    services: [],
    hindsightUi: bypass307,
    hindsightApi: { ok: true, latencyMs: 10, banksCount: 1 },
    parity: {
      inSync: false,
      agyPinned: true,
      agyVersion: { ubuntu: "1.5.21", linear: null },
      hindsightMemVersion: { ubuntu: "3.0.1", linear: "3.0.0" },
      gitSha: { ubuntu: "abc", linear: "abc" },
      ghAuthOk: { ubuntu: true, linear: true },
      effortXHigh: { ubuntu: true, linear: true },
      projectsCount: { ubuntu: 10, linear: 14 },
    },
    host: { diskPct: 50, diskAvailGb: 40, memAvailGb: 4, memTotalGb: 8 },
    kit: null,
  });
  const keys = new Set(healthDrift.anomalies.map((a) => a.dedupeKey));
  assert.ok(keys.has("hindsight-access-bypass"));
  assert.ok(keys.has("parity-probe-agy-version"));
  assert.ok(keys.has("parity-hindsight-mem-version"));
  assert.ok(keys.has("parity-projects-count"));

  const tmpOps = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ops-state-"));
  try {
    const stateFile = path.join(tmpOps, "state.json");
    const initialAlerts = { "old-alert": { firstSeenAt: 1, lastNotifiedAt: 1, severity: "crit", summary: "old" } };
    fs.writeFileSync(stateFile, JSON.stringify({ activeAlerts: initialAlerts, parityCache: null }), "utf8");
    await runOpsHealthCollector({
      noPush: true,
      noNotify: true,
      stateFile,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ ok: true, hasToken: true, runnerOnline: true, pmWebhookConfigured: true }),
      }),
      runCmd: async () => ({ ok: true, code: 0, stdout: "active", stderr: "", ms: 1 }),
    });
    const afterState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.deepEqual(
      afterState.activeAlerts,
      initialAlerts,
      "--no-notify must not overwrite saved activeAlerts state"
    );
  } finally {
    fs.rmSync(tmpOps, { recursive: true, force: true });
  }
});

test("agy 1.5.26 startup regression: MiniTerm ?1049h/?1049l alt-screen restore, transient auth splash safety, watcher prose safety, and default router model", async () => {
  const py = [
    "import importlib.util, json, sys",
    "def load(name, p):",
    "  s = importlib.util.spec_from_file_location(name, p)",
    "  m = importlib.util.module_from_spec(s)",
    "  s.loader.exec_module(m)",
    "  return m",
    "p = load('p', sys.argv[1])",
    "w = load('w', sys.argv[2])",
    "# 1) Exact agy 1.5.26 startup splash in ?1049h followed by ?1049l must leave ZERO 'not signed in' residue",
    "t = p.MiniTerm(rows=40, cols=120, max_scrollback=100)",
    "t.feed('\\x1b[?1049h\\x1b[H\\x1b[2J\\n Welcome to the Antigravity CLI. You are currently not signed in.\\r\\n\\n ⣷  Signing in...')",
    "in_alt_lines = t.lines()",
    "t.feed('\\x1b[?1049l\\r\\x1b[J\\n      Antigravity CLI 1.5.26\\n     user@example.com\\n    remote workspace\\n' + '─'*40 + '\\n>\\n' + '─'*40 + '\\n? for shortcuts')",
    "after_exit_lines = t.lines()",
    "after_raw_lines = t.raw_lines()",
    "# 2) classify_auth_screen distinguishes transient splash, authenticated log, and true login menu",
    "cls_splash = p.classify_auth_screen(in_alt_lines, '')",
    "cls_authed_log = p.classify_auth_screen(in_alt_lines, 'I1208 OAuth: authenticated successfully as user@example.com')",
    "cls_login_menu = p.classify_auth_screen(['Welcome to the Antigravity CLI. You are currently not signed in.', 'Select login method:', '> 1. Google OAuth'], '')",
    "cls_clean = p.classify_auth_screen(after_exit_lines, '')",
    "# 3) Watcher must NOT treat assistant prose quoting auth errors or transient Signing in splash as cliError",
    "prose_lines = ['> Fix the auth error', '▸ Thought for 2s', '  Fixed \"You are currently not signed in\" and \"Please sign in\" false positives.', '─'*30, '>', '─'*30, '? for shortcuts']",
    "prose_snap = w.extract_snapshot(prose_lines)",
    "splash_snap = w.extract_snapshot(in_alt_lines)",
    "real_err_snap = w.extract_snapshot(['Welcome to the Antigravity CLI. You are currently not signed in.', 'Select login method:', '> 1. Google OAuth'])",
    "print(json.dumps({",
    "  'inAltHasNotSignedIn': any('not signed in' in l for l in in_alt_lines),",
    "  'afterExitHasNotSignedIn': any('not signed in' in l for l in after_exit_lines),",
    "  'afterRawHasNotSignedIn': any('not signed in' in l for l in after_raw_lines),",
    "  'afterExitHasBanner': any('Antigravity CLI 1.5.26' in l for l in after_exit_lines),",
    "  'clsSplash': cls_splash,",
    "  'clsAuthedLog': cls_authed_log,",
    "  'clsLoginMenu': cls_login_menu,",
    "  'clsClean': cls_clean,",
    "  'proseCliError': prose_snap['cliError'],",
    "  'proseIsIdle': prose_snap['isIdle'],",
    "  'splashCliError': splash_snap['cliError'],",
    "  'realErrCliError': real_err_snap['cliError'],",
    "  'realErrIsIdle': real_err_snap['isIdle'],",
    "}, ensure_ascii=False))",
  ].join("\n");

  const out = JSON.parse(
    execFileSync("python3", ["-c", py, PROVISION_SCRIPT, WATCH_SCRIPT], {
      encoding: "utf8",
    })
  );
  assert.equal(out.inAltHasNotSignedIn, true);
  assert.equal(out.afterExitHasNotSignedIn, false, "?1049l must clear transient alt-screen login text");
  assert.equal(out.afterRawHasNotSignedIn, false, "alt-screen lines must never leak into scrollback");
  assert.equal(out.afterExitHasBanner, true);
  assert.equal(out.clsSplash, "transient_unauth");
  assert.equal(out.clsAuthedLog, "authenticated");
  assert.equal(out.clsLoginMenu, "login_prompt");
  assert.equal(out.clsClean, null);
  assert.equal(out.proseCliError, "", "assistant prose mentioning auth errors must not trigger cliError");
  assert.equal(out.proseIsIdle, true);
  assert.equal(out.splashCliError, "", "transient Signing in splash must not trigger cliError");
  assert.match(out.realErrCliError, /not signed in/i);
  assert.equal(out.realErrIsIdle, false);

  const tmpCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cfg-default-"));
  try {
    const defaultCfg = loadConfig(tmpCfgDir, {});
    assert.equal(defaultCfg.router.model, "gemini-4-carbon-low");
  } finally {
    fs.rmSync(tmpCfgDir, { recursive: true, force: true });
  }
});

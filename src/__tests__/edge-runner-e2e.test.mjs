import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { D1BridgeStore, D1TokenStore } from "../edge/d1-store.mjs";
import { createEdgeWorkerHandler } from "../edge/worker.mjs";
import {
  AgyStreamJsonParser,
  extractLocalPrMetadata,
} from "../local-executor.mjs";
import {
  parseExecutionDirective,
  parseModelDirective,
  resolveExecutionSelection,
  resolveModelSelection,
} from "../model-selection.mjs";
import { EdgeRunner } from "../runner.mjs";
import {
  evaluatePollStopDirectives,
  isLocalJobStoppableSession,
  isWatcherStoppableSession,
  SESSION_STATUS,
} from "../session-state.mjs";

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

function createFakeSpawnProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.killSignals = [];
  proc.kill = (sig = "SIGTERM") => {
    proc.killed = true;
    proc.killSignals.push(sig);
    return true;
  };
  return proc;
}

async function createRealEdgeHarness({
  issueLabels = [{ name: "exec:remote" }, { name: "model:opus" }],
  issueIdentifier = "YHU-8",
  projectName = "yubai",
} = {}) {
  const db = createSqliteD1Binding();
  let nowMs = 1_796_720_000_000;
  const nowFn = () => nowMs;
  const linearActivities = [];
  const linearSessionUpdates = [];

  const env = {
    DB: db,
    PUBLIC_BASE_URL: "https://bridge.example.com",
    LINEAR_CLIENT_ID: "cloud-cid",
    LINEAR_CLIENT_SECRET: "cloud-csec",
    LINEAR_WEBHOOK_SECRET: "cloud-wh-sec",
    MAC_LINEAR_CLIENT_ID: "mac-cid",
    MAC_LINEAR_CLIENT_SECRET: "mac-csec",
    MAC_LINEAR_WEBHOOK_SECRET: "mac-wh-sec",
    RUNNER_SHARED_SECRET: "runner-shared-secret",
    LINEAR_AUTO_UPDATE_STATE: "false",
  };

  // Pre-seed OAuth tokens for cloud + mac apps in real D1
  const cloudTokens = new D1TokenStore(db, { nowFn, key: "linear_oauth_token" });
  await cloudTokens.save({
    accessToken: "lin-cloud-token",
    refreshToken: "lin-cloud-refresh",
    expiresAt: nowMs + 3_600_000,
  });
  const macTokens = new D1TokenStore(db, { nowFn, key: "linear_oauth_token:mac" });
  await macTokens.save({
    accessToken: "lin-mac-token",
    refreshToken: "lin-mac-refresh",
    expiresAt: nowMs + 3_600_000,
  });

  const linearFetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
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
      linearSessionUpdates.push({ id: body.variables.id, input: body.variables.input });
      return Response.json({
        data: {
          agentSessionUpdate: {
            success: true,
            agentSession: { id: body.variables.id },
          },
        },
      });
    }
    if (query.includes("issue(id:")) {
      return Response.json({
        data: {
          issue: {
            id: "issue-yhu-8",
            identifier: issueIdentifier,
            title: "Yubai bottom sheet design and implementation",
            description: "Implement bottom sheet and run Xcode tests",
            url: `https://linear.app/yubai/issue/${issueIdentifier}`,
            branchName: "antigravity/yhu-8-bottom-sheet",
            team: { id: "team-yhu", key: "YHU", name: "Yubai" },
            project: {
              id: "c00e9476-9438-404d-8242-644097160b09",
              name: projectName,
              slugId: "yubai",
            },
            labels: { nodes: issueLabels },
            comments: { nodes: [] },
          },
        },
      });
    }
    return Response.json({ data: {} });
  };

  const handler = createEdgeWorkerHandler({ fetchImpl: linearFetch, nowFn });
  const store = new D1BridgeStore(db, { nowFn });

  const edgeFetch = async (url, init = {}) => {
    const req = new Request(String(url), init);
    return handler(req, env, null);
  };

  const sendMacWebhook = async (payload, deliveryId) => {
    const raw = JSON.stringify({
      type: "AgentSessionEvent",
      webhookTimestamp: nowMs,
      ...payload,
    });
    const req = new Request("https://bridge.example.com/apps/mac/webhooks/linear", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "linear-delivery": deliveryId,
        "linear-signature": signLinear(env.MAC_LINEAR_WEBHOOK_SECRET, raw),
      },
      body: raw,
    });
    const res = await handler(req, env, null);
    assert.equal(res.status, 200);
    return res.json();
  };

  return {
    db,
    env,
    store,
    handler,
    edgeFetch,
    sendMacWebhook,
    linearActivities,
    linearSessionUpdates,
    advanceMs: (delta) => {
      nowMs += delta;
    },
    nowFn,
  };
}

test("Real Edge + Real Mac EdgeRunner E2E: local-cli survives multiple poll cycles without self-kill, streams live stream-json progress, extracts PR URL, and completes Turn 1 + Turn 2 follow-up", async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-yubai-"));
  try {
    const harness = await createRealEdgeHarness();
    const spawned = [];
    const spawnImpl = (bin, args, opts) => {
      const proc = createFakeSpawnProcess();
      spawned.push({ bin, args, opts, proc });
      return proc;
    };

    const runner = new EdgeRunner({
      config: {
        edge: {
          baseUrl: "https://bridge.example.com",
          runnerSecret: harness.env.RUNNER_SHARED_SECRET,
          runnerId: "mac-e2e-runner",
          targets: ["mac"],
          pollIntervalMs: 5_000,
        },
        launcher: { agyBin: "/usr/local/bin/agy", remoteMode: "accept-edits", maxConcurrentLaunches: 2 },
        router: { mode: "rules" },
        watcher: { enabled: false },
        projectsConfig: {
          defaultExecution: "local-cli",
          defaultModel: "gemini-4-neon-medium",
          defaultEffort: "medium",
          allowedLocalRoots: [tmpRepo],
          projects: [
            {
              key: "yubai",
              name: "yubai",
              mode: "accept-edits",
              allowRemote: true,
              localTimeoutSec: 7200,
              localCwd: tmpRepo,
              githubRepo: "ReyYang/yubai",
              linear: { projectNames: ["yubai"], labels: ["yubai"] },
              remoteProject: "remote-proj-1",
            },
          ],
        },
      },
      fetchImpl: harness.edgeFetch,
      workflowLoader: { load: async () => null },
      memoryClient: { prefetchContext: async () => null },
      spawnImpl,
      nowFn: harness.nowFn,
      logger: { log() {}, info() {}, warn: console.warn, error: console.error },
    });

    // 1) User sends CLI flags --mac --neon:high overriding sticky exec:remote + model:opus labels!
    await harness.sendMacWebhook(
      {
        action: "created",
        agentSession: {
          id: "sess-mac-e2e-1",
          issue: { id: "issue-yhu-8", identifier: "YHU-8", title: "Yubai bottom sheet" },
          comment: { body: "@mac-antigravity --mac --neon:high 接手完成编译、测试并提 PR" },
        },
      },
      "del-mac-1"
    );

    const sessionBeforePoll = await harness.store.getSession("sess-mac-e2e-1");
    assert.equal(sessionBeforePoll.status, SESSION_STATUS.QUEUED);

    // Claim job without awaiting completion so it runs across multiple poll cycles
    const claimed1 = await runner.pollOnce({ waitForJobs: false });
    assert.equal(claimed1, 1);

    // Wait a tick for spawnImpl to execute
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(spawned.length, 1);
    const turn1 = spawned[0];
    assert.equal(turn1.args[turn1.args.indexOf("--output-format") + 1], "stream-json");
    assert.equal(turn1.args[turn1.args.indexOf("--model") + 1], "gemini-4-neon-high");
    assert.equal(turn1.args[turn1.args.indexOf("--print-timeout") + 1], "7200s");
    assert.ok(runner.activeLocalJobs.has("sess-mac-e2e-1"));

    // Stream live init + tool event while job is still running
    turn1.proc.stdout.emit(
      "data",
      JSON.stringify({ event: "init", conversation_id: "local-conv-yhu-8" }) + "\n"
    );
    turn1.proc.stdout.emit(
      "data",
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: {
            name: "run_command",
            parameters: { CommandLine: "xcodebuild test -scheme Yubai" },
          },
        },
      }) + "\n"
    );
    await new Promise((r) => setTimeout(r, 20));

    // CRITICAL REGRESSION CHECK (YHU-8 self-kill bug):
    // Run 4 consecutive pollOnce cycles while D1 status is STILL "queued"!
    // Must NEVER self-kill, must extend leases, and proc.killed must remain false!
    for (let i = 0; i < 4; i += 1) {
      harness.advanceMs(60_000);
      const c = await runner.pollOnce({ waitForJobs: false });
      assert.equal(c, 0);
      assert.equal(turn1.proc.killed, false, `Local agy process must survive poll #${i + 1}`);
      assert.ok(runner.activeLocalJobs.has("sess-mac-e2e-1"));
    }

    // Verify live tool action reached Linear
    const liveAction = harness.linearActivities.find(
      (a) => a.content?.type === "action" && a.content?.action === "Running command"
    );
    assert.ok(liveAction, "Expected live stream-json tool action to be streamed to Linear");
    assert.match(liveAction.content.parameter, /xcodebuild test/);

    // Complete Turn 1 with a PR URL in response
    turn1.proc.stdout.emit(
      "data",
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "local-conv-yhu-8",
          status: "SUCCESS",
          response: "编译和测试全部通过，已提 PR: https://github.com/ReyYang/yubai/pull/161",
        },
      }) + "\n"
    );
    turn1.proc.emit("close", 0, null);
    await runner.drainActiveJobs();

    const sessAfterTurn1 = await harness.store.getSession("sess-mac-e2e-1");
    assert.equal(sessAfterTurn1.status, SESSION_STATUS.COMPLETE);
    assert.equal(sessAfterTurn1.agyConversationId, "local-conv-yhu-8");
    assert.equal(sessAfterTurn1.prUrl, "https://github.com/ReyYang/yubai/pull/161");
    assert.equal(sessAfterTurn1.prNumber, 161);
    assert.ok(
      harness.linearSessionUpdates.some((u) =>
        u.input?.externalUrls?.some((e) => e.url === "https://github.com/ReyYang/yubai/pull/161")
      ),
      "Expected Mac local PR URL to be attached to Linear externalUrls"
    );
    assert.ok(
      harness.linearActivities.some(
        (a) => a.content?.type === "response" && a.content.body.includes("pull/161")
      )
    );

    // 2) Turn 2 follow-up while D1 transitions to queued_followup: also must survive multi-poll!
    await harness.sendMacWebhook(
      {
        action: "prompted",
        agentSession: {
          id: "sess-mac-e2e-1",
          issue: { id: "issue-yhu-8", identifier: "YHU-8", title: "Yubai bottom sheet" },
        },
        agentActivity: {
          content: { type: "prompt", body: "--opus 顺便补一个 UI 截图" },
        },
      },
      "del-mac-2"
    );
    const sessQueuedFollowup = await harness.store.getSession("sess-mac-e2e-1");
    assert.equal(sessQueuedFollowup.status, SESSION_STATUS.QUEUED_FOLLOWUP);

    const claimed2 = await runner.pollOnce({ waitForJobs: false });
    assert.equal(claimed2, 1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(spawned.length, 2);
    const turn2 = spawned[1];
    assert.equal(turn2.args[turn2.args.indexOf("--conversation") + 1], "local-conv-yhu-8");
    assert.equal(turn2.args[turn2.args.indexOf("--model") + 1], "claude-opus-5-5-high");

    // Survive multiple polls in queued_followup state
    harness.advanceMs(30_000);
    await runner.pollOnce({ waitForJobs: false });
    assert.equal(turn2.proc.killed, false, "Turn 2 queued_followup must survive polls");

    turn2.proc.stdout.emit(
      "data",
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "local-conv-yhu-8",
          status: "SUCCESS",
          response: "UI 截图已补充到 PR #161。",
        },
      }) + "\n"
    );
    turn2.proc.emit("close", 0, null);
    await runner.drainActiveJobs();

    const sessAfterTurn2 = await harness.store.getSession("sess-mac-e2e-1");
    assert.equal(sessAfterTurn2.status, SESSION_STATUS.COMPLETE);
    assert.equal(sessAfterTurn2.turnSeq, 2);
    assert.equal(sessAfterTurn2.terminalTurnSeq, 2);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("Real Edge + Real Mac EdgeRunner E2E: mid-flight follow-up ('还没好吗?') preserves Turn 1 output as thought and chains Turn 2 on Turn 1 conversationId", async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-midflight-"));
  try {
    const harness = await createRealEdgeHarness({ issueLabels: [] });
    const spawned = [];
    const runner = new EdgeRunner({
      config: {
        edge: {
          baseUrl: "https://bridge.example.com",
          runnerSecret: harness.env.RUNNER_SHARED_SECRET,
          runnerId: "mac-e2e-midflight",
          targets: ["mac"],
        },
        launcher: { agyBin: "/usr/local/bin/agy", remoteMode: "accept-edits", maxConcurrentLaunches: 2 },
        router: { mode: "rules" },
        watcher: { enabled: false },
        projectsConfig: {
          defaultExecution: "local-cli",
          allowedLocalRoots: [tmpRepo],
          projects: [
            {
              key: "yubai",
              name: "yubai",
              localCwd: tmpRepo,
              linear: { projectNames: ["yubai"] },
            },
          ],
        },
      },
      fetchImpl: harness.edgeFetch,
      workflowLoader: { load: async () => null },
      memoryClient: { prefetchContext: async () => null },
      spawnImpl: (bin, args, opts) => {
        const proc = createFakeSpawnProcess();
        spawned.push({ bin, args, opts, proc });
        return proc;
      },
      nowFn: harness.nowFn,
      logger: { log() {}, info() {}, warn: console.warn, error: console.error },
    });

    // Turn 1 starts
    await harness.sendMacWebhook(
      {
        action: "created",
        agentSession: {
          id: "sess-midflight-1",
          issue: { id: "issue-yhu-8", identifier: "YHU-8", title: "Build Yubai" },
          comment: { body: "@mac-antigravity 编译并提 PR" },
        },
      },
      "del-mf-1"
    );
    await runner.pollOnce({ waitForJobs: false });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(spawned.length, 1);

    // User sends "还没好吗?" WHILE Turn 1 is still running!
    await harness.sendMacWebhook(
      {
        action: "prompted",
        agentSession: {
          id: "sess-midflight-1",
          issue: { id: "issue-yhu-8", identifier: "YHU-8", title: "Build Yubai" },
        },
        agentActivity: { content: { type: "prompt", body: "还没好吗?" } },
      },
      "del-mf-2"
    );

    // Next poll must NOT claim Turn 2 yet (single-session lock) AND must NOT kill Turn 1!
    const midClaim = await runner.pollOnce({ waitForJobs: false });
    assert.equal(midClaim, 0);
    assert.equal(spawned[0].proc.killed, false);

    // Turn 1 finishes! Its output must be preserved as a visible thought (not silently dropped!)
    // and its agyConversationId must be persisted so Turn 2 resumes it.
    spawned[0].proc.stdout.emit(
      "data",
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-turn1-preserved",
          status: "SUCCESS",
          response: "Turn 1 已完成编译，PR: https://github.com/ReyYang/yubai/pull/162",
        },
      }) + "\n"
    );
    spawned[0].proc.emit("close", 0, null);
    await runner.drainActiveJobs();

    const sessMid = await harness.store.getSession("sess-midflight-1");
    assert.equal(sessMid.status, SESSION_STATUS.QUEUED_FOLLOWUP);
    assert.equal(sessMid.agyConversationId, "conv-turn1-preserved");
    assert.ok(
      harness.linearActivities.some(
        (a) => a.content?.type === "thought" && a.content.body.includes("pull/162")
      ),
      "Turn 1 output must be surfaced as visible thought instead of silently dropped"
    );

    // Now Turn 2 claims immediately and resumes Turn 1's conversationId!
    const claimed2 = await runner.pollOnce({ waitForJobs: false });
    assert.equal(claimed2, 1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(spawned.length, 2);
    assert.equal(
      spawned[1].args[spawned[1].args.indexOf("--conversation") + 1],
      "conv-turn1-preserved"
    );

    spawned[1].proc.stdout.emit(
      "data",
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-turn1-preserved",
          status: "SUCCESS",
          response: "已经好了，PR #162 已就绪。",
        },
      }) + "\n"
    );
    spawned[1].proc.emit("close", 0, null);
    await runner.drainActiveJobs();

    const sessFinal = await harness.store.getSession("sess-midflight-1");
    assert.equal(sessFinal.status, SESSION_STATUS.COMPLETE);
    assert.ok(
      harness.linearActivities.some(
        (a) => a.content?.type === "response" && a.content.body.includes("PR #162 已就绪")
      )
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("Real Edge + Real Mac EdgeRunner E2E: explicit Linear Stop cancels in-flight local-cli via stopLocalSessionIds and blocks late activities with 409", async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-stop-"));
  try {
    const harness = await createRealEdgeHarness({ issueLabels: [] });
    const spawned = [];
    const runner = new EdgeRunner({
      config: {
        edge: {
          baseUrl: "https://bridge.example.com",
          runnerSecret: harness.env.RUNNER_SHARED_SECRET,
          runnerId: "mac-e2e-stop",
          targets: ["mac"],
        },
        launcher: { agyBin: "/usr/local/bin/agy", remoteMode: "accept-edits", maxConcurrentLaunches: 2 },
        router: { mode: "rules" },
        watcher: { enabled: false },
        projectsConfig: {
          defaultExecution: "local-cli",
          allowedLocalRoots: [tmpRepo],
          projects: [
            {
              key: "yubai",
              name: "yubai",
              localCwd: tmpRepo,
              linear: { projectNames: ["yubai"] },
            },
          ],
        },
      },
      fetchImpl: harness.edgeFetch,
      workflowLoader: { load: async () => null },
      memoryClient: { prefetchContext: async () => null },
      spawnImpl: (bin, args, opts) => {
        const proc = createFakeSpawnProcess();
        spawned.push({ bin, args, opts, proc });
        return proc;
      },
      nowFn: harness.nowFn,
      logger: { log() {}, info() {}, warn: console.warn, error: console.error },
    });

    await harness.sendMacWebhook(
      {
        action: "created",
        agentSession: {
          id: "sess-stop-1",
          issue: { id: "issue-yhu-8", identifier: "YHU-8", title: "Long build" },
          comment: { body: "@mac-antigravity 跑测试" },
        },
      },
      "del-stop-1"
    );
    await runner.pollOnce({ waitForJobs: false });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].proc.killed, false);

    // User clicks Stop in Linear
    await harness.sendMacWebhook(
      {
        action: "prompted",
        agentSession: {
          id: "sess-stop-1",
          issue: { id: "issue-yhu-8", identifier: "YHU-8", title: "Long build" },
        },
        agentActivity: { signal: "stop" },
      },
      "del-stop-2"
    );

    // Next poll must cancel the in-flight local-cli process immediately
    await runner.pollOnce({ waitForJobs: true });
    await runner.drainActiveJobs();
    assert.equal(spawned[0].proc.killed, true);
    assert.equal(runner.activeLocalJobs.has("sess-stop-1"), false);

    // Any late runner activity against stopped session must return 409
    const lateRes = await runner.linearProxy.createAgentActivity({
      agentSessionId: "sess-stop-1",
      content: { type: "action", action: "Late command", parameter: "echo hi" },
    });
    assert.equal(lateRes.success, false);
    assert.equal(lateRes.stopped, true);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("Local CLI omits --disable-slash-commands in plan mode so `agy --mode plan` actually takes effect", async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-plan-"));
  try {
    const harness = await createRealEdgeHarness({
      issueLabels: [{ name: "vellum" }],
      issueIdentifier: "VEL-1",
      projectName: "Vellum",
    });
    const spawned = [];
    const runner = new EdgeRunner({
      config: {
        edge: {
          baseUrl: "https://bridge.example.com",
          runnerSecret: harness.env.RUNNER_SHARED_SECRET,
          runnerId: "mac-e2e-plan",
          targets: ["mac"],
        },
        launcher: { agyBin: "/usr/local/bin/agy", remoteMode: "accept-edits", maxConcurrentLaunches: 2 },
        router: { mode: "rules" },
        watcher: { enabled: false },
        projectsConfig: {
          defaultExecution: "local-cli",
          allowedLocalRoots: [tmpRepo],
          projects: [
            {
              key: "vellum",
              name: "Vellum",
              execution: "local-cli",
              allowRemote: false,
              mode: "plan",
              localCwd: tmpRepo,
              linear: { projectNames: ["Vellum"], labels: ["vellum"] },
            },
          ],
        },
      },
      fetchImpl: harness.edgeFetch,
      workflowLoader: { load: async () => null },
      memoryClient: { prefetchContext: async () => null },
      spawnImpl: (bin, args, opts) => {
        const proc = createFakeSpawnProcess();
        spawned.push({ bin, args, opts, proc });
        queueMicrotask(() => {
          proc.stdout.emit(
            "data",
            JSON.stringify({
              event: "result",
              result: { conversation_id: "plan-conv-1", status: "SUCCESS", response: "PLAN_OK" },
            }) + "\n"
          );
          proc.emit("close", 0, null);
        });
        return proc;
      },
      nowFn: harness.nowFn,
      logger: { log() {}, info() {}, warn: console.warn, error: console.error },
    });

    await harness.sendMacWebhook(
      {
        action: "created",
        agentSession: {
          id: "sess-plan-1",
          issue: { id: "issue-vel-1", identifier: "VEL-1", title: "Audit Vellum" },
          comment: { body: "@mac-antigravity 审计" },
        },
      },
      "del-plan-1"
    );
    await runner.pollOnce({ waitForJobs: true });
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].args[spawned[0].args.indexOf("--mode") + 1], "plan");
    assert.equal(
      spawned[0].args.includes("--disable-slash-commands"),
      false,
      "plan mode must NOT pass --disable-slash-commands because agy disables --mode plan when slash commands are disabled"
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("session-state pure contract: legacy runners never self-kill queued sessions and poll directives cleanly separate watcher vs local stops", async () => {
  const sessions = new Map([
    ["s-queued", { status: SESSION_STATUS.QUEUED }],
    ["s-followup", { status: SESSION_STATUS.QUEUED_FOLLOWUP }],
    ["s-active", { status: SESSION_STATUS.ACTIVE }],
    ["s-complete", { status: SESSION_STATUS.COMPLETE }],
    ["s-stopped", { status: SESSION_STATUS.STOPPED }],
  ]);
  const getSession = async (id) => sessions.get(id) || null;

  assert.equal(isWatcherStoppableSession({ status: SESSION_STATUS.QUEUED }), false);
  assert.equal(isWatcherStoppableSession({ status: SESSION_STATUS.QUEUED_FOLLOWUP }), false);
  assert.equal(isWatcherStoppableSession({ status: SESSION_STATUS.ACTIVE }), false);
  assert.equal(isWatcherStoppableSession({ status: SESSION_STATUS.COMPLETE }), true);
  assert.equal(isWatcherStoppableSession({ status: SESSION_STATUS.STOPPED }), true);
  assert.equal(isWatcherStoppableSession(null), true);

  assert.equal(isLocalJobStoppableSession({ status: SESSION_STATUS.QUEUED }), false);
  assert.equal(isLocalJobStoppableSession({ status: SESSION_STATUS.COMPLETE }), false);
  assert.equal(isLocalJobStoppableSession({ status: SESSION_STATUS.STOPPED }), true);

  // Legacy runner sends queued session inside activeSessionIds -> MUST NOT be stopped!
  const legacyRes = await evaluatePollStopDirectives({
    legacyActiveSessionIds: ["s-queued", "s-followup", "s-active", "s-complete", "s-stopped"],
    getSession,
  });
  assert.deepEqual(legacyRes.stopWatcherSessionIds, ["s-complete", "s-stopped"]);
  assert.deepEqual(legacyRes.stopLocalSessionIds, []);

  // Modern runner sends separated watcher & local lists
  const splitRes = await evaluatePollStopDirectives({
    activeWatcherSessionIds: ["s-active", "s-complete"],
    activeLocalSessionIds: ["s-queued", "s-followup", "s-stopped"],
    getSession,
  });
  assert.deepEqual(splitRes.stopWatcherSessionIds, ["s-complete"]);
  assert.deepEqual(splitRes.stopLocalSessionIds, ["s-stopped"]);
});

test("CLI flag directives (--mac, --neon:high, --opus, --exec=local, Smart Dashes, Linear escapes) work cleanly with zero false positives", () => {
  // Single and combined CLI flags
  assert.deepEqual(parseExecutionDirective({ texts: ["@mac-antigravity --mac 开始"] }), {
    execution: "local-cli",
    source: "directive",
  });
  assert.deepEqual(parseExecutionDirective({ texts: ["@mac-antigravity --remote 跑云端"] }), {
    execution: "remote",
    source: "directive",
  });
  assert.deepEqual(parseExecutionDirective({ texts: ["@mac-antigravity --cloud 跑云端"] }), {
    execution: "remote",
    source: "directive",
  });
  assert.deepEqual(parseModelDirective({ texts: ["@mac-antigravity --neon:high 接手"] }), {
    model: "gemini-4-neon-high",
    effort: "high",
    source: "directive",
  });
  assert.deepEqual(parseModelDirective({ texts: ["@mac-antigravity --neon=xhigh 接手"] }), {
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
    source: "directive",
  });
  assert.deepEqual(parseModelDirective({ texts: ["@mac-antigravity --neon-medium 接手"] }), {
    model: "gemini-4-neon-medium",
    effort: "medium",
    source: "directive",
  });
  assert.deepEqual(parseModelDirective({ texts: ["@mac-antigravity --opus 审一下"] }), {
    model: "claude-opus-5-5-high",
    effort: "high",
    source: "directive",
  });
  assert.deepEqual(
    parseModelDirective({ texts: ["@mac-antigravity --model=opus:medium 审一下"] }),
    { model: "claude-opus-5-5-medium", effort: "medium", source: "directive" }
  );

  // Combined --mac --neon:high overrides sticky exec:remote + model:opus labels
  const comment = "@mac-antigravity --mac --neon:high 接手完成编译测试";
  const stickyLabels = [{ name: "exec:remote" }, { name: "model:opus" }];
  assert.equal(
    resolveExecutionSelection({ commentText: comment, issueLabels: stickyLabels }).execution,
    "local-cli"
  );
  assert.deepEqual(
    resolveModelSelection({ commentText: comment, issueLabels: stickyLabels }),
    { model: "gemini-4-neon-high", effort: "high", source: "comment" }
  );

  // Sticky exec:remote label still applies when comment has no execution flag
  assert.equal(
    resolveExecutionSelection({
      commentText: "@mac-antigravity 做 review 和 编译",
      issueLabels: stickyLabels,
      projectsConfig: { defaultExecution: "local-cli" },
    }).execution,
    "remote"
  );

  // Linear Markdown escaping + macOS/iOS Smart Dashes + Chinese punctuation boundaries
  assert.equal(
    parseExecutionDirective({ texts: ["@mac-antigravity \\--mac 你来编译"] }).execution,
    "local-cli"
  );
  assert.equal(
    parseExecutionDirective({ texts: ["@mac-antigravity --local\\_cli 你来编译"] }).execution,
    "local-cli"
  );
  assert.deepEqual(
    parseModelDirective({ texts: ["@mac-antigravity --neon\\:xhigh，帮我看下"] }),
    { model: "gemini-4-neon-xhigh", effort: "xhigh", source: "directive" }
  );
  assert.equal(
    parseExecutionDirective({ texts: ["@mac-antigravity —mac 你来编译"] }).execution,
    "local-cli"
  );
  assert.equal(
    parseExecutionDirective({ texts: ["@mac-antigravity –exec local 你来编译"] }).execution,
    "local-cli"
  );
  assert.deepEqual(
    parseModelDirective({ texts: ["@mac-antigravity —neon:high 你来编译"] }),
    { model: "gemini-4-neon-high", effort: "high", source: "directive" }
  );
  assert.equal(
    parseExecutionDirective({ texts: ["请用--mac编译"] }).execution,
    "local-cli"
  );

  // Explicit --effort overrides model suffix in the same comment
  assert.deepEqual(
    parseModelDirective({ texts: ["@mac-antigravity --neon-high --effort low 速查"] }),
    { model: "gemini-4-neon-low", effort: "low", source: "directive" }
  );

  // Issue description --neon-high keeps its embedded effort over lower-priority issue label effort:low
  assert.deepEqual(
    resolveModelSelection({
      issueDescription: "Default --neon-high for this ticket",
      issueLabels: [{ name: "effort:low" }],
    }),
    { model: "gemini-4-neon-high", effort: "high", source: "directive" }
  );

  // Retired bracket syntax (raw or Linear-escaped) is NOT parsed
  assert.equal(parseExecutionDirective({ texts: ["@mac-antigravity [mac]"] }).execution, "");
  assert.equal(parseExecutionDirective({ texts: ["@mac-antigravity \\[mac\\]"] }).execution, "");
  assert.equal(parseExecutionDirective({ texts: ["@mac-antigravity [exec: local]"] }).execution, "");
  assert.equal(parseModelDirective({ texts: ["@mac-antigravity [opus] [model: neon]"] }).model, "");

  // False-positive immunity checks:
  // 1) Prose dashes & Chinese em-dashes must NOT trigger
  assert.equal(parseExecutionDirective({ texts: ["中文说明——remote 对比"] }).execution, "");
  assert.equal(parseExecutionDirective({ texts: ["本地—remote对比"] }).execution, "");
  assert.equal(parseExecutionDirective({ texts: ["Design — local first"] }).execution, "");
  assert.equal(parseExecutionDirective({ texts: ["Design—local"] }).execution, "");
  // 2) URLs and compound CLI flags must NOT trigger
  assert.equal(parseExecutionDirective({ texts: ["See https://example.com/--mac"] }).execution, "");
  assert.equal(parseExecutionDirective({ texts: ["Run --remote-host racknerd --local-storage"] }).execution, "");
  assert.equal(parseExecutionDirective({ texts: ["Test --mac-pro build"] }).execution, "");
  // 3) Standalone --cli and --high/--max must NOT hijack execution/effort
  assert.equal(parseExecutionDirective({ texts: ["Fix --cli output format"] }).execution, "");
  assert.equal(parseExecutionDirective({ texts: ["--exec cli Fix output format"] }).execution, "local-cli");
  assert.equal(parseModelDirective({ texts: ["Pass --high --max 10"] }).effort, "");
  // 4) Inline code, fenced code blocks, and quotes still ignored
  assert.equal(parseExecutionDirective({ texts: ["`--mac`\n> --local\n```\n--remote\n```"] }).execution, "");
});

test("AgyStreamJsonParser handles split chunks, non-JSON warning lines, tool steps, and PR metadata extraction", () => {
  const seenTools = [];
  let seenConv = null;
  const parser = new AgyStreamJsonParser({
    onInit: ({ conversationId }) => {
      seenConv = conversationId;
    },
    onToolStep: (summary) => seenTools.push(summary),
  });
  parser.push("warning: benign stderr/stdout line\n");
  parser.push('{"event":"init","conversation_id":"conv-stream-1"}\n{"event":"step_up');
  parser.push(
    'date","step_update":{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"parameters":{"CommandLine":"curl -H \'Authorization: Bearer supersecret123456\' https://api.test"}}}}\n'
  );
  parser.push(
    '{"event":"result","result":{"conversation_id":"conv-stream-1","status":"SUCCESS","response":"Done: https://github.com/ReyYang/yubai/pull/165"}}\n'
  );
  parser.finish();

  assert.equal(seenConv, "conv-stream-1");
  assert.equal(seenTools.length, 1);
  assert.equal(seenTools[0].action, "Running command");
  assert.ok(seenTools[0].parameter.includes("Bearer [REDACTED]"));
  assert.ok(!seenTools[0].parameter.includes("supersecret123456"));

  const env = parser.getEnvelope("");
  assert.equal(env.status, "SUCCESS");
  const prMeta = extractLocalPrMetadata(env.response, []);
  assert.equal(prMeta.prNumber, 165);
  assert.equal(prMeta.prRepo, "ReyYang/yubai");
  assert.equal(prMeta.externalUrls.length, 1);
});

test("Real Edge + Real Cloud EdgeRunner E2E: cloud remote launch -> callback response -> late watcher action rejected 409 & stopped -> Turn 2 follow-up succeeds", async () => {
  const harness = await createRealEdgeHarness({ issueLabels: [] });
  const sendCloudWebhook = async (payload, deliveryId) => {
    const raw = JSON.stringify({
      type: "AgentSessionEvent",
      webhookTimestamp: harness.nowFn(),
      ...payload,
    });
    const req = new Request("https://bridge.example.com/webhooks/linear", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "linear-delivery": deliveryId,
        "linear-signature": signLinear(harness.env.LINEAR_WEBHOOK_SECRET, raw),
      },
      body: raw,
    });
    const res = await harness.handler(req, harness.env, null);
    assert.equal(res.status, 200);
    return res.json();
  };

  const launchCalls = [];
  const watcherStarts = [];
  const watcherStops = [];
  const activeWatchers = new Map();
  const fakeWatcher = {
    active: activeWatchers,
    activeCount: () => activeWatchers.size,
    start(args) {
      watcherStarts.push(args);
      activeWatchers.set(args.agentSessionId, args);
    },
    stop(sid) {
      watcherStops.push(sid);
      activeWatchers.delete(sid);
    },
    stopAll() {
      activeWatchers.clear();
    },
  };

  const runner = new EdgeRunner({
    config: {
      edge: {
        baseUrl: "https://bridge.example.com",
        runnerSecret: harness.env.RUNNER_SHARED_SECRET,
        runnerId: "cloud-e2e-runner",
        targets: ["cloud"],
      },
      launcher: { agyBin: "agy", remoteMode: "accept-edits", maxConcurrentLaunches: 2 },
      router: { mode: "rules" },
      watcher: { enabled: true },
      projectsConfig: {
        defaultExecution: "remote",
        projects: [
          {
            key: "yubai",
            name: "yubai",
            remoteProject: "remote-yubai-id",
            githubRepo: "ReyYang/yubai",
            linear: { projectNames: ["yubai"] },
          },
        ],
      },
    },
    launcher: {
      async launchNew(args) {
        launchCalls.push({ kind: "new", ...args });
        return { conversationId: "cloud-conv-1", aceUvmId: "uvm-1" };
      },
      async resume(args) {
        launchCalls.push({ kind: "resume", ...args });
        return { conversationId: args.conversationId };
      },
      async cancel() {
        return { ok: true };
      },
    },
    watcher: fakeWatcher,
    workflowLoader: { load: async () => null },
    memoryClient: { prefetchContext: async () => null },
    fetchImpl: harness.edgeFetch,
    nowFn: harness.nowFn,
    logger: { log() {}, info() {}, warn: console.warn, error: console.error },
  });

  // Turn 1 dispatch -> Edge queues -> Cloud Runner launches & starts watcher
  await sendCloudWebhook(
    {
      action: "created",
      agentSession: {
        id: "sess-cloud-e2e-1",
        issue: { id: "issue-yhu-8", identifier: "YHU-8", title: "Cloud design" },
        comment: { body: "@Antigravity --neon:high 做设计" },
      },
    },
    "del-cloud-1"
  );
  await runner.pollOnce({ waitForJobs: true });
  assert.equal(launchCalls.length, 1);
  assert.equal(launchCalls[0].model, "gemini-4-neon-high");
  assert.equal(watcherStarts.length, 1);
  assert.equal((await harness.store.getSession("sess-cloud-e2e-1")).status, SESSION_STATUS.ACTIVE);

  // Extract v2 callback URL + token from prompt
  const cbUrlMatch = launchCalls[0].prompt.match(/(https:\/\/bridge\.example\.com\/api\/sessions\/[^\s`'"\\]+)/);
  const cbTokenMatch = launchCalls[0].prompt.match(/Authorization:\s*Bearer\s+([A-Za-z0-9._-]+)/);
  assert.ok(cbUrlMatch && cbTokenMatch, "Expected callback URL and bearer token in cloud prompt");
  const cbUrl = cbUrlMatch[1];
  const cbToken = cbTokenMatch[1];

  // Cloud agent finishes via direct callback
  const cbRes = await harness.edgeFetch(cbUrl, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cbToken}` },
    body: JSON.stringify({ type: "response", body: "云端设计完成！" }),
  });
  assert.equal(cbRes.status, 200);
  assert.equal((await harness.store.getSession("sess-cloud-e2e-1")).status, SESSION_STATUS.COMPLETE);

  // Late watcher buffered action arrives right after callback -> MUST be rejected with 409 (never reactivate Stop button!)
  const lateAct = await runner.linearProxy.createAgentActivity({
    agentSessionId: "sess-cloud-e2e-1",
    content: { type: "action", action: "Ran 5 commands", parameter: "gh pr edit" },
  });
  assert.equal(lateAct.success, false);
  assert.equal(lateAct.terminal, true);

  // Next poll stops the watcher cleanly
  await runner.pollOnce({ waitForJobs: true });
  assert.ok(watcherStops.includes("sess-cloud-e2e-1"));
  assert.equal(fakeWatcher.activeCount(), 0);

  // Turn 2 follow-up succeeds cleanly and starts a fresh watcher
  await sendCloudWebhook(
    {
      action: "prompted",
      agentSession: {
        id: "sess-cloud-e2e-1",
        issue: { id: "issue-yhu-8", identifier: "YHU-8", title: "Cloud design" },
      },
      agentActivity: { content: { type: "prompt", body: "选 1A 2A 继续" } },
    },
    "del-cloud-2"
  );
  await runner.pollOnce({ waitForJobs: true });
  assert.equal(launchCalls.length, 2);
  assert.equal(launchCalls[1].kind, "resume");
  assert.equal(launchCalls[1].conversationId, "cloud-conv-1");
  assert.equal(watcherStarts.length, 2);
  assert.equal((await harness.store.getSession("sess-cloud-e2e-1")).status, SESSION_STATUS.ACTIVE);
});


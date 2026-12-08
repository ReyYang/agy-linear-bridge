import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { D1BridgeStore } from "../edge/d1-store.mjs";
import {
  createEdgeWorkerHandler,
  maybeAutoTransitionIssueState,
  pickWorkflowState,
} from "../edge/worker.mjs";
import { LinearClient } from "../linear-client.mjs";
import { createSessionCallbackToken } from "../webhook.mjs";

function createSqliteD1Binding() {
  const sqlite = new DatabaseSync(":memory:");
  class PreparedStatement {
    constructor(sql, boundValues = []) {
      this.sql = sql;
      this.boundValues = boundValues;
    }
    bind(...values) {
      for (const v of values) {
        if (v === undefined) throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported");
      }
      return new PreparedStatement(this.sql, values);
    }
    async first(colName) {
      const row = sqlite.prepare(this.sql).get(...this.boundValues) ?? null;
      if (!row) return null;
      return colName ? (row[colName] ?? null) : row;
    }
    async all() {
      const results = sqlite.prepare(this.sql).all(...this.boundValues);
      return { success: true, results, meta: {} };
    }
    async run() {
      const info = sqlite.prepare(this.sql).run(...this.boundValues);
      return {
        success: true,
        meta: { changes: Number(info.changes || 0), last_row_id: Number(info.lastInsertRowid || 0) },
      };
    }
  }
  return {
    prepare: (sql) => new PreparedStatement(sql),
    async batch(statements) {
      const out = [];
      sqlite.exec("BEGIN");
      try {
        for (const st of statements) {
          out.push(/^\s*SELECT\b/i.test(st.sql) ? await st.all() : await st.run());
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

const TEAM_STATES = [
  { id: "st-backlog", name: "Backlog", type: "backlog", position: 1 },
  { id: "st-todo", name: "Todo", type: "unstarted", position: 2 },
  { id: "st-progress", name: "In Progress", type: "started", position: 3 },
  { id: "st-review", name: "In Review", type: "started", position: 4 },
  { id: "st-done", name: "Done", type: "completed", position: 5 },
  { id: "st-canceled", name: "Canceled", type: "canceled", position: 6 },
];

test("LinearClient getIssueStateInfo & updateIssueState send expected GraphQL operations", async () => {
  const calls = [];
  const client = new LinearClient({
    tokenManager: { getAccessToken: async () => "tok-123" },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (body.query.includes("IssueStateInfo")) {
        return Response.json({
          data: {
            issue: {
              id: "iss-1",
              state: { id: "st-todo", name: "Todo", type: "unstarted" },
              team: { id: "t-1", key: "ENG", states: { nodes: TEAM_STATES } },
            },
          },
        });
      }
      if (body.query.includes("IssueUpdateState")) {
        return Response.json({
          data: {
            issueUpdate: {
              success: true,
              issue: { id: "iss-1", state: { id: body.variables.input.stateId, name: "In Review", type: "started" } },
            },
          },
        });
      }
      throw new Error("unexpected query");
    },
  });

  const info = await client.getIssueStateInfo("iss-1");
  assert.equal(info.state.id, "st-todo");
  assert.equal(info.team.states.nodes.length, 6);

  const updated = await client.updateIssueState("iss-1", "st-review");
  assert.equal(updated.success, true);
  assert.equal(calls[1].variables.input.stateId, "st-review");
});

test("pickWorkflowState and maybeAutoTransitionIssueState handle exact match, fallbacks, merged->Done, Done reopen, and Canceled protection", async () => {
  assert.equal(pickWorkflowState(TEAM_STATES, "In Progress", "start")?.id, "st-progress");
  assert.equal(pickWorkflowState(TEAM_STATES, "In Review", "complete")?.id, "st-review");
  assert.equal(pickWorkflowState(TEAM_STATES, "Done", "merged")?.id, "st-done");

  // Fallback when team renames "Done" to "Shipped"
  const customDoneStates = TEAM_STATES.map((s) =>
    s.id === "st-done" ? { ...s, name: "Shipped" } : s
  );
  assert.equal(pickWorkflowState(customDoneStates, "Done", "merged")?.id, "st-done");

  // Fallback when team has no "In Review" state -> first completed state ("Done")
  const noReviewStates = TEAM_STATES.filter((s) => s.name !== "In Review");
  assert.equal(pickWorkflowState(noReviewStates, "In Review", "complete")?.id, "st-done");

  const cfg = {
    linearWorkflow: {
      autoUpdateState: true,
      startState: "In Progress",
      completeState: "In Review",
      mergedState: "Done",
    },
  };

  const stateChanges = [];
  let mockedCurrentState = { id: "st-done", name: "Done", type: "completed" };
  const linearClient = {
    async getIssueStateInfo() {
      return { id: "iss-1", state: mockedCurrentState, team: { states: { nodes: TEAM_STATES } } };
    },
    async updateIssueState(id, stateId) {
      stateChanges.push({ id, stateId });
      return { success: true };
    },
  };

  // Terminal Done must NOT be downgraded to In Review by late completion
  const doneSkip = await maybeAutoTransitionIssueState({
    linearClient,
    issueId: "iss-1",
    phase: "complete",
    cfg,
  });
  assert.equal(doneSkip.reason, "already_terminal");
  assert.equal(stateChanges.length, 0);

  // Starting new/follow-up work on a Done issue reopens it to In Progress
  const reopenFromDone = await maybeAutoTransitionIssueState({
    linearClient,
    issueId: "iss-1",
    phase: "start",
    isFollowUp: false,
    cfg,
  });
  assert.equal(reopenFromDone.updated, true);
  assert.equal(reopenFromDone.stateId, "st-progress");

  // Canceled / Duplicate issues are never auto-reopened or auto-completed
  mockedCurrentState = { id: "st-canceled", name: "Canceled", type: "canceled" };
  const canceledSkip = await maybeAutoTransitionIssueState({
    linearClient,
    issueId: "iss-1",
    phase: "start",
    isFollowUp: true,
    cfg,
  });
  assert.equal(canceledSkip.reason, "already_terminal");
  const canceledMergeSkip = await maybeAutoTransitionIssueState({
    linearClient,
    issueId: "iss-1",
    phase: "merged",
    cfg,
  });
  assert.equal(canceledMergeSkip.reason, "already_terminal");

  // Follow-up or new assignment from In Review -> moves back to In Progress
  mockedCurrentState = { id: "st-review", name: "In Review", type: "started" };
  const reopen = await maybeAutoTransitionIssueState({
    linearClient,
    issueId: "iss-1",
    phase: "start",
    isFollowUp: true,
    cfg,
  });
  assert.equal(reopen.updated, true);
  assert.equal(reopen.stateId, "st-progress");

  // PR merged from In Review -> moves to Done
  const merged = await maybeAutoTransitionIssueState({
    linearClient,
    issueId: "iss-1",
    phase: "merged",
    cfg,
  });
  assert.equal(merged.updated, true);
  assert.equal(merged.stateId, "st-done");
});

test("Edge Worker updates runner-backed issue workflow state across start -> review -> progress -> review and isolates/matches claude-routine PRs in D1", async () => {
  const db = createSqliteD1Binding();
  let nowMs = 1_760_000_000_000;
  const nowFn = () => nowMs;
  const env = {
    DB: db,
    PUBLIC_BASE_URL: "https://bridge.example.com",
    LINEAR_CLIENT_ID: "cloud-cid",
    LINEAR_CLIENT_SECRET: "cloud-csec",
    LINEAR_WEBHOOK_SECRET: "cloud-wh-sec",
    CLAUDE_LINEAR_CLIENT_ID: "claude-cid",
    CLAUDE_LINEAR_CLIENT_SECRET: "claude-csec",
    CLAUDE_LINEAR_WEBHOOK_SECRET: "claude-wh-sec",
    GITHUB_WEBHOOK_SECRET: "gh-wh-sec",
    RUNNER_SHARED_SECRET: "runner-sec",
  };

  let currentIssueState = { id: "st-todo", name: "Todo", type: "unstarted" };
  const stateMutations = [];
  const fetchMock = async (url, init) => {
    if (String(url) === "https://api.linear.app/graphql") {
      const { query, variables } = JSON.parse(init.body);
      if (query.includes("IssueContext")) {
        return Response.json({
          data: {
            issue: {
              id: variables.id,
              identifier: "YHU-42",
              title: "Verify Linear workflow auto-state",
              state: currentIssueState,
              team: { id: "t-yhu", key: "YHU", name: "YHU", states: { nodes: TEAM_STATES } },
              project: { id: "p-1", name: "sample-app", slugId: "sample-app" },
              labels: { nodes: [] },
            },
          },
        });
      }
      if (query.includes("IssueStateInfo")) {
        return Response.json({
          data: {
            issue: {
              id: variables.id,
              state: currentIssueState,
              team: { id: "t-yhu", key: "YHU", states: { nodes: TEAM_STATES } },
            },
          },
        });
      }
      if (query.includes("IssueUpdateState")) {
        const next = TEAM_STATES.find((s) => s.id === variables.input.stateId);
        stateMutations.push(next.name);
        currentIssueState = next;
        return Response.json({
          data: { issueUpdate: { success: true, issue: { id: variables.id, state: next } } },
        });
      }
      if (query.includes("AgentActivityCreate")) {
        return Response.json({
          data: { agentActivityCreate: { success: true, agentActivity: { id: "act-1" } } },
        });
      }
      if (query.includes("AgentSessionUpdate")) {
        return Response.json({
          data: { agentSessionUpdate: { success: true, agentSession: { id: variables.id } } },
        });
      }
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const bg = [];
  const handler = createEdgeWorkerHandler({ fetchImpl: fetchMock, nowFn });
  const callEdge = async (urlPath, init = {}) => {
    const res = await handler(new Request(`https://bridge.example.com${urlPath}`, init), env, {
      waitUntil(p) {
        bg.push(p);
      },
    });
    while (bg.length > 0) {
      await Promise.all(bg.splice(0, bg.length));
    }
    return res;
  };

  // Seed cloud OAuth token
  await callEdge("/api/runner/bootstrap", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer runner-sec" },
    body: JSON.stringify({
      target: "cloud",
      token: { accessToken: "cloud-lin-tok", refreshToken: "r", expiresAt: nowMs + 3_600_000, authMode: "oauth" },
    }),
  });

  // 1) Initial webhook to /webhooks/linear -> Todo transitions to In Progress
  const createdRaw = Buffer.from(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "created",
      webhookTimestamp: nowMs,
      agentSession: {
        id: "ase-cloud-state-1",
        creator: { id: "h1", name: "User", app: false },
        issue: { id: "iss-42", identifier: "YHU-42", title: "Verify Linear workflow auto-state" },
      },
    }),
    "utf8"
  );
  const whRes = await callEdge("/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "del-c-1",
      "Linear-Signature": signLinear("cloud-wh-sec", createdRaw),
    },
    body: createdRaw,
  });
  assert.equal(whRes.status, 200);
  assert.deepEqual(stateMutations, ["In Progress"]);

  const poll1 = await (
    await callEdge("/api/runner/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer runner-sec" },
      body: JSON.stringify({
        runnerId: "vps-runner",
        targets: ["cloud"],
        hydrateActiveSessions: true,
      }),
    })
  ).json();
  assert.equal(poll1.jobs.length, 1);
  assert.equal(poll1.jobs[0].target, "cloud");

  // Runner completes job as active launch (no response yet -> stays In Progress)
  await callEdge(`/api/runner/jobs/${poll1.jobs[0].id}/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer runner-sec" },
    body: JSON.stringify({
      status: "completed",
      agentSessionId: "ase-cloud-state-1",
      sessionPatch: {
        execution: "remote",
        githubRepo: "acme-org/sample-app",
        agyConversationId: "conv-edge-42",
        status: "active",
      },
    }),
  });
  assert.deepEqual(stateMutations, ["In Progress"]);

  // Elicitation does NOT move issue to In Review
  const cbTok = createSessionCallbackToken({ agentSessionId: "ase-cloud-state-1", secret: "cloud-wh-sec" });
  await callEdge("/api/sessions/ase-cloud-state-1/activity", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cbTok}` },
    body: JSON.stringify({ type: "elicitation", body: "Which port?" }),
  });
  assert.deepEqual(stateMutations, ["In Progress"]);

  // 2) Callback sends `response` -> transitions In Progress -> In Review
  await callEdge("/api/sessions/ase-cloud-state-1/activity", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cbTok}` },
    body: JSON.stringify({
      type: "response",
      body: "Implemented: https://github.com/acme-org/sample-app/pull/88",
    }),
  });
  assert.deepEqual(stateMutations, ["In Progress", "In Review"]);

  // 3) Follow-up comment while In Review -> moves back to In Progress, then job completion response moves back to In Review
  nowMs += 2_000;
  const promptRaw = Buffer.from(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "prompted",
      webhookTimestamp: nowMs,
      agentSession: { id: "ase-cloud-state-1", creator: { id: "h1", name: "User", app: false }, issue: { id: "iss-42", identifier: "YHU-42" } },
      agentActivity: { id: "act-p2", type: "prompt", body: "Update README too" },
    }),
    "utf8"
  );
  await callEdge("/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "del-c-2",
      "Linear-Signature": signLinear("cloud-wh-sec", promptRaw),
    },
    body: promptRaw,
  });
  assert.deepEqual(stateMutations, ["In Progress", "In Review", "In Progress"]);

  const poll2 = await (
    await callEdge("/api/runner/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer runner-sec" },
      body: JSON.stringify({ runnerId: "vps-runner", targets: ["cloud"] }),
    })
  ).json();
  assert.equal(poll2.jobs.length, 1);

  await callEdge(`/api/runner/jobs/${poll2.jobs[0].id}/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer runner-sec" },
    body: JSON.stringify({
      status: "completed",
      agentSessionId: "ase-cloud-state-1",
      linearActivity: { content: { type: "response", body: "Updated README" } },
    }),
  });
  assert.deepEqual(stateMutations, ["In Progress", "In Review", "In Progress", "In Review"]);

  // 3b) GitHub PR merged -> transitions In Review -> Done
  const mergeBody = Buffer.from(
    JSON.stringify({
      action: "closed",
      repository: { full_name: "acme-org/sample-app" },
      pull_request: {
        number: 88,
        merged: true,
        merge_commit_sha: "merge-sha-88",
        merged_by: { login: "alice" },
        html_url: "https://github.com/acme-org/sample-app/pull/88",
        title: "feat(YHU-42): implement auto-state",
        head: { ref: "antigravity/yhu-42", sha: "head-sha-88" },
      },
    }),
    "utf8"
  );
  const mergeRes = await callEdge("/webhooks/github", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": "gh-del-merge-88",
      "X-Hub-Signature-256": signGitHub("gh-wh-sec", mergeBody),
    },
    body: mergeBody,
  });
  assert.equal(mergeRes.status, 200);
  assert.deepEqual(stateMutations, ["In Progress", "In Review", "In Progress", "In Review", "Done"]);

  // 3c) New follow-up after Done -> reopens Done -> In Progress
  nowMs += 2_000;
  const reopenRaw = Buffer.from(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "prompted",
      webhookTimestamp: nowMs,
      agentSession: { id: "ase-cloud-state-1", creator: { id: "h1", name: "User", app: false }, issue: { id: "iss-42", identifier: "YHU-42" } },
      agentActivity: { id: "act-p3", type: "prompt", body: "One small follow-up fix" },
    }),
    "utf8"
  );
  await callEdge("/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "del-c-3",
      "Linear-Signature": signLinear("cloud-wh-sec", reopenRaw),
    },
    body: reopenRaw,
  });
  assert.deepEqual(stateMutations, [
    "In Progress",
    "In Review",
    "In Progress",
    "In Review",
    "Done",
    "In Progress",
  ]);

  // 3d) Even if the session was manually stopped, merging its PR still moves the issue to Done
  const storeForStop = new D1BridgeStore(db, { nowFn });
  await storeForStop.upsertSession("ase-cloud-state-1", { status: "stopped" });
  const mergeBody2 = Buffer.from(
    JSON.stringify({
      action: "closed",
      repository: { full_name: "acme-org/sample-app" },
      pull_request: {
        number: 89,
        merged: true,
        merge_commit_sha: "merge-sha-89",
        merged_by: { login: "alice" },
        html_url: "https://github.com/acme-org/sample-app/pull/89",
        title: "fix(YHU-42): follow-up fix",
        head: { ref: "antigravity/yhu-42-followup", sha: "head-sha-89" },
      },
    }),
    "utf8"
  );
  const mergeRes2 = await callEdge("/webhooks/github", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": "gh-del-merge-89",
      "X-Hub-Signature-256": signGitHub("gh-wh-sec", mergeBody2),
    },
    body: mergeBody2,
  });
  assert.equal(mergeRes2.status, 200);
  assert.deepEqual(stateMutations, [
    "In Progress",
    "In Review",
    "In Progress",
    "In Review",
    "Done",
    "In Progress",
    "Done",
  ]);

  // 4) D1BridgeStore: claude-routine session without agyConversationId is excluded from watcher hydration and matched by PR lookup
  const store = new D1BridgeStore(db, { nowFn });
  await store.upsertSession("ase-claude-routine-pr", {
    appKey: "claude",
    target: "claude",
    execution: "claude-routine",
    claudeSessionId: "session_01RoutinePr",
    prRepo: "acme-org/sample-app",
    prNumber: 90,
    prUrl: "https://github.com/acme-org/sample-app/pull/90",
    prBranch: "feat/yhu-90",
    status: "complete",
  });
  const watchables = await store.listActiveWatchableSessions({ targets: ["cloud", "claude"] });
  assert.equal(watchables.some((s) => s.linearSessionId === "ase-claude-routine-pr"), false);

  const matchedPrSession = await store.findByPullRequest({
    repo: "acme-org/sample-app",
    prNumber: 90,
  });
  assert.equal(matchedPrSession?.linearSessionId, "ase-claude-routine-pr");
  assert.equal(matchedPrSession?.claudeSessionId, "session_01RoutinePr");
});

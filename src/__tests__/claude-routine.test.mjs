import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildClaudeRoutineDispatchText,
  buildClaudeRoutineGitHubFeedbackText,
  DEFAULT_CLAUDE_ROUTINE_BETA,
  DEFAULT_CLAUDE_ROUTINE_VERSION,
  extractRepoHints,
  fireClaudeRoutine,
  MAX_ROUTINE_FIRE_TEXT_CHARS,
  resolveRoutineFireUrl,
} from "../edge/claude-routine.mjs";
import { D1BridgeStore } from "../edge/d1-store.mjs";
import { createEdgeWorkerHandler } from "../edge/worker.mjs";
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
];

test("resolveRoutineFireUrl handles explicit URLs, routine IDs, custom API base, and invalid values", () => {
  assert.equal(
    resolveRoutineFireUrl({
      fireUrl: " https://api.anthropic.com/v1/claude_code/routines/rtn_123/fire ",
    }),
    "https://api.anthropic.com/v1/claude_code/routines/rtn_123/fire"
  );
  assert.equal(
    resolveRoutineFireUrl({ routineId: "rtn_abc" }),
    "https://api.anthropic.com/v1/claude_code/routines/rtn_abc/fire"
  );
  assert.equal(
    resolveRoutineFireUrl({
      routineId: "rtn/special",
      apiBaseUrl: "https://proxy.example.com/",
    }),
    "https://proxy.example.com/v1/claude_code/routines/rtn%2Fspecial/fire"
  );
  assert.equal(resolveRoutineFireUrl({ fireUrl: "javascript:alert(1)" }), "");
  assert.equal(resolveRoutineFireUrl({}), "");
});

test("extractRepoHints deduplicates repos across existing PR, tags, URLs, and project name", () => {
  const hints = extractRepoHints({
    existing: { prRepo: "acme-org/web-app" },
    issueContext: {
      title: "Fix bug in https://github.com/Acme-Org/web-app.git",
      description: "Also check [repo: acme-org/api-core]",
      team: { name: "Platform" },
      project: { name: "Customer Portal" },
    },
    comment: { body: "See https://github.com/acme-org/shared-lib/pull/9" },
    promptContext: "Work on [repo=acme-org/shared-lib]",
  });

  assert.deepEqual(hints.repos, [
    "acme-org/web-app",
    "acme-org/shared-lib",
    "acme-org/api-core",
  ]);
  assert.equal(hints.projectName, "Customer Portal");
  assert.equal(hints.teamName, "Platform");

  const repoProject = extractRepoHints({
    issueContext: { project: { name: "acme-org/direct-repo" } },
  });
  assert.deepEqual(repoProject.repos, ["acme-org/direct-repo"]);
});

test("buildClaudeRoutineDispatchText formats new, follow-up PR context, and preserves callback under 65k cap", () => {
  const callback = {
    agentSessionId: "ase-1",
    callbackUrl: "https://bridge.example.com/api/sessions/ase-1/activity",
    callbackToken: "tok-callback-secret",
  };

  const initialText = buildClaudeRoutineDispatchText({
    event: {
      creator: { displayName: "Alice" },
      comment: { body: "[repo: acme-org/app-one] Please fix tests." },
    },
    issueContext: {
      identifier: "ENG-10",
      title: "Fix flaky worker test",
      branchName: "eng-10-fix-flaky",
      url: "https://linear.app/eng/issue/ENG-10",
      state: { name: "Todo" },
      team: { name: "Engineering" },
      labels: { nodes: [{ name: "bug" }] },
      description: "Tests fail intermittently.",
    },
    sessionCallback: callback,
    isFollowUp: false,
  });

  assert.match(initialText, /# \[New Linear Issue\] ENG-10: Fix flaky worker test/);
  assert.match(initialText, /Suggested Branch.*eng-10-fix-flaky/);
  assert.match(initialText, /gh api repos\/acme-org\/app-one\/pulls/);
  assert.match(initialText, /Authorization: Bearer tok-callback-secret/);
  assert.match(initialText, /NEVER commit, write into source\/docs files/);

  const followUpText = buildClaudeRoutineDispatchText({
    event: {
      promptBody: "Also update CHANGELOG.md on the existing PR.",
    },
    issueContext: {
      identifier: "ENG-10",
      title: "Fix flaky worker test",
      description: "X".repeat(75_000),
      comments: {
        nodes: [{ user: { displayName: "Bob" }, body: "Y".repeat(10_000) }],
      },
    },
    existing: {
      prUrl: "https://github.com/acme-org/app-one/pull/77",
      prRepo: "acme-org/app-one",
      prNumber: 77,
      prBranch: "eng-10-fix-flaky",
      claudeSessionUrl: "https://claude.ai/code/session_01prev",
    },
    sessionCallback: callback,
    isFollowUp: true,
  });

  assert.ok(followUpText.length <= MAX_ROUTINE_FIRE_TEXT_CHARS);
  assert.match(followUpText, /# \[Linear Follow-up\] ENG-10/);
  assert.match(followUpText, /https:\/\/github\.com\/acme-org\/app-one\/pull\/77/);
  assert.match(followUpText, /eng-10-fix-flaky/);
  assert.match(followUpText, /Check out the existing PR branch and push new commits/);
  assert.match(followUpText, /Authorization: Bearer tok-callback-secret/);
});

test("buildClaudeRoutineGitHubFeedbackText formats ci_failure and pr_review payloads", () => {
  const callback = {
    callbackUrl: "https://bridge.example.com/api/sessions/ase-1/activity",
    callbackToken: "cb-tok",
  };
  const ciText = buildClaudeRoutineGitHubFeedbackText({
    ghEvent: {
      kind: "ci_failure",
      repo: "acme-org/app-one",
      name: "unit-tests",
      conclusion: "failure",
      headSha: "deadbeef",
      detailsUrl: "https://github.com/acme-org/app-one/runs/1",
      branch: "feat-1",
      summary: "1 test failed",
    },
    session: { prNumber: 55, prUrl: "https://github.com/acme-org/app-one/pull/55", issueIdentifier: "ENG-5" },
    attempts: 2,
    maxRounds: 3,
    sessionCallback: callback,
  });
  assert.match(ciText, /\[GitHub CI Failure\] ENG-5/);
  assert.match(ciText, /Auto-Fix Round\*\*: 2\/3/);
  assert.match(ciText, /unit-tests/);

  const reviewText = buildClaudeRoutineGitHubFeedbackText({
    ghEvent: {
      kind: "pr_review_comment",
      repo: "acme-org/app-one",
      prNumber: 55,
      prUrl: "https://github.com/acme-org/app-one/pull/55",
      branch: "feat-1",
      reviewer: "alice",
      filePath: "src/app.js",
      line: 18,
      body: "Handle null case here.",
      commentUrl: "https://github.com/acme-org/app-one/pull/55#discussion_r9",
    },
    session: { issueIdentifier: "ENG-5" },
    attempts: 1,
    maxRounds: 3,
    sessionCallback: callback,
  });
  assert.match(reviewText, /\[GitHub PR Review Feedback\] ENG-5/);
  assert.match(reviewText, /src\/app\.js:18/);
  assert.match(reviewText, /Handle null case here\./);
});

test("fireClaudeRoutine sends required headers/body and redacts token from HTTP errors", async () => {
  const requests = [];
  const res = await fireClaudeRoutine({
    fireUrl: "https://api.anthropic.com/v1/claude_code/routines/rtn_1/fire",
    token: "sk-ant-oat01-supersecret",
    text: "Run task",
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return Response.json({
        type: "routine_fire",
        claude_code_session_id: "session_01RoutineRun",
        claude_code_session_url: "https://claude.ai/code/session_01RoutineRun",
      });
    },
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.headers.Authorization, "Bearer sk-ant-oat01-supersecret");
  assert.equal(requests[0].init.headers["anthropic-beta"], DEFAULT_CLAUDE_ROUTINE_BETA);
  assert.equal(requests[0].init.headers["anthropic-version"], DEFAULT_CLAUDE_ROUTINE_VERSION);
  assert.equal(JSON.parse(requests[0].init.body).text, "Run task");
  assert.equal(res.sessionId, "session_01RoutineRun");
  assert.equal(res.sessionUrl, "https://claude.ai/code/session_01RoutineRun");

  await assert.rejects(
    () =>
      fireClaudeRoutine({
        fireUrl: "https://api.anthropic.com/v1/claude_code/routines/rtn_1/fire",
        token: "sk-ant-oat01-secret-leak",
        text: "Run task",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ error: { message: "bad token sk-ant-oat01-secret-leak" } }),
            { status: 401 }
          ),
      }),
    (err) => {
      assert.match(err.message, /401/);
      assert.ok(!err.message.includes("sk-ant-oat01-secret-leak"));
      assert.match(err.message, /\[redacted\]/);
      return true;
    }
  );
});

test("Edge Worker triggers Routine /fire directly, transitions states, persists PR branch, handles GitHub feedback, and skips runner queue", async () => {
  const db = createSqliteD1Binding();
  let nowMs = 1_760_100_000_000;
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
    CLAUDE_ROUTINE_FIRE_URL: "https://api.anthropic.com/v1/claude_code/routines/rtn_live/fire",
    CLAUDE_ROUTINE_TOKEN: "sk-ant-oat01-routine-tok",
    GITHUB_WEBHOOK_SECRET: "gh-wh-sec",
    RUNNER_SHARED_SECRET: "runner-sec",
  };

  let currentIssueState = { id: "st-todo", name: "Todo", type: "unstarted" };
  const stateMutations = [];
  const linearActivities = [];
  const sessionUpdates = [];
  const routineFires = [];
  let fireCounter = 0;

  const fetchMock = async (url, init) => {
    const urlStr = String(url);
    if (urlStr === "https://api.linear.app/graphql") {
      const { query, variables } = JSON.parse(init.body);
      if (query.includes("IssueContext")) {
        return Response.json({
          data: {
            issue: {
              id: variables.id,
              identifier: "YHU-99",
              title: "Routine migration",
              branchName: "yhu-99-routine-migration",
              state: currentIssueState,
              team: { id: "t-yhu", key: "YHU", name: "YHU", states: { nodes: TEAM_STATES } },
              project: { id: "p-1", name: "acme-org/sample-app", slugId: "sample-app" },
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
        linearActivities.push(variables.input.content);
        return Response.json({
          data: { agentActivityCreate: { success: true, agentActivity: { id: `act-${linearActivities.length}` } } },
        });
      }
      if (query.includes("AgentSessionUpdate")) {
        sessionUpdates.push(variables.input);
        return Response.json({
          data: { agentSessionUpdate: { success: true, agentSession: { id: variables.id } } },
        });
      }
      if (query.includes("Viewer")) {
        return Response.json({
          data: {
            viewer: { id: "u-claude", name: "Claude", displayName: "Claude", app: true },
            organization: { id: "org-1", name: "Acme", urlKey: "acme" },
          },
        });
      }
    }

    if (urlStr === env.CLAUDE_ROUTINE_FIRE_URL) {
      fireCounter += 1;
      const body = JSON.parse(init.body);
      routineFires.push({
        headers: init.headers,
        text: body.text,
      });
      return Response.json({
        type: "routine_fire",
        claude_code_session_id: `session_01Fire${fireCounter}`,
        claude_code_session_url: `https://claude.ai/code/session_01Fire${fireCounter}`,
      });
    }

    throw new Error(`Unexpected fetch: ${urlStr}`);
  };

  const bg = [];
  const handler = createEdgeWorkerHandler({
    fetchImpl: fetchMock,
    exchangeCodeFn: async () => ({
      access_token: "claude-oauth-tok",
      refresh_token: "claude-oauth-ref",
      expires_in: 3600,
    }),
    nowFn,
  });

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

  // OAuth start -> callback verifies HTML mentions Routine config & no outbound runner needed
  const oauthStart = await callEdge("/apps/claude/oauth/start");
  assert.equal(oauthStart.status, 302);
  const oauthState = new URL(oauthStart.headers.get("location")).searchParams.get("state");
  const oauthCb = await callEdge(`/apps/claude/oauth/callback?code=code-1&state=${encodeURIComponent(oauthState)}`);
  assert.equal(oauthCb.status, 200);
  const oauthHtml = await oauthCb.text();
  assert.match(oauthHtml, /CLAUDE_ROUTINE_FIRE_URL/);
  assert.match(oauthHtml, /no outbound runner needed/);

  const health = await (await callEdge("/health")).json();
  assert.equal(health.apps.claude.executionMode, "anthropic-routine");
  assert.equal(health.apps.claude.authConfigured, true);
  assert.equal(health.apps.claude.webhookConfigured, true);
  assert.equal(health.apps.claude.routineConfigured, true);
  assert.equal(health.apps.claude.runnerOnline, null);

  // 1) Created webhook -> In Progress + direct /fire + zero pending jobs
  const createdRaw = Buffer.from(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "created",
      webhookTimestamp: nowMs,
      agentSession: {
        id: "ase-routine-1",
        creator: { id: "h1", name: "User", app: false },
        issue: { id: "iss-99", identifier: "YHU-99", title: "Routine migration" },
      },
    }),
    "utf8"
  );
  const wh1 = await callEdge("/apps/claude/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "del-r-1",
      "Linear-Signature": signLinear("claude-wh-sec", createdRaw),
    },
    body: createdRaw,
  });
  assert.equal(wh1.status, 200);
  assert.deepEqual(stateMutations, ["In Progress"]);
  assert.equal(routineFires.length, 1);
  assert.equal(routineFires[0].headers.Authorization, "Bearer sk-ant-oat01-routine-tok");
  assert.match(routineFires[0].text, /\[New Linear Issue\] YHU-99/);

  const poll1 = await (
    await callEdge("/api/runner/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer runner-sec" },
      body: JSON.stringify({ runnerId: "vps-runner", targets: ["claude"] }),
    })
  ).json();
  assert.equal(poll1.jobs.length, 0);

  const store = new D1BridgeStore(db, { nowFn });
  const savedAfterCreate = await store.getSession("ase-routine-1");
  assert.equal(savedAfterCreate.execution, "claude-routine");
  assert.equal(savedAfterCreate.claudeSessionId, "session_01Fire1");
  assert.equal(savedAfterCreate.claudeSessionUrl, "https://claude.ai/code/session_01Fire1");
  assert.equal(
    sessionUpdates.at(-1)?.externalUrls?.some((u) => u.url === "https://claude.ai/code/session_01Fire1"),
    true
  );

  // 2) Callback response with PR URL + prBranch -> In Review + prUrl/prBranch saved
  const cbTok = createSessionCallbackToken({ agentSessionId: "ase-routine-1", secret: "claude-wh-sec" });
  const cbRes = await callEdge("/api/sessions/ase-routine-1/activity", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cbTok}` },
    body: JSON.stringify({
      type: "response",
      body: "Done: https://github.com/acme-org/sample-app/pull/101",
      prBranch: "yhu-99-routine-migration",
    }),
  });
  assert.equal(cbRes.status, 200);
  assert.deepEqual(stateMutations, ["In Progress", "In Review"]);
  const savedAfterResp = await store.getSession("ase-routine-1");
  assert.equal(savedAfterResp.prUrl, "https://github.com/acme-org/sample-app/pull/101");
  assert.equal(savedAfterResp.prBranch, "yhu-99-routine-migration");

  // 3) Follow-up prompt -> back to In Progress + /fire includes existing PR URL & branch
  nowMs += 2_000;
  const promptRaw = Buffer.from(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "prompted",
      webhookTimestamp: nowMs,
      agentSession: {
        id: "ase-routine-1",
        creator: { id: "h1", name: "User", app: false },
        issue: { id: "iss-99", identifier: "YHU-99" },
      },
      agentActivity: { id: "act-p2", type: "prompt", body: "Please also add edge tests" },
    }),
    "utf8"
  );
  await callEdge("/apps/claude/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "del-r-2",
      "Linear-Signature": signLinear("claude-wh-sec", promptRaw),
    },
    body: promptRaw,
  });
  assert.deepEqual(stateMutations, ["In Progress", "In Review", "In Progress"]);
  assert.equal(routineFires.length, 2);
  assert.match(routineFires[1].text, /\[Linear Follow-up\] YHU-99/);
  assert.match(routineFires[1].text, /https:\/\/github\.com\/acme-org\/sample-app\/pull\/101/);
  assert.match(routineFires[1].text, /yhu-99-routine-migration/);

  // 4) GitHub pr_review & ci_failure -> direct /fire + 0 pending runner jobs
  const ghReviewRaw = Buffer.from(
    JSON.stringify({
      action: "submitted",
      repository: { full_name: "acme-org/sample-app" },
      pull_request: {
        number: 101,
        html_url: "https://github.com/acme-org/sample-app/pull/101",
        head: { ref: "yhu-99-routine-migration" },
      },
      review: {
        id: 777,
        state: "changes_requested",
        body: "Rename variable",
        user: { login: "alice", type: "User" },
        html_url: "https://github.com/acme-org/sample-app/pull/101#pullrequestreview-777",
      },
    }),
    "utf8"
  );
  await callEdge("/webhooks/github", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "pull_request_review",
      "X-GitHub-Delivery": "gh-r-rev-1",
      "X-Hub-Signature-256": signGitHub("gh-wh-sec", ghReviewRaw),
    },
    body: ghReviewRaw,
  });
  assert.equal(routineFires.length, 3);
  assert.match(routineFires[2].text, /\[GitHub PR Review Feedback\] YHU-99/);
  assert.match(routineFires[2].text, /Rename variable/);

  const ghCiRaw = Buffer.from(
    JSON.stringify({
      action: "completed",
      repository: { full_name: "acme-org/sample-app" },
      check_run: {
        name: "ci-lint",
        conclusion: "failure",
        head_sha: "cafebabe",
        html_url: "https://github.com/acme-org/sample-app/runs/9",
        pull_requests: [{ number: 101, head: { ref: "yhu-99-routine-migration" } }],
      },
    }),
    "utf8"
  );
  await callEdge("/webhooks/github", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "check_run",
      "X-GitHub-Delivery": "gh-r-ci-1",
      "X-Hub-Signature-256": signGitHub("gh-wh-sec", ghCiRaw),
    },
    body: ghCiRaw,
  });
  assert.equal(routineFires.length, 4);
  assert.match(routineFires[3].text, /\[GitHub CI Failure\] YHU-99/);
  assert.match(routineFires[3].text, /ci-lint/);

  const poll2 = await (
    await callEdge("/api/runner/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer runner-sec" },
      body: JSON.stringify({ runnerId: "vps-runner", targets: ["claude"] }),
    })
  ).json();
  assert.equal(poll2.jobs.length, 0);

  // 5) Stop signal on Claude session -> clean stop response, zero runner stop jobs
  nowMs += 2_000;
  const stopRaw = Buffer.from(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "stopped",
      webhookTimestamp: nowMs,
      agentSession: {
        id: "ase-routine-1",
        creator: { id: "h1", name: "User", app: false },
        issue: { id: "iss-99", identifier: "YHU-99" },
      },
    }),
    "utf8"
  );
  await callEdge("/apps/claude/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "del-r-stop",
      "Linear-Signature": signLinear("claude-wh-sec", stopRaw),
    },
    body: stopRaw,
  });
  const stopMsg = linearActivities.at(-1);
  assert.equal(stopMsg.type, "response");
  assert.match(stopMsg.body, /Cloudflare Edge has locked further callbacks\./);
  assert.ok(!stopMsg.body.includes("Runner"));
  const stoppedSession = await store.getSession("ase-routine-1");
  assert.equal(stoppedSession.status, "stopped");
  assert.equal(await store.countPendingJobs(), 0);
});

test("Edge Worker reports clean error activity when Claude Routine secrets are unconfigured", async () => {
  const db = createSqliteD1Binding();
  const nowMs = 1_760_200_000_000;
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

  const activities = [];
  const bg = [];
  const handler = createEdgeWorkerHandler({
    fetchImpl: async (url, init) => {
      if (String(url) === "https://api.linear.app/graphql") {
        const { query, variables } = JSON.parse(init.body);
        if (query.includes("AgentActivityCreate")) {
          activities.push(variables.input.content);
          return Response.json({
            data: { agentActivityCreate: { success: true, agentActivity: { id: "act-err-1" } } },
          });
        }
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
    nowFn: () => nowMs,
  });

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

  await callEdge("/api/runner/bootstrap", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer runner-sec" },
    body: JSON.stringify({
      target: "claude",
      token: { accessToken: "tok", refreshToken: "r", expiresAt: nowMs + 3_600_000, authMode: "oauth" },
    }),
  });

  const health = await (await callEdge("/health")).json();
  assert.equal(health.apps.claude.executionMode, "anthropic-routine");
  assert.equal(health.apps.claude.routineConfigured, false);

  const whRaw = Buffer.from(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "created",
      webhookTimestamp: nowMs,
      agentSession: {
        id: "ase-unconfigured-1",
        creator: { id: "h1", name: "User", app: false },
        issue: { id: "iss-1", identifier: "YHU-1", title: "Test" },
      },
    }),
    "utf8"
  );
  const res = await callEdge("/apps/claude/webhooks/linear", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Linear-Delivery": "del-u-1",
      "Linear-Signature": signLinear("claude-wh-sec", whRaw),
    },
    body: whRaw,
  });
  assert.equal(res.status, 200);
  assert.equal(activities.at(-1)?.type, "error");
  assert.match(activities.at(-1)?.body, /CLAUDE_ROUTINE_FIRE_URL \/ CLAUDE_ROUTINE_TOKEN/);
});

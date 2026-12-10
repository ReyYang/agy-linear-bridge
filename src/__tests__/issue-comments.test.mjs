import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildClaudeRoutineDispatchText,
  MAX_ROUTINE_FIRE_TEXT_CHARS,
} from "../edge/claude-routine.mjs";
import { D1TokenStore } from "../edge/d1-store.mjs";
import { createEdgeWorkerHandler } from "../edge/worker.mjs";
import {
  compactIssueContextComments,
  formatIssueCommentsBlock,
  normalizeIssueComments,
  resolveCommentAuthor,
  resolveThreadRootCommentId,
} from "../issue-comments.mjs";
import { buildDispatchPrompt, buildFollowUpPrompt } from "../launcher.mjs";
import { LinearClient } from "../linear-client.mjs";
import { EdgeRunner } from "../runner.mjs";
import { extractPromptAnchors } from "../watcher.mjs";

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

function createFakeSpawnProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.kill = () => {
    proc.killed = true;
    return true;
  };
  return proc;
}

test("LinearClient.getIssueContext queries latest 25 comments with parentId, createdAt, user, and botActor", async () => {
  let capturedQuery = "";
  const client = new LinearClient({
    tokenManager: { async getAccessToken() { return "tok-1"; } },
    fetchImpl: async (_url, init) => {
      capturedQuery = JSON.parse(init.body).query;
      return Response.json({
        data: {
          issue: {
            id: "iss-17",
            identifier: "YHU-17",
            comments: { nodes: [] },
          },
        },
      });
    },
  });

  await client.getIssueContext("iss-17");
  assert.match(capturedQuery, /comments\s*\(\s*first:\s*25\s*,\s*orderBy:\s*createdAt\s*\)/);
  for (const field of ["parentId", "createdAt", "botActor {", "userDisplayName"]) {
    assert.ok(capturedQuery.includes(field), `Expected ISSUE_CONTEXT_QUERY to include ${field}`);
  }
});

test("normalizeIssueComments sorts Linear newest-first comments chronologically, filters placeholders, and resolves botActor authors", () => {
  const linearNewestFirst = [
    {
      id: "c-4",
      parentId: "c-root-claude",
      createdAt: "2026-12-10T06:02:04.924Z",
      user: { displayName: "Yuhui Yang", name: "Yuhui Yang" },
      body: "做了 review，你看看",
    },
    {
      id: "c-3",
      parentId: "c-root-mac",
      createdAt: "2026-12-10T05:55:05.119Z",
      user: null,
      botActor: { id: "bot-1", name: "GitHub Checks", type: "integration" },
      body: "CI reported 2 failures.",
    },
    {
      id: "c-2",
      parentId: null,
      createdAt: "2026-12-10T05:45:33.217Z",
      user: null,
      botActor: { type: "workflow", userDisplayName: "External Reviewer" },
      body: "Triggered review.",
    },
    {
      id: "c-root-claude",
      parentId: null,
      createdAt: "2026-12-10T05:35:20.347Z",
      user: { displayName: "Linear" },
      body: "This thread is for an agent session with claude.",
    },
  ];

  const normalized = normalizeIssueComments({ comments: { nodes: linearNewestFirst } });
  assert.equal(normalized.length, 3);
  assert.deepEqual(
    normalized.map((c) => c.id),
    ["c-2", "c-3", "c-4"]
  );
  assert.deepEqual(
    normalized.map((c) => c.author),
    ["External Reviewer", "GitHub Checks", "Yuhui Yang"]
  );
  assert.equal(resolveThreadRootCommentId({ id: "reply-1", parentId: "root-1" }), "root-1");
  assert.equal(resolveThreadRootCommentId({ id: "reply-1", parent: { id: "root-2" } }), "root-2");
  assert.equal(resolveThreadRootCommentId({ id: "root-3" }), "root-3");
  assert.equal(resolveCommentAuthor({ botActor: { name: "Linear Bot" } }), "Linear Bot");
});

test("compactIssueContextComments keeps newest 25 non-placeholder comments and bounds oversized bodies for D1", () => {
  const nodes = [];
  for (let i = 1; i <= 30; i += 1) {
    nodes.push({
      id: `c-${i}`,
      createdAt: new Date(Date.UTC(2026, 11, 10, 0, i, 0)).toISOString(),
      user: { displayName: `User ${i}` },
      body: i === 30 ? "L".repeat(20_000) : `Comment #${i}`,
    });
  }
  // Reverse to mimic Linear newest-first order
  nodes.reverse();
  nodes.push({
    id: "c-placeholder",
    createdAt: "2026-12-10T00:00:01Z",
    user: { displayName: "Linear" },
    body: "This thread is for an agent session with claude.",
  });

  const compacted = compactIssueContextComments({ id: "iss-1", comments: { nodes } });
  assert.equal(compacted.comments.nodes.length, 25);
  assert.equal(compacted.comments.nodes[0].id, "c-6");
  assert.equal(compacted.comments.nodes.at(-1).id, "c-30");
  assert.ok(compacted.comments.nodes.at(-1).body.length <= 12_000);
  assert.match(compacted.comments.nodes.at(-1).body, /\[truncated\]$/);

  const withoutComments = { id: "iss-2", title: "Plain" };
  assert.equal(compactIssueContextComments(withoutComments), withoutComments);
});

test("formatIssueCommentsBlock packs newest comments first under budget and deduplicates only the latest matching trigger body", () => {
  const comments = [];
  for (let i = 1; i <= 15; i += 1) {
    comments.push({
      id: `c-${i}`,
      createdAt: new Date(Date.UTC(2026, 11, 10, 1, i, 0)).toISOString(),
      user: { displayName: `Author ${i}` },
      body: i === 5 || i === 15 ? "继续" : `Note ${i}: ` + "A".repeat(400),
    });
  }
  // Supply in Linear newest-first order
  const reversed = [...comments].reverse();

  const res = formatIssueCommentsBlock(reversed, {
    excludeExactLatestBody: "继续",
    maxComments: 20,
    maxPerCommentChars: 1_000,
    maxTotalChars: 1_600,
  });

  // c-15 ("继续") is excluded as duplicate trigger; newest remaining c-14, c-13, c-12 should be kept
  assert.ok(res.text.includes("Author 14"));
  assert.ok(res.text.includes("Note 14:"));
  assert.ok(res.text.includes("Author 13"));
  assert.ok(!res.text.includes("Note 1:"));
  assert.ok(res.omittedCount > 0);
  assert.match(res.text, /^_\(Omitted \d+ older comment\(s\) to fit context budget\)_/);
  assert.ok(res.text.length <= 1_600);
  // Chronological order preserved among kept comments (13 before 14)
  assert.ok(res.text.indexOf("Author 13") < res.text.indexOf("Author 14"));

  // Verify earlier duplicate "继续" (c-5) is NOT dropped when budget allows all comments
  const allRes = formatIssueCommentsBlock(reversed, {
    excludeExactLatestBody: "继续",
    maxComments: 20,
    maxPerCommentChars: 1_000,
    maxTotalChars: 20_000,
  });
  assert.equal(allRes.totalMatchedCount, 14);
  assert.ok(allRes.text.includes("Author 5"));
  assert.ok(!allRes.text.includes("Author 15"));
});

test("buildClaudeRoutineDispatchText preserves full ~3200-char cross-thread review chronologically and protects prompt/comments under 65k cap", () => {
  const longReviewBody = [
    "### 结论",
    "当前不可合并——检出 2 个必须修复的问题。",
    "",
    "### 二、必须修复项（阻塞合并）",
    "1. CategoryIconTests.swift 断言写错为 .acctWallet，应改为 .incSalary；SettingsComponents.swift 同步修复。",
    "   " + "详细上下文说明 ".repeat(220),
    "2. 新增 FixedFlowIconTests.swift 未运行 python3 scripts/generate-project.py 同步到 Yubai.xcodeproj（SECOND_BLOCKER_MARKER）。",
  ].join("\n");
  assert.ok(longReviewBody.length > 2_000, "review fixture should exceed legacy 1500-char cap");

  // Linear newest-first ordering
  const linearNewestFirst = [
    {
      id: "c-prompt",
      parentId: "c-claude-root",
      createdAt: "2026-12-10T06:02:04.924Z",
      user: { displayName: "Yuhui Yang" },
      body: "做了 review，你看看",
    },
    {
      id: "c-mac-review",
      parentId: "c-mac-root",
      createdAt: "2026-12-10T05:55:05.119Z",
      user: { displayName: "Mac-Antigravity" },
      body: longReviewBody,
    },
    {
      id: "c-mac-root",
      parentId: null,
      createdAt: "2026-12-10T05:45:33.217Z",
      user: { displayName: "Yuhui Yang" },
      body: "@mac-antigravity 你来 review 并编译一下",
    },
    {
      id: "c-claude-pr",
      parentId: "c-claude-root",
      createdAt: "2026-12-10T05:44:26.572Z",
      user: { displayName: "Claude" },
      body: "已开 PR #170。",
    },
    {
      id: "c-claude-root",
      parentId: null,
      createdAt: "2026-12-10T05:35:20.347Z",
      user: { displayName: "Linear" },
      body: "This thread is for an agent session with claude.",
    },
  ];

  const payload = buildClaudeRoutineDispatchText({
    event: {
      promptBody: "做了 review，你看看",
      comment: { id: "c-claude-root", body: "This thread is for an agent session with claude." },
    },
    issueContext: {
      identifier: "YHU-17",
      title: "统一固定收支图标回退规则",
      description: "D".repeat(75_000),
      comments: { nodes: linearNewestFirst },
    },
    existing: {
      prUrl: "https://github.com/ReyYang/yubai/pull/170",
      prRepo: "ReyYang/yubai",
      prNumber: 170,
      prBranch: "fix/yhu-17-fixed-flow-fallback-icon",
    },
    sessionCallback: {
      agentSessionId: "ase-17",
      callbackUrl: "https://bridge.example.com/api/sessions/ase-17/activity",
      callbackToken: "tok-yhu-17",
    },
    isFollowUp: true,
  });

  assert.ok(payload.length <= MAX_ROUTINE_FIRE_TEXT_CHARS);
  assert.ok(payload.includes("## Recent Comments"));
  assert.ok(payload.includes("SECOND_BLOCKER_MARKER"), "second review blocker must not be truncated");
  assert.ok(payload.includes("### Claude (2026-12-10T05:44:26Z)"));
  assert.ok(payload.includes("### Mac-Antigravity (2026-12-10T05:55:05Z)"));
  assert.ok(
    payload.indexOf("已开 PR #170。") < payload.indexOf("SECOND_BLOCKER_MARKER"),
    "comments must be rendered chronologically (oldest -> newest)"
  );
  assert.ok(!payload.includes("This thread is for an agent session with claude."));
  // Current trigger prompt appears once in Latest Trigger Prompt, not duplicated in Recent Comments
  assert.equal(payload.split("做了 review，你看看").length - 1, 1);
  assert.ok(payload.includes("## Latest Trigger Prompt\n做了 review，你看看"));
  assert.ok(payload.includes("Authorization: Bearer tok-yhu-17"));
});

test("buildDispatchPrompt and buildFollowUpPrompt include cross-thread comments without duplicating current thread or breaking watcher anchors", () => {
  const issueContext = {
    identifier: "YHU-17",
    title: "统一固定收支图标回退规则",
    description: "Issue description",
    comments: {
      nodes: [
        {
          id: "c-claude-fix",
          parentId: "root-claude",
          createdAt: "2026-12-10T06:27:56Z",
          user: { displayName: "Claude" },
          body: "两条 review 都已修，推到 PR #170（88e75aa）。",
        },
        {
          id: "c-mac-self-reply",
          parentId: "root-mac",
          createdAt: "2026-12-10T05:55:05Z",
          user: { displayName: "Mac-Antigravity" },
          body: "MY_OWN_PREVIOUS_LONG_REVIEW_SHOULD_NOT_REPEAT",
        },
        {
          id: "root-mac",
          parentId: null,
          createdAt: "2026-12-10T05:45:33Z",
          user: { displayName: "Yuhui Yang" },
          body: "@mac-antigravity 你来 review",
        },
        {
          id: "c-standalone",
          parentId: null,
          createdAt: "2026-12-10T05:50:00Z",
          user: { displayName: "Yuhui Yang" },
          body: "补充：记得检查 iOS 26 模拟器。",
        },
      ],
    },
  };

  // 1) Initial dispatch with fallback XML includes recent comments while skipping triggering comment
  const fallbackDispatch = buildDispatchPrompt({
    issueContext,
    comment: { id: "root-mac", body: "@mac-antigravity 你来 review" },
    promptContext: "",
    project: { name: "yubai" },
  });
  assert.ok(fallbackDispatch.includes("## Recent Issue Comments"));
  assert.ok(fallbackDispatch.includes("两条 review 都已修"));
  assert.ok(fallbackDispatch.includes("补充：记得检查 iOS 26 模拟器。"));
  assert.equal(fallbackDispatch.split("@mac-antigravity 你来 review").length - 1, 1);

  // 2) Initial dispatch with native XML skips comments already present in XML
  const nativeDispatch = buildDispatchPrompt({
    issueContext,
    comment: { id: "root-mac", body: "@mac-antigravity 你来 review" },
    promptContext: '<issue identifier="YHU-17"><comment>补充：记得检查 iOS 26 模拟器。</comment></issue>',
    project: { name: "yubai" },
  });
  assert.equal(nativeDispatch.split("补充：记得检查 iOS 26 模拟器。").length - 1, 1);
  assert.ok(nativeDispatch.includes("两条 review 都已修"));

  // 3) Follow-up excludes same thread ("root-mac"), includes Claude thread + standalone comment,
  //    and keeps watcher promptAnchor on the user's first line & promptTail on closing XML tag.
  const followUp = buildFollowUpPrompt({
    issueIdentifier: "YHU-17",
    comment: { body: "Claude 修完了，你再跑一遍测试确认" },
    promptContext: "",
    issueContext,
    threadRootCommentId: "root-mac",
    sessionCallback: {
      agentSessionId: "ase-mac-1",
      callbackUrl: "https://bridge.example.com/api/sessions/ase-mac-1/activity",
      callbackToken: "tok-secret-1",
    },
  });

  assert.ok(followUp.startsWith("Claude 修完了，你再跑一遍测试确认"));
  assert.ok(followUp.includes("两条 review 都已修，推到 PR #170（88e75aa）。"));
  assert.ok(followUp.includes("补充：记得检查 iOS 26 模拟器。"));
  assert.ok(!followUp.includes("MY_OWN_PREVIOUS_LONG_REVIEW_SHOULD_NOT_REPEAT"));
  assert.ok(!followUp.includes("@mac-antigravity 你来 review"));
  assert.ok(followUp.includes("<other_issue_comments>"));
  assert.ok(followUp.includes("</other_issue_comments>"));

  const { promptAnchor, promptTail } = extractPromptAnchors(followUp);
  assert.equal(promptAnchor, "Claude 修完了，你再跑一遍测试确认");
  assert.equal(promptTail, "</other_issue_comments>");
});

test("Real Edge + Mac EdgeRunner E2E persists threadRootCommentId and passes only cross-thread comments on Turn-2 follow-up", async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-comments-e2e-"));
  try {
    const db = createSqliteD1Binding();
    let nowMs = 1_796_800_000_000;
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
      RUNNER_SHARED_SECRET: "runner-shared-secret",
      LINEAR_AUTO_UPDATE_STATE: "false",
    };

    const macTokens = new D1TokenStore(db, { nowFn, key: "linear_oauth_token:mac" });
    await macTokens.save({
      accessToken: "lin-mac-tok",
      refreshToken: "lin-mac-ref",
      expiresAt: nowMs + 3_600_000,
    });

    let currentComments = [
      {
        id: "root-mac-thread",
        parentId: null,
        createdAt: "2026-12-10T05:45:33Z",
        user: { displayName: "Yuhui Yang" },
        body: "@mac-antigravity 来 review PR #170",
      },
    ];

    const linearFetch = async (_url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : {};
      const query = String(body.query || "");
      if (query.includes("agentActivityCreate")) {
        return Response.json({
          data: { agentActivityCreate: { success: true, agentActivity: { id: "act-1" } } },
        });
      }
      if (query.includes("agentSessionUpdate")) {
        return Response.json({
          data: { agentSessionUpdate: { success: true, agentSession: { id: body.variables.id } } },
        });
      }
      if (query.includes("issue(id:")) {
        return Response.json({
          data: {
            issue: {
              id: "iss-yhu-17",
              identifier: "YHU-17",
              title: "Icon fallback",
              description: "Fix fallback icon",
              project: { id: "proj-1", name: "yubai", slugId: "yubai" },
              labels: { nodes: [] },
              comments: { nodes: currentComments },
            },
          },
        });
      }
      return Response.json({ data: {} });
    };

    const handler = createEdgeWorkerHandler({ fetchImpl: linearFetch, nowFn });
    const edgeFetch = async (url, init = {}) => handler(new Request(String(url), init), env, null);

    const spawnedPrompts = [];
    const spawnImpl = (_bin, args) => {
      const pIdx = args.indexOf("-p");
      spawnedPrompts.push(pIdx >= 0 ? args[pIdx + 1] : "");
      const proc = createFakeSpawnProcess();
      queueMicrotask(() => {
        proc.stdout.emit(
          "data",
          JSON.stringify({ event: "init", conversation_id: "local-conv-yhu-17" }) + "\n"
        );
        proc.stdout.emit(
          "data",
          JSON.stringify({ event: "result", response: "Review complete." }) + "\n"
        );
        proc.emit("close", 0, null);
      });
      return proc;
    };

    const runner = new EdgeRunner({
      config: {
        edge: {
          baseUrl: "https://bridge.example.com",
          runnerSecret: env.RUNNER_SHARED_SECRET,
          runnerId: "mac-comments-runner",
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
              localCwd: tmpRepo,
              linear: { projectNames: ["yubai"], labels: ["yubai"] },
            },
          ],
        },
      },
      fetchImpl: edgeFetch,
      workflowLoader: { load: async () => null },
      memoryClient: { prefetchContext: async () => null },
      spawnImpl,
      nowFn,
      logger: { log() {}, info() {}, warn() {}, error() {} },
    });

    const postMacWebhook = async (payload, deliveryId) => {
      const raw = JSON.stringify({ type: "AgentSessionEvent", webhookTimestamp: nowMs, ...payload });
      const res = await handler(
        new Request("https://bridge.example.com/apps/mac/webhooks/linear", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "linear-delivery": deliveryId,
            "linear-signature": signLinear(env.MAC_LINEAR_WEBHOOK_SECRET, raw),
          },
          body: raw,
        }),
        env,
        null
      );
      assert.equal(res.status, 200);
    };

    // Turn 1: creates Mac session bound to root-mac-thread
    await postMacWebhook(
      {
        action: "created",
        agentSession: {
          id: "ase-mac-17",
          issue: { id: "iss-yhu-17", identifier: "YHU-17" },
          comment: { id: "root-mac-thread", body: "@mac-antigravity 来 review PR #170" },
        },
      },
      "del-c-1"
    );
    await runner.pollOnce({ waitForJobs: true });
    assert.equal(spawnedPrompts.length, 1);

    // Turn 2: Claude replied in another thread AND Mac already has its own reply in root-mac-thread.
    // Even if the prompted webhook omits agentSession.comment, persisted threadRootCommentId filters out Mac's own thread.
    nowMs += 5_000;
    currentComments = [
      {
        id: "c-claude-2",
        parentId: "root-claude-thread",
        createdAt: "2026-12-10T06:27:56Z",
        user: { displayName: "Claude" },
        body: "CROSS_THREAD_CLAUDE_FIX_88E75AA",
      },
      {
        id: "c-mac-1",
        parentId: "root-mac-thread",
        createdAt: "2026-12-10T05:55:05Z",
        user: { displayName: "Mac-Antigravity" },
        body: "SAME_THREAD_OLD_MAC_REVIEW",
      },
      {
        id: "root-mac-thread",
        parentId: null,
        createdAt: "2026-12-10T05:45:33Z",
        user: { displayName: "Yuhui Yang" },
        body: "@mac-antigravity 来 review PR #170",
      },
    ];

    await postMacWebhook(
      {
        action: "prompted",
        agentSession: {
          id: "ase-mac-17",
          issue: { id: "iss-yhu-17", identifier: "YHU-17" },
        },
        agentActivity: { id: "act-follow-1", type: "prompt", body: "再复检一下最新提交" },
      },
      "del-c-2"
    );
    await runner.pollOnce({ waitForJobs: true });
    assert.equal(spawnedPrompts.length, 2);
    assert.ok(spawnedPrompts[1].startsWith("再复检一下最新提交"));
    assert.ok(spawnedPrompts[1].includes("CROSS_THREAD_CLAUDE_FIX_88E75AA"));
    assert.ok(!spawnedPrompts[1].includes("SAME_THREAD_OLD_MAC_REVIEW"));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("Edge Worker Claude Routine follow-up fetches ISSUE_CONTEXT_QUERY comments and forwards full cross-thread review to /fire", async () => {
  const db = createSqliteD1Binding();
  const nowMs = 1_796_810_000_000;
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
    CLAUDE_ROUTINE_TOKEN: "sk-ant-oat01-test-tok",
    RUNNER_SHARED_SECRET: "runner-shared-secret",
    LINEAR_AUTO_UPDATE_STATE: "false",
  };

  const claudeTokens = new D1TokenStore(db, { nowFn, key: "linear_oauth_token:claude" });
  await claudeTokens.save({
    accessToken: "lin-claude-tok",
    refreshToken: "lin-claude-ref",
    expiresAt: nowMs + 3_600_000,
  });

  const longMacReview =
    "1. CategoryIconTests 断言写错。\n" +
    "详细说明 ".repeat(600) +
    "\n2. FixedFlowIconTests 未同步到 project.pbxproj（E2E_BLOCKER_2）。";
  assert.ok(longMacReview.length > 2_800);

  let seenIssueQuery = "";
  const routineFires = [];

  const fetchMock = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === "https://api.linear.app/graphql") {
      const { query, variables } = JSON.parse(init.body);
      if (query.includes("IssueContext")) {
        seenIssueQuery = query;
        return Response.json({
          data: {
            issue: {
              id: variables.id,
              identifier: "YHU-17",
              title: "统一固定收支图标回退规则",
              branchName: "fix/yhu-17-fixed-flow-fallback-icon",
              description: "Fix fallback icons.",
              team: { id: "t-1", key: "YHU", name: "YHU", states: { nodes: [] } },
              project: { id: "p-1", name: "ReyYang/yubai", slugId: "yubai" },
              labels: { nodes: [] },
              comments: {
                nodes: [
                  {
                    id: "c-ask",
                    parentId: "c-root-claude",
                    createdAt: "2026-12-10T06:02:04.924Z",
                    user: { id: "u-1", name: "Yuhui Yang", displayName: "Yuhui Yang" },
                    botActor: null,
                    body: "做了 review，你看看",
                  },
                  {
                    id: "c-review",
                    parentId: "c-root-mac",
                    createdAt: "2026-12-10T05:55:05.119Z",
                    user: { id: "u-mac", name: "Mac-Antigravity", displayName: "Mac-Antigravity" },
                    botActor: null,
                    body: longMacReview,
                  },
                  {
                    id: "c-root-claude",
                    parentId: null,
                    createdAt: "2026-12-10T05:35:20.347Z",
                    user: { id: "u-lin", name: "Linear", displayName: "Linear" },
                    botActor: null,
                    body: "This thread is for an agent session with claude.",
                  },
                ],
              },
            },
          },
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
    if (urlStr === env.CLAUDE_ROUTINE_FIRE_URL) {
      routineFires.push(JSON.parse(init.body).text);
      return Response.json({
        type: "routine_fire",
        claude_code_session_id: "session_01E2E",
        claude_code_session_url: "https://claude.ai/code/session_01E2E",
      });
    }
    throw new Error(`Unexpected fetch: ${urlStr}`);
  };

  const bg = [];
  const handler = createEdgeWorkerHandler({ fetchImpl: fetchMock, nowFn });
  const rawBody = Buffer.from(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "prompted",
      webhookTimestamp: nowMs,
      agentSession: {
        id: "ase-claude-17",
        creator: { id: "u-1", name: "Yuhui Yang", app: false },
        issue: { id: "iss-17", identifier: "YHU-17" },
        comment: { id: "c-root-claude", body: "This thread is for an agent session with claude." },
      },
      agentActivity: { id: "act-p1", type: "prompt", body: "做了 review，你看看" },
    }),
    "utf8"
  );

  const res = await handler(
    new Request("https://bridge.example.com/apps/claude/webhooks/linear", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Linear-Delivery": "del-claude-17",
        "Linear-Signature": signLinear(env.CLAUDE_LINEAR_WEBHOOK_SECRET, rawBody),
      },
      body: rawBody,
    }),
    env,
    {
      waitUntil(p) {
        bg.push(p);
      },
    }
  );
  assert.equal(res.status, 200);
  while (bg.length > 0) {
    await Promise.all(bg.splice(0, bg.length));
  }

  assert.match(seenIssueQuery, /comments\s*\(\s*first:\s*25\s*,\s*orderBy:\s*createdAt\s*\)/);
  assert.equal(routineFires.length, 1);
  assert.ok(routineFires[0].includes("E2E_BLOCKER_2"));
  assert.ok(routineFires[0].includes("### Mac-Antigravity (2026-12-10T05:55:05Z)"));
  assert.ok(!routineFires[0].includes("This thread is for an agent session with claude."));
  assert.equal(routineFires[0].split("做了 review，你看看").length - 1, 1);
});

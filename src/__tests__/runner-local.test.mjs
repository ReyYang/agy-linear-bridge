import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProjectsConfig } from "../config.mjs";
import { EdgeRunner, resolveDefaultLocalBridgeEnvPaths } from "../runner.mjs";

test("EdgeRunner executes execution=local projects via local agy bridge and resumes follow-ups", async () => {
  const prevToken = process.env.LOCAL_AGY_BRIDGE_TOKEN;
  const prevTimeout = process.env.LOCAL_AGY_TIMEOUT_SEC;
  process.env.LOCAL_AGY_BRIDGE_TOKEN = "test-local-token";
  delete process.env.LOCAL_AGY_TIMEOUT_SEC;

  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method: init.method || "GET", headers: init.headers, body });

    if (String(url).endsWith("/run")) {
      return new Response(
        JSON.stringify({
          ok: true,
          jobId: "job-1",
          status: "done",
          conversationId: body.conversationId || "local-conv-42",
          response: body.conversationId ? "LOCAL_FOLLOWUP_DONE" : "LOCAL_INITIAL_DONE",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const runner = new EdgeRunner({
      config: {
        publicBaseUrl: "https://edge.example.com",
        edge: { baseUrl: "https://edge.example.com", runnerSecret: "runner-secret" },
        launcher: { agyBin: "agy", remoteMode: "accept-edits" },
        router: { mode: "rules" },
        projectsConfig: {
          projects: [
            {
              key: "infra-local",
              name: "Local Mac & Infra Ops",
              execution: "local",
              localBridgeUrl: "http://127.0.0.1:18765",
              localCwd: "/Users/eziosnone",
              localSession: "ops",
              mode: "auto",
              linear: { labels: ["local-mac"] },
            },
          ],
        },
      },
      fetchImpl,
      logger: { info() {}, warn() {}, error() {} },
    });

    await runner._handleLinearDispatchJob(
      "job-init",
      "sess-1",
      {
        event: { action: "created", promptBody: "Check ADB devices" },
        issueContext: {
          id: "iss-1",
          identifier: "OPS-1",
          title: "Check ADB devices",
          labels: { nodes: [{ name: "local-mac" }] },
        },
      },
      null
    );

    const runCall = calls.find((c) => c.url === "http://127.0.0.1:18765/run");
    assert.ok(runCall, "expected POST to local agy bridge /run");
    assert.equal(runCall.headers.Authorization, "Bearer test-local-token");
    assert.equal(runCall.body.session, "ops");
    assert.equal(runCall.body.cwd, "/Users/eziosnone");
    assert.equal(runCall.body.timeoutSec, 3600);

    const completeCall = calls.find((c) => c.url.includes("/api/runner/jobs/job-init/complete"));
    assert.ok(completeCall, "expected job complete callback");
    assert.equal(completeCall.body.sessionPatch.execution, "local");
    assert.equal(completeCall.body.sessionPatch.localTimeoutSec, 3600);
    assert.equal(completeCall.body.sessionPatch.agyConversationId, "local-conv-42");
    assert.equal(completeCall.body.linearActivity.content.type, "response");
    assert.equal(completeCall.body.linearActivity.content.body, "LOCAL_INITIAL_DONE");

    await runner._handleLinearDispatchJob(
      "job-follow",
      "sess-1",
      {
        event: { action: "prompted", promptBody: "Now restart bridge" },
        issueContext: { id: "iss-1", identifier: "OPS-1" },
      },
      completeCall.body.sessionPatch
    );

    const runCalls = calls.filter((c) => c.url === "http://127.0.0.1:18765/run");
    assert.equal(runCalls.length, 2);
    assert.equal(runCalls[1].body.conversationId, "local-conv-42");
    assert.equal(runCalls[1].body.timeoutSec, 3600);

    const followComplete = calls.find((c) => c.url.includes("/api/runner/jobs/job-follow/complete"));
    assert.equal(followComplete.body.sessionPatch.localTimeoutSec, 3600);
    assert.equal(followComplete.body.linearActivity.content.body, "LOCAL_FOLLOWUP_DONE");
  } finally {
    if (prevToken === undefined) delete process.env.LOCAL_AGY_BRIDGE_TOKEN;
    else process.env.LOCAL_AGY_BRIDGE_TOKEN = prevToken;
    if (prevTimeout === undefined) delete process.env.LOCAL_AGY_TIMEOUT_SEC;
    else process.env.LOCAL_AGY_TIMEOUT_SEC = prevTimeout;
  }
});

test("EdgeRunner pollOnce({ waitForJobs: false }) does not block heartbeats or stop_session during long jobs", async () => {
  const prevToken = process.env.LOCAL_AGY_BRIDGE_TOKEN;
  process.env.LOCAL_AGY_BRIDGE_TOKEN = "test-local-token";

  let releaseSlowJob = null;
  const pollBodies = [];
  const cancels = [];
  let pollSeq = 0;

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;

    if (u.endsWith("/api/runner/poll")) {
      pollSeq += 1;
      pollBodies.push(body);
      if (pollSeq === 1) {
        return Response.json({
          ok: true,
          jobs: [
            {
              id: "job-slow-1",
              agentSessionId: "sess-slow-1",
              kind: "dispatch_linear",
              payload: {
                event: { action: "created", promptBody: "Long local build" },
                issueContext: {
                  id: "iss-slow",
                  identifier: "OPS-99",
                  title: "Long local build",
                  labels: { nodes: [{ name: "local-mac" }] },
                },
              },
              session: null,
            },
          ],
          stopWatcherSessionIds: [],
        });
      }
      if (pollSeq === 2) {
        return Response.json({
          ok: true,
          jobs: [
            {
              id: "job-stop-1",
              agentSessionId: "sess-other",
              kind: "stop_session",
              payload: {
                agentSessionId: "sess-other",
                conversationId: "conv-other",
                issueIdentifier: "OPS-100",
              },
              session: { status: "stopped" },
            },
          ],
          stopWatcherSessionIds: [],
        });
      }
      return Response.json({ ok: true, jobs: [], stopWatcherSessionIds: [] });
    }

    if (u.endsWith("/run")) {
      await new Promise((resolve) => {
        releaseSlowJob = resolve;
      });
      return Response.json({
        ok: true,
        conversationId: "local-slow-conv",
        response: "SLOW_DONE",
      });
    }

    return Response.json({ ok: true });
  };

  try {
    const runner = new EdgeRunner({
      config: {
        publicBaseUrl: "https://edge.example.com",
        edge: { baseUrl: "https://edge.example.com", runnerSecret: "runner-secret" },
        launcher: { agyBin: "agy", remoteMode: "accept-edits", maxConcurrentLaunches: 1 },
        router: { mode: "rules" },
        projectsConfig: {
          projects: [
            {
              key: "infra-local",
              name: "Local Mac",
              execution: "local",
              localBridgeUrl: "http://127.0.0.1:18765",
              linear: { labels: ["local-mac"] },
            },
          ],
        },
      },
      launcher: {
        async cancel(args) {
          cancels.push(args);
          return { ok: true };
        },
      },
      fetchImpl,
      logger: { info() {}, warn() {}, error() {} },
    });

    // First poll launches slow job without blocking
    const count1 = await runner.pollOnce({ waitForJobs: false });
    assert.equal(count1, 1);
    assert.equal(runner.activeJobs.size, 1);
    assert.equal(pollBodies[0].maxJobs, 1);

    // Second poll runs immediately while slow job is still active:
    // sends maxJobs: 0 and activeJobIds: ["job-slow-1"], and still executes stop_session
    const count2 = await runner.pollOnce({ waitForJobs: false });
    assert.equal(count2, 1);
    assert.equal(pollBodies[1].maxJobs, 0);
    assert.deepEqual(pollBodies[1].activeJobIds, ["job-slow-1"]);

    // Wait a tick for fast stop_session to complete
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cancels.length, 1);
    assert.equal(cancels[0].conversationId, "conv-other");

    // Release slow job and drain
    assert.ok(typeof releaseSlowJob === "function");
    releaseSlowJob();
    await runner.drainActiveJobs();
    assert.equal(runner.activeJobs.size, 0);
  } finally {
    if (prevToken === undefined) delete process.env.LOCAL_AGY_BRIDGE_TOKEN;
    else process.env.LOCAL_AGY_BRIDGE_TOKEN = prevToken;
  }
});

test("resolveDefaultLocalBridgeEnvPaths resolves platform-appropriate candidates on macOS and Linux", () => {
  const macPaths = resolveDefaultLocalBridgeEnvPaths({
    platform: "darwin",
    homeDir: "/Users/alice",
    envFile: "",
  });
  assert.equal(macPaths[0], "/Users/alice/.config/openbot/agy-bridge.env");
  assert.ok(macPaths.every((p) => !p.startsWith("/var/lib/openbot")));

  const linuxPaths = resolveDefaultLocalBridgeEnvPaths({
    platform: "linux",
    homeDir: "/home/ubuntu",
    envFile: "",
  });
  assert.equal(linuxPaths[0], "/var/lib/openbot/OpenBot/Shared/agy-bridge.env");
  assert.ok(linuxPaths.includes("/home/ubuntu/.config/openbot/agy-bridge.env"));

  const explicit = resolveDefaultLocalBridgeEnvPaths({
    platform: "darwin",
    homeDir: "/Users/alice",
    envFile: "/custom/path/agy-bridge.env",
  });
  assert.deepEqual(explicit, ["/custom/path/agy-bridge.env"]);
});

test("EdgeRunner execution=local loads WORKFLOW.md from localCwd and never poisons Hindsight bank with hex slugId", async () => {
  const prevToken = process.env.LOCAL_AGY_BRIDGE_TOKEN;
  process.env.LOCAL_AGY_BRIDGE_TOKEN = "test-local-token";
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-local-wf-"));

  try {
    fs.writeFileSync(
      path.join(tmpDir, "WORKFLOW.md"),
      "---\nmode: plan\n---\nAlways run local smoke test before replying.\n",
      "utf8"
    );

    const runBodies = [];
    const memoryCalls = [];
    const completeBodies = [];
    const fetchImpl = async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : null;
      if (String(url).endsWith("/run")) {
        runBodies.push(body);
        return Response.json({ ok: true, conversationId: "loc-conv-wf", response: "OK" });
      }
      if (String(url).includes("/complete")) {
        completeBodies.push(body);
      }
      return Response.json({ ok: true });
    };

    const memoryClient = {
      async prefetchContext({ bank, query }) {
        memoryCalls.push({ bank, query });
        return {
          bank: bank || "global",
          projectInitialized: Boolean(bank),
          markdown: "## Global Preferences\nKeep it concise.",
        };
      },
    };

    // 1) Per-project execution=local loads WORKFLOW.md from localCwd and applies fm.mode=plan
    const runnerPerProj = new EdgeRunner({
      config: {
        edge: { baseUrl: "https://edge.example.com", runnerSecret: "runner-secret" },
        launcher: { agyBin: "agy", remoteMode: "accept-edits" },
        router: { mode: "rules" },
        projectsConfig: {
          projects: [
            {
              key: "local-repo",
              name: "Local Repo",
              githubRepo: "anilpixel/tabgate",
              execution: "local",
              localBridgeUrl: "http://127.0.0.1:18765",
              localCwd: tmpDir,
              mode: "auto",
              linear: { labels: ["local-mac"] },
            },
          ],
        },
      },
      memoryClient,
      fetchImpl,
      logger: { info() {}, warn() {}, error() {} },
    });

    await runnerPerProj._handleLinearDispatchJob(
      "job-loc-wf",
      "sess-loc-wf",
      {
        event: { action: "created", promptBody: "Check local build" },
        issueContext: {
          id: "iss-wf",
          identifier: "TAB-7",
          title: "Check local build",
          labels: { nodes: [{ name: "local-mac" }] },
        },
      },
      null
    );

    assert.equal(runBodies.length, 1);
    assert.equal(runBodies[0].mode, "plan", "WORKFLOW.md frontmatter mode must apply on execution=local");
    assert.ok(runBodies[0].task.includes("Always run local smoke test before replying."));
    assert.ok(runBodies[0].task.includes('<memory_context bank="tabgate" prefetched="true"'));
    assert.equal(memoryCalls[0].bank, "tabgate");
    assert.equal(completeBodies[0].sessionPatch.memoryBank, "tabgate");
    assert.equal(completeBodies[0].sessionPatch.resolvedMode, "plan");

    // 2) defaultExecution=local with unmatched Linear hex slugId must NOT pass hex slugId as memoryBank
    const runnerDefaultLocal = new EdgeRunner({
      config: {
        edge: { baseUrl: "https://edge.example.com", runnerSecret: "runner-secret" },
        launcher: { agyBin: "agy", remoteMode: "accept-edits" },
        router: { mode: "rules" },
        projectsConfig: {
          defaultExecution: "local",
          defaultLocalBridgeUrl: "http://127.0.0.1:18765",
          defaultLocalCwd: tmpDir,
          projects: [],
        },
      },
      memoryClient,
      fetchImpl,
      logger: { info() {}, warn() {}, error() {} },
    });

    await runnerDefaultLocal._handleLinearDispatchJob(
      "job-def-loc",
      "sess-def-loc",
      {
        event: { action: "created", promptBody: "Ad-hoc Mac task" },
        issueContext: {
          id: "iss-hex",
          identifier: "OPS-88",
          title: "Ad-hoc Mac task",
          project: { id: "p-unmatched", name: "Random", slugId: "979c484ec393" },
        },
      },
      null
    );

    assert.equal(memoryCalls[1].bank, "", "unmatched defaultExecution=local must prefetch global only");
    assert.ok(!runBodies[1].task.includes("979c484ec393"), "hex slugId must never appear as --bank");
    assert.equal(completeBodies[1].sessionPatch.memoryBank, undefined);
    assert.equal(completeBodies[1].sessionPatch.projectKey, "local-mac");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevToken === undefined) delete process.env.LOCAL_AGY_BRIDGE_TOKEN;
    else process.env.LOCAL_AGY_BRIDGE_TOKEN = prevToken;
  }
});

test("EdgeRunner local timeout honors project override, defaultLocalTimeoutSec, env fallback, follow-up forwarding, and HTTP timeout", async () => {
  const prevToken = process.env.LOCAL_AGY_BRIDGE_TOKEN;
  const prevTimeout = process.env.LOCAL_AGY_TIMEOUT_SEC;
  process.env.LOCAL_AGY_BRIDGE_TOKEN = "test-local-token";
  delete process.env.LOCAL_AGY_TIMEOUT_SEC;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-local-timeout-"));

  try {
    const runBodies = [];
    const completeBodies = [];
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      const body = init.body ? JSON.parse(init.body) : null;
      if (u.endsWith("/run")) {
        runBodies.push(body);
        return Response.json({
          ok: true,
          conversationId: body.conversationId || `conv-${runBodies.length}`,
          response: "OK",
        });
      }
      if (u.includes("/complete")) {
        completeBodies.push(body);
      }
      return Response.json({ ok: true });
    };

    // 1) Explicit per-project localTimeoutSec overrides defaultLocalTimeoutSec & env, persists in sessionPatch, and forwards on follow-up
    process.env.LOCAL_AGY_TIMEOUT_SEC = "2100";
    const runnerOverride = new EdgeRunner({
      config: {
        edge: { baseUrl: "https://edge.example.com", runnerSecret: "runner-secret" },
        launcher: { agyBin: "agy", remoteMode: "accept-edits" },
        router: { mode: "rules" },
        projectsConfig: {
          defaultLocalTimeoutSec: 2700,
          projects: [
            {
              key: "long-ops",
              name: "Long Local Ops",
              execution: "local",
              localBridgeUrl: "http://127.0.0.1:18766",
              localCwd: tmpDir,
              localTimeoutSec: 4800,
              linear: { labels: ["long-ops"] },
            },
          ],
        },
      },
      fetchImpl,
      logger: { info() {}, warn() {}, error() {} },
    });

    await runnerOverride._handleLinearDispatchJob(
      "job-ov-1",
      "sess-ov-1",
      {
        event: { action: "created", promptBody: "Long build" },
        issueContext: {
          id: "iss-ov",
          identifier: "OPS-201",
          title: "Long build",
          labels: { nodes: [{ name: "long-ops" }] },
        },
      },
      null
    );

    assert.equal(runBodies[0].timeoutSec, 4800);
    assert.equal(completeBodies[0].sessionPatch.localTimeoutSec, 4800);

    // Follow-up must forward persisted localTimeoutSec=4800 even though defaultLocalTimeoutSec=2700 & env=2100
    await runnerOverride._handleLinearDispatchJob(
      "job-ov-2",
      "sess-ov-1",
      {
        event: { action: "prompted", promptBody: "Continue long build" },
        issueContext: { id: "iss-ov", identifier: "OPS-201" },
      },
      completeBodies[0].sessionPatch
    );

    assert.equal(runBodies[1].conversationId, "conv-1");
    assert.equal(runBodies[1].timeoutSec, 4800);
    assert.equal(completeBodies[1].sessionPatch.localTimeoutSec, 4800);

    // 2) defaultExecution=local with defaultLocalTimeoutSec loaded from projects.json on disk
    const projectsFile = path.join(tmpDir, "projects.json");
    fs.writeFileSync(
      projectsFile,
      JSON.stringify({
        defaultExecution: "local",
        defaultLocalBridgeUrl: "http://127.0.0.1:18766",
        defaultLocalCwd: tmpDir,
        defaultLocalTimeoutSec: 5400,
        projects: [],
      }),
      "utf8"
    );
    const loadedProjects = loadProjectsConfig(projectsFile);
    assert.equal(loadedProjects.defaultLocalTimeoutSec, 5400);

    const runnerDefaultCfg = new EdgeRunner({
      config: {
        edge: { baseUrl: "https://edge.example.com", runnerSecret: "runner-secret" },
        launcher: { agyBin: "agy", remoteMode: "accept-edits" },
        router: { mode: "rules" },
        paths: { projectsFile },
      },
      fetchImpl,
      logger: { info() {}, warn() {}, error() {} },
    });

    await runnerDefaultCfg._handleLinearDispatchJob(
      "job-def-1",
      "sess-def-1",
      {
        event: { action: "created", promptBody: "Default local task" },
        issueContext: { id: "iss-def", identifier: "OPS-202", title: "Default local task" },
      },
      null
    );

    assert.equal(runBodies[2].timeoutSec, 5400);
    assert.equal(completeBodies[2].sessionPatch.localTimeoutSec, 5400);

    // 3) LOCAL_AGY_TIMEOUT_SEC env fallback when neither project nor projectsConfig sets timeout
    const runnerEnvFallback = new EdgeRunner({
      config: {
        edge: { baseUrl: "https://edge.example.com", runnerSecret: "runner-secret" },
        launcher: { agyBin: "agy", remoteMode: "accept-edits" },
        router: { mode: "rules" },
        projectsConfig: {
          defaultExecution: "local",
          defaultLocalBridgeUrl: "http://127.0.0.1:18766",
          projects: [],
        },
      },
      fetchImpl,
      logger: { info() {}, warn() {}, error() {} },
    });

    // Legacy follow-up session lacking localTimeoutSec falls back to env (2100) then default (3600)
    await runnerEnvFallback._handleLinearDispatchJob(
      "job-legacy-env",
      "sess-legacy-1",
      {
        event: { action: "prompted", promptBody: "Resume legacy session" },
        issueContext: { id: "iss-leg", identifier: "OPS-203" },
      },
      {
        execution: "local",
        agyConversationId: "conv-legacy",
        localBridgeUrl: "http://127.0.0.1:18766",
        localCwd: tmpDir,
      }
    );
    assert.equal(runBodies[3].timeoutSec, 2100);

    delete process.env.LOCAL_AGY_TIMEOUT_SEC;
    await runnerEnvFallback._handleLinearDispatchJob(
      "job-legacy-default",
      "sess-legacy-2",
      {
        event: { action: "prompted", promptBody: "Resume default timeout" },
        issueContext: { id: "iss-leg2", identifier: "OPS-204" },
      },
      {
        execution: "local",
        agyConversationId: "conv-legacy-2",
        localBridgeUrl: "http://127.0.0.1:18766",
        localCwd: tmpDir,
      }
    );
    assert.equal(runBodies[4].timeoutSec, 3600);

    // 4) Default fetch path passes (timeoutSec + 120) * 1000 = 3720000ms to _postJsonLongTimeout
    const longTimeoutCalls = [];
    const runnerDefaultFetch = new EdgeRunner({
      config: {
        edge: { baseUrl: "https://edge.example.com", runnerSecret: "runner-secret" },
        launcher: { agyBin: "agy", remoteMode: "accept-edits" },
        router: { mode: "rules" },
        projectsConfig: {
          defaultExecution: "local",
          defaultLocalBridgeUrl: "http://127.0.0.1:18766",
          projects: [],
        },
      },
      logger: { info() {}, warn() {}, error() {} },
    });
    runnerDefaultFetch._postJsonLongTimeout = async (urlStr, headers, bodyStr, timeoutMs) => {
      longTimeoutCalls.push({ urlStr, body: JSON.parse(bodyStr), timeoutMs });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, conversationId: "conv-http", response: "OK" }),
      };
    };

    await runnerDefaultFetch._executeLocalBridge({
      project: { localBridgeUrl: "http://127.0.0.1:18766" },
      prompt: "Ping",
    });
    assert.equal(longTimeoutCalls.length, 1);
    assert.equal(longTimeoutCalls[0].body.timeoutSec, 3600);
    assert.equal(longTimeoutCalls[0].timeoutMs, (3600 + 120) * 1000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevToken === undefined) delete process.env.LOCAL_AGY_BRIDGE_TOKEN;
    else process.env.LOCAL_AGY_BRIDGE_TOKEN = prevToken;
    if (prevTimeout === undefined) delete process.env.LOCAL_AGY_TIMEOUT_SEC;
    else process.env.LOCAL_AGY_TIMEOUT_SEC = prevTimeout;
  }
});

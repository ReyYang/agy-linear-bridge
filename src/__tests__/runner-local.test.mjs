import assert from "node:assert/strict";
import test from "node:test";
import { EdgeRunner, resolveDefaultLocalBridgeEnvPaths } from "../runner.mjs";

test("EdgeRunner executes execution=local projects via local agy bridge and resumes follow-ups", async () => {
  const prevToken = process.env.LOCAL_AGY_BRIDGE_TOKEN;
  process.env.LOCAL_AGY_BRIDGE_TOKEN = "test-local-token";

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

    const completeCall = calls.find((c) => c.url.includes("/api/runner/jobs/job-init/complete"));
    assert.ok(completeCall, "expected job complete callback");
    assert.equal(completeCall.body.sessionPatch.execution, "local");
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

    const followComplete = calls.find((c) => c.url.includes("/api/runner/jobs/job-follow/complete"));
    assert.equal(followComplete.body.linearActivity.content.body, "LOCAL_FOLLOWUP_DONE");
  } finally {
    if (prevToken === undefined) delete process.env.LOCAL_AGY_BRIDGE_TOKEN;
    else process.env.LOCAL_AGY_BRIDGE_TOKEN = prevToken;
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

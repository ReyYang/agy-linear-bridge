import assert from "node:assert/strict";
import test from "node:test";
import { EdgeRunner } from "../runner.mjs";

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

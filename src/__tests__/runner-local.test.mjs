import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  assertAllowedLocalCwd,
  assertAllowedRemoteProject,
  EdgeRunner,
  resolveDefaultLocalBridgeEnvPaths,
  resolveLocalTimeoutSec,
} from "../runner.mjs";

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

test("assertAllowedLocalCwd enforces personal allowlist and blocks denied repo patterns", () => {
  const prevDenied = process.env.LOCAL_DENIED_PATH_PATTERNS;
  process.env.LOCAL_DENIED_PATH_PATTERNS = "corp-beta";
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-allow-")));
  const appDir = path.join(tmpRoot, "personal-app");
  const subDir = path.join(appDir, "Sources");
  const outsideDir = path.join(tmpRoot, "other");
  const corpAlphaDir = path.join(appDir, "corp-alpha");
  const corpBetaDir = path.join(tmpRoot, "corp-beta-repo");
  const customDenied = path.join(appDir, "secret-corp");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  try {
    const cfg = {
      allowedLocalRoots: [appDir],
      deniedPathPatterns: ["corp-alpha", "secret-corp"],
    };

    assert.equal(assertAllowedLocalCwd(appDir, cfg), appDir);
    assert.equal(assertAllowedLocalCwd(subDir, cfg), subDir);

    assert.throws(
      () => assertAllowedLocalCwd(appDir, { allowedLocalRoots: [] }),
      /allowedLocalRoots is empty/
    );
    assert.throws(
      () => assertAllowedLocalCwd(outsideDir, cfg),
      /outside allowedLocalRoots/
    );
    assert.throws(
      () => assertAllowedLocalCwd(corpAlphaDir, cfg),
      /restricted pattern "corp-alpha"/
    );
    assert.throws(
      () => assertAllowedLocalCwd(corpBetaDir, { allowedLocalRoots: [tmpRoot] }),
      /restricted pattern "corp-beta"/
    );
    assert.throws(
      () => assertAllowedLocalCwd(customDenied, cfg),
      /restricted pattern "secret-corp"/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    if (prevDenied === undefined) delete process.env.LOCAL_DENIED_PATH_PATTERNS;
    else process.env.LOCAL_DENIED_PATH_PATTERNS = prevDenied;
  }
});

test("EdgeRunner execution=local-cli spawns local agy CLI with default neon-medium and switches model/effort on follow-up label change", async () => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-local-cli-")));
  const repoDir = path.join(tmpDir, "personal-app");
  fs.mkdirSync(repoDir, { recursive: true });

  const spawned = [];
  const spawnImpl = (bin, args, opts) => {
    spawned.push({ bin, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      const payload = {
        conversation_id: "mac-conv-1",
        status: "SUCCESS",
        response: spawned.length === 1 ? "MAC_OK\n" : "MAC_FOLLOWUP_OPUS\n",
      };
      child.stdout.emit("data", JSON.stringify(payload));
      child.emit("close", 0);
    });
    return child;
  };

  const completeCalls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (String(url).includes("/complete")) {
      completeCalls.push(body);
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
        edge: { baseUrl: "https://edge.example.com", runnerSecret: "runner-secret", targets: ["mac"] },
        launcher: { agyBin: "/usr/local/bin/agy", remoteMode: "accept-edits", disableG1Credits: true },
        router: { mode: "rules" },
        projectsConfig: {
          defaultExecution: "local-cli",
          defaultMode: "accept-edits",
          defaultModel: "gemini-4-neon-medium",
          defaultEffort: "medium",
          allowedLocalRoots: [repoDir],
          deniedPathPatterns: ["corp-alpha", "corp-beta"],
          projects: [
            {
              key: "personal-app",
              name: "personal-app",
              execution: "local-cli",
              mode: "accept-edits",
              localCwd: repoDir,
              linear: { projectNames: ["personal-app"], labels: ["personal-app"] },
            },
          ],
        },
      },
      fetchImpl,
      spawnImpl,
      logger: { info() {}, warn() {}, error() {} },
    });

    await runner._handleLinearDispatchJob(
      "job-cli-1",
      "sess-cli-1",
      {
        event: { action: "created", promptBody: "Check core module" },
        issueContext: {
          id: "iss-eng-6",
          identifier: "ENG-6",
          title: "Module check",
          project: { name: "personal-app" },
          labels: { nodes: [{ name: "personal-app" }] },
        },
      },
      null
    );

    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].bin, "/usr/local/bin/agy");
    assert.equal(spawned[0].opts.cwd, repoDir);
    assert.ok(spawned[0].args.includes("--output-format"));
    assert.equal(spawned[0].args[spawned[0].args.indexOf("--output-format") + 1], "stream-json");
    assert.equal(spawned[0].args[spawned[0].args.indexOf("--model") + 1], "gemini-4-neon-medium");
    assert.equal(spawned[0].args.includes("--effort"), false);
    assert.equal(completeCalls.length, 1);
    assert.equal(completeCalls[0].linearActivity.content.body, "MAC_OK");
    assert.equal(completeCalls[0].sessionPatch.agyConversationId, "mac-conv-1");
    assert.equal(completeCalls[0].sessionPatch.resolvedEffort, "medium");

    // Follow-up with switched labels model:opus + effort:high
    await runner._handleLinearDispatchJob(
      "job-cli-2",
      "sess-cli-1",
      {
        event: { action: "prompted", promptBody: "Re-review with opus" },
        issueContext: {
          id: "iss-eng-6",
          identifier: "ENG-6",
          title: "Module check",
          project: { name: "personal-app" },
          labels: { nodes: [{ name: "personal-app" }, { name: "model:opus" }, { name: "effort:high" }] },
        },
      },
      completeCalls[0].sessionPatch
    );

    assert.equal(spawned.length, 2);
    assert.equal(spawned[1].args[spawned[1].args.indexOf("--model") + 1], "claude-opus-5-5-high");
    assert.equal(spawned[1].args.includes("--effort"), false);
    assert.equal(spawned[1].args[spawned[1].args.indexOf("--conversation") + 1], "mac-conv-1");
    assert.equal(completeCalls[1].linearActivity.content.body, "MAC_FOLLOWUP_OPUS");
    assert.equal(completeCalls[1].sessionPatch.resolvedModel, "claude-opus-5-5-high");
    assert.equal(completeCalls[1].sessionPatch.resolvedLabelEffort, "high");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("EdgeRunner Mac hybrid mode switches to cloud Remote Agent on exec:remote / [exec: remote], streams watcher, and enforces allowRemote & denied patterns", async () => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-mac-hybrid-")));
  const appDir = path.join(tmpDir, "personal-app");
  const notesDir = path.join(tmpDir, "personal-notes");
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(notesDir, { recursive: true });

  const launches = [];
  const resumes = [];
  const watches = [];
  const spawned = [];
  const completeCalls = [];

  const spawnImpl = () => {
    spawned.push(true);
    throw new Error("should not spawn local cli when remote requested");
  };

  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (String(url).includes("/complete")) {
      completeCalls.push(body);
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
        edge: { baseUrl: "https://edge.example.com", runnerSecret: "runner-secret", targets: ["mac"] },
        launcher: { agyBin: "/usr/local/bin/agy", remoteMode: "accept-edits", disableG1Credits: true },
        router: { mode: "rules" },
        watcher: { enabled: true },
        projectsConfig: {
          defaultExecution: "local-cli",
          defaultMode: "accept-edits",
          defaultModel: "gemini-4-neon-medium",
          defaultEffort: "medium",
          allowedLocalRoots: [appDir, notesDir],
          deniedPathPatterns: ["corp-alpha", "corp-beta"],
          projects: [
            {
              key: "personal-app",
              name: "personal-app",
              githubRepo: "octocat-demo/personal-app",
              remoteProject: "remote-uuid-personal-app",
              localCwd: appDir,
              allowRemote: true,
              linear: { projectNames: ["personal-app"], labels: ["personal-app"] },
            },
            {
              key: "personal-notes",
              name: "personal-notes",
              localCwd: notesDir,
              allowRemote: false,
              linear: { projectNames: ["personal-notes"], labels: ["personal-notes"] },
            },
            {
              key: "corp-alpha",
              name: "corp-alpha",
              githubRepo: "acme/corp-alpha",
              remoteProject: "remote-uuid-blocked",
              allowRemote: true,
              linear: { labels: ["corp-alpha"] },
            },
          ],
        },
      },
      launcher: {
        async launchNew(args) {
          launches.push(args);
          return { ok: true, conversationId: "mac-ace-conv-1", aceUvmId: "uvm-99", logFile: "/tmp/ace.log" };
        },
        async resume(args) {
          resumes.push(args);
          return { ok: true, conversationId: args.conversationId, aceUvmId: "uvm-99", logFile: "/tmp/ace-r.log" };
        },
      },
      watcher: {
        active: new Map(),
        activeCount() {
          return this.active.size;
        },
        start(args) {
          watches.push(args);
          this.active.set(args.agentSessionId, args);
          return true;
        },
        stop(id) {
          this.active.delete(id);
        },
        stopAll() {
          this.active.clear();
        },
      },
      fetchImpl,
      spawnImpl,
      logger: { info() {}, warn() {}, error() {} },
    });

    // 1) exec:remote label dispatches to Mac account cloud Remote Agent + starts watcher
    await runner._handleLinearDispatchJob(
      "job-rem-1",
      "sess-rem-1",
      {
        event: { action: "created", promptBody: "Refactor networking layer" },
        issueContext: {
          id: "iss-rem-1",
          identifier: "ENG-101",
          title: "Refactor",
          project: { name: "personal-app" },
          labels: { nodes: [{ name: "exec:remote" }] },
        },
        sessionCallback: {
          agentSessionId: "sess-rem-1",
          callbackUrl: "https://edge.example.com/api/sessions/sess-rem-1/activity",
          callbackToken: "cb-tok-1",
        },
      },
      null
    );

    assert.equal(spawned.length, 0);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].remoteProject, "remote-uuid-personal-app");
    assert.equal(launches[0].model, "gemini-4-neon-medium");
    assert.match(launches[0].prompt, /## Linear Agent Session Callback Protocol/);
    assert.ok(launches[0].prompt.includes("Authorization: Bearer cb-tok-1"));
    assert.equal(completeCalls[0].sessionPatch.execution, "remote");
    assert.equal(completeCalls[0].sessionPatch.agyConversationId, "mac-ace-conv-1");
    assert.equal(watches.length, 1);
    assert.equal(watches[0].conversationId, "mac-ace-conv-1");

    // 2) Follow-up on the remote session uses launcher.resume with execution=remote preserved and pure prompt
    await runner._handleLinearDispatchJob(
      "job-rem-2",
      "sess-rem-1",
      {
        event: { action: "prompted", promptBody: "Also add unit test" },
        issueContext: {
          id: "iss-rem-1",
          identifier: "ENG-101",
          labels: { nodes: [{ name: "exec:remote" }, { name: "model:opus" }] },
        },
        sessionCallback: {
          agentSessionId: "sess-rem-1",
          callbackUrl: "https://edge.example.com/api/sessions/sess-rem-1/activity",
          callbackToken: "cb-tok-1",
        },
      },
      { ...completeCalls[0].sessionPatch, lastMirroredTextHash: "prev-turn-hash" }
    );

    assert.equal(resumes.length, 1);
    assert.equal(resumes[0].conversationId, "mac-ace-conv-1");
    assert.equal(resumes[0].model, "claude-opus-5-5-high");
    assert.ok(resumes[0].prompt.startsWith("Also add unit test\n\n> Callback "));
    assert.ok(resumes[0].prompt.includes("Authorization: Bearer cb-tok-1"));
    assert.equal(watches.at(-1).previousTextHash, "prev-turn-hash");
    assert.equal(watches.at(-1).promptAnchor, "Also add unit test");
    assert.equal(completeCalls[1].sessionPatch.execution, "remote");

    // 3) allowRemote=false refuses cloud Remote Agent cleanly with elicitation
    await runner._handleLinearDispatchJob(
      "job-rem-block",
      "sess-rem-block",
      {
        event: { action: "created", promptBody: "[exec: remote] Sync notes" },
        issueContext: {
          id: "iss-rem-2",
          identifier: "ENG-102",
          project: { name: "personal-notes" },
          labels: { nodes: [] },
        },
      },
      null
    );

    assert.equal(launches.length, 1);
    assert.equal(completeCalls[2].sessionPatch.status, "awaiting_clarification");
    assert.equal(completeCalls[2].linearActivity.content.type, "elicitation");
    assert.match(completeCalls[2].linearActivity.content.body, /allowRemote: false/);

    // 4) Denied repository patterns are still blocked on remote path
    await assert.rejects(
      () =>
        runner._handleLinearDispatchJob(
          "job-rem-denied",
          "sess-rem-denied",
          {
            event: { action: "created", promptBody: "[exec: remote] Touch corp" },
            issueContext: {
              id: "iss-rem-3",
              identifier: "ENG-103",
              labels: { nodes: [{ name: "corp-alpha" }] },
            },
          },
          null
        ),
      /restricted pattern "corp-alpha"/
    );
    assert.throws(
      () => assertAllowedRemoteProject({ githubRepo: "org/corp-beta-service" }, { deniedPathPatterns: ["corp-beta"] }),
      /restricted pattern "corp-beta"/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("resolveLocalTimeoutSec supports 3600s default, project overrides, and explicit 0 unlimited timeout", async () => {
  assert.equal(resolveLocalTimeoutSec({}, {}), 3600);
  assert.equal(resolveLocalTimeoutSec({}, { defaultLocalTimeoutSec: 5400 }), 5400);
  assert.equal(
    resolveLocalTimeoutSec({ localTimeoutSec: 7200 }, { defaultLocalTimeoutSec: 5400 }),
    7200
  );
  assert.equal(
    resolveLocalTimeoutSec({ localTimeoutSec: 0 }, { defaultLocalTimeoutSec: 5400 }),
    0
  );
  assert.equal(resolveLocalTimeoutSec({ localTimeoutSec: 10 }, {}), 30);

  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-timeout-cli-")));
  const repoDir = path.join(tmpDir, "personal-app");
  fs.mkdirSync(repoDir, { recursive: true });

  const spawnedArgs = [];
  const spawnImpl = (bin, args) => {
    spawnedArgs.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.emit(
        "data",
        JSON.stringify({ conversation_id: "c-t", status: "SUCCESS", response: "OK" })
      );
      child.emit("close", 0);
    });
    return child;
  };

  try {
    const runner = new EdgeRunner({
      config: {
        edge: { baseUrl: "https://edge.example.com", runnerSecret: "runner-secret", targets: ["mac"] },
        launcher: { agyBin: "agy", remoteMode: "accept-edits" },
        projectsConfig: {
          defaultLocalTimeoutSec: 3600,
          allowedLocalRoots: [repoDir],
          projects: [],
        },
      },
      fetchImpl: async () => Response.json({ ok: true }),
      spawnImpl,
      logger: { info() {}, warn() {}, error() {} },
    });

    await runner._executeLocalCli({
      project: { localCwd: repoDir },
      projectsConfig: { defaultLocalTimeoutSec: 3600, allowedLocalRoots: [repoDir] },
      prompt: "Run default timeout",
      agentSessionId: "sess-t1",
    });
    await runner._executeLocalCli({
      project: { localCwd: repoDir, localTimeoutSec: 0 },
      projectsConfig: { defaultLocalTimeoutSec: 3600, allowedLocalRoots: [repoDir] },
      prompt: "Run unlimited timeout",
      agentSessionId: "sess-t2",
    });

    assert.equal(
      spawnedArgs[0][spawnedArgs[0].indexOf("--print-timeout") + 1],
      "3600s"
    );
    assert.equal(
      spawnedArgs[1][spawnedArgs[1].indexOf("--print-timeout") + 1],
      "0s"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("EdgeRunner stop_session immediately kills active local-cli child without reporting an error", async () => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-stop-cli-")));
  const repoDir = path.join(tmpDir, "personal-app");
  fs.mkdirSync(repoDir, { recursive: true });

  const kills = [];
  const completeCalls = [];
  let childRef = null;
  let resolveChildSpawned = null;
  const childSpawned = new Promise((r) => {
    resolveChildSpawned = r;
  });
  let pollSeq = 0;

  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = (sig) => {
      kills.push(sig);
      child.signalCode = sig;
      queueMicrotask(() => child.emit("close", null));
    };
    childRef = child;
    resolveChildSpawned?.(child);
    return child;
  };

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    if (u.endsWith("/api/runner/poll")) {
      pollSeq += 1;
      if (pollSeq === 1) {
        return Response.json({
          ok: true,
          jobs: [
            {
              id: "job-cli-long",
              agentSessionId: "sess-cli-stop",
              kind: "dispatch_linear",
              payload: {
                event: { action: "created", promptBody: "Run long UI tests" },
                issueContext: {
                  id: "iss-stop",
                  identifier: "YHU-99",
                  title: "Long UI tests",
                  project: { name: "personal-app" },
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
              id: "job-cli-stop",
              agentSessionId: "sess-cli-stop",
              kind: "stop_session",
              payload: { agentSessionId: "sess-cli-stop", issueIdentifier: "YHU-99" },
              session: { status: "stopped" },
            },
          ],
          stopWatcherSessionIds: [],
        });
      }
      return Response.json({ ok: true, jobs: [], stopWatcherSessionIds: [] });
    }
    if (u.includes("/complete")) {
      completeCalls.push({ url: u, body });
    }
    return Response.json({ ok: true });
  };

  let runner = null;
  try {
    runner = new EdgeRunner({
      config: {
        edge: { baseUrl: "https://edge.example.com", runnerSecret: "runner-secret", targets: ["mac"] },
        launcher: { agyBin: "agy", remoteMode: "accept-edits", maxConcurrentLaunches: 2 },
        projectsConfig: {
          defaultExecution: "local-cli",
          allowedLocalRoots: [repoDir],
          projects: [
            {
              key: "personal-app",
              name: "personal-app",
              execution: "local-cli",
              localCwd: repoDir,
              linear: { projectNames: ["personal-app"] },
            },
          ],
        },
      },
      fetchImpl,
      spawnImpl,
      logger: { info() {}, warn() {}, error() {} },
    });

    await runner.pollOnce({ waitForJobs: false });
    await childSpawned;
    assert.ok(childRef, "expected local cli child spawned");
    assert.equal(runner.activeLocalJobs.size, 1);

    await runner.pollOnce({ waitForJobs: false });
    await runner.drainActiveJobs();

    assert.deepEqual(kills, ["SIGTERM"]);
    assert.equal(runner.activeLocalJobs.size, 0);
    const failedReports = completeCalls.filter((c) => c.body?.status === "failed");
    assert.equal(failedReports.length, 0, "stopped local job must not report an execution error");
    const longComplete = completeCalls.find((c) => c.url.includes("job-cli-long/complete"));
    assert.equal(longComplete?.body?.status, "completed");
  } finally {
    runner?.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

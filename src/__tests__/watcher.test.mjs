import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionStore } from "../store.mjs";
import { RemoteStreamWatcher } from "../watcher.mjs";

const WATCH_SCRIPT = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "scripts",
  "watch_remote_agent.py"
);

function parseSnapshotWithPython(lines) {
  const py = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('w', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "lines = json.loads(sys.stdin.read())",
    "print(json.dumps(mod.extract_snapshot(lines), ensure_ascii=False))",
  ].join("\n");
  const stdout = execFileSync("python3", ["-c", py, WATCH_SCRIPT], {
    input: JSON.stringify(lines),
    encoding: "utf8",
  });
  return JSON.parse(stdout);
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.killedSignals = [];
  child.kill = (sig = "SIGTERM") => {
    child.killed = true;
    child.killedSignals.push(sig);
    child.signalCode = sig;
    return true;
  };
  return child;
}

test("watch_remote_agent.py extract_snapshot parses running tasks, actions, ignores callbacks, and extracts idle finalText", () => {
  const runningFrame = [
    "○ Thought for 1m 20s (Checking outbound sync)",
    "● Used LookupSkills (Loaded skills: linear, github)",
    '● Ran (curl -fsS -X POST "https://bridge.example.com/api/sessions/abc/activity" -d "{}")',
    "● Ran 2 commands (grep -rn outbound packages/backend · git status)",
    "● Explored 2 files (runtime.ts, outbound.ts) (ctrl+o to expand)",
    "… 47 more actions (38 reads, 8 commands) …",
    "⣾ Tracing how prepare relates to PATCH calls...",
    "└ Tip: Press ctrl+r to review pending artifacts.",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "  ● [00:47:14] git checkout -b perf/eng-101 && pnpm install running",
    "────────────────────────────────────────────────────────────────────────",
    "esc to cancel   remote · backend-app · Gemini 4 Carbon · medium · 1 task(s)",
  ];

  const runningSnap = parseSnapshotWithPython(runningFrame);
  assert.equal(runningSnap.isRunning, true);
  assert.equal(runningSnap.isIdle, false);
  assert.equal(runningSnap.runningTask, "git checkout -b perf/eng-101 && pnpm install");
  assert.match(runningSnap.statusText, /Tracing how prepare relates to PATCH calls/);
  assert.match(runningSnap.statusText, /git checkout -b perf\/eng-101/);
  assert.equal(runningSnap.actions.length, 3);
  assert.deepEqual(runningSnap.actions[0], {
    action: "Used",
    parameter: "LookupSkills (Loaded skills: linear, github)",
  });
  assert.deepEqual(runningSnap.actions[1], {
    action: "Ran",
    parameter: "2 commands (grep -rn outbound packages/backend · git status)",
  });
  assert.deepEqual(runningSnap.actions[2], {
    action: "Explored",
    parameter: "2 files (runtime.ts, outbound.ts)",
  });

  const loadingFrame = [
    "⡿ Loading conversation...",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "? for shortcuts   remote · backend-app",
  ];
  const loadingSnap = parseSnapshotWithPython(loadingFrame);
  assert.equal(loadingSnap.isIdle, false);

  // Unhydrated startup welcome banner (when agy cleared "Loading conversation..." before rendering history)
  const unhydratedBannerFrame = [
    "      ▄▀▀▄        Antigravity CLI 1.5.20",
    "     ▀▀▀▀▀▀       user@example.com (Google AI Ultra)",
    "    Gemini 4 Neon (High) workspace",
    "   ▄remote workspace",
    "  ▄▀▀      ▀▀▄",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "? for shortcuts   remote · jianghu · Gemini 4 Neon · high",
  ];
  const unhydratedSnap = parseSnapshotWithPython(unhydratedBannerFrame);
  assert.equal(unhydratedSnap.isRunning, false);
  assert.equal(unhydratedSnap.isIdle, false);

  const idleFrame = [
    "○ Thought for 2m 10s",
    "● Ran (pnpm test)",
    "▸ Thought for 5s, 312 tokens",
    "  Completed fix and opened PR #128.",
    "  Batch latency dropped from 84s to 6.4s.",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "? for shortcuts   remote · backend-app · Gemini 4 Carbon · medium",
  ];
  const idleSnap = parseSnapshotWithPython(idleFrame);
  assert.equal(idleSnap.isRunning, false);
  assert.equal(idleSnap.isIdle, true);
  assert.match(idleSnap.finalText, /Completed fix and opened PR #128/);
  assert.match(idleSnap.finalText, /84s to 6\.4s/);

  // Short completed conversation where agy 1.5.21's top banner `⡿  Signing in...` has not scrolled off
  const signedInBannerIdleFrame = [
    "      ▄▀▀▄        Antigravity CLI 1.5.21",
    "     ▀▀▀▀▀▀       user@example.com (Google AI Ultra)",
    "    Gemini 4 Neon (XHigh) workspace",
    "   ⡿  Signing in...",
    "○ Thought for 4s",
    "● Ran (bash ~/.gemini/bin/devbox-bootstrap.sh)",
    "▸ Thought for 2s, 120 tokens",
    '  {"ok": true, "smoke_ok": true}',
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "? for shortcuts   remote · spec-flow · Gemini 4 Neon · xhigh",
  ];
  const signedInBannerIdleSnap = parseSnapshotWithPython(signedInBannerIdleFrame);
  assert.equal(signedInBannerIdleSnap.isRunning, false);
  assert.equal(signedInBannerIdleSnap.isIdle, true);
  assert.equal(signedInBannerIdleSnap.statusText, "");
  assert.match(signedInBannerIdleSnap.finalText, /smoke_ok/);

  // Unhydrated banner containing ONLY `⡿  Signing in...` must still NOT trigger premature idle
  const unhydratedSigningInFrame = [
    "      ▄▀▀▄        Antigravity CLI 1.5.21",
    "     ▀▀▀▀▀▀       user@example.com (Google AI Ultra)",
    "    Gemini 4 Neon (XHigh) workspace",
    "   ⡿  Signing in...",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "? for shortcuts   remote · spec-flow · Gemini 4 Neon · xhigh",
  ];
  const unhydratedSigningInSnap = parseSnapshotWithPython(unhydratedSigningInFrame);
  assert.equal(unhydratedSigningInSnap.isRunning, false);
  assert.equal(unhydratedSigningInSnap.isIdle, false);

  // Active turn with top banner `⡿  Signing in...` + real active spinner + `esc to cancel`
  const signedInBannerActiveFrame = [
    "      ▄▀▀▄        Antigravity CLI 1.5.21",
    "   ⡿  Signing in...",
    "● Ran (bash ~/.gemini/bin/devbox-bootstrap.sh)",
    "⣾ Verifying cold-boot smoke checks...",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "esc to cancel   remote · spec-flow · Gemini 4 Neon · xhigh",
  ];
  const signedInBannerActiveSnap = parseSnapshotWithPython(signedInBannerActiveFrame);
  assert.equal(signedInBannerActiveSnap.isRunning, true);
  assert.equal(signedInBannerActiveSnap.isIdle, false);
  assert.equal(signedInBannerActiveSnap.statusText, "Verifying cold-boot smoke checks");
});

test("RemoteStreamWatcher throttles status/actions, deduplicates actions, never closes sessions on idle, and stops cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-watcher-"));
  try {
    let fakeNow = 1_000_000;
    const spawned = [];
    const activities = [];
    const sessionStore = new SessionStore(path.join(tmpDir, "sessions.json"));

    sessionStore.upsert("sess-1", {
      agyConversationId: "conv-1",
      issueIdentifier: "ENG-101",
      status: "active",
    });

    const config = {
      rootDir: tmpDir,
      launcher: { pythonBin: "python3", agyBin: "agy" },
      paths: { watchScript: WATCH_SCRIPT },
      watcher: {
        enabled: true,
        statusThrottleMs: 12_000,
        actionThrottleMs: 15_000,
        keepaliveMs: 900_000,
        maxConcurrent: 2,
        maxDurationSec: 3600,
      },
    };

    const watcher = new RemoteStreamWatcher({
      config,
      linearClient: {
        async createAgentActivity(payload) {
          activities.push(payload);
          return { success: true, agentActivity: { id: `a-${activities.length}` } };
        },
      },
      sessionStore,
      spawnImpl: (bin, args) => {
        const child = makeFakeChild();
        spawned.push({ bin, args, child });
        return child;
      },
      logger: { log() {}, warn() {}, error() {} },
      nowFn: () => fakeNow,
    });

    const started = watcher.start({
      agentSessionId: "sess-1",
      conversationId: "conv-1",
      issueIdentifier: "ENG-101",
    });
    assert.equal(started, true);
    assert.equal(watcher.activeCount(), 1);
    assert.equal(spawned.length, 1);

    // Emit initial status + throttled status + unthrottled status
    await watcher.handleWatcherEvent("sess-1", {
      event: "status",
      text: "Reading outbound/index.ts",
      running: true,
    });
    assert.equal(activities.length, 1);
    assert.equal(activities[0].ephemeral, true);
    assert.equal(activities[0].content.type, "thought");
    assert.match(activities[0].content.body, /Reading outbound\/index\.ts/);

    // Duplicate & within throttle window both skipped
    fakeNow += 3_000;
    await watcher.handleWatcherEvent("sess-1", {
      event: "status",
      text: "Running vitest",
      running: true,
    });
    assert.equal(activities.length, 1);

    // Past statusThrottleMs -> emitted
    fakeNow += 12_500;
    await watcher.handleWatcherEvent("sess-1", {
      event: "status",
      text: "Running vitest",
      running: true,
    });
    assert.equal(activities.length, 2);
    assert.match(activities[1].content.body, /Running vitest/);

    // Action event: first goes through immediately, duplicate ignored
    await watcher.handleWatcherEvent("sess-1", {
      event: "action",
      action: "Explored",
      parameter: "2 files (runtime.ts, outbound.ts)",
    });
    await watcher.handleWatcherEvent("sess-1", {
      event: "action",
      action: "Explored",
      parameter: "2 files (runtime.ts, outbound.ts)",
    });
    assert.equal(activities.length, 3);
    assert.deepEqual(activities[2].content, {
      type: "action",
      action: "Explored",
      parameter: "2 files (runtime.ts, outbound.ts)",
    });

    // Any stray idle event must NEVER emit a fallback response or mark session complete
    await watcher.handleWatcherEvent("sess-1", {
      event: "idle",
      finalText: "",
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(activities.length, 3);
    assert.equal(sessionStore.get("sess-1").status, "active");
    assert.equal(watcher.activeCount(), 1);

    // Explicit stop terminates child cleanly (e.g. after remote callback completes session)
    watcher.stop("sess-1");
    assert.equal(watcher.activeCount(), 0);
    assert.deepEqual(spawned[0].child.killedSignals, ["SIGTERM"]);

    // stopAll terminates remaining watchers (and isResume forwards --resume)
    sessionStore.upsert("sess-2", {
      agyConversationId: "conv-2",
      status: "active",
    });
    watcher.start({ agentSessionId: "sess-2", conversationId: "conv-2", isResume: true });
    assert.equal(watcher.activeCount(), 1);
    assert.ok(spawned[1].args.includes("--resume"));
    watcher.stopAll();
    assert.equal(watcher.activeCount(), 0);
    assert.deepEqual(spawned[1].child.killedSignals, ["SIGTERM"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("watch_remote_agent.py never emits idle completion heuristic", () => {
  const src = fs.readFileSync(WATCH_SCRIPT, "utf8");
  assert.ok(!src.includes('"event": "idle"'));
  assert.ok(!src.includes("should_emit_idle"));
});

test("RemoteStreamWatcher extracts PR URLs from actions, preserving Antigravity Remote and deduplicating updates", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-watcher-pr-"));
  try {
    const sessionUpdates = [];
    const activities = [];
    const sessionStore = new SessionStore(path.join(tmpDir, "sessions.json"));

    sessionStore.upsert("sess-pr", {
      agyConversationId: "conv-pr-1",
      issueIdentifier: "ENG-101",
      status: "active",
    });

    const watcher = new RemoteStreamWatcher({
      config: {
        rootDir: tmpDir,
        launcher: { pythonBin: "python3", agyBin: "agy" },
        paths: { watchScript: WATCH_SCRIPT },
        watcher: { enabled: true, statusThrottleMs: 1000, actionThrottleMs: 0 },
      },
      linearClient: {
        async createAgentActivity(payload) {
          activities.push(payload);
          return { success: true };
        },
        async updateAgentSession(payload) {
          sessionUpdates.push(payload);
          return { success: true };
        },
      },
      sessionStore,
      spawnImpl: () => makeFakeChild(),
      logger: { log() {}, warn() {}, error() {} },
    });

    watcher.start({ agentSessionId: "sess-pr", conversationId: "conv-pr-1", issueIdentifier: "ENG-101" });

    await watcher.handleWatcherEvent("sess-pr", {
      event: "action",
      action: "Ran",
      parameter: "gh pr create -> https://github.com/acme/backend-app/pull/205",
    });
    assert.equal(sessionUpdates.length, 1);
    assert.deepEqual(sessionUpdates[0].externalUrls, [
      { label: "Antigravity Remote", url: "https://antigravity.google.com" },
      { label: "PR #205", url: "https://github.com/acme/backend-app/pull/205" },
    ]);
    assert.equal(sessionStore.get("sess-pr").prNumber, 205);

    // Same PR mentioned in another action should not trigger a duplicate updateAgentSession
    await watcher.handleWatcherEvent("sess-pr", {
      event: "action",
      action: "Ran",
      parameter: "gh pr view https://github.com/acme/backend-app/pull/205",
    });
    assert.equal(sessionUpdates.length, 1);
    watcher.stopAll();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

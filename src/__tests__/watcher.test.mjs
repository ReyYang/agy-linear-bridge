import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../config.mjs";
import { RemoteAgentLauncher } from "../launcher.mjs";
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

    // Empty idle event must NEVER emit a response or mark session complete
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

test("watch_remote_agent.py should_emit_idle covers all 5 idle/grace/anti-stale cases", () => {
  const py = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('w', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "h1 = mod.compute_text_hash('Turn 1 reply')",
    "h2 = mod.compute_text_hash('Turn 2 new reply')",
    "results = {",
    "  'not_idle': mod.should_emit_idle(is_idle=False, final_text='Done', saw_running=True, is_resume=False, elapsed_since_attached=30, idle_stable_seconds=15, final_text_hash=h1),",
    "  'empty_text': mod.should_emit_idle(is_idle=True, final_text='   ', saw_running=True, is_resume=False, elapsed_since_attached=30, idle_stable_seconds=15),",
    "  'unstable_idle': mod.should_emit_idle(is_idle=True, final_text='Done', saw_running=True, is_resume=False, elapsed_since_attached=30, idle_stable_seconds=9.5, final_text_hash=h1, idle_confirm_seconds=10.0),",
    "  'stale_hash_blocked': mod.should_emit_idle(is_idle=True, final_text='Turn 1 reply', saw_running=False, is_resume=True, elapsed_since_attached=120, idle_stable_seconds=30, previous_text_hash=h1, final_text_hash=h1),",
    "  'resume_grace_blocked': mod.should_emit_idle(is_idle=True, final_text='Fast text', saw_running=False, is_resume=True, elapsed_since_attached=20, idle_stable_seconds=15, previous_text_hash=h1, final_text_hash=h2, resume_grace_seconds=45.0),",
    "  'ready_after_running': mod.should_emit_idle(is_idle=True, final_text='Turn 2 new reply', saw_running=True, is_resume=True, elapsed_since_attached=18, idle_stable_seconds=10.0, previous_text_hash=h1, final_text_hash=h2),",
    "  'ready_same_text_after_running': mod.should_emit_idle(is_idle=True, final_text='Turn 1 reply', saw_running=True, is_resume=True, elapsed_since_attached=25, idle_stable_seconds=12.0, previous_text_hash=h1, final_text_hash=h1),",
    "  'ready_resume_past_grace_new_hash': mod.should_emit_idle(is_idle=True, final_text='Turn 2 new reply', saw_running=False, is_resume=True, elapsed_since_attached=50, idle_stable_seconds=12.0, previous_text_hash=h1, final_text_hash=h2, resume_grace_seconds=45.0),",
    "  'ready_turn1_fast_idle': mod.should_emit_idle(is_idle=True, final_text='Turn 2 new reply', saw_running=False, is_resume=False, elapsed_since_attached=12, idle_stable_seconds=10.0, final_text_hash=h2),",
    "}",
    "print(json.dumps(results))",
  ].join("\n");
  const out = JSON.parse(execFileSync("python3", ["-c", py, WATCH_SCRIPT], { encoding: "utf8" }));
  assert.equal(out.not_idle, false);
  assert.equal(out.empty_text, false);
  assert.equal(out.unstable_idle, false);
  assert.equal(out.stale_hash_blocked, false);
  assert.equal(out.resume_grace_blocked, false);
  assert.equal(out.ready_after_running, true);
  assert.equal(out.ready_same_text_after_running, true);
  assert.equal(out.ready_resume_past_grace_new_hash, true);
  assert.equal(out.ready_turn1_fast_idle, true);
});

test("watch_remote_agent.py preserves Markdown indentation, paragraph spacing, Worked for marker, and keeps head up to 12000 chars", () => {
  const formattedFrame = [
    "  Worked for <1s",
    "  Summary of changes:",
    "",
    "  - Top bullet",
    "    - Nested detail",
    "",
    "  ```js",
    "  if (ok) {",
    "    return 42;",
    "  }",
    "  ```",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "? for shortcuts   remote · backend-app",
  ];
  const snap = parseSnapshotWithPython(formattedFrame);
  assert.equal(snap.isIdle, true);
  assert.ok(snap.finalTextHash && snap.finalTextHash.length === 64);
  assert.equal(
    snap.finalText,
    [
      "Summary of changes:",
      "",
      "- Top bullet",
      "  - Nested detail",
      "",
      "```js",
      "if (ok) {",
      "  return 42;",
      "}",
      "```",
    ].join("\n")
  );

  const longStart = "HEAD_MARKER_" + "A".repeat(12050);
  const longEnd = "_TAIL_DROPPED";
  const longFrame = [
    "Worked for 23 seconds",
    `  ${longStart}${longEnd}`,
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "? for shortcuts   remote · backend-app",
  ];
  const longSnap = parseSnapshotWithPython(longFrame);
  assert.ok(longSnap.finalText.startsWith("HEAD_MARKER_"));
  assert.ok(!longSnap.finalText.includes("_TAIL_DROPPED"));
  assert.ok(longSnap.finalText.includes("...(truncated; full output in Antigravity Remote)"));
  assert.ok(longSnap.finalText.length <= 12000);
});

test("RemoteStreamWatcher mirrors verbatim idle response, attaches PRs, passes resume hashes, and guards terminal rejections", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-watcher-idle-"));
  try {
    const defaultCfg = loadConfig(tmpDir, {});
    assert.equal(defaultCfg.watcher.idleGraceMs, 10_000);

    const spawned = [];
    const activities = [];
    const sessionUpdates = [];
    const sessionStore = new SessionStore(path.join(tmpDir, "sessions.json"));

    sessionStore.upsert("sess-mirror", {
      agyConversationId: "conv-mirror-1",
      issueIdentifier: "ENG-201",
      status: "active",
    });

    const watcher = new RemoteStreamWatcher({
      config: {
        rootDir: tmpDir,
        launcher: { pythonBin: "python3", agyBin: "agy" },
        paths: { watchScript: WATCH_SCRIPT },
        watcher: { enabled: true, idleGraceMs: 10_000 },
      },
      linearClient: {
        async createAgentActivity(payload) {
          activities.push(payload);
          return { success: true, agentActivity: { id: `act-${activities.length}` } };
        },
        async updateAgentSession(payload) {
          sessionUpdates.push(payload);
          return { success: true };
        },
      },
      sessionStore,
      spawnImpl: (bin, args) => {
        const child = makeFakeChild();
        spawned.push({ bin, args, child });
        return child;
      },
      logger: { log() {}, warn() {}, error() {} },
    });

    watcher.start({
      agentSessionId: "sess-mirror",
      conversationId: "conv-mirror-1",
      issueIdentifier: "ENG-201",
    });
    assert.ok(spawned[0].args.includes("--idle-confirm-seconds"));
    assert.equal(spawned[0].args[spawned[0].args.indexOf("--idle-confirm-seconds") + 1], "10");
    assert.ok(!spawned[0].args.includes("--previous-text-hash"));

    const verbatimText = "已完成修复：\n\n- PR: https://github.com/acme/backend-app/pull/777\n- 单测全绿";
    await watcher.handleWatcherEvent("sess-mirror", {
      event: "idle",
      finalText: verbatimText,
      finalTextHash: "abc123hash",
      sawRunning: true,
    });

    assert.equal(activities.length, 1);
    assert.equal(activities[0].ephemeral, false);
    assert.deepEqual(activities[0].content, { type: "response", body: verbatimText });
    assert.equal(sessionUpdates.length, 1);
    assert.deepEqual(sessionUpdates[0].externalUrls, [
      { label: "Antigravity Remote", url: "https://antigravity.google.com" },
      { label: "PR #777", url: "https://github.com/acme/backend-app/pull/777" },
    ]);
    const completed = sessionStore.get("sess-mirror");
    assert.equal(completed.status, "complete");
    assert.equal(completed.lastActivityType, "response");
    assert.equal(completed.completionSource, "watcher");
    assert.equal(completed.lastMirroredTextHash, "abc123hash");
    assert.equal(watcher.activeCount(), 0);

    // Follow-up resume automatically forwards --resume and --previous-text-hash from sessionStore
    sessionStore.upsert("sess-mirror", { status: "active" });
    watcher.start({
      agentSessionId: "sess-mirror",
      conversationId: "conv-mirror-1",
      issueIdentifier: "ENG-201",
      isResume: true,
    });
    assert.ok(spawned[1].args.includes("--resume"));
    assert.ok(spawned[1].args.includes("--previous-text-hash"));
    assert.equal(
      spawned[1].args[spawned[1].args.indexOf("--previous-text-hash") + 1],
      "abc123hash"
    );

    // Edge 409 terminal rejection ({ success: false }) must not overwrite store as completionSource: "watcher"
    const rejectingWatcher = new RemoteStreamWatcher({
      config: {
        rootDir: tmpDir,
        launcher: { pythonBin: "python3", agyBin: "agy" },
        paths: { watchScript: WATCH_SCRIPT },
        watcher: { enabled: true },
      },
      linearClient: {
        async createAgentActivity() {
          return { success: false, terminal: true };
        },
        async updateAgentSession() {
          return { success: true };
        },
      },
      sessionStore,
      spawnImpl: () => makeFakeChild(),
      logger: { log() {}, warn() {}, error() {} },
    });
    sessionStore.upsert("sess-race", {
      agyConversationId: "conv-race",
      status: "active",
      completionSource: "callback",
    });
    rejectingWatcher.start({
      agentSessionId: "sess-race",
      conversationId: "conv-race",
      issueIdentifier: "ENG-202",
    });
    await rejectingWatcher.handleWatcherEvent("sess-race", {
      event: "idle",
      finalText: "Race idle text",
      finalTextHash: "racehash",
    });
    assert.equal(sessionStore.get("sess-race").completionSource, "callback");
    assert.equal(sessionStore.get("sess-race").status, "active");
    assert.equal(rejectingWatcher.activeCount(), 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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

test("launch_remote_agent.py resume confirmation guards cold uVM wake, fatal errors, and --effort suppression", () => {
  const launchScript = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    "scripts",
    "launch_remote_agent.py"
  );
  const py = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('l', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "out = {",
    "  'cold_wait_3s': mod.evaluate_resume_confirmation(post_send_log='Cloud summaries: 0 updated', post_send_pty='', elapsed_since_send=3.5, uvm_elapsed=None),",
    "  'cold_uvm_early': mod.evaluate_resume_confirmation(post_send_log='cloudproxy: starting on ACE uVM dbx1', post_send_pty='', elapsed_since_send=4.0, uvm_elapsed=4.0, post_uvm_log=''),",
    "  'cold_uvm_ready': mod.evaluate_resume_confirmation(post_send_log='cloudproxy: starting on ACE uVM dbx1', post_send_pty='', elapsed_since_send=8.5, uvm_elapsed=8.2, post_uvm_log=''),",
    "  'warm_summary_1': mod.evaluate_resume_confirmation(post_send_log='Cloud summaries: 1 updated', post_send_pty='', elapsed_since_send=3.2, uvm_elapsed=None),",
    "  'warm_spinner': mod.evaluate_resume_confirmation(post_send_log='', post_send_pty='esc to cancel', elapsed_since_send=3.2, uvm_elapsed=None),",
    "  'grace_expired': mod.evaluate_resume_confirmation(post_send_log='', post_send_pty='', elapsed_since_send=45.5, uvm_elapsed=None, resume_confirm_timeout=45.0),",
    "  'fatal_canceled': mod.evaluate_resume_confirmation(post_send_log='cloudproxy: warming up the uVM failed: context canceled', post_send_pty='', elapsed_since_send=6.0, uvm_elapsed=None),",
    "  'fatal_wake': mod.find_cloud_fatal_error('language server: uVM failed to wake'),",
    "  'ignore_no_uvm': mod.find_cloud_fatal_error('cloudproxy: failed because no uvm ahead'),",
    "  'effort_suffixed': mod.should_pass_effort_flag('gemini-4-neon-high', 'high'),",
    "  'effort_unsuffixed': mod.should_pass_effort_flag('gemini-pro-orchestrator', 'high'),",
    "}",
    "print(json.dumps(out))",
  ].join("\n");

  const res = JSON.parse(
    execFileSync("python3", ["-c", py, launchScript], { encoding: "utf8" })
  );
  assert.deepEqual(res.cold_wait_3s, [false, null]);
  assert.deepEqual(res.cold_uvm_early, [false, null]);
  assert.deepEqual(res.cold_uvm_ready, [true, null]);
  assert.deepEqual(res.warm_summary_1, [true, null]);
  assert.deepEqual(res.warm_spinner, [true, null]);
  assert.deepEqual(res.grace_expired, [true, null]);
  assert.equal(res.fatal_canceled[0], false);
  assert.match(res.fatal_canceled[1], /context canceled/);
  assert.match(res.fatal_wake, /uVM failed to wake/);
  assert.equal(res.ignore_no_uvm, null);
  assert.equal(res.effort_suffixed, false);
  assert.equal(res.effort_unsuffixed, true);
});

test("watch_remote_agent.py extracts no-marker direct replies, MiniTerm.raw_lines preserves blank rows, and RemoteStreamWatcher logs diagnostics", async () => {
  const directReplyFrame = [
    "      ▄▀▀▄        Antigravity CLI 1.5.24",
    "     ▀▀▀▀▀▀       user@example.com (Google AI Ultra)",
    "    Gemini 4 Neon (High) workspace",
    "> 设计稿在哪里？",
    "第一段：目前还没提交 Figma 链接。",
    "",
    "第二段：代码接口已经准备好了。",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "? for shortcuts   remote · yubai · Gemini 4 Neon · high",
  ];
  const directSnap = parseSnapshotWithPython(directReplyFrame);
  assert.equal(directSnap.isRunning, false);
  assert.equal(directSnap.isIdle, true);
  assert.equal(directSnap.hasShortcuts, true);
  assert.match(directSnap.footerPreview, /\? for shortcuts/);
  assert.equal(
    directSnap.finalText,
    "第一段：目前还没提交 Figma 链接。\n\n第二段：代码接口已经准备好了。"
  );

  // Verify MiniTerm.raw_lines keeps internal blank paragraph lines
  const provScript = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    "scripts",
    "provision_remote_projects.py"
  );
  const pyTerm = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('p', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "t = mod.MiniTerm(rows=6, cols=40)",
    "t.feed('Line 1\\r\\n\\r\\nLine 2\\r\\n')",
    "print(json.dumps(t.raw_lines()[:4]))",
  ].join("\n");
  const rawLines = JSON.parse(
    execFileSync("python3", ["-c", pyTerm, provScript], { encoding: "utf8" })
  );
  assert.deepEqual(rawLines, ["Line 1", "", "Line 2", ""]);

  // Verify RemoteStreamWatcher logs diagnostic events without sending Linear activities or stopping
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-watcher-diag-"));
  try {
    const warnings = [];
    const activities = [];
    const sessionStore = new SessionStore(path.join(tmpDir, "sessions.json"));
    sessionStore.upsert("sess-diag", {
      agyConversationId: "conv-diag-1",
      issueIdentifier: "YHU-7",
      status: "active",
    });
    const watcher = new RemoteStreamWatcher({
      config: {
        rootDir: tmpDir,
        launcher: { pythonBin: "python3", agyBin: "agy" },
        paths: { watchScript: WATCH_SCRIPT },
        watcher: { enabled: true },
      },
      linearClient: {
        async createAgentActivity(payload) {
          activities.push(payload);
          return { success: true };
        },
        async updateAgentSession() {
          return { success: true };
        },
      },
      sessionStore,
      spawnImpl: () => makeFakeChild(),
      logger: {
        log() {},
        warn(msg) {
          warnings.push(msg);
        },
        error() {},
      },
    });
    watcher.start({ agentSessionId: "sess-diag", conversationId: "conv-diag-1", issueIdentifier: "YHU-7" });
    await watcher.handleWatcherEvent("sess-diag", {
      event: "diagnostic",
      elapsedSeconds: 92.1,
      isRunning: false,
      isIdle: false,
      sawRunning: true,
      finalTextLen: 0,
      hasShortcuts: false,
      hasPromptBox: false,
      footerPreview: "Hindsight · coding-agent::agy-linear-bridge",
      contentTailPreview: "Thinking...",
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Diagnostic session=sess-diag/);
    assert.match(warnings[0], /sawRunning=true/);
    assert.match(warnings[0], /promptBox=false/);
    assert.match(warnings[0], /contentTail="Thinking\.\.\."/);
    assert.equal(activities.length, 0);
    assert.equal(watcher.activeCount(), 1);
    watcher.stopAll();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("watch_remote_agent.py handles custom/absent statusLine, artifact hints, login screen, MiniTerm CJK/CSI, and settings override", () => {
  // 1. Custom statusLine (e.g. Hindsight) replaces `? for shortcuts` with a Chinese reply
  const hindsightFooterFrame = [
    "> 如何呢",
    "已完成核心模型重构，并附带全部单测通过。",
    "",
    "第二段：接口说明如下。",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "Hindsight · coding-agent::agy-linear-bridge",
  ];
  const hindsightSnap = parseSnapshotWithPython(hindsightFooterFrame);
  assert.equal(hindsightSnap.isRunning, false);
  assert.equal(hindsightSnap.hasShortcuts, false);
  assert.equal(hindsightSnap.hasPromptBox, true);
  assert.equal(hindsightSnap.isIdle, true);
  assert.equal(
    hindsightSnap.finalText,
    "已完成核心模型重构，并附带全部单测通过。\n\n第二段：接口说明如下。"
  );

  // 2. Statusline turned completely off (nothing below bottom divider)
  const noFooterFrame = [
    "Worked for 12s",
    "全部检查完成，无需人工干预。",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
  ];
  const noFooterSnap = parseSnapshotWithPython(noFooterFrame);
  assert.equal(noFooterSnap.isRunning, false);
  assert.equal(noFooterSnap.hasShortcuts, false);
  assert.equal(noFooterSnap.hasPromptBox, true);
  assert.equal(noFooterSnap.isIdle, true);
  assert.equal(noFooterSnap.finalText, "全部检查完成，无需人工干预。");

  // 3. Login selection screen must NEVER look like an idle prompt box
  const loginScreenFrame = [
    "Welcome to the Antigravity CLI. You are currently not signed in.",
    "Select login method:",
    "> 1. Google OAuth",
    "  2. Use a Google Cloud project",
    "Hindsight · coding-agent::agy-linear-bridge",
  ];
  const loginSnap = parseSnapshotWithPython(loginScreenFrame);
  assert.equal(loginSnap.hasPromptBox, false);
  assert.equal(loginSnap.isIdle, false);

  // 4a. Artifact review hint combined with running spinner
  const artifactSpinnerFrame = [
    "⠋ Working...   1 artifact · /artifact to review",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "Hindsight · coding-agent::agy-linear-bridge",
  ];
  const artifactSpinnerSnap = parseSnapshotWithPython(artifactSpinnerFrame);
  assert.equal(artifactSpinnerSnap.isRunning, true);
  assert.equal(artifactSpinnerSnap.isIdle, false);
  assert.equal(artifactSpinnerSnap.statusText, "Working");

  // 4b. Artifact review hint left at bottom after turn finishes must be stripped from finalText
  const artifactIdleFrame = [
    "Worked for 42 seconds",
    "核心重构与测试已经完成。",
    "1 artifact · /artifact to review",
    "Press ctrl+r to review pending artifacts.",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "Hindsight · coding-agent::agy-linear-bridge",
  ];
  const artifactIdleSnap = parseSnapshotWithPython(artifactIdleFrame);
  assert.equal(artifactIdleSnap.isRunning, false);
  assert.equal(artifactIdleSnap.isIdle, true);
  assert.equal(artifactIdleSnap.finalText, "核心重构与测试已经完成。");

  // 4c. Only startup banner + artifact review hint without real conversation content
  const bannerOnlyArtifactFrame = [
    "      ▄▀▀▄        Antigravity CLI 1.5.24",
    "     ▀▀▀▀▀▀       user@example.com (Google AI Ultra)",
    "1 artifact · /artifact to review",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "Hindsight · coding-agent::agy-linear-bridge",
  ];
  const bannerOnlyArtifactSnap = parseSnapshotWithPython(bannerOnlyArtifactFrame);
  assert.equal(bannerOnlyArtifactSnap.hasPromptBox, true);
  assert.equal(bannerOnlyArtifactSnap.hasConversationContent, false);
  assert.equal(bannerOnlyArtifactSnap.isIdle, false);

  // 5a. `esc to cancel` as TUI status tail in content_lines keeps isRunning=true
  const escCancelTailFrame = [
    "● Ran (swift test)",
    "(12s · esc to cancel)",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "Hindsight · coding-agent::agy-linear-bridge",
  ];
  const escCancelTailSnap = parseSnapshotWithPython(escCancelTailFrame);
  assert.equal(escCancelTailSnap.isRunning, true);
  assert.equal(escCancelTailSnap.isIdle, false);

  // 5b. Normal assistant prose mentioning `esc to cancel` stays idle
  const escProseFrame = [
    "Worked for 8s",
    "当任务在运行中时，CLI 底部会显示 esc to cancel 提示。",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "Hindsight · coding-agent::agy-linear-bridge",
  ];
  const escProseSnap = parseSnapshotWithPython(escProseFrame);
  assert.equal(escProseSnap.isRunning, false);
  assert.equal(escProseSnap.isIdle, true);
  assert.match(escProseSnap.finalText, /esc to cancel/);

  // 6. MiniTerm CJK wide characters + CSI positioning/erase/rep/altScreen
  const provScript = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    "scripts",
    "provision_remote_projects.py"
  );
  const pyMiniTerm = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('p', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "t = mod.MiniTerm(rows=8, cols=40)",
    "t.feed('Old noise\\x1b[?1049h')",
    "t.feed('\\x1b[1;1H中文：hello\\x1b[2d\\x1b[1G第\\x1b[2C二行')",
    "t.feed('\\x1b[3;1H\\x1b[3C-\\x1b[3b!')",
    "t.feed('\\x1b[4;1Habcd\\x1b[4;2H\\x1b[2X')",
    "print(json.dumps(t.raw_lines()[:4], ensure_ascii=False))",
  ].join("\n");
  const termOut = JSON.parse(
    execFileSync("python3", ["-c", pyMiniTerm, provScript], { encoding: "utf8" })
  );
  assert.equal(termOut[0], "中文：hello");
  assert.equal(termOut[1], "第  二行");
  assert.equal(termOut[2], "   ----!");
  assert.equal(termOut[3], "a  d");

  // 7. launch_remote_agent.py build_agy_settings_override
  const launchScript = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    "scripts",
    "launch_remote_agent.py"
  );
  const pySettings = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('l', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "print(json.dumps({",
    "  'no_g1': json.loads(mod.build_agy_settings_override(False)),",
    "  'with_g1': json.loads(mod.build_agy_settings_override(True)),",
    "}))",
  ].join("\n");
  const settingsOut = JSON.parse(
    execFileSync("python3", ["-c", pySettings, launchScript], { encoding: "utf8" })
  );
  assert.deepEqual(settingsOut.no_g1, {
    statusLine: null,
    queuedMessages: "send-immediately",
  });
  assert.deepEqual(settingsOut.with_g1, {
    useG1Credits: false,
    statusLine: null,
    queuedMessages: "send-immediately",
  });
});

test("PtySession incremental UTF-8 decoder & MiniTerm.raw_lines prevent replacement-char mojibake and preserve blank lines across split chunks", () => {
  const provScript = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    "scripts",
    "provision_remote_projects.py"
  );
  const py = [
    "import importlib.util, json, sys",
    "spec_p = importlib.util.spec_from_file_location('p', sys.argv[1])",
    "mod_p = importlib.util.module_from_spec(spec_p)",
    "spec_p.loader.exec_module(mod_p)",
    "spec_w = importlib.util.spec_from_file_location('w', sys.argv[2])",
    "mod_w = importlib.util.module_from_spec(spec_w)",
    "spec_w.loader.exec_module(mod_w)",
    "sess = mod_p.PtySession('agy', '/tmp', [], rows=20, cols=80)",
    "sample = '\\r\\n'.join([",
    "  'Worked for 5s',",
    "  '  1. 第一段说明',",
    "  '',",
    "  '  2. 默认选中「计入本月计划」（建议）',",
    "  '─' * 40,",
    "  '>',",
    "  '─' * 40,",
    "  '? for shortcuts   remote · yubai',",
    "]).encode('utf-8')",
    "needle = '计划」'.encode('utf-8')",
    "split_at = sample.index(needle) + 7",
    "chunk1, chunk2 = sample[:split_at], sample[split_at:]",
    "sess.term.feed(sess._utf8_decoder.decode(chunk1, final=False))",
    "sess.term.feed(sess._utf8_decoder.decode(chunk2, final=False))",
    "snap = mod_w.extract_snapshot(sess.term.raw_lines())",
    "print(json.dumps(snap, ensure_ascii=False))",
  ].join("\n");
  const snap = JSON.parse(
    execFileSync("python3", ["-c", py, provScript, WATCH_SCRIPT], { encoding: "utf8" })
  );
  assert.equal(snap.isIdle, true);
  assert.ok(!snap.finalText.includes("\ufffd"));
  assert.equal(snap.finalText, "1. 第一段说明\n\n2. 默认选中「计入本月计划」（建议）");
});

test("RemoteStreamWatcher StringDecoder reassembles 3-byte UTF-8 CJK characters split across child stdout chunks", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-watcher-utf8-"));
  try {
    const spawned = [];
    const activities = [];
    const sessionStore = new SessionStore(path.join(tmpDir, "sessions.json"));

    sessionStore.upsert("sess-utf8", {
      agyConversationId: "conv-utf8-1",
      issueIdentifier: "YHU-7",
      status: "active",
    });

    const watcher = new RemoteStreamWatcher({
      config: {
        rootDir: tmpDir,
        launcher: { pythonBin: "python3", agyBin: "agy" },
        paths: { watchScript: WATCH_SCRIPT },
        watcher: { enabled: true },
      },
      linearClient: {
        async createAgentActivity(payload) {
          activities.push(payload);
          return { success: true };
        },
        async updateAgentSession() {
          return { success: true };
        },
      },
      sessionStore,
      spawnImpl: (_bin, _args) => {
        const child = makeFakeChild();
        spawned.push(child);
        return child;
      },
      logger: { log() {}, warn() {}, error() {} },
    });

    watcher.start({
      agentSessionId: "sess-utf8",
      conversationId: "conv-utf8-1",
      issueIdentifier: "YHU-7",
    });

    const expectedText = "2. 默认选中「计入本月计划」（建议）";
    const fullLine = Buffer.from(
      `${JSON.stringify({ event: "idle", finalText: expectedText, sawRunning: true })}\n`,
      "utf8"
    );
    const closingQuoteIdx = fullLine.indexOf(Buffer.from("」", "utf8"));
    assert.ok(closingQuoteIdx > 0);
    // Split directly inside the 3-byte U+300D ('」': e3 | 80 8d) sequence
    const part1 = fullLine.subarray(0, closingQuoteIdx + 1);
    const part2 = fullLine.subarray(closingQuoteIdx + 1);

    spawned[0].stdout.emit("data", part1);
    spawned[0].stdout.emit("data", part2);

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(activities.length, 1);
    assert.equal(activities[0].content.type, "response");
    assert.equal(activities[0].content.body, expectedText);
    assert.ok(!activities[0].content.body.includes("\ufffd"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MiniTerm handles VT100 tabs (8-col stops), reverse index, scrollback, and prevents Thought-header overwrite corruption", () => {
  const provScript = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    "scripts",
    "provision_remote_projects.py"
  );
  const py = [
    "import importlib.util, json, sys",
    "spec_p = importlib.util.spec_from_file_location('p', sys.argv[1])",
    "mod_p = importlib.util.module_from_spec(spec_p)",
    "spec_p.loader.exec_module(mod_p)",
    "spec_w = importlib.util.spec_from_file_location('w', sys.argv[2])",
    "mod_w = importlib.util.module_from_spec(spec_w)",
    "spec_w.loader.exec_module(mod_w)",
    "# 1) Exact YHU-8 regression: `▸ Thought for 7s` (16 cols) updated via `\\r\\t\\t, 1.0k tokens`",
    "t = mod_p.MiniTerm(rows=12, cols=80)",
    "t.feed('▸ Thought for 7s\\r\\t\\t, 1.0k tokens\\r\\n\\r\\n  正文第一行\\r\\n      • 二级条目\\r\\n')",
    "t.feed('─' * 40 + '\\r\\n>\\r\\n' + '─' * 40 + '\\r\\n? for shortcuts')",
    "snap = mod_w.extract_snapshot(t.raw_lines())",
    "# 2) Scrollback preserves lines scrolled past viewport height when max_scrollback > 0",
    "t2 = mod_p.MiniTerm(rows=4, cols=40, max_scrollback=20)",
    "for i in range(1, 8): t2.feed(f'line-{i}\\r\\n')",
    "# 3) Reverse index (ESC M) and save/restore cursor (ESC 7 / ESC 8)",
    "t3 = mod_p.MiniTerm(rows=4, cols=40)",
    "t3.feed('row0\\r\\nrow1\\x1b7\\x1bMtop\\x1b8!')",
    "print(json.dumps({",
    "  'header': t.raw_lines()[0],",
    "  'finalText': snap['finalText'],",
    "  'scrollback_raw': [l for l in t2.raw_lines() if l],",
    "  'ri_rows': t3.raw_lines()[:2],",
    "}, ensure_ascii=False))",
  ].join("\n");
  const out = JSON.parse(
    execFileSync("python3", ["-c", py, provScript, WATCH_SCRIPT], { encoding: "utf8" })
  );
  assert.equal(out.header, "▸ Thought for 7s, 1.0k tokens");
  assert.equal(out.finalText, "正文第一行\n    • 二级条目");
  assert.ok(!out.finalText.includes("1.0k tokens"));
  assert.deepEqual(out.scrollback_raw, [
    "line-1",
    "line-2",
    "line-3",
    "line-4",
    "line-5",
    "line-6",
    "line-7",
  ]);
  assert.equal(out.ri_rows[0], "row0top");
  assert.equal(out.ri_rows[1], "row1!");
});

test("watch_remote_agent.py blocks stale Turn-1 replay on resume even when hash differs (YHU-8 Turn-2 regression) and scopes turns strictly past last prompt", () => {
  const py = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('w', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "h1_corrupt = mod.compute_text_hash(', 1.0k tokens 7s\\n\\n  Turn 1 old reply')",
    "h1_clean = mod.compute_text_hash('Turn 1 old reply')",
    "h2_new = mod.compute_text_hash('Turn 2 real reply')",
    "# 1) Turn 1 completed with different hash (or via Callback with empty hash); at t=60s still showing Turn 1 unchanged -> BLOCKED",
    "blocked_initial_same = mod.should_emit_idle(is_idle=True, final_text='Turn 1 old reply', saw_running=False, is_resume=True, elapsed_since_attached=60.0, idle_stable_seconds=50.0, previous_text_hash=h1_corrupt, final_text_hash=h1_clean, initial_idle_hash=h1_clean, prompt_anchor='2：本月先攒和存着', prompt_anchor_seen=False)",
    "blocked_no_prev_hash = mod.should_emit_idle(is_idle=True, final_text='Turn 1 old reply', saw_running=False, is_resume=True, elapsed_since_attached=120.0, idle_stable_seconds=100.0, previous_text_hash='', final_text_hash=h1_clean, initial_idle_hash=h1_clean)",
    "# 2) Fast Turn 2 finished before attach: prompt anchor IS above new reply -> ALLOWED after grace",
    "allowed_fast_anchor = mod.should_emit_idle(is_idle=True, final_text='Turn 2 real reply', saw_running=False, is_resume=True, elapsed_since_attached=50.0, idle_stable_seconds=12.0, previous_text_hash=h1_clean, final_text_hash=h2_new, initial_idle_hash=h2_new, prompt_anchor='2：本月先攒和存着', prompt_anchor_seen=True)",
    "# 3) Turn 2 prompt echoed on screen with multi-line continuation & no Thought marker yet must NOT leak Turn 1 or user prompt",
    "mid_turn2_frame = [",
    "  '▸ Thought for 7s, 1.0k tokens',",
    "  '  Turn 1 old reply',",
    "  '> 1：B',",
    "  '  2：本月先攒和存着是两个概念',",
    "  '  我觉得这里逻辑有点乱',",
    "  '  > Callback (primary lossless Markdown reply): POST https://edge/api/sessions/s1/activity · Authorization: Bearer supersecret12345678901234567890',",
    "  '─' * 40,",
    "  '>',",
    "  '─' * 40,",
    "  '? for shortcuts',",
    "]",
    "mid_snap = mod.extract_snapshot(mid_turn2_frame, prompt_anchor='2：本月先攒和存着', prompt_tail='我觉得这里逻辑有点乱')",
    "# 4) Completed Turn 2 after prompt anchor sets hasPromptAnchor=True and redacts any Bearer token",
    "done_turn2_frame = [",
    "  '▸ Thought for 7s, 1.0k tokens',",
    "  '  Turn 1 old reply',",
    "  '> 1：B',",
    "  '  2：本月先攒和存着是两个概念',",
    "  '▸ Thought for 1m 20s, 7.3k tokens',",
    "  '  太好了，这样拆开想清楚很多。',",
    "  '  (debug Authorization: Bearer tok_secret_value_1234567890123456)',",
    "  '─' * 40,",
    "  '>',",
    "  '─' * 40,",
    "  '? for shortcuts',",
    "]",
    "done_snap = mod.extract_snapshot(done_turn2_frame, prompt_anchor='2：本月先攒和存着', prompt_tail='我觉得这里逻辑有点乱')",
    "# 5) Stray `, 1.0k tokens 7s` chrome line is stripped and never breaks dedent",
    "stray_frame = [",
    "  '● Ran 2 commands (git status)',",
    "  ', 1.0k tokens 7s',",
    "  '',",
    "  '  正文第一行',",
    "  '      • 子条目',",
    "  '─' * 40,",
    "  '>',",
    "  '─' * 40,",
    "  '? for shortcuts',",
    "]",
    "stray_snap = mod.extract_snapshot(stray_frame)",
    "print(json.dumps({",
    "  'blocked_initial_same': blocked_initial_same,",
    "  'blocked_no_prev_hash': blocked_no_prev_hash,",
    "  'allowed_fast_anchor': allowed_fast_anchor,",
    "  'mid_finalText': mid_snap['finalText'],",
    "  'done_finalText': done_snap['finalText'],",
    "  'done_hasPromptAnchor': done_snap['hasPromptAnchor'],",
    "  'stray_finalText': stray_snap['finalText'],",
    "}, ensure_ascii=False))",
  ].join("\n");
  const out = JSON.parse(execFileSync("python3", ["-c", py, WATCH_SCRIPT], { encoding: "utf8" }));
  assert.equal(out.blocked_initial_same, false);
  assert.equal(out.blocked_no_prev_hash, false);
  assert.equal(out.allowed_fast_anchor, true);
  assert.equal(out.mid_finalText, "");
  assert.equal(out.done_hasPromptAnchor, true);
  assert.match(out.done_finalText, /太好了，这样拆开想清楚很多。/);
  assert.ok(!out.done_finalText.includes("tok_secret_value_1234567890123456"));
  assert.match(out.done_finalText, /Authorization: Bearer \[redacted\]/);
  assert.equal(out.stray_finalText, "正文第一行\n    • 子条目");
});

test("launch_remote_agent.py mid-turn follow-up helpers detect loading screen, queued-message Alt+M fallback, and redact diagnostics", async () => {
  const launchScript = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    "scripts",
    "launch_remote_agent.py"
  );
  const py = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('l', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "print(json.dumps({",
    "  'loading_true': mod.is_screen_loading_conversation(['⡿ Loading conversation...', '>']),",
    "  'loading_false': mod.is_screen_loading_conversation(['● Ran (swift test)', '>']),",
    "  'too_early': mod.decide_send_retry_action(log_tail='', screen_lines=['>'], elapsed_since_send=3.0, retry_already_sent=False),",
    "  'already_retried': mod.decide_send_retry_action(log_tail='', screen_lines=['>'], elapsed_since_send=10.0, retry_already_sent=True),",
    "  'already_sent': mod.decide_send_retry_action(log_tail='Sending user message to conversation abc', screen_lines=['>'], elapsed_since_send=10.0, retry_already_sent=False),",
    "  'queued_hint': mod.decide_send_retry_action(log_tail='', screen_lines=['  Press ↑ to edit queued messages', '>'], elapsed_since_send=9.0, retry_already_sent=False),",
    "  'handled_not_forwarded': mod.decide_send_retry_action(log_tail='I1208 input_loop.go:104] HandleUserInput called with text: \"hi\"', screen_lines=['>'], elapsed_since_send=9.0, retry_already_sent=False),",
    "  'enter_retry': mod.decide_send_retry_action(log_tail='I1208 server_cloud.go:785] Cloud summaries: 1 updated', screen_lines=['> hi'], elapsed_since_send=9.0, retry_already_sent=False),",
    "  'redacted': mod.sanitize_diagnostic_text('Authorization: Bearer secret_token_12345678901234567890 https://uploads.linear.app/a?signature=dummy_signed_url_sig_123456'),",
    "}, ensure_ascii=False))",
  ].join("\n");
  const out = JSON.parse(execFileSync("python3", ["-c", py, launchScript], { encoding: "utf8" }));
  assert.equal(out.loading_true, true);
  assert.equal(out.loading_false, false);
  assert.equal(out.too_early, null);
  assert.equal(out.already_retried, null);
  assert.equal(out.already_sent, null);
  assert.equal(out.queued_hint, "requeue_alt_m");
  assert.equal(out.handled_not_forwarded, "requeue_alt_m");
  assert.equal(out.enter_retry, "enter");
  assert.ok(!out.redacted.includes("secret_token_12345678901234567890"));
  assert.ok(!out.redacted.includes("dummy_signed_url_sig_123456"));
  assert.match(out.redacted, /Authorization: Bearer \[REDACTED\]/);
  assert.match(out.redacted, /\?signature=\[REDACTED\]/);

  // RemoteAgentLauncher logs redacted logTail/ptyTail on failure while preserving clean err.message
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-launcher-diag-"));
  try {
    const warnings = [];
    const launcher = new RemoteAgentLauncher({
      config: {
        paths: {
          logsDir: tmpDir,
          launchScript: "/tmp/launch_remote_agent.py",
        },
        launcher: {
          pythonBin: "python3",
          agyBin: "agy",
          remoteMode: "accept-edits",
          maxConcurrentLaunches: 2,
          detachMode: true,
        },
      },
      logger: {
        warn(msg) {
          warnings.push(String(msg));
        },
      },
      execFileImpl: async () => {
        const err = new Error("Command failed");
        err.stdout = JSON.stringify({
          ok: false,
          error: "Prompt was injected into PTY but Sending user message was not observed in log",
          logFile: "/tmp/agy-YHU-8.log",
          timings: { cloudReadySeconds: 2.9, promptSentSeconds: 5.1 },
          logTail: "Cloud summaries: 1 updated",
          ptyTail:
            "Authorization: Bearer top_secret_bearer_token_abcdef1234567890 Press ↑ to edit queued messages",
        });
        throw err;
      },
    });

    await assert.rejects(
      () =>
        launcher.resume({
          conversationId: "conv-yhu-8",
          issueIdentifier: "YHU-8",
          prompt: "follow-up",
        }),
      (err) => {
        assert.equal(
          err.message,
          "Prompt was injected into PTY but Sending user message was not observed in log"
        );
        assert.match(err.ptyTail, /Press ↑ to edit queued messages/);
        assert.ok(!err.ptyTail.includes("top_secret_bearer_token_abcdef1234567890"));
        assert.match(err.ptyTail, /Authorization: Bearer \[REDACTED\]/);
        assert.equal(err.logTail, "Cloud summaries: 1 updated");
        return true;
      }
    );
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /conv=conv-yhu-8/);
    assert.match(warnings[0], /Press ↑ to edit queued messages/);
    assert.ok(!warnings[0].includes("top_secret_bearer_token_abcdef1234567890"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  OpenArtifactsConversationStore,
  OpenArtifactsLinkWorker,
  SseStreamParser,
  buildOpenArtifactsWakePrompt,
  extractWakeStateTargets,
  matchProjectForArtifact,
} from "../open-artifacts-link.mjs";

describe("OpenArtifactsLinkWorker helpers", () => {
  it("parses chunked SSE frames and fires activity on heartbeat comments", () => {
    const events = [];
    let activity = 0;
    const parser = new SseStreamParser({
      onEvent: (ev) => events.push(ev),
      onActivity: () => {
        activity += 1;
      },
    });
    parser.push(": hello\n\n: pi");
    parser.push("ng\n\nid: 51\ndata: {\"id\":\"51\",\"type\":\"wa");
    parser.push("ke\"}\n\n");
    parser.finish();
    assert.ok(activity >= 5);
    assert.deepEqual(events, [{ id: "51", data: '{"id":"51","type":"wake"}' }]);
  });

  it("matches artifacts to allowed local projects and respects deniedPathPatterns", () => {
    const projectsConfig = {
      allowedLocalRoots: ["/Users/yang/deepresearch/yubai", "/Users/yang/deepresearch/Colophon"],
      deniedPathPatterns: ["gonovus", "muyan"],
      projects: [
        {
          key: "yubai",
          name: "yubai",
          localCwd: "/Users/yang/deepresearch/yubai",
          githubRepo: "ReyYang/yubai",
          linear: { projectNames: ["Yubai"] },
        },
        {
          key: "blocked",
          name: "Blocked",
          localCwd: "/Users/yang/gonovus/secret",
        },
      ],
    };

    const yubai = matchProjectForArtifact(
      { id: "art_1", title: "余白 · Yubai UI/UX", type: "design" },
      projectsConfig,
      "/tmp/oa-fallback"
    );
    assert.equal(yubai.matched, true);
    assert.equal(yubai.cwd, "/Users/yang/deepresearch/yubai");

    const denied = matchProjectForArtifact(
      { id: "art_2", title: "Blocked Spec", type: "docs" },
      projectsConfig,
      "/tmp/oa-fallback"
    );
    assert.equal(denied.matched, false);
    assert.equal(denied.cwd, path.resolve("/tmp/oa-fallback"));

    const unknown = matchProjectForArtifact(
      { id: "art_3", title: "Weekend Notes", type: "docs" },
      projectsConfig,
      "/tmp/oa-fallback"
    );
    assert.equal(unknown.matched, false);
    assert.equal(unknown.cwd, path.resolve("/tmp/oa-fallback"));
  });

  it("persists per-artifact conversations with TTL and cwd invalidation", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-conv-test-"));
    try {
      let now = 1_000_000;
      const store = new OpenArtifactsConversationStore(path.join(dir, "oa-conversations.json"), {
        ttlMs: 60_000,
        nowFn: () => now,
      });
      store.set("art_a", "/work/yubai", "conv-123");
      assert.equal(store.get("art_a", "/work/yubai"), "conv-123");
      assert.equal(store.get("art_a", "/work/other"), null);
      now += 65_000;
      assert.equal(store.get("art_a", "/work/yubai"), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts request and thread targets and builds prompt with exact ask IDs", () => {
    const ev = {
      id: "51",
      type: "wake",
      artifact: "art_abc",
      requests: [{ id: "ask_123", userText: "把标题字号调大" }],
      threads: [{ id: "c_999" }],
    };
    assert.deepEqual(extractWakeStateTargets(ev), [
      { artifact: "art_abc", id: "ask_123", kind: "request" },
      { artifact: "art_abc", id: "c_999", kind: "thread" },
    ]);
    const prompt = buildOpenArtifactsWakePrompt({
      event: ev,
      artifact: { id: "art_abc", title: "余白 · Yubai UI/UX", type: "design" },
      resumed: true,
    });
    assert.match(prompt, /Continuing the ongoing Mac conversation/);
    assert.match(prompt, /ask_123/);
    assert.match(prompt, /把标题字号调大/);
    assert.match(prompt, /open-artifacts:\/\/artifact\/art_abc/);
  });
});

describe("OpenArtifactsLinkWorker end-to-end SSE & multi-turn", () => {
  it("acks non-wake events, executes wakes with conversation continuity, and retries fresh on stale conversation error", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-worker-test-"));
    const yubaiDir = path.join(dir, "yubai");
    fs.mkdirSync(yubaiDir, { recursive: true });
    const fallbackDir = path.join(dir, "fallback");

    const apiCalls = [];
    const cliCalls = [];
    let streamController;
    const stream = new ReadableStream({
      start(controller) {
        streamController = controller;
      },
    });
    const enc = new TextEncoder();

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes("link.events")) {
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (u.includes("link.artifacts")) {
        apiCalls.push({ kind: "artifacts" });
        return new Response(
          JSON.stringify({
            artifacts: [{ id: "art_yubai", title: "余白 · Yubai UI/UX", type: "design" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (u.includes("link.ack")) {
        apiCalls.push({ kind: "ack", body: JSON.parse(init.body) });
        return new Response("{}", { status: 200 });
      }
      if (u.includes("link.requests")) {
        apiCalls.push({ kind: "requests", body: JSON.parse(init.body) });
        return new Response("{}", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const executeLocalCliImpl = async (opts) => {
      cliCalls.push({
        cwd: opts.project.localCwd,
        conversationId: opts.conversationId,
        prompt: opts.prompt,
      });
      if (cliCalls.length === 1) {
        return { conversationId: "conv-turn-1", response: "ok1" };
      }
      if (cliCalls.length === 2) {
        // Simulate stale conversation rejection on turn 2 -> should retry fresh
        throw new Error("conversation not found");
      }
      return { conversationId: "conv-turn-2-fresh", response: "ok2" };
    };

    const config = {
      launcher: { agyBin: "agy", disableG1Credits: true },
      openArtifacts: {
        enabled: true,
        baseUrl: "https://oa.example.test",
        token: "test-token",
        model: "gemini-4-neon-medium",
        effort: "medium",
        mode: "accept-edits",
        timeoutSec: 120,
        heartbeatTimeoutMs: 60_000,
        conversationsFile: path.join(dir, "oa-conversations.json"),
        conversationTtlMs: 3600_000,
        fallbackCwd: fallbackDir,
      },
      projectsConfig: {
        allowedLocalRoots: [yubaiDir],
        deniedPathPatterns: ["gonovus"],
        projects: [{ key: "yubai", name: "yubai", localCwd: yubaiDir }],
      },
    };

    const silentLogger = { log() {}, warn() {}, error() {} };
    const worker = new OpenArtifactsLinkWorker({
      config,
      getProjectsConfig: () => config.projectsConfig,
      fetchImpl,
      executeLocalCliImpl,
      logger: silentLogger,
      backoffMs: [10],
    });

    try {
      worker.start();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(worker.isConnected, true);

      // Push a files event (should ack immediately) + two wakes on same artifact
      streamController.enqueue(
        enc.encode(
          ': hello\n\n' +
            'id: 49\ndata: {"id":"49","type":"files","artifact":"art_yubai","author":"owner","paths":["a.json"]}\n\n' +
            'id: 50\ndata: {"id":"50","type":"wake","artifact":"art_yubai","requests":[{"id":"ask_1","userText":"第一句"}]}\n\n' +
            'id: 51\ndata: {"id":"51","type":"wake","artifact":"art_yubai","requests":[{"id":"ask_2","userText":"上一句我说了啥"}]}\n\n'
        )
      );

      await new Promise((r) => setTimeout(r, 120));
      await worker.drainActiveJobs();

      assert.equal(cliCalls.length, 3);
      assert.equal(cliCalls[0].cwd, yubaiDir);
      assert.equal(cliCalls[0].conversationId, null);
      assert.equal(cliCalls[1].conversationId, "conv-turn-1");
      assert.equal(cliCalls[2].conversationId, null);
      assert.equal(worker.convStore.get("art_yubai", yubaiDir), "conv-turn-2-fresh");

      const acks = apiCalls.filter((c) => c.kind === "ack").map((c) => c.body);
      assert.deepEqual(acks, [
        { ids: ["49"] },
        { ids: ["50"], follows: true },
        { ids: ["51"], follows: true },
      ]);

      const states = apiCalls.filter((c) => c.kind === "requests").flatMap((c) => c.body.states);
      assert.ok(states.some((s) => s.id === "ask_1" && s.state === "taken"));
      assert.ok(states.some((s) => s.id === "ask_1" && s.state === "done"));
      assert.ok(states.some((s) => s.id === "ask_2" && s.state === "done"));
    } finally {
      try {
        streamController.close();
      } catch {}
      await worker.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

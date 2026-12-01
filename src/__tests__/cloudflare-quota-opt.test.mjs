import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { loadConfig, parseObservabilitySampleRate } from "../config.mjs";
import {
  D1BridgeStore,
  EDGE_SCHEMA_STATEMENTS,
  ensureEdgeSchema,
} from "../edge/d1-store.mjs";
import { EdgeRunner } from "../runner.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

function createSqliteD1Binding() {
  const sqlite = new DatabaseSync(":memory:");

  class PreparedStatement {
    constructor(sql, boundValues = []) {
      this.sql = sql;
      this.boundValues = boundValues;
    }

    bind(...values) {
      for (const v of values) {
        if (v === undefined) {
          throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported");
        }
      }
      return new PreparedStatement(this.sql, values);
    }

    async first(colName) {
      const stmt = sqlite.prepare(this.sql);
      const row = stmt.get(...this.boundValues) ?? null;
      if (!row) return null;
      return colName ? (row[colName] ?? null) : row;
    }

    async all() {
      const stmt = sqlite.prepare(this.sql);
      const results = stmt.all(...this.boundValues);
      return { success: true, results, meta: {} };
    }

    async run() {
      const stmt = sqlite.prepare(this.sql);
      const info = stmt.run(...this.boundValues);
      return {
        success: true,
        meta: {
          changes: Number(info.changes || 0),
          last_row_id: Number(info.lastInsertRowid || 0),
        },
      };
    }
  }

  return {
    sqlite,
    prepare(sql) {
      return new PreparedStatement(sql);
    },
    async batch(statements) {
      const out = [];
      sqlite.exec("BEGIN");
      try {
        for (const st of statements) {
          if (/^\s*SELECT\b/i.test(st.sql)) {
            out.push(await st.all());
          } else {
            out.push(await st.run());
          }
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

test("EDGE_SCHEMA_STATEMENTS and migrations/0001_init.sql define idx_seen_deliveries_created_at and SQLite uses it for cleanup DELETE", async () => {
  assert.ok(
    EDGE_SCHEMA_STATEMENTS.some(
      (sql) =>
        sql.includes("idx_seen_deliveries_created_at") &&
        sql.includes("seen_deliveries(created_at)")
    ),
    "expected idx_seen_deliveries_created_at in EDGE_SCHEMA_STATEMENTS"
  );

  const migrationSql = fs.readFileSync(
    path.join(REPO_ROOT, "migrations", "0001_init.sql"),
    "utf8"
  );
  assert.match(
    migrationSql,
    /CREATE INDEX IF NOT EXISTS idx_seen_deliveries_created_at\s+ON seen_deliveries\(created_at\)/i
  );

  const db = createSqliteD1Binding();
  await ensureEdgeSchema(db);

  const indexes = db.sqlite
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'seen_deliveries'"
    )
    .all();
  assert.ok(
    indexes.some((idx) => idx.name === "idx_seen_deliveries_created_at"),
    "expected idx_seen_deliveries_created_at to exist in sqlite_master"
  );

  const plan = db.sqlite
    .prepare("EXPLAIN QUERY PLAN DELETE FROM seen_deliveries WHERE created_at < ?")
    .all(1_760_000_000_000);
  const planText = plan.map((row) => String(row.detail || "")).join("\n");
  assert.match(planText, /USING INDEX idx_seen_deliveries_created_at/i);
});

test("D1BridgeStore.markDeliverySeen throttles cleanup DELETE across instances, prunes expired rows, supports overrides, and recovers on error", async () => {
  const rawDb = createSqliteD1Binding();
  let deleteCount = 0;
  let failNextDelete = false;
  const db = {
    prepare(sql) {
      const stmt = rawDb.prepare(sql);
      if (sql.includes("DELETE FROM seen_deliveries")) {
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...vals) => {
          const bound = origBind(...vals);
          const origRun = bound.run.bind(bound);
          bound.run = async () => {
            deleteCount += 1;
            if (failNextDelete) {
              failNextDelete = false;
              throw new Error("Transient D1 error");
            }
            return origRun();
          };
          return bound;
        };
      }
      return stmt;
    },
    batch: (stmts) => rawDb.batch(stmts),
  };

  let nowMs = 1_760_000_000_000;
  const nowFn = () => nowMs;
  const store1 = new D1BridgeStore(db, { nowFn });

  // 1) First webhook runs cleanup DELETE and inserts delivery
  assert.equal(await store1.markDeliverySeen("del-1", "linear"), true);
  assert.equal(deleteCount, 1);

  // 2) Duplicate delivery returns false and does not re-run DELETE within 10m
  assert.equal(await store1.markDeliverySeen("del-1", "linear"), false);
  assert.equal(deleteCount, 1);

  // 3) New D1BridgeStore instance sharing same DB binding (like worker.mjs per-request) stays throttled
  nowMs += 60_000;
  const store2 = new D1BridgeStore(db, { nowFn });
  assert.equal(await store2.markDeliverySeen("del-2", "github"), true);
  assert.equal(deleteCount, 1);

  // 4) Just before 10m (599,999ms total) -> still throttled
  nowMs += 539_999;
  assert.equal(await store2.markDeliverySeen("del-3", "linear"), true);
  assert.equal(deleteCount, 1);

  // 5) At 10m (600,000ms) -> runs DELETE again
  nowMs += 1;
  assert.equal(await store2.markDeliverySeen("del-4", "linear"), true);
  assert.equal(deleteCount, 2);

  // 6) After >24h -> expired rows are actually pruned while fresh rows stay
  nowMs += 86_400_001;
  assert.equal(await store2.markDeliverySeen("del-fresh", "linear"), true);
  assert.equal(deleteCount, 3);
  const remaining = rawDb.sqlite
    .prepare("SELECT delivery_id FROM seen_deliveries ORDER BY delivery_id ASC")
    .all()
    .map((r) => r.delivery_id);
  assert.deepEqual(remaining, ["del-fresh"]);

  // Expired ID is now accepted as new again (without re-running DELETE immediately)
  assert.equal(await store2.markDeliverySeen("del-1", "linear"), true);
  assert.equal(deleteCount, 3);

  // 7) Per-call pruneIntervalMs override (including 0)
  nowMs += 1_000;
  assert.equal(
    await store2.markDeliverySeen("del-override-1", "linear", { pruneIntervalMs: 500 }),
    true
  );
  assert.equal(deleteCount, 4);
  assert.equal(
    await store2.markDeliverySeen("del-override-2", "linear", { pruneIntervalMs: 0 }),
    true
  );
  assert.equal(deleteCount, 5);

  // 8) Failed DELETE rolls back last-prune timestamp so next call retries cleanup
  nowMs += 600_000;
  failNextDelete = true;
  await assert.rejects(
    () => store2.markDeliverySeen("del-err", "linear"),
    /Transient D1 error/
  );
  assert.equal(deleteCount, 6);
  assert.equal(await store2.markDeliverySeen("del-err", "linear"), true);
  assert.equal(deleteCount, 7);

  // 9) Constructor-level deliveryPruneIntervalMs override on a separate DB binding
  const rawDb2 = createSqliteD1Binding();
  let deleteCount2 = 0;
  const db2 = {
    prepare(sql) {
      const stmt = rawDb2.prepare(sql);
      if (sql.includes("DELETE FROM seen_deliveries")) {
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...vals) => {
          const bound = origBind(...vals);
          const origRun = bound.run.bind(bound);
          bound.run = async () => {
            deleteCount2 += 1;
            return origRun();
          };
          return bound;
        };
      }
      return stmt;
    },
    batch: (stmts) => rawDb2.batch(stmts),
  };
  let now2 = 1_760_000_000_000;
  const customStore = new D1BridgeStore(db2, {
    nowFn: () => now2,
    deliveryPruneIntervalMs: 5_000,
  });
  assert.equal(await customStore.markDeliverySeen("a", "linear"), true);
  assert.equal(deleteCount2, 1);
  now2 += 4_999;
  assert.equal(await customStore.markDeliverySeen("b", "linear"), true);
  assert.equal(deleteCount2, 1);
  now2 += 1;
  assert.equal(await customStore.markDeliverySeen("c", "linear"), true);
  assert.equal(deleteCount2, 2);
});

test("EdgeRunner adaptive polling transitions: active -> base -> idle -> deep idle -> back to active on job", async () => {
  let nowMs = 1_760_000_000_000;
  let watchers = 1;
  const mockWatcher = {
    activeCount: () => watchers,
    start() {},
    stop() {},
    stopAll() {},
  };

  let queuedJobs = [];
  let releaseSlowJob = null;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/api/runner/poll")) {
      const jobs = queuedJobs.splice(0, queuedJobs.length);
      return Response.json({ ok: true, jobs, stopWatcherSessionIds: [] });
    }
    return Response.json({ ok: true });
  };

  const runner = new EdgeRunner({
    config: {
      edge: {
        baseUrl: "https://edge.example.com",
        runnerSecret: "runner-secret",
        pollIntervalMs: 10_000,
      },
      launcher: { remoteMode: "accept-edits", maxConcurrentLaunches: 2 },
      router: { mode: "rules" },
      projectsConfig: { projects: [] },
    },
    watcher: mockWatcher,
    launcher: {
      async cancel() {
        await new Promise((resolve) => {
          releaseSlowJob = resolve;
        });
        return { ok: true };
      },
    },
    fetchImpl,
    nowFn: () => nowMs,
    logger: { log() {}, warn() {}, error() {} },
  });

  assert.equal(runner.pollIntervalMs, 10_000);
  assert.equal(runner.activePollIntervalMs, 5_000);
  assert.equal(runner.idlePollIntervalMs, 15_000);
  assert.equal(runner.deepIdlePollIntervalMs, 30_000);

  // 1) Active while watcher is running -> 5s
  assert.equal(runner._computeNextPollDelay(0), 5_000);

  // 2) Watcher stops (no recent job) -> transitions to base 10s
  watchers = 0;
  assert.equal(runner._computeNextPollDelay(0), 10_000);

  // Still base at 4m59s idle
  nowMs += 4 * 60_000 + 59_000;
  assert.equal(runner._computeNextPollDelay(0), 10_000);

  // 3) Idle >= 5m -> transitions to idle 15s
  nowMs += 1_000;
  assert.equal(runner._computeNextPollDelay(0), 15_000);

  // Still idle at 29m59s
  nowMs += 24 * 60_000 + 59_000;
  assert.equal(runner._computeNextPollDelay(0), 15_000);

  // 4) Deep idle >= 30m -> transitions to deep idle 30s
  nowMs += 1_000;
  assert.equal(runner._computeNextPollDelay(0), 30_000);

  // 5) New job arrives during deep idle -> fast 250ms drain when slots remain
  queuedJobs.push({
    id: "job-wake-1",
    agentSessionId: "sess-wake-1",
    kind: "stop_session",
    payload: { conversationId: "conv-1" },
    session: { status: "stopped" },
  });
  const count1 = await runner.pollOnce({ waitForJobs: false });
  assert.equal(count1, 1);
  assert.equal(runner.activeJobs.size, 1);
  assert.equal(runner._computeNextPollDelay(count1), 250);

  // While job is still executing and next poll gets 0 jobs -> active 5s
  assert.equal(runner._computeNextPollDelay(0), 5_000);

  // When at max concurrency (2/2 active jobs) and count > 0 -> active 5s (not 250ms)
  runner.activeJobs.set("synthetic-slot-2", Promise.resolve());
  assert.equal(runner._computeNextPollDelay(1), 5_000);
  runner.activeJobs.delete("synthetic-slot-2");

  // Complete slow job -> remains recently active (5s) for < 5m after job finishes
  assert.equal(typeof releaseSlowJob, "function");
  releaseSlowJob();
  await runner.drainActiveJobs();
  assert.equal(runner.activeJobs.size, 0);

  nowMs += 4 * 60_000;
  assert.equal(runner._computeNextPollDelay(0), 5_000);

  // After >= 5m since last job -> idle 15s, and >= 30m -> deep idle 30s
  nowMs += 1 * 60_000;
  assert.equal(runner._computeNextPollDelay(0), 15_000);

  nowMs += 25 * 60_000;
  assert.equal(runner._computeNextPollDelay(0), 30_000);
});

test("EdgeRunner start() uses adaptive delays, keeps custom pollIntervalMs fast, and preserves error backoff", async () => {
  let nowMs = 1_760_000_000_000;
  const scheduled = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;

  globalThis.setTimeout = (fn, delay) => {
    const handle = { fn, delay, cleared: false };
    scheduled.push(handle);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    if (handle) handle.cleared = true;
  };

  let failPolls = false;
  let nextJobs = [];
  const runner = new EdgeRunner({
    config: {
      edge: {
        baseUrl: "https://edge.example.com",
        runnerSecret: "runner-secret",
        pollIntervalMs: 1_000,
      },
      launcher: { remoteMode: "accept-edits", maxConcurrentLaunches: 2 },
      router: { mode: "rules" },
      projectsConfig: { projects: [] },
    },
    watcher: { activeCount: () => 0, start() {}, stop() {}, stopAll() {} },
    fetchImpl: async () => {
      if (failPolls) {
        throw new Error("Edge unreachable");
      }
      const jobs = nextJobs.splice(0, nextJobs.length);
      return Response.json({ ok: true, jobs, stopWatcherSessionIds: [] });
    },
    nowFn: () => nowMs,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // Custom small pollIntervalMs keeps activePollIntervalMs fast (= min(5000, 1000) = 1000)
    assert.equal(runner.pollIntervalMs, 1_000);
    assert.equal(runner.activePollIntervalMs, 1_000);
    assert.equal(runner.idlePollIntervalMs, 15_000);
    assert.equal(runner.deepIdlePollIntervalMs, 30_000);

    runner.start();
    // Wait for first async loop iteration to schedule timeout
    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, 1_000); // base

    // Advance 6m idle -> idlePollIntervalMs (15s)
    nowMs += 6 * 60_000;
    scheduled[0].fn();
    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(scheduled.length, 2);
    assert.equal(scheduled[1].delay, 15_000);

    // Advance to 31m idle -> deepIdlePollIntervalMs (30s)
    nowMs += 25 * 60_000;
    scheduled[1].fn();
    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(scheduled.length, 3);
    assert.equal(scheduled[2].delay, 30_000);

    // Error backoff preserved: 1000 * 2^1 = 2000, 1000 * 2^2 = 4000
    failPolls = true;
    scheduled[2].fn();
    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(scheduled[3].delay, 2_000);

    scheduled[3].fn();
    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(scheduled[4].delay, 4_000);

    // Recovery with job returns fast 250ms drain
    failPolls = false;
    nextJobs.push({
      id: "job-recover",
      agentSessionId: "sess-recover",
      kind: "stop_session",
      payload: {},
      session: { status: "stopped" },
    });
    scheduled[4].fn();
    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(scheduled[5].delay, 250);

    runner.stop();
    assert.equal(scheduled[5].cleared, true);
  } finally {
    runner.stop();
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test("deepIdlePollIntervalMs (30s) + 60s heartbeat write throttle stays safely inside 180s runnerOnline window", async () => {
  const db = createSqliteD1Binding();
  let nowMs = 1_760_000_000_000;
  const store = new D1BridgeStore(db, { nowFn: () => nowMs });

  // Poll every 30s for 5 minutes (10 polls)
  for (let i = 0; i < 10; i += 1) {
    await store.recordRunnerHeartbeat({
      runnerId: "runner-deep-idle",
      activeWatchers: 0,
      projectsCount: 2,
      minIntervalMs: 60_000,
    });
    // Check right before the next 30s poll (worst-case heartbeat age)
    nowMs += 29_999;
    const status = await store.getRunnerStatus();
    assert.equal(status.online, true, `expected runner online on tick ${i}`);
    nowMs += 1;
  }
});

test("loadConfig and parseObservabilitySampleRate parse adaptive runner polling and observability env vars", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-linear-cfg-opt-"));
  try {
    // 1) Defaults when unset
    const defaults = loadConfig(tmpDir, {});
    assert.equal(defaults.edge.pollIntervalMs, 10_000);
    assert.equal(defaults.edge.activePollIntervalMs, 5_000);
    assert.equal(defaults.edge.idlePollIntervalMs, 15_000);
    assert.equal(defaults.edge.deepIdlePollIntervalMs, 30_000);
    assert.equal(defaults.edge.observabilityLogsSampleRate, 0.2);

    // 2) Derived defaults scale from custom RUNNER_POLL_INTERVAL_MS
    const fastBase = loadConfig(tmpDir, { RUNNER_POLL_INTERVAL_MS: "2000" });
    assert.equal(fastBase.edge.pollIntervalMs, 2_000);
    assert.equal(fastBase.edge.activePollIntervalMs, 2_000);
    assert.equal(fastBase.edge.idlePollIntervalMs, 15_000);
    assert.equal(fastBase.edge.deepIdlePollIntervalMs, 30_000);

    const slowBase = loadConfig(tmpDir, { RUNNER_POLL_INTERVAL_MS: "20000" });
    assert.equal(slowBase.edge.pollIntervalMs, 20_000);
    assert.equal(slowBase.edge.activePollIntervalMs, 5_000);
    assert.equal(slowBase.edge.idlePollIntervalMs, 20_000);
    assert.equal(slowBase.edge.deepIdlePollIntervalMs, 30_000);

    const verySlowBase = loadConfig(tmpDir, { RUNNER_POLL_INTERVAL_MS: "45000" });
    assert.equal(verySlowBase.edge.pollIntervalMs, 45_000);
    assert.equal(verySlowBase.edge.activePollIntervalMs, 5_000);
    assert.equal(verySlowBase.edge.idlePollIntervalMs, 45_000);
    assert.equal(verySlowBase.edge.deepIdlePollIntervalMs, 45_000);

    // 3) Explicit overrides and clamping/fallback
    const explicit = loadConfig(tmpDir, {
      RUNNER_POLL_INTERVAL_MS: "8000",
      RUNNER_ACTIVE_POLL_INTERVAL_MS: "3000",
      RUNNER_IDLE_POLL_INTERVAL_MS: "22000",
      RUNNER_DEEP_IDLE_POLL_INTERVAL_MS: "45000",
      OBSERVABILITY_LOGS_SAMPLE_RATE: "0.5",
    });
    assert.equal(explicit.edge.pollIntervalMs, 8_000);
    assert.equal(explicit.edge.activePollIntervalMs, 3_000);
    assert.equal(explicit.edge.idlePollIntervalMs, 22_000);
    assert.equal(explicit.edge.deepIdlePollIntervalMs, 45_000);
    assert.equal(explicit.edge.observabilityLogsSampleRate, 0.5);

    const clampedLow = loadConfig(tmpDir, {
      RUNNER_POLL_INTERVAL_MS: "100",
      RUNNER_ACTIVE_POLL_INTERVAL_MS: "200",
      RUNNER_IDLE_POLL_INTERVAL_MS: "not-a-number",
      RUNNER_DEEP_IDLE_POLL_INTERVAL_MS: "-500",
      OBSERVABILITY_LOGS_SAMPLE_RATE: "0",
    });
    assert.equal(clampedLow.edge.pollIntervalMs, 500);
    assert.equal(clampedLow.edge.activePollIntervalMs, 500);
    assert.equal(clampedLow.edge.idlePollIntervalMs, 15_000);
    assert.equal(clampedLow.edge.deepIdlePollIntervalMs, 30_000);
    assert.equal(clampedLow.edge.observabilityLogsSampleRate, 0);

    // 4) parseObservabilitySampleRate edge cases
    assert.equal(parseObservabilitySampleRate(undefined), 0.2);
    assert.equal(parseObservabilitySampleRate(""), 0.2);
    assert.equal(parseObservabilitySampleRate("   "), 0.2);
    assert.equal(parseObservabilitySampleRate("abc"), 0.2);
    assert.equal(parseObservabilitySampleRate("Infinity"), 0.2);
    assert.equal(parseObservabilitySampleRate("0"), 0);
    assert.equal(parseObservabilitySampleRate("1"), 1);
    assert.equal(parseObservabilitySampleRate("0.25"), 0.25);
    assert.equal(parseObservabilitySampleRate("-0.5"), 0);
    assert.equal(parseObservabilitySampleRate("1.5"), 1);

    // 5) cloudflare.config.ts wires OBSERVABILITY_LOGS_SAMPLE_RATE (default 0.2) and keeps traces at 0.1
    const cfConfigSrc = fs.readFileSync(path.join(REPO_ROOT, "cloudflare.config.ts"), "utf8");
    assert.match(cfConfigSrc, /OBSERVABILITY_LOGS_SAMPLE_RATE/);
    assert.match(cfConfigSrc, /parseObservabilitySampleRate\([\s\S]*?0\.2/);
    assert.match(cfConfigSrc, /traces:\s*\{[\s\S]*?headSamplingRate:\s*0\.1/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

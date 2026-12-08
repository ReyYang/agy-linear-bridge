import crypto from "node:crypto";

export const EDGE_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS kv_state (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    agent_session_id TEXT PRIMARY KEY,
    issue_id TEXT,
    issue_identifier TEXT,
    project_key TEXT,
    project_name TEXT,
    remote_project TEXT,
    github_repo TEXT,
    suggested_branch_name TEXT,
    agy_conversation_id TEXT,
    ace_uvm_id TEXT,
    pr_url TEXT,
    pr_repo TEXT,
    pr_number INTEGER,
    pr_branch TEXT,
    status TEXT NOT NULL,
    ci_fix_attempts INTEGER NOT NULL DEFAULT 0,
    last_ci_fix_sha TEXT,
    workflow_policy_json TEXT,
    external_urls_json TEXT,
    extra_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_pr ON sessions(pr_repo, pr_number)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_pr_number ON sessions(pr_number, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_status_updated ON sessions(status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_suggested_branch ON sessions(suggested_branch_name)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_pr_branch ON sessions(pr_branch)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_pr_branch_lower ON sessions(LOWER(pr_branch))`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_issue_identifier ON sessions(issue_identifier)`,
  `CREATE TABLE IF NOT EXISTS runner_jobs (
    id TEXT PRIMARY KEY,
    agent_session_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT 'cloud',
    status TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    claimed_by TEXT,
    lease_until INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_runner_jobs_claim ON runner_jobs(status, lease_until, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_runner_jobs_session ON runner_jobs(agent_session_id, status)`,
  `CREATE TABLE IF NOT EXISTS seen_deliveries (
    delivery_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_seen_deliveries_created_at ON seen_deliveries(created_at)`,
  `CREATE TABLE IF NOT EXISTS issue_dispatch_guard (
    id TEXT PRIMARY KEY,
    issue_key TEXT NOT NULL,
    app_key TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_issue_dispatch_guard ON issue_dispatch_guard(issue_key, created_at)`,
];

function normalizeTarget(value, fallback = "cloud") {
  const clean = String(value || "").trim().toLowerCase();
  return clean || fallback;
}

const DEFAULT_DELIVERY_RETENTION_MS = 86_400_000;
const DEFAULT_DELIVERY_PRUNE_INTERVAL_MS = 600_000;

const schemaReadyByDb = new WeakMap();
const lastDeliveryPruneByDb = new WeakMap();

function resolveNonNegativeMs(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function resolvePositiveMs(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export async function ensureEdgeSchema(db) {
  if (!db) {
    throw new Error("Missing Cloudflare D1 database binding (env.DB)");
  }
  // Store only a plain boolean (never a Promise) in module-level cache so Cloudflare Workers
  // `handle_cross_request_promise_resolution` never fails when two requests race on a cold isolate.
  if (schemaReadyByDb.get(db) === true) {
    return;
  }
  await db.batch(EDGE_SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
  // Safe migration for pre-existing live D1 `runner_jobs` tables lacking `target`.
  const colsRes = await db.prepare("PRAGMA table_info(runner_jobs)").all();
  const hasTarget = (colsRes?.results || []).some((c) => c?.name === "target");
  if (!hasTarget) {
    try {
      await db
        .prepare("ALTER TABLE runner_jobs ADD COLUMN target TEXT NOT NULL DEFAULT 'cloud'")
        .run();
    } catch (err) {
      const msg = String(err?.message || err || "");
      if (!/duplicate column|already exists/i.test(msg)) {
        throw err;
      }
    }
  }
  await db
    .prepare(
      "CREATE INDEX IF NOT EXISTS idx_runner_jobs_target ON runner_jobs(target, status, lease_until, created_at)"
    )
    .run();
  schemaReadyByDb.set(db, true);
}

function sqlVal(value) {
  return value === undefined ? null : value;
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== "string" || !raw) {
    return fallback;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

const SESSION_DIRECT_KEYS = new Set([
  "linearSessionId",
  "issueId",
  "issueIdentifier",
  "projectKey",
  "projectName",
  "remoteProject",
  "githubRepo",
  "suggestedBranchName",
  "agyConversationId",
  "aceUvmId",
  "prUrl",
  "prRepo",
  "prNumber",
  "prBranch",
  "status",
  "ciFixAttempts",
  "lastCiFixSha",
  "workflowPolicy",
  "externalUrls",
  "createdAt",
  "updatedAt",
]);

function rowToSession(row) {
  if (!row) {
    return null;
  }
  const rawExtra = parseJsonSafe(row.extra_json, {});
  const extra =
    rawExtra && typeof rawExtra === "object" && !Array.isArray(rawExtra) ? rawExtra : {};
  const workflowPolicy = parseJsonSafe(row.workflow_policy_json, undefined);
  const externalUrls = parseJsonSafe(row.external_urls_json, undefined);
  return {
    ...extra,
    linearSessionId: row.agent_session_id,
    issueId: row.issue_id ?? null,
    issueIdentifier: row.issue_identifier ?? null,
    projectKey: row.project_key ?? undefined,
    projectName: row.project_name ?? undefined,
    remoteProject: row.remote_project ?? undefined,
    githubRepo: row.github_repo ?? null,
    ...(row.suggested_branch_name ? { suggestedBranchName: row.suggested_branch_name } : {}),
    agyConversationId: row.agy_conversation_id ?? null,
    aceUvmId: row.ace_uvm_id ?? null,
    ...(row.pr_url ? { prUrl: row.pr_url } : {}),
    ...(row.pr_repo ? { prRepo: row.pr_repo } : {}),
    ...(row.pr_number !== null && row.pr_number !== undefined
      ? { prNumber: Number(row.pr_number) }
      : {}),
    ...(row.pr_branch ? { prBranch: row.pr_branch } : {}),
    status: row.status,
    ciFixAttempts: Number(row.ci_fix_attempts || 0),
    ...(row.last_ci_fix_sha ? { lastCiFixSha: row.last_ci_fix_sha } : {}),
    ...(workflowPolicy !== undefined ? { workflowPolicy } : {}),
    ...(externalUrls !== undefined ? { externalUrls } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * D1-backed OAuth token store compatible with `LinearTokenManager`.
 */
export class D1TokenStore {
  constructor(db, { nowFn = Date.now, key = "linear_oauth_token" } = {}) {
    this.db = db;
    this.nowFn = nowFn;
    this.key = String(key || "linear_oauth_token");
  }

  async load() {
    await ensureEdgeSchema(this.db);
    const row = await this.db
      .prepare("SELECT value_json FROM kv_state WHERE key = ?")
      .bind(this.key)
      .first();
    return row ? parseJsonSafe(row.value_json, null) : null;
  }

  async save(tokenData, { force = false } = {}) {
    await ensureEdgeSchema(this.db);
    const now = this.nowFn();
    if (!force && tokenData?.expiresAt) {
      const existing = await this.load();
      if (
        existing?.accessToken &&
        existing?.expiresAt &&
        existing.expiresAt > tokenData.expiresAt &&
        existing.accessToken !== tokenData.accessToken
      ) {
        return existing;
      }
    }
    await this.db
      .prepare(
        `INSERT INTO kv_state (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`
      )
      .bind(this.key, JSON.stringify(tokenData), now)
      .run();
    return tokenData;
  }

  async acquireRefreshLock(ownerId, ttlMs = 15_000) {
    await ensureEdgeSchema(this.db);
    const now = this.nowFn();
    const lockKey = `oauth_refresh_lock:${this.key}`;
    const lockVal = JSON.stringify({ ownerId: String(ownerId || "") });
    const ins = await this.db
      .prepare("INSERT OR IGNORE INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?)")
      .bind(lockKey, lockVal, now)
      .run();
    if (Number(ins?.meta?.changes ?? ins?.changes ?? 0) > 0) {
      return true;
    }
    const staleCutoff = now - Math.max(1_000, Number(ttlMs) || 15_000);
    const upd = await this.db
      .prepare("UPDATE kv_state SET value_json = ?, updated_at = ? WHERE key = ? AND updated_at < ?")
      .bind(lockVal, now, lockKey, staleCutoff)
      .run();
    return Number(upd?.meta?.changes ?? upd?.changes ?? 0) > 0;
  }

  async releaseRefreshLock(ownerId) {
    await ensureEdgeSchema(this.db);
    const lockKey = `oauth_refresh_lock:${this.key}`;
    const lockVal = JSON.stringify({ ownerId: String(ownerId || "") });
    await this.db
      .prepare("DELETE FROM kv_state WHERE key = ? AND value_json = ?")
      .bind(lockKey, lockVal)
      .run();
  }

  async clear() {
    await ensureEdgeSchema(this.db);
    await this.db
      .prepare("DELETE FROM kv_state WHERE key = ?")
      .bind(this.key)
      .run();
  }
}

/**
 * D1-backed single-use CSRF state store so OAuth callbacks work across Worker isolates.
 */
export class D1OAuthStateStore {
  constructor(db, { ttlMs = 10 * 60 * 1000, nowFn = Date.now } = {}) {
    this.db = db;
    this.ttlMs = ttlMs;
    this.nowFn = nowFn;
  }

  async create(metadata = {}) {
    await ensureEdgeSchema(this.db);
    const now = this.nowFn();
    const state = crypto.randomBytes(24).toString("hex");
    const payload = {
      metadata,
      expiresAt: now + this.ttlMs,
    };
    await this.db.batch([
      this.db
        .prepare("DELETE FROM kv_state WHERE key LIKE 'oauth_state:%' AND updated_at < ?")
        .bind(now - this.ttlMs),
      this.db
        .prepare("INSERT INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?)")
        .bind(`oauth_state:${state}`, JSON.stringify(payload), now),
    ]);
    return state;
  }

  async consume(state) {
    if (!state || typeof state !== "string") {
      return null;
    }
    await ensureEdgeSchema(this.db);
    const key = `oauth_state:${state}`;
    const row = await this.db
      .prepare("DELETE FROM kv_state WHERE key = ? RETURNING value_json")
      .bind(key)
      .first();
    if (!row) {
      return null;
    }
    const parsed = parseJsonSafe(row.value_json, null);
    if (!parsed || parsed.expiresAt < this.nowFn()) {
      return null;
    }
    return parsed.metadata ?? {};
  }
}

/**
 * D1-backed persistence for sessions, outbound Runner jobs, webhook deduplication, and heartbeats.
 */
export class D1BridgeStore {
  constructor(
    db,
    {
      nowFn = Date.now,
      deliveryPruneIntervalMs = DEFAULT_DELIVERY_PRUNE_INTERVAL_MS,
      deliveryRetentionMs = DEFAULT_DELIVERY_RETENTION_MS,
    } = {}
  ) {
    this.db = db;
    this.nowFn = nowFn;
    this.deliveryPruneIntervalMs = resolveNonNegativeMs(
      deliveryPruneIntervalMs,
      DEFAULT_DELIVERY_PRUNE_INTERVAL_MS
    );
    this.deliveryRetentionMs = resolvePositiveMs(
      deliveryRetentionMs,
      DEFAULT_DELIVERY_RETENTION_MS
    );
  }

  async getSession(agentSessionId) {
    if (!agentSessionId) return null;
    await ensureEdgeSchema(this.db);
    const row = await this.db
      .prepare("SELECT * FROM sessions WHERE agent_session_id = ?")
      .bind(String(agentSessionId))
      .first();
    return rowToSession(row);
  }

  async upsertSession(agentSessionId, patch = {}) {
    await ensureEdgeSchema(this.db);
    const id = String(agentSessionId);
    const nowIso = new Date(this.nowFn()).toISOString();
    const safePatch = patch && typeof patch === "object" ? patch : {};

    await this.db
      .prepare(
        `INSERT OR IGNORE INTO sessions (
          agent_session_id, status, ci_fix_attempts, created_at, updated_at
        ) VALUES (?, ?, 0, ?, ?)`
      )
      .bind(id, String(safePatch.status || "queued"), nowIso, nowIso)
      .run();

    const setClauses = ["updated_at = ?"];
    const bindArgs = [nowIso];

    const directColumnMap = [
      ["issueId", "issue_id", (v) => sqlVal(v ?? null)],
      ["issueIdentifier", "issue_identifier", (v) => sqlVal(v ?? null)],
      ["projectKey", "project_key", (v) => sqlVal(v ?? null)],
      ["projectName", "project_name", (v) => sqlVal(v ?? null)],
      ["remoteProject", "remote_project", (v) => sqlVal(v ?? null)],
      ["githubRepo", "github_repo", (v) => sqlVal(v ?? null)],
      ["suggestedBranchName", "suggested_branch_name", (v) => sqlVal(v ?? null)],
      ["agyConversationId", "agy_conversation_id", (v) => sqlVal(v ?? null)],
      ["aceUvmId", "ace_uvm_id", (v) => sqlVal(v ?? null)],
      ["prUrl", "pr_url", (v) => sqlVal(v ?? null)],
      ["prRepo", "pr_repo", (v) => sqlVal(v ?? null)],
      [
        "prNumber",
        "pr_number",
        (v) =>
          v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) && Number(v) > 0
            ? Number(v)
            : null,
      ],
      ["prBranch", "pr_branch", (v) => sqlVal(v ?? null)],
      ["status", "status", (v) => String(v || "queued")],
      ["ciFixAttempts", "ci_fix_attempts", (v) => Number(v || 0)],
      ["lastCiFixSha", "last_ci_fix_sha", (v) => sqlVal(v ?? null)],
      [
        "workflowPolicy",
        "workflow_policy_json",
        (v) => (v !== undefined && v !== null ? JSON.stringify(v) : null),
      ],
      [
        "externalUrls",
        "external_urls_json",
        (v) => (v !== undefined && v !== null ? JSON.stringify(v) : null),
      ],
    ];

    for (const [key, col, serialize] of directColumnMap) {
      if (Object.prototype.hasOwnProperty.call(safePatch, key) && safePatch[key] !== undefined) {
        setClauses.push(`${col} = ?`);
        bindArgs.push(serialize(safePatch[key]));
      }
    }

    const extraEntries = Object.entries(safePatch).filter(
      ([k, v]) => !SESSION_DIRECT_KEYS.has(k) && v !== undefined
    );
    if (extraEntries.length > 0) {
      const jsonArgs = [];
      const jsonBindValues = [];
      for (const [k, v] of extraEntries) {
        const escapedKey = k.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        const jsonPath = /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? `$.${k}` : `$."${escapedKey}"`;
        jsonArgs.push("?, json(?)");
        jsonBindValues.push(jsonPath, JSON.stringify(v));
      }
      setClauses.push(
        `extra_json = json_set(CASE WHEN json_valid(extra_json) AND json_type(extra_json) = 'object' THEN extra_json ELSE '{}' END, ${jsonArgs.join(", ")})`
      );
      bindArgs.push(...jsonBindValues);
    }

    bindArgs.push(id);
    await this.db
      .prepare(`UPDATE sessions SET ${setClauses.join(", ")} WHERE agent_session_id = ?`)
      .bind(...bindArgs)
      .run();

    return this.getSession(id);
  }

  async countSessions() {
    await ensureEdgeSchema(this.db);
    const row = await this.db
      .prepare("SELECT COUNT(*) AS cnt FROM sessions")
      .first();
    return Number(row?.cnt || 0);
  }

  async listActiveWatchableSessions({ maxAgeMs = 7_200_000, limit = 20, targets = null } = {}) {
    await ensureEdgeSchema(this.db);
    const safeAgeMs = Math.max(60_000, Number(maxAgeMs) || 7_200_000);
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 20));
    const targetSet =
      Array.isArray(targets) && targets.length > 0
        ? new Set(targets.map((t) => String(t || "").trim().toLowerCase()).filter(Boolean))
        : null;
    const cutoffIso = new Date(this.nowFn() - safeAgeMs).toISOString();
    const res = await this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE status = 'active'
           AND agy_conversation_id IS NOT NULL
           AND updated_at >= ?
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .bind(cutoffIso, Math.max(50, safeLimit * 5))
      .all();

    return (res?.results || [])
      .map(rowToSession)
      .filter((s) => {
        if (
          !s ||
          !s.agyConversationId ||
          s.execution === "local" ||
          s.execution === "local-cli" ||
          s.execution === "claude-cloud" ||
          s.execution === "claude-routine"
        ) {
          return false;
        }
        const sessTarget = String(s.target || s.appKey || "cloud")
          .trim()
          .toLowerCase();
        if (sessTarget === "claude") {
          return false;
        }
        if (targetSet && !targetSet.has(sessTarget)) {
          return false;
        }
        return true;
      })
      .slice(0, safeLimit);
  }

  async findByPullRequest({
    repo = "",
    prNumber = null,
    prNumbers = [],
    branch = "",
    issueIdentifiers = [],
    allowWithoutConversation = false,
  } = {}) {
    await ensureEdgeSchema(this.db);

    const normRepo = String(repo || "").trim().toLowerCase();
    const prNums = new Set();
    if (Number.isFinite(Number(prNumber)) && Number(prNumber) > 0) {
      prNums.add(Number(prNumber));
    }
    for (const n of Array.isArray(prNumbers) ? prNumbers : []) {
      const num = Number(n);
      if (Number.isFinite(num) && num > 0) {
        prNums.add(num);
      }
    }

    const normBranch = String(branch || "").trim().toLowerCase();
    const idSet = new Set(
      (Array.isArray(issueIdentifiers) ? issueIdentifiers : [])
        .map((id) => String(id || "").trim().toUpperCase())
        .filter(Boolean)
    );

    const sessionMatchSql = allowWithoutConversation
      ? "1 = 1"
      : `(agy_conversation_id IS NOT NULL OR (json_valid(extra_json) AND (json_extract(extra_json, '$.claudeSessionId') IS NOT NULL OR json_extract(extra_json, '$.execution') = 'claude-routine')))`;
    const repoSql = normRepo
      ? ` AND ((pr_repo IS NOT NULL AND LOWER(pr_repo) = ?) OR (pr_repo IS NULL AND github_repo IS NOT NULL AND LOWER(github_repo) = ?) OR (pr_repo IS NULL AND github_repo IS NULL))`
      : "";
    const repoBinds = normRepo ? [normRepo, normRepo] : [];

    if (prNums.size > 0) {
      const numList = Array.from(prNums).slice(0, 20);
      const placeholders = numList.map(() => "?").join(", ");
      const res1 = await this.db
        .prepare(
          `SELECT * FROM sessions
           WHERE ${sessionMatchSql}
             AND pr_number IN (${placeholders})${repoSql}
           ORDER BY CASE WHEN status = 'stopped' THEN 1 ELSE 0 END, updated_at DESC
           LIMIT 20`
        )
        .bind(...numList, ...repoBinds)
        .all();
      const tier1 = (res1?.results || [])
        .map(rowToSession)
        .filter(Boolean)
        .find((s) => {
          if (!normRepo) return true;
          const sPrRepo = String(s.prRepo || "").trim().toLowerCase();
          const sGhRepo = String(s.githubRepo || "").trim().toLowerCase();
          if (sPrRepo) return sPrRepo === normRepo;
          if (sGhRepo) return sGhRepo === normRepo;
          return true;
        });
      if (tier1) return tier1;
    }

    if (normBranch) {
      const res2 = await this.db
        .prepare(
          `SELECT * FROM sessions
           WHERE ${sessionMatchSql}
             AND (LOWER(pr_branch) = ? OR LOWER(suggested_branch_name) = ?)${repoSql}
           ORDER BY CASE WHEN status = 'stopped' THEN 1 ELSE 0 END, updated_at DESC
           LIMIT 20`
        )
        .bind(normBranch, normBranch, ...repoBinds)
        .all();
      const tier2 = (res2?.results || [])
        .map(rowToSession)
        .filter(Boolean)
        .find((s) => {
          const repoCompatible =
            !normRepo ||
            ((!s.prRepo || String(s.prRepo).trim().toLowerCase() === normRepo) &&
              (!s.githubRepo || String(s.githubRepo).trim().toLowerCase() === normRepo));
          if (!repoCompatible) return false;
          const sPrBranch = String(s.prBranch || "").trim().toLowerCase();
          const sSuggested = String(s.suggestedBranchName || "").trim().toLowerCase();
          return sPrBranch === normBranch || sSuggested === normBranch;
        });
      if (tier2) return tier2;
    }

    if (idSet.size > 0) {
      const idList = Array.from(idSet).slice(0, 20);
      const placeholders = idList.map(() => "?").join(", ");
      const tier3RepoSql = normRepo
        ? ` AND (github_repo IS NULL OR LOWER(github_repo) = ?)`
        : "";
      const tier3RepoBinds = normRepo ? [normRepo] : [];
      const res3 = await this.db
        .prepare(
          `SELECT * FROM sessions
           WHERE ${sessionMatchSql}
             AND UPPER(issue_identifier) IN (${placeholders})${tier3RepoSql}
           ORDER BY CASE WHEN status = 'stopped' THEN 1 ELSE 0 END, updated_at DESC
           LIMIT 20`
        )
        .bind(...idList, ...tier3RepoBinds)
        .all();
      const tier3 = (res3?.results || [])
        .map(rowToSession)
        .filter(Boolean)
        .find((s) => {
          const ident = String(s.issueIdentifier || "").trim().toUpperCase();
          if (!ident || !idSet.has(ident)) return false;
          if (!normRepo || !s.githubRepo) return true;
          return String(s.githubRepo).trim().toLowerCase() === normRepo;
        });
      if (tier3) return tier3;
    }

    return null;
  }

  async markDeliverySeen(
    deliveryId,
    source,
    {
      pruneIntervalMs = this.deliveryPruneIntervalMs,
      retentionMs = this.deliveryRetentionMs,
    } = {}
  ) {
    const clean = String(deliveryId || "").trim();
    if (!clean) {
      return true;
    }
    await ensureEdgeSchema(this.db);
    const now = this.nowFn();
    const interval = resolveNonNegativeMs(pruneIntervalMs, DEFAULT_DELIVERY_PRUNE_INTERVAL_MS);
    const retention = resolvePositiveMs(retentionMs, DEFAULT_DELIVERY_RETENTION_MS);

    // Prune deliveries older than 24 hours at most once per pruneIntervalMs per DB binding
    const lastPrune = lastDeliveryPruneByDb.get(this.db);
    const shouldPrune =
      interval === 0 ||
      lastPrune === undefined ||
      now < lastPrune ||
      now - lastPrune >= interval;
    if (shouldPrune) {
      lastDeliveryPruneByDb.set(this.db, now);
      try {
        await this.db
          .prepare("DELETE FROM seen_deliveries WHERE created_at < ?")
          .bind(now - retention)
          .run();
      } catch (err) {
        if (lastPrune === undefined) {
          lastDeliveryPruneByDb.delete(this.db);
        } else {
          lastDeliveryPruneByDb.set(this.db, lastPrune);
        }
        throw err;
      }
    }

    const res = await this.db
      .prepare(
        "INSERT OR IGNORE INTO seen_deliveries (delivery_id, source, created_at) VALUES (?, ?, ?)"
      )
      .bind(clean, String(source || "webhook"), now)
      .run();
    const changes = Number(res?.meta?.changes ?? res?.changes ?? 0);
    return changes > 0;
  }

  async enqueueJob({ agentSessionId, kind, payload, target = "cloud" }) {
    await ensureEdgeSchema(this.db);
    const now = this.nowFn();
    const id = crypto.randomUUID();
    const cleanTarget = normalizeTarget(target);
    await this.db
      .prepare(
        `INSERT INTO runner_jobs (
          id, agent_session_id, kind, target, status, payload_json, attempts,
          claimed_by, lease_until, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'pending', ?, 0, NULL, NULL, NULL, ?, ?)`
      )
      .bind(
        id,
        String(agentSessionId),
        String(kind),
        cleanTarget,
        JSON.stringify(payload ?? {}),
        now,
        now
      )
      .run();
    return {
      id,
      agentSessionId: String(agentSessionId),
      kind: String(kind),
      target: cleanTarget,
    };
  }

  async cancelPendingJobsForSession(agentSessionId, { kinds = null } = {}) {
    await ensureEdgeSchema(this.db);
    const now = this.nowFn();
    const kindList = Array.isArray(kinds)
      ? kinds.map((k) => String(k || "").trim()).filter(Boolean)
      : [];
    if (kindList.length > 0) {
      const placeholders = kindList.map(() => "?").join(", ");
      await this.db
        .prepare(
          `UPDATE runner_jobs
           SET status = 'cancelled', updated_at = ?
           WHERE agent_session_id = ? AND status = 'pending' AND kind IN (${placeholders})`
        )
        .bind(now, String(agentSessionId), ...kindList)
        .run();
      return;
    }
    await this.db
      .prepare(
        `UPDATE runner_jobs
         SET status = 'cancelled', updated_at = ?
         WHERE agent_session_id = ? AND status = 'pending'`
      )
      .bind(now, String(agentSessionId))
      .run();
  }

  async hasPendingWorkJobForSession(agentSessionId, { excludeJobId = null } = {}) {
    if (!agentSessionId) return false;
    await ensureEdgeSchema(this.db);
    if (excludeJobId) {
      const row = await this.db
        .prepare(
          `SELECT id FROM runner_jobs
           WHERE agent_session_id = ?
             AND id != ?
             AND kind != 'stop_session'
             AND status = 'pending'
           LIMIT 1`
        )
        .bind(String(agentSessionId), String(excludeJobId))
        .first();
      return Boolean(row?.id);
    }
    const row = await this.db
      .prepare(
        `SELECT id FROM runner_jobs
         WHERE agent_session_id = ?
           AND kind != 'stop_session'
           AND status = 'pending'
         LIMIT 1`
      )
      .bind(String(agentSessionId))
      .first();
    return Boolean(row?.id);
  }

  async getJob(jobId) {
    if (!jobId) return null;
    await ensureEdgeSchema(this.db);
    const row = await this.db
      .prepare("SELECT * FROM runner_jobs WHERE id = ?")
      .bind(String(jobId))
      .first();
    if (!row) return null;
    return {
      id: row.id,
      agentSessionId: row.agent_session_id,
      kind: row.kind,
      target: row.target || "cloud",
      status: row.status,
      attempts: Number(row.attempts || 0),
      claimedBy: row.claimed_by || null,
      leaseUntil: row.lease_until !== null && row.lease_until !== undefined ? Number(row.lease_until) : null,
      lastError: row.last_error || null,
      payload: parseJsonSafe(row.payload_json, {}),
      createdAt: Number(row.created_at || 0),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  async claimJobs({ runnerId, maxJobs = 2, leaseMs = 300_000, targets = ["cloud"] }) {
    await ensureEdgeSchema(this.db);
    const now = this.nowFn();
    const targetList = Array.from(
      new Set(
        (Array.isArray(targets) && targets.length > 0 ? targets : ["cloud"])
          .map((t) => normalizeTarget(t))
          .filter(Boolean)
      )
    );
    const targetPlaceholders = targetList.map(() => "?").join(", ");
    const parsedMax = Number(maxJobs);
    const stopOnly = Number.isFinite(parsedMax) && parsedMax <= 0;
    const limit = stopOnly ? 10 : Math.max(1, Math.min(10, parsedMax || 2));
    const whereClause = stopOnly
      ? `target IN (${targetPlaceholders}) AND kind = 'stop_session' AND (status = 'pending' OR (status = 'claimed' AND lease_until < ?))`
      : `target IN (${targetPlaceholders})
         AND (status = 'pending' OR (status = 'claimed' AND lease_until < ?))
         AND (
           kind = 'stop_session'
           OR NOT EXISTS (
             SELECT 1 FROM runner_jobs active
             WHERE active.agent_session_id = runner_jobs.agent_session_id
               AND active.kind != 'stop_session'
               AND active.status = 'claimed'
               AND active.lease_until >= ?
               AND active.id != runner_jobs.id
           )
         )`;
    const candidateLimit = Math.max(limit * 4, 20);
    const bindArgs = stopOnly
      ? [...targetList, now, candidateLimit]
      : [...targetList, now, now, candidateLimit];
    const candidatesRes = await this.db
      .prepare(
        `SELECT * FROM runner_jobs
         WHERE ${whereClause}
         ORDER BY CASE WHEN kind = 'stop_session' THEN 0 ELSE 1 END, created_at ASC
         LIMIT ?`
      )
      .bind(...bindArgs)
      .all();

    const claimed = [];
    const deadLettered = [];
    const claimedNonStopSessions = new Set();
    for (const row of candidatesRes?.results || []) {
      if (claimed.length >= limit) {
        break;
      }
      if (row.kind !== "stop_session" && claimedNonStopSessions.has(row.agent_session_id)) {
        continue;
      }
      if (Number(row.attempts || 0) >= 5) {
        const dlRes = await this.db
          .prepare(
            `UPDATE runner_jobs
             SET status = 'failed', lease_until = NULL, last_error = 'Exceeded max claim attempts', updated_at = ?
             WHERE id = ? AND (status = 'pending' OR (status = 'claimed' AND lease_until < ?))`
          )
          .bind(now, row.id, now)
          .run();
        if (Number(dlRes?.meta?.changes ?? dlRes?.changes ?? 0) > 0) {
          deadLettered.push({
            id: row.id,
            agentSessionId: row.agent_session_id,
            kind: row.kind,
            target: row.target || "cloud",
          });
        }
        continue;
      }

      const leaseUntil = now + leaseMs;
      const upd = await this.db
        .prepare(
          `UPDATE runner_jobs
           SET status = 'claimed',
               claimed_by = ?,
               lease_until = ?,
               attempts = attempts + 1,
               updated_at = ?
           WHERE id = ?
             AND (status = 'pending' OR (status = 'claimed' AND lease_until < ?))
             AND (
               kind = 'stop_session'
               OR NOT EXISTS (
                 SELECT 1 FROM runner_jobs active
                 WHERE active.agent_session_id = runner_jobs.agent_session_id
                   AND active.kind != 'stop_session'
                   AND active.status = 'claimed'
                   AND active.lease_until >= ?
                   AND active.id != runner_jobs.id
               )
             )`
        )
        .bind(String(runnerId || "runner"), leaseUntil, now, row.id, now, now)
        .run();

      const changes = Number(upd?.meta?.changes ?? upd?.changes ?? 0);
      if (changes > 0) {
        if (row.kind !== "stop_session") {
          claimedNonStopSessions.add(row.agent_session_id);
        }
        claimed.push({
          id: row.id,
          agentSessionId: row.agent_session_id,
          kind: row.kind,
          target: row.target || "cloud",
          attempts: Number(row.attempts || 0) + 1,
          payload: parseJsonSafe(row.payload_json, {}),
          createdAt: row.created_at,
        });
      }
    }

    claimed.deadLettered = deadLettered;
    return claimed;
  }

  async extendJobLeases({ runnerId, jobIds = [], leaseMs = 300_000 }) {
    const ids = (Array.isArray(jobIds) ? jobIds : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean);
    if (ids.length === 0) {
      return 0;
    }
    await ensureEdgeSchema(this.db);
    const now = this.nowFn();
    const leaseUntil = now + leaseMs;
    let updated = 0;
    for (const jobId of ids) {
      const res = await this.db
        .prepare(
          `UPDATE runner_jobs
           SET lease_until = ?, updated_at = ?
           WHERE id = ? AND status = 'claimed' AND claimed_by = ?`
        )
        .bind(leaseUntil, now, jobId, String(runnerId || "runner"))
        .run();
      updated += Number(res?.meta?.changes ?? res?.changes ?? 0);
    }
    return updated;
  }

  async completeJob(jobId, { status = "completed", lastError = null, runnerId = null } = {}) {
    await ensureEdgeSchema(this.db);
    const now = this.nowFn();
    const finalStatus = status === "failed" ? "failed" : "completed";
    const cleanRunnerId = runnerId ? String(runnerId).trim() : null;
    const res = cleanRunnerId
      ? await this.db
          .prepare(
            `UPDATE runner_jobs
             SET status = ?, lease_until = NULL, last_error = ?, updated_at = ?
             WHERE id = ? AND status = 'claimed' AND (claimed_by = ? OR claimed_by IS NULL)`
          )
          .bind(finalStatus, sqlVal(lastError), now, String(jobId), cleanRunnerId)
          .run()
      : await this.db
          .prepare(
            `UPDATE runner_jobs
             SET status = ?, lease_until = NULL, last_error = ?, updated_at = ?
             WHERE id = ? AND status IN ('claimed', 'pending')`
          )
          .bind(finalStatus, sqlVal(lastError), now, String(jobId))
          .run();
    const applied = Number(res?.meta?.changes ?? res?.changes ?? 0) > 0;
    return { applied };
  }

  async checkAndRecordIssueDispatch({
    issueKey,
    appKey = "cloud",
    windowMs = 600_000,
    maxDispatches = 6,
  }) {
    const cleanIssue = String(issueKey || "").trim();
    if (!cleanIssue) {
      return { allowed: true, count: 0, limit: maxDispatches };
    }
    await ensureEdgeSchema(this.db);
    const now = this.nowFn();
    const cutoff = now - Math.max(10_000, Number(windowMs) || 600_000);
    await this.db
      .prepare("DELETE FROM issue_dispatch_guard WHERE created_at < ?")
      .bind(cutoff)
      .run();
    const ins = await this.db
      .prepare(
        `INSERT INTO issue_dispatch_guard (id, issue_key, app_key, created_at)
         SELECT ?, ?, ?, ?
         WHERE (SELECT COUNT(*) FROM issue_dispatch_guard WHERE issue_key = ? AND created_at >= ?) < ?`
      )
      .bind(
        crypto.randomUUID(),
        cleanIssue,
        normalizeTarget(appKey),
        now,
        cleanIssue,
        cutoff,
        maxDispatches
      )
      .run();
    const inserted = Number(ins?.meta?.changes ?? ins?.changes ?? 0) > 0;
    const row = await this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM issue_dispatch_guard WHERE issue_key = ? AND created_at >= ?"
      )
      .bind(cleanIssue, cutoff)
      .first();
    const count = Number(row?.cnt || 0);
    return { allowed: inserted, count, limit: maxDispatches };
  }

  async countPendingJobs({ target = null } = {}) {
    await ensureEdgeSchema(this.db);
    if (target) {
      const row = await this.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM runner_jobs WHERE target = ? AND status IN ('pending', 'claimed')"
        )
        .bind(normalizeTarget(target))
        .first();
      return Number(row?.cnt || 0);
    }
    const row = await this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM runner_jobs WHERE status IN ('pending', 'claimed')"
      )
      .first();
    return Number(row?.cnt || 0);
  }

  async recordRunnerHeartbeat({
    runnerId,
    activeWatchers = 0,
    projectsCount = 0,
    minIntervalMs = 60_000,
    target = "cloud",
  }) {
    await ensureEdgeSchema(this.db);
    const now = this.nowFn();
    const cleanTarget = normalizeTarget(target);
    const hbKey = cleanTarget === "cloud" ? "runner_heartbeat" : `runner_heartbeat:${cleanTarget}`;
    const normalizedRunnerId = String(runnerId || "runner");
    const normalizedWatchers = Number(activeWatchers || 0);
    const normalizedProjects = Number(projectsCount || 0);

    if (minIntervalMs > 0) {
      const existing = await this.db
        .prepare("SELECT value_json, updated_at FROM kv_state WHERE key = ?")
        .bind(hbKey)
        .first();
      if (existing) {
        const prev = parseJsonSafe(existing.value_json, null);
        const prevMs = Number(prev?.lastSeenMs || existing.updated_at || 0);
        const unchanged =
          prev &&
          prev.runnerId === normalizedRunnerId &&
          Number(prev.activeWatchers || 0) === normalizedWatchers &&
          Number(prev.projectsCount || 0) === normalizedProjects;
        if (unchanged && now >= prevMs && now - prevMs < minIntervalMs) {
          return prev;
        }
      }
    }

    const value = {
      runnerId: normalizedRunnerId,
      target: cleanTarget,
      lastSeenAt: new Date(now).toISOString(),
      lastSeenMs: now,
      activeWatchers: normalizedWatchers,
      projectsCount: normalizedProjects,
    };
    const upsertSql =
      cleanTarget === "cloud"
        ? `INSERT INTO kv_state (key, value_json, updated_at)
           VALUES ('runner_heartbeat', ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`
        : `INSERT INTO kv_state (key, value_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`;
    const stmt =
      cleanTarget === "cloud"
        ? this.db.prepare(upsertSql).bind(JSON.stringify(value), now)
        : this.db.prepare(upsertSql).bind(hbKey, JSON.stringify(value), now);
    await stmt.run();
    return value;
  }

  async getRunnerStatus({ maxAgeMs = 180_000, target = "cloud" } = {}) {
    await ensureEdgeSchema(this.db);
    const cleanTarget = normalizeTarget(target);
    const hbKey = cleanTarget === "cloud" ? "runner_heartbeat" : `runner_heartbeat:${cleanTarget}`;
    const row = await this.db
      .prepare("SELECT value_json, updated_at FROM kv_state WHERE key = ?")
      .bind(hbKey)
      .first();
    if (!row) {
      return {
        online: false,
        target: cleanTarget,
        runnerId: null,
        lastSeenAt: null,
        activeWatchers: 0,
        projectsCount: 0,
      };
    }
    const parsed = parseJsonSafe(row.value_json, {});
    const lastMs = Number(parsed?.lastSeenMs || row.updated_at || 0);
    const online = lastMs > 0 && this.nowFn() - lastMs <= maxAgeMs;
    return {
      online,
      target: cleanTarget,
      runnerId: parsed?.runnerId || null,
      lastSeenAt: parsed?.lastSeenAt || null,
      activeWatchers: Number(parsed?.activeWatchers || 0),
      projectsCount: Number(parsed?.projectsCount || 0),
    };
  }
}

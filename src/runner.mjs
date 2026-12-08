import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { ensureProjectProvisioned } from "./auto-provision.mjs";
import { getProjectsConfig } from "./config.mjs";
import {
  buildDispatchPrompt,
  buildFollowUpPrompt,
  buildGitHubFeedbackPrompt,
  RemoteAgentLauncher,
} from "./launcher.mjs";
import { HindsightMemoryClient, resolveMemoryBank } from "./memory.mjs";
import {
  parseModelDirective,
  resolveExecutionSelection,
  resolveModelSelection,
  shouldPassEffortFlag,
} from "./model-selection.mjs";
import { matchProjectDeterministically, routeIssue } from "./router.mjs";
import { extractPromptAnchors, RemoteStreamWatcher } from "./watcher.mjs";
import { WorkflowLoader } from "./workflow.mjs";

function getEnvDeniedPathPatterns() {
  return String(process.env.LOCAL_DENIED_PATH_PATTERNS || "")
    .split(/[,\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function tryRealPath(targetPath) {
  const abs = path.resolve(String(targetPath || "").trim());
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function resolveLocalTimeoutSec(
  project = {},
  projectsConfig = null,
  fallbackSec = 3600
) {
  const candidates = [project?.localTimeoutSec, projectsConfig?.defaultLocalTimeoutSec];
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === "") {
      continue;
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      continue;
    }
    if (n === 0) {
      return 0;
    }
    return Math.max(30, Math.round(n));
  }
  return fallbackSec;
}

/**
 * Validate that a local execution directory stays strictly inside configured personal
 * allowlisted roots and never matches company/forbidden repository patterns.
 */
export function assertAllowedLocalCwd(cwd, projectsConfig = null) {
  const rawCwd = String(cwd || "").trim();
  if (!rawCwd) {
    throw new Error("Local execution blocked: missing localCwd");
  }
  const resolvedCwd = tryRealPath(rawCwd);
  const lowerCwd = resolvedCwd.toLowerCase();

  const configuredDenied = Array.isArray(projectsConfig?.deniedPathPatterns)
    ? projectsConfig.deniedPathPatterns
    : [];
  const deniedPatterns = [...getEnvDeniedPathPatterns(), ...configuredDenied]
    .map((p) => String(p || "").trim().toLowerCase())
    .filter(Boolean);
  for (const pat of deniedPatterns) {
    if (lowerCwd.includes(pat)) {
      throw new Error(`Local execution blocked: cwd matches restricted pattern "${pat}"`);
    }
  }

  const roots = (Array.isArray(projectsConfig?.allowedLocalRoots)
    ? projectsConfig.allowedLocalRoots
    : []
  )
    .map((r) => String(r || "").trim())
    .filter(Boolean)
    .map(tryRealPath);

  if (roots.length === 0) {
    throw new Error("Local execution blocked: allowedLocalRoots is empty");
  }

  const withinRoot = roots.some((root) => {
    const rel = path.relative(root, resolvedCwd);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
  if (!withinRoot) {
    throw new Error(
      `Local execution blocked: cwd "${resolvedCwd}" is outside allowedLocalRoots`
    );
  }
  return resolvedCwd;
}

/**
 * Validate that a project dispatched to Remote Agent never references denied repository patterns.
 */
export function assertAllowedRemoteProject(project, projectsConfig = null) {
  const candidates = [project?.githubRepo, project?.key, project?.name]
    .map((v) => String(v || "").trim().toLowerCase())
    .filter(Boolean);
  const configuredDenied = Array.isArray(projectsConfig?.deniedPathPatterns)
    ? projectsConfig.deniedPathPatterns
    : [];
  const deniedPatterns = [...getEnvDeniedPathPatterns(), ...configuredDenied]
    .map((p) => String(p || "").trim().toLowerCase())
    .filter(Boolean);
  for (const cand of candidates) {
    for (const pat of deniedPatterns) {
      if (cand.includes(pat)) {
        throw new Error(`Remote execution blocked: project matches restricted pattern "${pat}"`);
      }
    }
  }
}

function parseAgyJsonOutput(stdoutText) {
  const text = String(stdoutText || "").trim();
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].startsWith("{")) {
        try {
          return JSON.parse(lines[i]);
        } catch {
          // continue scanning backwards
        }
      }
    }
  }
  return null;
}

const ANTIGRAVITY_EXTERNAL_URL = {
  label: "Antigravity Remote",
  url: "https://antigravity.google.com",
};
const IDLE_BACKOFF_AFTER_MS = 5 * 60_000;
const DEEP_IDLE_BACKOFF_AFTER_MS = 30 * 60_000;

function resolveRunnerIntervalMs(value, fallback, minMs = 500) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.max(minMs, parsed);
}

/**
 * Resolve cross-platform default env file candidates for the local `agy` bridge.
 */
export function resolveDefaultLocalBridgeEnvPaths({
  platform = process.platform,
  homeDir = os.homedir(),
  envFile = process.env.LOCAL_AGY_BRIDGE_ENV_FILE,
} = {}) {
  const explicit = String(envFile || "").trim();
  if (explicit) {
    return [explicit];
  }
  const home = String(homeDir || "").trim();
  if (platform === "darwin") {
    return [
      path.join(home, ".config", "openbot", "agy-bridge.env"),
      path.join(home, "OpenBot", "Shared", "agy-bridge.env"),
      path.join(home, ".agy-bridge.env"),
    ];
  }
  return [
    "/var/lib/openbot/OpenBot/Shared/agy-bridge.env",
    ...(home
      ? [
          path.join(home, ".config", "openbot", "agy-bridge.env"),
          path.join(home, "OpenBot", "Shared", "agy-bridge.env"),
        ]
      : []),
  ];
}

/**
 * Lightweight in-memory session mirror so `RemoteStreamWatcher` operates identically on the Runner.
 */
class RunnerSessionMirror {
  constructor() {
    this.map = new Map();
  }

  get(linearSessionId) {
    return this.map.get(String(linearSessionId)) || null;
  }

  upsert(linearSessionId, patch = {}) {
    const id = String(linearSessionId);
    const now = new Date().toISOString();
    const prev = this.map.get(id) || { linearSessionId: id, createdAt: now };
    const next = { ...prev, ...patch, linearSessionId: id, updatedAt: now };
    this.map.set(id, next);
    return next;
  }

  list() {
    return Array.from(this.map.values());
  }

  delete(linearSessionId) {
    this.map.delete(String(linearSessionId));
  }
}

/**
 * Proxies `RemoteStreamWatcher` Linear updates through the Cloudflare Edge Worker
 * so the local Runner never needs Linear OAuth tokens on disk.
 */
export class EdgeLinearProxy {
  constructor({ edgeBaseUrl, runnerSecret, sessionMirror, fetchImpl = fetch }) {
    this.edgeBaseUrl = String(edgeBaseUrl || "").replace(/\/+$/, "");
    this.runnerSecret = String(runnerSecret || "").trim();
    this.sessionMirror = sessionMirror;
    this._isDefaultFetch = fetchImpl === fetch;
    this.fetchImpl = (...args) => fetchImpl(...args);
  }

  async _postSessionUpdate(agentSessionId, payload) {
    const res = await this.fetchImpl(
      `${this.edgeBaseUrl}/api/runner/sessions/${encodeURIComponent(agentSessionId)}/activity`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.runnerSecret}`,
        },
        body: JSON.stringify(payload),
      }
    );
    if (res.status === 409) {
      let errData = null;
      try {
        errData = await res.json();
      } catch {
        errData = null;
      }
      const nextStatus = errData?.terminal ? errData.status || "complete" : "stopped";
      this.sessionMirror?.upsert(agentSessionId, { status: nextStatus });
      return {
        ok: false,
        stopped: Boolean(errData?.stopped || !errData?.terminal),
        terminal: Boolean(errData?.terminal),
      };
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Edge proxy HTTP ${res.status}: ${txt}`);
    }
    return res.json();
  }

  async createAgentActivity({ agentSessionId, content, ephemeral }) {
    const mirroredTextHash =
      content?.type === "response" && typeof content.body === "string" && content.body.trim()
        ? createHash("sha256").update(content.body.trim(), "utf8").digest("hex")
        : "";
    const sessionPatch =
      content?.type === "response"
        ? {
            status: "complete",
            lastActivityType: "response",
            completionSource: "watcher",
            ...(mirroredTextHash ? { lastMirroredTextHash: mirroredTextHash } : {}),
          }
        : undefined;
    const out = await this._postSessionUpdate(agentSessionId, {
      activity: { content, ephemeral },
      ...(sessionPatch ? { sessionPatch } : {}),
    });
    return {
      success: Boolean(out?.ok),
      ...(out?.stopped ? { stopped: true } : {}),
      ...(out?.terminal ? { terminal: true } : {}),
      agentActivity: out?.agentActivityId ? { id: out.agentActivityId } : null,
    };
  }

  async updateAgentSession({ id, externalUrls, plan, summary }) {
    const mirrored = this.sessionMirror?.get(id);
    const sessionPatch = {};
    if (externalUrls !== undefined) sessionPatch.externalUrls = externalUrls;
    if (mirrored?.prUrl) {
      sessionPatch.prUrl = mirrored.prUrl;
      sessionPatch.prRepo = mirrored.prRepo;
      sessionPatch.prNumber = mirrored.prNumber;
    }
    const out = await this._postSessionUpdate(id, {
      sessionUpdate: { externalUrls, plan, summary },
      ...(Object.keys(sessionPatch).length > 0 ? { sessionPatch } : {}),
    });
    return { success: Boolean(out?.ok) };
  }
}

/**
 * Zero-port outbound Runner that polls jobs from the Cloudflare Edge Gateway and spawns `agy --remote-agent`.
 */
export class EdgeRunner {
  constructor({
    config,
    launcher = null,
    workflowLoader = null,
    memoryClient = null,
    routeIssueFn = routeIssue,
    provisionProjectFn = null,
    watcher = null,
    fetchImpl = fetch,
    spawnImpl = spawn,
    logger = console,
    nowFn = Date.now,
    idleAfterMs = IDLE_BACKOFF_AFTER_MS,
    deepIdleAfterMs = DEEP_IDLE_BACKOFF_AFTER_MS,
  }) {
    this.config = config;
    this.edgeBaseUrl = String(config.edge?.baseUrl || config.publicBaseUrl || "").replace(
      /\/+$/,
      ""
    );
    this.runnerSecret = String(config.edge?.runnerSecret || "").trim();
    this.runnerId =
      config.edge?.runnerId || `${os.hostname()}-${process.pid}`;
    this.targets =
      Array.isArray(config.edge?.targets) && config.edge.targets.length > 0
        ? config.edge.targets
        : ["cloud"];
    this.spawnImpl = spawnImpl;
    this.pollIntervalMs = resolveRunnerIntervalMs(config.edge?.pollIntervalMs, 10_000);
    this.activePollIntervalMs = resolveRunnerIntervalMs(
      config.edge?.activePollIntervalMs,
      Math.min(5_000, this.pollIntervalMs)
    );
    this.idlePollIntervalMs = resolveRunnerIntervalMs(
      config.edge?.idlePollIntervalMs,
      Math.max(15_000, this.pollIntervalMs)
    );
    this.deepIdlePollIntervalMs = resolveRunnerIntervalMs(
      config.edge?.deepIdlePollIntervalMs,
      Math.max(30_000, this.idlePollIntervalMs)
    );
    this.nowFn = nowFn;
    const parsedIdleAfter = Number(idleAfterMs);
    this.idleAfterMs =
      Number.isFinite(parsedIdleAfter) && parsedIdleAfter > 0
        ? parsedIdleAfter
        : IDLE_BACKOFF_AFTER_MS;
    const parsedDeepIdleAfter = Number(deepIdleAfterMs);
    this.deepIdleAfterMs =
      Number.isFinite(parsedDeepIdleAfter) && parsedDeepIdleAfter >= this.idleAfterMs
        ? parsedDeepIdleAfter
        : Math.max(this.idleAfterMs, DEEP_IDLE_BACKOFF_AFTER_MS);
    this.logger = logger;
    this.launcher = launcher || new RemoteAgentLauncher({ config, logger });
    this._isDefaultFetch = fetchImpl === fetch;
    this.fetchImpl = (...args) => fetchImpl(...args);
    this.routeIssueFn = routeIssueFn;
    this.provisionProjectFn = provisionProjectFn;
    this.workflowLoader = workflowLoader || new WorkflowLoader({ config, logger });
    this.memoryClient = memoryClient || new HindsightMemoryClient({ config, logger });
    this.sessionMirror = new RunnerSessionMirror();
    this.linearProxy = new EdgeLinearProxy({
      edgeBaseUrl: this.edgeBaseUrl,
      runnerSecret: this.runnerSecret,
      sessionMirror: this.sessionMirror,
      fetchImpl,
    });
    this.watcher =
      watcher ||
      new RemoteStreamWatcher({
        config,
        linearClient: this.linearProxy,
        sessionStore: this.sessionMirror,
        logger,
      });
    this.running = false;
    this._timer = null;
    this.activeJobs = new Map();
    this.activeLocalJobs = new Map();
    this._needsHydration = true;
    this._lastJobAt = null;
    this._idleSince = this.nowFn();
  }

  _activeWatcherCount() {
    return typeof this.watcher?.activeCount === "function"
      ? Math.max(0, Number(this.watcher.activeCount()) || 0)
      : 0;
  }

  _headers() {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.runnerSecret}`,
    };
  }

  _maxConcurrentJobs() {
    return Math.max(1, Number(this.config.launcher?.maxConcurrentLaunches || 2));
  }

  async drainActiveJobs() {
    if (this.activeJobs.size === 0) return;
    await Promise.allSettled(Array.from(this.activeJobs.values()));
  }

  _getActiveWatchedSessionIds() {
    if (this.watcher?.active instanceof Map) {
      return Array.from(this.watcher.active.keys());
    }
    return this.sessionMirror
      .list()
      .filter((s) => s.status === "active")
      .map((s) => s.linearSessionId);
  }

  _hydrateActiveSessions(activeSessions) {
    if (!Array.isArray(activeSessions) || activeSessions.length === 0) {
      return 0;
    }
    let hydrated = 0;
    for (const sess of activeSessions) {
      const sid = String(sess?.linearSessionId || "").trim();
      const convId = String(sess?.agyConversationId || "").trim();
      if (!sid || !convId || sess?.execution === "local" || sess?.execution === "local-cli") {
        continue;
      }
      if (this.watcher?.active instanceof Map && this.watcher.active.has(sid)) {
        continue;
      }
      const existing = this.sessionMirror.get(sid);
      if (existing && existing.status !== "active") {
        continue;
      }
      const hadExisting = Boolean(existing);
      this.sessionMirror.upsert(sid, { ...sess, status: "active" });
      const started = this.watcher.start({
        agentSessionId: sid,
        conversationId: convId,
        issueIdentifier: sess.issueIdentifier || "",
        isResume: true,
        previousTextHash: sess.lastMirroredTextHash || "",
      });
      if (started === false) {
        if (!hadExisting) {
          this.sessionMirror.delete(sid);
        }
        continue;
      }
      hydrated += 1;
    }
    return hydrated;
  }

  async _loadWorkflowSafe(project) {
    if (!project || !this.workflowLoader?.load) {
      return null;
    }
    try {
      return await this.workflowLoader.load(project);
    } catch (err) {
      this.logger.warn?.(
        `[runner] Failed loading WORKFLOW.md for project=${project?.key || "-"}: ${err.message}`
      );
      return null;
    }
  }

  async _prefetchMemorySafe({ bank, issueContext }) {
    if (!this.memoryClient?.prefetchContext) {
      return null;
    }
    const query = [issueContext?.identifier, issueContext?.title].filter(Boolean).join(" ");
    try {
      return await this.memoryClient.prefetchContext({ bank, query });
    } catch (err) {
      this.logger.warn?.(
        `[runner] Memory prefetch failed bank=${bank || "global"}: ${err.message}`
      );
      return null;
    }
  }

  async pollOnce({ waitForJobs = true } = {}) {
    if (!this.edgeBaseUrl || !this.runnerSecret) {
      throw new Error("EDGE_BASE_URL (or PUBLIC_BASE_URL) and RUNNER_SHARED_SECRET are required");
    }

    const projectsConfig = getProjectsConfig(this.config);
    const activeSessionIds = this._getActiveWatchedSessionIds();

    const maxConcurrent = this._maxConcurrentJobs();
    const availableSlots = Math.max(0, maxConcurrent - this.activeJobs.size);
    const activeJobIds = Array.from(this.activeJobs.keys());
    const requestHydration = Boolean(
      this._needsHydration && this.config.watcher?.enabled !== false
    );

    const res = await this.fetchImpl(`${this.edgeBaseUrl}/api/runner/poll`, {
      method: "POST",
      headers: this._headers(),
      body: JSON.stringify({
        runnerId: this.runnerId,
        targets: this.targets,
        maxJobs: availableSlots,
        activeJobIds,
        activeWatchers: this.watcher.activeCount(),
        projectsCount: projectsConfig.projects.length,
        activeSessionIds,
        ...(requestHydration
          ? {
              hydrateActiveSessions: true,
              watcherMaxConcurrent: Number(this.config.watcher?.maxConcurrent || 4),
              watcherMaxDurationSec: Number(this.config.watcher?.maxDurationSec || 7_200),
            }
          : {}),
      }),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Runner poll failed (${res.status}): ${txt}`);
    }

    const data = await res.json();
    if (requestHydration) {
      this._needsHydration = false;
      if (Array.isArray(data.activeSessions) && data.activeSessions.length > 0) {
        const count = this._hydrateActiveSessions(data.activeSessions);
        if (count > 0) {
          this.logger.log?.(`[runner] Hydrated ${count} active watcher(s) from Edge D1`);
        }
      }
    }

    for (const stopId of Array.isArray(data.stopWatcherSessionIds)
      ? data.stopWatcherSessionIds
      : []) {
      this.sessionMirror.upsert(stopId, { status: "complete" });
      this.watcher.stop(stopId);
    }

    const jobs = Array.isArray(data.jobs) ? data.jobs : [];
    if (jobs.length > 0) {
      this._lastJobAt = this.nowFn();
      this._idleSince = null;
    }
    const launched = [];
    for (const job of jobs) {
      const jobKey = String(job?.id || "");
      if (jobKey && this.activeJobs.has(jobKey)) {
        continue;
      }
      const runPromise = Promise.resolve()
        .then(() => this._executeJob(job))
        .finally(() => {
          if (jobKey) {
            this.activeJobs.delete(jobKey);
          }
          const finishedAt = this.nowFn();
          this._lastJobAt = finishedAt;
          if (this.activeJobs.size === 0 && this._activeWatcherCount() === 0) {
            this._idleSince = finishedAt;
          }
        });
      if (jobKey) {
        this.activeJobs.set(jobKey, runPromise);
      }
      launched.push(runPromise);
    }

    if (waitForJobs && launched.length > 0) {
      await Promise.all(launched);
    }
    if (jobs.length === 0) {
      if (this.activeJobs.size > 0 || this._activeWatcherCount() > 0) {
        this._idleSince = null;
      } else if (this._idleSince === null) {
        this._idleSince = this.nowFn();
      }
    }
    return jobs.length;
  }

  async _executeJob(job) {
    const { id: jobId, agentSessionId, kind, payload = {}, session } = job;
    const isRemoteFollowUpOnActive = Boolean(
      ((kind === "dispatch_linear" &&
        payload?.event?.action === "prompted" &&
        session?.agyConversationId) ||
        (kind === "github_feedback" && session?.agyConversationId)) &&
        session?.execution !== "local" &&
        session?.execution !== "local-cli" &&
        (payload?.preserveActiveOnFailure === true || session?.status === "active")
    );
    try {
      if (kind === "stop_session") {
        await this._handleStopJob(jobId, agentSessionId, payload);
        return;
      }

      if (session?.status === "stopped") {
        await this._reportJobComplete(jobId, {
          status: "completed",
          agentSessionId,
        });
        return;
      }

      if (kind === "dispatch_linear") {
        await this._handleLinearDispatchJob(jobId, agentSessionId, payload, session);
        return;
      }

      if (kind === "github_feedback") {
        await this._handleGitHubFeedbackJob(jobId, agentSessionId, payload, session);
        return;
      }

      await this._reportJobComplete(jobId, {
        status: "failed",
        agentSessionId,
        lastError: `Unsupported job kind: ${kind}`,
      });
    } catch (err) {
      if (
        err?.code === "LOCAL_STOPPED" ||
        this.sessionMirror.get(agentSessionId)?.status === "stopped"
      ) {
        this.logger.info?.(
          `[runner] Job ${jobId} (${kind}) stopped for session=${agentSessionId}: ${err.message}`
        );
        await this._reportJobComplete(jobId, {
          status: "completed",
          agentSessionId,
        }).catch((reportErr) => {
          this.logger.warn?.(
            `[runner] Failed reporting stopped job completion: ${reportErr.message}`
          );
        });
        return;
      }
      this.logger.error?.(
        `[runner] Job ${jobId} (${kind}) failed for session=${agentSessionId}:`,
        err
      );
      if (isRemoteFollowUpOnActive) {
        const warningBody = `⚠️ Could not deliver follow-up while the previous turn is still active: ${err.message}. The in-progress turn remains active — please retry shortly.`;
        const completeResp = await this._reportJobComplete(jobId, {
          status: "failed",
          agentSessionId,
          lastError: err.message,
          preserveActiveSession: true,
          sessionPatch: { status: "active", lastError: err.message },
          linearActivity: {
            content: { type: "thought", body: warningBody },
          },
        }).catch((reportErr) => {
          this.logger.error?.(`[runner] Failed reporting job failure: ${reportErr.message}`);
          return null;
        });
        if (
          !completeResp?.sessionStopped &&
          !completeResp?.sessionAlreadyTerminal &&
          this.sessionMirror.get(agentSessionId)?.status !== "stopped" &&
          payload?.sessionCallback &&
          session?.agyConversationId
        ) {
          this.sessionMirror.upsert(agentSessionId, {
            ...session,
            status: "active",
            lastError: err.message,
          });
          this.watcher.start({
            agentSessionId,
            conversationId: session.agyConversationId,
            issueIdentifier: session.issueIdentifier || payload?.issueContext?.identifier || "",
            isResume: true,
            previousTextHash: session.lastMirroredTextHash || "",
          });
        }
        return;
      }
      await this._reportJobComplete(jobId, {
        status: "failed",
        agentSessionId,
        lastError: err.message,
        sessionPatch: { status: "error", lastError: err.message },
        linearActivity: {
          content: { type: "error", body: `❌ Runner execution failed: ${err.message}` },
        },
      }).catch((reportErr) => {
        this.logger.error?.(`[runner] Failed reporting job failure: ${reportErr.message}`);
      });
    }
  }

  async _handleStopJob(jobId, agentSessionId, payload) {
    this.sessionMirror.upsert(agentSessionId, { status: "stopped" });
    this.watcher.stop(agentSessionId);

    const activeLocal = this.activeLocalJobs.get(agentSessionId);
    if (activeLocal) {
      activeLocal.cancel("Session stopped by user");
    }

    if (payload.conversationId && typeof this.launcher.cancel === "function") {
      try {
        await this.launcher.cancel({
          conversationId: payload.conversationId,
          issueIdentifier: payload.issueIdentifier || agentSessionId,
        });
      } catch (err) {
        this.logger.warn?.(
          `[runner] Cloud cancel warning for session=${agentSessionId}: ${err.message}`
        );
      }
    }

    await this._reportJobComplete(jobId, {
      status: "completed",
      agentSessionId,
    });
  }

  async _handleLinearDispatchJob(jobId, agentSessionId, payload, existing) {
    const { event = {}, issueContext = {}, sessionCallback = null } = payload;
    const projectsConfig = getProjectsConfig(this.config);
    const isFollowUp = Boolean(event.action === "prompted" && existing?.agyConversationId);
    const labelSnapshot = parseModelDirective({ labels: issueContext?.labels || [] });

    if (isFollowUp && existing?.execution === "local") {
      const issueIdentifier = existing.issueIdentifier || issueContext?.identifier || "";
      const comment = event.promptBody
        ? { body: event.promptBody }
        : event.comment || null;
      const prompt = buildFollowUpPrompt({
        issueIdentifier,
        branchName: existing.suggestedBranchName || "",
        comment,
        promptContext: event.promptContext,
        guidance: event.guidance,
        sessionCallback: null,
      });

      const localResult = await this._executeLocalBridge({
        project: {
          localBridgeUrl: existing.localBridgeUrl,
          localCwd: existing.localCwd,
          localSession: existing.localSession,
        },
        prompt,
        conversationId: existing.agyConversationId,
        mode: existing.localMode || "auto",
      });

      const convId = localResult.conversationId || existing.agyConversationId;
      await this._reportJobComplete(jobId, {
        status: "completed",
        agentSessionId,
        sessionPatch: {
          execution: "local",
          agyConversationId: convId,
          status: "complete",
          lastError: null,
        },
        linearActivity: {
          content: {
            type: "response",
            body: localResult.response || "✅ Local Mac agy follow-up completed.",
          },
        },
      });
      return;
    }

    if (isFollowUp && existing?.execution === "local-cli") {
      const issueIdentifier = existing.issueIdentifier || issueContext?.identifier || "";
      const matchedProject =
        projectsConfig.projects.find((p) => p.key === existing.projectKey) ||
        matchProjectDeterministically(issueContext, projectsConfig)?.project ||
        null;
      const comment = event.promptBody
        ? { body: event.promptBody }
        : event.comment || null;
      const prompt = buildFollowUpPrompt({
        issueIdentifier,
        branchName: existing.suggestedBranchName || "",
        comment,
        promptContext: event.promptContext,
        guidance: event.guidance,
        sessionCallback: null,
      });

      const modelChoice = resolveModelSelection({
        commentText: [comment?.body, event.promptContext].filter(Boolean).join("\n\n"),
        issueLabels: issueContext?.labels || [],
        project: matchedProject,
        projectsConfig,
        launcherConfig: this.config.launcher,
        existingSession: existing,
        isResume: true,
      });

      const localResult = await this._executeLocalCli({
        project: {
          ...(matchedProject || {}),
          localCwd: existing.localCwd || matchedProject?.localCwd || "",
        },
        projectsConfig,
        prompt,
        conversationId: existing.agyConversationId,
        mode: existing.resolvedMode || existing.localMode || this.config.launcher.remoteMode,
        model: modelChoice.model,
        effort: modelChoice.effort,
        agentSessionId,
      });

      const convId = localResult.conversationId || existing.agyConversationId;
      await this._reportJobComplete(jobId, {
        status: "completed",
        agentSessionId,
        sessionPatch: {
          execution: "local-cli",
          agyConversationId: convId,
          ...(modelChoice.model ? { resolvedModel: modelChoice.model } : {}),
          ...(modelChoice.effort ? { resolvedEffort: modelChoice.effort } : {}),
          ...(modelChoice.source ? { resolvedModelSource: modelChoice.source } : {}),
          resolvedLabelModel: labelSnapshot.model || "",
          resolvedLabelEffort: labelSnapshot.effort || "",
          status: "complete",
          lastError: null,
        },
        linearActivity: {
          content: {
            type: "response",
            body: localResult.response || "✅ Mac local `agy` follow-up completed.",
          },
        },
      });
      return;
    }

    if (isFollowUp) {
      const issueIdentifier = existing.issueIdentifier || issueContext?.identifier || "";
      const matchedProject =
        projectsConfig.projects.find((p) => p.key === existing.projectKey) ||
        matchProjectDeterministically(issueContext, projectsConfig)?.project ||
        null;
      const comment = event.promptBody
        ? { body: event.promptBody }
        : event.comment || null;
      const prompt = buildFollowUpPrompt({
        issueIdentifier,
        branchName: existing.suggestedBranchName || "",
        comment,
        promptContext: event.promptContext,
        guidance: event.guidance,
        sessionCallback,
        watcherMirrorsCompletion: false,
      });
      const { promptAnchor, promptTail } = extractPromptAnchors(
        comment?.body || event.promptContext || ""
      );

      const modelChoice = resolveModelSelection({
        commentText: [comment?.body, event.promptContext].filter(Boolean).join("\n\n"),
        issueLabels: issueContext?.labels || [],
        project: matchedProject,
        projectsConfig,
        launcherConfig: this.config.launcher,
        existingSession: existing,
        isResume: true,
      });

      this.watcher.stop(agentSessionId);
      const launchResult = await this.launcher.resume({
        conversationId: existing.agyConversationId,
        mode: existing.resolvedMode || this.config.launcher.remoteMode,
        ...(modelChoice.model ? { model: modelChoice.model } : {}),
        ...(modelChoice.effort ? { effort: modelChoice.effort } : {}),
        issueIdentifier: issueIdentifier || agentSessionId,
        prompt,
      });

      const convId = launchResult.conversationId || existing.agyConversationId;
      const sessionPatch = {
        execution: "remote",
        agyConversationId: convId,
        ...(modelChoice.model ? { resolvedModel: modelChoice.model } : {}),
        ...(modelChoice.effort ? { resolvedEffort: modelChoice.effort } : {}),
        ...(modelChoice.source ? { resolvedModelSource: modelChoice.source } : {}),
        resolvedLabelModel: labelSnapshot.model || "",
        resolvedLabelEffort: labelSnapshot.effort || "",
        ...(launchResult.aceUvmId ? { aceUvmId: launchResult.aceUvmId } : {}),
        status: sessionCallback ? "active" : "resumed",
        lastError: null,
      };

      const completeResp = await this._reportJobComplete(jobId, {
        status: "completed",
        agentSessionId,
        sessionPatch,
        ...(sessionCallback
          ? {}
          : {
              linearActivity: {
                content: {
                  type: "response",
                  body: [
                    `✅ Forwarded follow-up to cloud Remote Agent session.`,
                    `- Resume/attach: \`agy --remote-agent --conversation=${convId}\``,
                  ].join("\n"),
                },
              },
            }),
      });

      if (
        !completeResp?.sessionStopped &&
        !completeResp?.sessionAlreadyTerminal &&
        sessionCallback &&
        convId
      ) {
        this.sessionMirror.upsert(agentSessionId, { ...existing, ...sessionPatch });
        this.watcher.start({
          agentSessionId,
          conversationId: convId,
          issueIdentifier,
          isResume: true,
          previousTextHash: existing.lastMirroredTextHash || "",
          promptAnchor,
          promptTail,
        });
      }
      return;
    }

    const matched = matchProjectDeterministically(issueContext, projectsConfig);
    const matchedEntry = matched?.project || null;
    const preloadedWorkflow = matchedEntry ? await this._loadWorkflowSafe(matchedEntry) : null;
    const execChoice = resolveExecutionSelection({
      commentText: [event.promptBody, event.comment?.body, event.promptContext]
        .filter(Boolean)
        .join("\n\n"),
      issueTitle: issueContext?.title || "",
      issueDescription: issueContext?.description || "",
      issueLabels: issueContext?.labels || [],
      workflowFrontmatter: preloadedWorkflow?.frontmatter || {},
      project: matchedEntry,
      projectsConfig,
    });

    // Mac or project-level local-cli mode: match only allowlisted local repositories and spawn `agy -p`.
    if (execChoice.execution === "local-cli") {
      if (!matchedEntry) {
        const choices = projectsConfig.projects
          .map((p) => `- \`${p.key}\` (${p.name || p.key})`)
          .join("\n");
        await this._reportJobComplete(jobId, {
          status: "completed",
          agentSessionId,
          sessionPatch: {
            issueId: issueContext?.id || event.issue?.id || null,
            issueIdentifier: issueContext?.identifier || event.issue?.identifier || null,
            execution: "local-cli",
            status: "awaiting_clarification",
            lastError: null,
          },
          linearActivity: {
            content: {
              type: "elicitation",
              body: [
                "Mac local runner could not unambiguously match a repository for this issue.",
                choices
                  ? `Please link an allowlisted Linear project or add one of these labels:\n${choices}`
                  : "No local allowlisted projects are configured.",
              ].join("\n\n"),
            },
          },
        });
        return;
      }

      const memoryBank = resolveMemoryBank(matchedEntry);
      const workflow = preloadedWorkflow;
      const memoryContext = await this._prefetchMemorySafe({ bank: memoryBank, issueContext });
      const localFm = workflow?.frontmatter || {};
      const resolvedLocalMode =
        (typeof localFm.mode === "string" && localFm.mode.trim()) ||
        matchedEntry.mode ||
        projectsConfig.defaultMode ||
        "accept-edits";

      const modelChoice = resolveModelSelection({
        commentText: [event.promptBody, event.comment?.body, event.promptContext]
          .filter(Boolean)
          .join("\n\n"),
        issueTitle: issueContext?.title || "",
        issueDescription: issueContext?.description || "",
        issueLabels: issueContext?.labels || [],
        workflowFrontmatter: localFm,
        project: matchedEntry,
        projectsConfig,
        launcherConfig: this.config.launcher,
        isResume: false,
      });

      const prompt = buildDispatchPrompt({
        issueContext,
        comment: event.promptBody
          ? { body: event.promptBody }
          : event.comment || null,
        promptContext: event.promptContext,
        guidance: event.guidance,
        creator: event.creator,
        project: matchedEntry,
        workflow,
        memoryBank,
        memoryContext,
        sessionCallback: null,
      });

      await this.linearProxy
        .createAgentActivity({
          agentSessionId,
          content: {
            type: "thought",
            body: `Running **${issueContext?.identifier || "issue"}** on Mac local \`agy\` in **${matchedEntry.name || matchedEntry.key}**...`,
          },
          ephemeral: true,
        })
        .catch(() => {});

      const localResult = await this._executeLocalCli({
        project: matchedEntry,
        projectsConfig,
        prompt,
        mode: resolvedLocalMode,
        model: modelChoice.model,
        effort: modelChoice.effort,
        agentSessionId,
      });

      await this._reportJobComplete(jobId, {
        status: "completed",
        agentSessionId,
        sessionPatch: {
          issueId: issueContext?.id || event.issue?.id || null,
          issueIdentifier: issueContext?.identifier || event.issue?.identifier || null,
          projectKey: matchedEntry.key,
          projectName: matchedEntry.name || matchedEntry.key,
          execution: "local-cli",
          githubRepo: matchedEntry.githubRepo || null,
          localCwd: localResult.cwd,
          localMode: resolvedLocalMode,
          resolvedMode: resolvedLocalMode,
          ...(modelChoice.model ? { resolvedModel: modelChoice.model } : {}),
          ...(modelChoice.effort ? { resolvedEffort: modelChoice.effort } : {}),
          ...(modelChoice.source ? { resolvedModelSource: modelChoice.source } : {}),
          resolvedLabelModel: labelSnapshot.model || "",
          resolvedLabelEffort: labelSnapshot.effort || "",
          ...(memoryBank ? { memoryBank } : {}),
          agyConversationId: localResult.conversationId || null,
          matchedBy: matched.matchedBy,
          status: "complete",
          lastError: null,
        },
        linearActivity: {
          content: {
            type: "response",
            body: localResult.response || "✅ Mac local `agy` execution completed.",
          },
        },
      });
      return;
    }

    // Dedicated local-agent mode: bypass cloud routing and execute every Linear session on local Mac agy bridge.
    if (projectsConfig.defaultExecution === "local" && execChoice.execution === "local") {
      const matchedEntry = matchProjectDeterministically(issueContext, projectsConfig)?.project || null;
      const localProject = {
        key: matchedEntry?.key || "local-mac",
        name: matchedEntry?.name || issueContext?.project?.name || "Local Mac",
        execution: "local",
        githubRepo: matchedEntry?.githubRepo || "",
        memoryBank: matchedEntry?.memoryBank || "",
        localPath: matchedEntry?.localPath || "",
        workflowPath: matchedEntry?.workflowPath || "WORKFLOW.md",
        extraInstructions: matchedEntry?.extraInstructions || "",
        localBridgeUrl:
          matchedEntry?.localBridgeUrl ||
          projectsConfig.defaultLocalBridgeUrl ||
          "http://127.0.0.1:18765",
        localCwd: matchedEntry?.localCwd || projectsConfig.defaultLocalCwd || "",
        localSession: matchedEntry?.localSession || projectsConfig.defaultLocalSession || "",
        mode: matchedEntry?.mode || projectsConfig.defaultMode || "auto",
      };
      const memoryBank = matchedEntry ? resolveMemoryBank(matchedEntry) : "";
      const [workflow, memoryContext] = await Promise.all([
        this._loadWorkflowSafe(localProject),
        this._prefetchMemorySafe({ bank: memoryBank, issueContext }),
      ]);
      const localFm = workflow?.frontmatter || {};
      const resolvedLocalMode =
        (typeof localFm.mode === "string" && localFm.mode.trim()) || localProject.mode || "auto";

      const prompt = buildDispatchPrompt({
        issueContext,
        comment: event.promptBody
          ? { body: event.promptBody }
          : event.comment || null,
        promptContext: event.promptContext,
        guidance: event.guidance,
        creator: event.creator,
        project: localProject,
        workflow,
        memoryBank,
        memoryContext,
        sessionCallback: null,
      });

      await this.linearProxy
        .createAgentActivity({
          agentSessionId,
          content: {
            type: "thought",
            body: `Accepted **${issueContext?.identifier || "issue"}** on **Mac Mini local \`agy\`** — executing...`,
          },
          ephemeral: true,
        })
        .catch(() => {});

      const localResult = await this._executeLocalBridge({
        project: localProject,
        prompt,
        mode: resolvedLocalMode,
      });

      await this._reportJobComplete(jobId, {
        status: "completed",
        agentSessionId,
        sessionPatch: {
          issueId: issueContext?.id || event.issue?.id || null,
          issueIdentifier: issueContext?.identifier || event.issue?.identifier || null,
          projectKey: localProject.key,
          projectName: localProject.name,
          execution: "local",
          githubRepo: localProject.githubRepo || null,
          localBridgeUrl: localProject.localBridgeUrl,
          localCwd: localProject.localCwd || null,
          localSession: localProject.localSession || null,
          localMode: resolvedLocalMode,
          resolvedMode: resolvedLocalMode,
          ...(memoryBank ? { memoryBank } : {}),
          agyConversationId: localResult.conversationId || null,
          matchedBy: matchedEntry ? "defaultExecution:local+matched" : "defaultExecution:local",
          status: "complete",
          lastError: null,
        },
        linearActivity: {
          content: {
            type: "response",
            body: localResult.response || "✅ Local Mac agy execution completed.",
          },
        },
      });
      return;
    }

    const isRestrictedLocalRunner = Boolean(
      projectsConfig.defaultExecution === "local-cli" ||
        (Array.isArray(projectsConfig.allowedLocalRoots) &&
          projectsConfig.allowedLocalRoots.length > 0) ||
        !this.targets.includes("cloud")
    );

    if (execChoice.execution === "remote" && isRestrictedLocalRunner) {
      if (!matchedEntry) {
        const remoteChoices = projectsConfig.projects
          .filter((p) => p.allowRemote !== false && (p.remoteProject || p.githubRepo))
          .map((p) => `- \`${p.key}\` (${p.name || p.key})`)
          .join("\n");
        await this._reportJobComplete(jobId, {
          status: "completed",
          agentSessionId,
          sessionPatch: {
            issueId: issueContext?.id || event.issue?.id || null,
            issueIdentifier: issueContext?.identifier || event.issue?.identifier || null,
            execution: "remote",
            status: "awaiting_clarification",
            lastError: null,
          },
          linearActivity: {
            content: {
              type: "elicitation",
              body: [
                "Mac runner could not unambiguously match a project for cloud Remote Agent execution.",
                remoteChoices
                  ? `Please link an allowlisted Linear project or add one of these labels:\n${remoteChoices}`
                  : "No remote-eligible projects are configured on this Mac runner.",
              ].join("\n\n"),
            },
          },
        });
        return;
      }

      assertAllowedRemoteProject(matchedEntry, projectsConfig);

      if (
        matchedEntry.allowRemote === false ||
        (!matchedEntry.remoteProject && !matchedEntry.githubRepo)
      ) {
        await this._reportJobComplete(jobId, {
          status: "completed",
          agentSessionId,
          sessionPatch: {
            issueId: issueContext?.id || event.issue?.id || null,
            issueIdentifier: issueContext?.identifier || event.issue?.identifier || null,
            projectKey: matchedEntry.key,
            projectName: matchedEntry.name || matchedEntry.key,
            execution: "remote",
            status: "awaiting_clarification",
            lastError: null,
          },
          linearActivity: {
            content: {
              type: "elicitation",
              body: `❌ Project **${matchedEntry.name || matchedEntry.key}** is restricted to local Mac execution (\`allowRemote: false\`) and cannot run on Google Cloud Remote Agent. Remove \`exec:remote\` or \`[exec: remote]\` to run locally.`,
            },
          },
        });
        return;
      }
    }

    let effectiveProjectsConfig = projectsConfig;
    const provisionRes = await ensureProjectProvisioned({
      issueContext,
      projectsConfig: effectiveProjectsConfig,
      config: this.config,
      provisionFn: this.provisionProjectFn,
      logger: this.logger,
      sendThought: async (body) => {
        await this.linearProxy
          .createAgentActivity({
            agentSessionId,
            content: { type: "thought", body },
            ephemeral: true,
          })
          .catch(() => {});
      },
    });

    if (provisionRes.status === "elicit") {
      await this._reportJobComplete(jobId, {
        status: "completed",
        agentSessionId,
        sessionPatch: {
          issueId: issueContext?.id || event.issue?.id || null,
          issueIdentifier: issueContext?.identifier || event.issue?.identifier || null,
          status: "awaiting_clarification",
          lastError: null,
        },
        linearActivity: {
          content: {
            type: "elicitation",
            body: provisionRes.clarifyingQuestion,
          },
        },
      });
      return;
    }

    if (provisionRes.projectsConfig) {
      effectiveProjectsConfig = provisionRes.projectsConfig;
    }

    const decision = await this.routeIssueFn({
      issueContext,
      promptContext: [event.promptContext, event.comment?.body, event.promptBody]
        .filter(Boolean)
        .join("\n\n"),
      projectsConfig: effectiveProjectsConfig,
      routerConfig: this.config.router,
      agyBin: this.config.launcher.agyBin,
      disableG1Credits: Boolean(this.config.launcher?.disableG1Credits),
    });

    if (decision.action === "elicit") {
      await this._reportJobComplete(jobId, {
        status: "completed",
        agentSessionId,
        sessionPatch: {
          issueId: issueContext?.id || event.issue?.id || null,
          issueIdentifier: issueContext?.identifier || event.issue?.identifier || null,
          status: "awaiting_clarification",
          lastError: null,
        },
        linearActivity: {
          content: {
            type: "elicitation",
            body: decision.clarifyingQuestion,
          },
        },
      });
      return;
    }

    if (decision.project?.execution === "local") {
      const memoryBank = resolveMemoryBank(decision.project);
      const [workflow, memoryContext] = await Promise.all([
        this._loadWorkflowSafe(decision.project),
        this._prefetchMemorySafe({ bank: memoryBank, issueContext }),
      ]);
      const localFm = workflow?.frontmatter || {};
      const resolvedMode =
        (typeof localFm.mode === "string" && localFm.mode.trim()) ||
        decision.project?.mode ||
        "auto";
      const prompt = buildDispatchPrompt({
        issueContext,
        comment: event.promptBody
          ? { body: event.promptBody }
          : event.comment || null,
        promptContext: event.promptContext,
        guidance: event.guidance,
        creator: event.creator,
        project: decision.project,
        workflow,
        memoryBank,
        memoryContext,
        sessionCallback: null,
      });

      await this.linearProxy
        .createAgentActivity({
          agentSessionId,
          content: {
            type: "thought",
            body: `Routed to **${decision.project.name || decision.project.key}** (local Mac \`agy\`) — executing...`,
          },
          ephemeral: true,
        })
        .catch(() => {});

      const localResult = await this._executeLocalBridge({
        project: decision.project,
        prompt,
        mode: resolvedMode,
      });

      await this._reportJobComplete(jobId, {
        status: "completed",
        agentSessionId,
        sessionPatch: {
          issueId: issueContext?.id || event.issue?.id || null,
          issueIdentifier: issueContext?.identifier || event.issue?.identifier || null,
          projectKey: decision.project.key || "local",
          projectName: decision.project.name || decision.project.key || "Local Mac",
          execution: "local",
          githubRepo: decision.project.githubRepo || null,
          localBridgeUrl: decision.project.localBridgeUrl || null,
          localCwd: decision.project.localCwd || null,
          localSession: decision.project.localSession || null,
          localMode: resolvedMode,
          resolvedMode,
          ...(memoryBank ? { memoryBank } : {}),
          agyConversationId: localResult.conversationId || null,
          matchedBy: decision.matchedBy,
          status: "complete",
          lastError: null,
        },
        linearActivity: {
          content: {
            type: "response",
            body: localResult.response || "✅ Local Mac agy execution completed.",
          },
        },
      });
      return;
    }

    const remoteProject =
      decision.remoteProject ||
      decision.project?.remoteProject ||
      effectiveProjectsConfig.defaultRemoteProject;

    if (!remoteProject) {
      throw new Error(
        `No target Remote Project configured for matched route (${decision.project?.name || decision.project?.key || "unknown"})`
      );
    }

    const memoryBank = resolveMemoryBank(decision.project);
    const workflowPromise =
      decision.project?.key &&
      matchedEntry?.key &&
      decision.project.key === matchedEntry.key
        ? Promise.resolve(preloadedWorkflow)
        : this._loadWorkflowSafe(decision.project);
    const [workflow, memoryContext] = await Promise.all([
      workflowPromise,
      this._prefetchMemorySafe({ bank: memoryBank, issueContext }),
    ]);

    const fm = workflow?.frontmatter || {};
    const workflowPolicy = {};
    if (typeof fm.ciAutoFix === "boolean") workflowPolicy.ciAutoFix = fm.ciAutoFix;
    if (typeof fm.reviewAutoResume === "boolean") {
      workflowPolicy.reviewAutoResume = fm.reviewAutoResume;
    }
    if (Number.isFinite(Number(fm.maxCiFixRounds))) {
      workflowPolicy.maxCiFixRounds = Math.max(0, Number(fm.maxCiFixRounds));
    }
    if (Number.isFinite(Number(fm.maxReviewRounds))) {
      workflowPolicy.maxReviewRounds = Math.max(0, Number(fm.maxReviewRounds));
    }

    const suggestedBranchName = String(issueContext?.branchName || "").trim() || null;
    const prompt = buildDispatchPrompt({
      issueContext,
      comment: event.promptBody
        ? { body: event.promptBody }
        : event.comment || null,
      promptContext: event.promptContext,
      guidance: event.guidance,
      creator: event.creator,
      project: decision.project,
      workflow,
      memoryBank,
      memoryContext,
      sessionCallback,
      watcherMirrorsCompletion: false,
    });

    const resolvedMode =
      (typeof fm.mode === "string" && fm.mode.trim()) ||
      decision.project?.mode ||
      this.config.launcher.remoteMode;

    const modelChoice = resolveModelSelection({
      commentText: [event.promptBody, event.comment?.body, event.promptContext]
        .filter(Boolean)
        .join("\n\n"),
      issueTitle: issueContext?.title || "",
      issueDescription: issueContext?.description || "",
      issueLabels: issueContext?.labels || [],
      workflowFrontmatter: fm,
      project: decision.project,
      projectsConfig: effectiveProjectsConfig,
      launcherConfig: this.config.launcher,
      isResume: false,
    });

    const launchResult = await this.launcher.launchNew({
      remoteProject,
      mode: resolvedMode,
      ...(modelChoice.model ? { model: modelChoice.model } : {}),
      ...(modelChoice.effort ? { effort: modelChoice.effort } : {}),
      issueIdentifier: issueContext?.identifier || agentSessionId,
      prompt,
    });

    const convId = launchResult.conversationId || null;
    const initialExternalUrls = [ANTIGRAVITY_EXTERNAL_URL];
    const sessionPatch = {
      issueId: issueContext?.id || event.issue?.id || null,
      issueIdentifier: issueContext?.identifier || event.issue?.identifier || null,
      projectKey: decision.project?.key || "default",
      projectName: decision.project?.name || remoteProject,
      execution: "remote",
      remoteProject,
      githubRepo: decision.project?.githubRepo || null,
      resolvedMode,
      ...(modelChoice.model ? { resolvedModel: modelChoice.model } : {}),
      ...(modelChoice.effort ? { resolvedEffort: modelChoice.effort } : {}),
      ...(modelChoice.source ? { resolvedModelSource: modelChoice.source } : {}),
      resolvedLabelModel: labelSnapshot.model || "",
      resolvedLabelEffort: labelSnapshot.effort || "",
      ...(memoryBank ? { memoryBank } : {}),
      ...(Object.keys(workflowPolicy).length > 0 ? { workflowPolicy } : {}),
      ...(suggestedBranchName ? { suggestedBranchName } : {}),
      agyConversationId: convId,
      localProxyId: launchResult.localProxyId || null,
      aceUvmId: launchResult.aceUvmId || null,
      externalUrls: initialExternalUrls,
      matchedBy: decision.matchedBy,
      status: sessionCallback ? "active" : "dispatched",
      lastError: null,
    };

    const branchLine = suggestedBranchName ? `- Suggested branch: \`${suggestedBranchName}\`` : null;
    const standaloneLines = [
      `✅ Routed to **${decision.project?.name || remoteProject}** (matched by \`${decision.matchedBy}\`) and launched cloud Remote Agent:`,
      branchLine,
      convId
        ? `- Resume/attach: \`agy --remote-agent --conversation=${convId}\``
        : `- Launch log: \`${launchResult.logFile}\``,
    ].filter(Boolean);

    const completeResp = await this._reportJobComplete(jobId, {
      status: "completed",
      agentSessionId,
      sessionPatch,
      sessionUpdate: { externalUrls: initialExternalUrls },
      ...(sessionCallback
        ? {}
        : {
            linearActivity: {
              content: {
                type: "response",
                body: standaloneLines.join("\n"),
              },
            },
          }),
    });

    if (
      !completeResp?.sessionStopped &&
      !completeResp?.sessionAlreadyTerminal &&
      sessionCallback &&
      convId
    ) {
      this.sessionMirror.upsert(agentSessionId, sessionPatch);
      this.watcher.start({
        agentSessionId,
        conversationId: convId,
        issueIdentifier: sessionPatch.issueIdentifier || "",
      });
    }
  }

  _loadLocalBridgeConfig(project = {}) {
    let url =
      project.localBridgeUrl ||
      process.env.LOCAL_AGY_BRIDGE_URL ||
      "http://127.0.0.1:18765";
    let token = process.env.LOCAL_AGY_BRIDGE_TOKEN || "";
    const envCandidates = resolveDefaultLocalBridgeEnvPaths();
    const envPath = envCandidates.find((p) => fs.existsSync(p)) || envCandidates[0];
    if (!token && envPath && fs.existsSync(envPath)) {
      for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
        const t = line.trim();
        if (t.startsWith("AGY_BRIDGE_TOKEN=")) token = t.slice(17).trim();
        else if (t.startsWith("AGY_BRIDGE_URL=") && !project.localBridgeUrl) {
          url = t.slice(15).trim();
        }
      }
    }
    if (!token) {
      throw new Error(
        `Missing LOCAL_AGY_BRIDGE_TOKEN (set in .env, LOCAL_AGY_BRIDGE_ENV_FILE, or ${envPath})`
      );
    }
    return { url: url.replace(/\/+$/, ""), token };
  }

  _postJsonLongTimeout(urlStr, headers, bodyStr, timeoutMs) {
    return new Promise((resolve, reject) => {
      const target = new URL(urlStr);
      const lib = target.protocol === "https:" ? https : http;
      const req = lib.request(
        target,
        {
          method: "POST",
          headers: {
            ...headers,
            "Content-Length": Buffer.byteLength(bodyStr, "utf8"),
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            resolve({
              ok: res.statusCode >= 200 && res.statusCode < 300,
              status: res.statusCode || 0,
              text: async () => text,
            });
          });
          res.on("error", reject);
        }
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Local agy bridge timed out after ${Math.round(timeoutMs / 1000)}s`));
      });
      req.on("error", reject);
      req.write(bodyStr);
      req.end();
    });
  }

  async _executeLocalBridge({ project = {}, prompt, conversationId = null, mode = "auto" }) {
    const { url, token } = this._loadLocalBridgeConfig(project);
    const timeoutSec = resolveLocalTimeoutSec(project, null, 3600);
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    };
    const bodyStr = JSON.stringify({
      task: prompt,
      cwd: project.localCwd || undefined,
      session: conversationId ? undefined : project.localSession || undefined,
      conversationId: conversationId || undefined,
      mode,
      wait: true,
      timeoutSec,
    });
    const httpTimeoutMs = ((timeoutSec > 0 ? timeoutSec : 86400) + 120) * 1000;
    // Avoid Node/undici's 300s default headersTimeout for long-running local `agy` tasks.
    const res =
      this._isDefaultFetch
        ? await this._postJsonLongTimeout(`${url}/run`, headers, bodyStr, httpTimeoutMs)
        : await this.fetchImpl(`${url}/run`, {
            method: "POST",
            headers,
            body: bodyStr,
          });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`Local agy bridge invalid JSON (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `Local agy bridge HTTP ${res.status}`);
    }
    return data;
  }

  async _executeLocalCli({
    project = {},
    projectsConfig = null,
    prompt,
    conversationId = null,
    mode = "accept-edits",
    model = "",
    effort = "",
    agentSessionId = "",
  }) {
    const validatedCwd = assertAllowedLocalCwd(
      project.localCwd || project.localPath || projectsConfig?.defaultLocalCwd,
      projectsConfig
    );
    const agyBin = this.config?.launcher?.agyBin || "agy";
    const timeoutSec = resolveLocalTimeoutSec(project, projectsConfig, 3600);
    const args = ["-p", prompt, "--output-format", "json", "--disable-slash-commands"];
    if (mode) {
      args.push("--mode", mode);
    }
    if (model) {
      args.push("--model", model);
    }
    if (shouldPassEffortFlag(model, effort)) {
      args.push("--effort", effort);
    }
    if (conversationId) {
      args.push("--conversation", conversationId);
    }
    if (this.config?.launcher?.disableG1Credits) {
      args.push("--settings", '{"useG1Credits":false}');
    }
    args.push("--print-timeout", `${timeoutSec}s`);

    return new Promise((resolve, reject) => {
      const child = this.spawnImpl(agyBin, args, {
        cwd: validatedCwd,
        detached: true,
        env: {
          ...process.env,
          AGY_CLI_DISABLE_AUTO_UPDATE: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timer = null;
      let killTimer = null;
      let handle = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (agentSessionId && this.activeLocalJobs.get(agentSessionId) === handle) {
          this.activeLocalJobs.delete(agentSessionId);
        }
      };
      const killLocalGroup = (signal) => {
        const pid = Number(child?.pid);
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(-pid, signal);
            return;
          } catch {
            // Fall back to direct child signaling when process group already exited or on mocks
          }
        }
        try {
          child.kill?.(signal);
        } catch {}
      };
      const terminateProcessTree = () => {
        killLocalGroup("SIGTERM");
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            killLocalGroup("SIGKILL");
          }
        }, 3_000);
        killTimer.unref?.();
      };
      handle = {
        cancel(reason = "Session stopped by user") {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          terminateProcessTree();
          const err = new Error(reason);
          err.code = "LOCAL_STOPPED";
          reject(err);
        },
      };
      if (agentSessionId) {
        if (this.sessionMirror.get(agentSessionId)?.status === "stopped") {
          handle.cancel("Session already stopped");
          return;
        }
        this.activeLocalJobs.set(agentSessionId, handle);
      }
      if (timeoutSec > 0) {
        timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            cleanup();
            terminateProcessTree();
            reject(new Error(`Local agy CLI timed out after ${timeoutSec}s`));
          }
        }, (timeoutSec + 30) * 1000);
        timer.unref?.();
      }

      child.stdout?.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err);
        }
      });
      child.on("close", (code) => {
        if (settled) {
          cleanup();
          return;
        }
        settled = true;
        cleanup();
        const parsed = parseAgyJsonOutput(stdout);
        if (code !== 0 && !parsed) {
          reject(
            new Error(
              `Local agy CLI exited with code ${code}: ${(stderr || stdout).trim().slice(0, 300)}`
            )
          );
          return;
        }
        if (parsed && parsed.status && String(parsed.status).toUpperCase() !== "SUCCESS") {
          reject(
            new Error(
              parsed.error ||
                parsed.response ||
                `Local agy CLI finished with status ${parsed.status}`
            )
          );
          return;
        }
        resolve({
          cwd: validatedCwd,
          conversationId: parsed?.conversation_id || parsed?.conversationId || conversationId || null,
          response:
            typeof parsed?.response === "string"
              ? parsed.response.trim()
              : stdout.trim(),
        });
      });
    });
  }

  async _handleGitHubFeedbackJob(jobId, agentSessionId, payload, existing) {
    if (existing?.execution === "local" || existing?.execution === "local-cli") {
      await this._reportJobComplete(jobId, {
        status: "completed",
        agentSessionId,
      });
      return;
    }

    if (!existing?.agyConversationId) {
      await this._reportJobComplete(jobId, {
        status: "failed",
        agentSessionId,
        lastError: "Missing agyConversationId on session for GitHub feedback resume",
      });
      return;
    }

    const { ghEvent, sessionCallback = null } = payload;
    const branchName =
      ghEvent?.branch || existing.prBranch || existing.suggestedBranchName || "";
    const prompt = buildGitHubFeedbackPrompt({
      issueIdentifier: existing.issueIdentifier,
      branchName,
      feedback: ghEvent,
      memoryBank: existing.memoryBank || "",
      sessionCallback,
      watcherMirrorsCompletion: false,
    });
    const { promptAnchor, promptTail } = extractPromptAnchors(prompt);

    this.watcher.stop(agentSessionId);
    const feedbackModel = resolveModelSelection({
      launcherConfig: this.config.launcher,
      existingSession: existing,
      isResume: true,
    });
    const launchResult = await this.launcher.resume({
      conversationId: existing.agyConversationId,
      mode: existing.resolvedMode || this.config.launcher.remoteMode,
      ...(feedbackModel.model ? { model: feedbackModel.model } : {}),
      ...(feedbackModel.effort ? { effort: feedbackModel.effort } : {}),
      issueIdentifier: existing.issueIdentifier || agentSessionId,
      prompt,
    });

    const convId = launchResult.conversationId || existing.agyConversationId;
    const sessionPatch = {
      agyConversationId: convId,
      ...(launchResult.aceUvmId ? { aceUvmId: launchResult.aceUvmId } : {}),
      ...(branchName ? { prBranch: branchName } : {}),
      status: sessionCallback ? "active" : "resumed",
      lastError: null,
    };

    const completeResp = await this._reportJobComplete(jobId, {
      status: "completed",
      agentSessionId,
      sessionPatch,
    });

    if (
      !completeResp?.sessionStopped &&
      !completeResp?.sessionAlreadyTerminal &&
      sessionCallback &&
      convId
    ) {
      this.sessionMirror.upsert(agentSessionId, { ...existing, ...sessionPatch });
      this.watcher.start({
        agentSessionId,
        conversationId: convId,
        issueIdentifier: existing.issueIdentifier || "",
        isResume: true,
        previousTextHash: existing.lastMirroredTextHash || "",
        promptAnchor,
        promptTail,
      });
    }
  }

  async _reportJobComplete(jobId, body) {
    const res = await this.fetchImpl(
      `${this.edgeBaseUrl}/api/runner/jobs/${encodeURIComponent(jobId)}/complete`,
      {
        method: "POST",
        headers: this._headers(),
        body: JSON.stringify({ runnerId: this.runnerId, ...body }),
      }
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Failed completing job ${jobId} (${res.status}): ${txt}`);
    }
    return res.json();
  }

  _computeNextPollDelay(claimedCount = 0) {
    const now = this.nowFn();
    const activeWatchers = this._activeWatcherCount();

    if (claimedCount > 0) {
      this._lastJobAt = now;
      this._idleSince = null;
      if (this.activeJobs.size < this._maxConcurrentJobs()) {
        return 250;
      }
      return this.activePollIntervalMs;
    }

    if (this.activeJobs.size > 0 || activeWatchers > 0) {
      this._idleSince = null;
      return this.activePollIntervalMs;
    }

    if (this._idleSince === null || now < this._idleSince) {
      this._idleSince = now;
    }

    const idleDurationMs = now - this._idleSince;
    if (idleDurationMs >= this.deepIdleAfterMs) {
      return this.deepIdlePollIntervalMs;
    }
    if (idleDurationMs >= this.idleAfterMs) {
      return this.idlePollIntervalMs;
    }
    if (
      this._lastJobAt !== null &&
      now >= this._lastJobAt &&
      now - this._lastJobAt < this.idleAfterMs
    ) {
      return this.activePollIntervalMs;
    }
    return this.pollIntervalMs;
  }

  start() {
    if (this.running) {
      return;
    }
    this.running = true;
    let consecutiveErrors = 0;

    const loop = async () => {
      if (!this.running) return;
      let delay = this.pollIntervalMs;
      try {
        const count = await this.pollOnce({ waitForJobs: false });
        consecutiveErrors = 0;
        delay = this._computeNextPollDelay(count);
      } catch (err) {
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) {
          this._needsHydration = true;
        }
        delay = Math.min(30_000, this.pollIntervalMs * 2 ** Math.min(4, consecutiveErrors));
        this.logger.warn?.(`[runner] Poll warning (retry in ${delay}ms): ${err.message}`);
      }
      if (this.running) {
        this._timer = setTimeout(loop, delay);
      }
    };

    loop();
  }

  stop() {
    this.running = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this.watcher.stopAll();
    for (const handle of this.activeLocalJobs.values()) {
      handle.cancel("Runner shutting down");
    }
    this.activeLocalJobs.clear();
  }
}

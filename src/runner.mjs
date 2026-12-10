import { spawn } from "node:child_process";
import os from "node:os";
import { ensureProjectProvisioned } from "./auto-provision.mjs";
import { getProjectsConfig } from "./config.mjs";
import {
  EdgeLinearProxy,
  makeTimeoutSignal,
  RunnerSessionMirror,
} from "./edge-proxy.mjs";
import { resolveThreadRootCommentId } from "./issue-comments.mjs";
import {
  buildDispatchPrompt,
  buildFollowUpPrompt,
  buildGitHubFeedbackPrompt,
  RemoteAgentLauncher,
} from "./launcher.mjs";
import {
  assertAllowedLocalCwd,
  assertAllowedRemoteProject,
  executeLocalBridge,
  executeLocalCli,
  extractLocalPrMetadata,
  loadLocalBridgeConfig,
  postJsonLongTimeout,
  resolveDefaultLocalBridgeEnvPaths,
  resolveLocalTimeoutSec,
} from "./local-executor.mjs";
import { HindsightMemoryClient, resolveMemoryBank } from "./memory.mjs";
import {
  parseModelDirective,
  resolveExecutionSelection,
  resolveModelSelection,
} from "./model-selection.mjs";
import { matchProjectDeterministically, routeIssue } from "./router.mjs";
import {
  isLocalExecutionMode,
  isStoppedStatus,
  SESSION_STATUS,
} from "./session-state.mjs";
import { extractPromptAnchors, RemoteStreamWatcher } from "./watcher.mjs";
import { WorkflowLoader } from "./workflow.mjs";

export {
  assertAllowedLocalCwd,
  assertAllowedRemoteProject,
  EdgeLinearProxy,
  resolveDefaultLocalBridgeEnvPaths,
  resolveLocalTimeoutSec,
};

function sleepRunner(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
 * Zero-port outbound Runner that polls jobs from the Cloudflare Edge Gateway and
 * executes either cloud Remote Agents (`agy --remote-agent`) or local Mac CLI (`agy -p`).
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
    this.runnerId = config.edge?.runnerId || `${os.hostname()}-${process.pid}`;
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
    this._stopped = false;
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

  _getActiveWatcherSessionIds() {
    const ids = new Set();
    if (this.watcher?.active instanceof Map) {
      for (const sid of this.watcher.active.keys()) {
        ids.add(sid);
      }
    } else {
      for (const s of this.sessionMirror.list()) {
        if (s.status === SESSION_STATUS.ACTIVE && !isLocalExecutionMode(s.execution)) {
          ids.add(s.linearSessionId);
        }
      }
    }
    return Array.from(ids);
  }

  _getActiveLocalSessionIds() {
    return Array.from(this.activeLocalJobs.keys());
  }

  // Alias preserved for any internal callers/tests inspecting watcher session IDs.
  _getActiveWatchedSessionIds() {
    return this._getActiveWatcherSessionIds();
  }

  _hydrateActiveSessions(activeSessions) {
    if (!Array.isArray(activeSessions) || activeSessions.length === 0) {
      return 0;
    }
    let hydrated = 0;
    for (const sess of activeSessions) {
      const sid = String(sess?.linearSessionId || "").trim();
      const convId = String(sess?.agyConversationId || "").trim();
      if (!sid || !convId || isLocalExecutionMode(sess?.execution)) {
        continue;
      }
      if (this.watcher?.active instanceof Map && this.watcher.active.has(sid)) {
        continue;
      }
      const existing = this.sessionMirror.get(sid);
      if (isStoppedStatus(existing?.status)) {
        continue;
      }
      this.sessionMirror.upsert(sid, {
        ...sess,
        status: SESSION_STATUS.ACTIVE,
      });
      const isResumeTurn = Boolean(
        sess.lastMirroredTextHash ||
          sess.lastPromptAnchor ||
          Number(sess.turnSeq || 0) > 1 ||
          sess.completionSource
      );
      this.watcher.start({
        agentSessionId: sid,
        conversationId: convId,
        issueIdentifier: sess.issueIdentifier || "",
        isResume: isResumeTurn,
        previousTextHash: sess.lastMirroredTextHash || "",
        ...(sess.lastPromptAnchor ? { promptAnchor: sess.lastPromptAnchor } : {}),
        ...(sess.lastPromptTail ? { promptTail: sess.lastPromptTail } : {}),
      });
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
        `[runner] WORKFLOW.md load failed for project=${project.key || project.name || "unknown"}: ${err.message}`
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
    const activeWatcherSessionIds = this._getActiveWatcherSessionIds();
    const activeLocalSessionIds = this._getActiveLocalSessionIds();

    const maxConcurrent = this._maxConcurrentJobs();
    const availableSlots = Math.max(0, maxConcurrent - this.activeJobs.size);
    const activeJobIds = Array.from(this.activeJobs.keys());
    const requestHydration = Boolean(
      this._needsHydration && this.config.watcher?.enabled !== false
    );

    const pollSignal = makeTimeoutSignal(20_000);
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
        activeSessionIds: activeWatcherSessionIds,
        activeWatcherSessionIds,
        activeLocalSessionIds,
        ...(requestHydration
          ? {
              hydrateActiveSessions: true,
              watcherMaxConcurrent: Number(this.config.watcher?.maxConcurrent || 4),
              watcherMaxDurationSec: Number(this.config.watcher?.maxDurationSec || 7_200),
            }
          : {}),
      }),
      ...(pollSignal ? { signal: pollSignal } : {}),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Runner poll failed (${res.status}): ${txt}`);
    }

    const data = await res.json();
    if (this._stopped) {
      return 0;
    }
    if (requestHydration) {
      this._needsHydration = false;
      if (Array.isArray(data.activeSessions) && data.activeSessions.length > 0) {
        const count = this._hydrateActiveSessions(data.activeSessions);
        if (count > 0) {
          this.logger.log?.(`[runner] Hydrated ${count} active watcher(s) from Edge D1`);
        }
      }
    }

    // Stop remote watchers whose Edge session finished or stopped (never cancels activeLocalJobs).
    for (const stopId of Array.isArray(data.stopWatcherSessionIds)
      ? data.stopWatcherSessionIds
      : []) {
      if (!this.activeLocalJobs.has(stopId)) {
        this.sessionMirror.upsert(stopId, { status: SESSION_STATUS.COMPLETE });
      }
      this.watcher.stop(stopId);
    }

    // Cancel in-flight local jobs ONLY when Edge explicitly confirms user-initiated `stopped`.
    for (const stopLocalId of Array.isArray(data.stopLocalSessionIds)
      ? data.stopLocalSessionIds
      : []) {
      this.sessionMirror.upsert(stopLocalId, { status: SESSION_STATUS.STOPPED });
      this.watcher.stop(stopLocalId);
      const activeLocal = this.activeLocalJobs.get(stopLocalId);
      if (activeLocal) {
        activeLocal.cancel("Session stopped on Edge");
      }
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
        !isLocalExecutionMode(session?.execution) &&
        (payload?.preserveActiveOnFailure === true || session?.status === SESSION_STATUS.ACTIVE)
    );
    try {
      if (kind === "stop_session") {
        await this._handleStopJob(jobId, agentSessionId, payload);
        return;
      }

      if (isStoppedStatus(session?.status)) {
        await this._reportJobComplete(jobId, {
          status: "completed",
          agentSessionId,
        });
        return;
      }

      if (agentSessionId && session && !isStoppedStatus(session.status)) {
        this.sessionMirror.upsert(agentSessionId, session);
      } else if (agentSessionId && isStoppedStatus(this.sessionMirror.get(agentSessionId)?.status)) {
        this.sessionMirror.upsert(agentSessionId, { status: SESSION_STATUS.QUEUED });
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
      if (err?.code === "RUNNER_SHUTTING_DOWN") {
        this.logger.info?.(
          `[runner] Job ${jobId} (${kind}) interrupted by shutdown for session=${agentSessionId}; leaving lease to expire for retry`
        );
        return;
      }
      if (err?.code === "REPORT_COMPLETE_FAILED") {
        this.logger.error?.(
          `[runner] Job ${jobId} (${kind}) succeeded locally/remotely but final Edge report failed for session=${agentSessionId}: ${err.message}`
        );
        return;
      }
      if (
        err?.code === "LOCAL_STOPPED" ||
        isStoppedStatus(this.sessionMirror.get(agentSessionId)?.status)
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
          sessionPatch: { status: SESSION_STATUS.ACTIVE, lastError: err.message },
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
          !isStoppedStatus(this.sessionMirror.get(agentSessionId)?.status) &&
          payload?.sessionCallback &&
          session?.agyConversationId
        ) {
          this.sessionMirror.upsert(agentSessionId, {
            ...session,
            status: SESSION_STATUS.ACTIVE,
            lastError: err.message,
          });
          const isResumeTurn = Boolean(
            session.lastMirroredTextHash ||
              session.lastPromptAnchor ||
              Number(session.turnSeq || 0) > 1
          );
          this.watcher.start({
            agentSessionId,
            conversationId: session.agyConversationId,
            issueIdentifier: session.issueIdentifier || payload?.issueContext?.identifier || "",
            isResume: isResumeTurn,
            previousTextHash: session.lastMirroredTextHash || "",
            ...(session.lastPromptAnchor ? { promptAnchor: session.lastPromptAnchor } : {}),
            ...(session.lastPromptTail ? { promptTail: session.lastPromptTail } : {}),
          });
        }
        return;
      }
      await this._reportJobComplete(jobId, {
        status: "failed",
        agentSessionId,
        lastError: err.message,
        sessionPatch: { status: SESSION_STATUS.ERROR, lastError: err.message },
        linearActivity: {
          content: {
            type: "error",
            body: `❌ Runner failed to execute job: ${err.message}`,
          },
        },
      }).catch((reportErr) => {
        this.logger.error?.(`[runner] Failed reporting job failure: ${reportErr.message}`);
      });
    }
  }

  async _handleStopJob(jobId, agentSessionId, payload) {
    this.sessionMirror.upsert(agentSessionId, { status: SESSION_STATUS.STOPPED });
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
    const threadRootCommentId =
      resolveThreadRootCommentId(event?.comment) || existing?.threadRootCommentId || null;

    if (isFollowUp && existing?.execution === "local") {
      const issueIdentifier = existing.issueIdentifier || issueContext?.identifier || "";
      const comment = event.promptBody ? { body: event.promptBody } : event.comment || null;
      const prompt = buildFollowUpPrompt({
        issueIdentifier,
        branchName: existing.suggestedBranchName || "",
        comment,
        promptContext: event.promptContext,
        issueContext,
        threadRootCommentId,
        guidance: event.guidance,
        sessionCallback: null,
      });

      const matchedProject =
        projectsConfig.projects.find((p) => p.key === existing.projectKey) || null;
      const localResult = await this._executeLocalBridge({
        project: {
          ...(matchedProject || {}),
          localBridgeUrl: existing.localBridgeUrl || matchedProject?.localBridgeUrl,
          localCwd: existing.localCwd || matchedProject?.localCwd,
          localSession: existing.localSession || matchedProject?.localSession,
        },
        projectsConfig,
        prompt,
        conversationId: existing.agyConversationId,
        mode: existing.localMode || "auto",
        agentSessionId,
      });

      const convId = localResult.conversationId || existing.agyConversationId;
      const prMeta = extractLocalPrMetadata(localResult.response, existing?.externalUrls);
      await this._reportJobComplete(jobId, {
        status: "completed",
        agentSessionId,
        sessionPatch: {
          execution: "local",
          agyConversationId: convId,
          ...(prMeta ? prMeta : {}),
          status: SESSION_STATUS.COMPLETE,
          lastError: null,
        },
        ...(prMeta?.externalUrls ? { sessionUpdate: { externalUrls: prMeta.externalUrls } } : {}),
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
      const comment = event.promptBody ? { body: event.promptBody } : event.comment || null;
      const prompt = buildFollowUpPrompt({
        issueIdentifier,
        branchName: existing.suggestedBranchName || "",
        comment,
        promptContext: event.promptContext,
        issueContext,
        threadRootCommentId,
        guidance: event.guidance,
        sessionCallback: null,
      });

      const modelChoice = resolveModelSelection({
        commentText: comment?.body || "",
        issueLabels: issueContext?.labels ? issueContext.labels : undefined,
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
      const prMeta = extractLocalPrMetadata(localResult.response, existing?.externalUrls);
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
          ...(prMeta ? prMeta : {}),
          status: SESSION_STATUS.COMPLETE,
          lastError: null,
        },
        ...(prMeta?.externalUrls ? { sessionUpdate: { externalUrls: prMeta.externalUrls } } : {}),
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
      const comment = event.promptBody ? { body: event.promptBody } : event.comment || null;
      const prompt = buildFollowUpPrompt({
        issueIdentifier,
        branchName: existing.suggestedBranchName || "",
        comment,
        promptContext: event.promptContext,
        issueContext,
        threadRootCommentId,
        guidance: event.guidance,
        sessionCallback,
        watcherMirrorsCompletion: false,
      });
      const { promptAnchor, promptTail } = extractPromptAnchors(prompt);

      const modelChoice = resolveModelSelection({
        commentText: comment?.body || "",
        issueLabels: issueContext?.labels ? issueContext.labels : undefined,
        project: matchedProject,
        projectsConfig,
        launcherConfig: this.config.launcher,
        existingSession: existing,
        isResume: true,
      });

      if (isStoppedStatus(this.sessionMirror.get(agentSessionId)?.status)) {
        await this._reportJobComplete(jobId, { status: "completed", agentSessionId });
        return;
      }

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
        lastPromptAnchor: promptAnchor,
        lastPromptTail: promptTail,
        status: sessionCallback ? SESSION_STATUS.ACTIVE : SESSION_STATUS.RESUMED,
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
        completeResp?.sessionStopped ||
        isStoppedStatus(this.sessionMirror.get(agentSessionId)?.status)
      ) {
        if (convId && typeof this.launcher.cancel === "function") {
          await this.launcher
            .cancel({ conversationId: convId, issueIdentifier: issueIdentifier || agentSessionId })
            .catch(() => {});
        }
        return;
      }

      if (!completeResp?.sessionAlreadyTerminal && sessionCallback && convId) {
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
    const currentCommentText = [event.promptBody, event.comment?.body].filter(Boolean).join("\n\n");
    const execChoice = resolveExecutionSelection({
      commentText: currentCommentText,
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
            status: SESSION_STATUS.AWAITING_CLARIFICATION,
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
        commentText: currentCommentText,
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
        comment: event.promptBody ? { body: event.promptBody } : event.comment || null,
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

      const prMeta = extractLocalPrMetadata(localResult.response, existing?.externalUrls);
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
          ...(prMeta ? prMeta : {}),
          status: SESSION_STATUS.COMPLETE,
          lastError: null,
        },
        ...(prMeta?.externalUrls ? { sessionUpdate: { externalUrls: prMeta.externalUrls } } : {}),
        linearActivity: {
          content: {
            type: "response",
            body: localResult.response || "✅ Mac local `agy` execution completed.",
          },
        },
      });
      return;
    }

    // Dedicated local-agent mode or project-level execution=local: bypass cloud routing.
    if (execChoice.execution === "local") {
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
        localTimeoutSec: matchedEntry?.localTimeoutSec,
        mode: matchedEntry?.mode || projectsConfig.defaultMode || "auto",
      };
      const memoryBank = matchedEntry ? resolveMemoryBank(matchedEntry) : "";
      const [workflow, memoryContext] = await Promise.all([
        matchedEntry ? Promise.resolve(preloadedWorkflow) : this._loadWorkflowSafe(localProject),
        this._prefetchMemorySafe({ bank: memoryBank, issueContext }),
      ]);
      const localFm = workflow?.frontmatter || {};
      const resolvedLocalMode =
        (typeof localFm.mode === "string" && localFm.mode.trim()) || localProject.mode || "auto";

      const prompt = buildDispatchPrompt({
        issueContext,
        comment: event.promptBody ? { body: event.promptBody } : event.comment || null,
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
        projectsConfig,
        prompt,
        mode: resolvedLocalMode,
        agentSessionId,
      });

      const prMeta = extractLocalPrMetadata(localResult.response, existing?.externalUrls);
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
          matchedBy: matched?.matchedBy || "local-default",
          ...(prMeta ? prMeta : {}),
          status: SESSION_STATUS.COMPLETE,
          lastError: null,
        },
        ...(prMeta?.externalUrls ? { sessionUpdate: { externalUrls: prMeta.externalUrls } } : {}),
        linearActivity: {
          content: {
            type: "response",
            body: localResult.response || "✅ Local Mac agy execution completed.",
          },
        },
      });
      return;
    }

    // Mac runner hybrid mode: when a local-default Mac runner is explicitly asked to run
    // `exec:remote`, enforce strict allowlist & company-repo isolation before touching Cloud ACE.
    if (projectsConfig.defaultExecution === "local-cli" && execChoice.execution === "remote") {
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
            status: SESSION_STATUS.AWAITING_CLARIFICATION,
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
            status: SESSION_STATUS.AWAITING_CLARIFICATION,
            lastError: null,
          },
          linearActivity: {
            content: {
              type: "elicitation",
              body: `❌ Project **${matchedEntry.name || matchedEntry.key}** is restricted to local Mac execution (\`allowRemote: false\`) and cannot run on Google Cloud Remote Agent. Remove \`exec:remote\` or \`--remote\` / \`--exec remote\` to run locally.`,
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
          status: SESSION_STATUS.AWAITING_CLARIFICATION,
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
          status: SESSION_STATUS.AWAITING_CLARIFICATION,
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

    if (decision.project?.execution === "local" && execChoice.execution !== "remote") {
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
        comment: event.promptBody ? { body: event.promptBody } : event.comment || null,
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
        projectsConfig: effectiveProjectsConfig,
        prompt,
        mode: resolvedMode,
        agentSessionId,
      });

      const prMeta = extractLocalPrMetadata(localResult.response, existing?.externalUrls);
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
          ...(prMeta ? prMeta : {}),
          status: SESSION_STATUS.COMPLETE,
          lastError: null,
        },
        ...(prMeta?.externalUrls ? { sessionUpdate: { externalUrls: prMeta.externalUrls } } : {}),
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
    if (typeof fm.maxCiFixRounds === "number" && Number.isFinite(fm.maxCiFixRounds)) {
      workflowPolicy.maxCiFixRounds = Math.max(0, fm.maxCiFixRounds);
    }
    if (typeof fm.maxReviewRounds === "number" && Number.isFinite(fm.maxReviewRounds)) {
      workflowPolicy.maxReviewRounds = Math.max(0, fm.maxReviewRounds);
    }

    const suggestedBranchName = String(issueContext?.branchName || "").trim() || null;
    const prompt = buildDispatchPrompt({
      issueContext,
      comment: event.promptBody ? { body: event.promptBody } : event.comment || null,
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
      commentText: currentCommentText,
      issueTitle: issueContext?.title || "",
      issueDescription: issueContext?.description || "",
      issueLabels: issueContext?.labels || [],
      workflowFrontmatter: fm,
      project: decision.project,
      projectsConfig: effectiveProjectsConfig,
      launcherConfig: this.config.launcher,
      isResume: false,
    });

    if (isStoppedStatus(this.sessionMirror.get(agentSessionId)?.status)) {
      await this._reportJobComplete(jobId, { status: "completed", agentSessionId });
      return;
    }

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
    const { promptTail: turn1PromptTail } = extractPromptAnchors(prompt);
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
      lastPromptAnchor: "",
      lastPromptTail: turn1PromptTail,
      status: sessionCallback ? SESSION_STATUS.ACTIVE : "dispatched",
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
      completeResp?.sessionStopped ||
      isStoppedStatus(this.sessionMirror.get(agentSessionId)?.status)
    ) {
      if (convId && typeof this.launcher.cancel === "function") {
        await this.launcher
          .cancel({
            conversationId: convId,
            issueIdentifier: sessionPatch.issueIdentifier || agentSessionId,
          })
          .catch(() => {});
      }
      return;
    }

    if (!completeResp?.sessionAlreadyTerminal && sessionCallback && convId) {
      this.sessionMirror.upsert(agentSessionId, sessionPatch);
      this.watcher.start({
        agentSessionId,
        conversationId: convId,
        issueIdentifier: sessionPatch.issueIdentifier || "",
        promptTail: turn1PromptTail,
      });
    }
  }

  _loadLocalBridgeConfig(project = {}) {
    return loadLocalBridgeConfig(project);
  }

  _postJsonLongTimeout(urlStr, headers, bodyStr, timeoutMs, onCancelRegister = null) {
    return postJsonLongTimeout(urlStr, headers, bodyStr, timeoutMs, onCancelRegister);
  }

  async _executeLocalBridge({
    project = {},
    projectsConfig = null,
    prompt,
    conversationId = null,
    mode = "auto",
    agentSessionId = "",
  }) {
    return executeLocalBridge({
      project,
      projectsConfig,
      prompt,
      conversationId,
      mode,
      agentSessionId,
      sessionMirror: this.sessionMirror,
      activeLocalJobs: this.activeLocalJobs,
      isDefaultFetch: this._isDefaultFetch,
      fetchImpl: this.fetchImpl,
    });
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
    return executeLocalCli({
      project,
      projectsConfig,
      prompt,
      conversationId,
      mode,
      model,
      effort,
      agentSessionId,
      config: this.config,
      spawnImpl: this.spawnImpl,
      sessionMirror: this.sessionMirror,
      activeLocalJobs: this.activeLocalJobs,
      nowFn: this.nowFn,
      onConversationId: (convId) => {
        if (agentSessionId && convId) {
          this.sessionMirror.upsert(agentSessionId, { agyConversationId: convId });
        }
      },
      onProgressActivity: agentSessionId
        ? (content) =>
            this.linearProxy.createAgentActivity({
              agentSessionId,
              content,
            })
        : null,
    });
  }

  async _handleGitHubFeedbackJob(jobId, agentSessionId, payload, existing) {
    if (isLocalExecutionMode(existing?.execution)) {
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

    if (isStoppedStatus(this.sessionMirror.get(agentSessionId)?.status)) {
      await this._reportJobComplete(jobId, { status: "completed", agentSessionId });
      return;
    }

    const { ghEvent, sessionCallback = null } = payload;
    const branchName = ghEvent?.branch || existing.prBranch || existing.suggestedBranchName || "";
    const prompt = buildGitHubFeedbackPrompt({
      issueIdentifier: existing.issueIdentifier,
      branchName,
      feedback: ghEvent,
      memoryBank: existing.memoryBank || "",
      sessionCallback,
      watcherMirrorsCompletion: false,
    });
    const { promptAnchor, promptTail } = extractPromptAnchors(prompt);

    const modelChoice = resolveModelSelection({
      existingSession: existing,
      launcherConfig: this.config.launcher,
      isResume: true,
    });

    this.watcher.stop(agentSessionId);
    const launchResult = await this.launcher.resume({
      conversationId: existing.agyConversationId,
      mode: existing.resolvedMode || this.config.launcher.remoteMode,
      ...(modelChoice.model ? { model: modelChoice.model } : {}),
      ...(modelChoice.effort ? { effort: modelChoice.effort } : {}),
      issueIdentifier: existing.issueIdentifier || agentSessionId,
      prompt,
    });

    const convId = launchResult.conversationId || existing.agyConversationId;
    const sessionPatch = {
      agyConversationId: convId,
      ...(launchResult.aceUvmId ? { aceUvmId: launchResult.aceUvmId } : {}),
      ...(branchName ? { prBranch: branchName } : {}),
      lastPromptAnchor: promptAnchor,
      lastPromptTail: promptTail,
      status: sessionCallback ? SESSION_STATUS.ACTIVE : SESSION_STATUS.RESUMED,
      lastError: null,
    };

    const completeResp = await this._reportJobComplete(jobId, {
      status: "completed",
      agentSessionId,
      sessionPatch,
    });

    if (
      completeResp?.sessionStopped ||
      isStoppedStatus(this.sessionMirror.get(agentSessionId)?.status)
    ) {
      if (convId && typeof this.launcher.cancel === "function") {
        await this.launcher
          .cancel({
            conversationId: convId,
            issueIdentifier: existing.issueIdentifier || agentSessionId,
          })
          .catch(() => {});
      }
      return;
    }

    if (!completeResp?.sessionAlreadyTerminal && sessionCallback && convId) {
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
    const maxAttempts = 3;
    let lastErr = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const signal = makeTimeoutSignal(30_000);
        const res = await this.fetchImpl(
          `${this.edgeBaseUrl}/api/runner/jobs/${encodeURIComponent(jobId)}/complete`,
          {
            method: "POST",
            headers: this._headers(),
            body: JSON.stringify({ runnerId: this.runnerId, ...body }),
            ...(signal ? { signal } : {}),
          }
        );
        if (res.ok) {
          return res.json();
        }
        const txt = await res.text().catch(() => "");
        const err = new Error(`Failed completing job ${jobId} (${res.status}): ${txt}`);
        err.code = "REPORT_COMPLETE_FAILED";
        err.status = res.status;
        if ((res.status === 429 || res.status >= 500) && attempt + 1 < maxAttempts) {
          lastErr = err;
          await sleepRunner(300 * 2 ** attempt);
          continue;
        }
        throw err;
      } catch (err) {
        if (err && !err.code) {
          err.code = "REPORT_COMPLETE_FAILED";
        }
        lastErr = err;
        if (
          attempt + 1 < maxAttempts &&
          (!err?.status || err.status === 429 || err.status >= 500)
        ) {
          await sleepRunner(300 * 2 ** attempt);
          continue;
        }
        throw err;
      }
    }
    throw (
      lastErr ||
      Object.assign(new Error(`Failed completing job ${jobId}`), {
        code: "REPORT_COMPLETE_FAILED",
      })
    );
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

  start({ skipImmediatePoll = false, initialClaimedCount = 0 } = {}) {
    if (this.running) {
      return;
    }
    this._stopped = false;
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

    if (skipImmediatePoll) {
      const firstDelay = this._computeNextPollDelay(initialClaimedCount);
      this._timer = setTimeout(loop, firstDelay);
    } else {
      loop();
    }
  }

  stop() {
    this._stopped = true;
    this.running = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this.watcher.stopAll();
    this.launcher?.stopAll?.();
    for (const handle of this.activeLocalJobs.values()) {
      handle.cancel("Runner shutting down", { code: "RUNNER_SHUTTING_DOWN" });
    }
    this.activeLocalJobs.clear();
  }
}

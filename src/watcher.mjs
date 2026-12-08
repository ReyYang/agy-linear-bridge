import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { extractPullRequestUrls, mergeExternalUrls } from "./github-webhook.mjs";
import { SESSION_STATUS } from "./session-state.mjs";

const BEARER_TOKEN_RE =
  /(Authorization\s*:\s*Bearer\s+)[^\s"'`,;)]+|(\bBearer\s+)[A-Za-z0-9._-]{8,}/gi;
const SIGNED_URL_SIG_RE = /([?&](?:signature|token|access_token)=)[^&\s"'<>)}]+/gi;
const SENSITIVE_ANCHOR_RE =
  /(authorization\s*:\s*bearer|\/api\/sessions\/|callback\s*token|callback\s*url)/i;
const DEFAULT_WATCHER_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 60_000];
const DEFAULT_IDLE_RESPONSE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

function sleepWatcher(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeTextHash(text) {
  const normalized = String(text || "").trim();
  if (!normalized) {
    return "";
  }
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

function redactSecrets(text) {
  return String(text || "")
    .replace(BEARER_TOKEN_RE, (_full, g1, g2) => `${g1 || g2 || ""}[redacted]`)
    .replace(SIGNED_URL_SIG_RE, "$1[redacted]");
}

/**
 * Extract safe non-secret first/last anchor lines from a user follow-up prompt so the
 * watcher can confirm that a resumed turn actually rendered before emitting idle text.
 */
export function extractPromptAnchors(rawPromptText) {
  const safeLines = String(rawPromptText || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length >= 1 && !SENSITIVE_ANCHOR_RE.test(line));
  if (safeLines.length === 0) {
    return { promptAnchor: "", promptTail: "" };
  }
  const preferredAnchor =
    safeLines.find((line) => line.length >= 6) ||
    safeLines.find((line) => line.length >= 3) ||
    safeLines[0];
  // Cap at 36 chars (~72 CJK display columns) so TUI line-wrapping never splits the anchor.
  const promptAnchor = preferredAnchor.slice(0, 36).trim();
  const lastLine = safeLines[safeLines.length - 1];
  const promptTail = safeLines.length > 1 ? lastLine.slice(0, 36).trim() : "";
  return { promptAnchor, promptTail };
}

/**
 * Watches active remote Antigravity conversations in read-only mode and forwards
 * live status thoughts, tool actions, PR links, keepalives, and verbatim idle
 * completion responses to Linear.
 */
export class RemoteStreamWatcher {
  constructor({
    config,
    linearClient,
    sessionStore,
    spawnImpl = spawn,
    logger = console,
    nowFn = () => Date.now(),
  }) {
    this.config = config;
    this.linearClient = linearClient;
    this.sessionStore = sessionStore;
    this.spawnImpl = spawnImpl;
    this.logger = logger;
    this.nowFn = nowFn;
    this.active = new Map();
    this.retryTimers = new Map();
  }

  activeCount() {
    return this.active.size;
  }

  _isSessionActive(agentSessionId) {
    return this.sessionStore?.get(agentSessionId)?.status === SESSION_STATUS.ACTIVE;
  }

  _watcherSettings() {
    const w = this.config?.watcher || {};
    return {
      enabled: w.enabled !== false,
      statusThrottleMs: Number.isFinite(w.statusThrottleMs) ? w.statusThrottleMs : 12_000,
      actionThrottleMs: Number.isFinite(w.actionThrottleMs) ? w.actionThrottleMs : 15_000,
      keepaliveMs: Number.isFinite(w.keepaliveMs) ? w.keepaliveMs : 900_000,
      idleGraceMs: Number.isFinite(w.idleGraceMs) ? Math.max(1_000, w.idleGraceMs) : 10_000,
      maxConcurrent: Math.max(1, Number(w.maxConcurrent || 4)),
      maxDurationSec: Math.max(60, Number(w.maxDurationSec || 7_200)),
      readyTimeoutSec: Math.max(15, Number(w.readyTimeoutSec || 90)),
      maxRetries: Number.isFinite(w.maxRetries) ? Math.max(0, Number(w.maxRetries)) : 5,
      retryDelaysMs: Array.isArray(w.retryDelaysMs)
        ? w.retryDelaysMs
        : DEFAULT_WATCHER_RETRY_DELAYS_MS,
      idleResponseRetryDelaysMs: Array.isArray(w.idleResponseRetryDelaysMs)
        ? w.idleResponseRetryDelaysMs
        : DEFAULT_IDLE_RESPONSE_RETRY_DELAYS_MS,
    };
  }

  _clearRetryTimer(agentSessionId) {
    const t = this.retryTimers.get(agentSessionId);
    if (t) {
      clearTimeout(t);
      this.retryTimers.delete(agentSessionId);
    }
  }

  start({
    agentSessionId,
    conversationId,
    issueIdentifier = "",
    isResume = false,
    previousTextHash = "",
    promptAnchor = "",
    promptTail = "",
    _retryAttempt = 0,
    _preservedSeenActions = null,
    _preservedLastStatusText = "",
  }) {
    const settings = this._watcherSettings();
    if (!settings.enabled || !agentSessionId || !conversationId) {
      return false;
    }

    this._clearRetryTimer(agentSessionId);
    if (this.active.has(agentSessionId)) {
      this.stop(agentSessionId);
    }

    if (this.active.size >= settings.maxConcurrent) {
      this.logger.warn?.(
        `[watcher] Capacity reached (${this.active.size}/${settings.maxConcurrent}); skipping watch for session=${agentSessionId}`
      );
      return false;
    }

    const pythonBin = this.config?.launcher?.pythonBin || "python3";
    const agyBin = this.config?.launcher?.agyBin || "agy";
    const watchScript = this.config?.paths?.watchScript;
    const cwd = this.config?.rootDir || process.cwd();
    if (!watchScript) {
      this.logger.warn?.("[watcher] Missing watchScript path; skipping watch");
      return false;
    }

    const existing = this.sessionStore?.get?.(agentSessionId) || null;
    const resolvedPrevHash =
      (typeof previousTextHash === "string" && previousTextHash.trim()) ||
      (typeof existing?.lastMirroredTextHash === "string"
        ? existing.lastMirroredTextHash.trim()
        : "");
    const idleConfirmSec = Math.max(1, Math.round(settings.idleGraceMs / 1000));

    const args = [
      watchScript,
      "--agy-bin",
      agyBin,
      "--conversation",
      conversationId,
      "--cwd",
      cwd,
      "--ready-timeout",
      String(settings.readyTimeoutSec),
      "--max-seconds",
      String(settings.maxDurationSec),
      "--idle-confirm-seconds",
      String(idleConfirmSec),
    ];
    if (isResume) {
      args.push("--resume");
    }
    if (resolvedPrevHash) {
      args.push("--previous-text-hash", resolvedPrevHash);
    }
    const cleanAnchor =
      typeof promptAnchor === "string" && !SENSITIVE_ANCHOR_RE.test(promptAnchor)
        ? promptAnchor.replace(/\s+/g, " ").trim().slice(0, 120)
        : "";
    const cleanTail =
      typeof promptTail === "string" && !SENSITIVE_ANCHOR_RE.test(promptTail)
        ? promptTail.replace(/\s+/g, " ").trim().slice(0, 120)
        : "";
    if (cleanAnchor) {
      args.push("--prompt-anchor", cleanAnchor);
    }
    if (cleanTail) {
      args.push("--prompt-tail", cleanTail);
    }

    const child = this.spawnImpl(pythonBin, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    const entry = {
      agentSessionId,
      conversationId,
      issueIdentifier,
      isResume: Boolean(isResume),
      previousTextHash: resolvedPrevHash,
      promptAnchor: cleanAnchor,
      promptTail: cleanTail,
      retryAttempt: _retryAttempt,
      attached: false,
      child,
      lastStatusText: _preservedLastStatusText || "",
      lastStatusAt: 0,
      lastActionAt: 0,
      lastAnyActivityAt: this.nowFn(),
      seenActions: _preservedSeenActions ? new Set(_preservedSeenActions) : new Set(),
      pendingActions: [],
      actionTimer: null,
      keepaliveTimer: null,
      killTimer: null,
      eventChain: Promise.resolve(),
      stopped: false,
      completing: false,
      terminalReason: null,
    };

    const enqueueEvent = (msg) => {
      entry.eventChain = entry.eventChain
        .then(() => this.handleWatcherEvent(agentSessionId, msg))
        .catch((err) => {
          this.logger.warn?.(
            `[watcher] Event handler error session=${agentSessionId}: ${err?.message || err}`
          );
        });
    };

    entry.keepaliveTimer = setInterval(() => {
      this._checkKeepalive(agentSessionId);
    }, 60_000);
    entry.keepaliveTimer.unref?.();

    this.active.set(agentSessionId, entry);

    let stdoutBuf = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    child.stdout?.on("data", (chunk) => {
      stdoutBuf += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          enqueueEvent(msg);
        } catch (err) {
          this.logger.warn?.(
            `[watcher] Non-JSON line session=${agentSessionId}: ${err.message}`
          );
        }
      }
    });

    child.stderr?.on("data", (chunk) => {
      const text = (typeof chunk === "string" ? chunk : stderrDecoder.write(chunk)).trim();
      if (text) {
        this.logger.warn?.(`[watcher:${agentSessionId}] stderr: ${text}`);
      }
    });

    child.on?.("error", (err) => {
      this.logger.warn?.(
        `[watcher] Spawn/child error session=${agentSessionId} conv=${conversationId}: ${err.message}`
      );
      if (entry.stopped) {
        return;
      }
      entry.terminalReason = "error";
      this._cleanupEntry(agentSessionId, entry);
      this._maybeScheduleRetry(entry, `spawn error: ${err.message}`);
    });

    child.on?.("close", (code, signal) => {
      if (entry.killTimer) {
        clearTimeout(entry.killTimer);
        entry.killTimer = null;
      }
      if (entry.stopped) {
        return;
      }
      stdoutBuf += stdoutDecoder.end();
      if (stdoutBuf.trim()) {
        try {
          const msg = JSON.parse(stdoutBuf.trim());
          enqueueEvent(msg);
        } catch {
          // Ignore trailing partial line
        }
        stdoutBuf = "";
      }
      entry.eventChain = entry.eventChain.finally(() => {
        if (entry.stopped) {
          return;
        }
        this.logger.log?.(
          `[watcher] Process exited session=${agentSessionId} conv=${conversationId} code=${code} signal=${signal || "-"}`
        );
        this._cleanupEntry(agentSessionId, entry);
        if (!entry.completing && entry.terminalReason !== "timeout") {
          const reason = entry.terminalReason || `exit code=${code} signal=${signal || "-"}`;
          this._maybeScheduleRetry(entry, reason);
        }
      });
    });

    this.logger.log?.(
      `[watcher] Started session=${agentSessionId} issue=${issueIdentifier || "-"} conv=${conversationId}${
        _retryAttempt > 0 ? ` (retry ${_retryAttempt}/${settings.maxRetries})` : ""
      }`
    );
    return true;
  }

  _maybeScheduleRetry(entry, reason) {
    const settings = this._watcherSettings();
    const sid = entry.agentSessionId;
    if (
      !settings.enabled ||
      settings.maxRetries <= 0 ||
      entry.retryAttempt >= settings.maxRetries ||
      !this._isSessionActive(sid) ||
      this.active.has(sid)
    ) {
      return false;
    }
    const nextAttempt = entry.retryAttempt + 1;
    const delays = settings.retryDelaysMs;
    const delayMs = Number(
      delays[Math.min(delays.length - 1, nextAttempt - 1)] ?? 15_000
    );
    this.logger.warn?.(
      `[watcher] Scheduling reconnect ${nextAttempt}/${settings.maxRetries} for session=${sid} in ${delayMs}ms (${reason})`
    );
    this._clearRetryTimer(sid);
    const timer = setTimeout(() => {
      this.retryTimers.delete(sid);
      if (!this._isSessionActive(sid) || this.active.has(sid)) {
        return;
      }
      this.start({
        agentSessionId: sid,
        conversationId: entry.conversationId,
        issueIdentifier: entry.issueIdentifier,
        isResume: entry.isResume,
        previousTextHash: entry.previousTextHash,
        promptAnchor: entry.promptAnchor,
        promptTail: entry.promptTail,
        _retryAttempt: nextAttempt,
        _preservedSeenActions: entry.seenActions,
        _preservedLastStatusText: entry.lastStatusText,
      });
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.retryTimers.set(sid, timer);
    return true;
  }

  async handleWatcherEvent(agentSessionId, msg) {
    const entry = this.active.get(agentSessionId);
    if (!entry || entry.stopped || !msg || typeof msg !== "object") {
      return;
    }

    const settings = this._watcherSettings();
    const now = this.nowFn();
    const event = msg.event;

    if (event === "attached") {
      entry.attached = true;
      entry.retryAttempt = 0;
      this.logger.log?.(
        `[watcher] Attached session=${agentSessionId} conv=${entry.conversationId} running=${Boolean(msg.running)}`
      );
      return;
    }

    if (event === "status") {
      const text = typeof msg.text === "string" ? redactSecrets(msg.text).trim() : "";
      if (!text || entry.completing || !this._isSessionActive(agentSessionId)) {
        return;
      }
      if (text === entry.lastStatusText) {
        return;
      }
      if (now - entry.lastStatusAt < settings.statusThrottleMs) {
        return;
      }
      entry.lastStatusText = text;
      entry.lastStatusAt = now;
      entry.lastAnyActivityAt = now;
      await this._safeSendActivity({
        agentSessionId,
        content: {
          type: "thought",
          body: `🔄 ${text}`,
        },
        ephemeral: true,
      });
      return;
    }

    if (event === "action") {
      if (entry.completing || !this._isSessionActive(agentSessionId)) {
        return;
      }
      const action = typeof msg.action === "string" ? msg.action.trim() : "";
      const parameter =
        typeof msg.parameter === "string" ? redactSecrets(msg.parameter).trim() : "";
      if (!action || !parameter) {
        return;
      }
      await this._syncPrUrlsFromText(agentSessionId, parameter);
      if (entry.stopped || entry.completing || !this._isSessionActive(agentSessionId)) {
        return;
      }
      const key = `${action}\0${parameter}`;
      if (entry.seenActions.has(key)) {
        return;
      }
      entry.seenActions.add(key);
      entry.pendingActions.push({ action, parameter });

      if (entry.actionTimer) {
        return;
      }
      const elapsed = now - entry.lastActionAt;
      if (elapsed >= settings.actionThrottleMs) {
        await this._flushPendingActions(agentSessionId);
      } else {
        const waitMs = Math.max(0, settings.actionThrottleMs - elapsed);
        entry.actionTimer = setTimeout(() => {
          entry.actionTimer = null;
          this._flushPendingActions(agentSessionId).catch((err) => {
            this.logger.warn?.(`[watcher] Action flush error: ${err.message}`);
          });
        }, waitMs);
        entry.actionTimer.unref?.();
      }
      return;
    }

    if (event === "idle") {
      if (entry.completing || !this._isSessionActive(agentSessionId)) {
        return;
      }
      const finalText =
        typeof msg.finalText === "string" ? redactSecrets(msg.finalText).trim() : "";
      if (!finalText) {
        return;
      }
      entry.completing = true;
      if (entry.actionTimer) {
        clearTimeout(entry.actionTimer);
        entry.actionTimer = null;
      }
      entry.pendingActions.length = 0;

      const resolvedHash =
        (typeof msg.finalTextHash === "string" && msg.finalTextHash.trim()) ||
        computeTextHash(finalText);

      try {
        await this._syncPrUrlsFromText(agentSessionId, finalText);
        if (!this._isSessionActive(agentSessionId)) {
          return;
        }
        const retryDelays = settings.idleResponseRetryDelaysMs;
        let sent = false;
        for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
          if (entry.stopped || !this._isSessionActive(agentSessionId)) {
            break;
          }
          const result = await this._sendActivityDetailed({
            agentSessionId,
            content: {
              type: "response",
              body: finalText,
            },
            ephemeral: false,
          });
          if (result.ok) {
            sent = true;
            break;
          }
          if (result.stopped || result.terminal) {
            break;
          }
          if (attempt < retryDelays.length) {
            await sleepWatcher(Math.max(0, Number(retryDelays[attempt]) || 1_000));
          }
        }
        if (sent) {
          this.sessionStore?.upsert?.(agentSessionId, {
            status: "complete",
            lastActivityType: "response",
            completionSource: "watcher",
            ...(resolvedHash ? { lastMirroredTextHash: resolvedHash } : {}),
          });
        }
      } finally {
        this.stop(agentSessionId);
      }
      return;
    }

    if (event === "error") {
      const errText = String(msg.error || "unknown");
      this.logger.warn?.(
        `[watcher] Error event session=${agentSessionId}: ${errText}`
      );
      const isPermanentAuthOrMissing = /not signed in|conversation not found/i.test(errText);
      entry.terminalReason = isPermanentAuthOrMissing ? "timeout" : `error: ${errText}`;
      const snapshotEntry = entry;
      this.stop(agentSessionId);
      if (!isPermanentAuthOrMissing) {
        this._maybeScheduleRetry(snapshotEntry, errText);
      }
      return;
    }

    if (event === "eof") {
      this.logger.warn?.(
        `[watcher] Stream EOF session=${agentSessionId} exitCode=${msg.exitCode ?? "-"}`
      );
      entry.terminalReason = `eof (exit=${msg.exitCode ?? "-"})`;
      const snapshotEntry = entry;
      this.stop(agentSessionId);
      this._maybeScheduleRetry(snapshotEntry, entry.terminalReason);
      return;
    }

    if (event === "timeout") {
      this.logger.warn?.(`[watcher] Max watch duration reached session=${agentSessionId}`);
      entry.terminalReason = "timeout";
      this.stop(agentSessionId);
      return;
    }

    if (event === "diagnostic") {
      const footer = JSON.stringify(String(msg.footerPreview || "").slice(0, 120));
      const contentTail = JSON.stringify(String(msg.contentTailPreview || "").slice(0, 120));
      this.logger.warn?.(
        `[watcher] Diagnostic session=${agentSessionId} conv=${entry.conversationId} elapsed=${msg.elapsedSeconds}s running=${Boolean(msg.isRunning)} idle=${Boolean(msg.isIdle)} sawRunning=${Boolean(msg.sawRunning)} textLen=${Number(msg.finalTextLen || 0)} shortcuts=${Boolean(msg.hasShortcuts)} promptBox=${Boolean(msg.hasPromptBox)} footer=${footer} contentTail=${contentTail}`
      );
    }
  }

  async _flushPendingActions(agentSessionId) {
    const entry = this.active.get(agentSessionId);
    if (!entry || entry.stopped || entry.completing || entry.pendingActions.length === 0) {
      return;
    }
    if (!this._isSessionActive(agentSessionId)) {
      entry.pendingActions.length = 0;
      this.stop(agentSessionId);
      return;
    }
    const items = entry.pendingActions.splice(0, entry.pendingActions.length);
    const last = items[items.length - 1];
    const parameter =
      items.length === 1
        ? last.parameter
        : `${last.parameter} (${items.length} cloud steps: ${items
            .map((i) => `${i.action} ${i.parameter}`)
            .join(" · ")
            .slice(0, 260)})`;

    const now = this.nowFn();
    entry.lastActionAt = now;
    entry.lastAnyActivityAt = now;
    await this._safeSendActivity({
      agentSessionId,
      content: {
        type: "action",
        action: last.action,
        parameter: parameter.slice(0, 320),
      },
    });
  }

  _checkKeepalive(agentSessionId) {
    const entry = this.active.get(agentSessionId);
    if (!entry || entry.stopped) {
      return;
    }
    if (!this._isSessionActive(agentSessionId)) {
      this.stop(agentSessionId);
      return;
    }
    const settings = this._watcherSettings();
    const now = this.nowFn();
    if (now - entry.lastAnyActivityAt >= settings.keepaliveMs) {
      entry.lastAnyActivityAt = now;
      this._safeSendActivity({
        agentSessionId,
        content: {
          type: "thought",
          body: "🔄 Cloud session is still running in the background...",
        },
        ephemeral: true,
      }).catch((err) => {
        this.logger.warn?.(`[watcher] Keepalive failed session=${agentSessionId}: ${err.message}`);
      });
    }
  }

  noteExternalActivity(agentSessionId) {
    const entry = this.active.get(agentSessionId);
    if (entry && !entry.stopped) {
      entry.lastAnyActivityAt = this.nowFn();
    }
  }

  stop(agentSessionId) {
    this._clearRetryTimer(agentSessionId);
    const entry = this.active.get(agentSessionId);
    if (!entry) {
      return;
    }
    entry.stopped = true;
    this._cleanupEntry(agentSessionId, entry);
    const child = entry.child;
    if (child && child.exitCode === null && child.signalCode === null && !child.killed) {
      try {
        child.kill("SIGTERM");
        entry.killTimer = setTimeout(() => {
          entry.killTimer = null;
          try {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
          } catch {
            // Ignore kill failure
          }
        }, 6_000);
        entry.killTimer.unref?.();
      } catch {
        // Ignore kill error
      }
    }
  }

  _cleanupEntry(agentSessionId, existingEntry = null) {
    const entry = existingEntry || this.active.get(agentSessionId);
    if (!entry) {
      return;
    }
    if (entry.actionTimer) clearTimeout(entry.actionTimer);
    if (entry.keepaliveTimer) clearInterval(entry.keepaliveTimer);
    entry.actionTimer = null;
    entry.keepaliveTimer = null;
    if (this.active.get(agentSessionId) === entry) {
      this.active.delete(agentSessionId);
    }
  }

  stopAll() {
    for (const id of Array.from(this.retryTimers.keys())) {
      this._clearRetryTimer(id);
    }
    for (const id of Array.from(this.active.keys())) {
      this.stop(id);
    }
  }

  restoreActiveSessions() {
    const settings = this._watcherSettings();
    if (!settings.enabled || !this.sessionStore?.list) {
      return 0;
    }
    const now = this.nowFn();
    const maxAgeMs = settings.maxDurationSec * 1000;
    let started = 0;
    for (const session of this.sessionStore.list()) {
      if (session?.status !== "active" || !session?.agyConversationId || !session?.linearSessionId) {
        continue;
      }
      const updatedMs = Date.parse(session.updatedAt || session.createdAt || "");
      if (Number.isFinite(updatedMs) && now - updatedMs > maxAgeMs) {
        continue;
      }
      if (
        this.start({
          agentSessionId: session.linearSessionId,
          conversationId: session.agyConversationId,
          issueIdentifier: session.issueIdentifier || "",
          isResume: Boolean(
            session.lastMirroredTextHash ||
              session.lastPromptAnchor ||
              Number(session.turnSeq || 0) > 1
          ),
          previousTextHash: session.lastMirroredTextHash || "",
          promptAnchor: session.lastPromptAnchor || "",
          promptTail: session.lastPromptTail || "",
        })
      ) {
        started += 1;
      }
    }
    return started;
  }

  async _syncPrUrlsFromText(agentSessionId, text) {
    const refs = extractPullRequestUrls(text);
    if (!refs.length) {
      return false;
    }

    const existing = this.sessionStore?.get?.(agentSessionId) || null;
    const baseUrls =
      Array.isArray(existing?.externalUrls) && existing.externalUrls.length > 0
        ? existing.externalUrls
        : existing?.agyConversationId
          ? [{ label: "Antigravity Remote", url: "https://antigravity.google.com" }]
          : [];
    const existingSet = new Set(baseUrls.map((u) => String(u?.url || "").toLowerCase()));
    const hasNewUrl = refs.some((r) => !existingSet.has(r.url.toLowerCase()));
    const latest = refs[refs.length - 1];
    if (!hasNewUrl && existing?.prUrl === latest.url) {
      return false;
    }

    const additions = refs.map((r) => ({
      label: `PR #${r.prNumber}`,
      url: r.url,
    }));
    const externalUrls = mergeExternalUrls(baseUrls, additions);

    this.sessionStore?.upsert?.(agentSessionId, {
      prUrl: latest.url,
      prRepo: latest.repo,
      prNumber: latest.prNumber,
      externalUrls,
    });

    if (typeof this.linearClient?.updateAgentSession === "function") {
      try {
        await this.linearClient.updateAgentSession({
          id: agentSessionId,
          externalUrls,
        });
      } catch (err) {
        this.logger.warn?.(
          `[watcher] Failed to attach PR externalUrls for ${agentSessionId}: ${err.message}`
        );
      }
    }
    return true;
  }

  async _sendActivityDetailed(args) {
    try {
      const out = await this.linearClient.createAgentActivity(args);
      if (out && (out.stopped || out.terminal)) {
        this.stop(args.agentSessionId);
        return {
          ok: false,
          stopped: Boolean(out.stopped),
          terminal: Boolean(out.terminal),
        };
      }
      if (out && (out.ok === false || out.success === false)) {
        return { ok: false, stopped: false, terminal: false };
      }
      return { ok: true, stopped: false, terminal: false };
    } catch (err) {
      this.logger.warn?.(
        `[watcher] Failed to create agent activity for ${args.agentSessionId}: ${err.message}`
      );
      return { ok: false, stopped: false, terminal: false };
    }
  }

  async _safeSendActivity(args) {
    const res = await this._sendActivityDetailed(args);
    return res.ok;
  }
}

import { createHash } from "node:crypto";
import { SESSION_STATUS } from "./session-state.mjs";

export function makeTimeoutSignal(ms) {
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(ms)
    : undefined;
}

/**
 * Lightweight in-memory session mirror so `RemoteStreamWatcher` operates identically on the Runner.
 */
export class RunnerSessionMirror {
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
 * Proxies Runner & Watcher Linear updates through the Cloudflare Edge Worker
 * so outbound Runners never need Linear OAuth tokens on disk.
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
    const signal = makeTimeoutSignal(25_000);
    const res = await this.fetchImpl(
      `${this.edgeBaseUrl}/api/runner/sessions/${encodeURIComponent(agentSessionId)}/activity`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.runnerSecret}`,
        },
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {}),
      }
    );
    if (res.status === 409) {
      let errData = null;
      try {
        errData = await res.json();
      } catch {
        errData = null;
      }
      if (!errData || typeof errData !== "object") {
        return { ok: false };
      }
      const nextStatus = errData.terminal
        ? errData.status || SESSION_STATUS.COMPLETE
        : SESSION_STATUS.STOPPED;
      this.sessionMirror?.upsert(agentSessionId, { status: nextStatus });
      return {
        ok: false,
        stopped: Boolean(errData.stopped || !errData.terminal),
        terminal: Boolean(errData.terminal),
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
            status: SESSION_STATUS.COMPLETE,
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

import crypto from "node:crypto";
import { createSessionCallbackToken, sanitizeOutgoingMentions } from "../webhook.mjs";
import { DEFAULT_CLAUDE_ROUTINE_BETA } from "./claude-routine.mjs";

export const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const ANTIGRAVITY_EXTERNAL_URL = {
  label: "Antigravity Remote",
  url: "https://antigravity.google.com",
};

export function escapeHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function htmlResponse(status, html) {
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function logInfo(message, fields = {}) {
  console.log(JSON.stringify({ message, ...fields }));
}

export function logError(message, fields = {}) {
  console.error(JSON.stringify({ message, ...fields }));
}

export async function readBoundedBytes(request, maxBytes = MAX_BODY_BYTES) {
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > maxBytes) {
    const err = new Error("Request body too large");
    err.statusCode = 413;
    throw err;
  }
  const ab = await request.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    const err = new Error("Request body too large");
    err.statusCode = 413;
    throw err;
  }
  return Buffer.from(ab);
}

/**
 * Constant-time bearer secret check using fixed-size SHA-256 digests.
 */
export function verifyBearerSecret(authHeader, expectedSecret) {
  const secret = String(expectedSecret || "").trim();
  if (!secret) {
    return false;
  }
  const match = String(authHeader || "").match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return false;
  }
  const provided = match[1].trim();
  if (!provided) {
    return false;
  }
  const providedHash = crypto.createHash("sha256").update(provided, "utf8").digest();
  const expectedHash = crypto.createHash("sha256").update(secret, "utf8").digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

export function resolvePublicBaseUrl(env, requestUrl) {
  const configured = String(env.PUBLIC_BASE_URL || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/(?:oauth\/callback|webhooks\/linear)$/i, "");
  if (configured) {
    return configured;
  }
  return `${requestUrl.protocol}//${requestUrl.host}`;
}

export function parsePmWebhookRoutes(raw) {
  if (!raw) return [];
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (r) => r && typeof r === "object" && String(r.url || "").trim() && String(r.secret || "").trim()
      )
      .map((r) => ({
        name: String(r.name || "").trim() || null,
        repos: (Array.isArray(r.repos) ? r.repos : r.repo ? [r.repo] : [])
          .map((s) => String(s || "").trim().toLowerCase())
          .filter(Boolean),
        projectKeys: (Array.isArray(r.projectKeys)
          ? r.projectKeys
          : r.projectKey
            ? [r.projectKey]
            : []
        )
          .map((s) => String(s || "").trim().toLowerCase())
          .filter(Boolean),
        url: String(r.url).trim(),
        secret: String(r.secret).trim(),
      }));
  } catch {
    return [];
  }
}

export function resolveEnvConfig(env) {
  const rawMaxRounds = env.GITHUB_MAX_CI_FIX_ROUNDS;
  const maxCiFixRounds =
    rawMaxRounds !== undefined && rawMaxRounds !== ""
      ? Math.max(0, Number(rawMaxRounds) || 0)
      : 3;
  const rawMaxReviewRounds = env.GITHUB_MAX_REVIEW_ROUNDS;
  const maxReviewRounds =
    rawMaxReviewRounds !== undefined && rawMaxReviewRounds !== ""
      ? Math.max(0, Number(rawMaxReviewRounds) || 0)
      : 3;

  const parseScopes = (raw) =>
    String(raw || "read,write,app:assignable,app:mentionable")
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

  const authMode =
    env.LINEAR_AUTH_MODE === "client_credentials" ? "client_credentials" : "oauth";

  return {
    linear: {
      clientId: String(env.LINEAR_CLIENT_ID || "").trim(),
      clientSecret: String(env.LINEAR_CLIENT_SECRET || "").trim(),
      webhookSecret: String(env.LINEAR_WEBHOOK_SECRET || "").trim(),
      oauthScopes: parseScopes(env.LINEAR_OAUTH_SCOPES),
      authMode,
      webhookMaxAgeMs: 300_000,
    },
    macLinear: {
      clientId: String(env.MAC_LINEAR_CLIENT_ID || "").trim(),
      clientSecret: String(env.MAC_LINEAR_CLIENT_SECRET || "").trim(),
      webhookSecret: String(env.MAC_LINEAR_WEBHOOK_SECRET || "").trim(),
      oauthScopes: parseScopes(env.MAC_LINEAR_OAUTH_SCOPES || env.LINEAR_OAUTH_SCOPES),
      authMode,
      webhookMaxAgeMs: 300_000,
    },
    claudeLinear: {
      clientId: String(env.CLAUDE_LINEAR_CLIENT_ID || "").trim(),
      clientSecret: String(env.CLAUDE_LINEAR_CLIENT_SECRET || "").trim(),
      webhookSecret: String(env.CLAUDE_LINEAR_WEBHOOK_SECRET || "").trim(),
      oauthScopes: parseScopes(env.CLAUDE_LINEAR_OAUTH_SCOPES || env.LINEAR_OAUTH_SCOPES),
      authMode,
      webhookMaxAgeMs: 300_000,
    },
    claudeRoutine: {
      fireUrl: String(env.CLAUDE_ROUTINE_FIRE_URL || "").trim(),
      routineId: String(env.CLAUDE_ROUTINE_ID || "").trim(),
      token: String(env.CLAUDE_ROUTINE_TOKEN || "").trim(),
      betaHeader:
        String(env.CLAUDE_ROUTINE_BETA_HEADER || "").trim() || DEFAULT_CLAUDE_ROUTINE_BETA,
      apiBaseUrl: String(env.ANTHROPIC_API_BASE_URL || "").trim(),
    },
    linearWorkflow: {
      autoUpdateState:
        String(env.LINEAR_AUTO_UPDATE_STATE ?? "true").trim().toLowerCase() !== "false",
      startState: String(env.LINEAR_START_STATE || "In Progress").trim() || "In Progress",
      completeState: String(env.LINEAR_COMPLETE_STATE || "In Review").trim() || "In Review",
      mergedState: String(env.LINEAR_MERGED_STATE || "Done").trim() || "Done",
    },
    knownAppUserIds: String(env.LINEAR_KNOWN_APP_USER_IDS || "")
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean),
    github: {
      webhookSecret: String(env.GITHUB_WEBHOOK_SECRET || "").trim(),
      ciAutoFix: String(env.GITHUB_CI_AUTO_FIX || "true").toLowerCase() !== "false",
      reviewAutoResume:
        String(env.GITHUB_REVIEW_AUTO_RESUME || "true").toLowerCase() !== "false",
      maxCiFixRounds,
      maxReviewRounds,
      ignoredActors: String(env.GITHUB_IGNORED_ACTORS || "")
        .split(/[,\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
      allowedBotActors: String(env.GITHUB_ALLOWED_BOT_ACTORS || "")
        .split(/[,\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    },
    runnerSecret: String(env.RUNNER_SHARED_SECRET || "").trim(),
    pmWebhook: {
      url: String(env.PM_WEBHOOK_URL || "").trim(),
      secret: String(env.PM_WEBHOOK_SECRET || "").trim(),
      routes: parsePmWebhookRoutes(env.PM_WEBHOOK_ROUTES),
    },
  };
}

export function resolvePmWebhookTarget(pmWebhook, event = {}) {
  const routes = Array.isArray(pmWebhook?.routes) ? pmWebhook.routes : [];
  const repo = String(event?.githubRepo || event?.repo || "").trim().toLowerCase();
  const projectKey = String(event?.projectKey || "").trim().toLowerCase();

  for (const route of routes) {
    const repoHit = Boolean(repo && route.repos.includes(repo));
    const keyHit = Boolean(projectKey && route.projectKeys.includes(projectKey));
    if (repoHit || keyHit) {
      return { url: route.url, secret: route.secret, routeName: route.name || "route" };
    }
  }

  const url = String(pmWebhook?.url || "").trim();
  const secret = String(pmWebhook?.secret || "").trim();
  if (!url || !secret) return null;
  return { url, secret, routeName: "default" };
}

export function buildSessionCallback(publicBaseUrl, secret, agentSessionId, turnSeq = null) {
  if (!publicBaseUrl || !secret || !agentSessionId) {
    return null;
  }
  return {
    agentSessionId,
    callbackUrl: `${publicBaseUrl}/api/sessions/${encodeURIComponent(agentSessionId)}/activity`,
    callbackToken: createSessionCallbackToken({ agentSessionId, secret, turnSeq }),
    ...(Number.isInteger(turnSeq) && turnSeq > 0 ? { turnSeq } : {}),
  };
}

export function sanitizeActivityContent(content) {
  if (!content || typeof content !== "object") {
    return content;
  }
  if (typeof content.body !== "string") {
    return content;
  }
  return {
    ...content,
    body: sanitizeOutgoingMentions(content.body),
  };
}

export function resolveDefaultExternalUrl(session) {
  if (session?.claudeSessionUrl) {
    return { label: "Claude Code Cloud", url: session.claudeSessionUrl };
  }
  if (session?.claudeSessionId) {
    return { label: "Claude Code Cloud", url: `https://claude.ai/code/${session.claudeSessionId}` };
  }
  if (session?.agyConversationId) {
    return ANTIGRAVITY_EXTERNAL_URL;
  }
  return null;
}

export function resolveAppForSession(apps, session) {
  const key = String(session?.appKey || session?.target || "cloud").trim().toLowerCase();
  return apps[key] || apps.cloud;
}

export function scheduleBackground(ctx, promise) {
  const guarded = Promise.resolve(promise).catch((err) => {
    logError("edge_background_error", {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(guarded);
    return null;
  }
  return guarded;
}

/**
 * Pick the best Linear workflow state for a lifecycle transition without hardcoding team UUIDs.
 */
export function pickWorkflowState(states, targetName, phase = "start") {
  const list = Array.isArray(states)
    ? [...states]
        .filter((s) => s && s.id && s.name)
        .sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0))
    : [];
  if (list.length === 0) {
    return null;
  }

  const needle = String(targetName || "").trim().toLowerCase();
  if (needle) {
    const exact = list.find((s) => String(s.name).trim().toLowerCase() === needle);
    if (exact) {
      return exact;
    }
  }

  if (phase === "complete") {
    if (!needle || /review/i.test(needle)) {
      const reviewState = list.find(
        (s) => s.type === "started" && /review/i.test(String(s.name))
      );
      if (reviewState) {
        return reviewState;
      }
    }
    return list.find((s) => s.type === "completed") || null;
  }

  if (phase === "merged") {
    return list.find((s) => s.type === "completed") || null;
  }

  if (phase === "start") {
    const startedNonReview = list.find(
      (s) => s.type === "started" && !/review/i.test(String(s.name))
    );
    if (startedNonReview) {
      return startedNonReview;
    }
    return list.find((s) => s.type === "started") || null;
  }

  return null;
}

/**
 * Fail-soft Linear issue workflow state updater triggered at start / completion milestones.
 */
export async function maybeAutoTransitionIssueState({
  linearClient,
  issueId,
  issueContext = null,
  phase,
  isFollowUp = false,
  cfg,
}) {
  if (
    !cfg?.linearWorkflow?.autoUpdateState ||
    !issueId ||
    typeof linearClient?.updateIssueState !== "function"
  ) {
    return { updated: false, reason: "disabled_or_missing_issue" };
  }

  try {
    let currentState = issueContext?.state || null;
    let states = issueContext?.team?.states?.nodes || null;

    if (!currentState?.id || !Array.isArray(states) || states.length === 0) {
      if (typeof linearClient?.getIssueStateInfo !== "function") {
        return { updated: false, reason: "missing_state_reader" };
      }
      const info = await linearClient.getIssueStateInfo(issueId);
      currentState = info?.state || currentState;
      states = info?.team?.states?.nodes || states;
    }

    if (!Array.isArray(states) || states.length === 0) {
      return { updated: false, reason: "no_team_states" };
    }

    const currentType = String(currentState?.type || "").toLowerCase();
    if (currentType === "canceled" || currentType === "duplicate") {
      return { updated: false, reason: "already_terminal" };
    }

    const completeNameLower = String(cfg.linearWorkflow.completeState || "In Review")
      .trim()
      .toLowerCase();
    const currentNameLower = String(currentState?.name || "").trim().toLowerCase();

    if (phase === "start") {
      const canMoveFromStart =
        currentType === "triage" ||
        currentType === "backlog" ||
        currentType === "unstarted" ||
        currentType === "completed" ||
        currentNameLower === completeNameLower ||
        (currentType === "started" && /review/i.test(currentNameLower));
      if (!canMoveFromStart) {
        return { updated: false, reason: "skip_existing_state" };
      }
      const target = pickWorkflowState(states, cfg.linearWorkflow.startState, "start");
      if (!target || target.id === currentState?.id) {
        return { updated: false, reason: "unchanged" };
      }
      const res = await linearClient.updateIssueState(issueId, target.id);
      return {
        updated: Boolean(res?.success),
        stateId: target.id,
        stateName: target.name,
      };
    }

    if (phase === "complete") {
      if (currentType === "completed") {
        return { updated: false, reason: "already_terminal" };
      }
      const target = pickWorkflowState(states, cfg.linearWorkflow.completeState, "complete");
      if (!target || target.id === currentState?.id) {
        return { updated: false, reason: "unchanged" };
      }
      const res = await linearClient.updateIssueState(issueId, target.id);
      return {
        updated: Boolean(res?.success),
        stateId: target.id,
        stateName: target.name,
      };
    }

    if (phase === "merged") {
      if (currentType === "completed") {
        return { updated: false, reason: "already_terminal" };
      }
      const target = pickWorkflowState(states, cfg.linearWorkflow.mergedState, "merged");
      if (!target || target.id === currentState?.id) {
        return { updated: false, reason: "unchanged" };
      }
      const res = await linearClient.updateIssueState(issueId, target.id);
      return {
        updated: Boolean(res?.success),
        stateId: target.id,
        stateName: target.name,
      };
    }

    return { updated: false, reason: "unknown_phase" };
  } catch (err) {
    logError("linear_auto_state_warning", {
      issueId,
      phase,
      error: err instanceof Error ? err.message : String(err),
    });
    return { updated: false, reason: "error" };
  }
}

export async function safeCreateActivity(linearClient, args) {
  try {
    const safeArgs = args?.content
      ? { ...args, content: sanitizeActivityContent(args.content) }
      : args;
    return await linearClient.createAgentActivity(safeArgs);
  } catch (err) {
    logError("edge_create_activity_failed", {
      agentSessionId: args.agentSessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function safeUpdateSession(linearClient, args) {
  try {
    return await linearClient.updateAgentSession(args);
  } catch (err) {
    logError("edge_update_session_failed", {
      agentSessionId: args.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function sleepMs(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function notifyPmWebhook({
  cfg,
  fetchImpl = fetch,
  event,
  timeoutMs = 8000,
  maxRetries = 1,
  retryDelayMs = 500,
}) {
  const target = resolvePmWebhookTarget(cfg?.pmWebhook, event);
  if (!target) return false;
  const { url, secret, routeName } = target;

  const body = JSON.stringify({
    type: `agy.${event?.kind || "milestone"}`,
    data: {
      source: "agy-linear-bridge",
      timestamp: new Date().toISOString(),
      ...event,
    },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const deliveryId = crypto.randomBytes(16).toString("hex");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${ts}.${deliveryId}.${body}`, "utf8")
    .digest("hex");

  const logMeta = {
    kind: event?.kind || null,
    routeName,
    agentSessionId: event?.agentSessionId || null,
    issueIdentifier: event?.issueIdentifier || null,
    projectKey: event?.projectKey || null,
    githubRepo: event?.githubRepo || event?.repo || null,
    deliveryId,
  };

  const totalAttempts = Math.max(1, Number(maxRetries || 0) + 1);
  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    try {
      const signal =
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(timeoutMs)
          : undefined;
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-OpenBot-Timestamp": ts,
          "X-OpenBot-Delivery-Id": deliveryId,
          "X-OpenBot-Signature": `sha256=${sig}`,
        },
        body,
        ...(signal ? { signal } : {}),
      });
      if (res.ok) {
        return true;
      }
      const bodySnippet =
        typeof res.text === "function" ? (await res.text().catch(() => "")).slice(0, 200) : "";
      if (res.status >= 500 && attempt < totalAttempts) {
        await sleepMs(retryDelayMs);
        continue;
      }
      logError("pm_webhook_http_error", {
        ...logMeta,
        status: res.status,
        attempt,
        ...(bodySnippet ? { bodySnippet } : {}),
      });
      return false;
    } catch (err) {
      if (attempt < totalAttempts) {
        await sleepMs(retryDelayMs);
        continue;
      }
      logError("pm_webhook_failed", {
        ...logMeta,
        attempt,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }
  return false;
}

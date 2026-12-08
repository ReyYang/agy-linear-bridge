import crypto from "node:crypto";
import {
  buildReviewGroupKey,
  extractPullRequestUrls,
  mergeExternalUrls,
  parseGitHubEvent,
  verifyGitHubWebhook,
} from "../github-webhook.mjs";
import {
  buildAuthorizeUrl,
  exchangeAuthorizationCode,
  LinearTokenManager,
} from "../linear-auth.mjs";
import { LinearClient } from "../linear-client.mjs";
import {
  createSessionCallbackToken,
  isAutomatedActor,
  parseAgentSessionEvent,
  parseAndVerifySessionCallbackToken,
  sanitizeOutgoingMentions,
  verifyLinearWebhook,
} from "../webhook.mjs";
import {
  buildClaudeRoutineDispatchText,
  buildClaudeRoutineGitHubFeedbackText,
  DEFAULT_CLAUDE_ROUTINE_BETA,
  fireClaudeRoutine,
  resolveRoutineFireUrl,
} from "./claude-routine.mjs";
import {
  D1BridgeStore,
  D1OAuthStateStore,
  D1TokenStore,
  ensureEdgeSchema,
} from "./d1-store.mjs";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const ANTIGRAVITY_EXTERNAL_URL = {
  label: "Antigravity Remote",
  url: "https://antigravity.google.com",
};

function escapeHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function htmlResponse(status, html) {
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

function logInfo(message, fields = {}) {
  console.log(JSON.stringify({ message, ...fields }));
}

function logError(message, fields = {}) {
  console.error(JSON.stringify({ message, ...fields }));
}

async function readBoundedBytes(request, maxBytes = MAX_BODY_BYTES) {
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

function resolvePublicBaseUrl(env, requestUrl) {
  const configured = String(env.PUBLIC_BASE_URL || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/(?:oauth\/callback|webhooks\/linear)$/i, "");
  if (configured) {
    return configured;
  }
  return `${requestUrl.protocol}//${requestUrl.host}`;
}

function resolveEnvConfig(env) {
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

function parsePmWebhookRoutes(raw) {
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

function buildSessionCallback(publicBaseUrl, secret, agentSessionId, turnSeq = null) {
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

function sanitizeActivityContent(content) {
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

function resolveDefaultExternalUrl(session) {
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

function createAppRegistry({ cfg, env, fetchImpl, nowFn }) {
  const buildApp = ({ appKey, target, linearConfig, tokenKey, startPath, callbackPath }) => {
    const tokenStore = new D1TokenStore(env.DB, { nowFn, key: tokenKey });
    const tokenManager = new LinearTokenManager({
      linearConfig,
      tokenStore,
      fetchImpl,
      nowFn,
    });
    const linearClient = new LinearClient({ tokenManager, fetchImpl });
    return {
      appKey,
      target,
      linearConfig,
      tokenKey,
      startPath,
      callbackPath,
      tokenStore,
      tokenManager,
      linearClient,
      callbackSecret: linearConfig.webhookSecret || linearConfig.clientSecret,
    };
  };

  return {
    cloud: buildApp({
      appKey: "cloud",
      target: "cloud",
      linearConfig: cfg.linear,
      tokenKey: "linear_oauth_token",
      startPath: "/oauth/start",
      callbackPath: "/oauth/callback",
    }),
    mac: buildApp({
      appKey: "mac",
      target: "mac",
      linearConfig: cfg.macLinear,
      tokenKey: "linear_oauth_token:mac",
      startPath: "/apps/mac/oauth/start",
      callbackPath: "/apps/mac/oauth/callback",
    }),
    claude: buildApp({
      appKey: "claude",
      target: "claude",
      linearConfig: cfg.claudeLinear,
      tokenKey: "linear_oauth_token:claude",
      startPath: "/apps/claude/oauth/start",
      callbackPath: "/apps/claude/oauth/callback",
    }),
  };
}

function resolveAppForSession(apps, session) {
  const key = String(session?.appKey || session?.target || "cloud").trim().toLowerCase();
  return apps[key] || apps.cloud;
}

function parseAppRoute(pathname) {
  if (pathname === "/oauth/start") return { appKey: "cloud", action: "oauth_start" };
  if (pathname === "/oauth/callback") return { appKey: "cloud", action: "oauth_callback" };
  if (pathname === "/webhooks/linear" || pathname === "/oauth/callback/webhooks/linear") {
    return { appKey: "cloud", action: "webhook_linear" };
  }
  const match = pathname.match(/^\/apps\/([^/]+)\/(oauth\/start|oauth\/callback|webhooks\/linear)$/);
  if (match) {
    return {
      appKey: String(match[1]).trim().toLowerCase(),
      action:
        match[2] === "oauth/start"
          ? "oauth_start"
          : match[2] === "oauth/callback"
            ? "oauth_callback"
            : "webhook_linear",
    };
  }
  return null;
}

function scheduleBackground(ctx, promise) {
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
 * Create a Cloudflare Worker handler (allowing dependency overrides in tests).
 */
export function createEdgeWorkerHandler({
  fetchImpl = (...args) => fetch(...args),
  exchangeCodeFn = exchangeAuthorizationCode,
  nowFn = Date.now,
  pmWebhookTimeoutMs = 8000,
  pmWebhookRetryDelayMs = 500,
} = {}) {
  const pmWebhookOptions = {
    timeoutMs: pmWebhookTimeoutMs,
    retryDelayMs: pmWebhookRetryDelayMs,
  };
  return async function handleEdgeRequest(request, env, ctx) {
    const url = new URL(request.url);
    try {
      const cfg = resolveEnvConfig(env);
      const publicBaseUrl = resolvePublicBaseUrl(env, url);
      if (env.DB) {
        await ensureEdgeSchema(env.DB);
      }
      const stateStore = new D1OAuthStateStore(env.DB, { nowFn });
      const store = new D1BridgeStore(env.DB, { nowFn });
      const apps = createAppRegistry({ cfg, env, fetchImpl, nowFn });

      if (request.method === "GET" && url.pathname === "/health") {
        const [
          hasCloudToken,
          hasMacToken,
          hasClaudeToken,
          sessionsCount,
          pendingJobsCount,
          cloudPendingJobs,
          macPendingJobs,
          claudePendingJobs,
          cloudRunnerStatus,
          macRunnerStatus,
        ] = await Promise.all([
          apps.cloud.tokenManager.hasToken(),
          apps.mac.tokenManager.hasToken(),
          apps.claude.tokenManager.hasToken(),
          store.countSessions(),
          store.countPendingJobs(),
          store.countPendingJobs({ target: "cloud" }),
          store.countPendingJobs({ target: "mac" }),
          store.countPendingJobs({ target: "claude" }),
          store.getRunnerStatus({ target: "cloud" }),
          store.getRunnerStatus({ target: "mac" }),
        ]);

        return Response.json({
          ok: true,
          mode: "cloudflare-edge",
          authConfigured: Boolean(cfg.linear.clientId && cfg.linear.clientSecret),
          webhookConfigured: Boolean(cfg.linear.webhookSecret),
          githubWebhookConfigured: Boolean(cfg.github.webhookSecret),
          runnerAuthConfigured: Boolean(cfg.runnerSecret),
          pmWebhookConfigured: Boolean(
            (cfg.pmWebhook.url && cfg.pmWebhook.secret) || cfg.pmWebhook.routes.length > 0
          ),
          pmWebhookRoutesCount: cfg.pmWebhook.routes.length,
          hasToken: Boolean(hasCloudToken),
          sessionsCount,
          pendingJobsCount,
          projectsCount: cloudRunnerStatus.projectsCount,
          activeWatchers: cloudRunnerStatus.activeWatchers,
          runnerOnline: cloudRunnerStatus.online,
          runnerLastSeenAt: cloudRunnerStatus.lastSeenAt,
          apps: {
            cloud: {
              authConfigured: Boolean(cfg.linear.clientId && cfg.linear.clientSecret),
              webhookConfigured: Boolean(cfg.linear.webhookSecret),
              hasToken: Boolean(hasCloudToken),
              pendingJobsCount: cloudPendingJobs,
              runnerOnline: cloudRunnerStatus.online,
              runnerLastSeenAt: cloudRunnerStatus.lastSeenAt,
              projectsCount: cloudRunnerStatus.projectsCount,
              activeWatchers: cloudRunnerStatus.activeWatchers,
            },
            mac: {
              authConfigured: Boolean(cfg.macLinear.clientId && cfg.macLinear.clientSecret),
              webhookConfigured: Boolean(cfg.macLinear.webhookSecret),
              hasToken: Boolean(hasMacToken),
              pendingJobsCount: macPendingJobs,
              runnerOnline: macRunnerStatus.online,
              runnerLastSeenAt: macRunnerStatus.lastSeenAt,
              projectsCount: macRunnerStatus.projectsCount,
              activeWatchers: macRunnerStatus.activeWatchers,
            },
            claude: {
              executionMode: "anthropic-routine",
              authConfigured: Boolean(cfg.claudeLinear.clientId && cfg.claudeLinear.clientSecret),
              webhookConfigured: Boolean(cfg.claudeLinear.webhookSecret),
              routineConfigured: Boolean(
                resolveRoutineFireUrl(cfg.claudeRoutine) && cfg.claudeRoutine.token
              ),
              hasToken: Boolean(hasClaudeToken),
              pendingJobsCount: claudePendingJobs,
              runnerOnline: null,
            },
          },
        });
      }

      const appRoute = parseAppRoute(url.pathname);
      if (appRoute) {
        const app = apps[appRoute.appKey];
        if (!app) {
          return Response.json({ ok: false, error: `Unknown app "${appRoute.appKey}"` }, { status: 404 });
        }

        if (request.method === "GET" && appRoute.action === "oauth_start") {
          if (!app.linearConfig.clientId || !publicBaseUrl) {
            const prefix =
              app.appKey === "mac"
                ? "MAC_LINEAR_CLIENT_ID"
                : app.appKey === "claude"
                  ? "CLAUDE_LINEAR_CLIENT_ID"
                  : "LINEAR_CLIENT_ID";
            return Response.json(
              {
                ok: false,
                error: `${prefix} and PUBLIC_BASE_URL must be configured first`,
              },
              { status: 500 }
            );
          }
          const state = await stateStore.create({ appKey: app.appKey, createdAt: nowFn() });
          const redirectUri = `${publicBaseUrl}${app.callbackPath}`;
          const authUrl = buildAuthorizeUrl({
            clientId: app.linearConfig.clientId,
            redirectUri,
            scopes: app.linearConfig.oauthScopes,
            state,
          });
          return Response.redirect(authUrl, 302);
        }

        if (request.method === "GET" && appRoute.action === "oauth_callback") {
          const oauthError = url.searchParams.get("error");
          if (oauthError) {
            const desc = url.searchParams.get("error_description") || oauthError;
            return htmlResponse(400, `<h1>Linear Authorization Failed</h1><p>${escapeHtml(desc)}</p>`);
          }

          const code = url.searchParams.get("code");
          const state = url.searchParams.get("state");
          const stateMeta = state ? await stateStore.consume(state) : null;
          if (!code || !stateMeta || (stateMeta.appKey && stateMeta.appKey !== app.appKey)) {
            return htmlResponse(
              400,
              `<h1>Invalid or Expired OAuth State</h1><p>Please revisit ${escapeHtml(app.startPath)}.</p>`
            );
          }

          const redirectUri = `${publicBaseUrl}${app.callbackPath}`;
          const tokenResp = await exchangeCodeFn({
            clientId: app.linearConfig.clientId,
            clientSecret: app.linearConfig.clientSecret,
            redirectUri,
            code,
            fetchImpl,
          });
          await app.tokenManager.saveInitialOAuthToken(tokenResp);

          let viewerInfo = null;
          try {
            viewerInfo = await app.linearClient.getViewer();
          } catch (err) {
            logError("oauth_viewer_warning", {
              appKey: app.appKey,
              error: err instanceof Error ? err.message : String(err),
            });
          }

          const viewer = viewerInfo?.viewer;
          const org = viewerInfo?.organization;
          return htmlResponse(
            200,
            `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Linear Agent Installed (${escapeHtml(app.appKey)})</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 640px; margin: 48px auto; line-height: 1.6;">
  <h1>✅ Linear Agent Installed on Cloudflare Edge (<code>${escapeHtml(app.appKey)}</code>)</h1>
  <ul>
    <li><strong>Workspace</strong>: ${escapeHtml(org?.name || org?.urlKey || "unknown")}</li>
    <li><strong>Agent Name</strong>: ${escapeHtml(viewer?.name || "unknown")}</li>
    <li><strong>Display Name</strong>: ${escapeHtml(viewer?.displayName || "unknown")}</li>
    <li><strong>App Actor</strong>: ${escapeHtml(String(viewer?.app ?? "unknown"))}</li>
    <li><strong>User ID</strong>: <code>${escapeHtml(viewer?.id || "unknown")}</code></li>
  </ul>
  <p>${
    app.appKey === "claude"
      ? `OAuth token saved to Cloudflare D1 (<code>${escapeHtml(app.tokenKey)}</code>). Configure <code>CLAUDE_ROUTINE_FIRE_URL</code> and <code>CLAUDE_ROUTINE_TOKEN</code> on this Cloudflare Worker to trigger your Anthropic Routine directly (no outbound runner needed).`
      : `OAuth token saved to Cloudflare D1 (<code>${escapeHtml(app.tokenKey)}</code>). Start your outbound runner with target <code>${escapeHtml(app.target)}</code>.`
  }</p>
</body>
</html>`
          );
        }

        if (request.method === "POST" && appRoute.action === "webhook_linear") {
          const deliveryId = request.headers.get("linear-delivery") || "";
          const rawBody = await readBoundedBytes(request);
          const sigVerification = verifyLinearWebhook({
            rawBody,
            signatureHeader: request.headers.get("linear-signature"),
            payload: null,
            webhookSecret: app.linearConfig.webhookSecret,
            maxAgeMs: 0,
            nowMs: nowFn(),
          });
          if (!sigVerification.ok) {
            logError("linear_webhook_rejected", {
              appKey: app.appKey,
              status: sigVerification.status,
              reason: sigVerification.reason,
              deliveryId,
            });
            return Response.json(
              { ok: false, error: sigVerification.reason },
              { status: sigVerification.status }
            );
          }

          let payload;
          try {
            payload = JSON.parse(rawBody.toString("utf8"));
          } catch {
            return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
          }

          const verification = verifyLinearWebhook({
            rawBody,
            signatureHeader: request.headers.get("linear-signature"),
            payload,
            webhookSecret: app.linearConfig.webhookSecret,
            maxAgeMs: app.linearConfig.webhookMaxAgeMs,
            nowMs: nowFn(),
          });

          if (!verification.ok) {
            logError("linear_webhook_rejected", {
              appKey: app.appKey,
              status: verification.status,
              reason: verification.reason,
              deliveryId,
            });
            return Response.json(
              { ok: false, error: verification.reason },
              { status: verification.status }
            );
          }

          if (deliveryId) {
            const isNew = await store.markDeliverySeen(
              `linear:${app.appKey}:${deliveryId}`,
              `linear:${app.appKey}`
            );
            if (!isNew) {
              return Response.json({ ok: true, accepted: false, duplicate: true });
            }
          }

          const event = parseAgentSessionEvent(payload);
          if (
            event &&
            !event.isStopSignal &&
            isAutomatedActor(event.triggerActor, cfg.knownAppUserIds)
          ) {
            logInfo("linear_webhook_ignored_non_human_actor", {
              appKey: app.appKey,
              agentSessionId: event.agentSessionId,
              actorId: event.triggerActor?.id || null,
              actorEmail: event.triggerActor?.email || null,
            });
            return Response.json({
              ok: true,
              accepted: false,
              ignored: "non_human_actor",
            });
          }

          logInfo("linear_webhook_accepted", {
            appKey: app.appKey,
            accepted: Boolean(event),
            action: event?.action || null,
            isStopSignal: Boolean(event?.isStopSignal),
            agentSessionId: event?.agentSessionId || null,
            issueIdentifier: event?.issue?.identifier || null,
          });

          if (event) {
            const bg = processLinearWebhookOnEdge({
              event,
              app,
              cfg,
              store,
              publicBaseUrl,
              runnerConfigured: Boolean(cfg.runnerSecret),
              fetchImpl,
              nowFn,
            });
            const maybeAwait = scheduleBackground(ctx, bg);
            if (maybeAwait) await maybeAwait;
          }

          return Response.json({ ok: true, accepted: Boolean(event) });
        }
      }

      if (request.method === "POST" && url.pathname === "/webhooks/github") {
        const deliveryId = request.headers.get("x-github-delivery") || "";
        const eventName = request.headers.get("x-github-event") || "";
        const rawBody = await readBoundedBytes(request);

        const verification = verifyGitHubWebhook({
          rawBody,
          signature256Header: request.headers.get("x-hub-signature-256"),
          webhookSecret: cfg.github.webhookSecret,
        });

        if (!verification.ok) {
          logError("github_webhook_rejected", {
            status: verification.status,
            reason: verification.reason,
            deliveryId,
          });
          return Response.json(
            { ok: false, error: verification.reason },
            { status: verification.status }
          );
        }

        let payload;
        try {
          payload = JSON.parse(rawBody.toString("utf8"));
        } catch {
          return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
        }

        if (deliveryId) {
          const isNew = await store.markDeliverySeen(`github:${deliveryId}`, "github");
          if (!isNew) {
            return Response.json({ ok: true, accepted: false, duplicate: true });
          }
        }

        const ghEvent = parseGitHubEvent({
          eventName,
          deliveryId,
          payload,
          ignoredActors: cfg.github.ignoredActors,
          allowedBotActors: cfg.github.allowedBotActors,
        });

        if (ghEvent) {
          const bg = processGitHubWebhookOnEdge({
            ghEvent,
            cfg,
            store,
            apps,
            publicBaseUrl,
            fetchImpl,
            pmWebhookOptions,
          });
          const maybeAwait = scheduleBackground(ctx, bg);
          if (maybeAwait) await maybeAwait;
        }

        return Response.json({
          ok: true,
          accepted: Boolean(ghEvent),
          kind: ghEvent?.kind || null,
        });
      }

      if (request.method === "POST") {
        const activityMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/activity$/);
        if (activityMatch) {
          return await handleCloudSessionCallback({
            request,
            rawSessionId: activityMatch[1],
            cfg,
            store,
            apps,
            fetchImpl,
            ctx,
            pmWebhookOptions,
          });
        }

        if (url.pathname.startsWith("/api/runner/")) {
          if (!cfg.runnerSecret) {
            return Response.json(
              { ok: false, error: "RUNNER_SHARED_SECRET is not configured" },
              { status: 500 }
            );
          }
          if (!verifyBearerSecret(request.headers.get("authorization"), cfg.runnerSecret)) {
            return Response.json(
              { ok: false, error: "Unauthorized runner secret" },
              { status: 401 }
            );
          }
          return await handleRunnerApi({
            request,
            url,
            cfg,
            store,
            apps,
            fetchImpl,
            ctx,
            pmWebhookOptions,
          });
        }
      }

      return Response.json({ ok: false, error: "Not found" }, { status: 404 });
    } catch (err) {
      const status = err?.statusCode || 500;
      logError("edge_request_failed", {
        path: url.pathname,
        error: err instanceof Error ? err.message : String(err),
      });
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : "Internal error" },
        { status }
      );
    }
  };
}

async function loadIssueContextSafe(linearClient, event, appKey) {
  let issueContext = event.issue || {};
  if (event.issue?.id) {
    try {
      const detailed = await linearClient.getIssueContext(event.issue.id);
      if (detailed) {
        issueContext = detailed;
      }
    } catch (err) {
      logError("edge_issue_context_warning", {
        issueId: event.issue.id,
        appKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return issueContext;
}

async function dispatchClaudeRoutineFromLinear({
  event,
  app,
  cfg,
  store,
  publicBaseUrl,
  existing,
  fetchImpl = fetch,
}) {
  const { agentSessionId, action } = event;
  const { linearClient, callbackSecret, target, appKey } = app;
  const issueLabel = event.issue?.identifier || event.issue?.title || agentSessionId;
  const routineReady = Boolean(
    resolveRoutineFireUrl(cfg.claudeRoutine) && cfg.claudeRoutine.token
  );

  if (!routineReady) {
    await store.upsertSession(agentSessionId, {
      appKey,
      target,
      execution: "claude-routine",
      issueId: event.issue?.id || existing?.issueId || null,
      issueIdentifier: event.issue?.identifier || existing?.issueIdentifier || null,
      status: "error",
      lastError: "Claude Routine is not configured",
    });
    await safeCreateActivity(linearClient, {
      agentSessionId,
      content: {
        type: "error",
        body: "⚠️ Claude Code Routine is not configured on Cloudflare Edge yet (missing CLAUDE_ROUTINE_FIRE_URL / CLAUDE_ROUTINE_TOKEN).",
      },
    });
    return;
  }

  await safeCreateActivity(linearClient, {
    agentSessionId,
    content: {
      type: "thought",
      body: `Triggering Claude Code Cloud Routine for ${issueLabel}...`,
    },
    ephemeral: true,
  });

  const issueContext = await loadIssueContextSafe(linearClient, event, appKey);
  const latestBeforeFire = await store.getSession(agentSessionId);
  if (
    latestBeforeFire?.status === "stopped" &&
    latestBeforeFire?.stoppedAt &&
    latestBeforeFire.stoppedAt !== existing?.stoppedAt
  ) {
    return;
  }

  const isFollowUp = Boolean(
    action === "prompted" && (existing?.claudeSessionId || existing?.prUrl)
  );
  const resolvedIssueId =
    issueContext?.id || existing?.issueId || event.issue?.id || null;
  const suggestedBranchName =
    String(issueContext?.branchName || existing?.suggestedBranchName || "").trim() || null;
  const turnSeq = Number(latestBeforeFire?.turnSeq || existing?.turnSeq || 0) + 1;

  await store.upsertSession(agentSessionId, {
    appKey: "claude",
    target: "claude",
    execution: "claude-routine",
    issueId: resolvedIssueId,
    issueIdentifier:
      issueContext?.identifier || existing?.issueIdentifier || event.issue?.identifier || null,
    ...(suggestedBranchName ? { suggestedBranchName } : {}),
    status: isFollowUp ? "queued_followup" : "active",
    turnSeq,
    terminalTurnSeq: null,
    lastActivityType: null,
    lastError: null,
  });

  await maybeAutoTransitionIssueState({
    linearClient,
    issueId: resolvedIssueId,
    issueContext,
    phase: "start",
    isFollowUp,
    cfg,
  });

  const sessionCallback = buildSessionCallback(publicBaseUrl, callbackSecret, agentSessionId, turnSeq);
  const text = buildClaudeRoutineDispatchText({
    event,
    issueContext,
    existing,
    sessionCallback,
    isFollowUp,
  });

  try {
    const fired = await fireClaudeRoutine({
      ...cfg.claudeRoutine,
      text,
      fetchImpl,
    });
    const afterFire = await store.getSession(agentSessionId);
    const mergedExternalUrls = fired.sessionUrl
      ? mergeExternalUrls(afterFire?.externalUrls || existing?.externalUrls || [], [
          { label: "Claude Code Cloud", url: fired.sessionUrl },
        ])
      : undefined;

    if (
      afterFire?.status === "stopped" ||
      Number(afterFire?.turnSeq || 0) > turnSeq ||
      Number(afterFire?.terminalTurnSeq || 0) >= turnSeq
    ) {
      await store.upsertSession(agentSessionId, {
        claudeSessionId: fired.sessionId || afterFire?.claudeSessionId || null,
        claudeSessionUrl: fired.sessionUrl || afterFire?.claudeSessionUrl || null,
        ...(mergedExternalUrls ? { externalUrls: mergedExternalUrls } : {}),
      });
      if (mergedExternalUrls && mergedExternalUrls.length > 0) {
        await safeUpdateSession(linearClient, {
          id: agentSessionId,
          externalUrls: mergedExternalUrls,
        });
      }
      return;
    }

    await store.upsertSession(agentSessionId, {
      claudeSessionId: fired.sessionId || existing?.claudeSessionId || null,
      claudeSessionUrl: fired.sessionUrl || existing?.claudeSessionUrl || null,
      ...(mergedExternalUrls ? { externalUrls: mergedExternalUrls } : {}),
      status: "active",
      lastError: null,
    });

    if (mergedExternalUrls && mergedExternalUrls.length > 0) {
      await safeUpdateSession(linearClient, {
        id: agentSessionId,
        externalUrls: mergedExternalUrls,
      });
    }

    const prefix = isFollowUp
      ? "🔁 Triggered Claude Code Cloud Routine follow-up"
      : "🚀 Triggered Claude Code Cloud Routine";
    await safeCreateActivity(linearClient, {
      agentSessionId,
      content: {
        type: "thought",
        body: fired.sessionUrl ? `${prefix} (${fired.sessionUrl})` : prefix,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const afterErr = await store.getSession(agentSessionId);
    if (afterErr?.status === "stopped" || Number(afterErr?.turnSeq || 0) > turnSeq) {
      return;
    }
    await store.upsertSession(agentSessionId, {
      status: "error",
      lastActivityType: "error",
      terminalTurnSeq: turnSeq,
      lastError: msg,
    });
    await safeCreateActivity(linearClient, {
      agentSessionId,
      content: {
        type: "error",
        body: `❌ Failed to trigger Claude Code Routine for ${issueLabel}: ${msg}`,
      },
    });
  }
}

async function processLinearWebhookOnEdge({
  event,
  app,
  cfg,
  store,
  publicBaseUrl,
  runnerConfigured,
  fetchImpl = fetch,
  nowFn,
}) {
  const { agentSessionId, action } = event;
  const { linearClient, callbackSecret, target, appKey } = app;
  const existing = await store.getSession(agentSessionId);
  const isClaudeApp = appKey === "claude";

  if (event.isStopSignal) {
    await store.cancelPendingJobsForSession(agentSessionId);
    const issueIdentifier = existing?.issueIdentifier || event.issue?.identifier || null;
    await store.upsertSession(agentSessionId, {
      appKey: existing?.appKey || appKey,
      target: existing?.target || target,
      issueId: existing?.issueId || event.issue?.id || null,
      issueIdentifier,
      status: "stopped",
      stoppedAt: new Date(nowFn()).toISOString(),
      lastError: null,
    });

    if (!isClaudeApp && runnerConfigured) {
      await store.enqueueJob({
        agentSessionId,
        kind: "stop_session",
        target: existing?.target || target,
        payload: {
          agentSessionId,
          conversationId: existing?.agyConversationId || null,
          issueIdentifier: issueIdentifier || "",
        },
      });
    }

    const claudeUrl =
      existing?.claudeSessionUrl ||
      (existing?.claudeSessionId ? `https://claude.ai/code/${existing.claudeSessionId}` : "");
    const stopLines = [
      isClaudeApp
        ? `🛑 Received Linear stop signal. Cloudflare Edge has locked further callbacks.`
        : `🛑 Received Linear stop signal. Cloudflare Edge has locked further callbacks and queued cancellation on the Runner.`,
      existing?.agyConversationId
        ? `- Session ID: \`agy --remote-agent --conversation=${existing.agyConversationId}\``
        : null,
      claudeUrl
        ? `- Claude Code Cloud session: ${claudeUrl} (if a turn is still running on Anthropic cloud, you can stop or archive it there)`
        : null,
    ].filter(Boolean);

    await safeCreateActivity(linearClient, {
      agentSessionId,
      content: { type: "response", body: stopLines.join("\n") },
    });
    return;
  }

  const issueLabel = event.issue?.identifier || event.issue?.title || agentSessionId;
  const guardKey = String(event.issue?.id || event.issue?.identifier || agentSessionId).trim();
  const guard = await store.checkAndRecordIssueDispatch({
    issueKey: guardKey,
    appKey,
    windowMs: 600_000,
    maxDispatches: 6,
  });
  if (!guard.allowed) {
    logError("linear_dispatch_circuit_breaker", {
      appKey,
      issueKey: guardKey,
      agentSessionId,
      count: guard.count,
      limit: guard.limit,
    });
    await store.upsertSession(agentSessionId, {
      appKey,
      target,
      issueId: existing?.issueId || event.issue?.id || null,
      issueIdentifier: existing?.issueIdentifier || event.issue?.identifier || null,
      status: "complete",
      lastActivityType: "response",
      lastError: `Anti-loop circuit breaker tripped (${guard.limit} dispatches / 10m)`,
    });
    await safeCreateActivity(linearClient, {
      agentSessionId,
      content: {
        type: "response",
        body: `⚠️ Anti-loop circuit breaker tripped: reached ${guard.limit} dispatches for ${issueLabel} within 10 minutes. Stopping automatic execution.`,
      },
    });
    return;
  }

  if (isClaudeApp) {
    await dispatchClaudeRoutineFromLinear({
      event,
      app,
      cfg,
      store,
      publicBaseUrl,
      existing,
      fetchImpl,
    });
    return;
  }

  const runnerStatus = await store.getRunnerStatus({ target });
  const runnerNoun = target === "mac" ? "Mac Runner" : "Runner";
  const ackBody = runnerStatus.online
    ? `Working on ${issueLabel}...`
    : `Queued on Cloudflare Edge (${runnerNoun} is currently offline or asleep — ${issueLabel} will launch automatically when ${runnerNoun} reconnects)...`;

  await safeCreateActivity(linearClient, {
    agentSessionId,
    content: { type: "thought", body: ackBody },
    ephemeral: true,
  });

  const issueContext = await loadIssueContextSafe(linearClient, event, appKey);
  const latest = await store.getSession(agentSessionId);
  if (
    latest?.status === "stopped" &&
    latest?.stoppedAt &&
    latest.stoppedAt !== existing?.stoppedAt
  ) {
    return;
  }

  // Clear stale pending stop_session jobs before enqueuing a fresh user dispatch/follow-up
  await store.cancelPendingJobsForSession(agentSessionId, { kinds: ["stop_session"] });

  const effectiveExisting = latest || existing;
  const isFollowUp = Boolean(
    action === "prompted" &&
      (effectiveExisting?.agyConversationId || effectiveExisting?.claudeSessionId)
  );
  const wasActive = Boolean(isFollowUp && effectiveExisting?.status === "active");
  const turnSeq = Number(effectiveExisting?.turnSeq || 0) + 1;

  const resolvedIssueId =
    issueContext?.id || effectiveExisting?.issueId || event.issue?.id || null;
  const suggestedBranchName =
    String(issueContext?.branchName || effectiveExisting?.suggestedBranchName || "").trim() || null;

  await store.upsertSession(agentSessionId, {
    appKey,
    target,
    issueId: resolvedIssueId,
    issueIdentifier:
      issueContext?.identifier || effectiveExisting?.issueIdentifier || event.issue?.identifier || null,
    ...(suggestedBranchName ? { suggestedBranchName } : {}),
    status: wasActive ? "active" : isFollowUp ? "queued_followup" : "queued",
    turnSeq,
    terminalTurnSeq: null,
    lastActivityType: null,
    lastError: null,
  });

  const sessionCallback = buildSessionCallback(publicBaseUrl, callbackSecret, agentSessionId, turnSeq);
  await store.enqueueJob({
    agentSessionId,
    kind: "dispatch_linear",
    target,
    payload: {
      event,
      issueContext,
      sessionCallback,
      turnSeq,
      ...(wasActive ? { preserveActiveOnFailure: true } : {}),
    },
  });

  await maybeAutoTransitionIssueState({
    linearClient,
    issueId: resolvedIssueId,
    issueContext,
    phase: "start",
    isFollowUp,
    cfg,
  });
}

async function dispatchClaudeRoutineGitHubFeedback({
  ghEvent,
  session,
  app,
  cfg,
  store,
  publicBaseUrl,
  attempts,
  maxRounds,
  baseUrls,
  turnSeq = null,
  fetchImpl = fetch,
}) {
  const { linearClient, callbackSecret } = app;
  const agentSessionId = session.linearSessionId;
  const routineReady = Boolean(
    resolveRoutineFireUrl(cfg.claudeRoutine) && cfg.claudeRoutine.token
  );
  const eventTargetLabel =
    ghEvent.kind === "ci_failure" ? ghEvent.name : `PR #${ghEvent.prNumber}`;

  if (!routineReady) {
    await store.upsertSession(agentSessionId, {
      status: "error",
      lastActivityType: "error",
      ...(turnSeq ? { terminalTurnSeq: turnSeq } : {}),
      lastError: "Claude Routine is not configured",
    });
    await safeCreateActivity(linearClient, {
      agentSessionId,
      content: {
        type: "error",
        body: "⚠️ Claude Code Routine is not configured on Cloudflare Edge yet (missing CLAUDE_ROUTINE_FIRE_URL / CLAUDE_ROUTINE_TOKEN).",
      },
    });
    return;
  }

  const sessionCallback = buildSessionCallback(
    publicBaseUrl,
    callbackSecret,
    agentSessionId,
    turnSeq
  );
  const text = buildClaudeRoutineGitHubFeedbackText({
    ghEvent,
    session,
    attempts,
    maxRounds,
    sessionCallback,
  });

  try {
    const fired = await fireClaudeRoutine({
      ...cfg.claudeRoutine,
      text,
      fetchImpl,
    });
    const afterFire = await store.getSession(agentSessionId);
    const mergedExternalUrls = fired.sessionUrl
      ? mergeExternalUrls(afterFire?.externalUrls || baseUrls, [
          { label: "Claude Code Cloud", url: fired.sessionUrl },
        ])
      : undefined;

    if (
      afterFire?.status === "stopped" ||
      (turnSeq && Number(afterFire?.turnSeq || 0) > turnSeq) ||
      (turnSeq && Number(afterFire?.terminalTurnSeq || 0) >= turnSeq)
    ) {
      await store.upsertSession(agentSessionId, {
        claudeSessionId: fired.sessionId || afterFire?.claudeSessionId || null,
        claudeSessionUrl: fired.sessionUrl || afterFire?.claudeSessionUrl || null,
        ...(mergedExternalUrls ? { externalUrls: mergedExternalUrls } : {}),
      });
      if (mergedExternalUrls && mergedExternalUrls.length > 0) {
        await safeUpdateSession(linearClient, {
          id: agentSessionId,
          externalUrls: mergedExternalUrls,
        });
      }
      return;
    }

    await store.upsertSession(agentSessionId, {
      claudeSessionId: fired.sessionId || session.claudeSessionId || null,
      claudeSessionUrl: fired.sessionUrl || session.claudeSessionUrl || null,
      ...(mergedExternalUrls ? { externalUrls: mergedExternalUrls } : {}),
      status: "active",
      lastError: null,
    });

    if (mergedExternalUrls && mergedExternalUrls.length > 0) {
      await safeUpdateSession(linearClient, {
        id: agentSessionId,
        externalUrls: mergedExternalUrls,
      });
    }

    const baseMsg =
      ghEvent.kind === "ci_failure"
        ? `⚠️ CI failed (${ghEvent.name}) — triggered Claude Code Routine fix (attempt ${attempts}/${maxRounds})`
        : `💬 Received PR #${ghEvent.prNumber} review feedback (@${ghEvent.reviewer}) — triggered Claude Code Routine (attempt ${attempts}/${maxRounds})`;
    await safeCreateActivity(linearClient, {
      agentSessionId,
      content: {
        type: "thought",
        body: fired.sessionUrl ? `${baseMsg} (${fired.sessionUrl})` : baseMsg,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const afterErr = await store.getSession(agentSessionId);
    if (afterErr?.status === "stopped" || (turnSeq && Number(afterErr?.turnSeq || 0) > turnSeq)) {
      return;
    }
    await store.upsertSession(agentSessionId, {
      status: "error",
      lastActivityType: "error",
      ...(turnSeq ? { terminalTurnSeq: turnSeq } : {}),
      lastError: msg,
    });
    await safeCreateActivity(linearClient, {
      agentSessionId,
      content: {
        type: "error",
        body: `❌ Failed to trigger Claude Code Routine for ${eventTargetLabel}: ${msg}`,
      },
    });
  }
}

async function processGitHubWebhookOnEdge({
  ghEvent,
  cfg,
  store,
  apps,
  publicBaseUrl,
  fetchImpl = fetch,
  pmWebhookOptions = {},
}) {
  const session = await store.findByPullRequest({
    repo: ghEvent.repo,
    prNumber: ghEvent.prNumber,
    prNumbers: ghEvent.prNumbers,
    branch: ghEvent.branch,
    issueIdentifiers: ghEvent.issueIdentifiers,
    allowWithoutConversation: ghEvent.kind === "pr_sync" || ghEvent.kind === "pr_merged",
  });
  if (!session) {
    return;
  }

  const app = resolveAppForSession(apps, session);
  const { linearClient, callbackSecret, target } = app;
  const agentSessionId = session.linearSessionId;
  if (session.status === "stopped" && ghEvent.kind !== "pr_merged") {
    return;
  }

  const defaultExternal = resolveDefaultExternalUrl(session);
  const baseUrls =
    Array.isArray(session.externalUrls) && session.externalUrls.length > 0
      ? session.externalUrls
      : defaultExternal
        ? [defaultExternal]
        : [];

  if (ghEvent.kind === "pr_sync") {
    const isNewPr =
      String(session.prUrl || "").trim().toLowerCase() !==
      String(ghEvent.prUrl || "").trim().toLowerCase();
    const externalUrls = mergeExternalUrls(baseUrls, [
      { label: `PR #${ghEvent.prNumber}`, url: ghEvent.prUrl },
    ]);
    await store.upsertSession(agentSessionId, {
      prUrl: ghEvent.prUrl,
      prRepo: ghEvent.repo,
      prNumber: ghEvent.prNumber,
      prBranch: ghEvent.branch || session.prBranch || null,
      prMerged: false,
      externalUrls,
    });
    await safeUpdateSession(linearClient, { id: agentSessionId, externalUrls });
    if (isNewPr) {
      await notifyPmWebhook({
        cfg,
        fetchImpl,
        ...pmWebhookOptions,
        event: {
          kind: "pr_opened",
          agentSessionId,
          issueIdentifier: session.issueIdentifier || "",
          projectKey: session.projectKey || null,
          githubRepo: ghEvent.repo || session.githubRepo || null,
          repo: ghEvent.repo,
          prNumber: ghEvent.prNumber,
          prUrl: ghEvent.prUrl,
          branch: ghEvent.branch || null,
        },
      });
    }
    return;
  }

  if (ghEvent.kind === "pr_merged") {
    const externalUrls = mergeExternalUrls(baseUrls, [
      { label: `PR #${ghEvent.prNumber}`, url: ghEvent.prUrl },
    ]);
    await store.cancelPendingJobsForSession(agentSessionId, { kinds: ["github_feedback"] });
    await store.upsertSession(agentSessionId, {
      prUrl: ghEvent.prUrl,
      prRepo: ghEvent.repo,
      prNumber: ghEvent.prNumber,
      prBranch: ghEvent.branch || session.prBranch || null,
      prMerged: true,
      externalUrls,
    });
    await maybeAutoTransitionIssueState({
      linearClient,
      issueId: session.issueId,
      phase: "merged",
      cfg,
    });
    await notifyPmWebhook({
      cfg,
      fetchImpl,
      ...pmWebhookOptions,
      event: {
        kind: "pr_merged",
        agentSessionId,
        issueIdentifier: session.issueIdentifier || "",
        projectKey: session.projectKey || null,
        githubRepo: ghEvent.repo || session.githubRepo || null,
        repo: ghEvent.repo,
        prNumber: ghEvent.prNumber,
        prUrl: ghEvent.prUrl,
        branch: ghEvent.branch || session.prBranch || null,
        mergedBy: ghEvent.mergedBy || null,
        mergeCommitSha: ghEvent.mergeCommitSha || null,
        title: ghEvent.title || null,
      },
    });
    return;
  }

  if (session.prMerged === true) {
    return;
  }

  const isClaudeRoutineSession = target === "claude" || session.execution === "claude-routine";
  const hasRemoteSession = Boolean(session.agyConversationId || isClaudeRoutineSession);

  if (ghEvent.kind === "ci_failure") {
    if (
      session.execution === "local" ||
      session.execution === "local-cli" ||
      !cfg.github.ciAutoFix ||
      session.workflowPolicy?.ciAutoFix === false ||
      !hasRemoteSession
    ) {
      return;
    }
    if (ghEvent.headSha) {
      if (session.lastCiFixSha === ghEvent.headSha) {
        return;
      }
      const isNewCiSha = await store.markDeliverySeen(
        `github_ci:${agentSessionId}:${ghEvent.headSha}`,
        "github_ci"
      );
      if (!isNewCiSha) {
        return;
      }
    }

    const rawMax = session.workflowPolicy?.maxCiFixRounds ?? cfg.github.maxCiFixRounds ?? 3;
    const maxRounds = Number.isFinite(Number(rawMax)) ? Math.max(0, Number(rawMax)) : 3;
    const prevAttempts = Number(session.ciFixAttempts || 0);

    if (prevAttempts >= maxRounds) {
      await safeCreateActivity(linearClient, {
        agentSessionId,
        content: {
          type: "elicitation",
          body: [
            `⚠️ GitHub CI (\`${ghEvent.name}\`) failed after ${prevAttempts} automatic fix attempt(s), reaching the limit (\`maxCiFixRounds=${maxRounds}\`). Human review required.`,
            ghEvent.detailsUrl ? `- Check details: ${ghEvent.detailsUrl}` : null,
            session.prUrl ? `- Pull Request: ${session.prUrl}` : null,
          ]
            .filter(Boolean)
            .join("\n"),
        },
      });
      await store.upsertSession(agentSessionId, {
        status: "awaiting_clarification",
        lastActivityType: "elicitation",
        terminalTurnSeq: Number(session.turnSeq || 0) || null,
        lastCiFixSha: ghEvent.headSha || session.lastCiFixSha || null,
      });
      await notifyPmWebhook({
        cfg,
        fetchImpl,
        ...pmWebhookOptions,
        event: {
          kind: "ci_failure_escalated",
          agentSessionId,
          issueIdentifier: session.issueIdentifier || "",
          projectKey: session.projectKey || null,
          githubRepo: ghEvent.repo || session.githubRepo || session.prRepo || null,
          prUrl: session.prUrl || null,
          checkName: ghEvent.name,
          detailsUrl: ghEvent.detailsUrl || null,
          attempts: prevAttempts,
          maxRounds,
        },
      });
      return;
    }

    const attempts = prevAttempts + 1;
    const wasActive = session?.status === "active";
    const turnSeq = Number(session.turnSeq || 0) + 1;
    await store.upsertSession(agentSessionId, {
      ciFixAttempts: attempts,
      lastCiFixSha: ghEvent.headSha || null,
      ...(ghEvent.branch ? { prBranch: ghEvent.branch } : {}),
      status: isClaudeRoutineSession || wasActive ? "active" : "queued_followup",
      turnSeq,
      terminalTurnSeq: null,
      lastActivityType: null,
    });

    if (isClaudeRoutineSession) {
      await dispatchClaudeRoutineGitHubFeedback({
        ghEvent,
        session,
        app,
        cfg,
        store,
        publicBaseUrl,
        attempts,
        maxRounds,
        baseUrls,
        turnSeq,
        fetchImpl,
      });
      return;
    }

    await safeCreateActivity(linearClient, {
      agentSessionId,
      content: {
        type: "thought",
        body: `⚠️ CI failed (${ghEvent.name}) — queued cloud session resume for automatic fix (attempt ${attempts}/${maxRounds})...`,
      },
    });

    await store.enqueueJob({
      agentSessionId,
      kind: "github_feedback",
      target,
      payload: {
        ghEvent,
        attempts,
        maxRounds,
        turnSeq,
        sessionCallback: buildSessionCallback(publicBaseUrl, callbackSecret, agentSessionId, turnSeq),
        ...(wasActive ? { preserveActiveOnFailure: true } : {}),
      },
    });
    return;
  }

  if (ghEvent.kind === "pr_review" || ghEvent.kind === "pr_review_comment") {
    if (
      session.execution === "local" ||
      session.execution === "local-cli" ||
      !cfg.github.reviewAutoResume ||
      session.workflowPolicy?.reviewAutoResume === false ||
      !hasRemoteSession
    ) {
      return;
    }

    const reviewGroupKey = buildReviewGroupKey(ghEvent);
    if (reviewGroupKey) {
      const isFirstInReview = await store.markDeliverySeen(reviewGroupKey, "github_review");
      if (!isFirstInReview) {
        return;
      }
    }

    const rawMax =
      session.workflowPolicy?.maxReviewRounds ?? cfg.github.maxReviewRounds ?? 3;
    const maxRounds = Number.isFinite(Number(rawMax)) ? Math.max(0, Number(rawMax)) : 3;
    const prevAttempts = Number(session.reviewFixAttempts || 0);

    if (prevAttempts >= maxRounds) {
      await safeCreateActivity(linearClient, {
        agentSessionId,
        content: {
          type: "elicitation",
          body: [
            `⚠️ GitHub PR #${ghEvent.prNumber} review feedback reached the limit after ${prevAttempts} automatic round(s) (\`maxReviewRounds=${maxRounds}\`). Human review required.`,
            ghEvent.commentUrl || ghEvent.reviewUrl
              ? `- Feedback: ${ghEvent.commentUrl || ghEvent.reviewUrl}`
              : null,
            session.prUrl || ghEvent.prUrl
              ? `- Pull Request: ${session.prUrl || ghEvent.prUrl}`
              : null,
          ]
            .filter(Boolean)
            .join("\n"),
        },
      });
      await store.upsertSession(agentSessionId, {
        status: "awaiting_clarification",
        lastActivityType: "elicitation",
        terminalTurnSeq: Number(session.turnSeq || 0) || null,
      });
      await notifyPmWebhook({
        cfg,
        fetchImpl,
        ...pmWebhookOptions,
        event: {
          kind: "review_limit_reached",
          agentSessionId,
          issueIdentifier: session.issueIdentifier || "",
          projectKey: session.projectKey || null,
          githubRepo: ghEvent.repo || session.githubRepo || session.prRepo || null,
          prUrl: session.prUrl || ghEvent.prUrl || null,
          attempts: prevAttempts,
          maxRounds,
        },
      });
      return;
    }

    const attempts = prevAttempts + 1;
    const wasActive = session?.status === "active";
    const turnSeq = Number(session.turnSeq || 0) + 1;
    const externalUrls = mergeExternalUrls(baseUrls, [
      { label: `PR #${ghEvent.prNumber}`, url: ghEvent.prUrl },
    ]);
    await store.upsertSession(agentSessionId, {
      prUrl: ghEvent.prUrl,
      prRepo: ghEvent.repo,
      prNumber: ghEvent.prNumber,
      ...(ghEvent.branch ? { prBranch: ghEvent.branch } : {}),
      reviewFixAttempts: attempts,
      externalUrls,
      status: isClaudeRoutineSession || wasActive ? "active" : "queued_followup",
      turnSeq,
      terminalTurnSeq: null,
      lastActivityType: null,
    });
    await safeUpdateSession(linearClient, { id: agentSessionId, externalUrls });

    if (isClaudeRoutineSession) {
      await dispatchClaudeRoutineGitHubFeedback({
        ghEvent,
        session,
        app,
        cfg,
        store,
        publicBaseUrl,
        attempts,
        maxRounds,
        baseUrls: externalUrls,
        turnSeq,
        fetchImpl,
      });
      return;
    }

    await safeCreateActivity(linearClient, {
      agentSessionId,
      content: {
        type: "thought",
        body: `💬 Received PR #${ghEvent.prNumber} review feedback (@${ghEvent.reviewer}) — queued cloud session resume (attempt ${attempts}/${maxRounds})...`,
      },
    });

    await store.enqueueJob({
      agentSessionId,
      kind: "github_feedback",
      target,
      payload: {
        ghEvent,
        attempts,
        maxRounds,
        turnSeq,
        sessionCallback: buildSessionCallback(publicBaseUrl, callbackSecret, agentSessionId, turnSeq),
        ...(wasActive ? { preserveActiveOnFailure: true } : {}),
      },
    });
  }
}

async function handleCloudSessionCallback({
  request,
  rawSessionId,
  cfg,
  store,
  apps,
  fetchImpl = fetch,
  ctx = null,
  pmWebhookOptions = {},
}) {
  let agentSessionId = "";
  try {
    agentSessionId = decodeURIComponent(rawSessionId).trim();
  } catch {
    return Response.json({ ok: false, error: "Malformed agentSessionId" }, { status: 400 });
  }
  if (!agentSessionId) {
    return Response.json({ ok: false, error: "Missing agentSessionId" }, { status: 400 });
  }

  const existingSession = await store.getSession(agentSessionId);
  const app = resolveAppForSession(apps, existingSession);
  const { linearClient, callbackSecret } = app;
  if (!callbackSecret) {
    return Response.json(
      { ok: false, error: "Callback signing secret is not configured" },
      { status: 500 }
    );
  }

  const authHeader = request.headers.get("authorization") || "";
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = bearerMatch ? bearerMatch[1].trim() : "";
  const tokenCheck = parseAndVerifySessionCallbackToken({
    agentSessionId,
    token,
    secret: callbackSecret,
  });
  if (!token || !tokenCheck.valid) {
    return Response.json(
      { ok: false, error: "Unauthorized session callback token" },
      { status: 401 }
    );
  }

  if (existingSession?.status === "stopped") {
    return Response.json(
      { ok: false, stopped: true, error: "Session has been stopped" },
      { status: 409 }
    );
  }
  const currentTurnSeq = Number(existingSession?.turnSeq || 0);
  if (tokenCheck.turnSeq && currentTurnSeq > tokenCheck.turnSeq) {
    return Response.json(
      {
        ok: false,
        staleTurn: true,
        terminal: true,
        error: `Stale callback turn (${tokenCheck.turnSeq} < ${currentTurnSeq})`,
      },
      { status: 409 }
    );
  }
  if (
    existingSession?.status === "complete" ||
    existingSession?.status === "error"
  ) {
    return Response.json(
      {
        ok: false,
        terminal: true,
        status: existingSession.status,
        error: `Session has already reached terminal state (${existingSession.status})`,
      },
      { status: 409 }
    );
  }

  const rawBody = await readBoundedBytes(request);
  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }

  const allowedTypes = new Set(["thought", "action", "elicitation", "response", "error"]);
  const type = typeof payload?.type === "string" ? payload.type.trim() : "";
  if (!allowedTypes.has(type)) {
    return Response.json({ ok: false, error: `Invalid activity type "${type}"` }, { status: 400 });
  }
  if (
    existingSession?.status === "awaiting_clarification" &&
    (type === "thought" || type === "action")
  ) {
    return Response.json(
      {
        ok: false,
        terminal: true,
        status: existingSession.status,
        error: `Session is awaiting clarification; late ${type} activity rejected`,
      },
      { status: 409 }
    );
  }

  let content;
  if (type === "action") {
    const actionName = typeof payload.action === "string" ? payload.action.trim() : "";
    if (!actionName) {
      return Response.json(
        { ok: false, error: "Action activity requires non-empty action" },
        { status: 400 }
      );
    }
    content = { type: "action", action: actionName };
    if (typeof payload.parameter === "string") content.parameter = payload.parameter;
    if (typeof payload.result === "string") content.result = payload.result;
  } else {
    const bodyText = typeof payload?.body === "string" ? payload.body.trim() : "";
    if (!bodyText) {
      return Response.json(
        { ok: false, error: `${type} activity requires non-empty body` },
        { status: 400 }
      );
    }
    content = { type, body: bodyText };
  }

  const prCandidateText = [
    typeof payload.prUrl === "string" ? payload.prUrl : "",
    Array.isArray(payload.externalUrls)
      ? payload.externalUrls.map((u) => u?.url).filter(Boolean).join("\n")
      : "",
    payload.body,
    payload.parameter,
    payload.result,
  ]
    .filter(Boolean)
    .join("\n");
  const extractedPrs = extractPullRequestUrls(prCandidateText);
  const urlAdditions = [
    ...(Array.isArray(payload.externalUrls) ? payload.externalUrls : []),
    ...extractedPrs.map((pr) => ({ label: `PR #${pr.prNumber}`, url: pr.url })),
  ];

  let mergedExternalUrls;
  const sessionPatch = {};
  if (typeof payload.prBranch === "string" && payload.prBranch.trim()) {
    sessionPatch.prBranch = payload.prBranch.trim();
  }
  if (urlAdditions.length > 0) {
    const defaultExternal = resolveDefaultExternalUrl(existingSession);
    const baseUrls =
      Array.isArray(existingSession?.externalUrls) && existingSession.externalUrls.length > 0
        ? existingSession.externalUrls
        : defaultExternal
          ? [defaultExternal]
          : [];
    mergedExternalUrls = mergeExternalUrls(baseUrls, urlAdditions);
    sessionPatch.externalUrls = mergedExternalUrls;
    if (extractedPrs.length > 0) {
      const latestPr = extractedPrs[extractedPrs.length - 1];
      sessionPatch.prUrl = latestPr.url;
      sessionPatch.prRepo = latestPr.repo;
      sessionPatch.prNumber = latestPr.prNumber;
    }
  }

  if (
    payload.plan !== undefined ||
    mergedExternalUrls !== undefined ||
    payload.summary !== undefined
  ) {
    await safeUpdateSession(linearClient, {
      id: agentSessionId,
      plan: payload.plan,
      externalUrls: mergedExternalUrls,
      summary: payload.summary,
    });
  }

  const sanitizedContent = sanitizeActivityContent(content);
  const act = await linearClient.createAgentActivity({
    agentSessionId,
    content: sanitizedContent,
    ephemeral: typeof payload.ephemeral === "boolean" ? payload.ephemeral : undefined,
  });

  const statusMap = {
    response: "complete",
    error: "error",
    elicitation: "awaiting_clarification",
    thought: "active",
    action: "active",
  };
  const isTerminalType = type === "response" || type === "error" || type === "elicitation";
  const latestAfterPost = await store.getSession(agentSessionId);
  const latestTurnSeq = Number(latestAfterPost?.turnSeq || 0);
  const effectiveTurnSeq = tokenCheck.turnSeq || currentTurnSeq || latestTurnSeq || null;
  const supersededByStopOrTurn =
    latestAfterPost?.status === "stopped" ||
    (effectiveTurnSeq && latestTurnSeq > effectiveTurnSeq) ||
    (!isTerminalType &&
      (latestAfterPost?.status === "complete" ||
        latestAfterPost?.status === "error" ||
        latestAfterPost?.status === "awaiting_clarification"));

  if (supersededByStopOrTurn) {
    if (Object.keys(sessionPatch).length > 0) {
      await store.upsertSession(agentSessionId, sessionPatch);
    }
  } else {
    await store.upsertSession(agentSessionId, {
      ...sessionPatch,
      status: statusMap[type],
      lastActivityType: type,
      ...(isTerminalType && effectiveTurnSeq ? { terminalTurnSeq: effectiveTurnSeq } : {}),
      ...(type === "response" ? { completionSource: "callback" } : {}),
    });
  }

  if (type === "response") {
    scheduleBackground(
      ctx,
      maybeAutoTransitionIssueState({
        linearClient,
        issueId: existingSession?.issueId,
        phase: "complete",
        cfg,
      })
    );
  }

  if (type === "response" || type === "error" || type === "elicitation") {
    scheduleBackground(
      ctx,
      notifyPmWebhook({
        cfg,
        fetchImpl,
        ...pmWebhookOptions,
        event: {
          kind: `agent_${type}`,
          agentSessionId,
          issueIdentifier: existingSession?.issueIdentifier || "",
          projectKey: existingSession?.projectKey || null,
          githubRepo:
            sessionPatch.prRepo || existingSession?.githubRepo || existingSession?.prRepo || null,
          prUrl: sessionPatch.prUrl || existingSession?.prUrl || null,
          summary: String(content.body || "").slice(0, 600),
        },
      })
    );
  }

  return Response.json({
    ok: true,
    agentSessionId,
    type,
    agentActivityId: act?.agentActivity?.id || null,
  });
}

async function handleRunnerApi({
  request,
  url,
  cfg,
  store,
  apps,
  fetchImpl = fetch,
  ctx = null,
  pmWebhookOptions = {},
}) {
  const rawBody = await readBoundedBytes(request);
  let body = {};
  if (rawBody.length > 0) {
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
    }
  }

  if (url.pathname === "/api/runner/poll") {
    const runnerId = String(body.runnerId || "local-runner");
    const targets = Array.from(
      new Set(
        (Array.isArray(body.targets) && body.targets.length > 0 ? body.targets : ["cloud"])
          .map((t) => String(t || "").trim().toLowerCase())
          .filter(Boolean)
      )
    );
    const activeTargets = targets.length > 0 ? targets : ["cloud"];

    for (const tgt of activeTargets) {
      await store.recordRunnerHeartbeat({
        runnerId,
        activeWatchers: Number(body.activeWatchers || 0),
        projectsCount: Number(body.projectsCount || 0),
        target: tgt,
      });
    }

    if (Array.isArray(body.activeJobIds) && body.activeJobIds.length > 0) {
      await store.extendJobLeases({
        runnerId,
        jobIds: body.activeJobIds,
      });
    }

    const rawJobs = await store.claimJobs({
      runnerId,
      maxJobs: body.maxJobs !== undefined ? Number(body.maxJobs) : 2,
      targets: activeTargets,
    });
    if (Array.isArray(rawJobs.deadLettered) && rawJobs.deadLettered.length > 0) {
      for (const dl of rawJobs.deadLettered) {
        if (dl.kind === "stop_session" || !dl.agentSessionId) continue;
        scheduleBackground(
          ctx,
          (async () => {
            const sess = await store.getSession(dl.agentSessionId);
            if (
              !sess ||
              sess.status === "stopped" ||
              sess.status === "complete" ||
              sess.status === "error" ||
              sess.status === "awaiting_clarification"
            ) {
              return;
            }
            const dlApp = resolveAppForSession(apps, sess);
            await store.upsertSession(dl.agentSessionId, {
              status: "error",
              lastActivityType: "error",
              ...(sess.turnSeq ? { terminalTurnSeq: sess.turnSeq } : {}),
              lastError: "Runner job exceeded maximum claim attempts (5)",
            });
            await safeCreateActivity(dlApp.linearClient, {
              agentSessionId: dl.agentSessionId,
              content: {
                type: "error",
                body: "❌ Runner job failed after 5 repeated claim/lease timeout attempts. Please retry in Linear.",
              },
            });
          })()
        );
      }
    }
    const jobs = [];
    for (const job of rawJobs) {
      const session = await store.getSession(job.agentSessionId);
      jobs.push({ ...job, session });
    }

    const stopWatcherSessionIds = [];
    for (const sid of Array.isArray(body.activeSessionIds) ? body.activeSessionIds : []) {
      const s = await store.getSession(sid);
      if (!s || s.status !== "active") {
        stopWatcherSessionIds.push(sid);
      }
    }

    let activeSessions;
    if (body.hydrateActiveSessions === true) {
      const maxAgeMs =
        Number.isFinite(Number(body.watcherMaxDurationSec)) &&
        Number(body.watcherMaxDurationSec) > 0
          ? Number(body.watcherMaxDurationSec) * 1000
          : 7_200_000;
      const limit =
        Number.isFinite(Number(body.watcherMaxConcurrent)) &&
        Number(body.watcherMaxConcurrent) > 0
          ? Math.min(20, Number(body.watcherMaxConcurrent))
          : 4;
      const watchable = await store.listActiveWatchableSessions({
        maxAgeMs,
        limit,
        targets: activeTargets,
      });
      activeSessions = watchable.map((s) => ({
        linearSessionId: s.linearSessionId,
        agyConversationId: s.agyConversationId,
        issueIdentifier: s.issueIdentifier || "",
        ...(s.prUrl ? { prUrl: s.prUrl } : {}),
        ...(s.prRepo ? { prRepo: s.prRepo } : {}),
        ...(s.prNumber !== undefined ? { prNumber: s.prNumber } : {}),
        ...(Array.isArray(s.externalUrls) ? { externalUrls: s.externalUrls } : {}),
        ...(s.resolvedMode ? { resolvedMode: s.resolvedMode } : {}),
        ...(s.memoryBank ? { memoryBank: s.memoryBank } : {}),
        ...(s.lastMirroredTextHash ? { lastMirroredTextHash: s.lastMirroredTextHash } : {}),
        ...(s.lastPromptAnchor ? { lastPromptAnchor: s.lastPromptAnchor } : {}),
        ...(s.lastPromptTail ? { lastPromptTail: s.lastPromptTail } : {}),
        ...(s.turnSeq ? { turnSeq: s.turnSeq } : {}),
        ...(s.completionSource ? { completionSource: s.completionSource } : {}),
        status: s.status,
        updatedAt: s.updatedAt,
      }));
    }

    return Response.json({
      ok: true,
      jobs,
      stopWatcherSessionIds,
      ...(activeSessions !== undefined ? { activeSessions } : {}),
    });
  }

  const completeMatch = url.pathname.match(/^\/api\/runner\/jobs\/([^/]+)\/complete$/);
  if (completeMatch) {
    let jobId = "";
    try {
      jobId = decodeURIComponent(completeMatch[1]).trim();
    } catch {
      return Response.json({ ok: false, error: "Malformed jobId" }, { status: 400 });
    }
    const agentSessionId = String(body.agentSessionId || "").trim();
    const existingJob = await store.getJob(jobId);
    const completion = await store.completeJob(jobId, {
      status: body.status === "failed" ? "failed" : "completed",
      lastError: body.lastError || null,
      runnerId: body.runnerId || null,
    });

    if (
      !completion.applied &&
      existingJob &&
      (existingJob.status === "completed" ||
        existingJob.status === "failed" ||
        existingJob.status === "cancelled" ||
        (existingJob.status === "claimed" &&
          body.runnerId &&
          existingJob.claimedBy &&
          existingJob.claimedBy !== String(body.runnerId).trim()))
    ) {
      const cur = agentSessionId ? await store.getSession(agentSessionId) : null;
      return Response.json({
        ok: true,
        staleCompletion: true,
        sessionStopped: cur?.status === "stopped",
        sessionAlreadyTerminal: Boolean(
          cur &&
            (cur.status === "complete" ||
              cur.status === "error" ||
              cur.status === "awaiting_clarification")
        ),
      });
    }

    const TERMINAL_STATUSES = new Set(["complete", "error", "awaiting_clarification"]);
    const TERMINAL_ACTIVITIES = new Set(["response", "error", "elicitation"]);

    let sessionStopped = false;
    let sessionAlreadyTerminal = false;
    if (agentSessionId) {
      const current = await store.getSession(agentSessionId);
      const sessionApp = resolveAppForSession(apps, current);
      if (current?.status === "stopped") {
        sessionStopped = true;
        const newConv = body.sessionPatch?.agyConversationId || null;
        const effectiveConv = newConv || current.agyConversationId || null;
        if (newConv && newConv !== current.agyConversationId) {
          await store.upsertSession(agentSessionId, {
            agyConversationId: newConv,
            status: "stopped",
          });
        }
        const isWorkJob =
          existingJob?.kind === "dispatch_linear" || existingJob?.kind === "github_feedback";
        const isRemoteLaunchOrResume =
          isWorkJob &&
          body.status !== "failed" &&
          body.sessionPatch?.execution !== "local" &&
          body.sessionPatch?.execution !== "local-cli" &&
          Boolean(effectiveConv);
        if (
          (newConv && newConv !== current.agyConversationId) ||
          isRemoteLaunchOrResume
        ) {
          await store.enqueueJob({
            agentSessionId,
            kind: "stop_session",
            target: current?.target || sessionApp.target,
            payload: {
              agentSessionId,
              conversationId: effectiveConv,
              issueIdentifier: current.issueIdentifier || "",
            },
          });
        }
      } else {
        const currentUpdatedMs = Date.parse(current?.updatedAt || "");
        const jobCreatedMs = Number(existingJob?.createdAt || 0);
        const jobTurnSeq = Number(existingJob?.payload?.turnSeq || 0);
        const terminalTurnSeq = Number(current?.terminalTurnSeq || 0);
        const currentTurnSeq = Number(current?.turnSeq || 0);
        const hasTurnEpoch = jobTurnSeq > 0;
        const isTurnSuperseded = hasTurnEpoch && currentTurnSeq > jobTurnSeq;
        sessionAlreadyTerminal = Boolean(
          current &&
            TERMINAL_STATUSES.has(current.status) &&
            TERMINAL_ACTIVITIES.has(current.lastActivityType) &&
            (hasTurnEpoch
              ? terminalTurnSeq >= jobTurnSeq
              : !jobCreatedMs || (Number.isFinite(currentUpdatedMs) && currentUpdatedMs >= jobCreatedMs))
        );

        const existingUrls =
          Array.isArray(current?.externalUrls) && current.externalUrls.length > 0
            ? current.externalUrls
            : [];
        const preserveActiveOnFailure = Boolean(
          body.status === "failed" &&
            current?.status === "active" &&
            (body.preserveActiveSession === true ||
              existingJob?.payload?.preserveActiveOnFailure === true)
        );

        if (body.sessionPatch && typeof body.sessionPatch === "object") {
          const patchToApply =
            sessionAlreadyTerminal || isTurnSuperseded
              ? Object.fromEntries(
                  Object.entries(body.sessionPatch).filter(
                    ([key]) =>
                      key !== "status" &&
                      key !== "lastActivityType" &&
                      key !== "lastError" &&
                      key !== "turnSeq" &&
                      key !== "terminalTurnSeq"
                  )
                )
              : { ...body.sessionPatch };
          if (preserveActiveOnFailure && patchToApply.status === "error") {
            patchToApply.status = "active";
          }
          if (
            !sessionAlreadyTerminal &&
            !isTurnSuperseded &&
            hasTurnEpoch &&
            TERMINAL_STATUSES.has(patchToApply.status) &&
            patchToApply.terminalTurnSeq === undefined
          ) {
            patchToApply.terminalTurnSeq = jobTurnSeq;
          }
          if (existingUrls.length > 0 && Array.isArray(patchToApply.externalUrls)) {
            patchToApply.externalUrls = mergeExternalUrls(existingUrls, patchToApply.externalUrls);
          }
          if (Object.keys(patchToApply).length > 0) {
            await store.upsertSession(agentSessionId, patchToApply);
          }
        }
        if (body.sessionUpdate && typeof body.sessionUpdate === "object") {
          const updatePayload = { ...body.sessionUpdate };
          let skipSessionUpdate = false;
          if (existingUrls.length > 0 && Array.isArray(updatePayload.externalUrls)) {
            const mergedUpdateUrls = mergeExternalUrls(existingUrls, updatePayload.externalUrls);
            updatePayload.externalUrls = mergedUpdateUrls;
            const existingSet = new Set(
              existingUrls.map((u) => String(u?.url || "").trim().toLowerCase())
            );
            const addsNewUrl = mergedUpdateUrls.some(
              (u) => !existingSet.has(String(u?.url || "").trim().toLowerCase())
            );
            if (
              (sessionAlreadyTerminal || isTurnSuperseded) &&
              !addsNewUrl &&
              updatePayload.plan === undefined &&
              updatePayload.summary === undefined
            ) {
              skipSessionUpdate = true;
            }
          }
          if (!skipSessionUpdate) {
            await safeUpdateSession(sessionApp.linearClient, {
              id: agentSessionId,
              ...updatePayload,
            });
          }
        }
        if (
          !sessionAlreadyTerminal &&
          !isTurnSuperseded &&
          body.linearActivity &&
          typeof body.linearActivity === "object"
        ) {
          const activityPayload =
            preserveActiveOnFailure && body.linearActivity?.content?.type === "error"
              ? {
                  ...body.linearActivity,
                  content: {
                    ...body.linearActivity.content,
                    type: "thought",
                  },
                }
              : body.linearActivity;
          const actResult = await safeCreateActivity(sessionApp.linearClient, {
            agentSessionId,
            ...activityPayload,
          });
          const actType = activityPayload?.content?.type;
          if (actResult) {
            if (actType === "response") {
              scheduleBackground(
                ctx,
                maybeAutoTransitionIssueState({
                  linearClient: sessionApp.linearClient,
                  issueId: body.sessionPatch?.issueId || current?.issueId,
                  phase: "complete",
                  cfg,
                })
              );
            }
            if (actType === "response" || actType === "error" || actType === "elicitation") {
              scheduleBackground(
                ctx,
                notifyPmWebhook({
                  cfg,
                  fetchImpl,
                  ...pmWebhookOptions,
                  event: {
                    kind: `agent_${actType}`,
                    agentSessionId,
                    issueIdentifier:
                      body.sessionPatch?.issueIdentifier || current?.issueIdentifier || "",
                    projectKey: body.sessionPatch?.projectKey || current?.projectKey || null,
                    githubRepo:
                      body.sessionPatch?.githubRepo ||
                      body.sessionPatch?.prRepo ||
                      current?.githubRepo ||
                      current?.prRepo ||
                      null,
                    prUrl: body.sessionPatch?.prUrl || current?.prUrl || null,
                    summary: String(body.linearActivity?.content?.body || "").slice(0, 600),
                  },
                })
              );
            }
          }
        }
      }
    }

    return Response.json({ ok: true, sessionStopped, sessionAlreadyTerminal });
  }

  const proxyActMatch = url.pathname.match(/^\/api\/runner\/sessions\/([^/]+)\/activity$/);
  if (proxyActMatch) {
    let agentSessionId = "";
    try {
      agentSessionId = decodeURIComponent(proxyActMatch[1]).trim();
    } catch {
      return Response.json({ ok: false, error: "Malformed agentSessionId" }, { status: 400 });
    }
    const current = await store.getSession(agentSessionId);
    const sessionApp = resolveAppForSession(apps, current);
    if (current?.status === "stopped") {
      return Response.json(
        { ok: false, stopped: true, error: "Session has been stopped" },
        { status: 409 }
      );
    }
    const isCurrentTerminal =
      current?.status === "complete" ||
      current?.status === "error" ||
      current?.status === "awaiting_clarification";
    if (body.activity && typeof body.activity === "object" && isCurrentTerminal) {
      return Response.json(
        {
          ok: false,
          terminal: true,
          status: current.status,
          error: `Session has already reached terminal state (${current.status})`,
        },
        { status: 409 }
      );
    }

    const existingUrls =
      Array.isArray(current?.externalUrls) && current.externalUrls.length > 0
        ? current.externalUrls
        : [];
    let mergedSessionUpdate = body.sessionUpdate;
    if (body.sessionUpdate && typeof body.sessionUpdate === "object") {
      mergedSessionUpdate = { ...body.sessionUpdate };
      if (existingUrls.length > 0 && Array.isArray(mergedSessionUpdate.externalUrls)) {
        mergedSessionUpdate.externalUrls = mergeExternalUrls(
          existingUrls,
          mergedSessionUpdate.externalUrls
        );
      }
      await safeUpdateSession(sessionApp.linearClient, {
        id: agentSessionId,
        ...mergedSessionUpdate,
      });
    }
    let agentActivityId = null;
    if (body.activity && typeof body.activity === "object") {
      const act = await sessionApp.linearClient.createAgentActivity({
        agentSessionId,
        content: sanitizeActivityContent(body.activity.content),
        ephemeral: body.activity.ephemeral,
      });
      agentActivityId = act?.agentActivity?.id || null;
    }

    const actType = body.activity?.content?.type;
    const derivedPatch = {};
    if (actType === "response" || actType === "error" || actType === "elicitation") {
      const statusByType = {
        response: "complete",
        error: "error",
        elicitation: "awaiting_clarification",
      };
      derivedPatch.status = statusByType[actType];
      derivedPatch.lastActivityType = actType;
      if (current?.turnSeq) {
        derivedPatch.terminalTurnSeq = current.turnSeq;
      }
    }
    const combinedPatch = {
      ...derivedPatch,
      ...(body.sessionPatch && typeof body.sessionPatch === "object" ? body.sessionPatch : {}),
    };
    if (existingUrls.length > 0 && Array.isArray(combinedPatch.externalUrls)) {
      combinedPatch.externalUrls = mergeExternalUrls(existingUrls, combinedPatch.externalUrls);
    }
    if (Object.keys(combinedPatch).length > 0) {
      const latestBeforePatch = await store.getSession(agentSessionId);
      if (latestBeforePatch?.status === "stopped") {
        delete combinedPatch.status;
        delete combinedPatch.lastActivityType;
        delete combinedPatch.terminalTurnSeq;
      }
      if (Object.keys(combinedPatch).length > 0) {
        await store.upsertSession(agentSessionId, combinedPatch);
      }
    }
    if (body.activity && typeof body.activity === "object") {
      if (actType === "response") {
        scheduleBackground(
          ctx,
          maybeAutoTransitionIssueState({
            linearClient: sessionApp.linearClient,
            issueId: combinedPatch.issueId || current?.issueId,
            phase: "complete",
            cfg,
          })
        );
      }
      if (actType === "response" || actType === "error" || actType === "elicitation") {
        scheduleBackground(
          ctx,
          notifyPmWebhook({
            cfg,
            fetchImpl,
            ...pmWebhookOptions,
            event: {
              kind: `agent_${actType}`,
              agentSessionId,
              issueIdentifier: combinedPatch.issueIdentifier || current?.issueIdentifier || "",
              projectKey: combinedPatch.projectKey || current?.projectKey || null,
              githubRepo:
                combinedPatch.githubRepo ||
                combinedPatch.prRepo ||
                current?.githubRepo ||
                current?.prRepo ||
                null,
              prUrl: combinedPatch.prUrl || current?.prUrl || null,
              summary: String(body.activity?.content?.body || "").slice(0, 600),
            },
          })
        );
      }
    }

    return Response.json({ ok: true, agentActivityId });
  }

  if (url.pathname === "/api/runner/bootstrap") {
    let tokenImported = false;
    if (body.token && typeof body.token === "object" && body.token.accessToken) {
      const targetApp = resolveAppForSession(apps, body);
      await targetApp.tokenStore.save(body.token);
      tokenImported = true;
    }
    let sessionsImported = 0;
    const rawSessions = Array.isArray(body.sessions) ? body.sessions : [];
    for (const sess of rawSessions) {
      const sid = sess?.linearSessionId || sess?.agentSessionId;
      if (sid) {
        await store.upsertSession(sid, sess);
        sessionsImported += 1;
      }
    }
    return Response.json({ ok: true, tokenImported, sessionsImported });
  }

  return Response.json({ ok: false, error: "Unknown runner endpoint" }, { status: 404 });
}

async function safeCreateActivity(linearClient, args) {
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

async function safeUpdateSession(linearClient, args) {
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

export default {
  fetch: createEdgeWorkerHandler(),
};

import { parseGitHubEvent, verifyGitHubWebhook } from "../github-webhook.mjs";
import {
  buildAuthorizeUrl,
  exchangeAuthorizationCode,
  LinearTokenManager,
} from "../linear-auth.mjs";
import { LinearClient } from "../linear-client.mjs";
import {
  isAutomatedActor,
  parseAgentSessionEvent,
  verifyLinearWebhook,
} from "../webhook.mjs";
import { handleCloudSessionCallback } from "./callbacks.mjs";
import { resolveRoutineFireUrl } from "./claude-routine.mjs";
import {
  D1BridgeStore,
  D1OAuthStateStore,
  D1TokenStore,
  ensureEdgeSchema,
} from "./d1-store.mjs";
import {
  escapeHtml,
  htmlResponse,
  logError,
  logInfo,
  maybeAutoTransitionIssueState,
  notifyPmWebhook,
  pickWorkflowState,
  readBoundedBytes,
  resolveEnvConfig,
  resolvePmWebhookTarget,
  resolvePublicBaseUrl,
  scheduleBackground,
  verifyBearerSecret,
} from "./http-utils.mjs";
import { handleRunnerApi } from "./runner-api.mjs";
import { processGitHubWebhookOnEdge, processLinearWebhookOnEdge } from "./webhooks.mjs";

export {
  maybeAutoTransitionIssueState,
  notifyPmWebhook,
  pickWorkflowState,
  resolvePmWebhookTarget,
  verifyBearerSecret,
};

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
          return Response.json(
            { ok: false, error: `Unknown app "${appRoute.appKey}"` },
            { status: 404 }
          );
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
            return htmlResponse(
              400,
              `<h1>Linear Authorization Failed</h1><p>${escapeHtml(desc)}</p>`
            );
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

export default {
  fetch: createEdgeWorkerHandler(),
};

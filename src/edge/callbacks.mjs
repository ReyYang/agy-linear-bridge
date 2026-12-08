import { extractPullRequestUrls, mergeExternalUrls } from "../github-webhook.mjs";
import {
  ACTIVITY_TYPE_TO_STATUS,
  evaluateCloudCallbackGuard,
  isStoppedStatus,
  isTerminalDoneStatus,
  TERMINAL_ACTIVITY_TYPES,
} from "../session-state.mjs";
import { parseAndVerifySessionCallbackToken } from "../webhook.mjs";
import {
  maybeAutoTransitionIssueState,
  notifyPmWebhook,
  readBoundedBytes,
  resolveAppForSession,
  resolveDefaultExternalUrl,
  safeUpdateSession,
  sanitizeActivityContent,
  scheduleBackground,
} from "./http-utils.mjs";

export async function handleCloudSessionCallback({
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

  const preGuard = evaluateCloudCallbackGuard(existingSession, {
    tokenTurnSeq: tokenCheck.turnSeq,
  });
  if (!preGuard.allowed) {
    return Response.json(preGuard.body, { status: preGuard.status });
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

  const typeGuard = evaluateCloudCallbackGuard(existingSession, {
    tokenTurnSeq: tokenCheck.turnSeq,
    activityType: type,
  });
  if (!typeGuard.allowed) {
    return Response.json(typeGuard.body, { status: typeGuard.status });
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

  const currentTurnSeq = Number(existingSession?.turnSeq || 0);
  const isTerminalType = TERMINAL_ACTIVITY_TYPES.has(type);
  const latestAfterPost = await store.getSession(agentSessionId);
  const latestTurnSeq = Number(latestAfterPost?.turnSeq || 0);
  const effectiveTurnSeq = tokenCheck.turnSeq || currentTurnSeq || latestTurnSeq || null;
  const supersededByStopOrTurn =
    isStoppedStatus(latestAfterPost?.status) ||
    (effectiveTurnSeq && latestTurnSeq > effectiveTurnSeq) ||
    (!isTerminalType && isTerminalDoneStatus(latestAfterPost?.status));

  if (supersededByStopOrTurn) {
    if (Object.keys(sessionPatch).length > 0) {
      await store.upsertSession(agentSessionId, sessionPatch);
    }
  } else {
    await store.upsertSession(agentSessionId, {
      ...sessionPatch,
      status: ACTIVITY_TYPE_TO_STATUS[type],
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

  if (isTerminalType) {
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

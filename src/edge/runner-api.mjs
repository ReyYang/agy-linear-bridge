import { mergeExternalUrls } from "../github-webhook.mjs";
import {
  evaluateJobCompletionState,
  evaluatePollStopDirectives,
  evaluateRunnerActivityGuard,
  isLocalExecutionMode,
  isStoppedStatus,
  isTerminalDoneStatus,
  isTerminalOrStoppedStatus,
  SESSION_STATUS,
  TERMINAL_ACTIVITY_TO_STATUS,
  TERMINAL_ACTIVITY_TYPES,
} from "../session-state.mjs";
import {
  maybeAutoTransitionIssueState,
  notifyPmWebhook,
  readBoundedBytes,
  resolveAppForSession,
  safeCreateActivity,
  safeUpdateSession,
  sanitizeActivityContent,
  scheduleBackground,
} from "./http-utils.mjs";

export async function handleRunnerApi({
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
    const runnerId = String(body.runnerId || "runner").trim();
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
            if (!sess || isTerminalOrStoppedStatus(sess.status)) {
              return;
            }
            const dlApp = resolveAppForSession(apps, sess);
            await store.upsertSession(dl.agentSessionId, {
              status: SESSION_STATUS.ERROR,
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

    const { stopWatcherSessionIds, stopLocalSessionIds } = await evaluatePollStopDirectives({
      activeWatcherSessionIds: body.activeWatcherSessionIds,
      activeLocalSessionIds: body.activeLocalSessionIds,
      legacyActiveSessionIds: body.activeSessionIds,
      getSession: (sid) => store.getSession(sid),
    });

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
      stopLocalSessionIds,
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
        sessionStopped: isStoppedStatus(cur?.status),
        sessionAlreadyTerminal: Boolean(cur && isTerminalDoneStatus(cur.status)),
      });
    }

    let sessionStopped = false;
    let sessionAlreadyTerminal = false;
    if (agentSessionId) {
      const current = await store.getSession(agentSessionId);
      const sessionApp = resolveAppForSession(apps, current);
      if (isStoppedStatus(current?.status)) {
        sessionStopped = true;
        const newConv = body.sessionPatch?.agyConversationId || null;
        const effectiveConv = newConv || current.agyConversationId || null;
        if (newConv && newConv !== current.agyConversationId) {
          await store.upsertSession(agentSessionId, {
            agyConversationId: newConv,
            status: SESSION_STATUS.STOPPED,
          });
        }
        const isWorkJob =
          existingJob?.kind === "dispatch_linear" || existingJob?.kind === "github_feedback";
        const isRemoteLaunchOrResume =
          isWorkJob &&
          body.status !== "failed" &&
          !isLocalExecutionMode(body.sessionPatch?.execution) &&
          Boolean(effectiveConv);
        if ((newConv && newConv !== current.agyConversationId) || isRemoteLaunchOrResume) {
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
        const hasPendingWorkJob =
          typeof store.hasPendingWorkJobForSession === "function"
            ? await store.hasPendingWorkJobForSession(agentSessionId, { excludeJobId: jobId })
            : false;

        const evalState = evaluateJobCompletionState({
          currentSession: current,
          existingJob,
          completionBody: body,
          hasPendingWorkJob,
        });
        sessionAlreadyTerminal = evalState.sessionAlreadyTerminal;
        const {
          jobTurnSeq,
          hasTurnEpoch,
          isTurnSuperseded,
          emitSupersededLocalProgress,
          preserveActiveOnFailure,
        } = evalState;

        const existingUrls =
          Array.isArray(current?.externalUrls) && current.externalUrls.length > 0
            ? current.externalUrls
            : [];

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
          if (emitSupersededLocalProgress) {
            // Keep D1 in queued_followup so the queued follow-up job picks up this turn's conversationId.
            patchToApply.status = SESSION_STATUS.QUEUED_FOLLOWUP;
          }
          if (preserveActiveOnFailure && patchToApply.status === SESSION_STATUS.ERROR) {
            patchToApply.status = SESSION_STATUS.ACTIVE;
          }
          if (
            !sessionAlreadyTerminal &&
            !isTurnSuperseded &&
            hasTurnEpoch &&
            isTerminalDoneStatus(patchToApply.status) &&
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
          (!isTurnSuperseded || emitSupersededLocalProgress) &&
          body.linearActivity &&
          typeof body.linearActivity === "object"
        ) {
          const shouldDowngradeToThought =
            (preserveActiveOnFailure && body.linearActivity?.content?.type === "error") ||
            (emitSupersededLocalProgress &&
              TERMINAL_ACTIVITY_TYPES.has(body.linearActivity?.content?.type));
          const activityPayload = shouldDowngradeToThought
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
          if (actResult && !emitSupersededLocalProgress) {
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
            if (TERMINAL_ACTIVITY_TYPES.has(actType)) {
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
    const guard = evaluateRunnerActivityGuard(current, body.activity);
    if (!guard.allowed) {
      return Response.json(guard.body, { status: guard.status });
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
    if (TERMINAL_ACTIVITY_TYPES.has(actType)) {
      derivedPatch.status = TERMINAL_ACTIVITY_TO_STATUS[actType];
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
      if (isStoppedStatus(latestBeforePatch?.status)) {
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
      if (TERMINAL_ACTIVITY_TYPES.has(actType)) {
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

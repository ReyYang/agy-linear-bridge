import { buildReviewGroupKey, mergeExternalUrls } from "../github-webhook.mjs";
import {
  compactIssueContextComments,
  resolveThreadRootCommentId,
} from "../issue-comments.mjs";
import { isLocalExecutionMode, isStoppedStatus, SESSION_STATUS } from "../session-state.mjs";
import {
  buildClaudeRoutineDispatchText,
  buildClaudeRoutineGitHubFeedbackText,
  fireClaudeRoutine,
  resolveRoutineFireUrl,
} from "./claude-routine.mjs";
import {
  buildSessionCallback,
  logError,
  maybeAutoTransitionIssueState,
  notifyPmWebhook,
  resolveAppForSession,
  resolveDefaultExternalUrl,
  safeCreateActivity,
  safeUpdateSession,
} from "./http-utils.mjs";

export async function loadIssueContextSafe(linearClient, event, appKey) {
  let issueContext = event.issue || {};
  if (event.issue?.id) {
    try {
      const detailed = await linearClient.getIssueContext(event.issue.id);
      if (detailed) {
        issueContext = compactIssueContextComments(detailed);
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
      status: SESSION_STATUS.ERROR,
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
    isStoppedStatus(latestBeforeFire?.status) &&
    latestBeforeFire?.stoppedAt &&
    latestBeforeFire.stoppedAt !== existing?.stoppedAt
  ) {
    return;
  }

  const isFollowUp = Boolean(
    action === "prompted" && (existing?.claudeSessionId || existing?.prUrl)
  );
  const resolvedIssueId = issueContext?.id || existing?.issueId || event.issue?.id || null;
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
    status: isFollowUp ? SESSION_STATUS.QUEUED_FOLLOWUP : SESSION_STATUS.ACTIVE,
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

  const sessionCallback = buildSessionCallback(
    publicBaseUrl,
    callbackSecret,
    agentSessionId,
    turnSeq
  );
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
      isStoppedStatus(afterFire?.status) ||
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
      status: SESSION_STATUS.ACTIVE,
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
    if (isStoppedStatus(afterErr?.status) || Number(afterErr?.turnSeq || 0) > turnSeq) {
      return;
    }
    await store.upsertSession(agentSessionId, {
      status: SESSION_STATUS.ERROR,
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

export async function processLinearWebhookOnEdge({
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
      status: SESSION_STATUS.STOPPED,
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
      status: SESSION_STATUS.COMPLETE,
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
    isStoppedStatus(latest?.status) &&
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
  const wasActive = Boolean(isFollowUp && effectiveExisting?.status === SESSION_STATUS.ACTIVE);
  const turnSeq = Number(effectiveExisting?.turnSeq || 0) + 1;

  const resolvedIssueId =
    issueContext?.id || effectiveExisting?.issueId || event.issue?.id || null;
  const suggestedBranchName =
    String(issueContext?.branchName || effectiveExisting?.suggestedBranchName || "").trim() || null;
  const threadRootCommentId =
    resolveThreadRootCommentId(event?.comment) || effectiveExisting?.threadRootCommentId || null;

  await store.upsertSession(agentSessionId, {
    appKey,
    target,
    issueId: resolvedIssueId,
    issueIdentifier:
      issueContext?.identifier || effectiveExisting?.issueIdentifier || event.issue?.identifier || null,
    ...(suggestedBranchName ? { suggestedBranchName } : {}),
    ...(threadRootCommentId ? { threadRootCommentId } : {}),
    status: wasActive
      ? SESSION_STATUS.ACTIVE
      : isFollowUp
        ? SESSION_STATUS.QUEUED_FOLLOWUP
        : SESSION_STATUS.QUEUED,
    turnSeq,
    terminalTurnSeq: null,
    lastActivityType: null,
    lastError: null,
  });

  const sessionCallback = buildSessionCallback(
    publicBaseUrl,
    callbackSecret,
    agentSessionId,
    turnSeq
  );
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
      status: SESSION_STATUS.ERROR,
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
      isStoppedStatus(afterFire?.status) ||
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
      status: SESSION_STATUS.ACTIVE,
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
    if (isStoppedStatus(afterErr?.status) || (turnSeq && Number(afterErr?.turnSeq || 0) > turnSeq)) {
      return;
    }
    await store.upsertSession(agentSessionId, {
      status: SESSION_STATUS.ERROR,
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

export async function processGitHubWebhookOnEdge({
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
  if (isStoppedStatus(session.status) && ghEvent.kind !== "pr_merged") {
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
      isLocalExecutionMode(session.execution) ||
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
        status: SESSION_STATUS.AWAITING_CLARIFICATION,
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
    const wasActive = session?.status === SESSION_STATUS.ACTIVE;
    const turnSeq = Number(session.turnSeq || 0) + 1;
    await store.upsertSession(agentSessionId, {
      ciFixAttempts: attempts,
      lastCiFixSha: ghEvent.headSha || null,
      ...(ghEvent.branch ? { prBranch: ghEvent.branch } : {}),
      status: isClaudeRoutineSession || wasActive
        ? SESSION_STATUS.ACTIVE
        : SESSION_STATUS.QUEUED_FOLLOWUP,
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
        sessionCallback: buildSessionCallback(
          publicBaseUrl,
          callbackSecret,
          agentSessionId,
          turnSeq
        ),
        ...(wasActive ? { preserveActiveOnFailure: true } : {}),
      },
    });
    return;
  }

  if (ghEvent.kind === "pr_review" || ghEvent.kind === "pr_review_comment") {
    if (
      isLocalExecutionMode(session.execution) ||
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

    const rawMax = session.workflowPolicy?.maxReviewRounds ?? cfg.github.maxReviewRounds ?? 3;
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
        status: SESSION_STATUS.AWAITING_CLARIFICATION,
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
    const wasActive = session?.status === SESSION_STATUS.ACTIVE;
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
      status: isClaudeRoutineSession || wasActive
        ? SESSION_STATUS.ACTIVE
        : SESSION_STATUS.QUEUED_FOLLOWUP,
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
        sessionCallback: buildSessionCallback(
          publicBaseUrl,
          callbackSecret,
          agentSessionId,
          turnSeq
        ),
        ...(wasActive ? { preserveActiveOnFailure: true } : {}),
      },
    });
  }
}

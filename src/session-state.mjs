/**
 * Single source of truth for Linear Agent Session lifecycle statuses and
 * Edge <-> Runner protocol guard decisions.
 *
 * All Edge handlers, D1 queries, Runners, and Watchers MUST derive
 * stop/terminal/turn-epoch decisions from these pure helpers instead of
 * hardcoding ad-hoc `status !== "active"` checks across files.
 */

export const SESSION_STATUS = Object.freeze({
  QUEUED: "queued",
  QUEUED_FOLLOWUP: "queued_followup",
  ACTIVE: "active",
  RESUMED: "resumed",
  COMPLETE: "complete",
  ERROR: "error",
  AWAITING_CLARIFICATION: "awaiting_clarification",
  STOPPED: "stopped",
});

export const TERMINAL_DONE_STATUSES = new Set([
  SESSION_STATUS.COMPLETE,
  SESSION_STATUS.ERROR,
  SESSION_STATUS.AWAITING_CLARIFICATION,
]);

export const TERMINAL_ACTIVITY_TYPES = new Set(["response", "error", "elicitation"]);

export const ACTIVITY_TYPE_TO_STATUS = Object.freeze({
  response: SESSION_STATUS.COMPLETE,
  error: SESSION_STATUS.ERROR,
  elicitation: SESSION_STATUS.AWAITING_CLARIFICATION,
  thought: SESSION_STATUS.ACTIVE,
  action: SESSION_STATUS.ACTIVE,
});

export const TERMINAL_ACTIVITY_TO_STATUS = Object.freeze({
  response: SESSION_STATUS.COMPLETE,
  error: SESSION_STATUS.ERROR,
  elicitation: SESSION_STATUS.AWAITING_CLARIFICATION,
});

export function isStoppedStatus(status) {
  return status === SESSION_STATUS.STOPPED;
}

export function isTerminalDoneStatus(status) {
  return TERMINAL_DONE_STATUSES.has(status);
}

export function isTerminalOrStoppedStatus(status) {
  return isStoppedStatus(status) || isTerminalDoneStatus(status);
}

export function isInFlightQueuedStatus(status) {
  return status === SESSION_STATUS.QUEUED || status === SESSION_STATUS.QUEUED_FOLLOWUP;
}

export function isLocalExecutionMode(execution) {
  return execution === "local" || execution === "local-cli";
}

/**
 * A remote PTY watcher should stop ONLY when the session no longer exists or
 * has explicitly reached a stopped/terminal state.
 *
 * Importantly, `queued`, `queued_followup`, `active`, and `resumed` are
 * IN-FLIGHT states and must NEVER trigger a watcher or legacy runner kill.
 */
export function isWatcherStoppableSession(session) {
  if (!session) {
    return true;
  }
  return isTerminalOrStoppedStatus(session.status);
}

/**
 * An in-flight local execution (`local-cli` / `local`) MUST ONLY be cancelled
 * from poll sync when the user explicitly stopped the session on Edge.
 *
 * Local jobs run synchronously while D1 status remains `queued` /
 * `queued_followup` until `/complete`; they never transition to `active` and
 * do not receive async cloud callbacks.
 */
export function isLocalJobStoppableSession(session) {
  return Boolean(session && isStoppedStatus(session.status));
}

/**
 * Evaluate which active watchers and in-flight local jobs should stop during
 * `/api/runner/poll`.
 *
 * Keeps backward compatibility with older runners that only send
 * `activeSessionIds` while cleanly separating watcher vs local-job channels
 * for current runners.
 */
export async function evaluatePollStopDirectives({
  activeWatcherSessionIds,
  activeLocalSessionIds,
  legacyActiveSessionIds,
  getSession,
}) {
  const watcherCandidates = Array.from(
    new Set(
      (
        Array.isArray(activeWatcherSessionIds)
          ? activeWatcherSessionIds
          : Array.isArray(legacyActiveSessionIds)
            ? legacyActiveSessionIds
            : []
      )
        .map((id) => String(id || "").trim())
        .filter(Boolean)
    )
  );
  const localCandidates = Array.from(
    new Set(
      (Array.isArray(activeLocalSessionIds) ? activeLocalSessionIds : [])
        .map((id) => String(id || "").trim())
        .filter(Boolean)
    )
  );

  const sessionCache = new Map();
  const loadSession = async (sid) => {
    if (!sessionCache.has(sid)) {
      sessionCache.set(sid, await getSession(sid));
    }
    return sessionCache.get(sid);
  };

  const stopWatcherSessionIds = [];
  for (const sid of watcherCandidates) {
    const sess = await loadSession(sid);
    if (isWatcherStoppableSession(sess)) {
      stopWatcherSessionIds.push(sid);
    }
  }

  const stopLocalSessionIds = [];
  for (const sid of localCandidates) {
    const sess = await loadSession(sid);
    if (isLocalJobStoppableSession(sess)) {
      stopLocalSessionIds.push(sid);
    }
  }

  return { stopWatcherSessionIds, stopLocalSessionIds };
}

/**
 * Guard `/api/runner/sessions/:id/activity` against writing activities to a
 * stopped or already-terminal session (which would reactivate Linear's Stop UI).
 */
export function evaluateRunnerActivityGuard(session, activity) {
  if (isStoppedStatus(session?.status)) {
    return {
      allowed: false,
      status: 409,
      body: { ok: false, stopped: true, error: "Session has been stopped" },
    };
  }
  if (activity && typeof activity === "object" && isTerminalDoneStatus(session?.status)) {
    return {
      allowed: false,
      status: 409,
      body: {
        ok: false,
        terminal: true,
        status: session.status,
        error: `Session has already reached terminal state (${session.status})`,
      },
    };
  }
  return { allowed: true };
}

/**
 * Guard `/api/sessions/:id/activity` (direct cloud callback) against stopped,
 * stale-turn, or already-terminal writes.
 */
export function evaluateCloudCallbackGuard(
  session,
  { tokenTurnSeq = null, activityType = "" } = {}
) {
  if (isStoppedStatus(session?.status)) {
    return {
      allowed: false,
      status: 409,
      body: { ok: false, stopped: true, error: "Session has been stopped" },
    };
  }
  const currentTurnSeq = Number(session?.turnSeq || 0);
  if (tokenTurnSeq && currentTurnSeq > tokenTurnSeq) {
    return {
      allowed: false,
      status: 409,
      body: {
        ok: false,
        staleTurn: true,
        terminal: true,
        error: `Stale callback turn (${tokenTurnSeq} < ${currentTurnSeq})`,
      },
    };
  }
  if (
    session?.status === SESSION_STATUS.COMPLETE ||
    session?.status === SESSION_STATUS.ERROR
  ) {
    return {
      allowed: false,
      status: 409,
      body: {
        ok: false,
        terminal: true,
        status: session.status,
        error: `Session has already reached terminal state (${session.status})`,
      },
    };
  }
  if (
    activityType &&
    session?.status === SESSION_STATUS.AWAITING_CLARIFICATION &&
    (activityType === "thought" || activityType === "action")
  ) {
    return {
      allowed: false,
      status: 409,
      body: {
        ok: false,
        terminal: true,
        status: session.status,
        error: `Session is awaiting clarification; late ${activityType} activity rejected`,
      },
    };
  }
  return { allowed: true };
}

/**
 * Determine how `/api/runner/jobs/:id/complete` should apply `sessionPatch`
 * and `linearActivity` given the current session state, turn epoch, and
 * whether a queued follow-up job is waiting behind this serialized local run.
 */
export function evaluateJobCompletionState({
  currentSession,
  existingJob,
  completionBody = {},
  hasPendingWorkJob = false,
}) {
  const currentUpdatedMs = Date.parse(currentSession?.updatedAt || "");
  const jobCreatedMs = Number(existingJob?.createdAt || 0);
  const jobTurnSeq = Number(existingJob?.payload?.turnSeq || 0);
  const terminalTurnSeq = Number(currentSession?.terminalTurnSeq || 0);
  const currentTurnSeq = Number(currentSession?.turnSeq || 0);
  const hasTurnEpoch = jobTurnSeq > 0;
  const isTurnSuperseded = hasTurnEpoch && currentTurnSeq > jobTurnSeq;

  const sessionAlreadyTerminal = Boolean(
    currentSession &&
      isTerminalDoneStatus(currentSession.status) &&
      TERMINAL_ACTIVITY_TYPES.has(currentSession.lastActivityType) &&
      (hasTurnEpoch
        ? terminalTurnSeq >= jobTurnSeq
        : !jobCreatedMs || (Number.isFinite(currentUpdatedMs) && currentUpdatedMs >= jobCreatedMs))
  );

  const isLocalCompletion = isLocalExecutionMode(
    completionBody?.sessionPatch?.execution || currentSession?.execution
  );

  // When a user sends a follow-up ("还没好吗?") while a serialized local-cli job
  // is still executing, D1's single-session lock holds the follow-up job until
  // this job finishes. Preserve Turn 1's output as a visible non-terminal
  // thought and keep D1 in `queued_followup` so Turn 2 immediately resumes with
  // Turn 1's conversationId instead of dropping Turn 1's work into a black hole.
  const emitSupersededLocalProgress = Boolean(
    isTurnSuperseded && !sessionAlreadyTerminal && isLocalCompletion && hasPendingWorkJob
  );

  const preserveActiveOnFailure = Boolean(
    completionBody?.status === "failed" &&
      currentSession?.status === SESSION_STATUS.ACTIVE &&
      (completionBody?.preserveActiveSession === true ||
        existingJob?.payload?.preserveActiveOnFailure === true)
  );

  return {
    jobTurnSeq,
    hasTurnEpoch,
    isTurnSuperseded,
    sessionAlreadyTerminal,
    emitSupersededLocalProgress,
    preserveActiveOnFailure,
  };
}

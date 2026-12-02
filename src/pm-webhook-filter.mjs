const ACTIONABLE_T0_KINDS = new Set([
  "ci_failure_escalated",
  "ci_failure",
  "agent_error",
  "agent_elicitation",
]);

const ACTIONABLE_REVIEW_KINDS = new Set([
  "pr_opened",
  "pr_ready",
  "agent_response",
]);

const GREEN_CI_STATES = new Set(["ok", "success", "green", "passed"]);

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)/i;

const CHATTER_OR_NOOP_PATTERNS = [
  /^🔄/,
  /^working on\b/i,
  /^queued on cloudflare edge\b/i,
  /^cloud session is still running\b/i,
  /^accepted\b.+\bexecuting\.{0,3}$/i,
  /^routed to\b.+\bexecuting\.{0,3}$/i,
  /^✅?\s*forwarded follow-up to cloud remote agent session\b/i,
  /^🛑?\s*received linear stop signal\b/i,
  /^(?:heartbeat|keepalive|ping|pong|ok|ack|no[-_\s]?op|no\s+updates?|nothing\s+to\s+report|routine_no_update|still\s+running|in\s+progress)\.?$/i,
];

export const DEFAULT_PM_WEBHOOK_COOLDOWN_MS = 15 * 60_000;
export const DEFAULT_PM_WEBHOOK_T0_DEDUPE_MS = 60_000;
export const DEFAULT_PM_WEBHOOK_SHA_BURST_MS = 60_000;

/**
 * Deterministic 32-bit FNV-1a hex hash (matches viblab-triage-check).
 */
export function fnv1a8(input) {
  let h = 0x811c9dc5;
  const s = String(input ?? "").trim();
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function parseIsoMs(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function ciBucket(ciState, prOpen = true) {
  if (prOpen === false) return "non_fail";
  return String(ciState || "").trim().toLowerCase() === "fail" ? "fail" : "non_fail";
}

export function computeLinearFingerprint(item) {
  const kind = String(item?.kind || "in_review");
  if (kind === "awaiting_input" || kind === "session_error" || kind === "session_stale") {
    return `${kind}|${item?.sessionId || item?.id || ""}`;
  }
  const bucket = ciBucket(item?.pr?.ciState, item?.pr?.prOpen !== false);
  return `${kind}|${bucket}`;
}

export function computePrFingerprint(pr) {
  const draftPart = pr?.isDraft ? "draft" : "ready";
  return `${draftPart}|${ciBucket(pr?.ciState, true)}`;
}

/**
 * Evaluate a single VibLab Dash triage entry (exact semantic parity with /usr/local/bin/viblab-triage-check).
 */
export function isEntrySuppressing(
  entry,
  { currentFingerprint = null, isT0Escalation = false, nowMs = Date.now() } = {}
) {
  if (!entry || typeof entry !== "object") {
    return { suppressed: false, escalated: false, reason: "not_triaged" };
  }

  if (entry.status === "mute") {
    return { suppressed: true, escalated: false, reason: "muted_in_dash" };
  }

  if (entry.status === "snooze") {
    const untilMs = parseIsoMs(entry.until);
    if (untilMs !== null && nowMs < untilMs) {
      if (
        isT0Escalation &&
        currentFingerprint !== null &&
        currentFingerprint !== entry.fingerprint
      ) {
        return { suppressed: false, escalated: true, reason: "snooze_escalated_to_t0" };
      }
      return {
        suppressed: true,
        escalated: false,
        reason: "snoozed_until",
        until: entry.until,
      };
    }
    return { suppressed: false, escalated: false, reason: "snooze_expired" };
  }

  if (entry.status === "ack") {
    if (currentFingerprint === null) {
      if (isT0Escalation) {
        return { suppressed: false, escalated: true, reason: "escalated_from_ack" };
      }
      return { suppressed: true, escalated: false, reason: "acked_unchanged" };
    }
    if (entry.fingerprint === currentFingerprint) {
      return { suppressed: true, escalated: false, reason: "acked_unchanged" };
    }
    return { suppressed: false, escalated: true, reason: "escalated_from_ack" };
  }

  return { suppressed: false, escalated: false, reason: "unknown_status" };
}

export function normalizeTriageKey(rawTarget) {
  const s = String(rawTarget || "").trim();
  if (!s) return "";
  if (/^(?:linear|pr|specflow|game-review|game-blocker|game-startrate|infra|quota):/i.test(s)) {
    const idx = s.indexOf(":");
    const prefix = s.slice(0, idx).toLowerCase();
    const rest = s.slice(idx + 1);
    if (prefix === "pr") return `pr:${rest.toLowerCase()}`;
    if (prefix === "linear") return `linear:${rest.toUpperCase()}`;
    return `${prefix}:${rest}`;
  }
  if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+#\d+$/i.test(s)) {
    return `pr:${s.toLowerCase()}`;
  }
  if (/^[A-Za-z][A-Za-z0-9_-]*-\d+$/.test(s)) {
    return `linear:${s.toUpperCase()}`;
  }
  return s;
}

function findEntryCaseInsensitive(entries, key) {
  if (!entries || typeof entries !== "object" || !key) return null;
  if (entries[key]) return { matchedKey: key, entry: entries[key] };
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(entries)) {
    if (k.toLowerCase() === lower) {
      return { matchedKey: k, entry: v };
    }
  }
  return null;
}

export function extractPrRefFromEvent(event = {}, session = null) {
  const explicitRepo = String(
    event?.githubRepo || event?.repo || session?.prRepo || session?.githubRepo || ""
  ).trim();
  const explicitNum = Number(event?.prNumber ?? session?.prNumber ?? 0);
  if (explicitRepo && Number.isFinite(explicitNum) && explicitNum > 0) {
    return `pr:${explicitRepo.toLowerCase()}#${explicitNum}`;
  }
  const prUrl = String(event?.prUrl || session?.prUrl || "").trim();
  const m = prUrl.match(PR_URL_RE);
  if (m) {
    return `pr:${m[1].toLowerCase()}/${m[2].toLowerCase()}#${Number(m[3])}`;
  }
  return null;
}

export function isT0PmEventKind(kind) {
  return ACTIONABLE_T0_KINDS.has(String(kind || "").trim().toLowerCase());
}

/**
 * Check whether a PM webhook event is suppressed or escalated by VibLab Dash triage-state.json.
 */
export function evaluateTriageSuppression({
  event = {},
  session = null,
  triageState = null,
  nowMs = Date.now(),
}) {
  const entries =
    triageState && typeof triageState.entries === "object" && triageState.entries
      ? triageState.entries
      : null;
  if (!entries) {
    return { suppressed: false, escalated: false, reason: "no_triage_state", matchedKey: null };
  }

  const candidateKeys = [];
  const issueId = String(event?.issueIdentifier || session?.issueIdentifier || "").trim();
  if (issueId) {
    const linKey = normalizeTriageKey(issueId);
    if (linKey) candidateKeys.push(linKey);
  }
  const prKey = extractPrRefFromEvent(event, session);
  if (prKey && !candidateKeys.includes(prKey)) {
    candidateKeys.push(prKey);
  }

  let matched = null;
  for (const key of candidateKeys) {
    const hit = findEntryCaseInsensitive(entries, key);
    if (hit) {
      matched = hit;
      break;
    }
  }

  if (!matched) {
    return { suppressed: false, escalated: false, reason: "not_triaged", matchedKey: null };
  }

  const { matchedKey, entry } = matched;
  const kind = String(event?.kind || "").trim().toLowerCase();
  const isDraft = Boolean(event?.isDraft ?? session?.prIsDraft);
  const rawCi = String(event?.ciState ?? session?.prCiState ?? "").trim().toLowerCase();
  const effCi =
    kind === "ci_failure_escalated" || kind === "ci_failure"
      ? "fail"
      : rawCi || (event?.ciGreen === true ? "ok" : "none");

  let currentFingerprint = null;
  let isT0Escalation = false;

  if (matchedKey.startsWith("linear:")) {
    const effKind =
      kind === "agent_elicitation"
        ? "awaiting_input"
        : kind === "agent_error"
          ? "session_error"
          : "in_review";
    const effSession = String(event?.agentSessionId || session?.linearSessionId || "").trim();
    currentFingerprint = computeLinearFingerprint({
      kind: effKind,
      id: effSession,
      sessionId: effSession,
      pr: { ciState: effCi, prOpen: true },
    });
    isT0Escalation =
      effKind === "awaiting_input" ||
      effKind === "session_error" ||
      (!isDraft && effCi === "fail");
  } else if (matchedKey.startsWith("pr:")) {
    currentFingerprint = computePrFingerprint({ isDraft, ciState: effCi });
    isT0Escalation =
      kind === "agent_elicitation" ||
      kind === "agent_error" ||
      (!isDraft && effCi === "fail");
  } else {
    isT0Escalation = isT0PmEventKind(kind);
  }

  const evalRes = isEntrySuppressing(entry, {
    currentFingerprint,
    isT0Escalation,
    nowMs,
  });

  return {
    ...evalRes,
    matchedKey,
    status: entry.status || null,
    currentFingerprint,
  };
}

/**
 * Detect heartbeat / intermediate progress / bridge boilerplate chatter in agent_response bodies.
 */
export function isChatterOrNoopSummary(summary) {
  const normalized = String(summary ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (normalized.length < 2) {
    return true;
  }
  return CHATTER_OR_NOOP_PATTERNS.some((re) => re.test(normalized));
}

/**
 * Sanitize a VibLab Dash triage-state snapshot into a compact, D1-friendly object.
 */
export function compactTriageStateSnapshot(rawState) {
  if (!rawState || typeof rawState !== "object" || !rawState.entries || typeof rawState.entries !== "object") {
    return null;
  }
  const entries = {};
  for (const [k, v] of Object.entries(rawState.entries)) {
    if (!v || typeof v !== "object") continue;
    const status = String(v.status || "").trim().toLowerCase();
    if (!["ack", "snooze", "mute"].includes(status)) continue;
    entries[k] = {
      key: String(v.key || k),
      domain: String(v.domain || ""),
      status,
      fingerprint: v.fingerprint !== undefined ? v.fingerprint : null,
      until: v.until ?? null,
      updatedAt: v.updatedAt ?? null,
    };
  }
  return {
    version: Number(rawState.version || 1),
    revision: Number(rawState.revision || 0),
    updatedAt: typeof rawState.updatedAt === "string" ? rawState.updatedAt : null,
    entries,
  };
}

export function computeTriageStateSignature(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return "";
  const entries = snapshot.entries && typeof snapshot.entries === "object" ? snapshot.entries : {};
  const sortedKeys = Object.keys(entries).sort();
  const body = sortedKeys
    .map((k) => {
      const e = entries[k];
      return `${k}=${e.status}|${e.fingerprint ?? ""}|${e.until ?? ""}`;
    })
    .join(";");
  return `${snapshot.revision ?? 0}:${snapshot.updatedAt ?? ""}:${fnv1a8(body)}`;
}

/**
 * Zero-LLM pre-filter run BEFORE POSTing to any OpenBot PM webhook.
 */
export function evaluatePmWebhookFilter({
  event = {},
  session = null,
  triageState = null,
  options = {},
  nowMs = Date.now(),
}) {
  if (!event || typeof event !== "object") {
    return { forward: false, reason: "invalid_event" };
  }

  const kind = String(event.kind || "").trim().toLowerCase();
  const forwardPrMerged = Boolean(options.forwardPrMerged);
  const requireCiGreenForPrOpened = options.requireCiGreenForPrOpened !== false;
  const cooldownMs =
    Number.isFinite(Number(options.cooldownMs)) && Number(options.cooldownMs) >= 0
      ? Number(options.cooldownMs)
      : DEFAULT_PM_WEBHOOK_COOLDOWN_MS;
  const t0DedupeMs =
    Number.isFinite(Number(options.t0DedupeMs)) && Number(options.t0DedupeMs) >= 0
      ? Number(options.t0DedupeMs)
      : DEFAULT_PM_WEBHOOK_T0_DEDUPE_MS;
  const shaBurstMs =
    Number.isFinite(Number(options.shaBurstMs)) && Number(options.shaBurstMs) >= 0
      ? Number(options.shaBurstMs)
      : DEFAULT_PM_WEBHOOK_SHA_BURST_MS;

  const isT0 = ACTIONABLE_T0_KINDS.has(kind);
  const isReview = ACTIONABLE_REVIEW_KINDS.has(kind);
  const isAllowedMerge = kind === "pr_merged" && forwardPrMerged;

  if (!isT0 && !isReview && !isAllowedMerge) {
    return {
      forward: false,
      reason: "non_actionable_kind",
      detail: kind || "missing_kind",
    };
  }

  const isDraft = Boolean(event.isDraft ?? session?.prIsDraft);
  if (!isT0 && !isAllowedMerge && isDraft) {
    return {
      forward: false,
      reason: "draft_pr",
      detail: "PR is still a draft",
    };
  }

  if (kind === "pr_opened" || kind === "pr_ready") {
    const ciStateNorm = String(event.ciState ?? session?.prCiState ?? "").trim().toLowerCase();
    const explicitNotGreen = event.ciGreen === false;
    const isGreen =
      !explicitNotGreen && (event.ciGreen === true || GREEN_CI_STATES.has(ciStateNorm));
    if (requireCiGreenForPrOpened && !isGreen) {
      return {
        forward: false,
        reason: "awaiting_ci_green",
        detail: ciStateNorm || "ci_not_green",
      };
    }
  }

  if (kind === "agent_response" && typeof event.summary === "string") {
    if (isChatterOrNoopSummary(event.summary)) {
      return {
        forward: false,
        reason: "chatter_or_noop",
        detail: "non_actionable_summary",
      };
    }
  }

  const triage = evaluateTriageSuppression({ event, session, triageState, nowMs });
  if (triage.suppressed) {
    return {
      forward: false,
      reason: "triage_suppressed",
      detail: triage.reason,
      matchedTriageKey: triage.matchedKey,
    };
  }

  const headSha = String(event.headSha || session?.prHeadSha || "").trim() || null;
  const prUrl = String(event.prUrl || session?.prUrl || "").trim() || null;
  const summaryHash =
    typeof event.summary === "string" && event.summary.trim()
      ? fnv1a8(event.summary.replace(/\s+/g, " ").trim().slice(0, 400))
      : null;

  const last =
    session && session.lastPmNotification && typeof session.lastPmNotification === "object"
      ? session.lastPmNotification
      : null;

  if (last && Number.isFinite(Number(last.atMs))) {
    const elapsedMs = nowMs - Number(last.atMs);
    if (isT0) {
      if (
        t0DedupeMs > 0 &&
        elapsedMs >= 0 &&
        elapsedMs < t0DedupeMs &&
        String(last.kind || "").toLowerCase() === kind &&
        (last.sha || null) === headSha &&
        (last.summaryHash || null) === summaryHash
      ) {
        return {
          forward: false,
          reason: "duplicate_t0_burst",
          detail: `elapsedMs=${elapsedMs}`,
          matchedTriageKey: triage.matchedKey,
        };
      }
    } else if (!isAllowedMerge && !isT0PmEventKind(last.kind)) {
      if (headSha && last.sha && headSha === last.sha) {
        return {
          forward: false,
          reason: "duplicate_pr_sha",
          detail: `sha=${headSha.slice(0, 12)}`,
          matchedTriageKey: triage.matchedKey,
        };
      }
      if (headSha && last.sha && headSha !== last.sha) {
        if (shaBurstMs > 0 && elapsedMs >= 0 && elapsedMs < shaBurstMs) {
          return {
            forward: false,
            reason: "duplicate_cooldown",
            detail: `new_sha_burst elapsedMs=${elapsedMs}`,
            matchedTriageKey: triage.matchedKey,
          };
        }
      } else if (cooldownMs > 0 && elapsedMs >= 0 && elapsedMs < cooldownMs) {
        return {
          forward: false,
          reason: "duplicate_cooldown",
          detail: `elapsedMs=${elapsedMs}`,
          matchedTriageKey: triage.matchedKey,
        };
      }
    }
  }

  return {
    forward: true,
    reason: triage.escalated ? triage.reason : "actionable",
    escalated: Boolean(triage.escalated),
    matchedTriageKey: triage.matchedKey,
    dedupeState: {
      kind,
      sha: headSha,
      prUrl,
      atMs: nowMs,
      summaryHash,
    },
  };
}

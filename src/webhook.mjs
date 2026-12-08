import crypto from "node:crypto";

/**
 * Verify Linear HMAC-SHA256 webhook signature and optional replay window.
 */
export function verifyLinearWebhook({
  rawBody,
  signatureHeader,
  payload,
  webhookSecret,
  maxAgeMs = 300_000,
  nowMs = Date.now(),
}) {
  if (!webhookSecret) {
    return { ok: false, status: 500, reason: "LINEAR_WEBHOOK_SECRET is not configured" };
  }

  const sig = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (!sig || typeof sig !== "string") {
    return { ok: false, status: 401, reason: "Missing Linear-Signature header" };
  }

  const cleanSig = sig.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(cleanSig) || cleanSig.length % 2 !== 0) {
    return { ok: false, status: 401, reason: "Malformed Linear-Signature header" };
  }

  const bodyBuffer = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ""), "utf8");
  const expectedHex = crypto
    .createHmac("sha256", webhookSecret)
    .update(bodyBuffer)
    .digest("hex");

  const sigBuf = Buffer.from(cleanSig, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return { ok: false, status: 401, reason: "Invalid Linear-Signature" };
  }

  if (maxAgeMs > 0 && payload && payload.webhookTimestamp !== undefined) {
    const ts = Number(payload.webhookTimestamp);
    if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > maxAgeMs) {
      return { ok: false, status: 401, reason: "Webhook timestamp outside allowed window" };
    }
  }

  return { ok: true };
}

export function isLinearThreadPlaceholder(text) {
  return /^\s*This thread is for an agent session with\b/i.test(String(text || ""));
}

function normalizeActor(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const id = String(raw.id || "").trim() || null;
  const name = String(raw.name || "").trim() || null;
  const displayName = String(raw.displayName || "").trim() || null;
  const email = String(raw.email || "").trim() || null;
  const app = raw.app === true || raw.isApp === true;
  const type = String(raw.type || "").trim().toLowerCase() || null;
  if (!id && !name && !displayName && !email && !app && !type) {
    return null;
  }
  return { id, name, displayName, email, app, type };
}

/**
 * Return true when a Linear webhook trigger actor is an automated app/bot rather than a human user.
 */
export function isAutomatedActor(actor, knownAppUserIds = []) {
  if (!actor || typeof actor !== "object") {
    return false;
  }
  if (actor.app === true || actor.isApp === true) {
    return true;
  }
  const actorType = String(actor.type || "").trim().toLowerCase();
  if (actorType === "app" || actorType === "bot") {
    return true;
  }
  const email = String(actor.email || "").trim().toLowerCase();
  if (
    email &&
    (email.endsWith("@oauthapp.linear.app") || email.endsWith("@linear.linear.app"))
  ) {
    return true;
  }
  const id = String(actor.id || "").trim();
  const knownIds = Array.isArray(knownAppUserIds) ? knownAppUserIds.filter(Boolean) : [];
  if (id && knownIds.includes(id)) {
    return true;
  }
  return false;
}

/**
 * Replace live Linear profile mention URLs and XML user tags with plain backticked text
 * so outgoing bot activities never trigger other installed Linear Apps in a loop.
 */
export function sanitizeOutgoingMentions(text) {
  if (typeof text !== "string" || !text) {
    return String(text || "");
  }
  let out = text.replace(
    /\[([^\]]+)\]\(https?:\/\/linear\.app\/[^/\s)]+\/profiles\/([A-Za-z0-9._-]+)(?:[?#][^\s)]*)?\)/gi,
    (_m, label, handle) => {
      const clean = String(handle || label || "user").replace(/^@+/, "");
      return `\`@${clean}\``;
    }
  );
  out = out.replace(
    /<https?:\/\/linear\.app\/[^/\s>]+\/profiles\/([A-Za-z0-9._-]+)(?:[?#][^\s>]*)?>/gi,
    (_m, handle) => `\`@${String(handle).replace(/^@+/, "")}\``
  );
  out = out.replace(
    /https?:\/\/linear\.app\/[^/\s)]+\/profiles\/([A-Za-z0-9._-]+)(?:[?#][^\s)]*)?/gi,
    (_m, handle) => `\`@${String(handle).replace(/^@+/, "")}\``
  );
  out = out.replace(/<user\b[^>]*>/gi, (tag) => {
    const labelMatch = tag.match(/\blabel="([^"]+)"/i);
    if (labelMatch?.[1]) {
      return `\`@${labelMatch[1].replace(/^@+/, "")}\``;
    }
    const idMatch = tag.match(/\bid="([^"]+)"/i);
    return idMatch?.[1] ? `\`user:${idMatch[1]}\`` : "`@user`";
  });
  return out;
}

/**
 * Parse a Linear webhook payload into a normalized AgentSessionEvent when applicable.
 */
export function parseAgentSessionEvent(payload) {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const action = String(payload.action || "created");
  const isAgentSession =
    payload.type === "AgentSessionEvent" ||
    (payload.agentSession &&
      (action === "created" ||
        action === "prompted" ||
        action === "stopped" ||
        action === "cancelled"));

  if (!isAgentSession || !payload.agentSession?.id) {
    return null;
  }

  const session = payload.agentSession;
  const agentActivity = payload.agentActivity || null;
  const rawSignal =
    typeof agentActivity?.signal === "string"
      ? agentActivity.signal
      : typeof payload.signal === "string"
        ? payload.signal
        : "";
  const signal = rawSignal ? rawSignal.trim().toLowerCase() : null;
  const isStopSignal = Boolean(
    signal === "stop" || action === "stopped" || action === "cancelled"
  );
  const activityBody =
    [agentActivity?.body, agentActivity?.content?.body]
      .find((v) => typeof v === "string" && v.trim())
      ?.trim() || "";
  const rawCommentBody =
    typeof session.comment?.body === "string" ? session.comment.body.trim() : "";
  const commentBody = isLinearThreadPlaceholder(rawCommentBody) ? "" : rawCommentBody;
  const promptBody = activityBody || commentBody;

  const triggerActor = normalizeActor(
    agentActivity?.creator ||
      agentActivity?.user ||
      payload.actor ||
      payload.creator ||
      (action === "created" ? session.comment?.user || session.creator : null) ||
      null
  );

  return {
    type: payload.type || "AgentSessionEvent",
    action,
    agentSessionId: String(session.id),
    status: session.status || null,
    issue: session.issue || null,
    comment: session.comment || null,
    agentActivity,
    signal,
    isStopSignal,
    promptBody,
    creator: session.creator || null,
    triggerActor,
    promptContext: typeof payload.promptContext === "string" ? payload.promptContext : "",
    guidance: payload.guidance || null,
    appUserId: payload.appUserId || null,
    organizationId: payload.organizationId || null,
  };
}

/**
 * Derive a per-session (and optionally per-turn) HMAC bearer token so a Remote Agent can post Linear AgentActivity updates.
 */
export function createSessionCallbackToken({ agentSessionId, secret, turnSeq = null }) {
  if (!agentSessionId || !secret) {
    throw new Error("agentSessionId and secret are required for session callback token");
  }
  const seq = Number(turnSeq);
  if (Number.isInteger(seq) && seq > 0) {
    const mac = crypto
      .createHmac("sha256", String(secret))
      .update(`session-callback:v2:${String(agentSessionId)}:${seq}`)
      .digest("hex");
    return `t${seq}.${mac}`;
  }
  return crypto
    .createHmac("sha256", String(secret))
    .update(`session-callback:v1:${String(agentSessionId)}`)
    .digest("hex");
}

/**
 * Constant-time verification of a per-session callback bearer token (supports both v1 and turn-scoped v2).
 */
export function parseAndVerifySessionCallbackToken({ agentSessionId, token, secret }) {
  if (!agentSessionId || !secret || typeof token !== "string") {
    return { valid: false, version: null, turnSeq: null };
  }
  const clean = token.trim().toLowerCase();
  const v2Match = clean.match(/^t([1-9]\d*)\.([0-9a-f]+)$/);
  if (v2Match) {
    const turnSeq = Number(v2Match[1]);
    const macHex = v2Match[2];
    if (!Number.isSafeInteger(turnSeq) || macHex.length % 2 !== 0) {
      return { valid: false, version: 2, turnSeq: null };
    }
    const expected = createSessionCallbackToken({ agentSessionId, secret, turnSeq });
    const expectedHex = expected.slice(expected.indexOf(".") + 1);
    const tokenBuf = Buffer.from(macHex, "hex");
    const expectedBuf = Buffer.from(expectedHex, "hex");
    const valid =
      tokenBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(tokenBuf, expectedBuf);
    return { valid, version: 2, turnSeq: valid ? turnSeq : null };
  }

  if (!/^[0-9a-f]+$/.test(clean) || clean.length % 2 !== 0) {
    return { valid: false, version: null, turnSeq: null };
  }
  const expected = createSessionCallbackToken({ agentSessionId, secret });
  const tokenBuf = Buffer.from(clean, "hex");
  const expectedBuf = Buffer.from(expected, "hex");
  const valid =
    tokenBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(tokenBuf, expectedBuf);
  return { valid, version: 1, turnSeq: null };
}

/**
 * Constant-time verification of a per-session callback bearer token.
 */
export function verifySessionCallbackToken({ agentSessionId, token, secret }) {
  return parseAndVerifySessionCallbackToken({ agentSessionId, token, secret }).valid;
}

import { isLinearThreadPlaceholder } from "./webhook.mjs";

export const DEFAULT_MAX_QUEUE_COMMENTS = 25;
export const DEFAULT_MAX_QUEUE_COMMENT_BODY_CHARS = 12_000;
export const DEFAULT_MAX_RENDER_COMMENTS = 20;
export const DEFAULT_MAX_RENDER_COMMENT_CHARS = 6_000;
export const DEFAULT_MAX_RENDER_TOTAL_CHARS = 20_000;

function normalizeWhitespace(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function truncateText(text, maxChars) {
  const clean = String(text || "").trim();
  if (!clean || clean.length <= maxChars) {
    return clean;
  }
  const suffix = "\n[truncated]";
  if (maxChars <= suffix.length) {
    return clean.slice(0, Math.max(0, maxChars));
  }
  return `${clean.slice(0, maxChars - suffix.length)}${suffix}`;
}

function formatIsoTimestamp(raw) {
  const clean = String(raw || "").trim();
  if (!clean) {
    return "";
  }
  const ms = Date.parse(clean);
  if (!Number.isFinite(ms)) {
    return clean;
  }
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function isTextAlreadyIncluded(snippet, container) {
  const cleanSnippet = String(snippet || "").trim();
  const cleanContainer = String(container || "");
  if (!cleanSnippet || !cleanContainer) {
    return false;
  }
  if (cleanContainer.includes(cleanSnippet)) {
    return true;
  }
  if (cleanSnippet.length >= 12) {
    const normalizedContainer = normalizeWhitespace(cleanContainer);
    const normalizedSnippet = normalizeWhitespace(cleanSnippet);
    if (normalizedSnippet && normalizedContainer.includes(normalizedSnippet)) {
      return true;
    }
  }
  return false;
}

function extractRawCommentNodes(issueOrComments) {
  if (Array.isArray(issueOrComments)) {
    return issueOrComments;
  }
  if (Array.isArray(issueOrComments?.comments?.nodes)) {
    return issueOrComments.comments.nodes;
  }
  if (Array.isArray(issueOrComments?.nodes)) {
    return issueOrComments.nodes;
  }
  return [];
}

/**
 * Resolve the root comment ID for a Linear comment or thread reply.
 */
export function resolveThreadRootCommentId(comment) {
  if (!comment || typeof comment !== "object") {
    return null;
  }
  const rootId = String(comment.parentId || comment.parent?.id || comment.id || "").trim();
  return rootId || null;
}

/**
 * Resolve a readable author name across human users, Linear App users, and bot actors.
 */
export function resolveCommentAuthor(comment) {
  const name = String(
    comment?.user?.displayName ||
      comment?.user?.name ||
      comment?.botActor?.name ||
      comment?.botActor?.userDisplayName ||
      comment?.author?.displayName ||
      comment?.author?.name ||
      ""
  ).trim();
  return name || "User";
}

/**
 * Normalize Linear issue comments into chronological order (oldest -> newest),
 * filtering empty bodies and Linear agent-session thread placeholders.
 */
export function normalizeIssueComments(issueOrComments) {
  const rawNodes = extractRawCommentNodes(issueOrComments);
  if (rawNodes.length === 0) {
    return [];
  }

  const normalized = [];
  for (let index = 0; index < rawNodes.length; index += 1) {
    const raw = rawNodes[index];
    if (!raw || typeof raw !== "object") {
      continue;
    }
    const body = String(raw.body || "").trim();
    if (!body || isLinearThreadPlaceholder(body)) {
      continue;
    }
    const id = String(raw.id || "").trim() || null;
    const parentId = String(raw.parentId || raw.parent?.id || "").trim() || null;
    const threadRootId = parentId || id || null;
    const createdAt = String(raw.createdAt || "").trim() || null;
    const parsedMs = createdAt ? Date.parse(createdAt) : NaN;
    const createdAtMs = Number.isFinite(parsedMs) ? parsedMs : null;

    normalized.push({
      id,
      parentId,
      threadRootId,
      createdAt,
      createdAtMs,
      author: resolveCommentAuthor(raw),
      body,
      index,
    });
  }

  const hasAnyTimestamp = normalized.some((c) => c.createdAtMs !== null);
  if (hasAnyTimestamp) {
    normalized.sort((a, b) => {
      if (a.createdAtMs !== null && b.createdAtMs !== null) {
        if (a.createdAtMs !== b.createdAtMs) {
          return a.createdAtMs - b.createdAtMs;
        }
        return a.index - b.index;
      }
      if (a.createdAtMs !== null) return -1;
      if (b.createdAtMs !== null) return 1;
      return a.index - b.index;
    });
  }

  return normalized;
}

/**
 * Compact issueContext.comments before persisting in D1 job payloads so oversized comments
 * cannot blow up queue rows while preserving the newest comments in chronological order.
 */
export function compactIssueContextComments(
  issueContext,
  {
    maxComments = DEFAULT_MAX_QUEUE_COMMENTS,
    maxBodyChars = DEFAULT_MAX_QUEUE_COMMENT_BODY_CHARS,
  } = {}
) {
  if (!issueContext || typeof issueContext !== "object" || !Array.isArray(issueContext.comments?.nodes)) {
    return issueContext;
  }

  const rawNodes = issueContext.comments.nodes;
  const entries = [];
  for (let index = 0; index < rawNodes.length; index += 1) {
    const raw = rawNodes[index];
    if (!raw || typeof raw !== "object") {
      continue;
    }
    const body = String(raw.body || "").trim();
    if (!body || isLinearThreadPlaceholder(body)) {
      continue;
    }
    const createdAt = String(raw.createdAt || "").trim() || null;
    const parsedMs = createdAt ? Date.parse(createdAt) : NaN;
    const createdAtMs = Number.isFinite(parsedMs) ? parsedMs : null;
    entries.push({ raw, body, createdAt, createdAtMs, index });
  }

  const hasAnyTimestamp = entries.some((e) => e.createdAtMs !== null);
  if (hasAnyTimestamp) {
    entries.sort((a, b) => {
      if (a.createdAtMs !== null && b.createdAtMs !== null) {
        if (a.createdAtMs !== b.createdAtMs) {
          return a.createdAtMs - b.createdAtMs;
        }
        return a.index - b.index;
      }
      if (a.createdAtMs !== null) return -1;
      if (b.createdAtMs !== null) return 1;
      return a.index - b.index;
    });
  }

  const keepCount = Math.max(1, Number(maxComments) || DEFAULT_MAX_QUEUE_COMMENTS);
  const kept = entries.slice(-keepCount).map(({ raw, body, createdAt }) => {
    const compact = {
      ...(raw.id ? { id: String(raw.id).trim() } : {}),
      body: truncateText(body, maxBodyChars),
      ...(createdAt ? { createdAt } : {}),
    };
    const parentId = String(raw.parentId || raw.parent?.id || "").trim();
    if (parentId) {
      compact.parentId = parentId;
    }
    if (raw.user && typeof raw.user === "object") {
      compact.user = {
        ...(raw.user.id ? { id: raw.user.id } : {}),
        ...(raw.user.name ? { name: raw.user.name } : {}),
        ...(raw.user.displayName ? { displayName: raw.user.displayName } : {}),
      };
    }
    if (raw.botActor && typeof raw.botActor === "object") {
      compact.botActor = {
        ...(raw.botActor.id ? { id: raw.botActor.id } : {}),
        ...(raw.botActor.name ? { name: raw.botActor.name } : {}),
        ...(raw.botActor.type ? { type: raw.botActor.type } : {}),
        ...(raw.botActor.userDisplayName ? { userDisplayName: raw.botActor.userDisplayName } : {}),
      };
    }
    return compact;
  });

  return {
    ...issueContext,
    comments: {
      nodes: kept,
    },
  };
}

/**
 * Format Linear issue comments chronologically while packing from newest to oldest
 * so the latest comments stay intact within the character budget.
 */
export function formatIssueCommentsBlock(
  issueOrComments,
  {
    excludeThreadRootId = null,
    excludeCommentIds = [],
    excludeExactLatestBody = "",
    existingContainerText = "",
    maxComments = DEFAULT_MAX_RENDER_COMMENTS,
    maxPerCommentChars = DEFAULT_MAX_RENDER_COMMENT_CHARS,
    maxTotalChars = DEFAULT_MAX_RENDER_TOTAL_CHARS,
  } = {}
) {
  const allNormalized = normalizeIssueComments(issueOrComments);
  if (allNormalized.length === 0 || maxTotalChars <= 0) {
    return { text: "", includedCount: 0, omittedCount: 0, totalMatchedCount: 0 };
  }

  const excludedRoot = String(excludeThreadRootId || "").trim();
  const excludedIds = new Set(
    (Array.isArray(excludeCommentIds) ? excludeCommentIds : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean)
  );

  let filtered = allNormalized.filter((comment) => {
    if (excludedRoot && comment.threadRootId === excludedRoot) {
      return false;
    }
    if (comment.id && excludedIds.has(comment.id)) {
      return false;
    }
    if (existingContainerText && isTextAlreadyIncluded(comment.body, existingContainerText)) {
      return false;
    }
    return true;
  });

  const targetExact = normalizeWhitespace(excludeExactLatestBody);
  if (targetExact && filtered.length > 0) {
    let dupIndex = -1;
    for (let i = filtered.length - 1; i >= 0; i -= 1) {
      if (normalizeWhitespace(filtered[i].body) === targetExact) {
        dupIndex = i;
        break;
      }
    }
    if (dupIndex >= 0) {
      filtered = [...filtered.slice(0, dupIndex), ...filtered.slice(dupIndex + 1)];
    }
  }

  const totalMatchedCount = filtered.length;
  if (totalMatchedCount === 0) {
    return { text: "", includedCount: 0, omittedCount: 0, totalMatchedCount: 0 };
  }

  const safeMaxComments = Math.max(1, Number(maxComments) || DEFAULT_MAX_RENDER_COMMENTS);
  const preOmitted = Math.max(0, filtered.length - safeMaxComments);
  const candidates = filtered.slice(-safeMaxComments);

  const formattedBlocks = candidates.map((comment) => {
    const ts = formatIsoTimestamp(comment.createdAt);
    const header = ts ? `### ${comment.author} (${ts})` : `### ${comment.author}`;
    const body = truncateText(comment.body, maxPerCommentChars);
    return `${header}\n${body}`;
  });

  const makeNotice = (count) =>
    `_(Omitted ${count} older comment(s) to fit context budget)_`;

  const selectedReversed = [];
  let usedChars = 0;
  let omittedByBudget = 0;

  for (let i = formattedBlocks.length - 1; i >= 0; i -= 1) {
    const block = formattedBlocks[i];
    const earlierCount = preOmitted + i;
    const sepLen = selectedReversed.length > 0 ? 2 : 0;
    const noticeReserve = earlierCount > 0 ? makeNotice(earlierCount).length + 2 : 0;

    if (usedChars + sepLen + block.length + noticeReserve <= maxTotalChars) {
      selectedReversed.push(block);
      usedChars += sepLen + block.length;
      continue;
    }

    if (selectedReversed.length === 0) {
      const notice = earlierCount > 0 ? makeNotice(earlierCount) : "";
      const reserve = notice && maxTotalChars > notice.length + 40 ? notice.length + 2 : 0;
      const singleBudget = Math.max(0, maxTotalChars - reserve);
      if (singleBudget > 0) {
        selectedReversed.push(truncateText(block, singleBudget));
      }
      omittedByBudget = i;
      break;
    }

    omittedByBudget = i + 1;
    break;
  }

  const selected = selectedReversed.reverse();
  const omittedCount = preOmitted + omittedByBudget;
  const parts = [];
  if (omittedCount > 0) {
    const notice = makeNotice(omittedCount);
    const joinedSelected = selected.join("\n\n");
    if (notice.length + 2 + joinedSelected.length <= maxTotalChars) {
      parts.push(notice);
    }
  }
  parts.push(...selected);

  return {
    text: parts.join("\n\n"),
    includedCount: selected.length,
    omittedCount,
    totalMatchedCount,
  };
}

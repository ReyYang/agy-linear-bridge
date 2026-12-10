import {
  DEFAULT_MAX_RENDER_COMMENT_CHARS,
  DEFAULT_MAX_RENDER_COMMENTS,
  DEFAULT_MAX_RENDER_TOTAL_CHARS,
  formatIssueCommentsBlock,
} from "../issue-comments.mjs";
import { isLinearThreadPlaceholder } from "../webhook.mjs";

export const DEFAULT_CLAUDE_ROUTINE_BETA = "experimental-cc-routine-2026-04-01";
export const DEFAULT_CLAUDE_ROUTINE_VERSION = "2023-06-01";
export const MAX_ROUTINE_FIRE_TEXT_CHARS = 65_000;

const GITHUB_REPO_STRICT_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_URL_REPO_RE =
  /github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?=[/?#)\s,;:'"]|$)/gi;
const REPO_TAG_RE = /\[repo\s*[:=]\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)\]/gi;

function normalizeRepoSlug(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/\.git$/i, "");
  return GITHUB_REPO_STRICT_RE.test(cleaned) ? cleaned : "";
}

function formatGuidance(guidance) {
  if (!guidance) {
    return "";
  }
  if (typeof guidance === "string") {
    return guidance.trim();
  }
  if (Array.isArray(guidance)) {
    return guidance
      .map((item) => {
        if (typeof item === "string") return item.trim();
        if (item && typeof item === "object") {
          return String(item.body ?? item.content ?? "").trim();
        }
        return "";
      })
      .filter(Boolean)
      .join("\n\n");
  }
  if (typeof guidance === "object") {
    return String(guidance.body ?? guidance.content ?? "").trim();
  }
  return "";
}

function truncateBlock(text, maxChars) {
  const clean = String(text || "").trim();
  if (!clean || clean.length <= maxChars) {
    return clean;
  }
  const suffix = "\n[truncated]";
  const budget = Math.max(0, maxChars - suffix.length);
  return `${clean.slice(0, budget)}${suffix}`;
}

export function truncateRoutineText(text, maxChars = MAX_ROUTINE_FIRE_TEXT_CHARS) {
  const raw = String(text || "");
  if (raw.length <= maxChars) {
    return raw;
  }
  const suffix = "\n\n[truncated]";
  if (maxChars <= suffix.length) {
    return raw.slice(0, Math.max(0, maxChars));
  }
  return `${raw.slice(0, maxChars - suffix.length)}${suffix}`;
}

/**
 * Resolve the Anthropic Routine /fire endpoint URL from an explicit URL or routine ID.
 */
export function resolveRoutineFireUrl({ fireUrl = "", routineId = "", apiBaseUrl = "" } = {}) {
  const cleanFireUrl = String(fireUrl || "").trim();
  if (cleanFireUrl) {
    try {
      const parsed = new URL(cleanFireUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return cleanFireUrl;
      }
      return "";
    } catch {
      return "";
    }
  }

  const cleanRoutineId = String(routineId || "").trim();
  if (!cleanRoutineId) {
    return "";
  }

  const baseRaw = String(apiBaseUrl || "").trim() || "https://api.anthropic.com";
  try {
    const parsedBase = new URL(baseRaw);
    if (parsedBase.protocol !== "http:" && parsedBase.protocol !== "https:") {
      return "";
    }
  } catch {
    return "";
  }

  return `${baseRaw.replace(/\/+$/, "")}/v1/claude_code/routines/${encodeURIComponent(
    cleanRoutineId
  )}/fire`;
}

/**
 * Extract deduplicated owner/repo hints and workspace context labels from Linear event metadata.
 */
export function extractRepoHints({ issueContext, promptContext, comment, existing } = {}) {
  const seen = new Set();
  const repos = [];

  const pushRepo = (candidate) => {
    const slug = normalizeRepoSlug(candidate);
    if (!slug) return;
    const key = slug.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    repos.push(slug);
  };

  pushRepo(existing?.prRepo);
  pushRepo(existing?.githubRepo);

  const projectName = String(issueContext?.project?.name || "").trim() || null;
  const teamName = String(issueContext?.team?.name || issueContext?.team?.key || "").trim() || null;
  if (projectName && GITHUB_REPO_STRICT_RE.test(projectName)) {
    pushRepo(projectName);
  }

  const textSources = [
    typeof comment === "string" ? comment : comment?.body,
    promptContext,
    issueContext?.description,
    issueContext?.title,
    issueContext?.project?.description,
  ]
    .map((v) => String(v || ""))
    .filter(Boolean);

  for (const text of textSources) {
    for (const match of text.matchAll(REPO_TAG_RE)) {
      pushRepo(match[1]);
    }
    for (const match of text.matchAll(GITHUB_URL_REPO_RE)) {
      pushRepo(match[1]);
    }
  }

  return { repos, projectName, teamName };
}

function buildCallbackSectionLines(sessionCallback, repoHint) {
  const lines = [];
  const callbackUrl = String(sessionCallback?.callbackUrl || "").trim();
  const callbackToken = String(sessionCallback?.callbackToken || "").trim();
  const examplePrRepo = repoHint || "<owner>/<repo>";

  lines.push(
    "## Execution Rules",
    "1. Match and switch into the corresponding connected repository using Repo Hints, `[repo: owner/repo]`, Project/Team name, or issue details. If the target repository is ambiguous or missing among connected repositories, send an `elicitation` callback asking which repository to use before making code changes.",
    "2. Work on the Existing PR branch if listed above; otherwise use the Suggested Branch (fallback `feat/<identifier>`).",
    "3. Run the relevant tests and checks, commit your changes cleanly, and push the branch to origin.",
    `4. **GitHub Proxy (REST for PRs)**: Anthropic's cloud GitHub proxy blocks GitHub GraphQL (so \`gh pr create\` and \`gh issue\` return 403). Use GitHub REST API (\`gh api repos/${examplePrRepo}/pulls -f title="..." -f head="<branch>" -f base="<base>" -f body="..."\`) or built-in GitHub tools to create or update the PR, and include both the PR URL and branch name in your final \`response\` callback.`
  );

  if (callbackUrl && callbackToken) {
    lines.push(
      "5. **Linear Session Callback (Required)**:",
      `   - Callback URL: \`${callbackUrl}\``,
      `   - Bearer Token: \`${callbackToken}\``,
      "   - NEVER commit, write into source/docs files, or paste the Bearer token into PR descriptions, commit messages, or git history.",
      "   - Post intermediate progress (`thought`) and final completion (`response` or blocking `elicitation` / `error`) via HTTPS POST:",
      "   ```bash",
      "   # Progress update",
      `   curl -sS -X POST "${callbackUrl}" \\`,
      `     -H "Authorization: Bearer ${callbackToken}" \\`,
      '     -H "Content-Type: application/json" \\',
      '     -d \'{"type":"thought","body":"Investigating target repository and planning fix."}\'',
      "",
      "   # Ask for clarification if repository/requirements are ambiguous",
      `   curl -sS -X POST "${callbackUrl}" \\`,
      `     -H "Authorization: Bearer ${callbackToken}" \\`,
      '     -H "Content-Type: application/json" \\',
      '     -d \'{"type":"elicitation","body":"Please confirm which repository to modify."}\'',
      "",
      "   # Final completion (attach prUrl and prBranch so PR/follow-up tracking stays linked)",
      `   curl -sS -X POST "${callbackUrl}" \\`,
      `     -H "Authorization: Bearer ${callbackToken}" \\`,
      '     -H "Content-Type: application/json" \\',
      `     -d '{"type":"response","body":"Done. Opened PR ...","prUrl":"https://github.com/${examplePrRepo}/pull/1","prBranch":"<branch>"}'`,
      "",
      "   # Unrecoverable failure",
      `   curl -sS -X POST "${callbackUrl}" \\`,
      `     -H "Authorization: Bearer ${callbackToken}" \\`,
      '     -H "Content-Type: application/json" \\',
      '     -d \'{"type":"error","body":"Failure reason"}\'',
      "   ```"
    );
  }

  return lines;
}

/**
 * Build the structured Markdown dispatch payload for Anthropic Routine /fire from a Linear event.
 */
export function buildClaudeRoutineDispatchText({
  event,
  issueContext,
  existing = null,
  sessionCallback = null,
  isFollowUp = false,
} = {}) {
  const issue = issueContext || event?.issue || {};
  const identifier = String(issue.identifier || event?.issue?.identifier || "UNKNOWN-ISSUE").trim();
  const title = String(issue.title || event?.issue?.title || "").trim();
  const issueUrl = String(issue.url || event?.issue?.url || "").trim();
  const stateName = String(issue.state?.name || event?.issue?.state?.name || "").trim();
  const suggestedBranch = String(
    issue.branchName || existing?.suggestedBranchName || ""
  ).trim();
  const labels = (issue.labels?.nodes || []).map((l) => l?.name).filter(Boolean);
  const creatorName = String(
    event?.creator?.displayName ||
      event?.creator?.name ||
      event?.triggerActor?.displayName ||
      event?.triggerActor?.name ||
      ""
  ).trim();
  const guidanceText = formatGuidance(event?.guidance);
  const rawCommentBody = String(event?.promptBody || event?.comment?.body || "").trim();
  const latestPrompt = isLinearThreadPlaceholder(rawCommentBody) ? "" : rawCommentBody;
  const promptContext = String(event?.promptContext || "").trim();

  const { repos, projectName, teamName } = extractRepoHints({
    issueContext: issue,
    promptContext,
    comment: latestPrompt || event?.comment,
    existing,
  });

  const headerTitle = isFollowUp ? "[Linear Follow-up]" : "[New Linear Issue]";
  const headerLines = [
    `# ${headerTitle} ${identifier}${title ? `: ${title}` : ""}`,
    "",
    issueUrl ? `- **Issue URL**: ${issueUrl}` : null,
    stateName ? `- **State**: ${stateName}` : null,
    teamName ? `- **Team**: ${teamName}` : null,
    projectName ? `- **Project**: ${projectName}` : null,
    labels.length > 0 ? `- **Labels**: ${labels.join(", ")}` : null,
    suggestedBranch ? `- **Suggested Branch**: \`${suggestedBranch}\`` : null,
    repos.length > 0 ? `- **Repo Hints**: ${repos.map((r) => `\`${r}\``).join(", ")}` : null,
    creatorName ? `- **Triggered By**: ${creatorName}` : null,
  ].filter((line) => line !== null);

  const hasExistingPrContext = Boolean(
    isFollowUp ||
      existing?.prUrl ||
      existing?.prBranch ||
      existing?.prRepo ||
      existing?.claudeSessionUrl
  );
  const existingPrLines = [];
  if (hasExistingPrContext) {
    existingPrLines.push(
      "",
      "## Existing Pull Request / Session",
      existing?.prUrl ? `- **PR URL**: ${existing.prUrl}` : null,
      existing?.prRepo ? `- **PR Repo**: \`${existing.prRepo}\`` : null,
      existing?.prNumber ? `- **PR Number**: #${existing.prNumber}` : null,
      existing?.prBranch ? `- **PR Branch**: \`${existing.prBranch}\`` : null,
      existing?.claudeSessionUrl ? `- **Previous Cloud Session**: ${existing.claudeSessionUrl}` : null,
      "- **IMPORTANT**: Check out the existing PR branch and push new commits to it instead of opening a duplicate PR."
    );
  }

  const fixedTailLines = ["", ...buildCallbackSectionLines(sessionCallback, repos[0])];
  const headerText = headerLines.join("\n");
  const existingPrText = existingPrLines.filter((line) => line !== null).join("\n");
  const tailText = fixedTailLines.join("\n");
  const prefixText = [headerText, existingPrText].filter((p) => Boolean(p && p.trim())).join("\n");

  const remainingForVariable = Math.max(
    0,
    MAX_ROUTINE_FIRE_TEXT_CHARS - prefixText.length - tailText.length - 8
  );

  // Allocate variable-section budgets by priority so long descriptions never crowd out
  // the triggering prompt or recent cross-thread review comments:
  // 1) Latest Trigger Prompt, 2) Recent Comments, 3) Workspace Guidance, 4) Issue Description.
  let remainingBudget = remainingForVariable;

  let promptSection = "";
  if (latestPrompt || promptContext) {
    const promptHeading = "\n## Latest Trigger Prompt\n";
    const promptMax = Math.min(12_000, Math.max(1_000, Math.floor(remainingBudget * 0.35)));
    const promptParts = [];
    if (latestPrompt) {
      promptParts.push(truncateBlock(latestPrompt, promptMax));
    }
    if (promptContext && promptContext !== latestPrompt) {
      const usedPrompt = promptParts.join("\n\n").length;
      const contextMax = Math.max(0, promptMax - usedPrompt - 2);
      if (contextMax > 0) {
        promptParts.push(truncateBlock(promptContext, contextMax));
      }
    }
    const promptBody = promptParts.filter(Boolean).join("\n\n");
    if (promptBody) {
      promptSection = `${promptHeading}${promptBody}`;
      remainingBudget = Math.max(0, remainingBudget - promptSection.length - 1);
    }
  }

  let commentsSection = "";
  const commentsHeading = "\n## Recent Comments\n";
  const commentsCap = Math.min(
    DEFAULT_MAX_RENDER_TOTAL_CHARS,
    Math.max(0, remainingBudget - commentsHeading.length - 1)
  );
  if (commentsCap > 0) {
    const formattedComments = formatIssueCommentsBlock(issue, {
      excludeExactLatestBody: latestPrompt,
      maxComments: DEFAULT_MAX_RENDER_COMMENTS,
      maxPerCommentChars: DEFAULT_MAX_RENDER_COMMENT_CHARS,
      maxTotalChars: commentsCap,
    });
    if (formattedComments.text) {
      commentsSection = `${commentsHeading}${formattedComments.text}`;
      remainingBudget = Math.max(0, remainingBudget - commentsSection.length - 1);
    }
  }

  let guidanceSection = "";
  if (guidanceText && remainingBudget > 40) {
    const guidanceHeading = "\n## Workspace Guidance\n";
    const guidanceCap = Math.min(
      10_000,
      Math.max(0, remainingBudget - guidanceHeading.length - 1)
    );
    if (guidanceCap > 0) {
      guidanceSection = `${guidanceHeading}${truncateBlock(guidanceText, guidanceCap)}`;
      remainingBudget = Math.max(0, remainingBudget - guidanceSection.length - 1);
    }
  }

  const description = String(issue.description || "").trim();
  let descriptionSection = "";
  if (description && remainingBudget > 40) {
    const descriptionHeading = "\n## Issue Description\n";
    const descriptionCap = Math.max(0, remainingBudget - descriptionHeading.length - 1);
    if (descriptionCap > 0) {
      descriptionSection = `${descriptionHeading}${truncateBlock(description, descriptionCap)}`;
      remainingBudget = Math.max(0, remainingBudget - descriptionSection.length - 1);
    }
  }

  const variableTextRaw = [
    guidanceSection,
    descriptionSection,
    commentsSection,
    promptSection,
  ]
    .filter(Boolean)
    .join("\n");
  const boundedVariableText = truncateBlock(variableTextRaw, remainingForVariable);

  const combined = [prefixText, boundedVariableText, tailText]
    .filter((part) => Boolean(part && part.trim()))
    .join("\n");

  if (combined.length <= MAX_ROUTINE_FIRE_TEXT_CHARS) {
    return combined;
  }
  const hardPrefixCap = Math.max(0, MAX_ROUTINE_FIRE_TEXT_CHARS - tailText.length - 4);
  return `${truncateRoutineText(prefixText, hardPrefixCap)}\n${tailText}`.slice(
    0,
    MAX_ROUTINE_FIRE_TEXT_CHARS
  );
}

/**
 * Build a GitHub CI failure or PR review feedback payload for Anthropic Routine /fire.
 */
export function buildClaudeRoutineGitHubFeedbackText({
  ghEvent,
  session = null,
  attempts = 1,
  maxRounds = 3,
  sessionCallback = null,
} = {}) {
  const repo = String(ghEvent?.repo || session?.prRepo || session?.githubRepo || "").trim();
  const branch = String(
    ghEvent?.branch || session?.prBranch || session?.suggestedBranchName || ""
  ).trim();
  const prNumber = ghEvent?.prNumber ?? session?.prNumber ?? null;
  const prUrl = String(ghEvent?.prUrl || session?.prUrl || "").trim();
  const issueLabel = String(session?.issueIdentifier || "").trim();
  const isCi = ghEvent?.kind === "ci_failure";

  const headerLines = [
    `# ${isCi ? "[GitHub CI Failure]" : "[GitHub PR Review Feedback]"}${issueLabel ? ` ${issueLabel}` : ""}`,
    "",
    repo ? `- **Repository**: \`${repo}\`` : null,
    prNumber ? `- **PR Number**: #${prNumber}` : null,
    prUrl ? `- **PR URL**: ${prUrl}` : null,
    branch ? `- **Branch**: \`${branch}\`` : null,
    `- **Auto-Fix Round**: ${attempts}/${maxRounds}`,
    session?.claudeSessionUrl ? `- **Previous Cloud Session**: ${session.claudeSessionUrl}` : null,
  ].filter((line) => line !== null);

  const detailLines = [];
  if (isCi) {
    detailLines.push(
      "",
      "## Failed Check Details",
      ghEvent?.name ? `- **Check**: ${ghEvent.name}` : null,
      ghEvent?.conclusion ? `- **Conclusion**: ${ghEvent.conclusion}` : null,
      ghEvent?.headSha ? `- **Head SHA**: \`${ghEvent.headSha}\`` : null,
      ghEvent?.detailsUrl ? `- **Details URL**: ${ghEvent.detailsUrl}` : null
    );
    if (ghEvent?.summary) {
      detailLines.push("", "### Failure Summary", truncateBlock(ghEvent.summary, 4_000));
    }
  } else {
    detailLines.push(
      "",
      "## Review Feedback Details",
      ghEvent?.reviewer ? `- **Reviewer**: @${ghEvent.reviewer}` : null,
      ghEvent?.state ? `- **Review State**: ${ghEvent.state}` : null,
      ghEvent?.reviewId ? `- **Review ID**: ${ghEvent.reviewId}` : null,
      ghEvent?.filePath
        ? `- **Location**: \`${ghEvent.filePath}${ghEvent?.line ? `:${ghEvent.line}` : ""}\``
        : null,
      ghEvent?.commentUrl || ghEvent?.reviewUrl
        ? `- **Feedback URL**: ${ghEvent.commentUrl || ghEvent.reviewUrl}`
        : null
    );
    if (ghEvent?.body) {
      detailLines.push("", "### Reviewer Comment", truncateBlock(ghEvent.body, 8_000));
    }
    if (repo && prNumber) {
      detailLines.push(
        "",
        "### Fetch Complete Inline Review Comments (GitHub REST)",
        `- Always inspect all inline comments on this PR/review via REST before fixing: \`gh api repos/${repo}/pulls/${prNumber}/comments\`${
          ghEvent?.reviewId
            ? ` and \`gh api repos/${repo}/pulls/${prNumber}/reviews/${ghEvent.reviewId}/comments\``
            : ""
        }.`,
        "- If you reply to GitHub PR/review comments, include the hidden marker `<!-- agy-agent-reply -->` so your own reply does not re-trigger another review loop."
      );
    }
  }

  const ruleLines = [
    "",
    "## Action Required",
    `1. Check out branch \`${branch || "<pr-branch>"}\` in repository \`${repo || "<owner>/<repo>"}\`.`,
    isCi
      ? "2. Diagnose and fix the failing check/test, run verification locally in the workspace, and push commits to the **same PR branch** (do not open a new PR)."
      : "2. Address the review feedback cleanly, run relevant tests, and push commits to the **same PR branch** (do not open a new PR).",
  ];

  const callbackUrl = String(sessionCallback?.callbackUrl || "").trim();
  const callbackToken = String(sessionCallback?.callbackToken || "").trim();
  if (callbackUrl && callbackToken) {
    ruleLines.push(
      "3. Report progress (`thought`) and final completion (`response` including `prUrl` and `prBranch`) or failure (`error`) via Linear Session Callback:",
      `   - Callback URL: \`${callbackUrl}\``,
      `   - Bearer Token: \`${callbackToken}\``,
      "   - NEVER commit or expose the Bearer token in code, PR descriptions, or git history."
    );
  }

  const headerText = headerLines.join("\n");
  const ruleText = ruleLines.join("\n");
  const detailTextRaw = detailLines.filter((l) => l !== null).join("\n");
  const detailBudget = Math.max(
    0,
    MAX_ROUTINE_FIRE_TEXT_CHARS - headerText.length - ruleText.length - 8
  );
  const boundedDetails = truncateBlock(detailTextRaw, detailBudget);

  const combined = [headerText, boundedDetails, ruleText]
    .filter((part) => Boolean(part && part.trim()))
    .join("\n");

  return combined.length <= MAX_ROUTINE_FIRE_TEXT_CHARS
    ? combined
    : `${truncateRoutineText(headerText, Math.max(0, MAX_ROUTINE_FIRE_TEXT_CHARS - ruleText.length - 4))}\n${ruleText}`.slice(
        0,
        MAX_ROUTINE_FIRE_TEXT_CHARS
      );
}

function redactToken(message, token) {
  const text = String(message || "");
  if (!token) {
    return text;
  }
  return text.split(token).join("[redacted]");
}

/**
 * Trigger an Anthropic Claude Code Routine via its official /fire HTTPS endpoint.
 */
export async function fireClaudeRoutine({
  fireUrl = "",
  routineId = "",
  apiBaseUrl = "",
  token = "",
  betaHeader = "",
  apiVersion = "",
  text = "",
  fetchImpl = fetch,
} = {}) {
  const resolvedUrl = resolveRoutineFireUrl({ fireUrl, routineId, apiBaseUrl });
  if (!resolvedUrl) {
    throw new Error(
      "Missing or invalid Anthropic Routine /fire URL (CLAUDE_ROUTINE_FIRE_URL / CLAUDE_ROUTINE_ID)"
    );
  }
  const cleanToken = String(token || "").trim();
  if (!cleanToken) {
    throw new Error("Missing Anthropic Routine bearer token (CLAUDE_ROUTINE_TOKEN)");
  }

  const safeText = truncateRoutineText(String(text || ""), MAX_ROUTINE_FIRE_TEXT_CHARS);
  const signal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(20_000)
      : undefined;
  const res = await fetchImpl(resolvedUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cleanToken}`,
      "anthropic-beta": String(betaHeader || "").trim() || DEFAULT_CLAUDE_ROUTINE_BETA,
      "anthropic-version": String(apiVersion || "").trim() || DEFAULT_CLAUDE_ROUTINE_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: safeText }),
    ...(signal ? { signal } : {}),
  });

  const rawBody = await res.text();
  let data = null;
  if (rawBody) {
    try {
      data = JSON.parse(rawBody);
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const rawReason =
      data?.error?.message || data?.error || data?.message || rawBody || res.statusText || "Error";
    const snippet = redactToken(
      typeof rawReason === "string" ? rawReason : JSON.stringify(rawReason),
      cleanToken
    )
      .trim()
      .slice(0, 400);
    throw new Error(`Anthropic Routine /fire failed (${res.status}): ${snippet}`);
  }

  const sessionId = String(data?.claude_code_session_id || data?.session_id || "").trim();
  const explicitUrl = String(data?.claude_code_session_url || data?.url || "").trim();
  const sessionUrl =
    explicitUrl || (sessionId ? `https://claude.ai/code/${sessionId}` : "");

  return {
    ok: true,
    sessionId,
    sessionUrl,
    raw: data,
  };
}

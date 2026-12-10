import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_MAX_RENDER_COMMENT_CHARS,
  DEFAULT_MAX_RENDER_COMMENTS,
  formatIssueCommentsBlock,
  resolveThreadRootCommentId,
} from "./issue-comments.mjs";
import { shouldPassEffortFlag } from "./model-selection.mjs";
import { isLinearThreadPlaceholder } from "./webhook.mjs";

const execFileAsync = promisify(execFile);

const BEARER_TOKEN_RE = /(Authorization\s*:\s*Bearer\s+)[^\s"'`,;)]+|(\bBearer\s+)[A-Za-z0-9._-]{8,}/gi;
const SIGNED_URL_SIG_RE = /([?&](?:signature|token|access_token)=)[^&\s"'<>)}]+/gi;
const MAX_RETAINED_FAILURE_LOGS = 20;

function pruneOldLauncherLogs(logsDir, maxFiles = MAX_RETAINED_FAILURE_LOGS) {
  try {
    const entries = fs
      .readdirSync(logsDir)
      .filter((name) => name.startsWith("agy-") && name.endsWith(".log"))
      .map((name) => {
        const full = path.join(logsDir, name);
        const st = fs.statSync(full);
        return { full, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of entries.slice(maxFiles)) {
      try {
        fs.unlinkSync(item.full);
      } catch {
        // Ignore individual unlink failures
      }
    }
  } catch {
    // Ignore directory read errors
  }
}

export function sanitizeLauncherDiagnosticText(text) {
  return String(text || "")
    .replace(BEARER_TOKEN_RE, (_m, p1, p2) => `${p1 || p2}[REDACTED]`)
    .replace(SIGNED_URL_SIG_RE, "$1[REDACTED]");
}

class Semaphore {
  constructor(limit) {
    this.limit = Math.max(1, limit);
    this.active = 0;
    this.waiters = [];
  }

  async run(fn) {
    if (this.active >= this.limit) {
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

function buildSessionCallbackInstructions(sessionCallback, { watcherMirrorsCompletion = false } = {}) {
  if (!sessionCallback?.callbackUrl || !sessionCallback?.callbackToken) {
    return [];
  }
  if (watcherMirrorsCompletion) {
    return [
      "",
      "## Linear Sync",
      "- Your final message in this session is mirrored verbatim to Linear when the turn finishes; end directly with a clear, concise final reply and PR link (if opened).",
    ];
  }
  const { agentSessionId, callbackUrl, callbackToken } = sessionCallback;
  return [
    "",
    "## Linear Agent Session Callback Protocol (Required)",
    `- Linear AgentSession (\`${agentSessionId}\`) is held \`active\` and handed off to you.`,
    `- **Callback URL**: \`${callbackUrl}\``,
    `- **Authorization Header**: \`Authorization: Bearer ${callbackToken}\` (scoped to this AgentSession only; never commit, write to files, or expose in PRs/visible replies)`,
    "- **Primary lossless Markdown delivery**: Before finishing your turn, POST your **COMPLETE, full Markdown reply** (not an abridged summary) to the Callback URL so formatting, code blocks, and tables arrive cleanly in Linear without terminal line-wrapping:",
    `  - **Completed turn**: \`{"type":"response","body":"<your full Markdown reply>"}\` (also include \`"prUrl":"https://github.com/owner/repo/pull/123"\` and \`"prBranch":"..."\` when a PR exists)`,
    `  - **Need human input (moves session to \`awaitingInput\`)**: \`{"type":"elicitation","body":"<your full Markdown questions/options>"}\` (IMPORTANT: when waiting on human decisions, you MUST send an explicit \`elicitation\` callback; the background watcher fallback always closes with \`response\`)`,
    `  - **Unrecoverable failure**: \`{"type":"error","body":"<failure reason>"}\``,
    "- **JSON encoding**: Use `python3` or `jq` to JSON-encode multi-line Markdown cleanly (avoid hand-escaping quotes/newlines in shell strings). A background stream watcher mirrors live tool steps and acts as an automatic fallback, so you do not need to send routine `thought`/`action` callbacks on every step.",
    "- Example (safe multi-line Markdown POST):",
    "  ```bash",
    `  python3 -c 'import json,sys,urllib.request; body=sys.stdin.read(); req=urllib.request.Request("${callbackUrl}", data=json.dumps({"type":"response","body":body}).encode(), headers={"Authorization":"Bearer ${callbackToken}","Content-Type":"application/json"}); urllib.request.urlopen(req, timeout=30)' <<'__LINEAR_CALLBACK_EOF__'`,
    "  <your complete Markdown reply here>",
    "  __LINEAR_CALLBACK_EOF__",
    "  ```",
    "- **Scope note**: Use the Callback above for **AgentSession lifecycle** updates (`response` / `elicitation` / `error`). Use the cloud `linear` CLI (`/home/antigravity/.gemini/bin/linear`) if you also need to read upstream issue relations or post standalone issue comments.",
  ];
}

function buildCompactCallbackReminder(sessionCallback, { watcherMirrorsCompletion = false } = {}) {
  if (watcherMirrorsCompletion || !sessionCallback?.callbackUrl || !sessionCallback?.callbackToken) {
    return [];
  }
  return [
    "",
    `> Callback (primary lossless Markdown reply): POST \`${sessionCallback.callbackUrl}\` · \`Authorization: Bearer ${sessionCallback.callbackToken}\` · JSON \`{"type":"response"|"elicitation"|"error","body":"<your complete Markdown reply>"}\` (add \`"prUrl"\` if applicable; JSON-encode via \`python3\`/\`jq\`; never commit or paste this token).`,
  ];
}

function escapeXmlAttr(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function renderFallbackIssueXml(issueContext) {
  const identifier = issueContext?.identifier || "UNKNOWN-ISSUE";
  const title = issueContext?.title || "(no title)";
  const description = String(issueContext?.description || "").trim();
  const teamName = issueContext?.team?.name || issueContext?.team?.key || "";
  const projectName = issueContext?.project?.name || "";
  const parent = issueContext?.parent;
  const labels = (issueContext?.labels?.nodes || []).map((l) => l?.name).filter(Boolean);

  const lines = [`<issue identifier="${escapeXmlAttr(identifier)}">`, `<title>${title}</title>`];
  if (description) {
    lines.push("<description>", description, "</description>");
  }
  if (teamName) {
    lines.push(`<team name="${escapeXmlAttr(teamName)}"/>`);
  }
  for (const label of labels) {
    lines.push(`<label>${label}</label>`);
  }
  if (projectName) {
    lines.push(`<project name="${escapeXmlAttr(projectName)}"/>`);
  }
  if (parent?.identifier) {
    const titleAttr = parent.title ? ` title="${escapeXmlAttr(parent.title)}"` : "";
    lines.push(`<parent identifier="${escapeXmlAttr(parent.identifier)}"${titleAttr}/>`);
  }
  lines.push("</issue>");
  return lines.join("\n");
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
    const normalizedContainer = cleanContainer.replace(/\s+/g, " ");
    const normalizedSnippet = cleanSnippet.replace(/\s+/g, " ");
    if (normalizedContainer.includes(normalizedSnippet)) {
      return true;
    }
  }
  return false;
}

export function buildDispatchPrompt({
  issueContext,
  comment,
  promptContext,
  guidance = null,
  creator = null,
  project,
  workflow = null,
  memoryBank = "",
  memoryContext = null,
  sessionCallback = null,
  watcherMirrorsCompletion = false,
}) {
  const identifier = issueContext?.identifier || "UNKNOWN-ISSUE";
  const branchName = String(issueContext?.branchName || "").trim();
  const url = String(issueContext?.url || "").trim();
  const stateName = String(issueContext?.state?.name || "").trim();
  const priorityLabel = String(issueContext?.priorityLabel || "").trim();
  const parent = issueContext?.parent;
  const triggerUser = String(creator?.displayName || creator?.name || "").trim();
  const rawPromptContext = String(promptContext || "").trim();
  const hasIssueXml = /<issue\b/i.test(rawPromptContext);
  const rawCommentBody = String(comment?.body || "").trim();
  const commentBody = isLinearThreadPlaceholder(rawCommentBody) ? "" : rawCommentBody;
  const guidanceText = formatGuidance(guidance);
  const workflowBody = String(workflow?.body || "").trim();
  const cleanMemoryBank = String(memoryBank || "").trim();
  const prefetchedMarkdown = String(memoryContext?.markdown || "").trim();
  const bankAttr = cleanMemoryBank || String(memoryContext?.bank || "global").trim() || "global";
  const bankFlag = cleanMemoryBank ? ` --bank ${cleanMemoryBank}` : "";
  const wipDocId = `wip-${identifier}`;

  const statusParts = [
    stateName ? `State: ${stateName}` : null,
    priorityLabel ? `Priority: ${priorityLabel}` : null,
  ].filter(Boolean);

  const parentLine =
    parent?.identifier && !rawPromptContext.includes(parent.identifier)
      ? `Parent issue: ${parent.identifier}${parent.title ? ` (${parent.title})` : ""}`
      : null;

  const memoryBlock = prefetchedMarkdown
    ? `\n<memory_context bank="${escapeXmlAttr(bankAttr)}" prefetched="true" project_initialized="${memoryContext?.projectInitialized ? "true" : "false"}">\n${prefetchedMarkdown}\n</memory_context>`
    : null;

  const recentComments = formatIssueCommentsBlock(issueContext, {
    excludeExactLatestBody: commentBody,
    existingContainerText: rawPromptContext,
    maxComments: DEFAULT_MAX_RENDER_COMMENTS,
    maxPerCommentChars: DEFAULT_MAX_RENDER_COMMENT_CHARS,
    maxTotalChars: 16_000,
  });

  const memoryDonePhase = watcherMirrorsCompletion
    ? "delivering your final reply"
    : "sending your final `response` callback (or blocking `elicitation`)";
  const memoryGuideline = prefetchedMarkdown
    ? memoryContext?.projectPrefetchFailed && cleanMemoryBank
      ? `5. **Persistent Memory (\`hindsight-mem\`)**: The \`<memory_context>\` block above contains \`global\` preferences, but prefetching project bank \`${cleanMemoryBank}\` temporarily failed — if \`hindsight-mem\` is available, run \`hindsight-mem context "<task keywords>"${bankFlag} --format compact --budget low --max-tokens 1500 --fail-soft\` at task start. Before ${memoryDonePhase}, retain any non-obvious debugging root cause, agreed architectural decision, user correction, or cross-session WIP handoff via \`hindsight-mem retain${bankFlag} --doc-id ${wipDocId} --context <decision|wip|bugfix|conventions> "<concise summary>"\` (pass \`--global\` ONLY for universal cross-project preferences; never store secrets or duplicate \`AGENTS.md\`).`
      : `5. **Persistent Memory (\`hindsight-mem\`)**: The \`<memory_context>\` block above was prefetched from Hindsight (\`global\`${cleanMemoryBank ? ` + \`${cleanMemoryBank}\`` : ""}) — **do NOT re-run \`hindsight-mem context\` on Turn 1** unless you need a targeted \`recall\` for a different topic. Before ${memoryDonePhase}, retain any non-obvious debugging root cause, agreed architectural decision, user correction, or cross-session WIP handoff via \`hindsight-mem retain${bankFlag} --doc-id ${wipDocId} --context <decision|wip|bugfix|conventions> "<concise summary>"\` (pass \`--global\` ONLY for universal cross-project preferences; never store secrets or duplicate \`AGENTS.md\`).`
    : `5. **Persistent Memory (\`hindsight-mem\`)**: If \`hindsight-mem\` is available, run \`hindsight-mem context "<task keywords>"${bankFlag} --format compact --budget low --max-tokens 1500 --fail-soft\` at task start. Before ${memoryDonePhase}, retain any non-obvious debugging root cause, agreed architectural decision, user correction, or cross-session WIP handoff via \`hindsight-mem retain${bankFlag} --doc-id ${wipDocId} --context <decision|wip|bugfix|conventions> "<concise summary>"\` (pass \`--global\` ONLY for universal cross-project preferences; never store secrets or duplicate \`AGENTS.md\`).`;

  const lines = [
    `Work on Linear issue ${identifier}:`,
    "",
    branchName ? `Suggested branch name: ${branchName}` : null,
    url ? `Issue URL: ${url}` : null,
    statusParts.length ? statusParts.join(" | ") : null,
    parentLine,
    triggerUser ? `Triggered by: ${triggerUser}` : null,
    project?.name ? `Target project: ${project.name}` : null,
    "",
    hasIssueXml ? rawPromptContext : renderFallbackIssueXml(issueContext),
    !hasIssueXml && rawPromptContext ? `\n## Linear Prompt Context\n${rawPromptContext}` : null,
    recentComments.text ? `\n## Recent Issue Comments\n${recentComments.text}` : null,
    commentBody && !isTextAlreadyIncluded(commentBody, rawPromptContext)
      ? `\n## Triggering Comment\n${commentBody}`
      : null,
    guidanceText ? `\n## Linear Guidance\n${guidanceText}` : null,
    workflowBody
      ? `\n## Repository Workflow Policy (${workflow.path || "WORKFLOW.md"})\n${workflowBody}`
      : null,
    project?.extraInstructions ? `\n## Project Instructions\n${project.extraInstructions}` : null,
    memoryBlock,
    "",
    "## Git Branch, PR Linking & Execution Guidelines",
    branchName
      ? `1. **Git Branch & Linear PR Auto-Linking**: Whenever making code changes, use the exact \`Suggested branch name\` above (\`git checkout -B "${branchName}"\`, or pull & continue if the remote branch already exists) instead of inventing \`feat/...\` or \`fix/...\` branch names. Keep \`${identifier}\` in the PR title so GitHub <-> Linear auto-linking and workflow transitions trigger cleanly. For read-only research or design-only tickets, do not modify code or create branches.`
      : `1. **Git Branch & Linear PR Auto-Linking**: Whenever making code changes, include \`${identifier}\` in both the branch name and PR title so GitHub <-> Linear auto-linking and workflow transitions trigger cleanly. For read-only research or design-only tickets, do not modify code or create branches.`,
    workflowBody
      ? "2. **Autonomous Execution & Verification**: Complete the issue autonomously inside this cloud Remote Project; when changing code, follow the Repository Workflow Policy above and run required checks before opening a PR."
      : "2. **Autonomous Execution & Verification**: Complete the issue autonomously inside this cloud Remote Project; if a root `WORKFLOW.md` exists in the repository, read and follow its verification gates before opening a PR.",
    `3. **Linear CLI**: If configured in the remote environment (\`/home/antigravity/.gemini/bin/linear\`), you can inspect issue relations/comments, update workflow states (\`In Progress\` / \`In Review\`), or add comments via \`linear issue comment add ${identifier}\`.`,
    watcherMirrorsCompletion
      ? "4. **Unattended Run**: Do not wait for interactive local terminal prompts; drive the task to completion and clearly state any blocking human decision in your final reply."
      : "4. **Unattended Run**: Do not wait for interactive local terminal prompts; drive the task to completion or send an explicit `elicitation` callback if blocked on human input.",
    memoryGuideline,
    ...buildSessionCallbackInstructions(sessionCallback, { watcherMirrorsCompletion }),
  ];

  return lines.filter((line) => line !== null).join("\n");
}

export function buildFollowUpPrompt({
  issueIdentifier,
  comment,
  promptContext,
  issueContext = null,
  threadRootCommentId = null,
  sessionCallback = null,
  watcherMirrorsCompletion = false,
}) {
  const rawCommentBody = String(comment?.body || "").trim();
  const commentBody = isLinearThreadPlaceholder(rawCommentBody) ? "" : rawCommentBody;
  const rawPromptContext = String(promptContext || "").trim();
  const cleanIdentifier = String(issueIdentifier || "").trim();
  const basePrompt =
    commentBody ||
    rawPromptContext ||
    `Continue working on ${cleanIdentifier || "this task"}.`;

  const resolvedThreadRoot =
    String(threadRootCommentId || "").trim() || resolveThreadRootCommentId(comment) || null;
  const crossThreadComments = formatIssueCommentsBlock(issueContext, {
    excludeThreadRootId: resolvedThreadRoot,
    excludeExactLatestBody: commentBody,
    existingContainerText: rawPromptContext,
    maxComments: DEFAULT_MAX_RENDER_COMMENTS,
    maxPerCommentChars: DEFAULT_MAX_RENDER_COMMENT_CHARS,
    maxTotalChars: 16_000,
  });

  const parts = [basePrompt];
  if (crossThreadComments.text) {
    parts.push(
      "",
      "## Other Issue Comments (Cross-Thread Context)",
      "<other_issue_comments>",
      crossThreadComments.text,
      "</other_issue_comments>"
    );
  }
  if (!watcherMirrorsCompletion) {
    parts.push(...buildCompactCallbackReminder(sessionCallback, { watcherMirrorsCompletion }));
  }
  return parts.join("\n");
}

export function buildGitHubFeedbackPrompt({
  issueIdentifier = "",
  branchName = "",
  feedback,
  memoryBank = "",
  sessionCallback = null,
  watcherMirrorsCompletion = false,
}) {
  const cleanIdentifier = String(issueIdentifier || "").trim() || "UNKNOWN-ISSUE";
  const cleanBranch = String(branchName || feedback?.branch || "").trim();
  const cleanMemoryBank = String(memoryBank || "").trim();
  const bankFlag = cleanMemoryBank ? ` --bank ${cleanMemoryBank}` : "";

  let lines;
  if (feedback?.kind === "ci_failure") {
    lines = [
      `GitHub CI check failed for Linear issue ${cleanIdentifier}:`,
      cleanBranch ? `Branch: ${cleanBranch}` : null,
      feedback.repo ? `Repository: ${feedback.repo}` : null,
      feedback.name ? `Failing check/workflow: ${feedback.name}` : null,
      feedback.conclusion ? `Conclusion: ${feedback.conclusion}` : null,
      feedback.headSha ? `Commit SHA: ${feedback.headSha}` : null,
      feedback.detailsUrl ? `Details URL: ${feedback.detailsUrl}` : null,
      feedback.summary ? `\n## Failure Summary\n${feedback.summary}` : null,
      "",
      `Pull branch \`${cleanBranch || "the current PR branch"}\`, inspect the failing CI logs (via \`gh run view\` / \`gh pr checks\`), fix the root cause, verify locally, and push to the same branch.`,
    ];
  } else {
    const repoHint = feedback?.repo || "<owner>/<repo>";
    const prHint = feedback?.prNumber || "<pr-number>";
    lines = [
      `GitHub Pull Request review feedback received for Linear issue ${cleanIdentifier}:`,
      cleanBranch ? `Branch: ${cleanBranch}` : null,
      feedback?.repo ? `Repository: ${feedback.repo}` : null,
      feedback?.prNumber ? `PR: #${feedback.prNumber}` : null,
      feedback?.prUrl ? `PR URL: ${feedback.prUrl}` : null,
      feedback?.reviewer ? `Reviewer: @${feedback.reviewer}` : null,
      feedback?.reviewId ? `Review ID: ${feedback.reviewId}` : null,
      "",
      `Pull branch \`${cleanBranch || "the current PR branch"}\`, fetch all unresolved PR review comments/threads via \`gh\` (e.g. \`gh api graphql\` \`reviewThreads\` and \`gh api repos/${repoHint}/pulls/${prHint}/comments\`), evaluate and address every valid finding, verify locally, push to the same branch, reply concisely if needed (always append \`<!-- agy-agent-reply -->\` to any PR comment you post so the bridge does not re-trigger on your own reply), and resolve each addressed review comment thread via GitHub GraphQL \`resolveReviewThread\`.`,
    ];
  }

  lines.push(
    "",
    `> Memory: If this CI fix / PR review uncovers a non-obvious root cause or standing convention, retain it before ${watcherMirrorsCompletion ? "finishing" : "final `response`"} via \`hindsight-mem retain${bankFlag} --doc-id wip-${cleanIdentifier} --context <bugfix|conventions|wip> "<concise summary>"\` (never store secrets).`
  );
  lines.push(...buildCompactCallbackReminder(sessionCallback, { watcherMirrorsCompletion }));

  return lines.filter((line) => line !== null).join("\n");
}

/**
 * Spawns isolated `agy --remote-agent` cloud sessions via `scripts/launch_remote_agent.py`.
 */
export class RemoteAgentLauncher {
  constructor({ config, execFileImpl = execFileAsync, logger = console }) {
    this.config = config;
    this.execFileImpl = execFileImpl;
    this.logger = logger;
    this.semaphore = new Semaphore(config.launcher.maxConcurrentLaunches);
    this._activeControllers = new Set();
  }

  stopAll() {
    for (const controller of Array.from(this._activeControllers)) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors
      }
    }
    this._activeControllers.clear();
  }

  async _execTracked(bin, args, options = {}) {
    if (this.execFileImpl !== execFileAsync) {
      return this.execFileImpl(bin, args, options);
    }
    const controller = new AbortController();
    this._activeControllers.add(controller);
    try {
      return await this.execFileImpl(bin, args, {
        ...options,
        signal: controller.signal,
      });
    } finally {
      this._activeControllers.delete(controller);
    }
  }

  _buildLauncherError(parsed, { tag, conversationId, remoteProject }) {
    const message = parsed?.error || "Remote agent launcher failed";
    const safeLogTail = sanitizeLauncherDiagnosticText(parsed?.logTail || "").trim();
    const safePtyTail = sanitizeLauncherDiagnosticText(parsed?.ptyTail || "").trim();
    const diagParts = [
      `tag=${tag || "job"}`,
      conversationId ? `conv=${conversationId}` : null,
      remoteProject ? `project=${remoteProject}` : null,
      parsed?.logFile ? `logFile=${parsed.logFile}` : null,
      parsed?.timings ? `timings=${JSON.stringify(parsed.timings)}` : null,
      `error=${JSON.stringify(message)}`,
      safeLogTail ? `logTail=${JSON.stringify(safeLogTail.slice(-400))}` : null,
      safePtyTail ? `ptyTail=${JSON.stringify(safePtyTail.slice(-400))}` : null,
    ].filter(Boolean);
    this.logger?.warn?.(`[launcher] Remote launch failed ${diagParts.join(" ")}`);

    const err = new Error(message);
    if (safeLogTail) err.logTail = safeLogTail;
    if (safePtyTail) err.ptyTail = safePtyTail;
    if (parsed?.logFile) err.logFile = parsed.logFile;
    if (parsed?.timings) err.timings = parsed.timings;
    return err;
  }

  async launchNew({ remoteProject, mode, model = "", effort = "", issueIdentifier, prompt }) {
    return this._runLauncher({
      remoteProject,
      mode: mode || this.config.launcher.remoteMode,
      model,
      effort,
      tag: issueIdentifier || "dispatch",
      prompt,
    });
  }

  async resume({ conversationId, mode, model = "", effort = "", issueIdentifier, prompt }) {
    return this._runLauncher({
      conversationId,
      mode: mode || this.config.launcher.remoteMode,
      model,
      effort,
      tag: issueIdentifier || "resume",
      prompt,
    });
  }

  async cancel({ conversationId }) {
    const cancelScript = this.config?.paths?.cancelScript;
    if (!conversationId || !cancelScript) {
      return { ok: false, error: "Missing conversationId or cancelScript" };
    }
    const args = [
      cancelScript,
      "--agy-bin",
      this.config.launcher.agyBin,
      "--conversation",
      conversationId,
      "--cwd",
      this.config.rootDir || process.cwd(),
    ];
    try {
      const res = await this._execTracked(this.config.launcher.pythonBin, args, {
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
      });
      const lines = String(res?.stdout || "")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      const lastLine = lines[lines.length - 1] || "{}";
      return JSON.parse(lastLine);
    } catch (err) {
      const lines = String(err?.stdout || "")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      const lastLine = lines[lines.length - 1] || "";
      if (lastLine.startsWith("{")) {
        try {
          return JSON.parse(lastLine);
        } catch {
          // Fall through
        }
      }
      return { ok: false, error: err.message };
    }
  }

  async _runLauncher({ remoteProject = "", conversationId = "", mode, model = "", effort = "", tag, prompt }) {
    return this.semaphore.run(async () => {
      const logsDir = this.config.paths.logsDir;
      fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });

      const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const safeTag = String(tag || "job").replace(/[^A-Za-z0-9._-]+/g, "_");
      const promptFile = path.join(logsDir, `prompt-${safeTag}-${stamp}.txt`);
      const logFile = path.join(logsDir, `agy-${safeTag}-${stamp}.log`);

      fs.writeFileSync(promptFile, prompt, { encoding: "utf8", mode: 0o600 });

      const args = [
        this.config.paths.launchScript,
        "--agy-bin",
        this.config.launcher.agyBin,
        "--prompt-file",
        promptFile,
        "--log-file",
        logFile,
      ];

      if (mode) {
        args.push("--mode", mode);
      }
      if (model) {
        args.push("--model", model);
      }
      if (shouldPassEffortFlag(model, effort)) {
        args.push("--effort", effort);
      }
      if (conversationId) {
        args.push("--conversation", conversationId);
      } else if (remoteProject) {
        args.push("--project", remoteProject);
      }

      if (this.config.launcher.detachMode) {
        args.push("--detach");
      } else {
        args.push("--wait-idle");
      }
      if (this.config.launcher?.disableG1Credits) {
        args.push("--disable-g1-credits");
      }

      let succeeded = false;
      try {
        let stdoutText = "";
        try {
          const res = await this._execTracked(this.config.launcher.pythonBin, args, {
            timeout: 420_000,
            maxBuffer: 4 * 1024 * 1024,
          });
          stdoutText = String(res?.stdout || "");
        } catch (execErr) {
          stdoutText = String(execErr?.stdout || "");
          const lines = stdoutText.trim().split(/\r?\n/).filter(Boolean);
          const lastLine = lines[lines.length - 1] || "";
          if (lastLine.startsWith("{")) {
            let parsedErr = null;
            try {
              parsedErr = JSON.parse(lastLine);
            } catch {
              parsedErr = null;
            }
            if (parsedErr?.error) {
              throw this._buildLauncherError(parsedErr, { tag, conversationId, remoteProject });
            }
          }
          throw execErr;
        }
        const lines = stdoutText
          .trim()
          .split(/\r?\n/)
          .filter(Boolean);
        const lastLine = lines[lines.length - 1] || "{}";
        const parsed = JSON.parse(lastLine);
        if (!parsed.ok) {
          throw this._buildLauncherError(parsed, { tag, conversationId, remoteProject });
        }
        succeeded = true;
        return parsed;
      } finally {
        try {
          if (fs.existsSync(promptFile)) {
            fs.unlinkSync(promptFile);
          }
        } catch {
          // Ignore temp prompt cleanup failure
        }
        // Delete successful launch logs (which can contain HandleUserInput prompt & callback token),
        // and prune older failure logs to prevent unbounded disk & credential accumulation.
        try {
          if (succeeded && fs.existsSync(logFile)) {
            fs.unlinkSync(logFile);
          }
        } catch {
          // Ignore log cleanup failure
        }
        pruneOldLauncherLogs(logsDir);
      }
    });
  }
}

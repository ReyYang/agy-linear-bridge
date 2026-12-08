import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parseDotEnv } from "./config.mjs";
import { extractPullRequestUrls, mergeExternalUrls } from "./github-webhook.mjs";
import { shouldPassEffortFlag } from "./model-selection.mjs";
import { isStoppedStatus } from "./session-state.mjs";

const MAX_LOCAL_CLI_STDOUT_CHARS = 4 * 1024 * 1024;
const MAX_LOCAL_CLI_STDERR_CHARS = 64 * 1024;
const DEFAULT_PROGRESS_THROTTLE_MS = 12_000;

function getEnvDeniedPathPatterns() {
  return String(process.env.LOCAL_DENIED_PATH_PATTERNS || "")
    .split(/[,\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function tryRealPath(targetPath) {
  const abs = path.resolve(String(targetPath || "").trim());
  try {
    return fs.realpathSync(abs);
  } catch {
    const trailing = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return abs;
      }
      trailing.unshift(path.basename(cur));
      cur = parent;
      try {
        const realAncestor = fs.realpathSync(cur);
        return path.join(realAncestor, ...trailing);
      } catch {
        // continue walking up
      }
    }
  }
}

export function resolveLocalTimeoutSec(
  project = {},
  projectsConfig = null,
  fallbackSec = 3600
) {
  const candidates = [project?.localTimeoutSec, projectsConfig?.defaultLocalTimeoutSec];
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === "") {
      continue;
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      continue;
    }
    if (n === 0) {
      return 0;
    }
    return Math.max(30, Math.round(n));
  }
  return fallbackSec;
}

/**
 * Validate that a local execution directory stays strictly inside configured personal
 * allowlisted roots and never matches company/forbidden repository patterns.
 */
export function assertAllowedLocalCwd(cwd, projectsConfig = null) {
  const rawCwd = String(cwd || "").trim();
  if (!rawCwd) {
    throw new Error("Local execution blocked: missing localCwd");
  }
  const resolvedCwd = tryRealPath(rawCwd);
  const lowerCwd = resolvedCwd.toLowerCase();

  const configuredDenied = Array.isArray(projectsConfig?.deniedPathPatterns)
    ? projectsConfig.deniedPathPatterns
    : [];
  const deniedPatterns = [...getEnvDeniedPathPatterns(), ...configuredDenied]
    .map((p) => String(p || "").trim().toLowerCase())
    .filter(Boolean);
  for (const pat of deniedPatterns) {
    if (lowerCwd.includes(pat)) {
      throw new Error(`Local execution blocked: cwd matches restricted pattern "${pat}"`);
    }
  }

  const roots = (Array.isArray(projectsConfig?.allowedLocalRoots)
    ? projectsConfig.allowedLocalRoots
    : []
  )
    .map((r) => String(r || "").trim())
    .filter(Boolean)
    .map(tryRealPath);

  if (roots.length === 0) {
    throw new Error("Local execution blocked: allowedLocalRoots is empty");
  }

  const withinRoot = roots.some((root) => {
    const rel = path.relative(root, resolvedCwd);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
  if (!withinRoot) {
    throw new Error(
      `Local execution blocked: cwd "${resolvedCwd}" is outside allowedLocalRoots`
    );
  }
  return resolvedCwd;
}

/**
 * Validate that a project dispatched to Remote Agent never references denied repository patterns.
 */
export function assertAllowedRemoteProject(project, projectsConfig = null) {
  const candidates = [project?.githubRepo, project?.key, project?.name]
    .map((v) => String(v || "").trim().toLowerCase())
    .filter(Boolean);
  const configuredDenied = Array.isArray(projectsConfig?.deniedPathPatterns)
    ? projectsConfig.deniedPathPatterns
    : [];
  const deniedPatterns = [...getEnvDeniedPathPatterns(), ...configuredDenied]
    .map((p) => String(p || "").trim().toLowerCase())
    .filter(Boolean);
  for (const cand of candidates) {
    for (const pat of deniedPatterns) {
      if (cand.includes(pat)) {
        throw new Error(`Remote execution blocked: project matches restricted pattern "${pat}"`);
      }
    }
  }
}

/**
 * Resolve cross-platform default env file candidates for the local `agy` bridge.
 */
export function resolveDefaultLocalBridgeEnvPaths({
  platform = process.platform,
  homeDir = os.homedir(),
  envFile = process.env.LOCAL_AGY_BRIDGE_ENV_FILE,
} = {}) {
  const explicit = String(envFile || "").trim();
  if (explicit) {
    return [explicit];
  }
  const home = String(homeDir || "").trim();
  if (platform === "darwin") {
    return [
      path.join(home, ".config", "openbot", "agy-bridge.env"),
      path.join(home, "OpenBot", "Shared", "agy-bridge.env"),
      path.join(home, ".agy-bridge.env"),
    ];
  }
  return [
    "/var/lib/openbot/OpenBot/Shared/agy-bridge.env",
    ...(home
      ? [
          path.join(home, ".config", "openbot", "agy-bridge.env"),
          path.join(home, "OpenBot", "Shared", "agy-bridge.env"),
        ]
      : []),
  ];
}

function isPlainJsonObject(val) {
  return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

function appendCapped(existing, chunk, maxChars) {
  if (!chunk) return existing;
  const combined = existing + chunk;
  if (combined.length <= maxChars) return combined;
  return combined.slice(combined.length - maxChars);
}

function redactInlineSecrets(text) {
  return String(text || "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr|sk-ant|sk-proj|lin_api)_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/([?&](?:token|key|secret|sig|signature|auth)=)[^&\s]+/gi, "$1[REDACTED]");
}

function summarizeLocalToolStep(step) {
  const toolName = String(step?.tool_name || step?.tool_info?.name || "").trim();
  if (!toolName) return null;
  const params = isPlainJsonObject(step?.tool_info?.parameters) ? step.tool_info.parameters : {};

  if (toolName === "run_command" || toolName === "bash" || toolName === "shell") {
    const cmd = redactInlineSecrets(
      String(params.CommandLine || params.command || params.cmd || "")
        .replace(/\s+/g, " ")
        .trim()
    );
    return {
      action: "Running command",
      parameter: cmd ? cmd.slice(0, 140) : "shell command",
    };
  }
  if (
    toolName === "replace_file_content" ||
    toolName === "multi_replace_file_content" ||
    toolName === "write_to_file" ||
    toolName === "write_file" ||
    toolName === "edit_file"
  ) {
    const rawPath = String(params.TargetFile || params.Path || params.file_path || "").trim();
    return {
      action: "Editing file",
      parameter: rawPath ? path.basename(rawPath) : toolName,
    };
  }
  if (toolName === "view_file" || toolName === "read_file" || toolName === "view_file_outline") {
    const rawPath = String(params.AbsolutePath || params.Path || params.file_path || "").trim();
    return {
      action: "Reading file",
      parameter: rawPath ? path.basename(rawPath) : toolName,
    };
  }
  if (toolName === "grep_search" || toolName === "find_by_name" || toolName === "list_dir") {
    const target = String(
      params.Query || params.Pattern || params.SearchPath || params.DirectoryPath || ""
    ).trim();
    return {
      action: "Inspecting workspace",
      parameter: target ? redactInlineSecrets(target).slice(0, 120) : toolName,
    };
  }
  return {
    action: "Running tool",
    parameter: toolName.slice(0, 80),
  };
}

/**
 * Parse single-object JSON output (legacy `--output-format json` or fallback).
 */
export function parseAgyJsonOutput(stdoutText) {
  const text = String(stdoutText || "").trim();
  if (!text) {
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    return isPlainJsonObject(parsed) ? parsed : null;
  } catch {
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith("{")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (isPlainJsonObject(parsed)) return parsed;
        } catch {
          try {
            const multi = JSON.parse(lines.slice(i).join("\n").trim());
            if (isPlainJsonObject(multi)) return multi;
          } catch {
            // continue scanning backwards
          }
        }
      }
    }
  }
  return null;
}

/**
 * Incremental NDJSON parser for `agy -p --output-format stream-json`.
 * Also handles single-object `--output-format json` output gracefully.
 */
export class AgyStreamJsonParser {
  constructor({ onInit = null, onToolStep = null } = {}) {
    this.onInit = onInit;
    this.onToolStep = onToolStep;
    this._buffer = "";
    this.conversationId = null;
    this.resultEvent = null;
    this.fallbackJson = null;
    this.streamedText = "";
    this._seenStepIndices = new Set();
  }

  push(chunkText) {
    if (!chunkText) return;
    this._buffer += chunkText;
    let nl = this._buffer.indexOf("\n");
    while (nl !== -1) {
      const line = this._buffer.slice(0, nl).trim();
      this._buffer = this._buffer.slice(nl + 1);
      if (line) {
        this._handleLine(line);
      }
      nl = this._buffer.indexOf("\n");
    }
  }

  finish() {
    const tail = this._buffer.trim();
    this._buffer = "";
    if (tail) {
      this._handleLine(tail);
    }
  }

  _handleLine(line) {
    if (!line.startsWith("{")) return;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainJsonObject(obj)) return;

    if (obj.event === "init") {
      const convId = obj.conversation_id || obj.init?.conversation_id || null;
      if (convId) {
        this.conversationId = convId;
      }
      this.onInit?.({ conversationId: this.conversationId, init: obj.init || {} });
      return;
    }

    if (obj.event === "step_update" && isPlainJsonObject(obj.step_update)) {
      const step = obj.step_update;
      if (!this.conversationId && step.conversation_id) {
        this.conversationId = step.conversation_id;
      }
      if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
        this.streamedText += step.text_delta;
      }
      if (step.step_type === "tool") {
        const key = `${step.step_index ?? ""}:${step.tool_name || ""}`;
        if (step.state === "ACTIVE" || !this._seenStepIndices.has(key)) {
          this._seenStepIndices.add(key);
          const summary = summarizeLocalToolStep(step);
          if (summary) {
            this.onToolStep?.(summary, step);
          }
        }
      }
      return;
    }

    if (obj.event === "result" && isPlainJsonObject(obj.result)) {
      this.resultEvent = obj.result;
      if (obj.result.conversation_id) {
        this.conversationId = obj.result.conversation_id;
      }
      return;
    }

    // Legacy single-object JSON envelope (e.g. { conversation_id, status, response, error })
    if (
      obj.conversation_id !== undefined ||
      obj.conversationId !== undefined ||
      obj.response !== undefined ||
      obj.error !== undefined ||
      obj.status !== undefined
    ) {
      this.fallbackJson = obj;
      if (obj.conversation_id || obj.conversationId) {
        this.conversationId = obj.conversation_id || obj.conversationId;
      }
    }
  }

  getEnvelope(rawStdout = "") {
    if (this.resultEvent) {
      return this.resultEvent;
    }
    if (this.fallbackJson) {
      return this.fallbackJson;
    }
    return parseAgyJsonOutput(rawStdout);
  }
}

/**
 * Extract PR links from a local execution response so Linear externalUrls stay in sync.
 */
export function extractLocalPrMetadata(responseText, existingExternalUrls = []) {
  const prs = extractPullRequestUrls(String(responseText || ""));
  if (prs.length === 0) {
    return null;
  }
  const latestPr = prs[prs.length - 1];
  const externalUrls = mergeExternalUrls(
    Array.isArray(existingExternalUrls) ? existingExternalUrls : [],
    prs.map((pr) => ({ label: `PR #${pr.prNumber}`, url: pr.url }))
  );
  return {
    prUrl: latestPr.url,
    prRepo: latestPr.repo,
    prNumber: latestPr.prNumber,
    externalUrls,
  };
}

export function loadLocalBridgeConfig(project = {}) {
  let url = project.localBridgeUrl || process.env.LOCAL_AGY_BRIDGE_URL || "";
  let token = process.env.LOCAL_AGY_BRIDGE_TOKEN || "";
  const envCandidates = resolveDefaultLocalBridgeEnvPaths();
  const envPath = envCandidates.find((p) => fs.existsSync(p)) || envCandidates[0];
  if ((!token || !url) && envPath && fs.existsSync(envPath)) {
    const parsed = parseDotEnv(fs.readFileSync(envPath, "utf8"));
    if (!token && parsed.AGY_BRIDGE_TOKEN) token = parsed.AGY_BRIDGE_TOKEN.trim();
    if (!url && parsed.AGY_BRIDGE_URL) url = parsed.AGY_BRIDGE_URL.trim();
  }
  if (!url) {
    url = "http://127.0.0.1:18765";
  }
  if (!token) {
    throw new Error(
      `Missing LOCAL_AGY_BRIDGE_TOKEN (set in .env, LOCAL_AGY_BRIDGE_ENV_FILE, or ${envPath})`
    );
  }
  return { url: url.replace(/\/+$/, ""), token };
}

export function postJsonLongTimeout(urlStr, headers, bodyStr, timeoutMs, onCancelRegister = null) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlStr);
    const lib = target.protocol === "https:" ? https : http;
    const req = lib.request(
      target,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Length": Buffer.byteLength(bodyStr, "utf8"),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode || 0,
            text: async () => text,
          });
        });
        res.on("error", reject);
      }
    );
    if (typeof onCancelRegister === "function") {
      onCancelRegister((reason, code = "LOCAL_STOPPED") => {
        const err = new Error(reason || "Session stopped by user");
        err.code = code;
        req.destroy(err);
      });
    }
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Local agy bridge timed out after ${Math.round(timeoutMs / 1000)}s`));
    });
    req.on("error", reject);
    req.write(bodyStr);
    req.end();
  });
}

export async function executeLocalBridge({
  project = {},
  projectsConfig = null,
  prompt,
  conversationId = null,
  mode = "auto",
  agentSessionId = "",
  sessionMirror,
  activeLocalJobs,
  isDefaultFetch = true,
  fetchImpl = fetch,
}) {
  if (agentSessionId && isStoppedStatus(sessionMirror?.get(agentSessionId)?.status)) {
    const err = new Error("Session already stopped");
    err.code = "LOCAL_STOPPED";
    throw err;
  }
  const { url, token } = loadLocalBridgeConfig(project);
  const timeoutSec = resolveLocalTimeoutSec(project, projectsConfig, 3600);
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  };
  const bodyStr = JSON.stringify({
    task: prompt,
    cwd: project.localCwd || undefined,
    session: conversationId ? undefined : project.localSession || undefined,
    conversationId: conversationId || undefined,
    mode,
    wait: true,
    timeoutSec,
  });
  const httpTimeoutMs = ((timeoutSec > 0 ? timeoutSec : 86400) + 120) * 1000;
  let cancelFn = null;
  const handle = {
    cancel(reason = "Session stopped by user", opts = {}) {
      cancelFn?.(reason, opts?.code || "LOCAL_STOPPED");
    },
  };
  if (agentSessionId && activeLocalJobs) {
    activeLocalJobs.set(agentSessionId, handle);
  }
  try {
    const res = isDefaultFetch
      ? await postJsonLongTimeout(`${url}/run`, headers, bodyStr, httpTimeoutMs, (fn) => {
          cancelFn = fn;
        })
      : await fetchImpl(`${url}/run`, {
          method: "POST",
          headers,
          body: bodyStr,
        });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`Local agy bridge invalid JSON (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `Local agy bridge HTTP ${res.status}`);
    }
    return data;
  } finally {
    if (agentSessionId && activeLocalJobs?.get(agentSessionId) === handle) {
      activeLocalJobs.delete(agentSessionId);
    }
  }
}

function sanitizeLocalCliEnv(baseEnv = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined) continue;
    // Never inherit parent Antigravity/Jetski/OpenBot session bindings into standalone `agy -p`.
    if (/^(?:ANTIGRAVITY_|JETSKI_|OPENBOT_)/i.test(k)) continue;
    // On macOS, a synthetic WSL_DISTRO_NAME (e.g. from host wrappers) disables Keychain auth in `agy`.
    if (process.platform === "darwin" && /^WSL_/i.test(k)) continue;
    clean[k] = v;
  }
  clean.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
  return clean;
}

export async function executeLocalCli({
  project = {},
  projectsConfig = null,
  prompt,
  conversationId = null,
  mode = "accept-edits",
  model = "",
  effort = "",
  agentSessionId = "",
  config = null,
  spawnImpl = spawn,
  sessionMirror = null,
  activeLocalJobs = null,
  onProgressActivity = null,
  onConversationId = null,
  progressThrottleMs = DEFAULT_PROGRESS_THROTTLE_MS,
  nowFn = Date.now,
}) {
  if (agentSessionId && isStoppedStatus(sessionMirror?.get(agentSessionId)?.status)) {
    const err = new Error("Session already stopped");
    err.code = "LOCAL_STOPPED";
    throw err;
  }
  const validatedCwd = assertAllowedLocalCwd(
    project.localCwd || project.localPath || projectsConfig?.defaultLocalCwd,
    projectsConfig
  );
  if (spawnImpl === spawn) {
    let cwdStat;
    try {
      cwdStat = fs.statSync(validatedCwd);
    } catch {
      throw new Error(`Local execution blocked: localCwd does not exist ("${validatedCwd}")`);
    }
    if (!cwdStat.isDirectory()) {
      throw new Error(`Local execution blocked: localCwd is not a directory ("${validatedCwd}")`);
    }
  }

  const agyBin = config?.launcher?.agyBin || "agy";
  const timeoutSec = resolveLocalTimeoutSec(project, projectsConfig, 3600);
  const cleanMode = String(mode || "").trim();
  const args = ["-p", prompt, "--output-format", "stream-json"];
  // `agy` ignores `--mode plan` if `--disable-slash-commands` is also passed.
  if (cleanMode.toLowerCase() !== "plan") {
    args.push("--disable-slash-commands");
  }
  if (cleanMode) {
    args.push("--mode", cleanMode);
  }
  if (model) {
    args.push("--model", model);
  }
  if (shouldPassEffortFlag(model, effort)) {
    args.push("--effort", effort);
  }
  if (conversationId) {
    args.push("--conversation", conversationId);
  }
  if (config?.launcher?.disableG1Credits) {
    args.push("--settings", '{"useG1Credits":false}');
  }
  args.push("--print-timeout", `${timeoutSec}s`);

  return new Promise((resolve, reject) => {
    const child = spawnImpl(agyBin, args, {
      cwd: validatedCwd,
      detached: true,
      env: sanitizeLocalCliEnv(process.env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let settled = false;
    let timer = null;
    let killTimer = null;
    let progressTimer = null;
    let lastProgressSentAt = 0;
    let pendingActions = [];
    let handle = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (progressTimer) {
        clearTimeout(progressTimer);
        progressTimer = null;
      }
      if (agentSessionId && activeLocalJobs?.get(agentSessionId) === handle) {
        activeLocalJobs.delete(agentSessionId);
      }
    };

    const killLocalGroup = (signal) => {
      const pid = Number(child?.pid);
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(-pid, signal);
          return;
        } catch {
          // Fall back to direct child signaling when process group already exited or on mocks
        }
      }
      try {
        child.kill?.(signal);
      } catch {}
    };

    const terminateProcessTree = () => {
      killLocalGroup("SIGTERM");
      if (killTimer) clearTimeout(killTimer);
      killTimer = setTimeout(() => {
        killTimer = null;
        killLocalGroup("SIGKILL");
      }, 3_000);
      killTimer.unref?.();
    };

    handle = {
      cancel(reason = "Session stopped by user", opts = {}) {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        terminateProcessTree();
        const err = new Error(reason);
        err.code = opts?.code || "LOCAL_STOPPED";
        reject(err);
      },
    };

    const flushProgress = () => {
      if (progressTimer) {
        clearTimeout(progressTimer);
        progressTimer = null;
      }
      if (settled || !onProgressActivity || pendingActions.length === 0) {
        pendingActions = [];
        return;
      }
      if (agentSessionId && isStoppedStatus(sessionMirror?.get(agentSessionId)?.status)) {
        pendingActions = [];
        return;
      }
      const batch = pendingActions.splice(0, pendingActions.length);
      lastProgressSentAt = nowFn();
      const latest = batch[batch.length - 1];
      const content =
        batch.length === 1
          ? { type: "action", action: latest.action, parameter: latest.parameter }
          : {
              type: "action",
              action: `Ran ${batch.length} local steps`,
              parameter: batch
                .slice(-3)
                .map((b) => `${b.action}: ${b.parameter}`)
                .join(" · ")
                .slice(0, 220),
            };
      Promise.resolve(onProgressActivity(content))
        .then((res) => {
          if (res?.stopped && !settled) {
            handle.cancel("Session stopped on Edge");
          }
        })
        .catch(() => {});
    };

    const enqueueProgress = (summary) => {
      if (settled || !onProgressActivity || !summary) return;
      pendingActions.push(summary);
      if (pendingActions.length > 20) {
        pendingActions = pendingActions.slice(-20);
      }
      const elapsed = nowFn() - lastProgressSentAt;
      if (lastProgressSentAt === 0 || elapsed >= progressThrottleMs) {
        flushProgress();
      } else if (!progressTimer) {
        progressTimer = setTimeout(flushProgress, Math.max(250, progressThrottleMs - elapsed));
        progressTimer.unref?.();
      }
    };

    const streamParser = new AgyStreamJsonParser({
      onInit: ({ conversationId: detectedId }) => {
        if (detectedId && !settled) {
          onConversationId?.(detectedId);
        }
      },
      onToolStep: (summary) => {
        enqueueProgress(summary);
      },
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    });

    if (agentSessionId && activeLocalJobs) {
      if (isStoppedStatus(sessionMirror?.get(agentSessionId)?.status)) {
        handle.cancel("Session already stopped");
        return;
      }
      activeLocalJobs.set(agentSessionId, handle);
    }

    if (timeoutSec > 0) {
      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          terminateProcessTree();
          reject(new Error(`Local agy CLI timed out after ${timeoutSec}s`));
        }
      }, (timeoutSec + 30) * 1000);
      timer.unref?.();
    }

    child.stdout?.on("data", (chunk) => {
      const text = typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
      stdout = appendCapped(stdout, text, MAX_LOCAL_CLI_STDOUT_CHARS);
      streamParser.push(text);
    });
    child.stderr?.on("data", (chunk) => {
      const text = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
      stderr = appendCapped(stderr, text, MAX_LOCAL_CLI_STDERR_CHARS);
    });
    child.on("close", (code, signal) => {
      const stdoutTail = stdoutDecoder.end();
      stdout = appendCapped(stdout, stdoutTail, MAX_LOCAL_CLI_STDOUT_CHARS);
      if (stdoutTail) streamParser.push(stdoutTail);
      streamParser.finish();
      stderr = appendCapped(stderr, stderrDecoder.end(), MAX_LOCAL_CLI_STDERR_CHARS);
      if (settled) {
        cleanup();
        return;
      }
      settled = true;
      cleanup();
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      const parsed = streamParser.getEnvelope(stdout);
      if (signal) {
        reject(
          new Error(
            `Local agy CLI terminated by signal ${signal}: ${(stderr || stdout).trim().slice(0, 300)}`
          )
        );
        return;
      }
      if (parsed && parsed.error) {
        reject(
          new Error(
            typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error)
          )
        );
        return;
      }
      if (parsed && parsed.status && String(parsed.status).toUpperCase() !== "SUCCESS") {
        reject(
          new Error(
            parsed.error ||
              parsed.response ||
              `Local agy CLI finished with status ${parsed.status}`
          )
        );
        return;
      }
      if (code !== 0 && String(parsed?.status || "").toUpperCase() !== "SUCCESS") {
        reject(
          new Error(
            `Local agy CLI exited with code ${code}: ${(stderr || stdout).trim().slice(0, 300)}`
          )
        );
        return;
      }
      const responseText =
        typeof parsed?.response === "string"
          ? parsed.response.trim()
          : streamParser.streamedText.trim() || stdout.trim();
      resolve({
        cwd: validatedCwd,
        conversationId:
          parsed?.conversation_id ||
          parsed?.conversationId ||
          streamParser.conversationId ||
          conversationId ||
          null,
        response: responseText,
      });
    });
  });
}

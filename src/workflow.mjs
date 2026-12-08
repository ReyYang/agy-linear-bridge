import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { getDeniedPathPatterns } from "./config.mjs";

const execFileAsync = promisify(execFile);

const MAX_WORKFLOW_BYTES = 256 * 1024;
const MAX_CACHE_ENTRIES = 200;
const GH_UNAVAILABLE_RETRY_MS = 5 * 60_000;
const NOT_FOUND_CACHE_MAX_MS = 60_000;

function stripUnquotedInlineComment(raw) {
  const s = String(raw || "");
  let quote = null;
  let escaped = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (quote === '"' && ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(s[i - 1]))) {
      return s.slice(0, i).trim();
    }
  }
  return s.trim();
}

function unquoteScalar(raw) {
  const trimmed = stripUnquotedInlineComment(raw);
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseScalar(raw) {
  const trimmed = stripUnquotedInlineComment(raw);
  if (!trimmed) {
    return "";
  }
  const isQuoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"));
  const unquoted = unquoteScalar(trimmed);
  if (isQuoted) {
    return unquoted;
  }
  const lowered = trimmed.toLowerCase();
  if (lowered === "true") return true;
  if (lowered === "false") return false;
  if (lowered === "null" || trimmed === "~") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
      return num;
    }
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner
      .split(",")
      .map((part) => unquoteScalar(part))
      .filter((part) => part !== "");
  }
  return unquoted;
}

function validateSafeRelativeWorkflowPath(rawPath) {
  const cleaned = String(rawPath || "WORKFLOW.md").trim() || "WORKFLOW.md";
  if (
    cleaned.startsWith("/") ||
    cleaned.startsWith("\\") ||
    /[\x00-\x1f]/.test(cleaned) ||
    path.isAbsolute(cleaned)
  ) {
    return null;
  }
  const segments = cleaned.split(/[\\/]/);
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    return null;
  }
  return segments.join("/");
}

function isSafeGitHubRepo(rawRepo) {
  const cleaned = String(rawRepo || "").trim();
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(cleaned)) {
    return false;
  }
  const [owner, repo] = cleaned.split("/");
  return owner !== "." && owner !== ".." && repo !== "." && repo !== "..";
}

/**
 * Parse a Symphony-style `WORKFLOW.md` document into `{ frontmatter, body }`.
 */
export function parseWorkflowDocument(rawContent, { maxBodyChars = 12_000 } = {}) {
  const clean = String(rawContent || "").replace(/^\uFEFF/, "");
  const fmMatch = clean.match(/^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)([\s\S]*)$/);

  const frontmatter = {};
  let rawBody = clean;

  if (fmMatch) {
    const yamlBlock = fmMatch[1] || "";
    rawBody = fmMatch[2] || "";
    let currentListKey = null;

    for (const rawLine of yamlBlock.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }

      const listMatch = rawLine.match(/^\s*-\s+(.+)$/);
      if (listMatch && currentListKey) {
        if (!Array.isArray(frontmatter[currentListKey])) {
          frontmatter[currentListKey] = [];
        }
        const item = unquoteScalar(listMatch[1]);
        if (item !== "") {
          frontmatter[currentListKey].push(item);
        }
        continue;
      }

      const kvMatch = rawLine.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
      if (kvMatch) {
        const key = kvMatch[1].trim();
        const rhs = stripUnquotedInlineComment(kvMatch[2]);
        if (rhs === "") {
          frontmatter[key] = [];
          currentListKey = key;
        } else {
          frontmatter[key] = parseScalar(rhs);
          currentListKey = null;
        }
      } else {
        currentListKey = null;
      }
    }
  }

  let body = rawBody.trim();
  if (Number.isFinite(maxBodyChars) && maxBodyChars > 0 && body.length > maxBodyChars) {
    body = `${body.slice(0, maxBodyChars).trimEnd()}\n\n...[truncated]`;
  }

  return { frontmatter, body };
}

/**
 * Loads per-project `WORKFLOW.md` policies from a local checkout or via `gh api`, with TTL caching.
 */
export class WorkflowLoader {
  constructor({ config = {}, execFileImpl = execFileAsync, logger = console, nowFn = () => Date.now() } = {}) {
    this.config = config;
    this.execFileImpl = execFileImpl;
    this.logger = logger;
    this.nowFn = nowFn;
    this.cache = new Map();
    this._ghUnavailableUntil = 0;
  }

  _setCache(key, entry) {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    this.cache.set(key, entry);
    while (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      this.cache.delete(oldestKey);
    }
  }

  async load(project) {
    if (!project || this.config?.workflow?.enabled === false) {
      return null;
    }

    const workflowPath = validateSafeRelativeWorkflowPath(project.workflowPath || "WORKFLOW.md");
    if (!workflowPath) {
      this.logger.warn?.(
        `[workflow] Rejected unsafe workflowPath "${String(project.workflowPath || "")}"`
      );
      return null;
    }
    const localPath = String(project.localPath || project.localCwd || "").trim();

    if (localPath) {
      try {
        const realRoot = fs.realpathSync(localPath);
        const candidatePath = path.resolve(realRoot, workflowPath);
        if (fs.existsSync(candidatePath)) {
          const realCandidate = fs.realpathSync(candidatePath);
          const rel = path.relative(realRoot, realCandidate);
          if (rel.startsWith("..") || path.isAbsolute(rel)) {
            this.logger.warn?.(
              `[workflow] Blocked symlink/path escape for ${workflowPath} outside ${realRoot}`
            );
          } else {
            const deniedPatterns = getDeniedPathPatterns(this.config?.projectsConfig);
            const lowerCandidate = realCandidate.toLowerCase();
            const deniedHit = deniedPatterns.find((pat) => lowerCandidate.includes(pat));
            if (deniedHit) {
              this.logger.warn?.(
                `[workflow] Blocked local workflow matching denied pattern "${deniedHit}"`
              );
            } else {
              const stat = fs.statSync(realCandidate);
              if (stat.isFile()) {
                if (stat.size > MAX_WORKFLOW_BYTES) {
                  this.logger.warn?.(
                    `[workflow] Skipped oversized local ${workflowPath} (${stat.size} bytes)`
                  );
                } else {
                  const raw = fs.readFileSync(realCandidate, "utf8");
                  const parsed = parseWorkflowDocument(raw);
                  return {
                    path: workflowPath,
                    source: "local",
                    repo: String(project.githubRepo || "").trim() || null,
                    ...parsed,
                  };
                }
              }
            }
          }
        }
      } catch (err) {
        this.logger.warn?.(
          `[workflow] Failed reading local ${path.join(localPath, workflowPath)}: ${err.message}`
        );
      }
    }

    const githubRepo = String(project.githubRepo || "").trim();
    if (!isSafeGitHubRepo(githubRepo)) {
      return null;
    }

    const cacheTtlMs =
      Number.isFinite(this.config?.workflow?.cacheTtlMs) && this.config.workflow.cacheTtlMs >= 0
        ? this.config.workflow.cacheTtlMs
        : 300_000;
    const timeoutMs =
      Number.isFinite(this.config?.workflow?.timeoutMs) && this.config.workflow.timeoutMs > 0
        ? this.config.workflow.timeoutMs
        : 8_000;
    const ghBin = this.config?.workflow?.ghBin || "gh";
    const now = this.nowFn();
    if (this._ghUnavailableUntil > now) {
      return null;
    }

    const cacheKey = `${githubRepo}:${workflowPath}`;
    const cached = this.cache.get(cacheKey);
    if (cacheTtlMs > 0 && cached && cached.expiresAt > now) {
      return cached.value;
    }

    const encodedPath = workflowPath
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");

    try {
      const { stdout } = await this.execFileImpl(
        ghBin,
        ["api", `repos/${githubRepo}/contents/${encodedPath}`],
        { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }
      );
      const payload = JSON.parse(String(stdout || "{}"));
      if (!payload?.content) {
        if (cacheTtlMs > 0) {
          this._setCache(cacheKey, {
            expiresAt: now + Math.min(cacheTtlMs, NOT_FOUND_CACHE_MAX_MS),
            value: null,
          });
        }
        return null;
      }

      const rawBuffer =
        payload.encoding === "base64" || payload.encoding === undefined
          ? Buffer.from(String(payload.content).replace(/\s+/g, ""), "base64")
          : Buffer.from(String(payload.content), "utf8");
      if (rawBuffer.byteLength > MAX_WORKFLOW_BYTES) {
        this.logger.warn?.(
          `[workflow] Skipped oversized remote ${githubRepo}/${workflowPath} (${rawBuffer.byteLength} bytes)`
        );
        return null;
      }

      const parsed = parseWorkflowDocument(rawBuffer.toString("utf8"));
      const doc = {
        path: workflowPath,
        source: "github",
        repo: githubRepo,
        ...parsed,
      };
      if (cacheTtlMs > 0) {
        this._setCache(cacheKey, { expiresAt: now + cacheTtlMs, value: doc });
      }
      return doc;
    } catch (err) {
      if (err?.code === "ENOENT") {
        if (this._ghUnavailableUntil <= now) {
          this._ghUnavailableUntil = now + GH_UNAVAILABLE_RETRY_MS;
          this.logger.info?.(
            `[workflow] ${ghBin} CLI not installed; skipping remote ${workflowPath} fetches for 5m`
          );
        }
        return null;
      }
      const errText = `${err?.stderr || ""} ${err?.message || ""}`;
      if (/\bHTTP\s+404\b|\b404\s+Not Found\b|\(HTTP 404\)/i.test(errText)) {
        if (cacheTtlMs > 0) {
          this._setCache(cacheKey, {
            expiresAt: now + Math.min(cacheTtlMs, NOT_FOUND_CACHE_MAX_MS),
            value: null,
          });
        }
        return null;
      }
      this.logger.warn?.(
        `[workflow] Failed fetching ${githubRepo}/${workflowPath}: ${err.message}`
      );
      return cached?.value ?? null;
    }
  }
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseDotEnv } from "./config.mjs";

const HEX_SLUG_RE = /^[0-9a-f]{10,16}$/i;
const MAX_DETAIL_MODELS = 10;
const DETAIL_CONCURRENCY = 4;

/**
 * Normalize an arbitrary repo or project identifier into a valid Hindsight bank slug.
 */
export function sanitizeBankId(name) {
  const clean = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
  if (!clean || clean === "." || clean === "..") {
    return "";
  }
  return clean;
}

function neutralizeMemoryTags(text) {
  return String(text || "").replace(/<(\/?)memory_context\b/gi, "&lt;$1memory_context");
}

function sanitizeInlineHeader(text) {
  return neutralizeMemoryTags(String(text || "").replace(/[\r\n]+/g, " ").trim());
}

/**
 * Deterministically resolve a Hindsight project bank name from a configured project entry.
 * Returns "" when no safe, stable project bank can be inferred (e.g. unmatched local fallback).
 */
export function resolveMemoryBank(project) {
  if (!project || typeof project !== "object") {
    return "";
  }
  if (project.memoryBank === null || project.skipAutoMemoryBank === true) {
    return "";
  }
  if (typeof project.memoryBank === "string" && project.memoryBank.trim()) {
    const clean = sanitizeBankId(project.memoryBank);
    return clean && clean !== "global" ? clean : "";
  }

  const githubRepo = String(project.githubRepo || "").trim();
  if (githubRepo) {
    const repoMatch = githubRepo.match(/(?:^|[:/])([^/:]+?)(?:\.git)?\/?$/);
    if (repoMatch) {
      const clean = sanitizeBankId(repoMatch[1]);
      if (clean && clean !== "global") {
        return clean;
      }
    }
  }

  const key = String(project.key || "").trim();
  if (!key || key === "default" || key === "local" || key === "local-mac") {
    return "";
  }
  // Never turn an unmapped Linear hex project slugId into a garbage Hindsight bank.
  if (HEX_SLUG_RE.test(key)) {
    return "";
  }
  const cleanKey = sanitizeBankId(key);
  return cleanKey && cleanKey !== "global" ? cleanKey : "";
}

/**
 * Load Hindsight API credentials from config/env with fallback to `~/.gemini/config/hindsight/client.env`.
 */
export function loadHindsightCredentials(hindsightConfig = {}, env = process.env) {
  let apiUrl = String(hindsightConfig?.apiUrl || env.HINDSIGHT_API_URL || "").trim();
  let apiKey = String(hindsightConfig?.apiKey || env.HINDSIGHT_API_KEY || "").trim();

  if (!apiUrl || !apiKey) {
    const clientEnvFile = String(
      hindsightConfig?.clientEnvFile ||
        env.HINDSIGHT_CLIENT_ENV_FILE ||
        path.join(os.homedir(), ".gemini", "config", "hindsight", "client.env")
    ).trim();
    if (clientEnvFile && fs.existsSync(clientEnvFile)) {
      try {
        const parsed = parseDotEnv(fs.readFileSync(clientEnvFile, "utf8"));
        if (!apiUrl && parsed.HINDSIGHT_API_URL) {
          apiUrl = String(parsed.HINDSIGHT_API_URL).trim();
        }
        if (!apiKey && parsed.HINDSIGHT_API_KEY) {
          apiKey = String(parsed.HINDSIGHT_API_KEY).trim();
        }
      } catch {
        // Ignore unreadable client.env; fail-soft behavior will skip prefetch.
      }
    }
  }

  return {
    apiUrl: apiUrl.replace(/\/+$/, ""),
    apiKey,
  };
}

function truncateText(text, maxChars) {
  const clean = String(text || "").trim();
  if (!clean || maxChars <= 0) return "";
  if (clean.length <= maxChars) return clean;
  const suffix = "\n...[truncated]";
  const budget = Math.max(0, maxChars - suffix.length);
  return `${clean.slice(0, budget).trimEnd()}${suffix}`;
}

function modelSortRank(id) {
  const clean = String(id || "").toLowerCase();
  if (clean === "00-mandatory-rules") return 0;
  if (clean === "team-conventions") return 1;
  if (clean === "active-context") return 2;
  return 3;
}

function sortModels(models) {
  return [...models].sort((a, b) => {
    const diff = modelSortRank(a?.id) - modelSortRank(b?.id);
    if (diff !== 0) return diff;
    return String(a?.id || "").localeCompare(String(b?.id || ""));
  });
}

function formatModelsBlock(models, maxChars) {
  const ordered = sortModels(models).filter((m) => String(m?.content || "").trim());
  if (ordered.length === 0 || maxChars <= 0) {
    return "";
  }

  const sections = [];
  let remaining = maxChars;
  for (let i = 0; i < ordered.length && remaining > 80; i += 1) {
    const m = ordered[i];
    const staleTag = m.is_stale ? " [stale]" : "";
    const title = sanitizeInlineHeader(m.name || m.id);
    const header = `### ${title}${staleTag}\n`;
    const modelsLeft = ordered.length - i;
    const share = Math.max(
      240,
      i === 0 && modelSortRank(m.id) === 0
        ? Math.min(remaining, Math.max(900, Math.floor(remaining * 0.45)))
        : Math.floor(remaining / modelsLeft)
    );
    const bodyBudget = Math.max(0, Math.min(remaining, share) - header.length - 2);
    const body = truncateText(neutralizeMemoryTags(m.content), bodyBudget);
    if (!body) continue;
    const block = `${header}${body}`;
    sections.push(block);
    remaining -= block.length + 2;
  }

  return sections.join("\n\n");
}

function formatRecalledBlock(recalled, maxChars) {
  if (!Array.isArray(recalled) || recalled.length === 0 || maxChars <= 0) {
    return "";
  }

  const seen = new Set();
  const lines = [];
  let used = 0;
  for (const item of recalled) {
    if (lines.length >= 12) break;
    const text = neutralizeMemoryTags(String(item?.text || "").trim().replace(/\s+/g, " "));
    if (!text) continue;
    const normKey = text.toLowerCase();
    if (seen.has(normKey)) continue;
    seen.add(normKey);

    const ctx = sanitizeInlineHeader(item?.context || "");
    const prefix = ctx ? `- [${ctx}] ` : "- ";
    const remaining = maxChars - used - (lines.length > 0 ? 1 : 0);
    if (remaining <= prefix.length + 24) break;

    const line =
      prefix.length + text.length <= remaining
        ? `${prefix}${text}`
        : `${prefix}${text.slice(0, remaining - prefix.length - 3).trimEnd()}...`;
    lines.push(line);
    used += line.length + (lines.length > 1 ? 1 : 0);
  }

  return lines.join("\n");
}

/**
 * Zero-dependency Hindsight v1.2.3 prefetch client for injecting compact `<memory_context>`
 * into dispatch prompts without blocking on server cold starts or network errors.
 */
export class HindsightMemoryClient {
  constructor({ config = {}, fetchImpl = fetch, logger = console, env = process.env } = {}) {
    this.config = config;
    this.env = env;
    this.logger = logger;
    this.fetchImpl = (...args) => fetchImpl(...args);
  }

  _resolveSettings() {
    const hs = this.config?.hindsight;
    if (hs?.enabled === false) {
      return { enabled: false, apiUrl: "", apiKey: "", timeoutMs: 5_000, maxChars: 6_000 };
    }
    const hasExplicitEnv = Boolean(
      this.env?.HINDSIGHT_API_URL || this.env?.HINDSIGHT_API_KEY || this.env?.HINDSIGHT_CLIENT_ENV_FILE
    );
    // Avoid reading a developer's real ~/.gemini/.../client.env during unit tests with minimal inline configs.
    if (!hs && !hasExplicitEnv) {
      return { enabled: false, apiUrl: "", apiKey: "", timeoutMs: 5_000, maxChars: 6_000 };
    }
    const { apiUrl, apiKey } = loadHindsightCredentials(hs || {}, this.env);
    const timeoutMs =
      Number.isFinite(Number(hs?.timeoutMs)) && Number(hs?.timeoutMs) >= 500
        ? Number(hs.timeoutMs)
        : 5_000;
    const maxChars =
      Number.isFinite(Number(hs?.maxChars)) && Number(hs?.maxChars) >= 1_000
        ? Number(hs.maxChars)
        : 6_000;
    return {
      enabled: Boolean(apiUrl && apiKey),
      apiUrl,
      apiKey,
      timeoutMs,
      maxChars,
    };
  }

  async _requestJson({ apiUrl, apiKey, method, apiPath, body = null, signal }) {
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
      "User-Agent": "agy-linear-bridge/1.0",
    };
    const init = {
      method,
      headers,
      ...(signal ? { signal } : {}),
    };
    if (body !== null) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      init.body = JSON.stringify(body);
    }
    const res = await this.fetchImpl(`${apiUrl}${apiPath}`, init);
    if (res.status === 404) {
      return { status: 404, data: null };
    }
    if (!res.ok) {
      const snippet = typeof res.text === "function" ? (await res.text().catch(() => "")).slice(0, 200) : "";
      throw new Error(`Hindsight HTTP ${res.status} on ${method} ${apiPath}: ${snippet}`);
    }
    const data = await res.json();
    return { status: res.status, data };
  }

  async _fetchBankModels({ apiUrl, apiKey, bankId, signal }) {
    const bankQ = encodeURIComponent(bankId);
    const listRes = await this._requestJson({
      apiUrl,
      apiKey,
      method: "GET",
      apiPath: `/v1/default/banks/${bankQ}/mental-models`,
      signal,
    });
    if (listRes.status === 404) {
      return { initialized: false, models: [] };
    }

    const rawItems = Array.isArray(listRes.data?.items)
      ? listRes.data.items
      : Array.isArray(listRes.data)
        ? listRes.data
        : [];
    const prioritized = sortModels(rawItems.filter((item) => item && typeof item === "object")).slice(
      0,
      MAX_DETAIL_MODELS
    );

    const detailed = new Array(prioritized.length);
    let nextIdx = 0;
    const worker = async () => {
      while (nextIdx < prioritized.length) {
        const idx = nextIdx;
        nextIdx += 1;
        const item = prioritized[idx];
        if (item.content != null && String(item.content).trim()) {
          detailed[idx] = item;
          continue;
        }
        const mid = String(item.id || "").trim();
        if (!mid) {
          detailed[idx] = item;
          continue;
        }
        try {
          const detailRes = await this._requestJson({
            apiUrl,
            apiKey,
            method: "GET",
            apiPath: `/v1/default/banks/${bankQ}/mental-models/${encodeURIComponent(mid)}`,
            signal,
          });
          if (detailRes.status !== 404 && detailRes.data && typeof detailRes.data === "object") {
            detailed[idx] = { ...item, ...detailRes.data };
            continue;
          }
        } catch (err) {
          this.logger.warn?.(
            `[memory] Detail fetch failed bank=${bankId} model=${mid}: ${err?.message || err}`
          );
        }
        detailed[idx] = item;
      }
    };
    const concurrency = Math.min(DETAIL_CONCURRENCY, Math.max(1, prioritized.length));
    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    return {
      initialized: true,
      models: detailed.filter(Boolean),
    };
  }

  async _recallBank({ apiUrl, apiKey, bankId, query, signal }) {
    const cleanQuery = String(query || "").trim().slice(0, 500);
    if (!cleanQuery) {
      return { initialized: true, results: [] };
    }
    const bankQ = encodeURIComponent(bankId);
    const res = await this._requestJson({
      apiUrl,
      apiKey,
      method: "POST",
      apiPath: `/v1/default/banks/${bankQ}/memories/recall`,
      body: {
        query: cleanQuery,
        budget: "low",
        max_tokens: 1200,
      },
      signal,
    });
    if (res.status === 404) {
      return { initialized: false, results: [] };
    }
    const results = Array.isArray(res.data?.results) ? res.data.results : [];
    return { initialized: true, results };
  }

  /**
   * Fetch compact global preferences + optional project Mental Models & recall in parallel.
   * Never throws; returns `null` if disabled, unconfigured, or all fetches fail/time out.
   */
  async prefetchContext({ bank = "", query = "", timeoutMs, maxChars } = {}) {
    const settings = this._resolveSettings();
    if (!settings.enabled) {
      return null;
    }

    const effectiveTimeoutMs =
      Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 500
        ? Number(timeoutMs)
        : settings.timeoutMs;
    const effectiveMaxChars =
      Number.isFinite(Number(maxChars)) && Number(maxChars) >= 1_000
        ? Number(maxChars)
        : settings.maxChars;

    const normalizedBank = sanitizeBankId(bank);
    const cleanBank = normalizedBank && normalizedBank !== "global" ? normalizedBank : "";
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Hindsight prefetch timed out after ${effectiveTimeoutMs}ms`));
    }, effectiveTimeoutMs);
    timer.unref?.();

    try {
      const tasks = [
        this._fetchBankModels({
          apiUrl: settings.apiUrl,
          apiKey: settings.apiKey,
          bankId: "global",
          signal: controller.signal,
        }),
        cleanBank
          ? this._fetchBankModels({
              apiUrl: settings.apiUrl,
              apiKey: settings.apiKey,
              bankId: cleanBank,
              signal: controller.signal,
            })
          : Promise.resolve({ initialized: false, models: [] }),
        cleanBank && String(query || "").trim()
          ? this._recallBank({
              apiUrl: settings.apiUrl,
              apiKey: settings.apiKey,
              bankId: cleanBank,
              query,
              signal: controller.signal,
            })
          : Promise.resolve({ initialized: false, results: [] }),
      ];

      const [globalSettled, projModelsSettled, projRecallSettled] =
        await Promise.allSettled(tasks);

      const globalModels =
        globalSettled.status === "fulfilled" ? globalSettled.value.models : [];
      const projModelsRes =
        projModelsSettled.status === "fulfilled"
          ? projModelsSettled.value
          : { initialized: false, models: [] };
      const projRecallRes =
        projRecallSettled.status === "fulfilled"
          ? projRecallSettled.value
          : { initialized: false, results: [] };

      if (globalSettled.status === "rejected") {
        this.logger.warn?.(
          `[memory] Global prefetch failed: ${globalSettled.reason?.message || globalSettled.reason}`
        );
      }
      if (cleanBank && projModelsSettled.status === "rejected") {
        this.logger.warn?.(
          `[memory] Project models prefetch failed bank=${cleanBank}: ${projModelsSettled.reason?.message || projModelsSettled.reason}`
        );
      }
      if (cleanBank && projRecallSettled.status === "rejected") {
        this.logger.warn?.(
          `[memory] Project recall prefetch failed bank=${cleanBank}: ${projRecallSettled.reason?.message || projRecallSettled.reason}`
        );
      }

      const projectModelsFailed = Boolean(cleanBank && projModelsSettled.status === "rejected");
      const projectRecallFailed = Boolean(cleanBank && projRecallSettled.status === "rejected");
      const projectInitialized = Boolean(
        cleanBank && (projModelsRes.initialized || projRecallRes.initialized)
      );
      const projectPrefetchFailed = Boolean(
        cleanBank && (projectModelsFailed || (projectRecallFailed && !projectInitialized))
      );

      // Default 6,000-char split: global <= 1,500, project models <= 3,000, recalled <= 1,500.
      const globalBudget = Math.min(1_500, Math.floor(effectiveMaxChars * 0.25));
      const projectModelsBudget = Math.min(3_000, Math.floor(effectiveMaxChars * 0.5));
      const recallBudget = Math.max(0, effectiveMaxChars - globalBudget - projectModelsBudget);

      const globalMd = formatModelsBlock(globalModels, globalBudget);
      const projModelsMd = cleanBank
        ? formatModelsBlock(projModelsRes.models, projectModelsBudget)
        : "";
      const recalledMd = cleanBank
        ? formatRecalledBlock(projRecallRes.results, recallBudget)
        : "";

      const parts = [];
      if (globalMd) {
        parts.push(`## Global Preferences\n${globalMd}`);
      }
      if (cleanBank) {
        if (projModelsMd) {
          parts.push(`## Project Mental Models (${cleanBank})\n${projModelsMd}`);
        } else if (!projectInitialized && !projectPrefetchFailed) {
          parts.push(
            `## Project Memory (${cleanBank})\nBank \`${cleanBank}\` is not initialized yet (no prior project memories).`
          );
        }
        if (recalledMd) {
          parts.push(`## Recalled Project Memories (${cleanBank})\n${recalledMd}`);
        }
      }

      const rawMarkdown = parts.join("\n\n").trim();
      if (!rawMarkdown) {
        return null;
      }
      // If everything failed and we only synthesized the uninitialized notice without global data, skip injection.
      if (!globalMd && !projModelsMd && !recalledMd) {
        return null;
      }

      const markdown = truncateText(rawMarkdown, effectiveMaxChars);
      return {
        bank: cleanBank || "global",
        projectInitialized,
        projectPrefetchFailed,
        markdown,
        stats: {
          globalModelsCount: globalModels.length,
          projectModelsCount: projModelsRes.models.length,
          recalledCount: projRecallRes.results.length,
          chars: markdown.length,
        },
      };
    } catch (err) {
      this.logger.warn?.(
        `[memory] Prefetch failed bank=${cleanBank || "global"}: ${err?.message || err}`
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

#!/usr/bin/env node
/**
 * Zero-LLM 15-minute operational health & 6-hour dual-account parity collector for Oracle.
 *
 * - Runs fast (<2s) checks against both Cloudflare Workers, Oracle systemd units,
 *   local/external Hindsight UI + Cloudflare Access gate, and Hindsight Cloud Run API.
 * - Runs 6-hour cached parity checks (git SHA, agy/hindsight-mem versions, agy pin,
 *   gh auth status, XHigh effort, projects.json counts, disk/RAM, kit-revisions.jsonl).
 * - Pushes sanitized non-secret JSON to local viblab-dash (`POST http://127.0.0.1:8099/api/ops-health`)
 *   authenticated via `/etc/viblab-ops/push.token` (`X-Ops-Token`).
 * - Emits deduplicated alerts via `/usr/local/bin/wx-notify` (15m crit / 60m warn cooldown + RESOLVED,
 *   with 2-consecutive-failure debounce on external transient HTTP probes)
 *   and optionally wakes OpenBot `执行助理` webhook ONLY on brand-new `crit` anomalies.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_STATE_FILE = path.join(
  os.homedir(),
  ".local",
  "state",
  "agy-ops",
  "ops-health-state.json"
);
export const DEFAULT_KIT_REVISIONS_FILE = path.join(
  os.homedir(),
  ".local",
  "state",
  "agy-ops",
  "kit-revisions.jsonl"
);
export const DEFAULT_PUSH_TOKEN_FILE = "/etc/viblab-ops/push.token";
export const DEFAULT_DASH_PUSH_URL = "http://127.0.0.1:8099/api/ops-health";
export const PARITY_TTL_MS = 6 * 60 * 60 * 1000;
export const CRIT_COOLDOWN_MS = 15 * 60 * 1000;
export const WARN_COOLDOWN_MS = 60 * 60 * 1000;
export const EXTERNAL_PROBE_DEBOUNCE_THRESHOLD = 2;

/**
 * External transient HTTP probes that require consecutive failures
 * (streak >= EXTERNAL_PROBE_DEBOUNCE_THRESHOLD) before notifying WeChat / OpenBot.
 * Security-critical alerts like `hindsight-access-bypass` (HTTP 200) are intentionally
 * excluded so they always alert immediately.
 */
export function isDebouncedExternalProbeKey(dedupeKey) {
  const key = String(dedupeKey || "");
  return (
    key === "hindsight-ui-external" ||
    key.startsWith("worker-down:") ||
    key === "hindsight-api-down"
  );
}

function readStreakCount(entry) {
  if (typeof entry === "number" && Number.isFinite(entry) && entry > 0) {
    return Math.floor(entry);
  }
  if (entry && typeof entry === "object") {
    const count = Number(entry.count);
    if (Number.isFinite(count) && count > 0) return Math.floor(count);
  }
  return 0;
}

export const DEFAULT_WORKERS = [
  { id: "edge-ezios", label: "Edge Ezios", name: "agy-linear-bridge", url: "https://agy-linear.viblab.dev/health" },
  { id: "edge-lina", label: "Edge Lina", name: "agy-linear-linear", url: "https://agy-linear-linear.viblab.dev/health" },
];

export const SYSTEM_SERVICES = [
  "hindsight-ui.service",
  "cloudflared.service",
  "openbot.service",
  "viblab-dash.service",
  "openbot-clawbot-bridge.service",
];

async function defaultRunCmd(bin, args, { timeoutMs = 8000, env = process.env } = {}) {
  const t0 = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      env,
      maxBuffer: 1024 * 1024,
    });
    return {
      ok: true,
      code: 0,
      stdout: String(stdout || "").trim(),
      stderr: String(stderr || "").trim(),
      ms: Date.now() - t0,
    };
  } catch (err) {
    return {
      ok: false,
      code: typeof err?.code === "number" ? err.code : 1,
      stdout: String(err?.stdout || "").trim(),
      stderr: String(err?.stderr || err?.message || "").trim(),
      ms: Date.now() - t0,
    };
  }
}

export function readJsonSafe(filePath, fallback) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function readKitRevisionsSummary(filePath = DEFAULT_KIT_REVISIONS_FILE) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const lines = fs
      .readFileSync(filePath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) return null;
    let last = null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj && typeof obj === "object") {
          last = obj;
          break;
        }
      } catch {
        continue;
      }
    }
    if (!last) return null;
    return {
      latestRevisionId: String(last.revisionId || last.revision_id || last.id || "").slice(0, 80) || null,
      updatedAt: String(last.modifiedTime || last.recordedAt || last.timestamp || "") || null,
      revisionsCount: lines.length,
    };
  } catch {
    return null;
  }
}

export async function probeWorker(worker, fetchImpl = fetch, timeoutMs = 8000) {
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(worker.url, { method: "GET", signal: controller.signal });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return {
      id: worker.id,
      label: worker.label,
      name: worker.name,
      url: worker.url,
      httpStatus: res.status,
      ok: res.ok && data?.ok === true,
      hasToken: Boolean(data?.hasToken),
      pmWebhookConfigured: Boolean(data?.pmWebhookConfigured),
      runnerOnline: Boolean(data?.runnerOnline),
      runnerLastSeenAt: data?.runnerLastSeenAt || null,
      pendingJobsCount: Number(data?.pendingJobsCount || 0),
      projectsCount: Number(data?.projectsCount || 0),
      activeWatchers: Number(data?.activeWatchers || 0),
      latencyMs: Date.now() - t0,
    };
  } catch (err) {
    return {
      id: worker.id,
      label: worker.label,
      name: worker.name,
      url: worker.url,
      httpStatus: 0,
      ok: false,
      hasToken: false,
      pmWebhookConfigured: false,
      runnerOnline: false,
      runnerLastSeenAt: null,
      pendingJobsCount: 0,
      projectsCount: 0,
      activeWatchers: 0,
      latencyMs: Date.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeHindsightUi({
  localUrl = "http://127.0.0.1:9999/",
  externalUrl = "https://hindsight.viblab.dev/",
  localTimeoutMs = 8000,
  localRetries = 1,
  retryDelayMs = 500,
  externalTimeoutMs = 8000,
  fetchImpl = fetch,
} = {}) {
  const fetchNoRedirect = async (url, timeoutMs) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      });
      return {
        status: res.status,
        location: String(res.headers?.get?.("location") || ""),
      };
    } catch (err) {
      return {
        status: 0,
        location: "",
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const isLocalOk = (status) => status === 200 || status === 307 || status === 302;
  const fetchLocalWithRetry = async () => {
    let last = { status: 0, location: "" };
    for (let attempt = 0; attempt <= localRetries; attempt += 1) {
      last = await fetchNoRedirect(localUrl, localTimeoutMs);
      if (isLocalOk(last.status)) return last;
      if (attempt < localRetries && retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
    return last;
  };

  const [local, external] = await Promise.all([
    fetchLocalWithRetry(),
    fetchNoRedirect(externalUrl, externalTimeoutMs),
  ]);

  const localOk = isLocalOk(local.status);
  const isAccessRedirect =
    external.status === 302 &&
    /cloudflareaccess\.com|\/cdn-cgi\/access\/login/i.test(external.location);
  const accessBypassed = external.status === 200;
  const accessGateOk = isAccessRedirect;

  return {
    localHttpStatus: local.status,
    localOk,
    externalHttpStatus: external.status,
    accessGateOk,
    accessBypassed,
  };
}

export async function probeSystemdServices(runCmd = defaultRunCmd) {
  const checks = [];
  for (const name of SYSTEM_SERVICES) {
    checks.push(
      runCmd("systemctl", ["is-active", name], { timeoutMs: 3000 }).then((r) => ({
        scope: "system",
        name,
        active: r.stdout === "active",
        status: r.stdout || (r.ok ? "active" : "inactive"),
      }))
    );
  }

  const ubuntuUidRes = await runCmd("id", ["-u", "ubuntu"], { timeoutMs: 2000 });
  const ubuntuUid = ubuntuUidRes.ok && /^\d+$/.test(ubuntuUidRes.stdout) ? ubuntuUidRes.stdout : String(process.getuid?.() ?? 1001);
  checks.push(
    runCmd("systemctl", ["--user", "is-active", "agy-linear-runner.service"], {
      timeoutMs: 3000,
      env: { ...process.env, XDG_RUNTIME_DIR: `/run/user/${ubuntuUid}` },
    }).then((r) => ({
      scope: "ubuntu",
      name: "agy-linear-runner.service",
      active: r.stdout === "active",
      status: r.stdout || "inactive",
    }))
  );

  const linearUidRes = await runCmd("id", ["-u", "linear"], { timeoutMs: 2000 });
  const linearUid = linearUidRes.ok && /^\d+$/.test(linearUidRes.stdout) ? linearUidRes.stdout : "1004";
  checks.push(
    runCmd(
      "sudo",
      [
        "-n",
        "-u",
        "linear",
        "-H",
        "env",
        `XDG_RUNTIME_DIR=/run/user/${linearUid}`,
        `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${linearUid}/bus`,
        "systemctl",
        "--user",
        "is-active",
        "agy-linear-runner.service",
      ],
      { timeoutMs: 3500 }
    ).then((r) => ({
      scope: "linear",
      name: "agy-linear-runner.service",
      active: r.stdout === "active",
      status: r.stdout || "inactive",
    }))
  );

  return Promise.all(checks);
}

export async function probeHindsightApi({
  hindsightMemBin = process.env.HINDSIGHT_MEM_BIN || "/home/ubuntu/.local/bin/hindsight-mem",
  runCmd = defaultRunCmd,
} = {}) {
  const r = await runCmd(hindsightMemBin, ["banks"], { timeoutMs: 12000 });
  if (!r.ok) {
    return { ok: false, latencyMs: r.ms, banksCount: null };
  }
  let banksCount = null;
  try {
    const parsed = JSON.parse(r.stdout);
    if (Array.isArray(parsed?.banks)) {
      banksCount = parsed.banks.length;
    } else if (Array.isArray(parsed)) {
      banksCount = parsed.length;
    }
  } catch {
    const m = r.stdout.match(/total=(\d+)/i);
    if (m) banksCount = Number(m[1]);
  }
  return { ok: true, latencyMs: r.ms, banksCount };
}

export async function collectHostResources(runCmd = defaultRunCmd) {
  let diskPct = null;
  let diskAvailGb = null;
  const df = await runCmd("df", ["-BG", "--output=pcent,avail", "/"], { timeoutMs: 3000 });
  if (df.ok) {
    const last = df.stdout.split("\n").pop()?.trim().split(/\s+/) || [];
    if (last.length >= 2) {
      const p = parseInt(last[0].replace("%", ""), 10);
      const a = parseInt(last[1].replace(/G$/i, ""), 10);
      if (Number.isFinite(p)) diskPct = p;
      if (Number.isFinite(a)) diskAvailGb = a;
    }
  }

  let memAvailGb = null;
  let memTotalGb = null;
  try {
    if (fs.existsSync("/proc/meminfo")) {
      const raw = fs.readFileSync("/proc/meminfo", "utf8");
      const getKb = (k) => Number((raw.match(new RegExp(`^${k}:\\s+(\\d+)`, "m")) || [0, 0])[1]);
      const tot = getKb("MemTotal");
      const av = getKb("MemAvailable");
      if (tot > 0) memTotalGb = Number((tot / 1024 / 1024).toFixed(1));
      if (av > 0) memAvailGb = Number((av / 1024 / 1024).toFixed(1));
    }
  } catch {
    // ignore on non-Linux dev hosts
  }

  return { diskPct, diskAvailGb, memAvailGb, memTotalGb };
}

export async function collectParitySnapshot(runCmd = defaultRunCmd, nowIso = new Date().toISOString()) {
  const [
    ghUbuntu,
    ghLinear,
    shaUbuntu,
    shaLinear,
    agyUbuntu,
    agyLinear,
    hsUbuntu,
    hsLinear,
    etcEnvPin,
    ubuntuProj,
    linearProj,
    ubuntuSettings,
    linearSettings,
  ] = await Promise.all([
    runCmd("gh", ["auth", "status"], { timeoutMs: 5000 }),
    runCmd("sudo", ["-n", "-u", "linear", "-H", "gh", "auth", "status"], { timeoutMs: 5000 }),
    runCmd("git", ["-C", "/home/ubuntu/agy-linear-bridge", "rev-parse", "--short", "HEAD"], { timeoutMs: 3000 }),
    runCmd("sudo", ["-n", "-u", "linear", "-H", "git", "-C", "/home/linear/agy-linear-bridge", "rev-parse", "--short", "HEAD"], { timeoutMs: 3000 }),
    runCmd("/home/ubuntu/.local/bin/agy", ["--version"], { timeoutMs: 4000 }),
    runCmd("sudo", ["-n", "-u", "linear", "-H", "/home/linear/.local/bin/agy", "--version"], { timeoutMs: 4000 }),
    runCmd("/home/ubuntu/.local/bin/hindsight-mem", ["--version"], { timeoutMs: 4000 }),
    runCmd("sudo", ["-n", "-u", "linear", "-H", "/home/linear/.local/bin/hindsight-mem", "--version"], { timeoutMs: 4000 }),
    runCmd("grep", ["-q", "^AGY_CLI_DISABLE_AUTO_UPDATE=1", "/etc/environment"], { timeoutMs: 2000 }),
    runCmd("python3", ["-c", 'import json; print(len(json.load(open("/home/ubuntu/agy-linear-bridge/config/projects.json")).get("projects",[])))'], { timeoutMs: 3000 }),
    runCmd("sudo", ["-n", "-u", "linear", "-H", "python3", "-c", 'import json; print(len(json.load(open("/home/linear/agy-linear-bridge/config/projects.json")).get("projects",[])))'], { timeoutMs: 3000 }),
    runCmd("python3", ["-c", 'import json; print(json.load(open("/home/ubuntu/.gemini/antigravity-cli/settings.json")).get("model",""))'], { timeoutMs: 3000 }),
    runCmd("sudo", ["-n", "-u", "linear", "-H", "python3", "-c", 'import json; print(json.load(open("/home/linear/.gemini/antigravity-cli/settings.json")).get("model",""))'], { timeoutMs: 3000 }),
  ]);

  const cleanVer = (s) => String(s || "").trim().replace(/^hindsight-mem\s+/i, "") || null;
  const parseCount = (r) => (r.ok && /^\d+$/.test(r.stdout) ? Number(r.stdout) : null);

  const agyVersion = { ubuntu: cleanVer(agyUbuntu.stdout), linear: cleanVer(agyLinear.stdout) };
  const hindsightMemVersion = { ubuntu: cleanVer(hsUbuntu.stdout), linear: cleanVer(hsLinear.stdout) };
  const gitSha = { ubuntu: shaUbuntu.ok ? shaUbuntu.stdout : null, linear: shaLinear.ok ? shaLinear.stdout : null };
  const ghAuthOk = { ubuntu: ghUbuntu.ok, linear: ghLinear.ok };
  const effortXHigh = {
    ubuntu: /xhigh/i.test(ubuntuSettings.stdout),
    linear: /xhigh/i.test(linearSettings.stdout),
  };
  const projectsCount = { ubuntu: parseCount(ubuntuProj), linear: parseCount(linearProj) };
  const agyPinned = etcEnvPin.ok;

  const inSync = Boolean(
    agyPinned &&
      ghAuthOk.ubuntu &&
      ghAuthOk.linear &&
      effortXHigh.ubuntu &&
      effortXHigh.linear &&
      gitSha.ubuntu &&
      gitSha.ubuntu === gitSha.linear &&
      agyVersion.ubuntu &&
      agyVersion.ubuntu === agyVersion.linear &&
      hindsightMemVersion.ubuntu &&
      hindsightMemVersion.ubuntu === hindsightMemVersion.linear &&
      (projectsCount.ubuntu ?? 0) >= 15 &&
      (projectsCount.linear ?? 0) >= 14
  );

  return {
    checkedAt: nowIso,
    inSync,
    agyPinned,
    agyVersion,
    hindsightMemVersion,
    gitSha,
    ghAuthOk,
    effortXHigh,
    projectsCount,
  };
}

/**
 * Pure threshold evaluator -> deterministic status, 6 traffic lights, and anomalies[].
 */
export function evaluateHealth({ workers, services, hindsightUi, hindsightApi, parity, host, kit, collectedAt }) {
  const anomalies = [];

  const pushAnomaly = (dedupeKey, severity, summary, suggestedAction) => {
    anomalies.push({ dedupeKey, severity, summary, suggestedAction });
  };

  for (const w of workers) {
    if (!w.ok) {
      pushAnomaly(
        `worker-down:${w.name}`,
        "crit",
        `Worker ${w.name} 不可达 (HTTP ${w.httpStatus})`,
        `检查 Cloudflare Worker ${w.name} 与 /health 日志`
      );
      continue;
    }
    if (!w.hasToken) {
      pushAnomaly(
        `worker-token:${w.name}`,
        "crit",
        `Worker ${w.name} 缺少 Linear OAuth Token`,
        `访问 ${w.url.replace(/\/health$/, "/oauth/start")} 重新授权`
      );
    }
    if (!w.runnerOnline) {
      pushAnomaly(
        `runner-offline:${w.name}`,
        "crit",
        `Worker ${w.name} 报告 Runner 离线`,
        `检查 Oracle 对应用户的 agy-linear-runner.service 状态`
      );
    }
    if (!w.pmWebhookConfigured) {
      pushAnomaly(
        `pm-webhook-missing:${w.name}`,
        "warn",
        `Worker ${w.name} 未配置 PM Webhook`,
        `检查 .env* 并同步部署 PM_WEBHOOK_* 密钥`
      );
    }
    if (w.pendingJobsCount >= 10) {
      pushAnomaly(
        `worker-backlog:${w.name}`,
        "warn",
        `Worker ${w.name} 积压 ${w.pendingJobsCount} 个待处理任务`,
        `排查 Oracle Runner 是否阻塞或并发不足`
      );
    }
  }

  for (const s of services) {
    if (!s.active) {
      const isCrit =
        s.name === "agy-linear-runner.service" ||
        s.name === "cloudflared.service" ||
        s.name === "openbot.service" ||
        s.name === "hindsight-ui.service";
      pushAnomaly(
        `svc-down:${s.scope}:${s.name}`,
        isCrit ? "crit" : "warn",
        `Oracle 服务 ${s.scope}/${s.name} 状态异常 (${s.status})`,
        `检查 journalctl 日志并确认 systemd Restart=always 恢复情况`
      );
    }
  }

  if (hindsightUi) {
    if (hindsightUi.accessBypassed) {
      pushAnomaly(
        "hindsight-access-bypass",
        "crit",
        "高危：hindsight.viblab.dev 返回 HTTP 200（Cloudflare Access 门禁失效！）",
        "立即检查 Cloudflare Zero Trust Access 策略并恢复 Allow Owner 限制"
      );
    } else if (!hindsightUi.accessGateOk) {
      pushAnomaly(
        "hindsight-ui-external",
        "crit",
        `hindsight.viblab.dev 外网探活异常 (HTTP ${hindsightUi.externalHttpStatus})`,
        "检查 oracle-hub cloudflared 隧道与 Cloudflare Access 配置"
      );
    }
    if (!hindsightUi.localOk) {
      pushAnomaly(
        "hindsight-ui-local",
        "crit",
        `Oracle 本地 hindsight-ui (127.0.0.1:9999) 异常 (HTTP ${hindsightUi.localHttpStatus})`,
        "检查 hindsight-ui.service 状态与日志"
      );
    }
  }

  if (hindsightApi && !hindsightApi.ok) {
    pushAnomaly(
      "hindsight-api-down",
      "warn",
      "Hindsight Cloud Run API (hindsight-mem banks) 探测失败",
      "检查 Cloud Run 服务与 ~/.gemini/config/hindsight/client.env"
    );
  }

  if (parity) {
    if (!parity.agyPinned) {
      pushAnomaly(
        "agy-pin-missing",
        "warn",
        "Oracle /etc/environment 缺少 AGY_CLI_DISABLE_AUTO_UPDATE=1 锁版本配置",
        "恢复 /etc/environment 与 systemd units 中的 AGY_CLI_DISABLE_AUTO_UPDATE=1"
      );
    }
    if (!parity.ghAuthOk?.ubuntu || !parity.ghAuthOk?.linear) {
      pushAnomaly(
        "gh-auth-expired",
        "warn",
        `Oracle gh auth 异常 (ubuntu=${parity.ghAuthOk?.ubuntu}, linear=${parity.ghAuthOk?.linear})`,
        "在 Oracle 重新执行 gh auth login 恢复 WorkflowLoader"
      );
    }
    if (parity.gitSha?.ubuntu && parity.gitSha?.linear && parity.gitSha.ubuntu !== parity.gitSha.linear) {
      pushAnomaly(
        "parity-git-sha",
        "warn",
        `双账号桥接代码版本漂移 (ubuntu=${parity.gitSha.ubuntu}, linear=${parity.gitSha.linear})`,
        "对齐两侧 agy-linear-bridge git HEAD"
      );
    }
    if (parity.agyVersion?.ubuntu && parity.agyVersion?.linear && parity.agyVersion.ubuntu !== parity.agyVersion.linear) {
      pushAnomaly(
        "parity-agy-version",
        "warn",
        `双账号 agy CLI 版本不一致 (ubuntu=${parity.agyVersion.ubuntu}, linear=${parity.agyVersion.linear})`,
        "检查并统一双账号 agy 二进制版本"
      );
    }
    if (!parity.effortXHigh?.ubuntu || !parity.effortXHigh?.linear) {
      pushAnomaly(
        "parity-effort",
        "warn",
        `双账号默认推理档位偏离 XHigh (ubuntu=${parity.effortXHigh?.ubuntu}, linear=${parity.effortXHigh?.linear})`,
        "检查双账号 settings.json model 设置"
      );
    }
  }

  if (host) {
    if (typeof host.diskPct === "number" && host.diskPct >= 90) {
      pushAnomaly("oracle-disk-crit", "crit", `Oracle 磁盘告急 (${host.diskPct}% 已用, 剩余 ${host.diskAvailGb}G)`, "清理旧 Docker 镜像、日志或临时目录");
    } else if (typeof host.diskPct === "number" && host.diskPct >= 80) {
      pushAnomaly("oracle-disk-warn", "warn", `Oracle 磁盘偏高 (${host.diskPct}% 已用, 剩余 ${host.diskAvailGb}G)`, "关注磁盘增长并择机清理");
    }
    if (typeof host.memAvailGb === "number" && host.memAvailGb < 1.5) {
      pushAnomaly("oracle-mem-low", "warn", `Oracle 可用内存偏低 (${host.memAvailGb}G 可用)`, "检查内存占用较高的服务进程");
    }
  }

  const ezioW = workers[0];
  const linaW = workers[1];
  const runnerSvcs = services.filter((s) => s.name === "agy-linear-runner.service");
  const runnersActive = runnerSvcs.filter((s) => s.active).length;

  const workerLight = (w, fallbackId, fallbackLabel) => ({
    id: w?.id || fallbackId,
    label: w?.label || fallbackLabel,
    state: !w ? "idle" : w.ok && w.hasToken && w.runnerOnline ? "ok" : w.ok ? "warn" : "err",
    detail: !w ? "未探测" : w.ok ? `${w.httpStatus} · ${w.projectsCount} proj` : `HTTP ${w.httpStatus}`,
  });

  const lights = [
    workerLight(ezioW, "edge-ezios", "Edge Ezios"),
    workerLight(linaW, "edge-lina", "Edge Lina"),
    {
      id: "runners",
      label: "Runners",
      state: runnerSvcs.length > 0 && runnersActive === runnerSvcs.length ? "ok" : "err",
      detail: `${runnersActive}/${runnerSvcs.length || 2} active`,
    },
    {
      id: "hindsight",
      label: "Hindsight",
      state:
        hindsightUi?.localOk && hindsightApi?.ok
          ? "ok"
          : !hindsightUi?.localOk
            ? "err"
            : "warn",
      detail: hindsightApi?.ok
        ? `${hindsightApi.latencyMs}ms · ${hindsightApi.banksCount ?? "?"} 库`
        : "API 探测失败",
    },
    {
      id: "access-gate",
      label: "Access 门禁",
      state: hindsightUi?.accessGateOk ? "ok" : "err",
      detail: hindsightUi?.accessBypassed
        ? "200 门禁失效!"
        : hindsightUi?.accessGateOk
          ? "302 正常"
          : `HTTP ${hindsightUi?.externalHttpStatus ?? 0}`,
    },
    {
      id: "parity",
      label: "双账号一致",
      state: !parity ? "idle" : parity.inSync ? "ok" : "warn",
      detail: !parity
        ? "等待校验"
        : parity.inSync
          ? `${parity.projectsCount?.ubuntu ?? "?"}/${parity.projectsCount?.linear ?? "?"} · ${parity.gitSha?.ubuntu ?? ""}`
          : "存在漂移",
    },
  ];

  const hasCrit = anomalies.some((a) => a.severity === "crit");
  const hasWarn = anomalies.some((a) => a.severity === "warn");
  const status = hasCrit ? "crit" : hasWarn ? "warn" : "ok";

  return {
    collectedAt,
    status,
    lights,
    workers,
    services,
    hindsightUi,
    hindsightApi,
    parity,
    host,
    kit,
    anomalies,
  };
}

/**
 * Pure alert deduplication, external-probe debounce, cooldown, and RESOLVED state transition engine.
 *
 * External transient probes matching `debouncedKeyMatcher` require `debounceThreshold`
 * consecutive failing runs before entering `activeAlerts` / `toNotify` / `newCrits`.
 * Single transient failures are tracked in `nextFailureStreaks` and returned in `debounced`
 * so `/api/ops-health` and logs still observe them without disturbing WeChat; once a probe
 * recovers, its streak entry is immediately cleared.
 */
export function computeAlertNotifications({
  anomalies,
  prevActiveAlerts = {},
  prevFailureStreaks = {},
  nowMs = Date.now(),
  critCooldownMs = CRIT_COOLDOWN_MS,
  warnCooldownMs = WARN_COOLDOWN_MS,
  debounceThreshold = EXTERNAL_PROBE_DEBOUNCE_THRESHOLD,
  debouncedKeyMatcher = isDebouncedExternalProbeKey,
}) {
  const threshold = Math.max(1, Math.floor(Number(debounceThreshold) || 1));
  const nextActiveAlerts = {};
  const nextFailureStreaks = {};
  const toNotify = [];
  const newCrits = [];
  const resolved = [];
  const debounced = [];

  const currentKeys = new Set();
  for (const a of anomalies) {
    currentKeys.add(a.dedupeKey);
    const prev = prevActiveAlerts[a.dedupeKey];
    const isDebouncedKey = Boolean(debouncedKeyMatcher?.(a.dedupeKey));
    let streak = 1;

    if (isDebouncedKey) {
      const prevStreakEntry = prevFailureStreaks?.[a.dedupeKey];
      const prevCount = readStreakCount(prevStreakEntry);
      const baseCount = prev && prevCount < threshold ? threshold : prevCount;
      streak = baseCount + 1;
      const firstFailedAt =
        prevStreakEntry && typeof prevStreakEntry === "object" && Number.isFinite(Number(prevStreakEntry.firstFailedAt))
          ? Number(prevStreakEntry.firstFailedAt)
          : prev && Number.isFinite(Number(prev.firstSeenAt))
            ? Number(prev.firstSeenAt)
            : nowMs;
      nextFailureStreaks[a.dedupeKey] = {
        count: streak,
        firstFailedAt,
        lastFailedAt: nowMs,
        lastSummary: a.summary,
      };

      if (!prev && streak < threshold) {
        debounced.push({ ...a, streak, threshold });
        continue;
      }
    }

    const cooldown = a.severity === "crit" ? critCooldownMs : warnCooldownMs;
    const streakMeta = isDebouncedKey ? { debounced: true, streak } : {};
    if (!prev) {
      toNotify.push({ ...a, ...streakMeta, isNew: true });
      if (a.severity === "crit") newCrits.push({ ...a, ...streakMeta });
      nextActiveAlerts[a.dedupeKey] = {
        firstSeenAt: nowMs,
        lastNotifiedAt: nowMs,
        severity: a.severity,
        summary: a.summary,
      };
    } else {
      const upgradedToCrit = prev.severity !== "crit" && a.severity === "crit";
      const due = upgradedToCrit || nowMs - Number(prev.lastNotifiedAt || 0) >= cooldown;
      if (due) {
        toNotify.push({ ...a, ...streakMeta, isNew: upgradedToCrit });
        if (upgradedToCrit) newCrits.push({ ...a, ...streakMeta });
      }
      nextActiveAlerts[a.dedupeKey] = {
        firstSeenAt: Number(prev.firstSeenAt || nowMs),
        lastNotifiedAt: due ? nowMs : Number(prev.lastNotifiedAt || nowMs),
        severity: a.severity,
        summary: a.summary,
      };
    }
  }

  for (const [key, prev] of Object.entries(prevActiveAlerts)) {
    if (!currentKeys.has(key)) {
      resolved.push({
        dedupeKey: key,
        severity: prev.severity,
        summary: prev.summary,
      });
    }
  }

  return { nextActiveAlerts, nextFailureStreaks, toNotify, newCrits, resolved, debounced };
}

export async function pushSnapshotToDash({
  snapshot,
  dashUrl = process.env.VIBLAB_OPS_PUSH_URL || DEFAULT_DASH_PUSH_URL,
  tokenFile = process.env.VIBLAB_OPS_TOKEN_FILE || DEFAULT_PUSH_TOKEN_FILE,
  fetchImpl = fetch,
}) {
  let token = "";
  try {
    token = fs.readFileSync(tokenFile, "utf8").trim();
  } catch (err) {
    return { ok: false, status: 0, error: `push token unreadable: ${err.message}` };
  }
  if (!token) {
    return { ok: false, status: 0, error: "push token file is empty" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetchImpl(dashUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ops-Token": token,
      },
      body: JSON.stringify(snapshot),
      signal: controller.signal,
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendWxNotify(message, runCmd = defaultRunCmd) {
  if (!message || !message.trim()) return { ok: true, skipped: true };
  // On Oracle, /usr/local/bin/wx-notify reads /var/lib/openbot/clawbot-bridge (0700 openbot:openbot)
  const r = await runCmd("sudo", ["-n", "-u", "openbot", "/usr/local/bin/wx-notify", message], {
    timeoutMs: 12000,
  });
  if (r.ok) return r;
  return runCmd("/usr/local/bin/wx-notify", [message], { timeoutMs: 12000 });
}

export async function wakeOpenBotCritWebhook({
  newCrits,
  snapshot,
  webhookUrl = process.env.OPENBOT_CRIT_WEBHOOK_URL || "",
  webhookSecret = process.env.OPENBOT_CRIT_WEBHOOK_SECRET || "",
  fetchImpl = fetch,
}) {
  const cleanUrl = String(webhookUrl || "").trim();
  if (!cleanUrl || !Array.isArray(newCrits) || newCrits.length === 0) {
    return { ok: true, skipped: true };
  }
  const body = JSON.stringify({
    type: "ops.crit_detected",
    data: {
      source: "agy-ops-health",
      collectedAt: snapshot.collectedAt,
      newCrits,
      dashUrl: "https://dash.viblab.dev",
    },
  });
  const headers = { "Content-Type": "application/json" };
  if (webhookSecret) {
    const ts = String(Math.floor(Date.now() / 1000));
    const deliveryId = crypto.randomBytes(16).toString("hex");
    const sig = crypto
      .createHmac("sha256", webhookSecret)
      .update(`${ts}.${deliveryId}.${body}`, "utf8")
      .digest("hex");
    headers["X-OpenBot-Timestamp"] = ts;
    headers["X-OpenBot-Delivery-Id"] = deliveryId;
    headers["X-OpenBot-Signature"] = `sha256=${sig}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetchImpl(cleanUrl, { method: "POST", headers, body, signal: controller.signal });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function runOpsHealthCollector({
  forceParity = false,
  noPush = false,
  noNotify = false,
  stateFile = process.env.OPS_HEALTH_STATE_FILE || DEFAULT_STATE_FILE,
  kitRevisionsFile = process.env.KIT_REVISIONS_FILE || DEFAULT_KIT_REVISIONS_FILE,
  fetchImpl = fetch,
  runCmd = defaultRunCmd,
  nowMs = Date.now(),
  debounceThreshold = EXTERNAL_PROBE_DEBOUNCE_THRESHOLD,
} = {}) {
  const collectedAt = new Date(nowMs).toISOString();
  const prevState = readJsonSafe(stateFile, { activeAlerts: {}, failureStreaks: {}, parityCache: null });

  const [workers, services, hindsightUi, hindsightApi, host] = await Promise.all([
    Promise.all(DEFAULT_WORKERS.map((w) => probeWorker(w, fetchImpl))),
    probeSystemdServices(runCmd),
    probeHindsightUi({ fetchImpl }),
    probeHindsightApi({ runCmd }),
    collectHostResources(runCmd),
  ]);

  const cachedParityAt = Date.parse(prevState?.parityCache?.checkedAt || "");
  const needParity =
    forceParity ||
    !prevState?.parityCache ||
    !Number.isFinite(cachedParityAt) ||
    nowMs - cachedParityAt >= PARITY_TTL_MS;

  const parity = needParity
    ? await collectParitySnapshot(runCmd, collectedAt)
    : prevState.parityCache;

  const kit = readKitRevisionsSummary(kitRevisionsFile);
  const snapshot = evaluateHealth({
    workers,
    services,
    hindsightUi,
    hindsightApi,
    parity,
    host,
    kit,
    collectedAt,
  });

  const { nextActiveAlerts, nextFailureStreaks, toNotify, newCrits, resolved, debounced } =
    computeAlertNotifications({
      anomalies: snapshot.anomalies,
      prevActiveAlerts: prevState?.activeAlerts || {},
      prevFailureStreaks: prevState?.failureStreaks || {},
      nowMs,
      debounceThreshold,
    });

  let pushResult = { ok: true, skipped: true };
  if (!noPush) {
    pushResult = await pushSnapshotToDash({ snapshot, fetchImpl });
  }

  let notifyResult = { ok: true, skipped: true };
  if (!noNotify && (toNotify.length > 0 || resolved.length > 0)) {
    const lines = [];
    if (toNotify.length > 0) {
      const tag = toNotify.some((a) => a.severity === "crit") ? "🚨 [OPS CRIT]" : "⚠️ [OPS WARN]";
      lines.push(`${tag} VibLab 调度栈巡检异常 (${toNotify.length})`);
      for (const a of toNotify) {
        const streakSuffix = a.debounced && a.streak >= 2 ? ` [连续失败 ${a.streak} 次]` : "";
        lines.push(`- [${a.severity.toUpperCase()}] ${a.summary}${streakSuffix}`);
      }
    }
    if (resolved.length > 0) {
      lines.push(`✅ [OPS RESOLVED] 已恢复 (${resolved.length})`);
      for (const r of resolved) {
        lines.push(`- ${r.summary}`);
      }
    }
    lines.push("看板：https://dash.viblab.dev");
    notifyResult = await sendWxNotify(lines.join("\n"), runCmd);
  }

  let webhookResult = { ok: true, skipped: true };
  if (!noNotify && newCrits.length > 0) {
    webhookResult = await wakeOpenBotCritWebhook({ newCrits, snapshot, fetchImpl });
  }

  try {
    writeJsonAtomic(stateFile, {
      updatedAt: collectedAt,
      parityCache: parity,
      activeAlerts: nextActiveAlerts,
      failureStreaks: nextFailureStreaks,
      lastPushOk: pushResult.ok,
    });
  } catch (err) {
    console.error(`[ops-health] failed writing state file: ${err.message}`);
  }

  return {
    snapshot,
    pushResult,
    notifyResult,
    webhookResult,
    alertSummary: {
      notified: toNotify.length,
      newCrits: newCrits.length,
      resolved: resolved.length,
      debounced: debounced.length,
      debouncedKeys: debounced.map((d) => `${d.dedupeKey} (${d.streak}/${d.threshold})`),
    },
  };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  const args = new Set(process.argv.slice(2));
  const result = await runOpsHealthCollector({
    forceParity: args.has("--force-parity"),
    noPush: args.has("--no-push"),
    noNotify: args.has("--no-notify"),
  });
  console.log(
    JSON.stringify(
      {
        status: result.snapshot.status,
        collectedAt: result.snapshot.collectedAt,
        anomaliesCount: result.snapshot.anomalies.length,
        pushOk: result.pushResult.ok,
        pushStatus: result.pushResult.status ?? null,
        alerts: result.alertSummary,
        lights: result.snapshot.lights,
      },
      null,
      2
    )
  );
  if (args.has("--strict-exit")) {
    process.exit(result.snapshot.status === "crit" ? 2 : result.snapshot.status === "warn" ? 1 : 0);
  }
}

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  assertAllowedRemoteProject,
  getProjectsConfig,
  loadProjectsConfig,
} from "./config.mjs";
import { matchProjectDeterministically } from "./router.mjs";
import { writeJsonAtomic } from "./store.mjs";

const execFileAsync = promisify(execFile);

const SAFE_PROJECT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SAFE_GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO_OWNER_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/;
const REPO_MISSING_IN_PICKER_RE =
  /Could not select GitHub repo|checkbox .* is not checked|not found in Connections picker/i;

const GLOBAL_PROVISION_LOCK_KEY = "__global_provision_tui__";
const provisionLocks = new Map();

/**
 * Infer default GitHub owner for auto-provisioned Linear projects.
 */
export function inferGitHubOwner(projectsConfig, env = process.env) {
  const explicit = String(env?.GITHUB_AUTO_PROVISION_OWNER || "").trim();
  if (explicit) {
    return SAFE_GITHUB_OWNER_RE.test(explicit) ? explicit : "";
  }
  const projects = projectsConfig?.projects || [];
  for (const proj of projects) {
    const m = String(proj?.githubRepo || "")
      .trim()
      .match(GITHUB_REPO_OWNER_RE);
    if (m) {
      return m[1];
    }
  }
  return "";
}

function readRawProjectsJson(projectsFile) {
  if (!projectsFile) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(projectsFile, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") {
      return null;
    }
    // Never silently return null on SyntaxError / permission errors: overwriting a corrupt
    // projects.json with a blank skeleton would destroy allowedLocalRoots & deniedPathPatterns.
    throw new Error(`Refusing to overwrite unreadable/corrupt ${projectsFile}: ${err.message}`);
  }
}

function defaultSaveProjects({ projectsFile, existingKey, newEntry, remoteProjectId }) {
  const raw = readRawProjectsJson(projectsFile) || {
    defaultRemoteProject: "",
    defaultMode: "accept-edits",
    projects: [],
  };
  const list = Array.isArray(raw.projects) ? [...raw.projects] : [];

  if (existingKey) {
    let found = false;
    const nextList = list.map((entry) => {
      if (entry?.key === existingKey) {
        found = true;
        return { ...entry, remoteProject: remoteProjectId };
      }
      return entry;
    });
    if (!found && newEntry) {
      nextList.push(newEntry);
    }
    raw.projects = nextList;
  } else if (newEntry) {
    const existingIdx = list.findIndex(
      (entry) =>
        entry?.key === newEntry.key ||
        String(entry?.githubRepo || "").toLowerCase() === newEntry.githubRepo.toLowerCase()
    );
    if (existingIdx >= 0) {
      list[existingIdx] = {
        ...list[existingIdx],
        remoteProject: remoteProjectId,
      };
    } else {
      list.push(newEntry);
    }
    raw.projects = list;
  }

  writeJsonAtomic(projectsFile, raw, 0o600);
  return raw;
}

function resolveProvisionScriptPath(config) {
  if (config?.paths?.provisionScript) {
    return config.paths.provisionScript;
  }
  if (config?.rootDir) {
    return path.join(config.rootDir, "scripts", "provision_remote_projects.py");
  }
  return path.resolve(import.meta.dirname, "..", "scripts", "provision_remote_projects.py");
}

function parseProvisionStdout(stdoutText) {
  const trimmed = String(stdoutText || "").trim();
  if (!trimmed) {
    throw new Error("provision_remote_projects.py produced empty stdout");
  }
  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Scan from the last JSON array/object start backward so log noise earlier on stdout
    // containing `[...]` cannot break JSON extraction.
    const endArr = trimmed.lastIndexOf("]");
    if (endArr > 0) {
      for (let pos = trimmed.lastIndexOf("[", endArr); pos >= 0; pos = trimmed.lastIndexOf("[", pos - 1)) {
        try {
          parsed = JSON.parse(trimmed.slice(pos, endArr + 1));
          break;
        } catch {
          if (pos === 0) break;
        }
      }
    }
    if (!parsed) {
      throw new Error(`Unexpected provision output: ${trimmed.slice(0, 300)}`);
    }
  }
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  const id = String(first?.id || "").trim();
  if (!id) {
    throw new Error(`Provisioning did not return a remoteProject id: ${trimmed.slice(0, 300)}`);
  }
  return {
    id,
    name: String(first?.name || "").trim(),
    githubRepo: String(first?.githubRepo || "").trim(),
    status: String(first?.status || "created").trim(),
  };
}

async function runWithProvisionLock(lockKey, fn) {
  const prev = provisionLocks.get(lockKey) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  provisionLocks.set(lockKey, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (provisionLocks.get(lockKey) === chained) {
      provisionLocks.delete(lockKey);
    }
  }
}

function inspectAutoProvisionTarget(issueContext, projectsConfig, rawCfg) {
  const matched = matchProjectDeterministically(issueContext, projectsConfig);
  if (matched?.ambiguousLabels) {
    return { action: "skip" };
  }
  if (matched?.project) {
    const rawEntry = Array.isArray(rawCfg?.projects)
      ? rawCfg.projects.find((p) => p?.key === matched.project.key)
      : null;
    const rawRemote = rawEntry
      ? String(rawEntry.remoteProject || "").trim()
      : String(matched.project.remoteProject || "").trim();
    if (rawRemote) {
      return { action: "ready" };
    }
    const repo = String(matched.project.githubRepo || "").trim();
    const projectName = String(matched.project.name || matched.project.key || "").trim();
    if (
      repo &&
      GITHUB_REPO_OWNER_RE.test(repo) &&
      SAFE_PROJECT_NAME_RE.test(projectName) &&
      projectName !== "." &&
      projectName !== ".."
    ) {
      return {
        action: "provision",
        existingKey: matched.project.key,
        projectName,
        githubRepo: repo,
      };
    }
    return { action: "skip" };
  }

  const rawProjectName = String(issueContext?.project?.name || "").trim();
  if (
    !rawProjectName ||
    rawProjectName === "." ||
    rawProjectName === ".." ||
    !SAFE_PROJECT_NAME_RE.test(rawProjectName)
  ) {
    return { action: "skip" };
  }
  const owner = inferGitHubOwner(projectsConfig);
  if (!owner) {
    return { action: "skip" };
  }
  return {
    action: "provision",
    existingKey: null,
    projectName: rawProjectName,
    githubRepo: `${owner}/${rawProjectName}`,
  };
}

/**
 * Ensure a Linear issue's target Antigravity cloud project exists and is bound in `projects.json`.
 */
export async function ensureProjectProvisioned({
  issueContext,
  projectsConfig,
  config,
  sendThought = null,
  provisionFn = null,
  saveProjectsFn = null,
  logger = console,
}) {
  const projectsFile = config?.paths?.projectsFile || "";
  const rawCfg = readRawProjectsJson(projectsFile);
  const initialTarget = inspectAutoProvisionTarget(issueContext, projectsConfig, rawCfg);

  if (initialTarget.action === "ready") {
    return { status: "ready", projectsConfig };
  }
  if (initialTarget.action === "skip") {
    return { status: "skip", projectsConfig };
  }

  assertAllowedRemoteProject(
    {
      key: initialTarget.existingKey || initialTarget.projectName,
      name: initialTarget.projectName,
      githubRepo: initialTarget.githubRepo,
    },
    projectsConfig
  );

  if (!provisionFn) {
    const scriptPath = resolveProvisionScriptPath(config);
    if (!projectsFile || !fs.existsSync(scriptPath)) {
      return { status: "skip", projectsConfig };
    }
  }

  // Serialize provisioning globally because the TUI script shares cloud project list state
  // and mutates projects.json on disk.
  return runWithProvisionLock(GLOBAL_PROVISION_LOCK_KEY, async () => {
    const freshConfig = projectsFile && fs.existsSync(projectsFile)
      ? getProjectsConfig(config)
      : projectsConfig;
    const freshRaw = readRawProjectsJson(projectsFile);
    const target = inspectAutoProvisionTarget(issueContext, freshConfig, freshRaw);

    if (target.action === "ready") {
      return { status: "ready", projectsConfig: freshConfig };
    }
    if (target.action === "skip") {
      return { status: "skip", projectsConfig: freshConfig };
    }

    assertAllowedRemoteProject(
      {
        key: target.existingKey || target.projectName,
        name: target.projectName,
        githubRepo: target.githubRepo,
      },
      freshConfig
    );

    await sendThought?.(
      `🔧 First-time project setup: linking Antigravity cloud sandbox for \`${target.githubRepo}\`...`
    );

    const invokeProvision =
      provisionFn ||
      (async ({ projectName, githubRepo }) => {
        const scriptPath = resolveProvisionScriptPath(config);
        const pythonBin = config?.launcher?.pythonBin || "python3";
        const agyBin = config?.launcher?.agyBin || "agy";
        const env = {
          ...process.env,
          ...(config?.launcher?.disableG1Credits ? { AGY_DISABLE_G1_CREDITS: "true" } : {}),
        };
        try {
          const { stdout } = await execFileAsync(
            pythonBin,
            [
              scriptPath,
              "--agy-bin",
              agyBin,
              "--spec",
              JSON.stringify([{ name: projectName, repo: githubRepo }]),
            ],
            { timeout: 240_000, maxBuffer: 2 * 1024 * 1024, env }
          );
          return parseProvisionStdout(stdout);
        } catch (err) {
          const detail = [err?.message, err?.stderr, err?.stdout].filter(Boolean).join("\n");
          const wrapped = new Error(detail || "Auto-provisioning failed");
          wrapped.stderr = err?.stderr || "";
          throw wrapped;
        }
      });

    let provisioned;
    try {
      provisioned = await invokeProvision({
        projectName: target.projectName,
        githubRepo: target.githubRepo,
        issueContext,
        config,
      });
    } catch (err) {
      const combined = [err?.message, err?.stderr].filter(Boolean).join("\n");
      if (REPO_MISSING_IN_PICKER_RE.test(combined)) {
        return {
          status: "elicit",
          clarifyingQuestion: `⚠️ GitHub repository \`${target.githubRepo}\` is not yet accessible to the Antigravity GitHub App. Please grant access at https://github.com/settings/installations (or specify an existing project) and reply here to continue.`,
          reason: combined,
        };
      }
      throw err;
    }

    const remoteProjectId = String(provisioned?.id || "").trim();
    if (!remoteProjectId) {
      throw new Error(`Auto-provision returned empty remoteProject id for ${target.githubRepo}`);
    }

    const lowerName = target.projectName.toLowerCase();
    const newEntry = target.existingKey
      ? null
      : {
          key: lowerName,
          name: target.projectName,
          description: `Auto-provisioned project ${target.githubRepo}`,
          githubRepo: target.githubRepo,
          workflowPath: "WORKFLOW.md",
          remoteProject: remoteProjectId,
          linear: {
            projectIds: issueContext?.project?.id ? [issueContext.project.id] : [],
            projectSlugs: Array.from(
              new Set([issueContext?.project?.slugId, lowerName].filter(Boolean))
            ),
            projectNames: [target.projectName],
            teamKeys: [],
            labels: [lowerName],
          },
        };

    let updatedConfig;
    if (saveProjectsFn) {
      updatedConfig = await saveProjectsFn({
        projectsFile,
        existingKey: target.existingKey,
        newEntry,
        remoteProjectId,
        projectsConfig: freshConfig,
      });
    } else if (projectsFile) {
      defaultSaveProjects({
        projectsFile,
        existingKey: target.existingKey,
        newEntry,
        remoteProjectId,
      });
      updatedConfig = loadProjectsConfig(projectsFile, config?.paths?.projectsExampleFile || null);
    } else {
      const cloned = (freshConfig?.projects || []).map((p) =>
        target.existingKey && p.key === target.existingKey
          ? { ...p, remoteProject: remoteProjectId }
          : p
      );
      if (newEntry) {
        cloned.push({
          execution: freshConfig?.defaultExecution || "remote",
          localBridgeUrl: freshConfig?.defaultLocalBridgeUrl || "",
          localCwd: freshConfig?.defaultLocalCwd || "",
          localSession: freshConfig?.defaultLocalSession || "",
          localPath: "",
          memoryBank: "",
          extraInstructions: "",
          ...newEntry,
        });
      }
      updatedConfig = {
        ...freshConfig,
        projects: cloned,
      };
    }

    logger.log?.(
      `[auto-provision] Bound ${target.githubRepo} -> remoteProject=${remoteProjectId}`
    );

    return {
      status: "provisioned",
      projectsConfig: updatedConfig,
      remoteProject: remoteProjectId,
      githubRepo: target.githubRepo,
    };
  });
}

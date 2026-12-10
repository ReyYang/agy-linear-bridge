import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../config.mjs";
import { EventDispatcher } from "../dispatcher.mjs";
import { RemoteAgentLauncher } from "../launcher.mjs";
import {
  normalizeEffort,
  normalizeExecutionSpec,
  normalizeModelSpec,
  parseExecutionDirective,
  parseModelDirective,
  resolveExecutionSelection,
  resolveModelSelection,
} from "../model-selection.mjs";
import { SessionStore } from "../store.mjs";

test("normalizeEffort and normalizeModelSpec resolve aliases and pass-through full IDs", () => {
  assert.equal(normalizeEffort("XHIGH"), "xhigh");
  assert.equal(normalizeEffort("bogus"), "");

  assert.deepEqual(normalizeModelSpec("opus"), {
    model: "claude-opus-5-5-high",
    effort: "high",
  });
  assert.deepEqual(normalizeModelSpec("opus", "medium"), {
    model: "claude-opus-5-5-medium",
    effort: "medium",
  });
  assert.deepEqual(normalizeModelSpec("hydrogen", "xhigh"), {
    model: "gemini-4-hydrogen-xhigh",
    effort: "xhigh",
  });
  assert.deepEqual(normalizeModelSpec("carbon", "low"), {
    model: "gemini-4-carbon-low",
    effort: "low",
  });
  assert.deepEqual(normalizeModelSpec("sonnet", "medium"), {
    model: "claude-sonnet-5-5-medium",
    effort: "medium",
  });
  assert.deepEqual(normalizeModelSpec("orchestrator-neon"), {
    model: "gemini-pro-orchestrator-neon",
    effort: "",
  });
  assert.deepEqual(normalizeModelSpec("gemini-4-neon-xhigh", "xhigh"), {
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
  });
  assert.deepEqual(normalizeModelSpec("bad;rm -rf"), {
    model: "",
    effort: "",
  });
});

test("parseModelDirective extracts CLI flags and labels while ignoring fenced code blocks and retired bracket syntax", () => {
  const fromCliKeyed = parseModelDirective({
    texts: [
      "```\n--model neon\n```\n请用 --model opus --effort medium 看下这个 PR",
    ],
  });
  assert.deepEqual(fromCliKeyed, {
    model: "claude-opus-5-5-medium",
    effort: "medium",
    source: "directive",
  });

  const fromFlags = parseModelDirective({
    texts: ["@Antigravity --model hydrogen --effort xhigh 审查架构"],
  });
  assert.deepEqual(fromFlags, {
    model: "gemini-4-hydrogen-xhigh",
    effort: "xhigh",
    source: "directive",
  });

  const fromShort = parseModelDirective({
    texts: ["@Antigravity --neon:xhigh 看下这个 PR"],
  });
  assert.deepEqual(fromShort, {
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
    source: "directive",
  });

  // Retired bracket syntax is no longer parsed
  assert.deepEqual(
    parseModelDirective({ texts: ["@Antigravity [model: opus] [neon:high]"] }),
    { model: "", effort: "", source: null }
  );

  const fromLabels = parseModelDirective({
    texts: ["普通需求描述"],
    labels: [{ name: "yubai" }, { name: "model:carbon" }, { name: "effort:low" }],
  });
  assert.deepEqual(fromLabels, {
    model: "gemini-4-carbon-low",
    effort: "low",
    source: "label",
  });
});

test("resolveModelSelection applies 4-layer precedence for new dispatches and preserves/overrides on resume", () => {
  // Priority 4: env/global default
  assert.deepEqual(
    resolveModelSelection({
      launcherConfig: { defaultModel: "gemini-4-carbon-high", defaultEffort: "high" },
    }),
    { model: "gemini-4-carbon-high", effort: "high", source: "env-default" }
  );

  // Priority 3: project overrides global default
  assert.deepEqual(
    resolveModelSelection({
      project: { model: "sonnet", effort: "medium" },
      launcherConfig: { defaultModel: "carbon", defaultEffort: "high" },
    }),
    { model: "claude-sonnet-5-5-medium", effort: "medium", source: "project" }
  );

  // Priority 2: WORKFLOW.md overrides project
  assert.deepEqual(
    resolveModelSelection({
      workflowFrontmatter: { model: "hydrogen", effort: "xhigh" },
      project: { model: "sonnet", effort: "medium" },
      launcherConfig: { defaultModel: "carbon" },
    }),
    { model: "gemini-4-hydrogen-xhigh", effort: "xhigh", source: "workflow" }
  );

  // Priority 1: inline comment overrides everything
  assert.deepEqual(
    resolveModelSelection({
      commentText: "@Antigravity --opus 用最强逻辑审一遍",
      issueLabels: [{ name: "model:carbon" }],
      workflowFrontmatter: { model: "hydrogen", effort: "xhigh" },
      project: { model: "sonnet" },
    }),
    { model: "claude-opus-5-5-high", effort: "high", source: "comment" }
  );

  // Resume preserves existing session model when no override is passed
  assert.deepEqual(
    resolveModelSelection({
      commentText: "继续按第 2 条改",
      existingSession: {
        resolvedModel: "gemini-4-hydrogen-xhigh",
        resolvedEffort: "xhigh",
      },
      isResume: true,
    }),
    { model: "gemini-4-hydrogen-xhigh", effort: "xhigh", source: "session" }
  );

  // Resume switches model when comment explicitly specifies a new model
  assert.deepEqual(
    resolveModelSelection({
      commentText: "@Antigravity --model opus 再重审一遍",
      existingSession: {
        resolvedModel: "gemini-4-hydrogen-xhigh",
        resolvedEffort: "xhigh",
      },
      isResume: true,
    }),
    { model: "claude-opus-5-5-high", effort: "high", source: "comment" }
  );
});

test("loadConfig reads AGY_DEFAULT_MODEL / AGY_DEFAULT_EFFORT and per-project model/effort", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cfg-model-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "config"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "config", "projects.json"),
      JSON.stringify({
        defaultRemoteProject: "proj-1",
        defaultMode: "accept-edits",
        defaultModel: "gemini-4-carbon-high",
        defaultEffort: "high",
        projects: [
          {
            key: "yubai",
            name: "yubai",
            remoteProject: "proj-1",
            model: "claude-opus-5-5-high",
            effort: "high",
          },
        ],
      })
    );
    const cfg = loadConfig(tmpDir, {});
    assert.equal(cfg.launcher.defaultModel, "gemini-4-carbon-high");
    assert.equal(cfg.launcher.defaultEffort, "high");
    assert.equal(cfg.projectsConfig.projects[0].model, "claude-opus-5-5-high");

    const envCfg = loadConfig(tmpDir, {
      AGY_DEFAULT_MODEL: "gemini-4-hydrogen-xhigh",
      AGY_DEFAULT_EFFORT: "xhigh",
    });
    assert.equal(envCfg.launcher.defaultModel, "gemini-4-hydrogen-xhigh");
    assert.equal(envCfg.launcher.defaultEffort, "xhigh");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("RemoteAgentLauncher passes --model, --disable-g1-credits, and conditional --effort to launch_remote_agent.py", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-launcher-model-"));
  try {
    const calls = [];
    const launcher = new RemoteAgentLauncher({
      config: {
        launcher: {
          maxConcurrentLaunches: 2,
          remoteMode: "accept-edits",
          detachMode: true,
          disableG1Credits: true,
          agyBin: "agy",
          pythonBin: "python3",
        },
        paths: {
          logsDir: tmpDir,
          launchScript: "/tmp/launch_remote_agent.py",
        },
      },
      execFileImpl: async (bin, args) => {
        calls.push({ bin, args });
        return {
          stdout: JSON.stringify({
            ok: true,
            conversationId: "conv-m-1",
            logFile: path.join(tmpDir, "agy.log"),
          }),
        };
      },
    });

    await launcher.launchNew({
      remoteProject: "proj-yubai",
      mode: "accept-edits",
      model: "claude-opus-5-5-high",
      effort: "high",
      issueIdentifier: "YHU-10",
      prompt: "Check PR",
    });

    assert.equal(calls.length, 1);
    const args1 = calls[0].args;
    assert.ok(args1.includes("--disable-g1-credits"));
    assert.equal(args1[args1.indexOf("--model") + 1], "claude-opus-5-5-high");
    assert.equal(args1.includes("--effort"), false);

    await launcher.launchNew({
      remoteProject: "proj-yubai",
      mode: "accept-edits",
      model: "gemini-pro-orchestrator",
      effort: "high",
      issueIdentifier: "YHU-11",
      prompt: "Check PR 2",
    });

    assert.equal(calls.length, 2);
    const args2 = calls[1].args;
    assert.equal(args2[args2.indexOf("--model") + 1], "gemini-pro-orchestrator");
    assert.equal(args2[args2.indexOf("--effort") + 1], "high");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("EventDispatcher forwards comment model selection on new launch and follow-up switch", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-disp-model-"));
  try {
    const launches = [];
    const resumes = [];
    const sessionStore = new SessionStore(path.join(tmpDir, "sessions.json"));
    const dispatcher = new EventDispatcher({
      config: {
        rootDir: tmpDir,
        publicBaseUrl: "",
        linear: { webhookSecret: "", clientSecret: "" },
        router: { mode: "rules", model: "gemini-3.8-flash-low", timeoutMs: 5000 },
        launcher: {
          remoteMode: "accept-edits",
          defaultModel: "gemini-4-carbon-high",
          defaultEffort: "high",
          disableG1Credits: true,
        },
        paths: { projectsFile: "" },
        projectsConfig: {
          defaultRemoteProject: "rp-yubai",
          defaultMode: "accept-edits",
          projects: [
            {
              key: "yubai",
              name: "yubai",
              remoteProject: "rp-yubai",
              githubRepo: "ReyYang/yubai",
              linear: {
                projectIds: [],
                projectSlugs: [],
                projectNames: ["yubai"],
                teamKeys: [],
                labels: ["yubai"],
              },
            },
          ],
        },
      },
      linearClient: {
        async createAgentActivity() {
          return { success: true };
        },
        async updateAgentSession() {
          return { success: true };
        },
        async getIssueContext() {
          return {
            id: "issue-1",
            identifier: "YHU-11",
            title: "Optimize widget",
            description: "Need careful work",
            labels: ["yubai"],
            project: { name: "yubai" },
          };
        },
      },
      sessionStore,
      launcher: {
        async launchNew(args) {
          launches.push(args);
          return { ok: true, conversationId: "conv-yhu-11", logFile: "/tmp/l.log" };
        },
        async resume(args) {
          resumes.push(args);
          return { ok: true, conversationId: args.conversationId, logFile: "/tmp/r.log" };
        },
      },
      workflowLoader: { async load() { return null; } },
      memoryClient: { async prefetchContext() { return null; } },
    });

    await dispatcher.handleEvent({
      agentSessionId: "sess-11",
      action: "created",
      issue: { id: "issue-1", identifier: "YHU-11", title: "Optimize widget" },
      comment: { body: "@Antigravity --model hydrogen --effort xhigh 设计一下" },
    });

    assert.equal(launches.length, 1);
    assert.equal(launches[0].model, "gemini-4-hydrogen-xhigh");
    assert.equal(launches[0].effort, "xhigh");
    assert.equal(sessionStore.get("sess-11").resolvedModel, "gemini-4-hydrogen-xhigh");

    await dispatcher.handleEvent({
      agentSessionId: "sess-11",
      action: "prompted",
      issue: { id: "issue-1", identifier: "YHU-11" },
      promptBody: "@Antigravity --opus 用 Opus 复核",
    });

    assert.equal(resumes.length, 1);
    assert.equal(resumes[0].model, "claude-opus-5-5-high");
    assert.equal(resumes[0].effort, "high");
    assert.equal(sessionStore.get("sess-11").resolvedModel, "claude-opus-5-5-high");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("normalizeModelSpec rewrites full-model effort and parseModelDirective unwraps GraphQL label nodes", () => {
  assert.deepEqual(normalizeModelSpec("gemini-4-neon-medium", "high"), {
    model: "gemini-4-neon-high",
    effort: "high",
  });

  assert.deepEqual(
    parseModelDirective({
      labels: {
        nodes: [
          { id: "lbl-1", name: "model:opus" },
          { id: "lbl-2", name: "effort:medium" },
          { id: "lbl-3", name: "Improvement" },
        ],
      },
    }),
    {
      model: "claude-opus-5-5-medium",
      effort: "medium",
      source: "label",
    }
  );
});

test("resolveModelSelection handles mid-thread label switches, preserves unchanged comment override, and falls back to projectsConfig.defaultModel", () => {
  const projectsConfig = {
    defaultModel: "gemini-4-neon-medium",
    defaultEffort: "medium",
  };
  const initialLabel = parseModelDirective({
    labels: { nodes: [{ name: "model:hydrogen" }, { name: "effort:low" }] },
  });

  // 1) Label changed mid-thread -> overrides previous session model & effort
  assert.deepEqual(
    resolveModelSelection({
      commentText: "继续排查",
      issueLabels: { nodes: [{ name: "model:opus" }, { name: "effort:high" }] },
      projectsConfig,
      existingSession: {
        resolvedModel: initialLabel.model,
        resolvedEffort: initialLabel.effort,
        resolvedModelSource: "label",
        resolvedLabelModel: initialLabel.model,
        resolvedLabelEffort: initialLabel.effort,
      },
      isResume: true,
    }),
    {
      model: "claude-opus-5-5-high",
      effort: "high",
      source: "label",
    }
  );

  // Also verify neon + effort:xhigh label switch
  assert.deepEqual(
    resolveModelSelection({
      commentText: "继续排查",
      issueLabels: { nodes: [{ name: "model:neon" }, { name: "effort:xhigh" }] },
      projectsConfig,
      existingSession: {
        resolvedModel: initialLabel.model,
        resolvedEffort: initialLabel.effort,
        resolvedModelSource: "label",
        resolvedLabelModel: initialLabel.model,
        resolvedLabelEffort: initialLabel.effort,
      },
      isResume: true,
    }),
    {
      model: "gemini-4-neon-xhigh",
      effort: "xhigh",
      source: "label",
    }
  );

  // 2) Label unchanged while session had comment override -> preserves comment override
  assert.deepEqual(
    resolveModelSelection({
      commentText: "继续按刚才方案实现",
      issueLabels: { nodes: [{ name: "model:hydrogen" }, { name: "effort:low" }] },
      projectsConfig,
      existingSession: {
        resolvedModel: "claude-opus-5-5-high",
        resolvedEffort: "high",
        resolvedModelSource: "comment",
        resolvedLabelModel: initialLabel.model,
        resolvedLabelEffort: initialLabel.effort,
      },
      isResume: true,
    }),
    {
      model: "claude-opus-5-5-high",
      effort: "high",
      source: "session",
    }
  );

  // 3) Previous session used label, and label was removed mid-thread -> falls back to projectsConfig default
  assert.deepEqual(
    resolveModelSelection({
      commentText: "继续",
      issueLabels: { nodes: [] },
      projectsConfig,
      existingSession: {
        resolvedModel: initialLabel.model,
        resolvedEffort: initialLabel.effort,
        resolvedModelSource: "label",
        resolvedLabelModel: initialLabel.model,
        resolvedLabelEffort: initialLabel.effort,
      },
      isResume: true,
    }),
    {
      model: "gemini-4-neon-medium",
      effort: "medium",
      source: "default",
    }
  );
});

test("parseExecutionDirective and resolveExecutionSelection resolve remote/local-cli overrides cleanly", () => {
  assert.equal(normalizeExecutionSpec("remote"), "remote");
  assert.equal(normalizeExecutionSpec("agyremote"), "remote");
  assert.equal(normalizeExecutionSpec("local"), "local-cli");
  assert.equal(normalizeExecutionSpec("local-cli"), "local-cli");
  assert.equal(normalizeExecutionSpec("invalid"), "");

  assert.deepEqual(
    parseExecutionDirective({
      texts: ["```\n--exec local\n```\n请切换到 --model opus --exec remote"],
    }),
    { execution: "remote", source: "directive" }
  );

  assert.deepEqual(
    parseExecutionDirective({
      texts: ["Run via --remote-agent please"],
    }),
    { execution: "remote", source: "directive" }
  );

  assert.deepEqual(
    parseExecutionDirective({
      texts: ["Normal issue description"],
      labels: [{ name: "exec:remote" }],
    }),
    { execution: "remote", source: "label" }
  );

  // Precedence: comment > issue > label > workflow > project > projectsConfig.defaultExecution
  const projectsConfig = { defaultExecution: "local-cli" };
  assert.deepEqual(
    resolveExecutionSelection({
      commentText: "--mac",
      issueDescription: "--remote",
      issueLabels: [{ name: "exec:remote" }],
      workflowFrontmatter: { execution: "remote" },
      project: { execution: "remote" },
      projectsConfig,
    }),
    { execution: "local-cli", source: "comment" }
  );

  assert.deepEqual(
    resolveExecutionSelection({
      commentText: "Please proceed",
      issueLabels: [{ name: "exec:remote" }],
      projectsConfig,
    }),
    { execution: "remote", source: "label" }
  );

  assert.deepEqual(
    resolveExecutionSelection({
      commentText: "Please proceed",
      projectsConfig,
    }),
    { execution: "local-cli", source: "projects-default" }
  );

  // Legacy HTTP bridge config `execution: "local"` remains `"local"` when unoverridden
  assert.deepEqual(
    resolveExecutionSelection({
      commentText: "Run bridge",
      project: { execution: "local" },
      projectsConfig: { defaultExecution: "local-cli" },
    }),
    { execution: "local", source: "project" }
  );
});

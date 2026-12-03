import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureProjectProvisioned, inferGitHubOwner } from "../auto-provision.mjs";
import { loadConfig } from "../config.mjs";
import { EventDispatcher } from "../dispatcher.mjs";
import { EdgeRunner } from "../runner.mjs";
import { SessionStore } from "../store.mjs";

function writeProjectsConfig(tmpDir, cfg) {
  const cfgDir = path.join(tmpDir, "config");
  fs.mkdirSync(cfgDir, { recursive: true });
  const projectsFile = path.join(cfgDir, "projects.json");
  fs.writeFileSync(projectsFile, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return projectsFile;
}

test("inferGitHubOwner respects env override and falls back to existing projects", () => {
  const projectsConfig = {
    projects: [{ key: "yubai", githubRepo: "ReyYang/yubai" }],
  };
  assert.equal(inferGitHubOwner(projectsConfig, {}), "ReyYang");
  assert.equal(
    inferGitHubOwner(projectsConfig, { GITHUB_AUTO_PROVISION_OWNER: "CustomOwner" }),
    "CustomOwner"
  );
  assert.equal(inferGitHubOwner({ projects: [] }, {}), "");
});

test("EventDispatcher auto-provisions brand-new Linear project, persists projects.json, and dispatches to new remoteProject", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-autoprovision-dispatch-"));
  try {
    writeProjectsConfig(tmpDir, {
      defaultRemoteProject: "remote-yubai-default",
      defaultMode: "accept-edits",
      projects: [
        {
          key: "yubai",
          name: "yubai",
          githubRepo: "ReyYang/yubai",
          remoteProject: "remote-yubai-default",
          linear: {
            projectIds: ["lin-yubai"],
            projectSlugs: ["yubai"],
            projectNames: ["yubai"],
            teamKeys: [],
            labels: ["yubai"],
          },
        },
      ],
    });
    const cfg = loadConfig(tmpDir, {});
    const activities = [];
    const launches = [];
    const provisionedSpecs = [];

    const linearClient = {
      async getIssueContext(id) {
        return {
          id,
          identifier: "YHU-42",
          title: "Bootstrap NewApp CI",
          url: "https://linear.app/yhughyang/issue/YHU-42",
          team: { key: "YHU" },
          project: { id: "lin-newapp-id", name: "NewApp", slugId: "newapp-123" },
          labels: { nodes: [] },
        };
      },
      async createAgentActivity(payload) {
        activities.push(payload);
        return { success: true };
      },
      async updateAgentSession() {
        return { success: true };
      },
    };

    const launcher = {
      async launchNew(args) {
        launches.push(args);
        return {
          ok: true,
          conversationId: "conv-newapp-1",
          localProxyId: "proxy-1",
          logFile: "/tmp/newapp.log",
        };
      },
    };

    const dispatcher = new EventDispatcher({
      config: cfg,
      linearClient,
      sessionStore: new SessionStore(path.join(tmpDir, "sessions.json")),
      launcher,
      provisionProjectFn: async ({ projectName, githubRepo }) => {
        provisionedSpecs.push({ projectName, githubRepo });
        return { name: projectName, id: "remote-newapp-uuid", githubRepo, status: "created" };
      },
      logger: { log() {}, warn() {}, error() {} },
    });

    await dispatcher.enqueue({
      type: "AgentSessionEvent",
      action: "created",
      agentSessionId: "ase-newapp-1",
      issue: { id: "iss-newapp-1", identifier: "YHU-42", title: "Bootstrap NewApp CI" },
    });

    assert.deepEqual(provisionedSpecs, [{ projectName: "NewApp", githubRepo: "ReyYang/NewApp" }]);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].remoteProject, "remote-newapp-uuid");
    assert.ok(
      activities.some(
        (a) =>
          a.content.type === "thought" &&
          a.content.body.includes("ReyYang/NewApp")
      )
    );

    const persisted = JSON.parse(fs.readFileSync(cfg.paths.projectsFile, "utf8"));
    const added = persisted.projects.find((p) => p.key === "newapp");
    assert.ok(added);
    assert.equal(added.remoteProject, "remote-newapp-uuid");
    assert.equal(added.githubRepo, "ReyYang/NewApp");
    assert.deepEqual(added.linear.projectIds, ["lin-newapp-id"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("EdgeRunner auto-provisions existing entry with empty remoteProject on disk without falling back to defaultRemoteProject", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-autoprovision-runner-"));
  try {
    writeProjectsConfig(tmpDir, {
      defaultRemoteProject: "remote-yubai-default",
      defaultMode: "accept-edits",
      projects: [
        {
          key: "colophon",
          name: "Colophon",
          githubRepo: "ReyYang/Colophon",
          remoteProject: "",
          linear: {
            projectIds: ["lin-colophon"],
            projectSlugs: ["colophon"],
            projectNames: ["Colophon"],
            teamKeys: [],
            labels: ["colophon"],
          },
        },
      ],
    });
    const cfg = loadConfig(tmpDir, {});
    cfg.edge = { baseUrl: "https://edge.example.com", runnerSecret: "sec" };

    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ url: String(url), body });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const launches = [];
    const launcher = {
      async launchNew(args) {
        launches.push(args);
        return { ok: true, conversationId: "conv-col-1", logFile: "/tmp/col.log" };
      },
    };

    const runner = new EdgeRunner({
      config: cfg,
      launcher,
      fetchImpl,
      provisionProjectFn: async ({ projectName, githubRepo }) => ({
        name: projectName,
        id: "remote-colophon-uuid",
        githubRepo,
        status: "created",
      }),
      logger: { log() {}, info() {}, warn() {}, error() {} },
    });

    await runner._handleLinearDispatchJob(
      "job-col-1",
      "sess-col-1",
      {
        event: { action: "created", promptBody: "Refine typography notes" },
        issueContext: {
          id: "iss-col-1",
          identifier: "YHU-7",
          title: "Refine typography notes",
          project: { id: "lin-colophon", name: "Colophon", slugId: "colophon" },
        },
      },
      null
    );

    assert.equal(launches.length, 1);
    assert.equal(launches[0].remoteProject, "remote-colophon-uuid");
    const persisted = JSON.parse(fs.readFileSync(cfg.paths.projectsFile, "utf8"));
    assert.equal(persisted.projects[0].remoteProject, "remote-colophon-uuid");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("EventDispatcher elicits GitHub App installation URL instead of misrouting when repository is missing in GitHub picker", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-autoprovision-elicit-"));
  try {
    writeProjectsConfig(tmpDir, {
      defaultRemoteProject: "remote-yubai-default",
      defaultMode: "accept-edits",
      projects: [
        {
          key: "yubai",
          name: "yubai",
          githubRepo: "ReyYang/yubai",
          remoteProject: "remote-yubai-default",
          linear: { projectIds: ["lin-yubai"], projectSlugs: [], projectNames: ["yubai"], teamKeys: [], labels: [] },
        },
      ],
    });
    const cfg = loadConfig(tmpDir, {});
    const activities = [];
    const launches = [];

    const dispatcher = new EventDispatcher({
      config: cfg,
      linearClient: {
        async getIssueContext(id) {
          return {
            id,
            identifier: "YHU-99",
            title: "Init PrivateProj",
            project: { id: "lin-priv", name: "PrivateProj", slugId: "priv" },
            labels: { nodes: [] },
          };
        },
        async createAgentActivity(payload) {
          activities.push(payload);
          return { success: true };
        },
        async updateAgentSession() {
          return { success: true };
        },
      },
      sessionStore: new SessionStore(path.join(tmpDir, "sessions.json")),
      launcher: {
        async launchNew(args) {
          launches.push(args);
          return { ok: true, conversationId: "unused" };
        },
      },
      provisionProjectFn: async () => {
        throw new Error("Could not select GitHub repo 'ReyYang/PrivateProj' in Connections picker");
      },
      logger: { log() {}, warn() {}, error() {} },
    });

    await dispatcher.enqueue({
      type: "AgentSessionEvent",
      action: "created",
      agentSessionId: "ase-priv-1",
      issue: { id: "iss-priv-1", identifier: "YHU-99", title: "Init PrivateProj" },
    });

    assert.equal(launches.length, 0);
    const elicit = activities.find((a) => a.content.type === "elicitation");
    assert.ok(elicit);
    assert.match(elicit.content.body, /ReyYang\/PrivateProj/);
    assert.match(elicit.content.body, /https:\/\/github\.com\/settings\/installations/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ensureProjectProvisioned skips cleanly when issue has no Linear project", async () => {
  let called = false;
  const res = await ensureProjectProvisioned({
    issueContext: { identifier: "YHU-10", title: "No project", project: null },
    projectsConfig: {
      defaultRemoteProject: "remote-yubai-default",
      projects: [{ key: "yubai", githubRepo: "ReyYang/yubai", remoteProject: "remote-yubai-default", linear: { projectIds: [], projectSlugs: [], projectNames: ["yubai"], teamKeys: [], labels: [] } }],
    },
    config: {},
    provisionFn: async () => {
      called = true;
      return { id: "should-not-run" };
    },
  });
  assert.equal(called, false);
  assert.equal(res.status, "skip");
});

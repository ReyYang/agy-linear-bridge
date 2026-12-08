#!/usr/bin/env node
/**
 * Real-runtime pre-deploy / post-deploy smoke gate for agy-linear-bridge.
 *
 * Verifies real boundaries that unit-test mocks cannot cover:
 *   1. Live Cloudflare Edge `/health` (tokens + cloud/mac runner online)
 *   2. Real local Mac `agy -p --output-format stream-json` via `executeLocalCli`
 *      (init conversationId, live tool step streaming, lossless result)
 *   3. Real local LLM router (`routeWithLlmAgent`) with default active model
 *   4. Optional `--remote-host <ssh-host>` cloud Runner probes (signed-in ready,
 *      isolated empty-HOME unauthenticated rejection, default router model, systemd active)
 *
 * Strictly non-destructive: runs in a temporary directory cleaned up in `finally`
 * and never mutates Linear issues or production repositories.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseDotEnv } from "../src/config.mjs";
import { executeLocalCli } from "../src/local-executor.mjs";
import { routeWithLlmAgent } from "../src/router.mjs";

const execFileAsync = promisify(execFile);

function parseArgs(argv) {
  const out = {
    edgeUrl: "",
    remoteHost: "",
    agyBin: "",
    skipEdge: false,
    skipLocal: false,
    skipRouter: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--edge-url" && argv[i + 1]) {
      out.edgeUrl = argv[++i].trim();
    } else if (a === "--remote-host" && argv[i + 1]) {
      out.remoteHost = argv[++i].trim();
    } else if (a === "--agy-bin" && argv[i + 1]) {
      out.agyBin = argv[++i].trim();
    } else if (a === "--skip-edge") {
      out.skipEdge = true;
    } else if (a === "--skip-local") {
      out.skipLocal = true;
    } else if (a === "--skip-router") {
      out.skipRouter = true;
    }
  }
  return out;
}

function resolveDefaultConfig() {
  const cwd = process.cwd();
  const candidates = [path.join(cwd, ".env.mac"), path.join(cwd, ".env")];
  const merged = {};
  for (const file of candidates) {
    if (fs.existsSync(file)) {
      Object.assign(merged, parseDotEnv(fs.readFileSync(file, "utf8")));
    }
  }
  return {
    edgeUrl: (merged.EDGE_BASE_URL || merged.PUBLIC_BASE_URL || "").replace(/\/+$/, ""),
    agyBin: merged.AGY_BIN || "agy",
    disableG1Credits: String(merged.AGY_DISABLE_G1_CREDITS || "").toLowerCase() === "true",
  };
}

async function runCheck(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    const sec = ((Date.now() - t0) / 1000).toFixed(2);
    console.log(`PASS  [${sec}s] ${name}${detail ? ` — ${detail}` : ""}`);
    return { name, ok: true, sec, detail };
  } catch (err) {
    const sec = ((Date.now() - t0) / 1000).toFixed(2);
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`FAIL  [${sec}s] ${name} — ${msg}`);
    return { name, ok: false, sec, error: msg };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const defaults = resolveDefaultConfig();
  const edgeUrl = (args.edgeUrl || defaults.edgeUrl).replace(/\/+$/, "");
  const agyBin = args.agyBin || defaults.agyBin || "agy";
  const results = [];

  if (!args.skipEdge && edgeUrl) {
    results.push(
      await runCheck(`Edge /health (${edgeUrl})`, async () => {
        const res = await fetch(`${edgeUrl}/health`, {
          signal: AbortSignal.timeout(10_000),
        });
        assert.equal(res.status, 200, `Expected HTTP 200, got ${res.status}`);
        const data = await res.json();
        assert.equal(data.ok, true, "Edge health ok !== true");
        assert.equal(data.apps?.cloud?.hasToken, true, "cloud OAuth token missing");
        assert.equal(data.apps?.mac?.hasToken, true, "mac OAuth token missing");
        assert.equal(data.apps?.cloud?.runnerOnline, true, "cloud runner offline");
        assert.equal(data.apps?.mac?.runnerOnline, true, "mac runner offline");
        return `cloud=online mac=online sessions=${data.sessionsCount} pending=${data.pendingJobsCount}`;
      })
    );
  }

  if (!args.skipLocal) {
    results.push(
      await runCheck("Local Mac executeLocalCli (real agy -p stream-json)", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-smoke-local-"));
        fs.writeFileSync(path.join(tmpDir, "probe.txt"), "hello-smoke\n", "utf8");
        try {
          const streamedActions = [];
          let earlyConvId = null;
          const res = await executeLocalCli({
            project: { key: "smoke", localCwd: tmpDir, localTimeoutSec: 90 },
            projectsConfig: { allowedLocalRoots: [tmpDir], deniedPathPatterns: [] },
            prompt:
              "Use list_dir or run_command to check the files in the current directory, then reply with exactly: SMOKE_LOCAL_OK",
            mode: "accept-edits",
            model: "gemini-4-carbon-low",
            config: { launcher: { agyBin, disableG1Credits: defaults.disableG1Credits } },
            onConversationId: (id) => {
              earlyConvId = id;
            },
            onProgressActivity: (act) => {
              streamedActions.push(act);
              return { success: true };
            },
            progressThrottleMs: 0,
          });
          assert.ok(res.conversationId || earlyConvId, "Missing conversationId from stream-json");
          assert.match(res.response, /SMOKE_LOCAL_OK/, `Unexpected response: ${res.response.slice(0, 120)}`);
          return `conv=${res.conversationId} actions=${streamedActions.length}`;
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      })
    );
  }

  if (!args.skipRouter) {
    results.push(
      await runCheck("Local Mac routeWithLlmAgent (default router model)", async () => {
        const decision = await routeWithLlmAgent({
          issueContext: {
            identifier: "SMOKE-1",
            title: "Fix iOS SwiftUI sheet animation in yubai",
            description: "Need to tweak SwiftUI bottom sheet height",
          },
          projectsConfig: {
            projects: [
              {
                key: "yubai",
                name: "yubai",
                description: "iOS SwiftUI personal app",
                remoteProject: "smoke-yubai-remote",
                linear: { teamKeys: [], projectNames: ["yubai"], labels: [] },
              },
              {
                key: "colophon",
                name: "Colophon",
                description: "Publishing CLI tool",
                remoteProject: "smoke-colophon-remote",
                linear: { teamKeys: [], projectNames: ["Colophon"], labels: [] },
              },
            ],
          },
          agyBin,
          disableG1Credits: defaults.disableG1Credits,
        });
        assert.equal(decision.action, "dispatch", `Expected dispatch, got ${JSON.stringify(decision)}`);
        assert.equal(decision.project?.key, "yubai");
        return `action=${decision.action} project=${decision.project?.key}`;
      })
    );
  }

  if (args.remoteHost) {
    results.push(
      await runCheck(`Remote ${args.remoteHost}: systemd + signed-in & unauth PTY probes`, async () => {
        const pyScript = [
          "import os, sys, time, tempfile, shutil, json",
          "sys.path.insert(0, '/home/agy-runner/agy-linear-bridge/scripts')",
          "import launch_remote_agent as lra",
          "res = {}",
          "# 1) Signed-in readiness probe (no prompt sent, immediate clean exit)",
          "t0 = time.monotonic()",
          "sess = lra.PtySession(['/home/agy-runner/.local/bin/agy', '--remote-agent', '--project', 'yubai'], cwd='/home/agy-runner')",
          "try:",
          "  deadline = time.monotonic() + 25",
          "  ready = False",
          "  while time.monotonic() < deadline:",
          "    sess.read_available(0.25)",
          "    txt = sess.screen_text()",
          "    if lra.PROMPT_READY_RE.search(txt) and 'not signed in' not in txt.lower():",
          "      ready = True; break",
          "  res['signedInReady'] = ready",
          "  res['signedInSec'] = round(time.monotonic() - t0, 2)",
          "  res['hasNotSignedInResidue'] = ('not signed in' in sess.screen_text().lower())",
          "finally:",
          "  sess.close()",
          "# 2) Unauthenticated isolated HOME probe",
          "tmp_home = tempfile.mkdtemp(prefix='agy-unauth-smoke-')",
          "try:",
          "  env = dict(os.environ, HOME=tmp_home, XDG_CONFIG_HOME=tmp_home, XDG_DATA_HOME=tmp_home)",
          "  s2 = lra.PtySession(['/home/agy-runner/.local/bin/agy', '--remote-agent', '--project', 'yubai'], cwd=tmp_home, env=env)",
          "  try:",
          "    d2 = time.monotonic() + 15",
          "    auth_state = 'none'",
          "    while time.monotonic() < d2:",
          "      s2.read_available(0.25)",
          "      st = lra.classify_auth_screen(s2.screen_text(), '')",
          "      if st == 'login_menu':",
          "        auth_state = st; break",
          "    res['unauthDetected'] = (auth_state == 'login_menu')",
          "  finally:",
          "    s2.close()",
          "finally:",
          "  shutil.rmtree(tmp_home, ignore_errors=True)",
          "print(json.dumps(res))",
        ].join("\n");

        const cmd = [
          "sudo systemctl is-active agy-linear-runner.service",
          `sudo -u agy-runner python3 - <<'PY'\n${pyScript}\nPY`,
        ].join(" && ");

        const { stdout } = await execFileAsync("ssh", [
          "-o",
          "ConnectTimeout=10",
          args.remoteHost,
          cmd,
        ], { timeout: 90_000 });
        const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
        assert.equal(lines[0].trim(), "active", `Expected systemd active, got ${lines[0]}`);
        const data = JSON.parse(lines[lines.length - 1]);
        assert.equal(data.signedInReady, true, `Signed-in PTY not ready: ${JSON.stringify(data)}`);
        assert.equal(data.hasNotSignedInResidue, false, "Stale not-signed-in residue detected");
        assert.equal(data.unauthDetected, true, "Isolated unauth HOME was not detected");
        return `systemd=active ready=${data.signedInSec}s unauth=detected`;
      })
    );
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSmoke summary: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

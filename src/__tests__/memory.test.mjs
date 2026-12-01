import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildDispatchPrompt, buildGitHubFeedbackPrompt } from "../launcher.mjs";
import { HindsightMemoryClient, resolveMemoryBank, sanitizeBankId } from "../memory.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const TEMPLATE_PATH = path.join(REPO_ROOT, "templates", "remote-env-setup.sh");
const SYNC_SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "sync_remote_env_setup.py");
const PROVISION_SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "provision_remote_projects.py");

test("resolveMemoryBank resolves explicit override, githubRepo slug, and rejects hex slugIds & local fallbacks", () => {
  assert.equal(sanitizeBankId("  AnilPixel/Uqori  "), "anilpixel-uqori");
  assert.equal(resolveMemoryBank({ key: "uqori", githubRepo: "anilpixel/Uqori" }), "uqori");
  assert.equal(
    resolveMemoryBank({ key: "spec-flow", githubRepo: "gonovus-ai/spec-flow", memoryBank: "custom-bank" }),
    "custom-bank"
  );
  assert.equal(resolveMemoryBank({ key: "jianghu" }), "jianghu");
  assert.equal(resolveMemoryBank({ key: "default" }), "");
  assert.equal(resolveMemoryBank({ key: "local-mac" }), "");
  assert.equal(resolveMemoryBank({ key: "979c484ec393" }), "");
  assert.equal(resolveMemoryBank({ key: "3fecd8085d88", memoryBank: null }), "");
});

test("HindsightMemoryClient prefetches global + project models & recall in parallel, caps maxChars, and handles 404/timeout fail-soft", async () => {
  const requests = [];
  const mockFetch = async (url, init = {}) => {
    const u = new URL(String(url));
    requests.push({ method: init.method || "GET", pathname: u.pathname, body: init.body });

    if (u.pathname === "/v1/default/banks/global/mental-models") {
      return Response.json({
        items: [{ id: "global-preferences", name: "Global Preferences", content: null, is_stale: false }],
      });
    }
    if (u.pathname === "/v1/default/banks/global/mental-models/global-preferences") {
      return Response.json({
        id: "global-preferences",
        name: "Global Preferences",
        content: "Keep one unified CLI kit. Give crisp opinionated recommendations.",
        is_stale: false,
      });
    }
    if (u.pathname === "/v1/default/banks/jianghu/mental-models") {
      return Response.json({
        items: [
          { id: "active-context", name: "Active Context", content: null, is_stale: true },
          { id: "00-mandatory-rules", name: "Mandatory Rules", content: null, is_stale: false },
          { id: "team-conventions", name: "Team Conventions", content: null, is_stale: false },
        ],
      });
    }
    if (u.pathname === "/v1/default/banks/jianghu/mental-models/00-mandatory-rules") {
      return Response.json({
        id: "00-mandatory-rules",
        name: "Mandatory Rules",
        content: "PR -> CI green -> resolve reviews before notifying.",
      });
    }
    if (u.pathname === "/v1/default/banks/jianghu/mental-models/team-conventions") {
      return Response.json({
        id: "team-conventions",
        name: "Team Conventions",
        content: "A".repeat(2500),
      });
    }
    if (u.pathname === "/v1/default/banks/jianghu/mental-models/active-context") {
      return Response.json({
        id: "active-context",
        name: "Active Context",
        content: "B".repeat(2500),
        is_stale: true,
      });
    }
    if (u.pathname === "/v1/default/banks/jianghu/memories/recall") {
      return Response.json({
        results: [
          { text: "Combat VFX must reuse pooled nodes", context: "decision" },
          { text: "Combat VFX must reuse pooled nodes", context: "decision" },
          { text: "Market UI jitter fixed by integer snap", context: "bugfix" },
        ],
      });
    }
    if (u.pathname.startsWith("/v1/default/banks/new-proj/")) {
      return new Response("not found", { status: 404 });
    }
    return new Response("unexpected", { status: 500 });
  };

  const client = new HindsightMemoryClient({
    config: {
      hindsight: {
        enabled: true,
        apiUrl: "https://hindsight.example.com",
        apiKey: "hs-secret-key",
        timeoutMs: 2000,
        maxChars: 6000,
      },
    },
    fetchImpl: mockFetch,
    logger: { warn() {} },
    env: {},
  });

  // 1) Initialized project bank: ordered models, stale tag, deduped recall, bounded size
  const ctx = await client.prefetchContext({ bank: "jianghu", query: "PER-1200 market UI" });
  assert.ok(ctx);
  assert.equal(ctx.bank, "jianghu");
  assert.equal(ctx.projectInitialized, true);
  assert.ok(ctx.markdown.length <= 6000, `expected <= 6000 chars, got ${ctx.markdown.length}`);
  const mandatoryIdx = ctx.markdown.indexOf("### Mandatory Rules");
  const convIdx = ctx.markdown.indexOf("### Team Conventions");
  const activeIdx = ctx.markdown.indexOf("### Active Context [stale]");
  assert.ok(mandatoryIdx > 0 && convIdx > mandatoryIdx && activeIdx > convIdx);
  // Deduplicated recall bullet appears only once
  assert.equal(ctx.markdown.split("Combat VFX must reuse pooled nodes").length - 1, 1);
  assert.ok(ctx.markdown.includes("[bugfix] Market UI jitter fixed by integer snap"));

  // 2) Uninitialized (404) project bank still returns global preferences with projectInitialized: false
  const ctx404 = await client.prefetchContext({ bank: "new-proj", query: "init task" });
  assert.ok(ctx404);
  assert.equal(ctx404.bank, "new-proj");
  assert.equal(ctx404.projectInitialized, false);
  assert.ok(ctx404.markdown.includes("Keep one unified CLI kit"));
  assert.ok(ctx404.markdown.includes("not initialized yet"));

  // 3) Timeout / network failure returns null without throwing
  const slowClient = new HindsightMemoryClient({
    config: {
      hindsight: {
        enabled: true,
        apiUrl: "https://hindsight.example.com",
        apiKey: "hs-secret-key",
        timeoutMs: 500,
      },
    },
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal.reason || new Error("aborted")));
      }),
    logger: { warn() {} },
    env: {},
  });
  const timedOut = await slowClient.prefetchContext({ bank: "jianghu", query: "slow", timeoutMs: 500 });
  assert.equal(timedOut, null);

  // 4) client.env fallback loads credentials cleanly; missing config.hindsight stays disabled
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hs-env-"));
  try {
    const clientEnvPath = path.join(tmpDir, "client.env");
    fs.writeFileSync(
      clientEnvPath,
      "HINDSIGHT_API_URL='https://hindsight.example.com/'\nHINDSIGHT_API_KEY='from-file-key'\n",
      "utf8"
    );
    const fileClient = new HindsightMemoryClient({
      config: { hindsight: { enabled: true, clientEnvFile: clientEnvPath } },
      fetchImpl: mockFetch,
      logger: { warn() {} },
      env: {},
    });
    const ctxFromFile = await fileClient.prefetchContext({ bank: "", query: "" });
    assert.ok(ctxFromFile);
    assert.equal(ctxFromFile.bank, "global");
    assert.ok(ctxFromFile.markdown.includes("Keep one unified CLI kit"));

    const disabledByDefaultClient = new HindsightMemoryClient({
      config: {},
      fetchImpl: mockFetch,
      logger: { warn() {} },
      env: {},
    });
    assert.equal(await disabledByDefaultClient.prefetchContext({ bank: "jianghu", query: "q" }), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildDispatchPrompt and buildGitHubFeedbackPrompt inject memory_context dedupe & retain reminders", () => {
  const withPrefetch = buildDispatchPrompt({
    issueContext: { identifier: "PER-1200", title: "Fix market UI" },
    project: { key: "jianghu", name: "Jianghu" },
    memoryBank: "jianghu",
    memoryContext: {
      bank: "jianghu",
      projectInitialized: true,
      markdown: "## Global Preferences\nBe concise.",
    },
  });
  assert.ok(
    withPrefetch.includes('<memory_context bank="jianghu" prefetched="true" project_initialized="true">')
  );
  assert.ok(withPrefetch.includes("do NOT re-run `hindsight-mem context` on Turn 1"));
  assert.ok(withPrefetch.includes("--bank jianghu --doc-id wip-PER-1200"));

  const withoutPrefetch = buildDispatchPrompt({
    issueContext: { identifier: "PER-1201", title: "Cold start fallback" },
    project: { key: "jianghu", name: "Jianghu" },
    memoryBank: "jianghu",
    memoryContext: null,
  });
  assert.ok(!withoutPrefetch.includes("<memory_context"));
  assert.ok(
    withoutPrefetch.includes('hindsight-mem context "<task keywords>" --bank jianghu --format compact --budget low --max-tokens 1500 --fail-soft')
  );

  const ghPrompt = buildGitHubFeedbackPrompt({
    issueIdentifier: "PER-1200",
    branchName: "antigravity/per-1200",
    memoryBank: "jianghu",
    feedback: { kind: "ci_failure", repo: "anilpixel/jianghu", name: "tests", conclusion: "failure" },
  });
  assert.ok(ghPrompt.includes("hindsight-mem retain --bank jianghu --doc-id wip-PER-1200"));
});

test("templates/remote-env-setup.sh and scripts/sync_remote_env_setup.py enforce #12 hardening contracts", () => {
  const tpl = fs.readFileSync(TEMPLATE_PATH, "utf8");
  execFileSync("bash", ["-n", TEMPLATE_PATH]);
  assert.ok(tpl.includes('KIT_ID="148doZXf-0vKsyb_J5iVc0Fu5VOycsiVn"'));
  assert.ok(tpl.includes('if [ ! -f "$BOOTSTRAP" ]'));
  assert.ok(tpl.includes('if [ -f "$BOOTSTRAP" ]; then'));
  assert.ok(tpl.includes("trap 'rm -f \"${_tmp:-}\"' EXIT"));
  assert.ok(tpl.includes('rm -f "$_tmp"'));
  assert.ok(tpl.includes("for _i in 1 2; do"));
  assert.ok(tpl.includes('download "$KIT_ID" --out "$_tmp" >/dev/null'));
  assert.ok(tpl.includes("umask 022"));
  assert.ok(tpl.includes(".kit-sync-state.json"));
  assert.ok(!tpl.includes("gdrive readonly info"), "env-setup.sh must not add extra Drive API calls at boot");

  const py = [
    "import importlib.util, json, sys, tempfile",
    "from pathlib import Path",
    "spec = importlib.util.spec_from_file_location('s', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "tpl_bytes = Path(sys.argv[2]).read_bytes()",
    "tpl_sha = mod.sha256_bytes(tpl_bytes)",
    "p_sf = mod.build_apply_prompt('spec-flow', tpl_bytes, tpl_sha, 'DONE_SYNC_1')",
    "p_jh = mod.build_apply_prompt('jianghu', tpl_bytes, tpl_sha, 'DONE_SYNC_2')",
    "parsed = mod.extract_json_block('noise\\nSYNC_JSON_BEGIN\\n{\"action\":\\n  \"updated\", \"smoke_ok\": true}\\nSYNC_JSON_END\\nNote: output was between SYNC_JSON_BEGIN and SYNC_JSON_END.\\nDONE_SYNC_1')",
    "ok_apply_good = mod.evaluate_sync_ok(mode='apply', parsed={'action': 'updated', 'env_setup_sha256': tpl_sha, 'run1_rc': 0, 'run2_rc': 0, 'smoke_ok': True}, template_sha256=tpl_sha, marker_seen=True, error_message=None)",
    "ok_apply_bad_sha = mod.evaluate_sync_ok(mode='apply', parsed={'action': 'updated', 'env_setup_sha256': 'deadbeef', 'run1_rc': 0, 'run2_rc': 0, 'smoke_ok': True}, template_sha256=tpl_sha, marker_seen=True, error_message=None)",
    "ok_apply_bad_rc = mod.evaluate_sync_ok(mode='apply', parsed={'action': 'updated', 'env_setup_sha256': tpl_sha, 'run1_rc': 0, 'run2_rc': 1, 'smoke_ok': True}, template_sha256=tpl_sha, marker_seen=True, error_message=None)",
    "ok_apply_skipped = mod.evaluate_sync_ok(mode='apply', parsed={'action': 'skipped', 'env_setup_sha256': tpl_sha, 'smoke_ok': True}, template_sha256=tpl_sha, marker_seen=True, error_message=None)",
    "ok_apply_idle_fallback = mod.evaluate_sync_ok(mode='apply', parsed={'action': 'updated', 'env_setup_sha256': tpl_sha, 'run1_rc': 0, 'run2_rc': 0, 'smoke_ok': True}, template_sha256=tpl_sha, marker_seen=False, idle_completed=True, error_message=None)",
    "ok_apply_neither_marker_nor_idle = mod.evaluate_sync_ok(mode='apply', parsed={'action': 'updated', 'env_setup_sha256': tpl_sha, 'run1_rc': 0, 'run2_rc': 0, 'smoke_ok': True}, template_sha256=tpl_sha, marker_seen=False, idle_completed=False, error_message=None)",
    "marker_wrap_hit = mod.detect_marker('DONE_SYNC_02C06082', 'some output', 'DONE_SYNC_\\n02C06082')",
    "marker_prompt_miss = mod.detect_marker('DONE_SYNC_02C06082', p_sf, mod.build_apply_prompt('food-deck', tpl_bytes, tpl_sha, 'DONE_SYNC_02C06082'))",
    "default_effort = mod.parse_args(['--apply']).effort",
    "extra_args_low = mod.build_agy_extra_args('proj-1', 'low')",
    "extra_args_empty = mod.build_agy_extra_args('proj-1', '')",
    "with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False) as tf:",
    "  json.dump({'projects': [{'key': 'a', 'remoteProject': 'u1'}, {'key': 'b', 'execution': 'local', 'remoteProject': 'u2'}, {'key': 'c', 'remoteProject': 'u3'}]}, tf)",
    "  tf_path = tf.name",
    "targets = mod.load_target_projects(tf_path, only=['a','b','c'], skip=['c'])",
    "Path(tf_path).unlink(missing_ok=True)",
    "print(json.dumps({'sf_has_specflow': 'specflow --version' in p_sf, 'jh_forbids_specflow': 'Do NOT run `specflow`' in p_jh, 'parsed': parsed, 'target_keys': [t['key'] for t in targets], 'ok_apply_good': ok_apply_good, 'ok_apply_bad_sha': ok_apply_bad_sha, 'ok_apply_bad_rc': ok_apply_bad_rc, 'ok_apply_skipped': ok_apply_skipped, 'ok_apply_idle_fallback': ok_apply_idle_fallback, 'ok_apply_neither_marker_nor_idle': ok_apply_neither_marker_nor_idle, 'marker_wrap_hit': marker_wrap_hit, 'marker_prompt_miss': marker_prompt_miss, 'default_effort': default_effort, 'extra_args_low': extra_args_low, 'extra_args_empty': extra_args_empty, 'has_not_found_guard': hasattr(mod, 'CLOUD_PROJECT_NOT_FOUND_RE') and hasattr(mod, 'CLOUD_FATAL_RE')}))",
  ].join("\n");
  const out = JSON.parse(execFileSync("python3", ["-c", py, SYNC_SCRIPT_PATH, TEMPLATE_PATH], { encoding: "utf8" }));
  assert.equal(out.sf_has_specflow, true);
  assert.equal(out.jh_forbids_specflow, true);
  assert.deepEqual(out.parsed, { action: "updated", smoke_ok: true });
  assert.deepEqual(out.target_keys, ["a"]);
  assert.equal(out.ok_apply_good, true);
  assert.equal(out.ok_apply_bad_sha, false);
  assert.equal(out.ok_apply_bad_rc, false);
  assert.equal(out.ok_apply_skipped, true);
  assert.equal(out.ok_apply_idle_fallback, true);
  assert.equal(out.ok_apply_neither_marker_nor_idle, false);
  assert.equal(out.marker_wrap_hit, true);
  assert.equal(out.marker_prompt_miss, false);
  assert.equal(out.default_effort, "low");
  assert.deepEqual(out.extra_args_low, ["--project", "proj-1", "--mode", "auto", "--effort", "low"]);
  assert.deepEqual(out.extra_args_empty, ["--project", "proj-1", "--mode", "auto"]);
  assert.equal(out.has_not_found_guard, true);

  const pyProv = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('p', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "res = {",
    "  'exact': mod.find_repo_line(['> [ ] anilpixel/viblab-dash'], 'anilpixel/viblab-dash'),",
    "  'punct_bound': mod.find_repo_line(['> [ ] anilpixel/viblab-dash│'], 'anilpixel/viblab-dash'),",
    "  'residue_fallback': mod.find_repo_line(['> [ ] anilpixel/acnh-hanzi-ipadc Cancel'], 'anilpixel/acnh-hanzi-ipad'),",
    "  'reject_suffix_repo': mod.find_repo_line(['> [ ] anilpixel/treasure-grid-v2'], 'anilpixel/treasure-grid'),",
    "  'reject_concat_repo': mod.find_repo_line(['> [ ] anilpixel/foobar'], 'anilpixel/foo'),",
    "}",
    "print(json.dumps(res))",
  ].join("\n");
  const provOut = JSON.parse(
    execFileSync("python3", ["-c", pyProv, PROVISION_SCRIPT_PATH], { encoding: "utf8" })
  );
  assert.equal(provOut.exact, "> [ ] anilpixel/viblab-dash");
  assert.equal(provOut.punct_bound, "> [ ] anilpixel/viblab-dash│");
  assert.equal(provOut.residue_fallback, "> [ ] anilpixel/acnh-hanzi-ipadc Cancel");
  assert.equal(provOut.reject_suffix_repo, null);
  assert.equal(provOut.reject_concat_repo, null);
});

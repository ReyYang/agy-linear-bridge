#!/usr/bin/env python3
"""Audit, idempotently apply, and cold-boot verify `/home/antigravity/env-setup.sh` across Remote Projects."""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from launch_remote_agent import (
    ACE_UVM_RE,
    CLOUD_FATAL_RE,
    CLOUD_PROJECT_NOT_FOUND_RE,
    CONVERSATION_FLAG_RE,
    SEND_MSG_RE,
    strip_ansi,
)
from provision_remote_projects import (
    PtySession,
    install_termination_handlers,
    read_log_safe,
)
from watch_remote_agent import extract_snapshot

KIT_FILE_ID = "148doZXf-0vKsyb_J5iVc0Fu5VOycsiVn"
JSON_BEGIN_TAG = "SYNC_JSON_BEGIN"
JSON_END_TAG = "SYNC_JSON_END"


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def load_target_projects(
    projects_file: str | Path,
    only: list[str] | None = None,
    skip: list[str] | None = None,
) -> list[dict]:
    """Load remote-capable projects from config/projects.json filtered by --only / --skip."""
    raw = json.loads(Path(projects_file).read_text(encoding="utf-8"))
    default_exec = str(raw.get("defaultExecution") or "remote").strip().lower()
    only_set = {k.strip().lower() for k in (only or []) if k.strip()}
    skip_set = {k.strip().lower() for k in (skip or []) if k.strip()}

    targets: list[dict] = []
    for proj in raw.get("projects") or []:
        if not isinstance(proj, dict):
            continue
        key = str(proj.get("key") or "").strip()
        if not key:
            continue
        key_l = key.lower()
        if only_set and key_l not in only_set:
            continue
        if key_l in skip_set:
            continue
        execution = str(proj.get("execution") or default_exec or "remote").strip().lower()
        remote_project = str(proj.get("remoteProject") or "").strip()
        if execution == "local" or not remote_project:
            continue
        targets.append(
            {
                "key": key,
                "name": str(proj.get("name") or key).strip(),
                "githubRepo": str(proj.get("githubRepo") or "").strip(),
                "remoteProject": remote_project,
            }
        )
    return targets


def _split_marker_hint(marker: str) -> str:
    half = max(1, len(marker) // 2)
    return f"`{marker[:half]}` concatenated with `{marker[half:]}`"


def build_audit_prompt(project_key: str, expected_sha256: str, marker: str) -> str:
    return (
        "Strictly READ-ONLY audit (do NOT create, edit, or delete any file; NEVER print any secret/token/API key values).\n"
        f"Project key: `{project_key}`. Expected env-setup.sh sha256: `{expected_sha256}`.\n"
        "Run ONE shell command using `python3` to collect:\n"
        "- `env_setup_exists`, `env_setup_bytes`, `env_setup_sha256`, `env_setup_matches` (compare sha256 against expected)\n"
        "- `env_setup_exit` (contents of `/home/antigravity/env-setup.exit` stripped, or null)\n"
        "- `hindsight_mem_path` (`shutil.which('hindsight-mem')`), `linear_path` (`shutil.which('linear')`)\n"
        "- `gdrive_kit_ok` (bool: `/opt/antigravity/bin/gdrive readonly info "
        f"{KIT_FILE_ID}` exits 0)\n"
        "- `gemini_md_sha256` (sha256 of `/home/antigravity/.gemini/GEMINI.md` or null)\n"
        "- `skills` (sorted directory names under `/home/antigravity/.gemini/skills`)\n"
        "- `kit_sync_state` (parsed `/home/antigravity/.gemini/.kit-sync-state.json` if present, else null)\n"
        f"Print the JSON object on a single line between `{JSON_BEGIN_TAG}` and `{JSON_END_TAG}`.\n"
        f"On the final line output {_split_marker_hint(marker)} with no quotes or backticks."
    )


def build_apply_prompt(
    project_key: str,
    template_bytes: bytes,
    template_sha256: str,
    marker: str,
) -> str:
    b64 = base64.b64encode(template_bytes).decode("ascii")
    specflow_check = (
        "Also verify `specflow --version` exits 0 and include `specflow_version` in JSON."
        if project_key == "spec-flow"
        else "Do NOT run `specflow` or `nvm install 24` on this project."
    )
    return (
        "Idempotent project-scoped `/home/antigravity/env-setup.sh` sync (do NOT modify any git repo files; NEVER print any secret/token/API key values).\n"
        f"Target project key: `{project_key}`.\n"
        f"Target sha256: `{template_sha256}`.\n"
        f"Target base64 content: `{b64}`\n\n"
        "Execute these exact steps in bash:\n"
        "1. Compute current `sha256sum /home/antigravity/env-setup.sh` (if present). "
        "If missing or different from target sha256, decode the base64 above into `/home/antigravity/env-setup.sh`, `chmod 755 /home/antigravity/env-setup.sh`, and verify its sha256 equals target sha256.\n"
        "2. If `/home/antigravity/env-setup.sh` was updated OR `which hindsight-mem` fails OR `/home/antigravity/env-setup.exit` is not `0`, run `bash /home/antigravity/env-setup.sh` TWICE in a row and verify BOTH runs exit `0`.\n"
        "3. Run the smoke check: `which hindsight-mem && hindsight-mem --help >/dev/null && which linear`. "
        f"{specflow_check}\n"
        "4. Output ONE compact JSON object between "
        f"`{JSON_BEGIN_TAG}` and `{JSON_END_TAG}` with keys: "
        "`action` (`skipped`|`updated`), `env_setup_sha256`, `run1_rc`, `run2_rc`, `hindsight_mem_path`, `linear_path`, `smoke_ok` (bool)"
        + (", `specflow_version`" if project_key == "spec-flow" else "")
        + ".\n"
        f"On the final line output {_split_marker_hint(marker)} with no quotes or backticks."
    )


def build_verify_fresh_prompt(
    project_key: str,
    expected_sha256: str,
    marker: str,
) -> str:
    specflow_note = (
        "Also verify `specflow --version` exits 0 (`specflow_version`)."
        if project_key == "spec-flow"
        else "Do NOT run `specflow` or `nvm install 24`."
    )
    return (
        "Strictly READ-ONLY cold-boot verification (do NOT create, edit, or delete any file; NEVER print any secret/token/API key values).\n"
        f"Project key: `{project_key}`. Expected env-setup.sh sha256: `{expected_sha256}`.\n"
        "Run ONE read-only check verifying:\n"
        "- `env_setup_sha256` matches expected (`env_setup_matches`: bool)\n"
        "- `env_setup_exit` equals `0` (`env_setup_exit_ok`: bool)\n"
        "- `which hindsight-mem` & `hindsight-mem which-bank` exit 0 (`hindsight_mem_path`, `detected_bank`)\n"
        "- `which linear` exits 0 (`linear_path`)\n"
        "- `gemini_md_sha256`, `skills_count`, `smoke_ok` (bool)\n"
        f"- {specflow_note}\n"
        f"Print ONE compact JSON object between `{JSON_BEGIN_TAG}` and `{JSON_END_TAG}`.\n"
        f"On the final line output {_split_marker_hint(marker)} with no quotes or backticks."
    )


def extract_json_block(
    screen_text: str,
    begin_tag: str = JSON_BEGIN_TAG,
    end_tag: str = JSON_END_TAG,
) -> dict | None:
    """Extract the latest valid JSON object between begin_tag and end_tag, tolerating TUI wraps."""
    pattern = re.compile(
        rf"{re.escape(begin_tag)}\s*([\s\S]*?)\s*{re.escape(end_tag)}",
        re.MULTILINE,
    )
    matches = pattern.findall(screen_text or "")
    for raw_match in reversed(matches):
        raw = raw_match.strip()
        raw = re.sub(r"^```(?:json)?\s*", "", raw)
        raw = re.sub(r"\s*```$", "", raw)
        for candidate in (
            raw,
            re.sub(r"\r?\n\s*", "", raw),
            re.sub(r"\r?\n", " ", raw),
        ):
            start = candidate.find("{")
            end = candidate.rfind("}")
            if start == -1 or end == -1 or end <= start:
                continue
            snippet = candidate[start : end + 1]
            try:
                parsed = json.loads(snippet)
                if isinstance(parsed, dict):
                    return parsed
            except json.JSONDecodeError:
                continue
    return None


def detect_marker(marker: str, *texts: str) -> bool:
    """Detect completion marker in rendered screen or raw PTY text, tolerating TUI line wraps."""
    if not marker:
        return False
    for text in texts:
        if not text:
            continue
        if marker in text or marker in re.sub(r"\s+", "", text):
            return True
    return False


def build_agy_extra_args(remote_project: str, effort: str = "low") -> list[str]:
    """Build agy --remote-agent extra CLI flags for a project sync run."""
    args = ["--project", remote_project, "--mode", "auto"]
    clean_effort = str(effort or "").strip()
    if clean_effort:
        args.extend(["--effort", clean_effort])
    return args


def evaluate_sync_ok(
    *,
    mode: str,
    parsed: dict | None,
    template_sha256: str,
    marker_seen: bool,
    error_message: str | None,
    idle_completed: bool = False,
) -> bool:
    """Evaluate strict per-mode pass criteria so partial/failed applies never report OK."""
    if error_message is not None or not isinstance(parsed, dict):
        return False
    if not marker_seen and not idle_completed:
        return False
    if mode == "apply":
        if not bool(parsed.get("smoke_ok")):
            return False
        got_sha = str(parsed.get("env_setup_sha256") or "").strip().lower()
        if got_sha != template_sha256.strip().lower():
            return False
        action = str(parsed.get("action") or "").strip().lower()
        if action != "skipped":
            if parsed.get("run1_rc") != 0 or parsed.get("run2_rc") != 0:
                return False
        return True
    if mode == "verify-fresh":
        return (
            bool(parsed.get("smoke_ok"))
            and bool(parsed.get("env_setup_matches"))
            and bool(parsed.get("env_setup_exit_ok"))
        )
    return True


def run_project_sync(
    *,
    project: dict,
    mode: str,
    template_bytes: bytes,
    template_sha256: str,
    agy_bin: str,
    cwd: str,
    timeout: float,
    effort: str = "low",
) -> dict:
    """Run one audit/apply/verify-fresh turn in an isolated cloud project PTY session."""
    key = project["key"]
    remote_project = project["remoteProject"]
    tag_hash = hashlib.sha1(f"{key}:{mode}:{time.time_ns()}".encode("utf-8")).hexdigest()[:8].upper()
    marker = f"DONE_SYNC_{tag_hash}"

    if mode == "audit":
        prompt_text = build_audit_prompt(key, template_sha256, marker)
    elif mode == "apply":
        prompt_text = build_apply_prompt(key, template_bytes, template_sha256, marker)
    else:
        prompt_text = build_verify_fresh_prompt(key, template_sha256, marker)

    started_at = time.monotonic()
    raw_chunks: list[bytes] = []
    conv_id: str | None = None
    ace_uvm_id: str | None = None
    marker_seen = False
    idle_completed = False
    error_message: str | None = None
    final_screen = ""
    all_text = ""

    try:
        with PtySession(
            agy_bin=agy_bin,
            cwd=cwd,
            extra_args=[
                *build_agy_extra_args(remote_project, effort),
                "--settings",
                '{"statusLine":null}',
            ],
            rows=200,
            cols=180,
        ) as sess:
            orig_feed = sess.term.feed

            def spy_feed(text: str) -> None:
                raw_chunks.append(text.encode("utf-8", errors="replace"))
                orig_feed(text)

            sess.term.feed = spy_feed  # type: ignore[method-assign]

            sess.wait_log(r"Cloud projects:", timeout=45.0)
            sess.pump(2.0)

            log_after_ready = read_log_safe(sess.log_path)
            screen = sess.term.render()
            if (
                CLOUD_PROJECT_NOT_FOUND_RE.search(log_after_ready)
                or "Project Not Found" in screen
            ):
                raise RuntimeError(
                    f'Antigravity Remote Project "{remote_project}" not found '
                    "(refused fallback to default project)"
                )

            if "Do you trust the contents" in screen or "Yes, I trust this folder" in screen:
                sess.send_bytes(b"\r")
                sess.pump(1.2)
                screen = sess.term.render()
            if "esc to dismiss" in screen.lower():
                sess.send_bytes(b"\x1b")
                sess.pump(0.4)

            log_before = len(read_log_safe(sess.log_path))

            # Send prompt via bracketed paste in 256-char chunks
            sess.send_bytes(b"\x1b[200~")
            for i in range(0, len(prompt_text), 256):
                sess.send_bytes(prompt_text[i : i + 256].encode("utf-8"))
                sess.pump(0.015)
            sess.send_bytes(b"\x1b[201~")
            sess.pump(min(1.5, 0.35 + len(prompt_text) / 20000.0))
            sess.send_bytes(b"\r")

            deadline = time.monotonic() + timeout
            send_seen = False
            running_seen = False
            idle_since: float | None = None

            while time.monotonic() < deadline:
                sess.pump(0.5)
                log_tail = read_log_safe(sess.log_path)[log_before:]
                if not send_seen and SEND_MSG_RE.search(log_tail):
                    send_seen = True
                if send_seen:
                    for tail_line in log_tail.splitlines():
                        if "no uvm ahead" in tail_line.lower():
                            continue
                        fatal_match = CLOUD_FATAL_RE.search(tail_line)
                        if fatal_match is not None:
                            error_message = (
                                "Cloud remote agent startup failed: "
                                + fatal_match.group(1).strip()
                            )
                            break
                    if error_message is not None:
                        break
                if ace_uvm_id is None:
                    m_uvm = ACE_UVM_RE.search(log_tail)
                    if m_uvm:
                        ace_uvm_id = m_uvm.group(1)

                lines = sess.term.lines()
                snap = extract_snapshot(lines)
                screen_txt = "\n".join(lines)
                if snap["isRunning"]:
                    running_seen = True
                if detect_marker(marker, screen_txt):
                    marker_seen = True

                # Wait for idle completion so the Antigravity server persists env-setup.sh on --apply
                if send_seen and (running_seen or marker_seen) and snap["isIdle"]:
                    if idle_since is None:
                        idle_since = time.monotonic()
                    elif marker_seen and time.monotonic() - idle_since >= 2.5:
                        idle_completed = True
                        break
                    elif time.monotonic() - idle_since >= 15.0:
                        idle_completed = True
                        break
                else:
                    idle_since = None

                if sess.proc is not None and sess.proc.poll() is not None:
                    break
            else:
                error_message = f"Timed out after {timeout:.0f}s waiting for {mode} turn completion"

            try:
                sess.send_bytes(b"\x04")
                sess.pump(0.4)
                sess.send_bytes(b"\x04")
                sess.pump(2.0)
            except Exception:
                pass

            all_text = strip_ansi(b"".join(raw_chunks).decode("utf-8", errors="replace"))
            m_conv = CONVERSATION_FLAG_RE.findall(all_text)
            if m_conv:
                conv_id = m_conv[-1]
            final_screen = sess.term.render()
    except Exception as exc:
        error_message = str(exc)

    marker_seen = marker_seen or detect_marker(marker, final_screen, all_text)
    parsed = extract_json_block(final_screen) or extract_json_block(all_text)
    ok = evaluate_sync_ok(
        mode=mode,
        parsed=parsed,
        template_sha256=template_sha256,
        marker_seen=marker_seen,
        error_message=error_message,
        idle_completed=idle_completed,
    )

    return {
        "key": key,
        "remoteProject": remote_project,
        "mode": mode,
        "ok": ok,
        "markerSeen": marker_seen,
        "conversationId": conv_id,
        "aceUvmId": ace_uvm_id,
        "durationSec": round(time.monotonic() - started_at, 2),
        "data": parsed,
        "error": error_message,
    }


def format_report_table(results: list[dict]) -> str:
    header = f"{'PROJECT':<24} {'MODE':<12} {'OK':<5} {'TIME':>6}  SUMMARY"
    lines = [header, "-" * 86]
    for r in results:
        data = r.get("data") or {}
        if r.get("error"):
            summary = f"ERR: {r['error'][:60]}"
        elif r.get("mode") == "audit":
            match_s = "match" if data.get("env_setup_matches") else ("drift" if data.get("env_setup_exists") else "missing")
            summary = f"env={match_s} exit={data.get('env_setup_exit')} mem={'ok' if data.get('hindsight_mem_path') else 'miss'} skills={len(data.get('skills') or [])}"
        elif r.get("mode") == "apply":
            summary = f"action={data.get('action')} smoke={data.get('smoke_ok')} rc={data.get('run1_rc')}/{data.get('run2_rc')}"
        else:
            summary = f"match={data.get('env_setup_matches')} exit_ok={data.get('env_setup_exit_ok')} bank={data.get('detected_bank')} smoke={data.get('smoke_ok')}"
        lines.append(
            f"{str(r.get('key', '')):<24} {str(r.get('mode', '')):<12} {('YES' if r.get('ok') else 'NO'):<5} {float(r.get('durationSec') or 0):>5.1f}s  {summary}"
        )
    return "\n".join(lines)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    repo_root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(
        description="Audit, apply, and cold-boot verify thin env-setup.sh across Antigravity Remote Projects"
    )
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument("--mode", choices=["audit", "apply", "verify-fresh"], default=None)
    mode_group.add_argument("--audit", action="store_const", const="audit", dest="mode")
    mode_group.add_argument("--apply", action="store_const", const="apply", dest="mode")
    mode_group.add_argument("--verify-fresh", action="store_const", const="verify-fresh", dest="mode")

    parser.add_argument(
        "--projects-file",
        default=str(repo_root / "config" / "projects.json"),
        help="Path to agy-linear-bridge config/projects.json",
    )
    parser.add_argument(
        "--template",
        default=str(repo_root / "templates" / "remote-env-setup.sh"),
        help="Path to canonical thin env-setup.sh template",
    )
    parser.add_argument("--agy-bin", default="agy", help="Path or name of agy binary")
    parser.add_argument("--only", default="", help="Comma-separated list of project keys to include")
    parser.add_argument("--skip", default="", help="Comma-separated list of project keys to exclude")
    parser.add_argument(
        "--concurrency",
        type=int,
        default=2,
        help="Max concurrent cloud DevBox sessions (1..3, default 2)",
    )
    parser.add_argument("--timeout", type=float, default=240.0, help="Per-project timeout in seconds")
    parser.add_argument(
        "--effort",
        default="low",
        help="Reasoning effort passed to agy --effort (default: low; empty to inherit default)",
    )
    parser.add_argument("--cwd", default=str(repo_root), help="Working directory for agy CLI")
    parser.add_argument("--json-out", default="", help="Optional path to write full JSON report")
    args = parser.parse_args(argv)
    if not args.mode:
        parser.error("Specify one of --audit, --apply, --verify-fresh, or --mode <mode>")
    return args


def main(argv: list[str] | None = None) -> int:
    install_termination_handlers()
    args = parse_args(argv)
    template_path = Path(args.template)
    if not template_path.is_file():
        raise SystemExit(f"Template file not found: {template_path}")
    template_bytes = template_path.read_bytes()
    template_sha256 = sha256_bytes(template_bytes)

    only = [k.strip() for k in args.only.split(",") if k.strip()] if args.only else []
    skip = [k.strip() for k in args.skip.split(",") if k.strip()] if args.skip else []
    projects = load_target_projects(args.projects_file, only=only, skip=skip)
    if not projects:
        raise SystemExit("No matching remote projects found.")

    concurrency = max(1, min(3, int(args.concurrency)))
    results_by_key: dict[str, dict] = {}

    with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as pool:
        future_map = {
            pool.submit(
                run_project_sync,
                project=proj,
                mode=args.mode,
                template_bytes=template_bytes,
                template_sha256=template_sha256,
                agy_bin=args.agy_bin,
                cwd=args.cwd,
                timeout=args.timeout,
                effort=args.effort,
            ): proj["key"]
            for proj in projects
        }
        for fut in concurrent.futures.as_completed(future_map):
            key = future_map[fut]
            res = fut.result()
            results_by_key[key] = res
            status_tag = "OK" if res["ok"] else "FAIL"
            print(
                f"[sync:{args.mode}] {key}: {status_tag} ({res['durationSec']}s)",
                file=sys.stderr,
                flush=True,
            )

    ordered = [results_by_key[p["key"]] for p in projects]
    report = {
        "mode": args.mode,
        "templatePath": str(template_path),
        "templateSha256": template_sha256,
        "total": len(ordered),
        "passed": sum(1 for r in ordered if r["ok"]),
        "failed": sum(1 for r in ordered if not r["ok"]),
        "results": ordered,
    }

    print(format_report_table(ordered), file=sys.stderr, flush=True)
    report_json = json.dumps(report, indent=2, ensure_ascii=False)
    if args.json_out:
        out_path = Path(args.json_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(report_json + "\n", encoding="utf-8")
    print(report_json)
    return 0 if report["failed"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())

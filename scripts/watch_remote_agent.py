#!/usr/bin/env python3
"""Read-only PTY stream watcher that emits NDJSON status/actions from an active `agy --remote-agent` conversation."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import signal
import sys
import textwrap
import time
from pathlib import Path

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from provision_remote_projects import (
    PtySession,
    TerminationRequested,
    install_termination_handlers,
    read_log_safe,
)

DIVIDER_RE = re.compile(r"^─{20,}$")
SPINNER_LINE_RE = re.compile(r"^[\u2800-\u28ff]\s+(.+)$")
RUNNING_TASK_RE = re.compile(
    r"^[●○]\s+\[\d{2}:\d{2}:\d{2}\]\s+(.+?)\s+running$", re.IGNORECASE
)
ACTION_LINE_RE = re.compile(
    r"^[●○]\s+(Used|Ran|Explored|Edited|Created|Updated|Deleted|Running|Searched|Read|Wrote|Agent)\b\s*(.+)$"
)
THOUGHT_FOR_RE = re.compile(r"^[○▸]\s+Thought for\s+(.+)$")
WORKED_FOR_RE = re.compile(r"^(?:[●○▸]\s+)?Worked for\s+(?:<\s*)?\d+\s*\w*.*$", re.IGNORECASE)
MORE_ACTIONS_RE = re.compile(r"…\s*(\d+\s+more actions[^…]*?)\s*…")
CTRL_O_SUFFIX_RE = re.compile(r"\s*\(ctrl\+o to expand\)\s*$", re.IGNORECASE)
LOADING_CONV_RE = re.compile(r"^Loading conversation\b", re.IGNORECASE)
STARTUP_BANNER_SPINNER_RE = re.compile(r"^Signing in\b", re.IGNORECASE)
PROMPT_ECHO_RE = re.compile(r"^(?:❯|›|>)\s+\S")
PROMPT_MARKER_RE = re.compile(r"^[>❯›]$")
PROMPT_BOX_LINE_RE = re.compile(r"^[>❯›](?:\s|$)")
ARTIFACT_REVIEW_HINT_RE = re.compile(
    r"^\d+\s+artifacts?\s*[·•]\s*/artifact to review$", re.IGNORECASE
)
ARTIFACT_REVIEW_TRAILING_RE = re.compile(
    r"\s+\d+\s+artifacts?\s*[·•]\s*/artifact to review$", re.IGNORECASE
)
CTRL_R_REVIEW_RE = re.compile(
    r"^Press ctrl\+r to review pending artifacts\.?$", re.IGNORECASE
)
ESC_TO_CANCEL_HINT_RE = re.compile(
    r"(?:^|\(|[·•]\s*|\s{2,})esc to cancel(?:\)|$|\s)", re.IGNORECASE
)
SECRET_PREVIEW_RE = re.compile(
    r"(token|secret|bearer|oauth|cookie|credential|authorization)", re.IGNORECASE
)
BEARER_TOKEN_RE = re.compile(
    r"(Authorization\s*:\s*Bearer\s+)[^\s\"'`,;)]+|(\bBearer\s+)[A-Za-z0-9._-]{8,}",
    re.IGNORECASE,
)
SIGNED_URL_SIG_RE = re.compile(
    r"([?&](?:sig|signature|x-amz-signature|x-goog-signature|token|access_token)=)[^&\s\"'<>)}]+",
    re.IGNORECASE,
)
STRAY_TOKEN_META_RE = re.compile(
    r"^,\s*\d+(?:\.\d+)?[kKmM]?\s+tokens(?:\s+\d+\s*\w*)?$", re.IGNORECASE
)
CALLBACK_ECHO_LINE_RE = re.compile(
    r"^(?:>\s*)?(?:Linear\s+Callback|Callback)\b.*/api/sessions/",
    re.IGNORECASE,
)
WORKSPACE_BANNER_RE = re.compile(r"(?:\)|remote)\s+workspace$", re.IGNORECASE)
CLI_FATAL_SCREEN_RE = re.compile(
    r"^(?:Welcome to the Antigravity CLI\.\s*You are currently not signed in\b|You are currently not signed in\b|Please sign in\b|Select login method:|(?:Error:\s*)?(?:Conversation not found|Failed to load conversation)\b)",
    re.IGNORECASE,
)
CALLBACK_CMD_RE = re.compile(
    r"(?:/api/sessions/|__LINEAR_CALLBACK_EOF__|urllib\.request.*sys\.stdin\.read|sys\.stdin\.read.*urllib\.request|Authorization.*Bearer)",
    re.IGNORECASE,
)


def _redact_secrets(text: str) -> str:
    """Scrub Bearer tokens and signed URL parameters from any watcher-emitted text."""
    if not text:
        return ""
    redacted = BEARER_TOKEN_RE.sub(
        lambda m: (m.group(1) or m.group(2) or "") + "[redacted]", text
    )
    return SIGNED_URL_SIG_RE.sub(r"\1[redacted]", redacted)


def _normalize_anchor(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").strip()).lower()


def _clean_spinner_text(raw: str) -> str:
    text = ARTIFACT_REVIEW_TRAILING_RE.sub("", raw.strip()).strip()
    text = re.sub(r"[.…]+$", "", text).strip()
    return re.sub(r"\s+", " ", text)


def _is_startup_banner_spinner(line: str) -> bool:
    m = SPINNER_LINE_RE.match(line.strip())
    if not m:
        return False
    return bool(STARTUP_BANNER_SPINNER_RE.match(_clean_spinner_text(m.group(1))))


def _is_banner_or_chrome_line(s: str) -> bool:
    return bool(
        s.startswith(
            (
                "▄",
                "▀",
                "█",
                "Welcome to the Antigravity CLI",
                "Antigravity CLI ",
                "└ Tip:",
            )
        )
        or WORKSPACE_BANNER_RE.search(s)
        or "(google ai" in s.lower()
        or _is_startup_banner_spinner(s)
        or ARTIFACT_REVIEW_HINT_RE.match(s)
        or CTRL_R_REVIEW_RE.match(s)
        or DIVIDER_RE.match(s)
        or SPINNER_LINE_RE.match(s)
        or RUNNING_TASK_RE.match(s)
        or WORKED_FOR_RE.match(s)
        or STRAY_TOKEN_META_RE.match(s)
        or CALLBACK_ECHO_LINE_RE.match(s)
        or PROMPT_MARKER_RE.match(s)
    )


def _has_prompt_box(footer_lines: list[str]) -> bool:
    """Return True when `footer_lines` contains a divider + prompt line + divider input box."""
    for idx in range(len(footer_lines) - 2):
        if not DIVIDER_RE.match(footer_lines[idx].strip()):
            continue
        if not PROMPT_BOX_LINE_RE.match(footer_lines[idx + 1].strip()):
            continue
        for end_idx in range(idx + 2, min(len(footer_lines), idx + 6)):
            if DIVIDER_RE.match(footer_lines[end_idx].strip()):
                return True
    return False


def _find_screen_split(lines: list[str]) -> tuple[list[str], list[str]]:
    """Split rendered screen into content lines above the bottom prompt box and footer lines."""
    if not lines:
        return [], []

    prompt_idx = -1
    for idx in range(len(lines) - 1, -1, -1):
        stripped = lines[idx].strip()
        if (
            PROMPT_MARKER_RE.match(stripped)
            and idx > 0
            and DIVIDER_RE.match(lines[idx - 1].strip())
        ):
            prompt_idx = idx - 1
            break

    if prompt_idx >= 0:
        return lines[:prompt_idx], lines[prompt_idx:]

    # Fallback: divider + prompt box line (even with draft/placeholder text) + closing divider
    for idx in range(len(lines) - 2, 0, -1):
        if (
            PROMPT_BOX_LINE_RE.match(lines[idx].strip())
            and DIVIDER_RE.match(lines[idx - 1].strip())
            and any(
                DIVIDER_RE.match(lines[k].strip())
                for k in range(idx + 1, min(len(lines), idx + 5))
            )
        ):
            return lines[: idx - 1], lines[idx - 1 :]

    # Fallback when prompt line isn't bare `>`: look for bottom-most divider near footer hints
    for idx in range(len(lines) - 1, -1, -1):
        if DIVIDER_RE.match(lines[idx].strip()):
            if any(
                "esc to cancel" in l.lower() or "? for shortcuts" in l.lower()
                for l in lines[idx:]
            ):
                # Prefer the top divider of the input box if two adjacent dividers exist
                top_div = idx
                for j in range(idx - 1, max(-1, idx - 4), -1):
                    if DIVIDER_RE.match(lines[j].strip()):
                        top_div = j
                        break
                return lines[:top_div], lines[top_div:]

    return lines, []


MAX_FINAL_TEXT_CHARS = 12000
FINAL_TEXT_HEAD_CHARS = 11800
FINAL_TEXT_TRUNCATION_SUFFIX = "\n\n...(truncated; full output in Antigravity Remote)"


def compute_text_hash(text: str) -> str:
    """Return a SHA-256 hex digest of normalized assistant text, or '' when empty."""
    normalized = (text or "").strip()
    if not normalized:
        return ""
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def should_emit_idle(
    *,
    is_idle: bool,
    final_text: str,
    saw_running: bool,
    is_resume: bool,
    elapsed_since_attached: float,
    idle_stable_seconds: float,
    previous_text_hash: str = "",
    final_text_hash: str = "",
    initial_idle_hash: str = "",
    prompt_anchor: str = "",
    prompt_anchor_seen: bool = False,
    idle_confirm_seconds: float = 10.0,
    resume_grace_seconds: float = 45.0,
) -> bool:
    """Decide whether an idle TUI frame represents a genuinely finished turn."""
    stripped = (final_text or "").strip()
    if not is_idle or not stripped:
        return False
    if idle_stable_seconds < idle_confirm_seconds:
        return False

    effective_hash = final_text_hash or compute_text_hash(stripped)
    clean_anchor = _normalize_anchor(prompt_anchor)
    if not saw_running:
        if previous_text_hash and effective_hash == previous_text_hash:
            # Stale previous-turn text is still sitting on screen before the resumed turn starts.
            return False
        if is_resume:
            # If the exact text visible at attach time has not changed and the new turn's
            # prompt anchor is not confirmed above it, it is likely Turn N-1's stale output —
            # EXCEPT when we already know Turn N-1's hash and this screen has a genuinely new hash
            # (e.g. short reply like "ok" or runner restart after Turn N already finished).
            hash_changed_from_prev = bool(
                previous_text_hash and effective_hash != previous_text_hash
            )
            if initial_idle_hash and effective_hash == initial_idle_hash:
                if not (clean_anchor and prompt_anchor_seen) and not (
                    hash_changed_from_prev and elapsed_since_attached >= resume_grace_seconds
                ):
                    return False
            # When we know the resumed prompt's anchor, never emit an idle screen while
            # neither `saw_running` nor the new prompt anchor above finalText was observed.
            if clean_anchor and not prompt_anchor_seen:
                return False
            if elapsed_since_attached < resume_grace_seconds:
                # Give a cold uVM resume grace time to spin up and show a running indicator.
                return False
    return True


def _trim_outer_blank_lines(lines: list[str]) -> list[str]:
    """Strip outer blank terminal grid rows while preserving internal paragraph breaks."""
    rstripped = [line.rstrip() if line else "" for line in lines]
    start = 0
    end = len(rstripped)
    while start < end and not rstripped[start].strip():
        start += 1
    while end > start and not rstripped[end - 1].strip():
        end -= 1
    return rstripped[start:end]


def _is_turn_marker_line(s: str) -> bool:
    return bool(
        THOUGHT_FOR_RE.match(s)
        or ACTION_LINE_RE.match(s)
        or MORE_ACTIONS_RE.search(s)
        or WORKED_FOR_RE.match(s)
        or s.startswith("▸ Thought")
        or s.startswith("○ Thought")
    )


def _locate_final_text_slice(
    content_lines: list[str], *, prompt_tail: str = "", prompt_anchor: str = ""
) -> tuple[int, list[str]]:
    """Return `(start_idx, slice_lines)` for the latest turn's assistant reply."""
    # Match strictly column-0 user prompt echoes (`> ...`, `❯ ...`, `› ...`) without `.strip()`
    # so 2-space indented assistant Markdown blockquotes (`  > ...`) and indented Callback hints
    # inside assistant replies never hijack turn boundaries.
    last_prompt = -1
    for idx, raw in enumerate(content_lines):
        if PROMPT_ECHO_RE.match(raw):
            last_prompt = idx

    # Scope marker search strictly after the latest echoed user prompt so a previous turn's
    # Thought/Action marker never bleeds past a newly echoed follow-up prompt.
    marker_search_start = last_prompt + 1 if last_prompt >= 0 else 0
    last_marker = -1
    for idx in range(marker_search_start, len(content_lines)):
        if _is_turn_marker_line(content_lines[idx].strip()):
            last_marker = idx

    if last_marker >= 0:
        return last_marker + 1, content_lines[last_marker + 1 :]

    if last_prompt >= 0:
        start = last_prompt + 1
        norm_tail = _normalize_anchor(prompt_tail)
        if len(norm_tail) >= 3:
            for idx in range(start, len(content_lines)):
                if norm_tail in _normalize_anchor(content_lines[idx]):
                    start = idx + 1
                    break
        return start, content_lines[start:]

    return 0, content_lines


def _extract_final_text(
    content_lines: list[str], *, prompt_tail: str = "", prompt_anchor: str = ""
) -> str:
    """Collect the final assistant response text, staying strictly within the latest turn."""
    _, tail = _locate_final_text_slice(
        content_lines, prompt_tail=prompt_tail, prompt_anchor=prompt_anchor
    )

    kept: list[str] = []
    for raw in tail:
        s = raw.strip()
        if not s:
            if kept and kept[-1] != "":
                kept.append("")
            continue
        if _is_banner_or_chrome_line(s):
            continue
        kept.append(raw.rstrip())

    while kept and kept[-1] == "":
        kept.pop()

    joined = _redact_secrets(textwrap.dedent("\n".join(kept)).strip())
    if len(joined) > MAX_FINAL_TEXT_CHARS:
        return joined[:FINAL_TEXT_HEAD_CHARS].rstrip() + FINAL_TEXT_TRUNCATION_SUFFIX
    return joined


def _has_prompt_anchor_before(
    content_lines: list[str], *, anchor: str, before_idx: int
) -> bool:
    """Return True when `anchor` appears in `content_lines[:before_idx]`."""
    norm_anchor = _normalize_anchor(anchor)
    if len(norm_anchor) < 1 or before_idx <= 0:
        return False
    prefix_text = _normalize_anchor(" ".join(content_lines[:before_idx]))
    if norm_anchor in prefix_text:
        return True
    # Fallback for CJK text wrapped across terminal columns (where joining rows inserts a space)
    compact_anchor = re.sub(r"\s+", "", norm_anchor)
    if len(compact_anchor) >= 3 and compact_anchor in re.sub(r"\s+", "", prefix_text):
        return True
    return False


def extract_snapshot(
    lines: list[str],
    *,
    prompt_anchor: str = "",
    prompt_tail: str = "",
    viewport_lines: list[str] | None = None,
) -> dict:
    """Parse a rendered TUI frame into structured running state, actions, and final output."""
    normalized = _trim_outer_blank_lines(lines)
    content_lines, footer_lines = _find_screen_split(normalized)

    # Scan ONLY the live viewport tail + footer for active running/loading spinners so
    # historical scrollback spinners or assistant body examples never lock is_running=True.
    live_source = _trim_outer_blank_lines(viewport_lines) if viewport_lines is not None else normalized
    live_content, live_footer = _find_screen_split(live_source)
    live_non_empty = [l.strip() for l in live_content if l.strip()]
    live_tail = live_non_empty[-6:]
    active_status_window = [*live_tail, *(l.strip() for l in live_footer if l.strip())]

    content_non_empty = [l.strip() for l in content_lines if l.strip()]
    has_prompt_box = _has_prompt_box(footer_lines)
    has_esc_cancel = any("esc to cancel" in l.lower() for l in live_footer) or any(
        ESC_TO_CANCEL_HINT_RE.search(line) for line in live_non_empty[-3:]
    )
    has_shortcuts = any("? for shortcuts" in l.lower() for l in live_footer)

    raw_spinner_text = ""
    has_loading_spinner = False
    has_signing_in_spinner = False
    for s in active_status_window:
        m = SPINNER_LINE_RE.match(s)
        if m:
            candidate = _clean_spinner_text(m.group(1))
            if LOADING_CONV_RE.match(candidate):
                has_loading_spinner = True
            elif STARTUP_BANNER_SPINNER_RE.match(candidate):
                has_signing_in_spinner = True
            elif candidate:
                raw_spinner_text = candidate

    running_task = ""
    for s in active_status_window:
        m = RUNNING_TASK_RE.match(s)
        if m:
            running_task = re.sub(r"\s+", " ", m.group(1)).strip()

    actions: list[dict[str, str]] = []
    latest_thought = ""
    latest_more_actions = ""
    for raw in content_lines:
        s = raw.strip()
        tm = THOUGHT_FOR_RE.match(s)
        if tm:
            latest_thought = re.sub(r"\s+", " ", tm.group(1)).strip()
            continue

        mm = MORE_ACTIONS_RE.search(s)
        if mm:
            latest_more_actions = re.sub(r"\s+", " ", mm.group(1)).strip()

        am = ACTION_LINE_RE.match(s)
        if am and not RUNNING_TASK_RE.match(s):
            verb = am.group(1).strip()
            param = CTRL_O_SUFFIX_RE.sub("", am.group(2)).strip()
            param = re.sub(r"\s+", " ", param)
            if CALLBACK_CMD_RE.search(param):
                continue
            param = _redact_secrets(param)
            if param:
                actions.append({"action": verb, "parameter": param[:300]})

    is_running = bool(has_esc_cancel or raw_spinner_text or running_task)
    has_ready_prompt = bool(has_shortcuts or has_prompt_box)
    has_turn_structure = bool(
        actions
        or latest_thought
        or latest_more_actions
        or (has_ready_prompt and any(PROMPT_ECHO_RE.match(raw) for raw in content_lines))
    )
    cli_error_line = (
        ""
        if (is_running or has_signing_in_spinner or has_turn_structure)
        else next(
            (s for s in live_non_empty[-8:] if CLI_FATAL_SCREEN_RE.search(s)),
            "",
        )
    )
    has_conversation_content = bool(
        actions
        or latest_thought
        or latest_more_actions
        or any(
            not _is_banner_or_chrome_line(l.strip())
            for l in content_lines
            if l.strip()
        )
    )
    is_idle = bool(
        has_ready_prompt
        and has_conversation_content
        and not is_running
        and not has_loading_spinner
        and not cli_error_line
    )

    status_parts: list[str] = []
    if is_running:
        if running_task and raw_spinner_text:
            status_parts.append(f"Running `{running_task[:120]}` · {raw_spinner_text}")
        elif running_task:
            status_parts.append(f"Running `{running_task[:160]}`")
        elif raw_spinner_text:
            status_parts.append(raw_spinner_text)
        elif latest_thought:
            tail_info = f" ({latest_more_actions})" if latest_more_actions else ""
            status_parts.append(f"Thought for {latest_thought}{tail_info}")
        elif has_esc_cancel:
            status_parts.append("Running in cloud")

    status_text = _redact_secrets(" ".join(status_parts).strip())[:240]
    slice_start, _ = _locate_final_text_slice(
        content_lines, prompt_tail=prompt_tail, prompt_anchor=prompt_anchor
    )
    final_text = (
        _extract_final_text(
            content_lines, prompt_tail=prompt_tail, prompt_anchor=prompt_anchor
        )
        if is_idle
        else ""
    )
    has_prompt_anchor = bool(
        final_text
        and _has_prompt_anchor_before(
            content_lines, anchor=prompt_anchor, before_idx=slice_start
        )
    )
    final_text_hash = compute_text_hash(final_text)
    footer_preview = " | ".join(
        l.strip()
        for l in footer_lines
        if l.strip()
        and not DIVIDER_RE.match(l.strip())
        and not PROMPT_MARKER_RE.match(l.strip())
    )[:160]
    raw_content_tail = " | ".join(content_non_empty[-2:])
    content_tail_preview = (
        "[redacted]"
        if SECRET_PREVIEW_RE.search(raw_content_tail)
        else raw_content_tail[:160]
    )

    return {
        "isRunning": is_running,
        "isIdle": is_idle,
        "hasShortcuts": has_shortcuts,
        "hasPromptBox": has_prompt_box,
        "hasConversationContent": has_conversation_content,
        "hasLoadingSpinner": has_loading_spinner,
        "footerPreview": footer_preview,
        "contentTailPreview": content_tail_preview,
        "statusText": status_text,
        "runningTask": running_task,
        "actions": actions,
        "finalText": final_text,
        "finalTextHash": final_text_hash,
        "hasPromptAnchor": has_prompt_anchor,
        "cliError": cli_error_line,
    }


def _emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Read-only stream watcher for an active `agy --remote-agent` conversation"
    )
    parser.add_argument("--agy-bin", default="agy")
    parser.add_argument("--conversation", required=True)
    parser.add_argument("--project", default="")
    parser.add_argument("--cwd", default=os.getcwd())
    parser.add_argument("--poll-interval", type=float, default=2.0)
    parser.add_argument("--resume", action="store_true", default=False)
    parser.add_argument("--max-seconds", type=float, default=7200.0)
    parser.add_argument("--previous-text-hash", default="")
    parser.add_argument("--prompt-anchor", default="")
    parser.add_argument("--prompt-tail", default="")
    parser.add_argument("--ready-timeout", type=float, default=90.0)
    parser.add_argument("--idle-confirm-seconds", type=float, default=10.0)
    parser.add_argument("--resume-grace-seconds", type=float, default=45.0)
    args = parser.parse_args()

    install_termination_handlers()

    extra_args = ["--conversation", args.conversation, "--settings", '{"statusLine":null}']
    if args.project:
        extra_args.extend(["--project", args.project])

    try:
        with PtySession(
            agy_bin=args.agy_bin,
            cwd=args.cwd,
            extra_args=extra_args,
            rows=240,
            cols=160,
            max_scrollback=1000,
        ) as sess:
            sess.wait_log(
                rf"Streaming conversation {re.escape(args.conversation)}",
                timeout=args.ready_timeout,
            )
            sess.pump(2.5)

            initial = extract_snapshot(
                sess.term.raw_lines(),
                prompt_anchor=args.prompt_anchor,
                prompt_tail=args.prompt_tail,
                viewport_lines=sess.term.viewport_lines(),
            )
            if initial.get("cliError"):
                _emit(
                    {
                        "event": "error",
                        "conversationId": args.conversation,
                        "error": initial["cliError"],
                    }
                )
                return 1
            initial_idle_hash = (
                initial["finalTextHash"]
                if (args.resume and initial["isIdle"] and initial["finalText"])
                else ""
            )
            _emit(
                {
                    "event": "attached",
                    "conversationId": args.conversation,
                    "running": initial["isRunning"],
                }
            )

            seen_actions: set[tuple[str, str]] = set()
            for item in initial["actions"]:
                seen_actions.add((item["action"], item["parameter"]))

            if initial["isRunning"]:
                if initial["actions"]:
                    last_act = initial["actions"][-1]
                    _emit(
                        {
                            "event": "action",
                            "action": last_act["action"],
                            "parameter": last_act["parameter"],
                        }
                    )
                if initial["statusText"]:
                    _emit(
                        {
                            "event": "status",
                            "text": initial["statusText"],
                            "running": True,
                        }
                    )

            attached_at = time.monotonic()
            last_status = initial["statusText"] if initial["isRunning"] else ""
            saw_running = bool(initial["isRunning"])
            last_diagnostic_at: float | None = None
            non_idle_since: float | None = (
                attached_at if (not initial["isRunning"] and not initial["isIdle"]) else None
            )
            idle_since: float | None = (
                attached_at if (initial["isIdle"] and initial["finalText"]) else None
            )
            last_idle_hash = initial["finalTextHash"] if idle_since is not None else ""

            while True:
                now = time.monotonic()
                if now - attached_at >= args.max_seconds:
                    _emit({"event": "timeout", "conversationId": args.conversation})
                    return 0

                if sess.proc is not None and sess.proc.poll() is not None:
                    _emit(
                        {
                            "event": "eof",
                            "conversationId": args.conversation,
                            "exitCode": sess.proc.returncode,
                        }
                    )
                    return 0

                sess.pump(args.poll_interval)

                snap = extract_snapshot(
                    sess.term.raw_lines(),
                    prompt_anchor=args.prompt_anchor,
                    prompt_tail=args.prompt_tail,
                    viewport_lines=sess.term.viewport_lines(),
                )
                if snap.get("cliError"):
                    _emit(
                        {
                            "event": "error",
                            "conversationId": args.conversation,
                            "error": snap["cliError"],
                        }
                    )
                    return 1
                now_after = time.monotonic()
                for item in snap["actions"]:
                    key = (item["action"], item["parameter"])
                    if key not in seen_actions:
                        seen_actions.add(key)
                        _emit(
                            {
                                "event": "action",
                                "action": item["action"],
                                "parameter": item["parameter"],
                            }
                        )

                if snap["isRunning"] and snap["statusText"] and snap["statusText"] != last_status:
                    last_status = snap["statusText"]
                    _emit(
                        {
                            "event": "status",
                            "text": snap["statusText"],
                            "running": True,
                        }
                    )

                if snap["isRunning"]:
                    saw_running = True
                    idle_since = None
                    last_idle_hash = ""
                elif snap["isIdle"] and snap["finalText"]:
                    snap_hash = snap["finalTextHash"]
                    if idle_since is None or snap_hash != last_idle_hash:
                        idle_since = now_after
                        last_idle_hash = snap_hash
                    idle_stable = max(0.0, now_after - idle_since)
                    if should_emit_idle(
                        is_idle=snap["isIdle"],
                        final_text=snap["finalText"],
                        saw_running=saw_running,
                        is_resume=bool(args.resume),
                        elapsed_since_attached=max(0.0, now_after - attached_at),
                        idle_stable_seconds=idle_stable,
                        previous_text_hash=args.previous_text_hash,
                        final_text_hash=snap_hash,
                        initial_idle_hash=initial_idle_hash,
                        prompt_anchor=args.prompt_anchor,
                        prompt_anchor_seen=bool(snap.get("hasPromptAnchor")),
                        idle_confirm_seconds=args.idle_confirm_seconds,
                        resume_grace_seconds=args.resume_grace_seconds,
                    ):
                        _emit(
                            {
                                "event": "idle",
                                "conversationId": args.conversation,
                                "finalText": snap["finalText"],
                                "finalTextHash": snap_hash,
                                "sawRunning": saw_running,
                            }
                        )
                        return 0
                else:
                    idle_since = None
                    last_idle_hash = ""

                elapsed_attached = max(0.0, now_after - attached_at)
                if not snap["isRunning"] and not snap["isIdle"]:
                    if non_idle_since is None:
                        non_idle_since = now_after
                else:
                    non_idle_since = None
                non_idle_elapsed = (
                    max(0.0, now_after - non_idle_since)
                    if non_idle_since is not None
                    else 0.0
                )
                if (
                    (not saw_running and elapsed_attached >= 90.0)
                    or (non_idle_since is not None and non_idle_elapsed >= 60.0)
                ) and (
                    last_diagnostic_at is None
                    or (now_after - last_diagnostic_at) >= 300.0
                ):
                    last_diagnostic_at = now_after
                    _emit(
                        {
                            "event": "diagnostic",
                            "conversationId": args.conversation,
                            "elapsedSeconds": round(elapsed_attached, 1),
                            "isRunning": snap["isRunning"],
                            "isIdle": snap["isIdle"],
                            "sawRunning": saw_running,
                            "finalTextLen": len(snap["finalText"]),
                            "hasShortcuts": snap["hasShortcuts"],
                            "hasPromptBox": snap["hasPromptBox"],
                            "hasConversationContent": snap["hasConversationContent"],
                            "hasLoadingSpinner": snap["hasLoadingSpinner"],
                            "footerPreview": snap["footerPreview"],
                            "contentTailPreview": snap["contentTailPreview"],
                        }
                    )
    except TerminationRequested:
        return 0
    except Exception as exc:
        _emit(
            {
                "event": "error",
                "conversationId": args.conversation,
                "error": str(exc),
            }
        )
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

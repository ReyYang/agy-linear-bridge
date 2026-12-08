#!/usr/bin/env python3
"""Idempotently provision Antigravity Remote Projects linked to GitHub repositories via PTY."""

from __future__ import annotations

import argparse
import codecs
import ctypes
import errno
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unicodedata
from pathlib import Path

PR_SET_PDEATHSIG = 1


class TerminationRequested(BaseException):
    """Raised immediately on SIGTERM/SIGINT so PTY context managers unwind and kill child PGIDs."""


def install_termination_handlers() -> None:
    """Install signal handlers that unwind blocking PTY loops into cleanup handlers."""

    def _handle_term(signum: int, _frame) -> None:
        raise TerminationRequested(f"Received signal {signum}")

    signal.signal(signal.SIGTERM, _handle_term)
    signal.signal(signal.SIGINT, _handle_term)


def make_pty_child_preexec(slave_fd: int, parent_pid: int):
    """Create a preexec_fn that gives `agy` a real controlling TTY and Linux PDEATHSIG."""

    def _preexec() -> None:
        os.setsid()
        try:
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        except OSError:
            pass
        if sys.platform.startswith("linux"):
            try:
                libc = ctypes.CDLL(None)
                libc.prctl(PR_SET_PDEATHSIG, signal.SIGTERM, 0, 0, 0)
                if os.getppid() != parent_pid:
                    os._exit(1)
            except Exception:
                pass

    return _preexec

USING_CLOUD_PROJECT_RE = re.compile(
    r'Using cloud project "([^"]+)" \(id=([0-9a-f-]+)\)', re.IGNORECASE
)
CLOUD_PROJECT_NOT_FOUND_RE = re.compile(
    r'Cloud project "([^"]+)" not found', re.IGNORECASE
)
CHECKED_MARK_RE = re.compile(r"(\[[^\s\]]\]|[☑✓✔●])")
AUTH_NOT_SIGNED_IN_RE = re.compile(r"You are currently not signed in", re.IGNORECASE)
AUTH_LOGIN_METHOD_RE = re.compile(r"Select login method\b", re.IGNORECASE)
AUTH_SIGNING_IN_RE = re.compile(r"\bSigning in\b", re.IGNORECASE)
AUTH_LOG_OK_RE = re.compile(
    r"(?:OAuth:\s*authenticated successfully|ChainedAuth:\s*authenticated\b)",
    re.IGNORECASE,
)


def classify_auth_screen(screen_lines: list[str], log_text: str = "") -> str | None:
    """Distinguish real interactive login blocks from agy's transient startup splash.

    Returns:
      - 'authenticated': log already confirms OAuth/keyring authentication succeeded
      - 'login_prompt': interactive login menu ('Select login method') shown without 'Signing in'
      - 'transient_unauth': 'You are currently not signed in' shown (possibly during 'Signing in...')
      - None: no unauthenticated indicator visible on screen
    """
    if AUTH_LOG_OK_RE.search(log_text or ""):
        return "authenticated"
    if not any(AUTH_NOT_SIGNED_IN_RE.search(line) for line in screen_lines):
        return None
    has_login_menu = any(AUTH_LOGIN_METHOD_RE.search(line) for line in screen_lines)
    has_signing_in = any(AUTH_SIGNING_IN_RE.search(line) for line in screen_lines)
    if has_login_menu and not has_signing_in:
        return "login_prompt"
    return "transient_unauth"


def _char_display_width(ch: str) -> int:
    """Return terminal display width (0, 1, or 2) for a Unicode character."""
    if not ch:
        return 0
    if unicodedata.combining(ch) or unicodedata.category(ch) in ("Mn", "Me", "Cf"):
        return 0
    if unicodedata.east_asian_width(ch) in ("W", "F"):
        return 2
    return 1


class MiniTerm:
    """Minimal ANSI virtual terminal grid for inspecting rendered TUI screens."""

    def __init__(self, rows: int = 50, cols: int = 140, max_scrollback: int = 0) -> None:
        self.rows = rows
        self.cols = cols
        self.max_scrollback = max(0, int(max_scrollback))
        self.grid = [[" "] * cols for _ in range(rows)]
        self.scrollback: list[str] = []
        self.r = 0
        self.c = 0
        self._pending_wrap = False
        self._saved_cursor = (0, 0)
        self._in_alt_screen = False
        self._main_screen_state: tuple[list[list[str]], int, int, bool] | None = None
        self.partial = ""
        self._last_char = " "

    def _scroll_up(self, count: int = 1) -> None:
        """Scroll viewport up by `count` rows, preserving scrolled-off lines when scrollback is enabled."""
        steps = max(0, min(self.rows, count))
        if steps <= 0:
            return
        if self.max_scrollback > 0 and not self._in_alt_screen:
            for row in self.grid[:steps]:
                self.scrollback.append("".join(row).rstrip())
            if len(self.scrollback) > self.max_scrollback:
                self.scrollback = self.scrollback[-self.max_scrollback :]
        self.grid = self.grid[steps:] + [[" "] * self.cols for _ in range(steps)]

    def _scroll_down(self, count: int = 1) -> None:
        """Scroll viewport down by `count` rows."""
        steps = max(0, min(self.rows, count))
        if steps <= 0:
            return
        self.grid = [[" "] * self.cols for _ in range(steps)] + self.grid[: self.rows - steps]

    def _clear_cell(self, r: int, c: int) -> None:
        """Clear cell (r, c) while keeping wide-character halves consistent."""
        if not (0 <= r < self.rows and 0 <= c < self.cols):
            return
        if self.grid[r][c] == "" and c > 0:
            self.grid[r][c - 1] = " "
        if c + 1 < self.cols and self.grid[r][c + 1] == "":
            self.grid[r][c + 1] = " "
        self.grid[r][c] = " "

    def _newline(self) -> None:
        self._pending_wrap = False
        if self.r < self.rows - 1:
            self.r += 1
        else:
            self._scroll_up(1)

    def _write_char(self, ch: str) -> None:
        """Write one printable character respecting East Asian wide widths and DECAWM auto-wrap."""
        width = _char_display_width(ch)
        if width == 0:
            return
        if not (0 <= self.r < self.rows and 0 <= self.c < self.cols):
            return
        if self._pending_wrap:
            self.c = 0
            self._newline()
        self._last_char = ch
        if width == 2:
            if self.c == self.cols - 1:
                self._clear_cell(self.r, self.c)
                self.c = 0
                self._newline()
            if self.cols == 1:
                self._clear_cell(self.r, 0)
                self.grid[self.r][0] = ch
                self._pending_wrap = True
                return
            self._clear_cell(self.r, self.c)
            self._clear_cell(self.r, self.c + 1)
            self.grid[self.r][self.c] = ch
            self.grid[self.r][self.c + 1] = ""
            if self.c + 2 >= self.cols:
                self.c = self.cols - 1
                self._pending_wrap = True
            else:
                self.c += 2
            return
        self._clear_cell(self.r, self.c)
        self.grid[self.r][self.c] = ch
        if self.c + 1 >= self.cols:
            self.c = self.cols - 1
            self._pending_wrap = True
        else:
            self.c += 1

    def feed(self, text: str) -> None:
        s = self.partial + text
        self.partial = ""
        i = 0
        n = len(s)
        while i < n:
            ch = s[i]
            if ch == "\x1b":
                if i + 1 >= n:
                    self.partial = s[i:]
                    break
                nxt = s[i + 1]
                if nxt == "[":
                    m = re.match(r"\x1b\[([0-9;:?=<>\s!\"#$%&'()*+,-./]*)([A-Za-z@`~])", s[i:])
                    if not m:
                        if n - i < 64:
                            self.partial = s[i:]
                            break
                        i += 2
                        continue
                    params, cmd = m.group(1), m.group(2)
                    clean_params = params.lstrip("?><=")
                    raw_parts = clean_params.split(";") if clean_params else []
                    nums = [int(x) for x in re.findall(r"\d+", params)]
                    if cmd in ("H", "f"):
                        row_val = int(raw_parts[0]) if len(raw_parts) >= 1 and raw_parts[0].isdigit() else 1
                        col_val = int(raw_parts[1]) if len(raw_parts) >= 2 and raw_parts[1].isdigit() else 1
                        self.r = max(0, min(self.rows - 1, row_val - 1))
                        self.c = max(0, min(self.cols - 1, col_val - 1))
                        self._pending_wrap = False
                    elif cmd == "A":
                        self.r = max(0, self.r - (nums[0] if nums else 1))
                        self._pending_wrap = False
                    elif cmd == "B":
                        self.r = min(self.rows - 1, self.r + (nums[0] if nums else 1))
                        self._pending_wrap = False
                    elif cmd == "C":
                        self.c = min(self.cols - 1, self.c + (nums[0] if nums else 1))
                        self._pending_wrap = False
                    elif cmd == "D":
                        self.c = max(0, self.c - (nums[0] if nums else 1))
                        self._pending_wrap = False
                    elif cmd == "E":
                        self.r = min(self.rows - 1, self.r + (nums[0] if nums else 1))
                        self.c = 0
                        self._pending_wrap = False
                    elif cmd == "F":
                        self.r = max(0, self.r - (nums[0] if nums else 1))
                        self.c = 0
                        self._pending_wrap = False
                    elif cmd == "G":
                        self.c = max(0, min(self.cols - 1, (nums[0] - 1 if nums else 0)))
                        self._pending_wrap = False
                    elif cmd == "d":
                        self.r = max(0, min(self.rows - 1, (nums[0] - 1 if nums else 0)))
                        self._pending_wrap = False
                    elif cmd == "h":
                        if params.startswith("?"):
                            priv_codes = params[1:].split(";")
                            if any(p in ("1049", "1047", "47") for p in priv_codes):
                                if not self._in_alt_screen:
                                    self._main_screen_state = (
                                        [row[:] for row in self.grid],
                                        self.r,
                                        self.c,
                                        self._pending_wrap,
                                    )
                                    self._in_alt_screen = True
                                self.grid = [[" "] * self.cols for _ in range(self.rows)]
                                self.r = 0
                                self.c = 0
                                self._pending_wrap = False
                    elif cmd == "l":
                        if params.startswith("?"):
                            priv_codes = params[1:].split(";")
                            if any(p in ("1049", "1047", "47") for p in priv_codes):
                                if self._in_alt_screen:
                                    if self._main_screen_state is not None:
                                        saved_grid, saved_r, saved_c, saved_wrap = (
                                            self._main_screen_state
                                        )
                                        self.grid = saved_grid
                                        if "1049" in priv_codes:
                                            self.r = saved_r
                                            self.c = saved_c
                                            self._pending_wrap = saved_wrap
                                        self._main_screen_state = None
                                    else:
                                        self.grid = [[" "] * self.cols for _ in range(self.rows)]
                                        self.r = 0
                                        self.c = 0
                                        self._pending_wrap = False
                                    self._in_alt_screen = False
                    elif cmd == "J":
                        self._pending_wrap = False
                        mode = nums[0] if nums else 0
                        if mode in (2, 3):
                            self.grid = [[" "] * self.cols for _ in range(self.rows)]
                            if mode == 3:
                                self.scrollback.clear()
                        elif mode == 0:
                            for col in range(self.c, self.cols):
                                self._clear_cell(self.r, col)
                            for row in range(self.r + 1, self.rows):
                                self.grid[row] = [" "] * self.cols
                        elif mode == 1:
                            for row in range(0, self.r):
                                self.grid[row] = [" "] * self.cols
                            for col in range(0, min(self.c + 1, self.cols)):
                                self._clear_cell(self.r, col)
                    elif cmd == "K":
                        self._pending_wrap = False
                        mode = nums[0] if nums else 0
                        if mode == 0:
                            for col in range(self.c, self.cols):
                                self._clear_cell(self.r, col)
                        elif mode == 1:
                            for col in range(0, min(self.c + 1, self.cols)):
                                self._clear_cell(self.r, col)
                        elif mode == 2:
                            self.grid[self.r] = [" "] * self.cols
                    elif cmd == "X":
                        count = nums[0] if nums else 1
                        for col in range(self.c, min(self.cols, self.c + count)):
                            self._clear_cell(self.r, col)
                    elif cmd == "L":
                        count = max(0, min(self.rows - self.r, nums[0] if nums else 1))
                        if count > 0:
                            self.grid = (
                                self.grid[: self.r]
                                + [[" "] * self.cols for _ in range(count)]
                                + self.grid[self.r : self.rows - count]
                            )
                    elif cmd == "M":
                        count = max(0, min(self.rows - self.r, nums[0] if nums else 1))
                        if count > 0:
                            self.grid = (
                                self.grid[: self.r]
                                + self.grid[self.r + count :]
                                + [[" "] * self.cols for _ in range(count)]
                            )
                    elif cmd == "S":
                        count = max(1, min(self.rows, nums[0] if nums else 1))
                        self._scroll_up(count)
                    elif cmd == "T":
                        if not params.startswith("?") and len(nums) <= 1:
                            count = max(1, min(self.rows, nums[0] if nums else 1))
                            self._scroll_down(count)
                    elif cmd == "@":
                        count = max(1, min(self.cols - self.c, nums[0] if nums else 1))
                        self._clear_cell(self.r, self.c)
                        row = self.grid[self.r]
                        row[self.c : self.c] = [" "] * count
                        del row[self.cols :]
                        if row and row[-1] == "" and len(row) >= 2:
                            row[-2] = " "
                            row[-1] = " "
                    elif cmd == "s":
                        if not params:
                            self._saved_cursor = (self.r, self.c)
                    elif cmd == "u":
                        if not params:
                            self.r = max(0, min(self.rows - 1, self._saved_cursor[0]))
                            self.c = max(0, min(self.cols - 1, self._saved_cursor[1]))
                            self._pending_wrap = False
                    elif cmd == "P":
                        count = nums[0] if nums else 1
                        end_col = min(self.cols, self.c + count)
                        for col in range(self.c, end_col):
                            self._clear_cell(self.r, col)
                        row = self.grid[self.r]
                        del row[self.c : end_col]
                        row.extend([" "] * (self.cols - len(row)))
                    elif cmd == "b":
                        count = min(self.rows * self.cols, nums[0] if nums else 1)
                        for _ in range(count):
                            self._write_char(self._last_char)
                    i += len(m.group(0))
                elif nxt == "]":
                    end = s.find("\x07", i + 2)
                    end2 = s.find("\x1b\\", i + 2)
                    if end == -1 and end2 == -1:
                        if n - i < 256:
                            self.partial = s[i:]
                            break
                        i += 2
                    elif end != -1 and (end2 == -1 or end < end2):
                        i = end + 1
                    else:
                        i = end2 + 2
                elif nxt in ("(", ")", "*", "+"):
                    if i + 2 >= n:
                        self.partial = s[i:]
                        break
                    i += 3
                elif nxt == "M":
                    self._pending_wrap = False
                    if self.r > 0:
                        self.r -= 1
                    else:
                        self._scroll_down(1)
                    i += 2
                elif nxt == "7":
                    self._saved_cursor = (self.r, self.c)
                    i += 2
                elif nxt == "8":
                    self.r = max(0, min(self.rows - 1, self._saved_cursor[0]))
                    self.c = max(0, min(self.cols - 1, self._saved_cursor[1]))
                    self._pending_wrap = False
                    i += 2
                else:
                    i += 2
            elif ch == "\r":
                self.c = 0
                self._pending_wrap = False
                i += 1
            elif ch == "\t":
                self._pending_wrap = False
                self.c = min(self.cols - 1, ((self.c // 8) + 1) * 8)
                i += 1
            elif ch == "\n":
                self._newline()
                i += 1
            elif ch == "\b":
                self._pending_wrap = False
                self.c = max(0, self.c - 1)
                i += 1
            elif ord(ch) >= 32:
                self._write_char(ch)
                i += 1
            else:
                i += 1

    def lines(self) -> list[str]:
        return [
            line.rstrip()
            for line in ("".join(row) for row in self.grid)
            if line.strip()
        ]

    def viewport_lines(self) -> list[str]:
        """Return only the current visible viewport grid rows (excluding historical scrollback)."""
        return ["".join(row).rstrip() for row in self.grid]

    def raw_lines(self) -> list[str]:
        """Return scrollback + grid rows preserving internal blank lines for paragraph reconstruction."""
        grid_rows = self.viewport_lines()
        if self.scrollback and not self._in_alt_screen:
            return [*self.scrollback, *grid_rows]
        return grid_rows

    def render(self) -> str:
        return "\n".join(self.lines())


def terminate_process_group(proc_or_pid: subprocess.Popen[bytes] | int) -> None:
    """Terminate the entire child process group without stealing Popen's waitpid status."""
    proc = proc_or_pid if isinstance(proc_or_pid, subprocess.Popen) else None
    pid = proc.pid if proc is not None else int(proc_or_pid)

    def _pgid_alive() -> bool:
        try:
            os.killpg(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True

    try:
        os.killpg(pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        return

    deadline = time.monotonic() + 1.5
    while time.monotonic() < deadline:
        leader_done = False
        if proc is not None:
            leader_done = proc.poll() is not None
        else:
            try:
                waited_pid, _ = os.waitpid(pid, os.WNOHANG)
                leader_done = waited_pid == pid
            except ChildProcessError:
                leader_done = True
        if leader_done and not _pgid_alive():
            return
        time.sleep(0.08)

    if _pgid_alive():
        try:
            os.killpg(pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    if proc is not None and proc.poll() is None:
        try:
            proc.wait(timeout=1.5)
        except subprocess.TimeoutExpired:
            pass


def read_log_safe(log_path: Path) -> str:
    if not log_path.exists():
        return ""
    return log_path.read_text(encoding="utf-8", errors="replace")


class PtySession:
    """Context-managed `agy --remote-agent` PTY session."""

    def __init__(
        self,
        agy_bin: str,
        cwd: str,
        extra_args: list[str],
        rows: int = 50,
        cols: int = 140,
        max_scrollback: int = 0,
    ) -> None:
        self.agy_bin = agy_bin
        self.cwd = cwd
        self.extra_args = extra_args
        self.rows = rows
        self.cols = cols
        self.max_scrollback = max_scrollback
        fd, tmp_log = tempfile.mkstemp(prefix="agy_pty_", suffix=".log")
        os.close(fd)
        self.log_path = Path(tmp_log)
        self.master_fd = -1
        self.proc: subprocess.Popen[bytes] | None = None
        self.term = MiniTerm(rows=rows, cols=cols, max_scrollback=max_scrollback)
        self._utf8_decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")

    def __enter__(self) -> "PtySession":
        extra_args = list(self.extra_args)
        disable_g1 = os.environ.get("AGY_DISABLE_G1_CREDITS", "").strip().lower() in (
            "1",
            "true",
            "yes",
        )
        if disable_g1 and "--settings" not in extra_args:
            extra_args.extend(["--settings", '{"useG1Credits":false}'])
        cmd = [self.agy_bin, "--log-file", str(self.log_path), "--remote-agent", *extra_args]
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env.setdefault("COLORTERM", "truecolor")
        env.setdefault("AGY_CLI_DISABLE_AUTO_UPDATE", "1")
        mfd, sfd = pty.openpty()
        try:
            fcntl.ioctl(sfd, termios.TIOCSWINSZ, struct.pack("HHHH", self.rows, self.cols, 0, 0))
            os.set_blocking(mfd, False)
            self.master_fd = mfd
            self.proc = subprocess.Popen(
                cmd,
                cwd=self.cwd,
                stdin=sfd,
                stdout=sfd,
                stderr=sfd,
                env=env,
                preexec_fn=make_pty_child_preexec(sfd, os.getpid()),
                close_fds=True,
            )
        except BaseException:
            try:
                os.close(mfd)
            except OSError:
                pass
            self.master_fd = -1
            try:
                os.close(sfd)
            except OSError:
                pass
            self.log_path.unlink(missing_ok=True)
            raise
        os.close(sfd)
        return self

    def __exit__(self, *_exc) -> None:
        if self.proc is not None:
            terminate_process_group(self.proc)
            if self.proc.poll() is None:
                try:
                    self.proc.wait(timeout=1.5)
                except subprocess.TimeoutExpired:
                    pass
        if self.master_fd >= 0:
            try:
                os.close(self.master_fd)
            except OSError:
                pass
            self.master_fd = -1
        self.log_path.unlink(missing_ok=True)

    def _drain_readable(self) -> bool:
        """Read available PTY bytes; return True if EOF/EIO (slave closed)."""
        chunks = []
        eof_seen = False
        while True:
            try:
                data = os.read(self.master_fd, 65536)
                if not data:
                    eof_seen = True
                    break
                if b"\x1b[6n" in data:
                    for _ in range(data.count(b"\x1b[6n")):
                        try:
                            os.write(self.master_fd, b"\x1b[1;1R")
                        except OSError:
                            break
                if b"\x1b[5n" in data:
                    try:
                        os.write(self.master_fd, b"\x1b[0n")
                    except OSError:
                        pass
                chunks.append(data)
                if len(data) < 65536:
                    break
            except OSError as exc:
                if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                    break
                if exc.errno == errno.EIO:
                    eof_seen = True
                    break
                raise
        if chunks:
            self.term.feed(self._utf8_decoder.decode(b"".join(chunks), final=False))
        return eof_seen

    def pump(self, seconds: float) -> None:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            remaining = max(0.0, deadline - time.monotonic())
            rlist, _, _ = select.select([self.master_fd], [], [], min(0.1, remaining))
            if rlist:
                if self._drain_readable():
                    return

    def send_bytes(self, data: bytes) -> None:
        view = memoryview(data)
        sent = 0
        deadline = time.monotonic() + max(5.0, len(view) / 1024.0 + 5.0)
        while sent < len(view):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("Timed out writing to PTY")
            rlist, wlist, _ = select.select(
                [self.master_fd], [self.master_fd], [], min(0.2, remaining)
            )
            if rlist:
                self._drain_readable()
            if wlist:
                try:
                    n = os.write(self.master_fd, view[sent : sent + 256])
                    sent += n
                except OSError as exc:
                    if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                        time.sleep(0.02)
                        continue
                    raise

    def wait_log(self, pattern: str, timeout: float = 30.0) -> str:
        deadline = time.monotonic() + timeout
        regex = re.compile(pattern, re.IGNORECASE)
        not_signed_in_since: float | None = None
        while time.monotonic() < deadline:
            self.pump(0.2)
            txt = read_log_safe(self.log_path)
            if regex.search(txt):
                return txt
            auth_state = classify_auth_screen(self.term.lines(), txt)
            if auth_state in ("login_prompt", "transient_unauth"):
                now = time.monotonic()
                if not_signed_in_since is None:
                    not_signed_in_since = now
                grace = 2.0 if auth_state == "login_prompt" else 10.0
                if now - not_signed_in_since >= grace:
                    raise RuntimeError("agy CLI is not signed in (authentication required)")
            else:
                not_signed_in_since = None
            if self.proc is not None and self.proc.poll() is not None:
                raise RuntimeError(f"agy exited early with code {self.proc.returncode}")
        raise TimeoutError(f"Timed out waiting for log pattern: {pattern}")


def probe_remote_project(agy_bin: str, project_name: str, cwd: str) -> str | None:
    """Return canonical cloud project UUID if `project_name` resolves without fallback, else None."""
    with PtySession(agy_bin=agy_bin, cwd=cwd, extra_args=[f"--project={project_name}"]) as sess:
        log_txt = sess.wait_log(r"(Using cloud project|Cloud project .* not found)", timeout=30.0)
        sess.pump(0.5)
        log_txt = read_log_safe(sess.log_path)
        if CLOUD_PROJECT_NOT_FOUND_RE.search(log_txt):
            return None
        for matched_name, matched_id in USING_CLOUD_PROJECT_RE.findall(log_txt):
            if matched_name.strip().lower() == project_name.strip().lower():
                return matched_id
        return None


def find_repo_line(lines: list[str], github_repo: str) -> str | None:
    token_re = re.compile(
        rf"(?:\[\s\]|\[[^\s\]]\])\s+{re.escape(github_repo)}(?![A-Za-z0-9._/-])",
        re.IGNORECASE,
    )
    for line in lines:
        if token_re.search(line):
            return line

    # Fallback when MiniTerm leaves right-edge TUI hint residue (e.g. `esc Cancel` -> `c Cancel`)
    # directly abutting a long repo name without a separating space.
    fallback_re = re.compile(
        rf"(?:\[\s\]|\[[^\s\]]\])\s+{re.escape(github_repo)}(.*)$",
        re.IGNORECASE,
    )
    fallback_matches: list[str] = []
    for line in lines:
        m = fallback_re.search(line)
        if not m:
            continue
        tail = m.group(1).rstrip()
        # Reject genuine longer repo names (e.g. `repo-v2` or `foobar` with no TUI whitespace)
        if not tail or tail[0] in "-_./":
            continue
        if re.search(r"\s+\S", tail):
            fallback_matches.append(line)
    if len(fallback_matches) == 1:
        return fallback_matches[0]
    return None


def line_has_cursor(line: str) -> bool:
    stripped = line.lstrip()
    return stripped.startswith("> ") and bool(stripped[2:].strip())


def create_remote_project(
    agy_bin: str,
    project_name: str,
    github_repo: str,
) -> dict:
    """Create one Antigravity Remote Project linked to `github_repo` and verify its UUID."""
    if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$", project_name):
        raise ValueError(f"Unsafe remote project name: {project_name!r}")
    parent_tmp = Path(tempfile.mkdtemp(prefix="agy-proj-"))
    proj_dir = (parent_tmp / project_name).resolve()
    if proj_dir.parent != parent_tmp.resolve():
        shutil.rmtree(parent_tmp, ignore_errors=True)
        raise ValueError(f"Path traversal blocked for project name: {project_name!r}")
    proj_dir.mkdir(parents=True, exist_ok=True)
    try:
        existing_id = probe_remote_project(agy_bin, project_name, str(proj_dir))
        if existing_id:
            return {
                "name": project_name,
                "id": existing_id,
                "githubRepo": github_repo,
                "status": "existing",
            }

        with PtySession(agy_bin=agy_bin, cwd=str(proj_dir), extra_args=[]) as sess:
            sess.wait_log(r"Cloud projects:", timeout=30.0)
            ui_deadline = time.monotonic() + 6.0
            while time.monotonic() < ui_deadline:
                sess.pump(0.3)
                screen = sess.term.render()
                if (
                    "Do you trust the contents of this project?" in screen
                    or "Yes, I trust this folder" in screen
                ):
                    sess.send_bytes(b"\r")
                    sess.pump(1.2)
                    screen = sess.term.render()
                if "remote workspace" in screen or "Antigravity CLI" in screen:
                    break
            sess.pump(1.0)
            screen = sess.term.render()
            if "esc to dismiss" in screen.lower():
                sess.send_bytes(b"\x1b")
                sess.pump(0.4)

            sess.send_bytes(b"/projects")
            sess.pump(0.4)
            sess.send_bytes(b"\r")

            deadline = time.monotonic() + 10.0
            while time.monotonic() < deadline:
                sess.pump(0.25)
                if "+ New project..." in sess.term.render():
                    break
            else:
                raise RuntimeError(
                    f"Did not reach /projects modal for {project_name}:\n{sess.term.render()}"
                )

            sess.send_bytes(b"\r")
            deadline = time.monotonic() + 8.0
            while time.monotonic() < deadline:
                sess.pump(0.2)
                if "Project Name *" in sess.term.render():
                    break
            else:
                raise RuntimeError(
                    f"Did not reach New Project form for {project_name}:\n{sess.term.render()}"
                )

            screen = sess.term.render()
            if f"└─ {project_name}" not in screen:
                raise RuntimeError(
                    f"Pre-filled project name mismatch (expected '└─ {project_name}'):\n{screen}"
                )

            sess.send_bytes(b"\x1b[C")
            deadline = time.monotonic() + 12.0
            while time.monotonic() < deadline:
                sess.pump(0.25)
                lines = sess.term.lines()
                gh_line = next((l for l in lines if "GitHub" in l), "")
                if gh_line and "Connected" in gh_line and "Checking" not in gh_line:
                    break
            else:
                raise RuntimeError(
                    f"GitHub connection did not report Connected:\n{sess.term.render()}"
                )

            # Collapse Google Drive if currently selected & expanded so GitHub list stays visible
            drive_line = next((l for l in sess.term.lines() if "Google Drive" in l), "")
            if line_has_cursor(drive_line) and "▾" in drive_line:
                sess.send_bytes(b"\r")
                sess.pump(0.5)

            sess.send_bytes(github_repo.encode("utf-8"))
            sess.pump(1.2)

            # Ensure GitHub section is expanded if collapsed (`▸ GitHub`)
            for _ in range(4):
                gh_line = next((l for l in sess.term.lines() if "GitHub" in l), "")
                if "▾ GitHub" in gh_line:
                    break
                if line_has_cursor(gh_line) and "▸ GitHub" in gh_line:
                    sess.send_bytes(b"\r")
                    sess.pump(0.6)
                    break
                sess.send_bytes(b"\x1b[B")
                sess.pump(0.25)

            # Ensure Filter line rendered before inspecting list items
            sess.pump(0.4)

            # Move cursor step-by-step onto the exact target repo row, waiting for each redraw
            def picker_slice(lines_all: list[str]) -> list[str]:
                anchor = next(
                    (
                        idx
                        for idx, l in enumerate(lines_all)
                        if "Filter:" in l or "Type to filter resources" in l or "Connections" in l
                    ),
                    -1,
                )
                return lines_all[anchor + 1 :] if anchor >= 0 else lines_all

            def current_cursor_sig() -> str:
                return next(
                    (l.strip() for l in picker_slice(sess.term.lines()) if line_has_cursor(l)),
                    "",
                )

            target_selected = False
            for _ in range(25):
                lines_now = picker_slice(sess.term.lines())
                repo_line = find_repo_line(lines_now, github_repo)
                if repo_line and line_has_cursor(repo_line):
                    target_selected = True
                    break
                cur_sig = current_cursor_sig()
                cur_idx = next(
                    (idx for idx, l in enumerate(lines_now) if line_has_cursor(l)),
                    -1,
                )
                repo_idx = next(
                    (idx for idx, l in enumerate(lines_now) if l == repo_line),
                    -1,
                )
                key = b"\x1b[A" if (cur_idx >= 0 and repo_idx >= 0 and cur_idx > repo_idx) else b"\x1b[B"
                sess.send_bytes(key)
                move_deadline = time.monotonic() + 1.2
                while time.monotonic() < move_deadline:
                    sess.pump(0.1)
                    if current_cursor_sig() != cur_sig:
                        break

            if not target_selected:
                raise RuntimeError(
                    f"Could not select GitHub repo '{github_repo}' in Connections picker:\n{sess.term.render()}"
                )
            sess.pump(0.2)

            # Toggle checkbox (try Space first, fallback to Enter if still unchecked `[ ]`)
            sess.send_bytes(b" ")
            sess.pump(0.5)
            repo_line = find_repo_line(sess.term.lines(), github_repo) or ""
            if "[ ]" in repo_line:
                sess.send_bytes(b"\r")
                sess.pump(0.5)
                repo_line = find_repo_line(sess.term.lines(), github_repo) or ""

            if not repo_line or "[ ]" in repo_line or not CHECKED_MARK_RE.search(repo_line):
                sess.send_bytes(b"\x1b\x1b\x1b")
                sess.pump(0.3)
                raise RuntimeError(
                    f"Safety gate blocked creation: checkbox for '{github_repo}' is not checked (line={repo_line!r}):\n{sess.term.render()}"
                )

            # Ctrl+S to submit creation
            sess.send_bytes(b"\x13")
            deadline = time.monotonic() + 12.0
            while time.monotonic() < deadline:
                sess.pump(0.3)
                scr = sess.term.render()
                if "Projects › New Project" not in scr or f"● {project_name}" in scr:
                    break
            else:
                raise RuntimeError(
                    f"Timed out waiting for project '{project_name}' creation confirmation:\n{sess.term.render()}"
                )
            sess.pump(1.0)

        created_id = None
        for _attempt in range(3):
            created_id = probe_remote_project(agy_bin, project_name, str(proj_dir))
            if created_id:
                break
            time.sleep(1.0)

        if not created_id:
            raise RuntimeError(
                f"Created '{project_name}' via TUI, but follow-up `--project {project_name}` probe could not resolve its UUID"
            )

        return {
            "name": project_name,
            "id": created_id,
            "githubRepo": github_repo,
            "status": "created",
        }
    finally:
        shutil.rmtree(parent_tmp, ignore_errors=True)


def main() -> int:
    install_termination_handlers()
    parser = argparse.ArgumentParser(
        description="Provision Antigravity Remote Projects linked to GitHub repositories"
    )
    parser.add_argument("--agy-bin", default="agy")
    parser.add_argument("--spec", default="", help="JSON array of {name, repo} objects")
    parser.add_argument("--spec-file", default="", help="Path to JSON array file")
    parser.add_argument("--dry-run", action="store_true", help="Only probe existing projects without creating")
    args = parser.parse_args()

    if args.spec_file:
        specs = json.loads(Path(args.spec_file).read_text(encoding="utf-8"))
    elif args.spec:
        specs = json.loads(args.spec)
    else:
        raise SystemExit("Either --spec or --spec-file is required")

    results = []
    for item in specs:
        name = str(item["name"]).strip()
        repo = str(item["repo"]).strip()
        if args.dry_run:
            tmp = tempfile.mkdtemp(prefix="agy-dry-")
            try:
                existing_id = probe_remote_project(args.agy_bin, name, tmp)
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
            results.append(
                {
                    "name": name,
                    "id": existing_id,
                    "githubRepo": repo,
                    "status": "existing" if existing_id else "missing",
                }
            )
        else:
            res = create_remote_project(args.agy_bin, name, repo)
            print(f"[provision] {res['name']} -> {res['id']} ({res['status']})", file=sys.stderr, flush=True)
            results.append(res)

    print(json.dumps(results, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

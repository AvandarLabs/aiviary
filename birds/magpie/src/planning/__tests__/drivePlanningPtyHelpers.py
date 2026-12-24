"""Low-level POSIX PTY I/O, draining, and process-group reaping helpers."""

from __future__ import annotations

import codecs
from dataclasses import dataclass, field
import errno
import fcntl
import os
import re
import select
import signal
import subprocess
import termios
import time
from typing import Any

MAX_CAPTURE_BYTES = 4 * 1024 * 1024
READ_CHUNK_BYTES = 4096
SIGNAL_GRACE_SECONDS = 6.0
KILL_WAIT_SECONDS = 2.0
DRAIN_GRACE_SECONDS = 0.5

ANSI_ESCAPE_RE = re.compile(
    r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"
)
ANSI_INCOMPLETE_TAIL_RE = re.compile(
    r"\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*)?$"
)


class OuterTerminateError(BaseException):
    """Raised on outer SIGTERM/SIGINT so finally reaps the child session."""

    def __init__(self, signum: int) -> None:
        super().__init__(f"Received signal {signum}")
        self.signum = signum


@dataclass
class PtyConfig:
    argv: list[str]
    cwd: str
    env: dict[str, str]
    timeout_ms: int
    rows: int
    cols: int
    steps: list[dict[str, Any]]
    slave_mode: int | None


@dataclass
class PtyLoopState:
    proc: subprocess.Popen[bytes]
    master_fd: int
    stdout_fd: int
    steps: list[dict[str, Any]]
    deadline: float
    stderr_buf: bytearray = field(default_factory=bytearray)
    stdout_buf: bytearray = field(default_factory=bytearray)
    stderr_decoder: Any = field(
        default_factory=lambda: codecs.getincrementaldecoder("utf-8")("replace")
    )
    raw_stderr_text: str = ""
    stripped_stderr: str = ""
    search_cursor: int = 0
    step_index: int = 0
    step_matched_at: float | None = None
    timed_out: bool = False
    script_error: str | None = None
    master_eof: bool = False
    stdout_eof: bool = False


def strip_ansi(text: str) -> str:
    without_complete = ANSI_ESCAPE_RE.sub("", text)
    return ANSI_INCOMPLETE_TAIL_RE.sub("", without_complete)


def termios_to_dict(attrs: list[Any]) -> dict[str, int]:
    return {
        "iflag": int(attrs[0]),
        "oflag": int(attrs[1]),
        "cflag": int(attrs[2]),
        "lflag": int(attrs[3]),
    }


def attach_controlling_tty() -> None:
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)


def close_fd_safely(fd: int) -> None:
    try:
        os.close(fd)
    except OSError:
        return


def signal_group(pid: int, sig: int) -> None:
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        return


def force_reap_process_group(proc: subprocess.Popen[bytes]) -> None:
    """Terminates and reaps the child session if still alive."""
    if proc.poll() is not None:
        return
    signal_group(proc.pid, signal.SIGTERM)
    try:
        proc.wait(timeout=SIGNAL_GRACE_SECONDS)
        return
    except subprocess.TimeoutExpired:
        pass
    signal_group(proc.pid, signal.SIGKILL)
    try:
        proc.wait(timeout=KILL_WAIT_SECONDS)
    except subprocess.TimeoutExpired:
        return


def write_all_nonblocking(fd: int, data: bytes, deadline: float) -> None:
    view = memoryview(data)
    written = 0
    while written < len(view):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Timed out writing scripted keys to PTY master.")
        _, writable, _ = select.select([], [fd], [], min(0.1, remaining))
        if not writable:
            continue
        try:
            count = os.write(fd, view[written:])
            if count <= 0:
                raise OSError("PTY master write returned zero bytes.")
            written += count
        except BlockingIOError:
            continue


def _drain_fd_once(
    fd: int, buf: bytearray, cap_bytes: int
) -> tuple[bytes, bool, bool]:
    """Reads up to one bounded chunk. Returns (chunk, eof, overflow)."""
    try:
        chunk = os.read(fd, READ_CHUNK_BYTES)
    except BlockingIOError:
        return b"", False, False
    except OSError as exc:
        if exc.errno in (errno.EIO, errno.EBADF):
            return b"", True, False
        raise
    if not chunk:
        return b"", True, False
    if len(buf) + len(chunk) > cap_bytes:
        return b"", True, True
    buf.extend(chunk)
    return chunk, False, False


def active_watch_fds(state: PtyLoopState) -> list[int]:
    watch_fds: list[int] = []
    if not state.master_eof:
        watch_fds.append(state.master_fd)
    if not state.stdout_eof:
        watch_fds.append(state.stdout_fd)
    return watch_fds


def read_ready_fds(state: PtyLoopState, ready: list[int]) -> str | None:
    for fd in ready:
        if fd == state.master_fd:
            chunk, state.master_eof, overflow = _drain_fd_once(
                state.master_fd, state.stderr_buf, MAX_CAPTURE_BYTES
            )
            if chunk:
                state.raw_stderr_text += state.stderr_decoder.decode(
                    chunk, final=False
                )
                state.stripped_stderr = strip_ansi(state.raw_stderr_text)
            if overflow:
                return "PTY stderr capture exceeded 4 MiB cap."
        elif fd == state.stdout_fd:
            _, state.stdout_eof, overflow = _drain_fd_once(
                state.stdout_fd, state.stdout_buf, MAX_CAPTURE_BYTES
            )
            if overflow:
                return "PTY stdout capture exceeded 4 MiB cap."
    return None


def drain_remaining(state: PtyLoopState) -> None:
    drain_deadline = time.monotonic() + DRAIN_GRACE_SECONDS
    while time.monotonic() < drain_deadline:
        watch_fds = active_watch_fds(state)
        if not watch_fds:
            return
        remaining = max(0.0, drain_deadline - time.monotonic())
        ready, _, _ = select.select(watch_fds, [], [], min(0.05, remaining))
        if not ready:
            continue
        overflow_error = read_ready_fds(state, ready)
        if overflow_error is not None and state.script_error is None:
            state.script_error = overflow_error
            return


def reap_with_drain(state: PtyLoopState) -> None:
    signal_group(state.proc.pid, signal.SIGTERM)
    term_deadline = time.monotonic() + SIGNAL_GRACE_SECONDS
    while state.proc.poll() is None and time.monotonic() < term_deadline:
        watch_fds = active_watch_fds(state)
        if not watch_fds:
            time.sleep(0.02)
            continue
        ready, _, _ = select.select(watch_fds, [], [], 0.05)
        if ready:
            read_ready_fds(state, ready)
    if state.proc.poll() is None:
        signal_group(state.proc.pid, signal.SIGKILL)
        try:
            state.proc.wait(timeout=KILL_WAIT_SECONDS)
        except subprocess.TimeoutExpired:
            return

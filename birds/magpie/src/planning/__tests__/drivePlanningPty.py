"""Controlled real-PTY driver for Magpie planning terminal integration tests.

Launches the exact Node argv (including the cliFixture preload) with a POSIX
PTY slave bound to stdin and stderr while piping stdout separately. Waits for
visible prompt substrings with bounded reads, sends scripted keystrokes,
compares termios flags before and after exit, drains both streams, and reaps
the child session on timeout, exceptions, or outer termination signals.
"""

from __future__ import annotations

import codecs
from dataclasses import dataclass, field
import errno
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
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


class _OuterTerminateError(BaseException):
    """Raised on outer SIGTERM/SIGINT so finally reaps the child session."""

    def __init__(self, signum: int) -> None:
        super().__init__(f"Received signal {signum}")
        self.signum = signum


@dataclass
class _PtyConfig:
    argv: list[str]
    cwd: str
    env: dict[str, str]
    timeout_ms: int
    rows: int
    cols: int
    steps: list[dict[str, Any]]


@dataclass
class _PtyLoopState:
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


def _on_outer_terminate(signum: int, _frame: Any) -> None:
    raise _OuterTerminateError(signum)


def _strip_ansi(text: str) -> str:
    without_complete = ANSI_ESCAPE_RE.sub("", text)
    return ANSI_INCOMPLETE_TAIL_RE.sub("", without_complete)


def _termios_to_dict(attrs: list[Any]) -> dict[str, int]:
    return {
        "iflag": int(attrs[0]),
        "oflag": int(attrs[1]),
        "cflag": int(attrs[2]),
        "lflag": int(attrs[3]),
    }


def _attach_controlling_tty() -> None:
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)


def _close_fd_safely(fd: int) -> None:
    try:
        os.close(fd)
    except OSError:
        return


def _signal_group(pid: int, sig: int) -> None:
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        return


def _force_reap_process_group(proc: subprocess.Popen[bytes]) -> None:
    """Terminates and reaps the child session if still alive."""
    if proc.poll() is not None:
        return
    _signal_group(proc.pid, signal.SIGTERM)
    try:
        proc.wait(timeout=SIGNAL_GRACE_SECONDS)
        return
    except subprocess.TimeoutExpired:
        pass
    _signal_group(proc.pid, signal.SIGKILL)
    try:
        proc.wait(timeout=KILL_WAIT_SECONDS)
    except subprocess.TimeoutExpired:
        return


def _write_all_nonblocking(fd: int, data: bytes, deadline: float) -> None:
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


def _active_watch_fds(state: _PtyLoopState) -> list[int]:
    watch_fds: list[int] = []
    if not state.master_eof:
        watch_fds.append(state.master_fd)
    if not state.stdout_eof:
        watch_fds.append(state.stdout_fd)
    return watch_fds


def _read_ready_fds(
    state: _PtyLoopState, ready: list[int]
) -> str | None:
    for fd in ready:
        if fd == state.master_fd:
            chunk, state.master_eof, overflow = _drain_fd_once(
                state.master_fd, state.stderr_buf, MAX_CAPTURE_BYTES
            )
            if chunk:
                state.raw_stderr_text += state.stderr_decoder.decode(
                    chunk, final=False
                )
                state.stripped_stderr = _strip_ansi(state.raw_stderr_text)
            if overflow:
                return "PTY stderr capture exceeded 4 MiB cap."
        elif fd == state.stdout_fd:
            _, state.stdout_eof, overflow = _drain_fd_once(
                state.stdout_fd, state.stdout_buf, MAX_CAPTURE_BYTES
            )
            if overflow:
                return "PTY stdout capture exceeded 4 MiB cap."
    return None


def _drain_remaining(state: _PtyLoopState) -> None:
    drain_deadline = time.monotonic() + DRAIN_GRACE_SECONDS
    while time.monotonic() < drain_deadline:
        watch_fds = _active_watch_fds(state)
        if not watch_fds:
            return
        remaining = max(0.0, drain_deadline - time.monotonic())
        ready, _, _ = select.select(watch_fds, [], [], min(0.05, remaining))
        if not ready:
            continue
        overflow_error = _read_ready_fds(state, ready)
        if overflow_error is not None and state.script_error is None:
            state.script_error = overflow_error
            return


def _reap_with_drain(state: _PtyLoopState) -> None:
    _signal_group(state.proc.pid, signal.SIGTERM)
    term_deadline = time.monotonic() + SIGNAL_GRACE_SECONDS
    while state.proc.poll() is None and time.monotonic() < term_deadline:
        watch_fds = _active_watch_fds(state)
        if not watch_fds:
            time.sleep(0.02)
            continue
        ready, _, _ = select.select(watch_fds, [], [], 0.05)
        if ready:
            _read_ready_fds(state, ready)
    if state.proc.poll() is None:
        _signal_group(state.proc.pid, signal.SIGKILL)
        try:
            state.proc.wait(timeout=KILL_WAIT_SECONDS)
        except subprocess.TimeoutExpired:
            return


def _execute_step_action(
    step: dict[str, Any], master_fd: int, deadline: float
) -> None:
    file_spec = step.get("writeFile")
    if isinstance(file_spec, dict):
        target_path = str(file_spec["path"])
        content = str(file_spec["content"])
        with open(target_path, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
    send_text = step.get("send")
    if isinstance(send_text, str) and len(send_text) > 0:
        _write_all_nonblocking(master_fd, send_text.encode("utf-8"), deadline)


def _match_step_ready(
    state: _PtyLoopState, step: dict[str, Any]
) -> tuple[bool, int]:
    wait_for = step.get("waitFor")
    next_cursor = state.search_cursor
    if isinstance(wait_for, str) and len(wait_for) > 0:
        found = state.stripped_stderr.find(wait_for, state.search_cursor)
        if found == -1:
            return False, state.search_cursor
        next_cursor = found + len(wait_for)
    wait_for_file = step.get("waitForFile")
    if isinstance(wait_for_file, str) and len(wait_for_file) > 0:
        if not os.path.exists(wait_for_file):
            return False, state.search_cursor
    return True, next_cursor


def _advance_steps(state: _PtyLoopState) -> None:
    while state.step_index < len(state.steps):
        current_step = state.steps[state.step_index]
        if state.step_matched_at is None:
            is_ready, next_cursor = _match_step_ready(state, current_step)
            if not is_ready:
                return
            state.search_cursor = next_cursor
            state.step_matched_at = time.monotonic()
        delay_ms = int(current_step.get("delayMs", 0))
        if (time.monotonic() - state.step_matched_at) * 1000.0 < delay_ms:
            return
        _execute_step_action(current_step, state.master_fd, state.deadline)
        state.step_index += 1
        state.step_matched_at = None


def _run_event_loop(state: _PtyLoopState) -> None:
    while True:
        if time.monotonic() >= state.deadline:
            state.timed_out = True
            return
        _advance_steps(state)
        exited = state.proc.poll() is not None
        watch_fds = _active_watch_fds(state)
        if exited and not watch_fds:
            return
        if not watch_fds:
            time.sleep(0.02)
            continue
        wait_slice = min(0.025, max(0.005, state.deadline - time.monotonic()))
        ready, _, _ = select.select(watch_fds, [], [], wait_slice)
        overflow_error = _read_ready_fds(state, ready)
        if overflow_error is not None:
            state.script_error = overflow_error
            state.timed_out = True
            return
        if exited and not ready:
            return


def _finalize_process(state: _PtyLoopState) -> None:
    if state.timed_out and state.proc.poll() is None:
        _reap_with_drain(state)
    elif state.proc.poll() is None:
        try:
            state.proc.wait(timeout=SIGNAL_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            state.timed_out = True
            _reap_with_drain(state)
    _drain_remaining(state)


def _decode_signal_name(
    returncode: int | None,
) -> tuple[int | None, str | None]:
    if returncode is None:
        return None, None
    if returncode >= 0:
        return returncode, None
    try:
        return None, signal.Signals(-returncode).name
    except ValueError:
        return None, f"SIG{-returncode}"


def _parse_pty_config(raw: dict[str, Any]) -> _PtyConfig:
    raw_env = raw.get("env", {})
    return _PtyConfig(
        argv=[str(item) for item in raw["argv"]],
        cwd=str(raw["cwd"]),
        env={str(k): str(v) for k, v in raw_env.items() if v is not None},
        timeout_ms=int(raw.get("timeoutMs", 20000)),
        rows=int(raw.get("rows", 30)),
        cols=int(raw.get("cols", 120)),
        steps=list(raw.get("steps", [])),
    )


def _spawn_pty_child(
    config: _PtyConfig,
) -> tuple[subprocess.Popen[bytes], int, dict[str, int]]:
    master_fd, slave_fd = pty.openpty()
    proc: subprocess.Popen[bytes] | None = None
    try:
        fcntl.ioctl(
            slave_fd,
            termios.TIOCSWINSZ,
            struct.pack("HHHH", config.rows, config.cols, 0, 0),
        )
        termios_before = _termios_to_dict(termios.tcgetattr(master_fd))
        proc = subprocess.Popen(
            config.argv,
            cwd=config.cwd,
            env=config.env,
            stdin=slave_fd,
            stderr=slave_fd,
            stdout=subprocess.PIPE,
            preexec_fn=_attach_controlling_tty,
            close_fds=True,
        )
    except BaseException:
        _close_fd_safely(master_fd)
        raise
    finally:
        _close_fd_safely(slave_fd)
    return proc, master_fd, termios_before


def _build_pty_result(
    state: _PtyLoopState,
    termios_before: dict[str, int],
    termios_after: dict[str, int],
) -> dict[str, Any]:
    script_error = state.script_error
    if (
        script_error is None
        and not state.timed_out
        and state.step_index < len(state.steps)
    ):
        script_error = (
            f"Process exited before completing PTY step "
            f"{state.step_index + 1}/{len(state.steps)}."
        )
    code, sig_name = _decode_signal_name(state.proc.returncode)
    return {
        "code": code,
        "signal": sig_name,
        "timedOut": state.timed_out,
        "stdout": state.stdout_buf.decode("utf-8", errors="replace"),
        "stderr": state.stderr_buf.decode("utf-8", errors="replace"),
        "termiosBefore": termios_before,
        "termiosAfter": termios_after,
        "termiosRestored": termios_before == termios_after,
        "stepsCompleted": state.step_index,
        "scriptError": script_error,
    }


def _cleanup_pty_resources(
    proc: subprocess.Popen[bytes], master_fd: int
) -> None:
    prev_term = signal.signal(signal.SIGTERM, signal.SIG_IGN)
    prev_int = signal.signal(signal.SIGINT, signal.SIG_IGN)
    try:
        if proc.poll() is None:
            _force_reap_process_group(proc)
        if proc.stdout is not None:
            try:
                proc.stdout.close()
            except OSError:
                pass
        _close_fd_safely(master_fd)
    finally:
        signal.signal(signal.SIGTERM, prev_term)
        signal.signal(signal.SIGINT, prev_int)


def _run_pty_session(raw_config: dict[str, Any]) -> dict[str, Any]:
    config = _parse_pty_config(raw_config)
    proc, master_fd, termios_before = _spawn_pty_child(config)
    assert proc.stdout is not None
    stdout_fd = proc.stdout.fileno()
    os.set_blocking(master_fd, False)
    os.set_blocking(stdout_fd, False)
    deadline = time.monotonic() + max(0.1, config.timeout_ms / 1000.0)
    state = _PtyLoopState(
        proc=proc,
        master_fd=master_fd,
        stdout_fd=stdout_fd,
        steps=config.steps,
        deadline=deadline,
    )
    try:
        _run_event_loop(state)
        _finalize_process(state)
        termios_after = _termios_to_dict(termios.tcgetattr(master_fd))
    finally:
        _cleanup_pty_resources(proc, master_fd)
    return _build_pty_result(state, termios_before, termios_after)


def main() -> int:
    signal.signal(signal.SIGTERM, _on_outer_terminate)
    signal.signal(signal.SIGINT, _on_outer_terminate)
    try:
        config = json.loads(sys.stdin.read())
        result = _run_pty_session(config)
    except _OuterTerminateError as exc:
        return 128 + exc.signum
    sys.stdout.write(json.dumps(result))
    sys.stdout.write("\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

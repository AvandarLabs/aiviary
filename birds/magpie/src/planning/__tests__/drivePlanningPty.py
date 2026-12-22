"""Controlled real-PTY driver for Magpie planning terminal integration tests.

Launches the exact Node argv (including the cliFixture preload) with a POSIX
PTY slave bound to stdin and stderr while piping stdout separately. Waits for
visible prompt substrings with bounded reads, sends scripted keystrokes or
signals, compares termios flags before and after exit, drains both streams,
and reaps the child process group on timeout.
"""

from __future__ import annotations

import codecs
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
SIGNAL_GRACE_SECONDS = 2.0
DRAIN_GRACE_SECONDS = 0.5
DEFAULT_POST_MATCH_DELAY_MS = 25

ANSI_ESCAPE_RE = re.compile(
    r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"
)


def _strip_ansi(text: str) -> str:
    return ANSI_ESCAPE_RE.sub("", text)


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


def _signal_group(pid: int, sig: int) -> None:
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        return


def _drain_fd_once(fd: int, buf: bytearray, cap_bytes: int) -> tuple[bytes, bool, bool]:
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


def _drain_remaining(
    master_fd: int,
    stdout_fd: int,
    stderr_buf: bytearray,
    stdout_buf: bytearray,
    master_eof: bool,
    stdout_eof: bool,
) -> tuple[bool, bool, bool]:
    overflow = False
    drain_deadline = time.monotonic() + DRAIN_GRACE_SECONDS
    while (not master_eof or not stdout_eof) and time.monotonic() < drain_deadline:
        watch_fds: list[int] = []
        if not master_eof:
            watch_fds.append(master_fd)
        if not stdout_eof:
            watch_fds.append(stdout_fd)
        remaining = max(0.0, drain_deadline - time.monotonic())
        ready, _, _ = select.select(watch_fds, [], [], min(0.05, remaining))
        if not ready:
            continue
        for fd in ready:
            if fd == master_fd:
                _, master_eof, hit = _drain_fd_once(
                    master_fd, stderr_buf, MAX_CAPTURE_BYTES
                )
                overflow = overflow or hit
            elif fd == stdout_fd:
                _, stdout_eof, hit = _drain_fd_once(
                    stdout_fd, stdout_buf, MAX_CAPTURE_BYTES
                )
                overflow = overflow or hit
    return master_eof, stdout_eof, overflow


def _reap_on_timeout(
    proc: subprocess.Popen[bytes],
    master_fd: int,
    stdout_fd: int,
    stderr_buf: bytearray,
    stdout_buf: bytearray,
    master_eof: bool,
    stdout_eof: bool,
) -> tuple[bool, bool]:
    _signal_group(proc.pid, signal.SIGTERM)
    term_deadline = time.monotonic() + SIGNAL_GRACE_SECONDS
    while proc.poll() is None and time.monotonic() < term_deadline:
        watch_fds = [
            fd
            for fd, is_eof in ((master_fd, master_eof), (stdout_fd, stdout_eof))
            if not is_eof
        ]
        if not watch_fds:
            time.sleep(0.02)
            continue
        ready, _, _ = select.select(watch_fds, [], [], 0.05)
        for fd in ready:
            if fd == master_fd:
                _, master_eof, _ = _drain_fd_once(
                    master_fd, stderr_buf, MAX_CAPTURE_BYTES
                )
            elif fd == stdout_fd:
                _, stdout_eof, _ = _drain_fd_once(
                    stdout_fd, stdout_buf, MAX_CAPTURE_BYTES
                )
    if proc.poll() is None:
        _signal_group(proc.pid, signal.SIGKILL)
        try:
            proc.wait(timeout=SIGNAL_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            pass
    return master_eof, stdout_eof


def _execute_step_action(
    step: dict[str, Any],
    master_fd: int,
    proc: subprocess.Popen[bytes],
    deadline: float,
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
    sig_name = step.get("signal")
    if sig_name == "SIGINT":
        _signal_group(proc.pid, signal.SIGINT)
    elif sig_name == "SIGTERM":
        _signal_group(proc.pid, signal.SIGTERM)


def _decode_signal_name(returncode: int | None) -> tuple[int | None, str | None]:
    if returncode is None:
        return None, None
    if returncode >= 0:
        return returncode, None
    try:
        return None, signal.Signals(-returncode).name
    except ValueError:
        return None, f"SIG{-returncode}"


def _run_pty_session(config: dict[str, Any]) -> dict[str, Any]:
    argv = [str(item) for item in config["argv"]]
    cwd = str(config["cwd"])
    raw_env = config.get("env", {})
    env = {str(k): str(v) for k, v in raw_env.items() if v is not None}
    timeout_ms = int(config.get("timeoutMs", 20000))
    rows = int(config.get("rows", 30))
    cols = int(config.get("cols", 120))
    steps: list[dict[str, Any]] = list(config.get("steps", []))

    master_fd, slave_fd = pty.openpty()
    proc: subprocess.Popen[bytes] | None = None
    try:
        fcntl.ioctl(
            slave_fd,
            termios.TIOCSWINSZ,
            struct.pack("HHHH", rows, cols, 0, 0),
        )
        termios_before = _termios_to_dict(termios.tcgetattr(master_fd))
        proc = subprocess.Popen(
            argv,
            cwd=cwd,
            env=env,
            stdin=slave_fd,
            stderr=slave_fd,
            stdout=subprocess.PIPE,
            preexec_fn=_attach_controlling_tty,
            close_fds=True,
        )
    finally:
        try:
            os.close(slave_fd)
        except OSError:
            pass

    assert proc.stdout is not None
    stdout_fd = proc.stdout.fileno()
    os.set_blocking(master_fd, False)
    os.set_blocking(stdout_fd, False)

    stderr_buf = bytearray()
    stdout_buf = bytearray()
    stderr_decoder = codecs.getincrementaldecoder("utf-8")("replace")
    stripped_stderr = ""
    search_cursor = 0
    step_index = 0
    step_matched_at: float | None = None
    timed_out = False
    script_error: str | None = None
    master_eof = False
    stdout_eof = False
    deadline = time.monotonic() + max(0.1, timeout_ms / 1000.0)

    try:
        while True:
            now = time.monotonic()
            if now >= deadline:
                timed_out = True
                break

            while step_index < len(steps):
                current_step = steps[step_index]
                if step_matched_at is None:
                    wait_for = current_step.get("waitFor")
                    wait_for_file = current_step.get("waitForFile")
                    text_ready = True
                    next_cursor = search_cursor
                    if isinstance(wait_for, str) and len(wait_for) > 0:
                        found = stripped_stderr.find(wait_for, search_cursor)
                        if found == -1:
                            text_ready = False
                        else:
                            next_cursor = found + len(wait_for)
                    file_ready = (
                        True
                        if not isinstance(wait_for_file, str) or not wait_for_file
                        else os.path.exists(wait_for_file)
                    )
                    if not (text_ready and file_ready):
                        break
                    search_cursor = next_cursor
                    step_matched_at = time.monotonic()

                default_delay = (
                    DEFAULT_POST_MATCH_DELAY_MS
                    if current_step.get("waitFor")
                    else 0
                )
                delay_ms = int(current_step.get("delayMs", default_delay))
                if (time.monotonic() - step_matched_at) * 1000.0 < delay_ms:
                    break
                _execute_step_action(current_step, master_fd, proc, deadline)
                step_index += 1
                step_matched_at = None

            exited = proc.poll() is not None
            if exited and master_eof and stdout_eof:
                break

            watch_fds: list[int] = []
            if not master_eof:
                watch_fds.append(master_fd)
            if not stdout_eof:
                watch_fds.append(stdout_fd)
            if not watch_fds:
                if exited:
                    break
                time.sleep(0.02)
                continue

            wait_slice = min(0.025, max(0.005, deadline - time.monotonic()))
            ready, _, _ = select.select(watch_fds, [], [], wait_slice)
            for fd in ready:
                if fd == master_fd:
                    chunk, master_eof, overflow = _drain_fd_once(
                        master_fd, stderr_buf, MAX_CAPTURE_BYTES
                    )
                    if chunk:
                        decoded = stderr_decoder.decode(chunk, final=False)
                        stripped_stderr += _strip_ansi(decoded)
                    if overflow:
                        script_error = "PTY stderr capture exceeded 4 MiB cap."
                        timed_out = True
                        break
                elif fd == stdout_fd:
                    _, stdout_eof, overflow = _drain_fd_once(
                        stdout_fd, stdout_buf, MAX_CAPTURE_BYTES
                    )
                    if overflow:
                        script_error = "PTY stdout capture exceeded 4 MiB cap."
                        timed_out = True
                        break
            if timed_out:
                break
            if exited and not ready:
                break

        if timed_out and proc.poll() is None:
            master_eof, stdout_eof = _reap_on_timeout(
                proc,
                master_fd,
                stdout_fd,
                stderr_buf,
                stdout_buf,
                master_eof,
                stdout_eof,
            )
        elif proc.poll() is None:
            try:
                proc.wait(timeout=SIGNAL_GRACE_SECONDS)
            except subprocess.TimeoutExpired:
                timed_out = True
                master_eof, stdout_eof = _reap_on_timeout(
                    proc,
                    master_fd,
                    stdout_fd,
                    stderr_buf,
                    stdout_buf,
                    master_eof,
                    stdout_eof,
                )

        _, _, drain_overflow = _drain_remaining(
            master_fd, stdout_fd, stderr_buf, stdout_buf, master_eof, stdout_eof
        )
        if drain_overflow and script_error is None:
            script_error = "PTY stream drain exceeded 4 MiB cap."

        termios_after = _termios_to_dict(termios.tcgetattr(master_fd))
    finally:
        try:
            proc.stdout.close()
        except OSError:
            pass
        try:
            os.close(master_fd)
        except OSError:
            pass

    if script_error is None and not timed_out and step_index < len(steps):
        script_error = (
            f"Process exited before completing PTY step {step_index + 1}/{len(steps)}."
        )

    code, sig_name = _decode_signal_name(proc.returncode)
    return {
        "code": code,
        "signal": sig_name,
        "timedOut": timed_out,
        "stdout": stdout_buf.decode("utf-8", errors="replace"),
        "stderr": stderr_buf.decode("utf-8", errors="replace"),
        "termiosBefore": termios_before,
        "termiosAfter": termios_after,
        "termiosRestored": termios_before == termios_after,
        "stepsCompleted": step_index,
        "scriptError": script_error,
    }


def main() -> int:
    raw = sys.stdin.read()
    config = json.loads(raw)
    result = _run_pty_session(config)
    sys.stdout.write(json.dumps(result))
    sys.stdout.write("\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

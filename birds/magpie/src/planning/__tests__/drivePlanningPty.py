"""Controlled real-PTY driver for Magpie planning terminal integration tests.

Launches the exact Node argv (including the cliFixture preload) with a POSIX
PTY slave bound to stdin and stderr while piping stdout separately. Waits for
visible prompt substrings with bounded reads, sends scripted keystrokes,
compares termios flags before and after exit, drains both streams, and reaps
the child session on timeout, exceptions, or outer termination signals.
"""

from __future__ import annotations

import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time
from typing import Any

from drivePlanningPtyHelpers import (
    OuterTerminateError,
    PtyConfig,
    PtyLoopState,
    SIGNAL_GRACE_SECONDS,
    active_watch_fds,
    attach_controlling_tty,
    close_fd_safely,
    drain_remaining,
    force_reap_process_group,
    read_ready_fds,
    reap_with_drain,
    termios_to_dict,
    write_all_nonblocking,
)


def _on_outer_terminate(signum: int, _frame: Any) -> None:
    raise OuterTerminateError(signum)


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
        write_all_nonblocking(master_fd, send_text.encode("utf-8"), deadline)


def _match_step_ready(
    state: PtyLoopState, step: dict[str, Any]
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


def _advance_steps(state: PtyLoopState) -> None:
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


def _run_event_loop(state: PtyLoopState) -> None:
    while True:
        if time.monotonic() >= state.deadline:
            state.timed_out = True
            return
        _advance_steps(state)
        exited = state.proc.poll() is not None
        watch_fds = active_watch_fds(state)
        if exited and not watch_fds:
            return
        if not watch_fds:
            time.sleep(0.02)
            continue
        wait_slice = min(0.025, max(0.005, state.deadline - time.monotonic()))
        ready, _, _ = select.select(watch_fds, [], [], wait_slice)
        overflow_error = read_ready_fds(state, ready)
        if overflow_error is not None:
            state.script_error = overflow_error
            state.timed_out = True
            return
        if exited and not ready:
            return


def _finalize_process(state: PtyLoopState) -> None:
    if state.timed_out and state.proc.poll() is None:
        reap_with_drain(state)
    elif state.proc.poll() is None:
        try:
            state.proc.wait(timeout=SIGNAL_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            state.timed_out = True
            reap_with_drain(state)
    drain_remaining(state)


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


def _parse_pty_config(raw: dict[str, Any]) -> PtyConfig:
    raw_env = raw.get("env", {})
    return PtyConfig(
        argv=[str(item) for item in raw["argv"]],
        cwd=str(raw["cwd"]),
        env={str(k): str(v) for k, v in raw_env.items() if v is not None},
        timeout_ms=int(raw.get("timeoutMs", 20000)),
        rows=int(raw.get("rows", 30)),
        cols=int(raw.get("cols", 120)),
        steps=list(raw.get("steps", [])),
        slave_mode=int(raw["slaveMode"]) if "slaveMode" in raw else None,
    )


def _spawn_pty_child(
    config: PtyConfig,
) -> tuple[subprocess.Popen[bytes], int, dict[str, int]]:
    master_fd, slave_fd = pty.openpty()
    proc: subprocess.Popen[bytes] | None = None
    try:
        fcntl.ioctl(
            slave_fd,
            termios.TIOCSWINSZ,
            struct.pack("HHHH", config.rows, config.cols, 0, 0),
        )
        termios_before = termios_to_dict(termios.tcgetattr(master_fd))
        if config.slave_mode is not None:
            os.chmod(os.ttyname(slave_fd), config.slave_mode)
        proc = subprocess.Popen(
            config.argv,
            cwd=config.cwd,
            env=config.env,
            stdin=slave_fd,
            stderr=slave_fd,
            stdout=subprocess.PIPE,
            preexec_fn=attach_controlling_tty,
            close_fds=True,
        )
    except BaseException:
        close_fd_safely(master_fd)
        raise
    finally:
        close_fd_safely(slave_fd)
    return proc, master_fd, termios_before


def _build_pty_result(
    state: PtyLoopState,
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
            force_reap_process_group(proc)
        if proc.stdout is not None:
            try:
                proc.stdout.close()
            except OSError:
                pass
        close_fd_safely(master_fd)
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
    state = PtyLoopState(
        proc=proc,
        master_fd=master_fd,
        stdout_fd=stdout_fd,
        steps=config.steps,
        deadline=deadline,
    )
    try:
        _run_event_loop(state)
        _finalize_process(state)
        termios_after = termios_to_dict(termios.tcgetattr(master_fd))
    finally:
        _cleanup_pty_resources(proc, master_fd)
    return _build_pty_result(state, termios_before, termios_after)


def main() -> int:
    signal.signal(signal.SIGTERM, _on_outer_terminate)
    signal.signal(signal.SIGINT, _on_outer_terminate)
    try:
        config = json.loads(sys.stdin.read())
        result = _run_pty_session(config)
    except OuterTerminateError as exc:
        return 128 + exc.signum
    sys.stdout.write(json.dumps(result))
    sys.stdout.write("\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

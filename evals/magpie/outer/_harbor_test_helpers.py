"""Shared doubles and fixtures for Magpie Harbor unit tests."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import socket
import sys
import threading
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable

import replay

PINNED_MODEL = "ollama/inkling-2-mini-128k"
CONTROL_ENV_KEYS = (
    "MAGPIE_OUTER_CONTROL_SOCKET",
    "MAGPIE_OUTER_CONTROL_TOKEN",
    "MAGPIE_OUTER_INSTRUCTION_SHA256",
)


class FakeEnvironment:
    """Minimal Harbor BaseEnvironment double exposing exec()."""

    def __init__(
        self,
        container_id: str = "ctr-fake-1234",
        *,
        fail_app_provision: bool = False,
    ) -> None:
        self.container_id = container_id
        self.fail_app_provision = fail_app_provision
        self.exec_calls: list[str] = []
        self.exec_invocations: list[tuple[str, dict[str, object]]] = []

    async def exec(self, command: str, **kwargs: object) -> SimpleNamespace:
        self.exec_calls.append(command)
        self.exec_invocations.append((command, dict(kwargs)))
        if "chown" in command and self.fail_app_provision:
            return SimpleNamespace(
                return_code=1, stdout="", stderr="permission denied"
            )
        return SimpleNamespace(
            return_code=0, stdout=f"{self.container_id}\n", stderr=""
        )


def _read_json_request(conn: socket.socket) -> dict[str, Any]:
    chunks: list[bytes] = []
    while True:
        data = conn.recv(65536)
        if not data:
            break
        chunks.append(data)
    return json.loads(b"".join(chunks).decode("utf-8"))


class FakeHostControlServer:
    """Local Unix-socket supervisor double recording setup/run/cancel ops."""

    def __init__(
        self,
        socket_path: Path,
        *,
        hold_run_event: threading.Event | None = None,
    ) -> None:
        self.socket_path = socket_path
        self.hold_run_event = hold_run_event
        self.requests: list[dict[str, object]] = []
        self.run_started = threading.Event()
        self._stop = threading.Event()
        self._sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._sock.bind(str(socket_path))
        self._sock.listen(8)
        self._sock.settimeout(0.1)
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _build_reply(self, req: dict[str, Any]) -> dict[str, Any]:
        if req.get("op") == "cancel" and self.hold_run_event is not None:
            self.hold_run_event.set()
        if req.get("op") == "run":
            self.run_started.set()
            if self.hold_run_event is not None:
                self.hold_run_event.wait(timeout=5.0)
        return {"accepted": True, "status": "completed", "exitCode": 0}

    def _handle_conn(self, conn: socket.socket) -> None:
        try:
            req = _read_json_request(conn)
            self.requests.append(req)
            reply = self._build_reply(req)
            try:
                conn.sendall(f"{json.dumps(reply)}\n".encode("utf-8"))
            except OSError:
                pass
        finally:
            conn.close()

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._sock.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            worker = threading.Thread(
                target=self._handle_conn, args=(conn,), daemon=True
            )
            worker.start()

    def close(self) -> None:
        self._stop.set()
        if self.hold_run_event is not None:
            self.hold_run_event.set()
        self._sock.close()
        self._thread.join(timeout=2.0)


def make_custom_reply_server(
    socket_path: Path,
    responder: Callable[[FakeHostControlServer, dict[str, Any]], dict[str, Any]],
    *,
    hold_run_event: threading.Event | None = None,
) -> FakeHostControlServer:
    """Create a FakeHostControlServer using a custom per-request responder."""

    class _CustomReplyServer(FakeHostControlServer):
        def _build_reply(self, req: dict[str, Any]) -> dict[str, Any]:
            return responder(self, req)

    return _CustomReplyServer(socket_path, hold_run_event=hold_run_event)


def configure_control_env(
    socket_path: Path, token: str, instruction_sha: str
) -> dict[str, str | None]:
    """Set Magpie outer control env vars and return previous values."""
    saved = {k: os.environ.get(k) for k in CONTROL_ENV_KEYS}
    os.environ["MAGPIE_OUTER_CONTROL_SOCKET"] = str(socket_path)
    os.environ["MAGPIE_OUTER_CONTROL_TOKEN"] = token
    os.environ["MAGPIE_OUTER_INSTRUCTION_SHA256"] = instruction_sha
    return saved


def restore_control_env(saved: dict[str, str | None]) -> None:
    """Restore previously saved Magpie outer control env vars."""
    for key, value in saved.items():
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value


def stage_curl_fallback_fixture(root: Path) -> tuple[Path, bytes]:
    """Create a temporary replay dir and curl wrapper for Python fallback."""
    target = (root / "verifier-replay").resolve()
    py_bin_dir = target / "python" / "cpython-3.13.0" / "bin"
    py_bin_dir.mkdir(parents=True, mode=0o755)
    (py_bin_dir / "python3").symlink_to(sys.executable)
    shutil.copy2(Path(replay.__file__).resolve(), target / "replay.py")
    cached = target / "install.sh"
    payload = b"#!/bin/sh\necho uv 0.9.5\n"
    cached.write_bytes(payload)
    manifest = {
        "schemaVersion": 1,
        "urls": {
            "https://astral.sh/uv/0.9.5/install.sh": {
                "path": str(cached),
                "sha256": hashlib.sha256(payload).hexdigest(),
            }
        },
    }
    (target / "replay-manifest.json").write_text(json.dumps(manifest))
    wrapper = root / "curl"
    wrapper.write_text(replay.build_curl_wrapper_script(str(target)))
    wrapper.chmod(0o755)
    return wrapper, payload

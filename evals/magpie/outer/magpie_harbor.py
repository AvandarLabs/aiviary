"""Minimal Harbor 0.30.0 BaseAgent adapter bridging one sealed trial to the
Magpie supervisor.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import time
from pathlib import Path
from typing import Any

from harbor.agents.base import BaseAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

ALLOWED_ARMS = frozenset({"bare-pi", "magpie-legacy"})
PINNED_MODEL = "ollama/inkling-2-mini-128k"
CONTAINER_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
CONTROL_SOCKET_ENV = "MAGPIE_OUTER_CONTROL_SOCKET"
CONTROL_TOKEN_ENV = "MAGPIE_OUTER_CONTROL_TOKEN"
INSTRUCTION_SHA_ENV = "MAGPIE_OUTER_INSTRUCTION_SHA256"
WORKER_UID_GID = "10001:10001"
APP_PROVISION_COMMAND = (
    f"test -d /app && test ! -L /app && chown {WORKER_UID_GID} /app && chmod 0755 /app"
)


class MagpieStopUnconfirmedError(RuntimeError):
    """Raised when the host supervisor cannot confirm worker shutdown before
    grading.
    """


class MagpieDispatchError(RuntimeError):
    """Raised when the host supervisor rejects outer trial setup or dispatch."""


class MagpieInstructionMismatchError(ValueError):
    """Raised when Harbor instruction bytes diverge from the pinned task
    SHA-256.
    """


class MagpieAgent(BaseAgent):
    """Bridges one Harbor outer trial to the host-side Magpie M2 supervisor."""

    def __init__(
        self,
        logs_dir: Path,
        model_name: str | None = None,
        *,
        arm: str | None = None,
        **kwargs: Any,
    ) -> None:
        if arm not in ALLOWED_ARMS:
            raise ValueError(f"Unsupported Magpie arm: {arm!r}")
        if model_name != PINNED_MODEL:
            raise ValueError(
                f"Magpie M2 is locked to {PINNED_MODEL!r}, got {model_name!r}."
            )
        super().__init__(logs_dir=logs_dir, model_name=model_name, **kwargs)
        self._arm: str = arm
        self._socket_path: str = os.environ.get(CONTROL_SOCKET_ENV, "")
        self._token: str = os.environ.get(CONTROL_TOKEN_ENV, "")
        self._expected_instruction_sha256: str = os.environ.get(
            INSTRUCTION_SHA_ENV, ""
        )
        if not self._socket_path or not self._token:
            raise ValueError("Missing host supervisor control channel environment.")
        if not SHA256_RE.match(self._expected_instruction_sha256):
            raise ValueError("Missing or invalid pinned instruction SHA-256.")
        self._container_id: str | None = None
        self._setup_done: bool = False
        self._dispatched: bool = False

    @staticmethod
    def name() -> str:
        return "magpie-harbor"

    def version(self) -> str:
        return "0.1.0"

    async def _send_control(self, payload: dict[str, Any]) -> dict[str, Any]:
        reader, writer = await asyncio.open_unix_connection(self._socket_path)
        try:
            writer.write(f"{json.dumps(payload)}\n".encode("utf-8"))
            await writer.drain()
            if writer.can_write_eof():
                writer.write_eof()
            raw = await reader.read(2 * 1024 * 1024)
            reply = json.loads(raw.decode("utf-8"))
            if not isinstance(reply, dict):
                raise MagpieDispatchError("Invalid control reply from host supervisor.")
            return reply
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass

    async def _resolve_container_id(self, environment: BaseEnvironment) -> str:
        result = await environment.exec("hostname")
        stdout = getattr(result, "stdout", "") or ""
        return_code = getattr(result, "return_code", 1)
        if return_code != 0:
            raise MagpieDispatchError("Failed to resolve task container ID during setup.")
        container_id = stdout.strip().splitlines()[0].strip() if stdout.strip() else ""
        if not CONTAINER_ID_RE.match(container_id):
            raise MagpieDispatchError(f"Invalid resolved task container ID: {container_id!r}")
        return container_id

    async def _provision_worker_app_dir(self, environment: BaseEnvironment) -> None:
        result = await environment.exec(APP_PROVISION_COMMAND, user="0")
        return_code = getattr(result, "return_code", 1)
        if return_code != 0:
            raise MagpieDispatchError(
                "Failed to provision /app for worker UID 10001:10001 during setup."
            )

    async def setup(self, environment: BaseEnvironment) -> None:
        if self._setup_done:
            raise MagpieDispatchError("Duplicate MagpieAgent.setup() invocation rejected.")
        container_id = await self._resolve_container_id(environment)
        await self._provision_worker_app_dir(environment)
        reply = await self._send_control(
            {
                "op": "setup",
                "token": self._token,
                "arm": self._arm,
                "model": PINNED_MODEL,
                "containerId": container_id,
            }
        )
        if not reply.get("accepted"):
            raise MagpieDispatchError(
                f"Supervisor rejected trial setup: {reply.get('reason', 'unknown')}"
            )
        self._container_id = container_id
        self._setup_done = True

    async def _notify_cancel_shielded(self) -> dict[str, Any] | None:
        if self._container_id is None:
            return None
        try:
            return await self._send_control(
                {
                    "op": "cancel",
                    "token": self._token,
                    "arm": self._arm,
                    "model": PINNED_MODEL,
                    "containerId": self._container_id,
                }
            )
        except Exception:
            return None

    async def _dispatch_run_control(
        self,
        actual_sha: str,
        start_ns: int,
    ) -> dict[str, Any]:
        """Send the run op to the supervisor and enforce stop-confirmed
        cancel.
        """
        try:
            return await self._send_control(
                {
                    "op": "run",
                    "token": self._token,
                    "arm": self._arm,
                    "model": PINNED_MODEL,
                    "containerId": self._container_id,
                    "instructionSha256": actual_sha,
                    "startNs": str(start_ns),
                }
            )
        except asyncio.CancelledError:
            cancel_reply = await asyncio.shield(self._notify_cancel_shielded())
            if cancel_reply is None or not cancel_reply.get("accepted"):
                raise MagpieStopUnconfirmedError(
                    "Supervisor could not confirm shutdown on cancellation (stop_unconfirmed)."
                )
            raise

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        if not self._setup_done or self._container_id is None:
            raise MagpieDispatchError("MagpieAgent.run() called before completed setup().")
        if self._dispatched:
            raise MagpieDispatchError("Duplicate MagpieAgent.run() dispatch rejected.")
        start_ns = time.monotonic_ns()
        actual_sha = hashlib.sha256(instruction.encode("utf-8")).hexdigest()
        if actual_sha != self._expected_instruction_sha256:
            raise MagpieInstructionMismatchError(
                "Harbor instruction bytes did not match pinned stripped instruction SHA-256."
            )
        self._dispatched = True
        reply = await self._dispatch_run_control(actual_sha, start_ns)
        if not reply.get("accepted"):
            reason = str(reply.get("reason", "unknown"))
            if reason == "stop_unconfirmed":
                raise MagpieStopUnconfirmedError(
                    "Supervisor could not confirm shutdown before verification (stop_unconfirmed)."
                )
            raise MagpieDispatchError(f"Supervisor rejected trial dispatch: {reason}")
        context.metadata = {
            "arm": self._arm,
            "status": str(reply.get("status", "unknown")),
            "exitCode": reply.get("exitCode"),
        }

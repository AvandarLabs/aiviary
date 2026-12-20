#!/usr/bin/env python3
"""Grading-only offline verifier replay shim and post-stop staging helper."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path

CONTAINER_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")

ALLOWED_SHORT_FLAGS = frozenset({"f", "s", "S", "L"})
ALLOWED_LONG_NO_VALUE_FLAGS = frozenset(
    {
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--tlsv1.2",
        "--tlsv1.3",
        "--compressed",
    }
)
ALLOWED_VALUE_FLAGS = frozenset(
    {
        "-H",
        "--header",
        "-A",
        "--user-agent",
        "--retry",
        "--retry-delay",
        "--retry-max-time",
        "--connect-timeout",
        "--max-time",
    }
)
ALLOWED_PROTOS = frozenset({"=https", "https"})
OUTPUT_FLAGS = frozenset({"-o", "--output"})


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _read_regular_no_follow(file_path: Path, label: str) -> bytes:
    st = os.lstat(file_path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise ValueError(f"{label} must be a regular non-symlink file.")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(file_path, flags)
    try:
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode) or fst.st_dev != st.st_dev or fst.st_ino != st.st_ino:
            raise ValueError(f"{label} changed before open.")
        chunks: list[bytes] = []
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            chunks.append(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)


def _validate_proto(proto_value: str) -> None:
    if proto_value not in ALLOWED_PROTOS:
        raise ValueError(f"Disallowed curl --proto value in replay shim: {proto_value}")


def _consume_curl_option(
    curl_args: list[str],
    index: int,
) -> tuple[int, Path | None]:
    """Validate one curl option token and return (next_index, output_path)."""
    token = curl_args[index]
    if token in OUTPUT_FLAGS:
        if index + 1 >= len(curl_args):
            raise ValueError(f"Missing output filename after {token}.")
        return index + 2, Path(curl_args[index + 1])
    if token.startswith("--output="):
        return index + 1, Path(token.split("=", 1)[1])
    if token == "--proto":
        if index + 1 >= len(curl_args):
            raise ValueError("Missing value after --proto.")
        _validate_proto(curl_args[index + 1])
        return index + 2, None
    if token.startswith("--proto="):
        _validate_proto(token.split("=", 1)[1])
        return index + 1, None
    if token in ALLOWED_VALUE_FLAGS:
        if index + 1 >= len(curl_args):
            raise ValueError(f"Missing value after {token}.")
        return index + 2, None
    if any(
        token.startswith(f"{flag}=")
        for flag in ALLOWED_VALUE_FLAGS
        if flag.startswith("--")
    ):
        return index + 1, None
    if token in ALLOWED_LONG_NO_VALUE_FLAGS:
        return index + 1, None
    if not token.startswith("--") and len(token) > 1:
        if not set(token[1:]).issubset(ALLOWED_SHORT_FLAGS):
            raise ValueError(f"Disallowed curl flag in grading replay shim: {token}")
        return index + 1, None
    raise ValueError(f"Disallowed curl option in grading replay shim: {token}")


def _parse_curl_shim_args(curl_args: list[str]) -> tuple[str, Path | None]:
    """Validate curl flags strictly and extract the single URL and output
    path.
    """
    url: str | None = None
    output_path: Path | None = None
    index = 0
    while index < len(curl_args):
        token = curl_args[index]
        if token.startswith("-"):
            index, parsed_output = _consume_curl_option(curl_args, index)
            if parsed_output is not None:
                output_path = parsed_output
            continue
        if url is not None:
            raise ValueError("Grading replay shim accepts exactly one URL.")
        url = token
        index += 1
    if url is None:
        raise ValueError("Missing URL in grading replay shim invocation.")
    return url, output_path


def run_curl_shim(manifest_path: Path, curl_args: list[str]) -> int:
    """Serve verified cached bytes for exact pinned URLs only; reject
    everything else.
    """
    try:
        raw_manifest = _read_regular_no_follow(manifest_path, "replay manifest")
        manifest = json.loads(raw_manifest.decode("utf-8"))
        if manifest.get("schemaVersion") != 1 or not isinstance(manifest.get("urls"), dict):
            raise ValueError("Invalid replay manifest schema.")
        url, output_path = _parse_curl_shim_args(curl_args)
        entry = manifest["urls"].get(url)
        if not isinstance(entry, dict):
            sys.stderr.write(f"curl-shim: rejected uncached URL: {url}\n")
            return 22
        local_path = Path(str(entry["path"]))
        expected_sha = str(entry["sha256"])
        payload = _read_regular_no_follow(local_path, f"cached asset for {url}")
        if _sha256_bytes(payload) != expected_sha:
            sys.stderr.write(f"curl-shim: checksum mismatch for cached URL: {url}\n")
            return 23
        if output_path is not None:
            output_path.write_bytes(payload)
        else:
            sys.stdout.buffer.write(payload)
            sys.stdout.buffer.flush()
        return 0
    except Exception as exc:
        sys.stderr.write(f"curl-shim error: {exc}\n")
        return 22


def stage_grading_bundle(
    *,
    stop_confirmed: bool,
    source_dir: Path,
    dest_dir: Path,
) -> dict[str, str]:
    """Copy grading-only offline assets into grading environment only after
    confirmed stop.
    """
    if not stop_confirmed:
        raise ValueError("Refusing to expose grading bundle before confirmed worker stop.")
    src_st = os.lstat(source_dir)
    if stat.S_ISLNK(src_st.st_mode) or not stat.S_ISDIR(src_st.st_mode):
        raise ValueError("Grading source bundle must be a regular non-symlink directory.")
    if dest_dir.exists():
        raise ValueError("Grading destination must be fresh.")
    shutil.copytree(source_dir, dest_dir, symlinks=False)
    (dest_dir / "uv-cache").mkdir(mode=0o755, exist_ok=True)
    return {
        "UV_OFFLINE": "1",
        "UV_NO_INDEX": "1",
        "UV_NO_CONFIG": "1",
        "UV_PYTHON_DOWNLOADS": "never",
        "UV_FIND_LINKS": str(dest_dir / "wheels"),
        "UV_CACHE_DIR": str(dest_dir / "uv-cache"),
        "UV_PYTHON_INSTALL_DIR": str(dest_dir / "python"),
        "MAGPIE_REPLAY_MANIFEST": str(dest_dir / "replay-manifest.json"),
    }


def build_curl_wrapper_script(target: str = "/run/m2/verifier-replay") -> str:
    """Return the POSIX sh `/usr/local/bin/curl` replay wrapper with Python
    fallback.
    """
    return (
        "#!/bin/sh\n"
        'PY="$(command -v python3 2>/dev/null || true)"\n'
        'if [ -z "$PY" ]; then\n'
        f'  for cand in "{target}"/python/*/bin/python3; do\n'
        '    if [ -x "$cand" ]; then\n'
        '      PY="$cand"\n'
        "      break\n"
        "    fi\n"
        "  done\n"
        "fi\n"
        'if [ -z "$PY" ]; then\n'
        '  echo "curl-shim: python3 not found" >&2\n'
        "  exit 127\n"
        "fi\n"
        f'exec "$PY" -B "{target}/replay.py" curl-shim '
        f'--manifest "{target}/replay-manifest.json" -- "$@"\n'
    )


def build_replay_setup_script(target: str = "/run/m2/verifier-replay") -> str:
    """Return the in-container setup script configuring per-distro apt, Python,
    and curl-shim.
    """
    wrapper_script = build_curl_wrapper_script(target)
    return (
        "set -eu\n"
        f'chmod 0755 "{target}/replay.py"\n'
        f'if [ -f "{target}/python/python-3.13.tar.gz" ]; then '
        f'tar -xzf "{target}/python/python-3.13.tar.gz" -C "{target}/python" && '
        f'rm -f "{target}/python/python-3.13.tar.gz"; fi\n'
        "rm -f /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources\n"
        f'APT_DIR="{target}/apt"\n'
        "if [ -f /etc/os-release ]; then\n"
        '  CODENAME="$(. /etc/os-release && printf \'%s\' "${VERSION_CODENAME:-}")"\n'
        f'  if [ -n "$CODENAME" ] && [ -d "{target}/apt-${{CODENAME}}" ]; then\n'
        f'    APT_DIR="{target}/apt-${{CODENAME}}"\n'
        "  fi\n"
        "fi\n"
        'printf "deb [trusted=yes] file://%s ./\\n" "$APT_DIR" > /etc/apt/sources.list\n'
        "cat <<'MAGPIE_CURL_SHIM_EOF' > /usr/local/bin/curl\n"
        f"{wrapper_script}"
        "MAGPIE_CURL_SHIM_EOF\n"
        "chmod 0755 /usr/local/bin/curl\n"
    )


def _validate_replay_install_inputs(
    *,
    stop_confirmed: bool,
    container_id: str,
    bundle_dir: Path,
) -> None:
    if not stop_confirmed:
        raise ValueError("Refusing to install replay bundle before confirmed worker stop.")
    if not CONTAINER_ID_RE.match(container_id):
        raise ValueError(f"Invalid container_id for replay install: {container_id!r}")
    st = os.lstat(bundle_dir)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise ValueError("Replay bundle_dir must be a regular non-symlink directory.")
    if bundle_dir.resolve() != bundle_dir:
        raise ValueError("Replay bundle_dir must not traverse symlinks.")


def install_grading_replay_into_container(
    *,
    stop_confirmed: bool,
    container_id: str,
    bundle_dir: Path,
) -> None:
    """Copy sealed offline apt/curl/uv/wheel replay bundle into a stopped
    container.
    """
    _validate_replay_install_inputs(
        stop_confirmed=stop_confirmed,
        container_id=container_id,
        bundle_dir=bundle_dir,
    )
    target = "/run/m2/verifier-replay"
    replay_src = Path(__file__).resolve()
    mkdir_cmd = [
        "docker", "exec", "-u", "0", container_id,
        "mkdir", "-p", "-m", "0755", target, f"{target}/uv-cache", f"{target}/python",
    ]
    subprocess.run(mkdir_cmd, check=True)
    subprocess.run(
        ["docker", "cp", f"{bundle_dir}/.", f"{container_id}:{target}/"],
        check=True,
    )
    subprocess.run(
        ["docker", "cp", str(replay_src), f"{container_id}:{target}/replay.py"],
        check=True,
    )
    subprocess.run(
        ["docker", "exec", "-u", "0", container_id, "sh", "-c", build_replay_setup_script(target)],
        check=True,
    )


def _build_cli_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Magpie M2 offline verifier replay helper.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    curl_cmd = sub.add_parser("curl-shim", help="Sealed offline curl replay shim.")
    curl_cmd.add_argument("--manifest", required=True, type=Path)
    curl_cmd.add_argument("curl_args", nargs=argparse.REMAINDER)

    stage_cmd = sub.add_parser("stage-bundle", help="Copy grading bundle post-stop.")
    stage_cmd.add_argument("--stop-confirmed", action="store_true")
    stage_cmd.add_argument("--source", required=True, type=Path)
    stage_cmd.add_argument("--dest", required=True, type=Path)

    install_cmd = sub.add_parser("install-container", help="Install replay bundle in stopped container.")
    install_cmd.add_argument("--stop-confirmed", action="store_true")
    install_cmd.add_argument("--container-id", required=True)
    install_cmd.add_argument("--bundle", required=True, type=Path)
    return parser


def main(argv: list[str] | None = None) -> int:
    """Dispatch replay CLI subcommands (curl-shim, stage-bundle,
    install-container).
    """
    args = _build_cli_parser().parse_args(argv)
    if args.cmd == "curl-shim":
        forwarded = list(args.curl_args)
        return run_curl_shim(
            args.manifest,
            forwarded[1:] if forwarded and forwarded[0] == "--" else forwarded,
        )
    try:
        if args.cmd == "stage-bundle":
            env = stage_grading_bundle(
                stop_confirmed=args.stop_confirmed,
                source_dir=args.source,
                dest_dir=args.dest,
            )
            sys.stdout.write(f"{json.dumps(env, sort_keys=True)}\n")
            return 0
        if args.cmd == "install-container":
            install_grading_replay_into_container(
                stop_confirmed=args.stop_confirmed,
                container_id=args.container_id,
                bundle_dir=args.bundle,
            )
            return 0
    except Exception as exc:
        sys.stderr.write(f"{args.cmd} error: {exc}\n")
        return 1
    return 2


if __name__ == "__main__":
    raise SystemExit(main())

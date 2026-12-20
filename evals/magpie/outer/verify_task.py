#!/usr/bin/env python3
"""Verify a staged Terminal-Bench 2.1 task directory via Harbor Packager."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import stat
import sys
from pathlib import Path

from harbor.publisher.packager import Packager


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


def _hash_directory_tree(root_dir: Path) -> str:
    root_st = os.lstat(root_dir)
    if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
        raise ValueError(f"{root_dir} must be a regular non-symlink directory.")
    entries: list[dict[str, object]] = []

    def walk(current: Path) -> None:
        for name in sorted(os.listdir(current)):
            full = current / name
            rel = full.relative_to(root_dir).as_posix()
            st = os.lstat(full)
            if stat.S_ISLNK(st.st_mode):
                raise ValueError(f"Symlink forbidden in staged task tree: {rel}")
            mode = stat.S_IMODE(st.st_mode) & 0o777
            if stat.S_ISDIR(st.st_mode):
                entries.append({"path": rel, "type": "dir", "mode": mode})
                walk(full)
            elif stat.S_ISREG(st.st_mode):
                data = _read_regular_no_follow(full, rel)
                entries.append(
                    {
                        "path": rel,
                        "type": "file",
                        "mode": mode,
                        "sha256": _sha256_bytes(data),
                        "bytes": len(data),
                    }
                )
            else:
                raise ValueError(f"Non-regular file forbidden in staged task tree: {rel}")

    walk(root_dir)
    entries.sort(key=lambda item: str(item["path"]))
    canonical = json.dumps(entries, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return _sha256_bytes(canonical)


def compute_prefixed_harbor_digest(task_dir: Path) -> str:
    """Compute Harbor content hash and prefix with sha256: exactly once."""
    raw_digest, _files = Packager.compute_content_hash(task_dir)
    if raw_digest.startswith("sha256:"):
        raise ValueError("Packager.compute_content_hash returned an unexpected prefix.")
    if len(raw_digest) != 64 or any(ch not in "0123456789abcdef" for ch in raw_digest):
        raise ValueError("Packager.compute_content_hash returned a non-hex digest.")
    return f"sha256:{raw_digest}"


def verify_staged_task(task_dir: Path, expected_digest: str | None = None) -> dict[str, str]:
    """Verify staged task directory structure, Harbor digest, and component
    hashes.
    """
    resolved = task_dir.resolve()
    if not resolved.is_dir():
        raise ValueError(f"Task directory does not exist: {task_dir}")
    harbor_digest = compute_prefixed_harbor_digest(resolved)
    if expected_digest is not None and harbor_digest != expected_digest:
        raise ValueError(
            f"Harbor digest mismatch: expected {expected_digest}, got {harbor_digest}"
        )
    instruction_bytes = _read_regular_no_follow(resolved / "instruction.md", "instruction.md")
    test_sh_bytes = _read_regular_no_follow(resolved / "tests" / "test.sh", "tests/test.sh")
    return {
        "harborDigest": harbor_digest,
        "instructionSha256": _sha256_bytes(instruction_bytes),
        "environmentTreeSha256": _hash_directory_tree(resolved / "environment"),
        "testsTreeSha256": _hash_directory_tree(resolved / "tests"),
        "testShSha256": _sha256_bytes(test_sh_bytes),
    }


def main(argv: list[str] | None = None) -> int:
    """Parse CLI flags, verify a staged task directory, and print its digest or
    JSON.
    """
    parser = argparse.ArgumentParser(description="Verify staged Harbor task digest and hashes.")
    parser.add_argument("--task-dir", required=True, type=Path)
    parser.add_argument("--expected-digest", default=None)
    parser.add_argument("--json", action="store_true", dest="as_json")
    args = parser.parse_args(argv)
    try:
        result = verify_staged_task(args.task_dir, args.expected_digest)
    except Exception as exc:
        sys.stderr.write(f"verify_task error: {exc}\n")
        return 1
    if args.as_json:
        sys.stdout.write(f"{json.dumps(result, sort_keys=True)}\n")
    else:
        sys.stdout.write(f"{result['harborDigest']}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

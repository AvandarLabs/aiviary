#!/usr/bin/env bash
set -euo pipefail

# Authorized public preparation for Magpie M2 offline evaluation inputs.
# Strictly separated from offline `stageInputs`: materializes all pinned
# Terminal-Bench 2.1 tasks, Linux Node 26.15.0 + pnpm 10.30.3 runtime,
# exported Docker image archives, offline uv tools, and grading-only offline
# verifier assets (apt curl repo + Packages metadata, uv 0.9.5, Python 3.13,
# transitive wheels) and records observed SHA-256 digests in
# $INPUTS/stage.v1.json.

usage() {
  cat >&2 <<'EOF'
Usage: MAGPIE_UPSTREAM_TB_REV=<40-char-sha> prepare.sh --inputs <dir> [--platform <linux/arm64|linux/amd64>]
       prepare.sh --stage-workspace-src <dir>

Environment:
  MAGPIE_UPSTREAM_TB_REV  Required 40-char lowercase hex Terminal-Bench 2.1 upstream commit SHA.
EOF
  exit 2
}

# Require a brand-new or verified empty non-symlink destination BEFORE any
# directory creation, copying, or `rsync --delete`.
validate_empty_staging_dest() {
  local dest_dir="$1"
  if [ -z "$dest_dir" ]; then
    echo "Workspace staging destination must not be empty." >&2
    exit 2
  fi
  if [ -L "$dest_dir" ]; then
    echo "Refusing symlink workspace staging destination: $dest_dir" >&2
    exit 2
  fi
  if [ -e "$dest_dir" ]; then
    if [ ! -d "$dest_dir" ]; then
      echo "Refusing non-directory workspace staging destination: $dest_dir" >&2
      exit 2
    fi
    local first_entry=""
    if ! first_entry="$(find "$dest_dir" -mindepth 1 -maxdepth 1 -print -quit)"; then
      echo "Refusing unreadable workspace staging destination (could not verify empty directory): $dest_dir" >&2
      exit 2
    fi
    if [ -n "$first_entry" ]; then
      echo "Refusing populated workspace staging destination (must be a new or empty directory): $dest_dir" >&2
      exit 2
    fi
  fi
}

# Stage ONLY the explicit minimal runtime source inventory (excluding
# node_modules, temporary lockfile manifests, graders, fixtures, stage,
# campaign, cli, report, evals, other birds, and all *.test.ts files).
stage_runtime_workspace_sources() {
  local repo_root="$1"
  local dest_dir="$2"

  validate_empty_staging_dest "$dest_dir"

  mkdir -p \
    "$dest_dir/packages/core/extensions" \
    "$dest_dir/packages/core/src" \
    "$dest_dir/birds/magpie-legacy/extensions" \
    "$dest_dir/birds/magpie-legacy/vendor" \
    "$dest_dir/birds/magpie-legacy/src" \
    "$dest_dir/scripts/magpie-eval/barePi" \
    "$dest_dir/scripts/magpie-eval/relay"

  cp "$repo_root/package.json" "$dest_dir/package.json"

  # Explicit packages/core runtime inventory (excluding tests and config).
  cp "$repo_root/packages/core/package.json" "$dest_dir/packages/core/package.json"
  cp "$repo_root/packages/core/extensions/branding.ts" "$dest_dir/packages/core/extensions/branding.ts"
  rsync -a --delete --exclude '*.test.ts' \
    "$repo_root/packages/core/src/" "$dest_dir/packages/core/src/"

  # Explicit birds/magpie-legacy runtime inventory (excluding tests,
  # baseline.v1.json, and config).
  cp "$repo_root/birds/magpie-legacy/package.json" "$dest_dir/birds/magpie-legacy/package.json"
  cp "$repo_root/birds/magpie-legacy/SYSTEM.md" "$dest_dir/birds/magpie-legacy/SYSTEM.md"
  cp "$repo_root/birds/magpie-legacy/extensions/magpieModelLock.ts" "$dest_dir/birds/magpie-legacy/extensions/magpieModelLock.ts"
  cp "$repo_root/birds/magpie-legacy/vendor/LICENSE" "$dest_dir/birds/magpie-legacy/vendor/LICENSE"
  cp "$repo_root/birds/magpie-legacy/vendor/read-dir-redirect.ts" "$dest_dir/birds/magpie-legacy/vendor/read-dir-redirect.ts"
  cp "$repo_root/birds/magpie-legacy/vendor/repetition-loop-abort.ts" "$dest_dir/birds/magpie-legacy/vendor/repetition-loop-abort.ts"
  rsync -a --delete --exclude '*.test.ts' \
    "$repo_root/birds/magpie-legacy/src/" "$dest_dir/birds/magpie-legacy/src/"

  # Explicit bare-pi wrapper and container forwarder runtime inventory only.
  cp "$repo_root/scripts/magpie-eval/barePi/main.ts" "$dest_dir/scripts/magpie-eval/barePi/main.ts"
  cp "$repo_root/scripts/magpie-eval/barePi/barePi.ts" "$dest_dir/scripts/magpie-eval/barePi/barePi.ts"
  cp "$repo_root/scripts/magpie-eval/relay/forwarder.ts" "$dest_dir/scripts/magpie-eval/relay/forwarder.ts"
  cp "$repo_root/scripts/magpie-eval/relay/headers.ts" "$dest_dir/scripts/magpie-eval/relay/headers.ts"
}

INPUTS=""
STAGE_WS_SRC=""
PLATFORM="${MAGPIE_TARGET_PLATFORM:-linux/arm64}"
NODE_VERSION="26.15.0"
PNPM_VERSION="10.30.3"
UV_VERIFIER_VERSION="0.9.5"
PYTHON_VERIFIER_VERSION="3.13"
BASE_DEBIAN_IMAGE="${MAGPIE_BASE_DEBIAN_IMAGE:-debian:bookworm-slim}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --inputs)
      [ "$#" -ge 2 ] || usage
      INPUTS="$2"
      shift 2
      ;;
    --platform)
      [ "$#" -ge 2 ] || usage
      PLATFORM="$2"
      shift 2
      ;;
    --stage-workspace-src)
      [ "$#" -ge 2 ] || usage
      STAGE_WS_SRC="$2"
      shift 2
      ;;
    *)
      usage
      ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "$0")/../../.." && pwd -P)"

if [ -n "$STAGE_WS_SRC" ]; then
  stage_runtime_workspace_sources "$REPO_ROOT" "$STAGE_WS_SRC"
  exit 0
fi

[ -n "$INPUTS" ] || usage

case "$PLATFORM" in
  linux/arm64)
    NODE_ARCH="arm64"
    UV_TRIPLE="aarch64-unknown-linux-gnu"
    ;;
  linux/amd64)
    NODE_ARCH="x64"
    UV_TRIPLE="x86_64-unknown-linux-gnu"
    ;;
  *)
    echo "Unsupported target platform: $PLATFORM" >&2
    exit 2
    ;;
esac

UPSTREAM_TB_REV="${MAGPIE_UPSTREAM_TB_REV:-}"
if [[ ! "$UPSTREAM_TB_REV" =~ ^[0-9a-f]{40}$ ]]; then
  echo "MAGPIE_UPSTREAM_TB_REV must be set to the verified 40-char lowercase hex Terminal-Bench 2.1 upstream commit SHA." >&2
  usage
fi

# 1. Verify $INPUTS is not a symlink and lies strictly outside every Git repo
#    BEFORE creating any directory at $INPUTS.
if [ -L "$INPUTS" ]; then
  echo "Refusing symlink inputs directory: $INPUTS" >&2
  exit 2
fi
PROBE_DIR="$INPUTS"
while [ ! -e "$PROBE_DIR" ]; do
  PARENT_DIR="$(dirname "$PROBE_DIR")"
  if [ "$PARENT_DIR" = "$PROBE_DIR" ]; then
    break
  fi
  PROBE_DIR="$PARENT_DIR"
done
if [ -L "$PROBE_DIR" ] || [ ! -d "$PROBE_DIR" ]; then
  echo "Refusing non-directory or symlink ancestor for inputs: $INPUTS" >&2
  exit 2
fi
PROBE_REAL="$(cd "$PROBE_DIR" && pwd -P)"
if git -C "$PROBE_REAL" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Refusing inputs directory inside a Git repository: $INPUTS" >&2
  exit 2
fi
mkdir -p "$INPUTS"
chmod 0700 "$INPUTS"
INPUTS="$(cd "$INPUTS" && pwd -P)"
if git -C "$INPUTS" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Refusing inputs directory inside a Git repository: $INPUTS" >&2
  exit 2
fi

# 2. Verify host Docker daemon platform matches $PLATFORM and Compose works.
HOST_PLATFORM="$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')"
if [ "$HOST_PLATFORM" != "$PLATFORM" ]; then
  echo "Docker platform mismatch: expected $PLATFORM, got $HOST_PLATFORM" >&2
  exit 2
fi
docker compose version >/dev/null
DOCKER_CONTEXT="$(docker context show)"

VERIFY_PY="$REPO_ROOT/evals/magpie/outer/verify_task.py"
export SKIP_SKILLS_INSTALL=1

mkdir -p "$INPUTS/tasks" "$INPUTS/images" "$INPUTS/runtime/bin" \
  "$INPUTS/runtime/workspace" "$INPUTS/uv-tools" \
  "$INPUTS/verifier/apt" "$INPUTS/verifier/apt-noble" \
  "$INPUTS/verifier/apt-trixie" "$INPUTS/verifier/uv-installer" \
  "$INPUTS/verifier/python" "$INPUTS/verifier/wheels"
chmod 0700 "$INPUTS/tasks" "$INPUTS/images" "$INPUTS/uv-tools" \
  "$INPUTS/verifier" "$INPUTS/verifier/apt" \
  "$INPUTS/verifier/apt-noble" "$INPUTS/verifier/apt-trixie" \
  "$INPUTS/verifier/uv-installer" "$INPUTS/verifier/python" \
  "$INPUTS/verifier/wheels"
chmod 0755 "$INPUTS/runtime" "$INPUTS/runtime/bin" "$INPUTS/runtime/workspace"

# 3. Materialize ONLY the three allowlisted Terminal-Bench 2.1 tasks by exact
#    digest.
TASKS=(
  "constraints-scheduling:91dd6f87e1ee508328d5aafbd99a6bd1ccc47bc22671b4aaa4060bda492deb53"
  "log-summary-date-ranges:27b074a2f10fff7606e096f3abd8dced418ad8fda0f53d88acbe477f2d9ceaf6"
  "multi-source-data-merger:70367c38732e1beda7b229968a48d60242277c2fa4db91339c3f064c4c230d49"
)

for entry in "${TASKS[@]}"; do
  task="${entry%%:*}"
  digest="${entry#*:}"
  target="$INPUTS/tasks/$task"
  if [ ! -d "$target" ]; then
    uvx harbor@0.30.0 download "terminal-bench/$task@sha256:$digest" --export -o "$INPUTS/tasks"
  fi
  uv run --offline --no-project --with harbor==0.30.0 python -B \
    "$VERIFY_PY" --task-dir "$target" --expected-digest "sha256:$digest" --json \
    >"$INPUTS/tasks/.${task}.verified.json"
done

# 4. Materialize pinned Linux Node 26.15.0 binary and verify SHASUMS256.txt.
NODE_TAR="node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TAR}"
NODE_SUMS_URL="https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"
TMP_STAGE="$(mktemp -d "$INPUTS/.tmp-prepare-XXXXXX")"
trap 'rm -rf "$TMP_STAGE"' EXIT

curl -fsSL "$NODE_SUMS_URL" -o "$TMP_STAGE/SHASUMS256.txt"
curl -fsSL "$NODE_URL" -o "$TMP_STAGE/$NODE_TAR"
(
  cd "$TMP_STAGE"
  grep "  ${NODE_TAR}\$" SHASUMS256.txt | shasum -a 256 -c - >/dev/null
)
tar -xJf "$TMP_STAGE/$NODE_TAR" -C "$TMP_STAGE"
cp "$TMP_STAGE/node-v${NODE_VERSION}-linux-${NODE_ARCH}/bin/node" "$INPUTS/runtime/bin/node"
chmod 0755 "$INPUTS/runtime/bin/node"

docker pull --platform "$PLATFORM" "$BASE_DEBIAN_IMAGE" >/dev/null
docker run --rm --platform "$PLATFORM" \
  -v "$INPUTS/runtime/bin:/opt/m2/bin" \
  "$BASE_DEBIAN_IMAGE" \
  sh -c 'set -eu; apt-get update -qq && apt-get install -y -qq --no-install-recommends libatomic1 patchelf >/dev/null; cp -L /usr/lib/*-linux-gnu/libatomic.so.1 /opt/m2/bin/libatomic.so.1; chmod 0644 /opt/m2/bin/libatomic.so.1; patchelf --set-rpath "\$ORIGIN" /opt/m2/bin/node; chmod 0755 /opt/m2/bin/node'

# 5. Stage read-only minimal Linux runtime workspace from an explicit inventory
# (ONLY packages/core, birds/magpie-legacy, scripts/magpie-eval/barePi, and
# scripts/magpie-eval/relay/{forwarder,headers}.ts plus frozen node_modules and
# root package.json; explicitly excluding innerGrade, fixtures, stage, campaign,
# cli, report, evals, other birds, and all *.test.ts files) and install exact
# Linux dependencies using pinned pnpm 10.30.3 inside native Linux /tmp/build-ws
# (avoiding virtiofs chmod/symlink issues on macOS Colima).
stage_runtime_workspace_sources "$REPO_ROOT" "$TMP_STAGE/workspace-src"
# Temporary workspace manifests for --frozen-lockfile only (deleted before
# tarring).
mkdir -p \
  "$TMP_STAGE/workspace-src/birds/crow" \
  "$TMP_STAGE/workspace-src/birds/magpie"
cp "$REPO_ROOT/pnpm-lock.yaml" "$TMP_STAGE/workspace-src/pnpm-lock.yaml"
cp "$REPO_ROOT/pnpm-workspace.yaml" "$TMP_STAGE/workspace-src/pnpm-workspace.yaml"
cp "$REPO_ROOT/birds/crow/package.json" "$TMP_STAGE/workspace-src/birds/crow/package.json"
cp "$REPO_ROOT/birds/magpie/package.json" "$TMP_STAGE/workspace-src/birds/magpie/package.json"
rm -rf "$INPUTS/runtime/workspace"

NODE_DIST_DIR="$TMP_STAGE/node-v${NODE_VERSION}-linux-${NODE_ARCH}"
docker run --rm --platform "$PLATFORM" \
  -e SKIP_SKILLS_INSTALL=1 \
  -v "$INPUTS/runtime:/opt/m2/runtime" \
  -v "$TMP_STAGE/workspace-src:/opt/m2/workspace-src:ro" \
  -v "$NODE_DIST_DIR:/opt/m2/node-full:ro" \
  "$BASE_DEBIAN_IMAGE" \
  sh -c "set -eu; apt-get update -qq && apt-get install -y -qq --no-install-recommends ca-certificates curl libatomic1 >/dev/null; cp -a /opt/m2/workspace-src /tmp/build-ws; cd /tmp/build-ws; export PATH=/opt/m2/node-full/bin:\$PATH; npm install --global --prefix /tmp/pnpm-prefix \"pnpm@${PNPM_VERSION}\" >/dev/null && /tmp/pnpm-prefix/bin/pnpm install --frozen-lockfile --ignore-scripts && rm -rf /tmp/build-ws/birds/crow /tmp/build-ws/birds/magpie /tmp/build-ws/pnpm-lock.yaml /tmp/build-ws/pnpm-workspace.yaml && test ! -e /tmp/build-ws/evals && test ! -e /tmp/build-ws/scripts/magpie-eval/innerGrade && test ! -e /tmp/build-ws/scripts/magpie-eval/fixtures && test ! -e /tmp/build-ws/scripts/magpie-eval/stage && test ! -e /tmp/build-ws/scripts/magpie-eval/campaign && test ! -e /tmp/build-ws/scripts/magpie-eval/cli && test ! -e /tmp/build-ws/scripts/magpie-eval/report && test ! -e /tmp/build-ws/scripts/magpie-eval/relay/relay.ts && test -z \"\$(find /tmp/build-ws/packages /tmp/build-ws/birds /tmp/build-ws/scripts -path '*/node_modules' -prune -o -name '*.test.ts' -print)\" && chmod -R a+rX /tmp/build-ws && chmod 0755 /tmp/build-ws && tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner -cf - -C /tmp/build-ws . | gzip -n > /opt/m2/runtime/workspace.tar.gz"

# 6. Build/tag and export pinned Docker image archives (.tar) for inner,
#    supervisor, and 3 tasks.
docker tag "$BASE_DEBIAN_IMAGE" "magpie-m2-inner:staged"
mkdir -p "$TMP_STAGE/supervisor-ctx"
cat >"$TMP_STAGE/supervisor-ctx/Dockerfile" <<EOF
FROM ${BASE_DEBIAN_IMAGE}
RUN install -d -o 10002 -g 10002 -m 0700 /run/m2/relay
EOF
docker build --platform "$PLATFORM" -t "magpie-m2-supervisor:staged" \
  "$TMP_STAGE/supervisor-ctx" >/dev/null
docker save -o "$INPUTS/images/inner.tar" "magpie-m2-inner:staged"
docker save -o "$INPUTS/images/supervisor.tar" "magpie-m2-supervisor:staged"

for entry in "${TASKS[@]}"; do
  task="${entry%%:*}"
  docker build --platform "$PLATFORM" -t "magpie-m2-outer-${task}:staged" \
    "$INPUTS/tasks/$task/environment" >/dev/null
  docker save -o "$INPUTS/images/${task}.tar" "magpie-m2-outer-${task}:staged"
done

# 7. Materialize grading-only offline verifier deps:
#    per-distro apt curl + exact transitive .debs (Depends + Recommends on
#    clean base image) + Packages index for bookworm, noble (ubuntu:24.04),
#    and trixie (python:3.11-slim), uv 0.9.5 installer & tarball, standalone
#    Python 3.13 via `uv python install`, and transitive wheels.
prepare_apt_curl_repo() {
  local base_image="$1"
  local out_dir="$2"
  rm -rf "$out_dir"/*
  docker run --rm --platform "$PLATFORM" \
    -v "$out_dir:/out-apt" \
    "$base_image" \
    sh -c 'set -eu; apt-get update -qq; apt-get install -y -qq --download-only -o Dir::Cache::Archives=/out-apt curl >/dev/null; rm -rf /out-apt/lock /out-apt/partial; apt-get install -y -qq --no-install-recommends dpkg-dev >/dev/null; cd /out-apt; dpkg-scanpackages . /dev/null > Packages'
}

prepare_apt_curl_repo "$BASE_DEBIAN_IMAGE" "$INPUTS/verifier/apt"
prepare_apt_curl_repo "ubuntu:24.04" "$INPUTS/verifier/apt-noble"
prepare_apt_curl_repo "debian:trixie-slim" "$INPUTS/verifier/apt-trixie"

curl -fsSL "https://astral.sh/uv/${UV_VERIFIER_VERSION}/install.sh" \
  -o "$INPUTS/verifier/uv-installer/install.sh"
chmod 0755 "$INPUTS/verifier/uv-installer/install.sh"
curl -fsSL "https://github.com/astral-sh/uv/releases/download/${UV_VERIFIER_VERSION}/uv-${UV_TRIPLE}.tar.gz" \
  -o "$INPUTS/verifier/uv-installer/uv-${UV_TRIPLE}.tar.gz"

docker run --rm --platform "$PLATFORM" \
  -e "UV_TRIPLE=${UV_TRIPLE}" \
  -e "PYTHON_VERIFIER_VERSION=${PYTHON_VERIFIER_VERSION}" \
  -v "$INPUTS/verifier/uv-installer:/in-uv:ro" \
  -v "$INPUTS/verifier/python:/out-python" \
  "$BASE_DEBIAN_IMAGE" \
  sh -c 'set -eu; apt-get update -qq && apt-get install -y -qq --no-install-recommends ca-certificates tar gzip >/dev/null; mkdir -p /tmp/uv-bin /tmp/py-standalone; tar -xzf "/in-uv/uv-${UV_TRIPLE}.tar.gz" --strip-components=1 -C /tmp/uv-bin; UV_PYTHON_INSTALL_DIR=/tmp/py-standalone /tmp/uv-bin/uv python install "${PYTHON_VERIFIER_VERSION}"; tar --sort=name --mtime="@0" --owner=0 --group=0 --numeric-owner -cf - -C /tmp/py-standalone . | gzip -n > /out-python/python-3.13.tar.gz'

docker run --rm --platform "$PLATFORM" \
  -v "$INPUTS/verifier/wheels:/out-wheels" \
  "python:${PYTHON_VERIFIER_VERSION}-slim-bookworm" \
  sh -c 'set -eu; pip download --dest /out-wheels pytest==8.4.1 pytest-json-ctrf==0.3.5 pandas==2.3.3 pyarrow==22.0.0 >/dev/null'

# 8. Warm offline uv tools (smevals@0.2.0 and harbor@0.30.0) in separate
#    isolated caches without pulling models, host ambient caches, or ephemeral
#    venvs.
mkdir -p "$TMP_STAGE/uv-smevals" "$TMP_STAGE/uv-harbor"
chmod 0700 "$TMP_STAGE/uv-smevals" "$TMP_STAGE/uv-harbor"
UV_CACHE_DIR="$TMP_STAGE/uv-smevals" uvx smevals@0.2.0 --version >/dev/null
rm -rf "$TMP_STAGE/uv-smevals"/environments-v*
UV_CACHE_DIR="$TMP_STAGE/uv-smevals" uv cache prune --no-config -q >/dev/null
COPYFILE_DISABLE=1 tar -cf "$INPUTS/uv-tools/smevals-0.2.0.tar" -C "$TMP_STAGE/uv-smevals" .
UV_CACHE_DIR="$TMP_STAGE/uv-harbor" uvx harbor@0.30.0 --version >/dev/null
rm -rf "$TMP_STAGE/uv-harbor"/environments-v*
UV_CACHE_DIR="$TMP_STAGE/uv-harbor" uv cache prune --no-config -q >/dev/null
COPYFILE_DISABLE=1 tar -cf "$INPUTS/uv-tools/harbor-0.30.0.tar" -C "$TMP_STAGE/uv-harbor" .
rm -rf "$TMP_STAGE"

# 9. Record observed SHA-256 digests, replay-manifest.json, and resolved
#    stage.v1.json.
python3 -B - "$INPUTS" "$PLATFORM" "$DOCKER_CONTEXT" "$UV_TRIPLE" <<'PY'
import hashlib, json, os, subprocess, sys
from pathlib import Path

inputs = Path(sys.argv[1])
platform = sys.argv[2]
docker_ctx = sys.argv[3]
uv_triple = sys.argv[4]

def sha256_file(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()

def inspect_image(tag: str, archive_rel: str) -> dict:
    raw = json.loads(subprocess.check_output(["docker", "image", "inspect", "--format", "{{json .}}", tag], text=True))
    return {
        "imageId": raw["Id"],
        "platformDigest": raw["Id"],
        "archivePath": archive_rel,
        "archiveSha256": sha256_file(inputs / archive_rel),
        "layers": raw.get("RootFS", {}).get("Layers", []),
    }

install_rel = "verifier/uv-installer/install.sh"
uv_dist_rel = f"verifier/uv-installer/uv-{uv_triple}.tar.gz"
replay_manifest = {
    "schemaVersion": 1,
    "urls": {
        "https://astral.sh/uv/0.9.5/install.sh": {
            "path": "/run/m2/verifier-replay/uv-installer/install.sh",
            "sha256": sha256_file(inputs / install_rel),
        },
        f"https://github.com/astral-sh/uv/releases/download/0.9.5/uv-{uv_triple}.tar.gz": {
            "path": f"/run/m2/verifier-replay/uv-installer/uv-{uv_triple}.tar.gz",
            "sha256": sha256_file(inputs / uv_dist_rel),
        },
    },
}
(inputs / "verifier" / "replay-manifest.json").write_text(json.dumps(replay_manifest, indent=2) + "\n")

curl_debs = sorted((inputs / "verifier" / "apt").glob("curl_*.deb"))
assert curl_debs, "Missing downloaded curl .deb"
curl_deb_rel = curl_debs[0].relative_to(inputs).as_posix()

def inspect_codename_apt(codename: str) -> dict:
    apt_dir = inputs / "verifier" / f"apt-{codename}"
    debs = sorted(apt_dir.glob("curl_*.deb"))
    assert debs, f"Missing downloaded curl .deb for {codename}"
    deb_rel = debs[0].relative_to(inputs).as_posix()
    pkg_rel = (apt_dir / "Packages").relative_to(inputs).as_posix()
    return {
        "aptCurl": {"file": deb_rel, "sha256": sha256_file(inputs / deb_rel)},
        "aptPackagesIndex": {"file": pkg_rel, "sha256": sha256_file(inputs / pkg_rel)},
    }

apt_repos_by_codename = {
    "noble": inspect_codename_apt("noble"),
    "trixie": inspect_codename_apt("trixie"),
}

def find_wheel(prefix: str, version: str) -> dict:
    hits = sorted((inputs / "verifier" / "wheels").glob(f"{prefix}-{version}*.whl"))
    assert hits, f"Missing wheel {prefix}=={version}"
    rel = hits[0].relative_to(inputs).as_posix()
    return {"version": version, "file": rel, "sha256": sha256_file(hits[0])}

upstream_rev = os.environ.get("MAGPIE_UPSTREAM_TB_REV", "").strip()
if len(upstream_rev) != 40 or any(ch not in "0123456789abcdef" for ch in upstream_rev):
    raise SystemExit("MAGPIE_UPSTREAM_TB_REV must be set to the verified 40-char hex Terminal-Bench 2.1 upstream commit SHA.")

tasks_out = {}
for task_id in ("constraints-scheduling", "log-summary-date-ranges", "multi-source-data-merger"):
    verified = json.loads((inputs / "tasks" / f".{task_id}.verified.json").read_text())
    tasks_out[task_id] = {
        "id": task_id,
        "harborRef": f"terminal-bench/{task_id}",
        "harborDigest": verified["harborDigest"],
        "upstreamRevision": upstream_rev,
        "instructionSha256": verified["instructionSha256"],
        "environmentTreeSha256": verified["environmentTreeSha256"],
        "testsTreeSha256": verified["testsTreeSha256"],
        "testShSha256": verified["testShSha256"],
        "image": inspect_image(f"magpie-m2-outer-{task_id}:staged", f"images/{task_id}.tar"),
    }

inner_img = inspect_image("magpie-m2-inner:staged", "images/inner.tar")
sup_img = inspect_image("magpie-m2-supervisor:staged", "images/supervisor.tar")
manifest = {
    "schemaVersion": 1,
    "status": "resolved",
    "platform": platform,
    "platformDigest": inner_img["platformDigest"],
    "dockerContext": docker_ctx,
    "nodeVersion": "26.15.0",
    "pnpmVersion": "10.30.3",
    "uvTools": {
        "smevals": {"version": "0.2.0", "file": "uv-tools/smevals-0.2.0.tar", "sha256": sha256_file(inputs / "uv-tools/smevals-0.2.0.tar")},
        "harbor": {"version": "0.30.0", "file": "uv-tools/harbor-0.30.0.tar", "sha256": sha256_file(inputs / "uv-tools/harbor-0.30.0.tar")},
    },
    "runtime": {
        "nodeBinaryPath": "runtime/bin/node",
        "nodeBinarySha256": sha256_file(inputs / "runtime/bin/node"),
        "nodeSharedLibs": [
            {"file": "runtime/bin/libatomic.so.1", "sha256": sha256_file(inputs / "runtime/bin/libatomic.so.1")},
        ],
        "workspaceArchivePath": "runtime/workspace.tar.gz",
        "workspaceArchiveSha256": sha256_file(inputs / "runtime/workspace.tar.gz"),
        "innerImage": inner_img,
        "supervisorImage": sup_img,
    },
    "verifierDeps": {
        "uvVersion": "0.9.5",
        "pythonVersion": "3.13",
        "aptCurl": {"file": curl_deb_rel, "sha256": sha256_file(inputs / curl_deb_rel)},
        "aptPackagesIndex": {"file": "verifier/apt/Packages", "sha256": sha256_file(inputs / "verifier/apt/Packages")},
        "aptReposByCodename": apt_repos_by_codename,
        "uvInstaller": {"url": "https://astral.sh/uv/0.9.5/install.sh", "file": install_rel, "sha256": sha256_file(inputs / install_rel)},
        "uvDistribution": {"url": f"https://github.com/astral-sh/uv/releases/download/0.9.5/uv-{uv_triple}.tar.gz", "file": uv_dist_rel, "sha256": sha256_file(inputs / uv_dist_rel)},
        "pythonArchive": {"file": "verifier/python/python-3.13.tar.gz", "sha256": sha256_file(inputs / "verifier/python/python-3.13.tar.gz")},
        "wheels": {
            "pytest": find_wheel("pytest", "8.4.1"),
            "pytest-json-ctrf": find_wheel("pytest_json_ctrf", "0.3.5"),
            "pandas": find_wheel("pandas", "2.3.3"),
            "pyarrow": find_wheel("pyarrow", "22.0.0"),
        },
    },
    "tasks": tasks_out,
    "reproductionCommands": {
        "prepare": 'MAGPIE_UPSTREAM_TB_REV="$rev" ./evals/magpie/runtime/prepare.sh --inputs "$INPUTS"',
        "downloadTask": "uvx harbor@0.30.0 download \"terminal-bench/$task@sha256:$digest\" --export -o \"$INPUTS/tasks\"",
        "loadImage": "docker image load --input \"$INPUTS/images/$task.tar\"",
        "stage": "pnpm magpie-eval stage --inputs $INPUTS --out $CAMPAIGN",
    },
}
(inputs / "stage.v1.json").write_text(json.dumps(manifest, indent=2) + "\n")
PY

echo "Prepared and recorded resolved offline inputs in $INPUTS/stage.v1.json" >&2

#!/usr/bin/env bash
set -euo pipefail

# Authorized public preparation for Magpie M2 offline evaluation inputs.
# Separated strictly from offline `stageInputs`: this script materializes only
# the three allowlisted Terminal-Bench 2.1 tasks, common Linux runtime, images,
# offline uv tools, and grading-only verifier dependencies outside any Git repo.

usage() {
  cat >&2 <<'EOF'
Usage: prepare.sh --inputs <dir> [--platform <linux/arm64|linux/amd64>]
EOF
  exit 2
}

INPUTS=""
PLATFORM="${MAGPIE_TARGET_PLATFORM:-linux/arm64}"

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
    *)
      usage
      ;;
  esac
done

[ -n "$INPUTS" ] || usage

case "$PLATFORM" in
  linux/arm64|linux/amd64) ;;
  *)
    echo "Unsupported target platform: $PLATFORM" >&2
    exit 2
    ;;
esac

REPO_ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
VERIFY_PY="$REPO_ROOT/evals/magpie/outer/verify_task.py"

export SKIP_SKILLS_INSTALL=1

# 1. Verify host Docker context, Compose, and selected Linux platform.
docker info --format '{{.OSType}}/{{.Architecture}}' >/dev/null
docker compose version >/dev/null

mkdir -p -m 0700 "$INPUTS/tasks" "$INPUTS/images" "$INPUTS/runtime/bin" \
  "$INPUTS/runtime/workspace" "$INPUTS/uv-tools" \
  "$INPUTS/verifier/apt" "$INPUTS/verifier/uv-installer" \
  "$INPUTS/verifier/python" "$INPUTS/verifier/wheels"

# 2. Materialize ONLY the three allowlisted Terminal-Bench 2.1 entries by exact digest.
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
    uvx harbor@0.30.0 download "terminal-bench/$task@sha256:$digest" --export -o "$target"
  fi
  uv run --offline --no-project --with harbor==0.30.0 python -B \
    "$VERIFY_PY" --task-dir "$target" --expected-digest "sha256:$digest" --json >/dev/null
done

# 3. Stage read-only Linux workspace (no .git, personal homes, Docker socket, hidden/solutions).
# Workspace links remain outside node_modules and Linux deps are installed with pnpm 10.30.3.
rsync -a --delete \
  --exclude '.git' \
  --exclude 'node_modules' \
  --exclude '.agents' \
  --exclude '.claude' \
  --exclude '.cursor' \
  --exclude '.opencode' \
  --exclude 'evals/magpie/inner/hidden' \
  --exclude 'evals/magpie/inner/reference' \
  "$REPO_ROOT/package.json" \
  "$REPO_ROOT/pnpm-lock.yaml" \
  "$REPO_ROOT/pnpm-workspace.yaml" \
  "$REPO_ROOT/tsconfig.base.json" \
  "$REPO_ROOT/packages" \
  "$REPO_ROOT/birds" \
  "$REPO_ROOT/scripts" \
  "$INPUTS/runtime/workspace/"

# 4. Warm offline uv tools (smevals@0.2.0 and harbor@0.30.0) without pulling models.
uvx smevals@0.2.0 --version >/dev/null
uvx harbor@0.30.0 --version >/dev/null

cat >&2 <<EOF
Prepared allowlisted tasks and workspace template in $INPUTS for $PLATFORM.
Complete image export/load, pinned Linux Node 26.15.0 + pnpm 10.30.3 install,
and grading-only verifier assets (apt curl, uv 0.9.5, Python 3.13, pytest 8.4.1,
pytest-json-ctrf 0.3.5, pandas 2.3.3, pyarrow 22.0.0), then record observed
hashes into stage.v1.json and run:
  pnpm magpie-eval stage --inputs "$INPUTS" --out "\$CAMPAIGN"
EOF

import { describe, expect, it } from "vitest";
import { parseShellActions } from "../../parseShellActions/parseShellActions.ts";
import { findBuildRefusal } from "../buildCommandPolicy.ts";

const REFUSAL_PATTERN = /Magpie handles Git and publishing/;
const GIT_HEREDOC = "<<EOF\ngit push\nEOF";

/** Checks that a build refuses a command and an ordinary launch does not. */
function _expectOnlyBuildRefusal(command: string): void {
  expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
  const hasOrdinaryRefusal = parseShellActions(command).some((action) => {
    return action.kind === "build-refused";
  });
  expect(hasOrdinaryRefusal).toBe(false);
}

describe("build command policy for the input of a shell", () => {
  it.each([
    `{ bash; } ${GIT_HEREDOC}`,
    `(bash) ${GIT_HEREDOC}`,
    `( ( nice bash ) ) 2>&1 ${GIT_HEREDOC}`,
    `if true; then bash; fi ${GIT_HEREDOC}`,
    `for i in 1; do bash; done ${GIT_HEREDOC}`,
    `case a in a) bash;; esac ${GIT_HEREDOC}`,
    "{ true; bash -s x; } <<< 'npm publish'",
    `{ bash 3<&0; } ${GIT_HEREDOC}`,
    `f() { bash; }; f ${GIT_HEREDOC}`,
    "exec <<< 'git push'; bash",
    `sh -c bash ${GIT_HEREDOC}`,
    "cat <<'EOF' | bash\ngit push\nEOF",
    "bash /dev/stdin <<< 'git push'",
    "{ source /dev/fd/0; } <<< 'git push'",
    `. /dev/stdin ${GIT_HEREDOC}`,
  ])("refuses text that reaches a shell in %j", (command) => {
    _expectOnlyBuildRefusal(command);
  });

  it.each([
    `{ cat; } ${GIT_HEREDOC}`,
    `{ bash <<< true; } ${GIT_HEREDOC}`,
    `{ bash < run.sh; } ${GIT_HEREDOC}`,
    `{ bash; } 3${GIT_HEREDOC}`,
    "cat <<'EOF' | tee notes.txt\ngit push\nEOF",
    "bash <<EOF\nbash\nEOF",
    "{ bash; } <<EOF\ngit status\nEOF",
    "source ./env.sh <<< 'git push'",
  ])("allows %j", (command) => {
    expect(findBuildRefusal(command)).toBeUndefined();
  });
});

describe("build command policy for the arguments of a script", () => {
  it.each([
    "sh -c '\"$@\"' _ git push",
    "sh -c 'exec \"$@\"' _ git push",
    "sh -c '$0 push' git",
    "sh -c '${1:-true} \"${2}\"' _ npm publish",
    "sh -c 'nice \"${@:2}\"' _ x git push",
    "npx sh -c '$*' _ gh pr create",
    "find . -exec sh -c '\"$@\"' _ git add {} +",
    "bash -s -- git push <<< '\"$@\"'",
    'run() { "$@"; }; run git push',
    'run() { echo "+ $*"; "$@"; }\nif run git push; then :; fi',
    'function run { nice "$@"; }; A=1 run npm publish',
    'retry() { until "$@"; do sleep 1; done; }; retry git push',
    'run() { local label=$1; shift; "$@"; }; run Push git push',
    'run() { "$@"; }; echo "$(run git push)"',
    'set -- git push; "$@"',
    "set gh pr create; $1 $2 $3",
    'set -e npm publish; "$@"',
    'set - git push; "$@"',
    "bash /dev/stdin git push <<< '\"$@\"'",
  ])("refuses the arguments that %j runs", (command) => {
    _expectOnlyBuildRefusal(command);
  });

  it.each([
    "sh -c 'echo \"$@\"' _ git push",
    "sh -c 'grep -l \"$1\" *.md' _ git",
    "sh -c '\"$@\"' _ git status",
    "sh -c 'npm run \"$1\"' _ publish",
    "sh -c 'echo \"$1\"; $2 test' _ git npm",
    "awk '{ print $1 }' git push",
    'run() { "$@"; }; run npm test; run git log -3',
    'log() { echo "$@"; }; log git push',
    'set -euo pipefail; "$@"',
  ])("allows %j", (command) => {
    expect(findBuildRefusal(command)).toBeUndefined();
  });

  it("checks many calls of a function without slowing down", () => {
    const calls = "run npm test\n".repeat(500);
    const script = `run() { ${'"$@"; '.repeat(20)}shift; }\n${calls}`;
    expect(findBuildRefusal(script)).toBeUndefined();
    expect(findBuildRefusal(`${script}run git push`)).toMatch(REFUSAL_PATTERN);
  });
});

describe("build command policy for subcommands that are programs", () => {
  it.each([
    "git-push",
    "/usr/lib/git-core/git-tag v1",
    "env A=1 git-receive-pack .",
    "npx git-commit -m x",
    "env --weird git-push",
    "docker-buildx build --push .",
    "docker-compose --context x push",
  ])("refuses %s", (command) => {
    _expectOnlyBuildRefusal(command);
  });

  it.each([
    "/usr/lib/git-core/git-log -3",
    "git-diff --stat",
    "docker-compose up",
    "docker-buildx build .",
    "./scripts/git-info.sh",
  ])("allows %s", (command) => {
    expect(findBuildRefusal(command)).toBeUndefined();
  });
});

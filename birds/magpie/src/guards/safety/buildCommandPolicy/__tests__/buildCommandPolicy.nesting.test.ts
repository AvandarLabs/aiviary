import { describe, expect, it } from "vitest";
import { parseShellActions } from "../../parseShellActions/parseShellActions.ts";
import { findBuildRefusal } from "../buildCommandPolicy.ts";

const REFUSAL_PATTERN = /Magpie handles Git and publishing/;

describe("build command policy inside other commands", () => {
  it.each([
    "/usr/bin/git push",
    "GIT push",
    "$HOME/bin/gh pr create",
    "command git push",
    "nohup git push &",
    "timeout -s KILL 10 gh pr create",
    "GIT_DIR=x git commit",
    "sudo -u me npm publish",
    "env -S 'gh pr create'",
    "eval 'npm publish'",
    "sh -c 'npm publish'",
    "bash -lc 'cd x && gh pr create'",
    "ENV A=1 git push",
    "/usr/bin/Nice -n 5 npm publish",
    "SH -c 'git push'",
    "npx NOHUP Bash -c 'gh pr create'",
    "sudo bash -c 'bash -c \"git push\"'",
  ])("refuses the wrapped command %s", (command) => {
    expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
  });

  it.each([
    "npm test && git add . && git commit -m x",
    "npm test || gh pr create",
    "ls\ngit push",
    'npm test && \\\n  git add -A && \\\n  git commit -m "x\n\ny"',
    "npm \\\n  publish",
    "bash -c 'npm test && \\\n git push'",
    "git status | git push",
    "(cd x && npm publish)",
    "if git push; then echo ok; fi",
    'for f in a b; do git add "$f"; done',
    "case x in x) git push;; esac",
    "f() { git push; }; f",
    "function f { git push; }; f",
    "function f { if git push; then echo ok; fi; }; f",
    "function f() { ! git push; }; f",
    "coproc NAME { git push; }",
    "coproc git push",
    "! git push",
    "time git push",
    "time -p git push",
    "command time git push",
    "git push 2>&1 | tail -5",
  ])("refuses one command of %j", (command) => {
    expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
  });

  it.each([
    "echo `git push`",
    'echo "$(gh pr create)"',
    "x=$(git stash)",
    "echo ${X:-$(git push)}",
    "cat <(git push)",
    "echo x > $(git add .)",
    "cat <<EOF\n$(git push)\nEOF",
  ])("refuses the substitution in %j", (command) => {
    expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
  });

  it.each([
    "bash <<'EOF'\nnpm test\ngit add -A\ngit commit -m x\nEOF",
    "bash - <<-EOF\n\tgit push\n\tEOF",
    "sudo sh -s -- a 0<<EOF\ngh pr create\nEOF",
    "cat <<A && bash <<B\ntext\nA\ngit push\nB",
    "bash <<< 'git push'",
  ])("refuses text that a shell runs from its input in %j", (command) => {
    expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
  });

  it.each([
    "cat > release.sh <<'EOF'\ngit push\nEOF",
    "bash build.sh <<EOF\ngit push\nEOF",
    "sh -c cat <<EOF\ngit push\nEOF",
    "bash 3<<EOF\ngit push\nEOF",
    "bash <<A && cat <<B\nnpm test\nA\ngit push\nB",
    "cat <<< 'git push'",
  ])("allows text that no shell runs in %j", (command) => {
    expect(findBuildRefusal(command)).toBeUndefined();
  });

  it.each([
    "ls | xargs -0 -n 1 git add",
    "ls | xargs -I {} git add {}",
    "ls | xargs env gh pr view",
    "ls | xargs npm publish",
    "ls | xargs sh -c 'git add \"$@\"' _",
    "ls | xargs --replace gh pr view",
    "ls | xargs --replace -r git add {}",
    "ls | xargs --replace -n1 git add {}",
    "ls | xargs --eof -n1 git add",
    "ls | xargs --max-lines -n1 npm publish",
    "ls | xargs --eof npm -P publish",
    "ls | xargs --replace={} -r git add {}",
    "echo push | xargs git",
    "find . -execdir npm publish {} +",
    "find . -ok gh pr view \\;",
    "find . -exec sh -c 'git add \"$1\"' _ {} \\;",
    "find . -exec echo {} \\; -exec npm publish \\;",
    "ls | xargs find . -exec gh pr view {} \\;",
  ])("refuses the command that %s starts", (command) => {
    expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
  });

  it.each([
    "env --ignore-env gh pr create",
    "nice --weird npm publish",
    "nice --weird GIT push",
    "sudo --weird docker push a/b",
    "ls | xargs --weird gh pr view",
  ])("refuses a guarded command after the unknown option in %s", (command) => {
    expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
  });

  it.each([
    "command -v git",
    "which gh",
    "mkdir -p docker/push",
    "cd git && npm test",
    "npm test # git push",
    'test -z "$(git status --porcelain)"',
    "timeout 5 git --no-pager log -3",
    "npm test && \\\n  git \\\n  status",
    "bash -c 'git -C \"$DIR\" diff --stat | cat'",
    "case $x in git) npm test;; esac",
    "env --weird true",
    "ls | xargs grep gh",
    "ls | xargs --replace echo {}",
    "ls | xargs --replace -r echo git push",
    "ls | xargs -n 1 echo git push",
    "find . -name git -exec grep -l npm {} +",
    "time -p npm test",
  ])("allows %s", (command) => {
    expect(findBuildRefusal(command)).toBeUndefined();
  });

  it("checks long chains and ambiguous options without branching", () => {
    const chain = "find . -exec npx xargs -n 1 ".repeat(10);
    expect(findBuildRefusal(`${chain} git push`)).toMatch(REFUSAL_PATTERN);
    expect(findBuildRefusal(`${chain} git status`)).toBeUndefined();

    const ambiguous = `yarn ${"--a workspace ".repeat(500)}`;
    expect(findBuildRefusal(`${ambiguous} x test`)).toBeUndefined();
    expect(findBuildRefusal(`${ambiguous} x npm publish`)).toMatch(
      REFUSAL_PATTERN,
    );

    const runners = "npx --a env B=1 ".repeat(20);
    expect(findBuildRefusal(`${runners} git push`)).toMatch(REFUSAL_PATTERN);
    expect(findBuildRefusal(`${runners} git status`)).toBeUndefined();
  });

  it.each(["npx --a ", "npx env B=1 ", "find . -exec npx xargs -n 1 "])(
    "refuses an endless chain of %sinstead of running out of memory",
    (link) => {
      expect(findBuildRefusal(`${link.repeat(1000)} git status`)).toMatch(
        /more than 50 other commands: Magpie handles Git and publishing/,
      );
    },
  );

  it.each([
    `${"command ".repeat(17)}git push`,
    `${"env ".repeat(17)}npm publish`,
    `${"ENV ".repeat(40)}git push`,
    `${"nice ".repeat(16)}A=1 git push`,
    `npx ${"env ".repeat(17)}git push`,
    `ls | xargs ${"env ".repeat(17)}git add`,
    `find . -exec ${"env ".repeat(17)}git add {} +`,
  ])("refuses more wrappers than the parser follows in %s", (command) => {
    expect(findBuildRefusal(command)).toMatch(
      /too many wrappers: Magpie handles Git and publishing/,
    );
    expect(
      parseShellActions({ command }).some((action) => {
        return action.kind === "build-refused";
      }),
    ).toBe(false);
  });

  it.each([
    `${"command ".repeat(15)}npm test`,
    `${"env A=1 ".repeat(15)}git status`,
    `npx ${"env ".repeat(15)}git log`,
  ])("allows a harmless command behind many wrappers in %s", (command) => {
    expect(findBuildRefusal(command)).toBeUndefined();
  });

  it.each([
    [`pnpm exec sh -c '${"eval ".repeat(9)}git push'`, /analysis depth/],
    [`uv run bash <<EOF\n${"eval ".repeat(9)}git push\nEOF`, /analysis depth/],
    ["pnpm exec sh -c 'git push\n\"'", /Unclosed double quote/],
    ["bash <<'EOF'\ngit push\n\"\nEOF", /Unclosed double quote/],
    ["pnpm exec env -S 'git\\_push'", /env -S with unresolved command/],
    ["npx xargs --weird sh -c 'git push'", /unrecognized xargs option/],
  ])(
    "refuses the text that the parser cannot read in %j",
    (command, reason) => {
      expect(findBuildRefusal(command)).toMatch(reason);
      expect(
        parseShellActions({ command }).some((action) => {
          return action.kind === "build-refused";
        }),
      ).toBe(false);
    },
  );

  it("refuses git add but allows prettier on 5000 files", () => {
    const files = "src/file.ts ".repeat(5000);
    expect(findBuildRefusal(`npx prettier ${files}`)).toBeUndefined();
    expect(findBuildRefusal(`git add ${files}`)).toMatch(REFUSAL_PATTERN);
  });
});

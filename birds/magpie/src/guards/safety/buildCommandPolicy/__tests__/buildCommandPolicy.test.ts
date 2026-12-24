import { afterEach, describe, expect, it } from "vitest";
import {
  createFakeSafetyContext,
  createSafetySuiteCleanup,
  getSixtySecondsMs,
  isAlwaysCurrent,
  makeBashEventFromCommand,
  makeWriteEventFromPath,
} from "../../__tests__/safetyTestHelpers.ts";
import type { Admission } from "../../safety.types.ts";
import { createWorkspace } from "../../workspacePathHelpers/launchLayoutHelpers.ts";
import {
  authorizeBuildCommand,
  findBuildRefusal,
} from "../buildCommandPolicy.ts";

const REFUSAL_PATTERN = /Magpie handles Git and publishing/;

const suite = createSafetySuiteCleanup();

afterEach(async () => {
  await suite.cleanupAll();
});

/** Authorizes one build command with a dialog that would approve anything. */
async function _authorizeWithApprovingDialog(command: string): Promise<{
  admission: Admission;
  confirm: ReturnType<typeof createFakeSafetyContext>["confirm"];
}> {
  const fixture = await suite.makeFixture();
  const { ctx, confirm } = createFakeSafetyContext({
    cwd: fixture.cwd,
    confirm: async () => {
      return true;
    },
  });
  const admission = await authorizeBuildCommand({
    workspace: await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    }),
    event: makeBashEventFromCommand(command),
    ctx,
    remainingMs: getSixtySecondsMs,
    isCurrent: isAlwaysCurrent,
  });
  return { admission, confirm };
}

describe("build command policy", () => {
  it.each([
    "git commit -m x",
    "git -C . push",
    "git add .",
    "git stash",
    "git switch x",
    "git config a.b c",
    "env A=1 git push",
    "sudo git tag v1",
    "bash -c 'git add .'",
    'eval "git commit"',
    "echo $(git gc)",
    "echo a | xargs git rm",
    "find . -exec git add {} \\;",
    "git $SUB",
    "git -c alias.s=commit s",
    "gh pr view",
    "glab mr list",
    "npm publish",
    "pnpm -r publish",
    "yarn npm publish",
    "bun publish",
    "cargo publish",
    "uv publish",
    "poetry publish",
    "twine upload dist/*",
    "gem push a.gem",
    "docker push a/b",
    "podman push a/b",
    "docker buildx build --push .",
  ])("refuses %s without asking the person", async (command) => {
    expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);

    const { admission, confirm } = await _authorizeWithApprovingDialog(command);
    expect(admission).toEqual({
      block: true,
      reason: expect.stringMatching(REFUSAL_PATTERN),
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([
    "git status --short",
    "git diff HEAD~1",
    "git log -3",
    "git show HEAD:a.ts",
    "git blame a.ts",
    "git grep x",
    "git ls-files",
    "git rev-parse HEAD",
    "echo 'git push'",
    "grep gh notes.txt",
    "npm test",
    "docker build .",
    "pnpm install",
    "cargo test",
    "uv run pytest",
  ])("allows %s", async (command) => {
    expect(findBuildRefusal(command)).toBeUndefined();

    const { admission, confirm } = await _authorizeWithApprovingDialog(command);
    expect(admission.block).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("names the Git commands that still work", () => {
    expect(findBuildRefusal("git branch")).toBe(
      "Blocked git: Magpie handles Git and publishing during a build. " +
        "Allowed Git commands: status, diff, log, show, blame, grep, " +
        "ls-files, ls-tree, rev-parse, rev-list, merge-base, cat-file, " +
        "describe, shortlog.",
    );
  });

  it.each([
    "git diff --cached --output=.git/HEAD",
    "git log -p --output .env",
    "git -C a show HEAD --output=x",
    "git blame --output=x a.ts",
    "git rev-list --output=x HEAD",
    "git shortlog --output=x HEAD",
    "bash -c 'git diff --output=x'",
    "git blame --contents -- --output=x a.ts",
    "git shortlog --author -- --output=x HEAD",
    "git diff --no-index -S -- --output=x a b",
  ])("refuses to let Git write a file in %s", async (command) => {
    const { admission, confirm } = await _authorizeWithApprovingDialog(command);

    expect(admission).toEqual({
      block: true,
      reason: expect.stringMatching(
        /--output: Magpie handles Git and publishing .* redirect/,
      ),
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([
    "git grep -O'npm publish' x",
    "git grep -nOless x",
    "git grep --open-files-in-pager=less x",
    "git grep --open x",
    "git grep -e -- -Oless",
    "git grep -ne -- -Oless",
    "git grep -f -- -Oless",
    "git grep -e -e -Oless",
  ])("refuses to let Git start a program in %s", (command) => {
    expect(findBuildRefusal(command)).toMatch(
      /git grep -O: Magpie handles Git and publishing/,
    );
  });

  it.each([
    "git diff --output-indicator-new=+ HEAD",
    "git diff -- ./--output=x",
    "git log -S--output=x",
    "git diff -Oorder.txt HEAD",
    "git grep -eOne",
    "git grep -e -O3",
    "git grep -ne -O3 -e -O2 -- a.ts",
    "git grep -f -Opatterns",
    "git grep -- -O3",
    "git grep --only-matching x",
    "git grep x -- -O",
    "git diff > changes.patch",
  ])("allows Git to read in %s", (command) => {
    expect(findBuildRefusal(command)).toBeUndefined();
  });

  it.each(["mkdir a && rm -r a", "mkdir a && \\\n  rm -r a"])(
    "asks for consent as before when %j is only risky",
    async (command) => {
      const { admission, confirm } =
        await _authorizeWithApprovingDialog(command);

      expect(confirm).toHaveBeenCalledTimes(1);
      expect(admission.block).toBe(false);
      expect(admission.block || (await admission.revalidate?.())).toEqual({
        ok: true,
      });
    },
  );

  it.each(["echo x > .env", "true && \\\n  rm -rf .git"])(
    "keeps the M4 refusal of the protected target in %j",
    async (command) => {
      const { admission, confirm } =
        await _authorizeWithApprovingDialog(command);

      expect(admission).toEqual({
        block: true,
        reason: expect.not.stringMatching(REFUSAL_PATTERN),
      });
      expect(confirm).not.toHaveBeenCalled();
    },
  );

  it("blocks a command that cannot be analyzed", async () => {
    const { admission } = await _authorizeWithApprovingDialog(
      `xargs ${"-0 ".repeat(50_000)}true`,
    );

    expect(admission).toEqual({
      block: true,
      reason: "Blocked: safety authorization failed unexpectedly.",
    });
  });

  it("leaves file tools and malformed commands to M4", async () => {
    const fixture = await suite.makeFixture();
    const { ctx } = createFakeSafetyContext({ cwd: fixture.cwd });
    const shared = {
      workspace: await createWorkspace({
        cwd: fixture.cwd,
        packageDir: fixture.packageDir,
      }),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    };

    const write = await authorizeBuildCommand({
      ...shared,
      event: makeWriteEventFromPath("src/app.ts"),
    });
    expect(write).toMatchObject({ block: false, target: { exists: false } });

    const malformed = await authorizeBuildCommand({
      ...shared,
      event: {
        type: "tool_call",
        toolCallId: "tc-bash-2",
        toolName: "bash",
        input: {},
      },
    });
    expect(malformed).toEqual({
      block: true,
      reason: "Blocked bash: invalid command input.",
    });
  });
});

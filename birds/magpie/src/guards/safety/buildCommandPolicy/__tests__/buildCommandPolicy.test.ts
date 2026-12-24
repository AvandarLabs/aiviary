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

  it("asks for consent as before when a command is only risky", async () => {
    const { admission, confirm } =
      await _authorizeWithApprovingDialog("mkdir a && rm -r a");

    expect(admission.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("keeps the M4 refusal of a protected target", async () => {
    const { admission, confirm } =
      await _authorizeWithApprovingDialog("echo x > .env");

    expect(admission).toEqual({
      block: true,
      reason: expect.not.stringMatching(REFUSAL_PATTERN),
    });
    expect(confirm).not.toHaveBeenCalled();
  });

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

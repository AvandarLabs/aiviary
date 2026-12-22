import { chmod, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  runCheckpointGit,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { makeSanitizedGitEnvironment } from "../../../guards/checkpoint/enumerateWorkspaceHelpers/gitSubprocessHelpers.ts";
import {
  assertPlanTargets,
  createPlanningScope,
  scanPlanTree,
} from "../workspaceHelpers.ts";
import {
  DATES_DIGEST,
  PLAN_RUN_ID,
  pathExists,
  writeDatesFixtureFile,
} from "./workspaceTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("Git read-only safeguards: fsmonitor sentinel, failed probe, and unchanged index", () => {
  it("disables repo-local core.fsmonitor, sets GIT_NO_LAZY_FETCH=1, and leaves index, HEAD, and refs untouched", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await writeDatesFixtureFile(fixture.cwd);

    const sentinelFile = join(fixture.root, "fsmonitor-ran.txt");
    const hookScript = join(fixture.root, "fsmonitor-sentinel.sh");
    await writeFile(
      hookScript,
      `#!/bin/sh\nprintf 'ran\\n' > "${sentinelFile}"\nprintf '/\\0'\n`,
      "utf8",
    );
    await chmod(hookScript, 0o755);

    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["config", "core.fsmonitor", hookScript],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["config", "core.fsmonitorHookVersion", "1"],
    });

    // Positive control: plain Git without core.fsmonitor=false fires the hook.
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["status", "--short"],
    });
    expect(await pathExists(sentinelFile)).toBe(true);
    await unlink(sentinelFile);
    expect(await pathExists(sentinelFile)).toBe(false);

    const indexPath = join(fixture.cwd, ".git", "index");
    const headPath = join(fixture.cwd, ".git", "HEAD");
    const indexBefore = await readFile(indexPath);
    const headBefore = await readFile(headPath);
    const refsBefore = await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["show-ref"],
    });

    expect(makeSanitizedGitEnvironment()["GIT_NO_LAZY_FETCH"]).toBe("1");

    const planHome = join(fixture.root, "fsmonitor-plan-home");
    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: planHome,
      create: true,
    });
    const binding = await scanPlanTree({
      scope,
      runId: PLAN_RUN_ID,
      declarationDigest: DATES_DIGEST,
    });
    await assertPlanTargets({ scope, files: ["src/date.ts", "src/new.ts"] });

    expect(binding.sourceMode).toBe("git");
    expect(await pathExists(sentinelFile)).toBe(false);
    expect(await readFile(indexPath)).toEqual(indexBefore);
    expect(await readFile(headPath)).toEqual(headBefore);
    expect(
      await runCheckpointGit({
        repositoryDirectory: fixture.cwd,
        args: ["show-ref"],
      }),
    ).toBe(refsBefore);
  });

  it("rejects failed Git probes and Git admin cwds before mkdir", async () => {
    const malformedFixture = await createCheckpointTempFixture();
    await writeFile(
      join(malformedFixture.cwd, ".git"),
      "gitdir: /nonexistent/broken-gitdir\n",
      "utf8",
    );
    const malformedHome = join(malformedFixture.root, "should-not-exist");
    await expect(
      createPlanningScope({
        cwd: malformedFixture.cwd,
        home: malformedHome,
        create: true,
      }),
    ).rejects.toThrow(/git/i);
    expect(await pathExists(malformedHome)).toBe(false);

    const noGitFixture = await createCheckpointTempFixture();
    const noGitHome = join(noGitFixture.root, "no-git-home");
    await expect(
      createPlanningScope({
        cwd: noGitFixture.cwd,
        home: noGitHome,
        create: true,
        gitEnv: { PATH: "" },
      }),
    ).rejects.toThrow(/git/i);
    expect(await pathExists(noGitHome)).toBe(false);

    const gitDirFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(gitDirFixture.cwd);
    const adminCwdHome = join(gitDirFixture.root, "admin-cwd-home");
    await expect(
      createPlanningScope({
        cwd: join(gitDirFixture.cwd, ".git"),
        home: adminCwdHome,
        create: true,
      }),
    ).rejects.toThrow();
    expect(await pathExists(adminCwdHome)).toBe(false);
  });
});

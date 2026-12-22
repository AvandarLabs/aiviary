import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  runCheckpointGit,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../../guards/checkpoint/capture.ts";
import { readCheckpointManifest } from "../../../guards/checkpoint/storageHelpers/manifestStorageHelpers.ts";
import { createWorkspace } from "../../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { createPlanningScope, scanPlanTree } from "../workspaceHelpers.ts";
import {
  DATES_DIGEST,
  EMPTY_DIGEST,
  OTHER_RUN_ID,
  pathExists,
  writeDatesFixtureFile,
} from "./workspaceTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("planning workspace tree parity and encoding", () => {
  it("matches checkpoint.tree.scan in Git repos and changes digest on ID or declaration changes without writing checkpoints", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await writeDatesFixtureFile(fixture.cwd);
    await writeFile(join(fixture.cwd, "deleted.txt"), "gone\n", "utf8");
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "src/date.ts", "deleted.txt"],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "add dates and deleted file"],
    });
    await unlink(join(fixture.cwd, "deleted.txt"));
    await writeFile(join(fixture.cwd, "untracked.txt"), "draft\n", "utf8");
    await writeFile(join(fixture.cwd, ".env"), "SECRET=1\n", "utf8");
    await mkdir(join(fixture.cwd, "node_modules", "pkg"), { recursive: true });
    await writeFile(
      join(fixture.cwd, "node_modules", "pkg", "index.js"),
      "export {}\n",
      "utf8",
    );

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const manifest = await readCheckpointManifest(checkpoint.directory);
    const manifestPaths = new Set(
      manifest.entries.map((entry) => {
        return entry.path;
      }),
    );

    const planHome = join(fixture.root, "plan-home");
    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: planHome,
      create: true,
    });
    const plan = await scanPlanTree({
      scope,
      runId: checkpoint.tree.runId,
      declarationDigest: DATES_DIGEST,
      retainedPaths: manifestPaths,
    });

    expect(plan.digest).toBe(await checkpoint.tree.scan(DATES_DIGEST));
    expect(plan.sourceMode).toBe("git");
    expect(plan.cwd).toBe(scope.cwd);
    expect(plan.cwdIdentity).toEqual({
      dev: scope.cwdIdentity.dev.toString(10),
      ino: scope.cwdIdentity.ino.toString(10),
    });
    expect(plan.cwdIdentity.dev).toMatch(/^\d+$/);
    expect(plan.cwdIdentity.ino).toMatch(/^\d+$/);
    expect(plan.git).toBeDefined();
    if (plan.git !== undefined && scope.git.status === "repo") {
      expect(plan.git.topLevel).toBe(scope.git.topLevel);
      expect(plan.git.gitDir).toBe(scope.git.gitDir);
      expect(plan.git.gitCommonDir).toBe(scope.git.gitCommonDir);
      expect(plan.git.identities).toEqual(
        scope.gitIdentities.map((identity) => {
          return {
            dev: identity.dev.toString(10),
            ino: identity.ino.toString(10),
          };
        }),
      );
    }
    expect(plan.initialPaths).toEqual([
      "README.md",
      "deleted.txt",
      "src/date.ts",
      "untracked.txt",
    ]);
    expect(plan.presentPaths).toEqual([
      "README.md",
      "src/date.ts",
      "untracked.txt",
    ]);
    expect(plan.omissions["protected"]).toBeGreaterThanOrEqual(1);
    expect(plan.omissions["node_modules"]).toBe(1);
    expect(() => {
      return JSON.stringify(plan);
    }).not.toThrow();

    const differentRunId = await scanPlanTree({
      scope,
      runId: OTHER_RUN_ID,
      declarationDigest: DATES_DIGEST,
      retainedPaths: manifestPaths,
    });
    expect(differentRunId.digest).not.toBe(plan.digest);

    const differentDeclarations = await scanPlanTree({
      scope,
      runId: checkpoint.tree.runId,
      declarationDigest: EMPTY_DIGEST,
      retainedPaths: manifestPaths,
    });
    expect(differentDeclarations.digest).not.toBe(plan.digest);

    expect(await pathExists(join(planHome, "guards"))).toBe(false);
  });

  it("matches checkpoint.tree.scan in plain folders without creating checkpoints", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeDatesFixtureFile(fixture.cwd);
    await writeFile(join(fixture.cwd, "B.txt"), "B\n", "utf8");
    await writeFile(join(fixture.cwd, "_a.txt"), "_\n", "utf8");
    await writeFile(join(fixture.cwd, ".env.local"), "SECRET=plain\n", "utf8");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const manifest = await readCheckpointManifest(checkpoint.directory);
    const manifestPaths = new Set(
      manifest.entries.map((entry) => {
        return entry.path;
      }),
    );

    const planHome = join(fixture.root, "plain-plan-home");
    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: planHome,
      create: false,
    });
    expect(await pathExists(planHome)).toBe(false);
    expect(scope.birdHomeIdentity).toBeUndefined();

    const plan = await scanPlanTree({
      scope,
      runId: checkpoint.tree.runId,
      declarationDigest: EMPTY_DIGEST,
      retainedPaths: manifestPaths,
    });
    expect(plan.digest).toBe(await checkpoint.tree.scan(EMPTY_DIGEST));
    expect(plan.sourceMode).toBe("plain");
    expect(plan.git).toBeUndefined();
    expect(plan.omissions["protected"]).toBe(1);
    expect(await pathExists(planHome)).toBe(false);

    const otherRun = await scanPlanTree({
      scope,
      runId: OTHER_RUN_ID,
      declarationDigest: EMPTY_DIGEST,
      retainedPaths: manifestPaths,
    });
    expect(otherRun.digest).not.toBe(plan.digest);
  });
});

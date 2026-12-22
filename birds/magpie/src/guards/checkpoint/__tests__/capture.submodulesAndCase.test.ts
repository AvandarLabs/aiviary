import {
  link,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  symlink,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { capture } from "../capture.ts";
import { enumerate } from "../enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import {
  publishManifestAtomically,
  readCheckpointManifest,
} from "../storageHelpers/manifestStorageHelpers.ts";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  runCheckpointGit,
} from "./checkpointTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("capture submodules, symlink parents, case renames, and incomparable files", () => {
  it("omits tracked submodules and rejects overwriting an existing checkpoint manifest", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);

    const externalRepo = join(fixture.root, "ext-submod");
    await initCheckpointGitRepo(externalRepo);
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        externalRepo,
        "submod",
      ],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "add submodule"],
    });

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const listed = await enumerate(workspace);
    expect(listed.paths).not.toContain("submod");
    expect(listed.omissions["nested-repo"]).toBe(1);

    const checkpoint = await capture(workspace);
    const manifest = await readCheckpointManifest(checkpoint.directory);
    await expect(
      publishManifestAtomically({
        runDirectory: checkpoint.directory,
        manifest,
      }),
    ).rejects.toThrow();
  });

  it("returns unknown when a retained ignored file parent is swapped to a symlink", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await mkdir(join(fixture.cwd, "dir"), { recursive: true });
    await writeFile(join(fixture.cwd, "dir", "tracked-note.tmp"), "note\n");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);

    await writeFile(join(fixture.cwd, ".gitignore"), "dir/\n", "utf8");
    expect(await checkpoint.observe()).toBe("changed");
    const outsideDir = join(fixture.root, "outside-swap");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "tracked-note.tmp"), "outside\n");
    await rm(join(fixture.cwd, "dir"), { recursive: true, force: true });
    await symlink(outsideDir, join(fixture.cwd, "dir"));
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");
  });

  it("does not emit phantom changed progress after case-only rename followed by ignore rule", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    if (!workspace.isCaseInsensitive) {
      return;
    }

    await writeFile(join(fixture.cwd, "Foo.txt"), "case-content\n", "utf8");
    await mkdir(join(fixture.cwd, "SubDir"), { recursive: true });
    await writeFile(
      join(fixture.cwd, "SubDir", "Bar.txt"),
      "nested-case\n",
      "utf8",
    );

    const checkpoint = await capture(workspace);
    await rename(join(fixture.cwd, "Foo.txt"), join(fixture.cwd, "foo.txt"));
    await rename(
      join(fixture.cwd, "SubDir", "Bar.txt"),
      join(fixture.cwd, "SubDir", "bar.txt"),
    );
    await rename(join(fixture.cwd, "SubDir"), join(fixture.cwd, "subdir"));

    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.delta()).toEqual({
      added: 2,
      changed: 0,
      deleted: 2,
    });

    await writeFile(
      join(fixture.cwd, ".git", "info", "exclude"),
      "*.txt\n",
      "utf8",
    );
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 2,
      changed: 0,
      deleted: 2,
    });

    await writeFile(join(fixture.cwd, "foo.txt"), "edited-after\n", "utf8");
    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.observe()).toBe("unchanged");
  });

  it("does not double-count retained bytes after case-only rename and ignore rule", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    if (!workspace.isCaseInsensitive) {
      return;
    }

    const sixtyMiB = 60 * 1024 * 1024;
    const bigPath = join(fixture.cwd, "Big.bin");
    await writeFile(bigPath, "");
    await truncate(bigPath, sixtyMiB);

    const checkpoint = await capture(workspace);
    await rename(bigPath, join(fixture.cwd, "big.bin"));
    expect(await checkpoint.observe()).toBe("changed");

    await writeFile(
      join(fixture.cwd, ".git", "info", "exclude"),
      "*.bin\n",
      "utf8",
    );
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 1,
      changed: 0,
      deleted: 1,
    });
  }, 30_000);

  it("returns unknown from observe and delta instead of fake deletion when a retained file becomes hard-linked or excluded", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const trackedPath = join(fixture.cwd, "tracked.txt");
    await writeFile(trackedPath, "stable-bytes\n", "utf8");
    await mkdir(join(fixture.cwd, "sub"), { recursive: true });
    await writeFile(join(fixture.cwd, "sub", "nested.txt"), "nested\n", "utf8");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });

    const externalAlias = join(fixture.root, "external-hardlink.txt");
    await link(trackedPath, externalAlias);

    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");

    await unlink(externalAlias);
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });
    expect(await checkpoint.observe()).toBe("unchanged");

    await initCheckpointGitRepo(join(fixture.cwd, "sub"));
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");

    const symlinkFixture = await createCheckpointTempFixture();
    const origPath = join(symlinkFixture.cwd, "file.txt");
    await writeFile(origPath, "original\n", "utf8");
    const symlinkWs = await createWorkspace({
      cwd: symlinkFixture.cwd,
      packageDir: symlinkFixture.packageDir,
    });
    const symlinkCheckpoint = await capture(symlinkWs);
    await unlink(origPath);
    await symlink("other.txt", origPath);
    expect(await symlinkCheckpoint.observe()).toBe("unknown");
    expect(await symlinkCheckpoint.delta()).toBe("unknown");
  });

  it("unlinks the temporary manifest when fileHandle.close rejects and preserves prior write errors", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const manifest = await readCheckpointManifest(checkpoint.directory);

    const closeFailDir = join(fixture.root, "close-fail-run");
    await mkdir(closeFailDir, { mode: 0o700 });
    const closeError = new Error("simulated close EIO");
    let caughtClose: unknown;
    try {
      await publishManifestAtomically({
        runDirectory: closeFailDir,
        manifest,
        generateId: () => {
          return "a".repeat(32);
        },
        openFn: (async (...args: Parameters<typeof open>) => {
          const handle = await open(...args);
          const originalClose = handle.close.bind(handle);
          handle.close = async () => {
            await originalClose();
            throw closeError;
          };
          return handle;
        }) as typeof open,
      });
    } catch (error: unknown) {
      caughtClose = error;
    }
    expect(caughtClose).toBeInstanceOf(Error);
    if (!(caughtClose instanceof Error)) {
      throw new Error("Expected Error when fileHandle.close rejects.");
    }
    expect(caughtClose.cause).toBe(closeError);
    expect(await readdir(closeFailDir)).toEqual([]);

    const syncFailDir = join(fixture.root, "sync-fail-run");
    await mkdir(syncFailDir, { mode: 0o700 });
    const syncError = new Error("simulated sync EIO");
    let caughtSync: unknown;
    try {
      await publishManifestAtomically({
        runDirectory: syncFailDir,
        manifest,
        generateId: () => {
          return "b".repeat(32);
        },
        openFn: (async (...args: Parameters<typeof open>) => {
          const handle = await open(...args);
          const originalClose = handle.close.bind(handle);
          handle.sync = async () => {
            throw syncError;
          };
          handle.close = async () => {
            await originalClose();
            throw new Error("secondary close error");
          };
          return handle;
        }) as typeof open,
      });
    } catch (error: unknown) {
      caughtSync = error;
    }
    expect(caughtSync).toBeInstanceOf(Error);
    if (!(caughtSync instanceof Error)) {
      throw new Error("Expected Error when fileHandle.sync rejects.");
    }
    expect(caughtSync.cause).toBe(syncError);
    expect(await readdir(syncFailDir)).toEqual([]);
  });
});

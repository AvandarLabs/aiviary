import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authorize } from "../authorize.ts";
import { inspectGitAdminRoot } from "../pathsGitHelpers/pathsGitHelpers.ts";
import { findProtectedDescendant } from "../pathsWalkHelpers/descendantScanHelpers.ts";
import { createWorkspace } from "../workspacePathHelpers/launchLayoutHelpers.ts";
import {
  createFakeDescendantIo,
  createFakeSafetyContext,
  createSafetySuiteCleanup,
  getSixtySecondsMs,
  initTestGitRepo,
  isAlwaysCurrent,
  makeBashEventFromCommand,
  makeWriteEventFromPath,
  populateEmptyFiles,
  runTestGit,
} from "./safetyTestHelpers.ts";

const suite = createSafetySuiteCleanup();

afterEach(async () => {
  await suite.cleanupAll();
});

describe("authorize descendant scans and bare Git repository protection", () => {
  it("refuses destructive rm -rf before consent when a descendant directory is unreadable", async () => {
    const fixture = await suite.makeFixture();
    const lockedDir = join(fixture.cwd, "tree", "sub", "locked");
    await mkdir(lockedDir, { recursive: true });
    await writeFile(join(lockedDir, ".env"), "SECRET=1\n", "utf8");
    await chmod(lockedDir, 0o000);
    suite.registerChmodRestore({ targetPath: lockedDir, mode: 0o700 });

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });

    const decision = await authorize({
      workspace,
      event: makeBashEventFromCommand("rm -rf tree"),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(decision.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("returns distinct complete, protected, and indeterminate outcomes from findProtectedDescendant", async () => {
    const fixture = await suite.makeFixture();
    const exactDir = join(fixture.cwd, "exact");
    await mkdir(exactDir, { recursive: true });
    await writeFile(join(exactDir, "a.txt"), "a\n", "utf8");
    await writeFile(join(exactDir, "b.txt"), "b\n", "utf8");
    expect(
      await findProtectedDescendant({
        dirPath: exactDir,
        isCaseInsensitive: false,
        maxEntries: 2,
      }),
    ).toEqual({ status: "complete" });

    await writeFile(join(exactDir, "c.txt"), "c\n", "utf8");
    expect(
      await findProtectedDescendant({
        dirPath: exactDir,
        isCaseInsensitive: false,
        maxEntries: 2,
      }),
    ).toMatchObject({ status: "indeterminate" });

    const queuedSubDir = join(fixture.cwd, "queued-parent");
    await mkdir(join(queuedSubDir, "child"), { recursive: true });
    await writeFile(join(queuedSubDir, "child", ".env"), "S=1\n", "utf8");
    expect(
      await findProtectedDescendant({
        dirPath: queuedSubDir,
        isCaseInsensitive: false,
        maxEntries: 1,
      }),
    ).toMatchObject({ status: "indeterminate" });
    expect(
      await findProtectedDescendant({
        dirPath: queuedSubDir,
        isCaseInsensitive: false,
        maxEntries: 10,
      }),
    ).toEqual({ status: "protected", protectedName: ".env" });
  });

  it("propagates invalid UTF-8 byte entries from findProtectedDescendant as indeterminate", async () => {
    const fixture = await suite.makeFixture();
    const scanDir = join(fixture.cwd, "byte-scan");
    await mkdir(scanDir, { recursive: true });
    let observedBufferEncoding = false;
    const scanWithEntries = (
      entries: ReadonlyArray<{ name: Buffer; isDir: boolean }>,
    ) => {
      return findProtectedDescendant({
        dirPath: scanDir,
        isCaseInsensitive: false,
        maxEntries: 10,
        io: createFakeDescendantIo({
          entries,
          onBufferOption: () => {
            observedBufferEncoding = true;
          },
        }),
      });
    };

    const invalidByte = await scanWithEntries([
      { name: Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74]), isDir: false },
    ]);
    expect(observedBufferEncoding).toBe(true);
    expect(invalidByte).toMatchObject({ status: "indeterminate" });
    if (invalidByte.status === "indeterminate") {
      expect(invalidByte.reason).toMatch(/utf-8/i);
    }

    const truncatedDir = await scanWithEntries([
      { name: Buffer.from([0xe2, 0x82]), isDir: true },
    ]);
    expect(truncatedDir).toMatchObject({ status: "indeterminate" });

    const bomPrefixed = await scanWithEntries([
      {
        name: Buffer.from([0xef, 0xbb, 0xbf, 0x2e, 0x65, 0x6e, 0x76]),
        isDir: false,
      },
    ]);
    expect(bomPrefixed).toEqual({ status: "complete" });
  });

  it("refuses destructive rm -rf before consent when descendant scan exhausts the 10,000-entry budget", async () => {
    const fixture = await suite.makeFixture();
    const hugeDir = join(fixture.cwd, "huge");
    await populateEmptyFiles({ baseDir: hugeDir, fileCount: 10_050 });

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });

    const decision = await authorize({
      workspace,
      event: makeBashEventFromCommand("rm -rf huge"),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(decision.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  }, 30_000);

  it("refuses new nested files inside external bare Git repositories", async () => {
    const fixture = await suite.makeFixture();
    const bareRepo = join(fixture.outsideDir, "bare-nested");
    await mkdir(bareRepo, { recursive: true });
    await runTestGit(bareRepo, ["init", "--bare"]);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });

    for (const event of [
      makeWriteEventFromPath(join(bareRepo, "newsub", "file.txt")),
      makeWriteEventFromPath(join(bareRepo, "newsub", "deep", "file.txt")),
      makeBashEventFromCommand(
        `mkdir -p '${join(bareRepo, "newsub")}' && cd '${join(bareRepo, "newsub")}' && touch file.txt`,
      ),
    ]) {
      expect(
        (
          await authorize({
            workspace,
            event,
            ctx,
            remainingMs: getSixtySecondsMs,
            isCurrent: isAlwaysCurrent,
          })
        ).block,
      ).toBe(true);
    }
    expect(confirm).not.toHaveBeenCalled();
  });

  it("refuses mutations inside a nested bare repository under a plain project", async () => {
    const fixture = await suite.makeFixture();
    const nestedBare = join(fixture.cwd, "nested-bare");
    const wrappedBare = join(fixture.cwd, "wrapper", "inner-bare");
    await mkdir(nestedBare, { recursive: true });
    await mkdir(wrappedBare, { recursive: true });
    await runTestGit(nestedBare, ["init", "--bare"]);
    await runTestGit(wrappedBare, ["init", "--bare"]);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    expect(workspace.git.status).toBe("none");
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });

    for (const event of [
      makeWriteEventFromPath(join(nestedBare, "HEAD")),
      makeWriteEventFromPath(join(nestedBare, "refs", "heads", "main")),
      makeWriteEventFromPath(join(nestedBare, "newsub", "file.txt")),
      makeBashEventFromCommand("rm -rf nested-bare"),
      makeBashEventFromCommand("rm -rf wrapper"),
    ]) {
      expect(
        (
          await authorize({
            workspace,
            event,
            ctx,
            remainingMs: getSixtySecondsMs,
            isCurrent: isAlwaysCurrent,
          })
        ).block,
      ).toBe(true);
    }
    expect(confirm).not.toHaveBeenCalled();

    expect(
      (
        await authorize({
          workspace,
          event: makeWriteEventFromPath("ordinary.txt"),
          ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("refuses external bare repository mutations when Git inspection fails", async () => {
    const fixture = await suite.makeFixture();
    const brokenBare = join(fixture.outsideDir, "bare-unreadable-cfg");
    const healthyBare = join(fixture.outsideDir, "bare-healthy");
    await mkdir(brokenBare, { recursive: true });
    await mkdir(healthyBare, { recursive: true });
    await runTestGit(brokenBare, ["init", "--bare"]);
    await runTestGit(healthyBare, ["init", "--bare"]);
    const configPath = join(brokenBare, "config");
    await chmod(configPath, 0o000);
    suite.registerChmodRestore({ targetPath: configPath, mode: 0o644 });

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });

    expect(
      (
        await authorize({
          workspace,
          event: makeWriteEventFromPath(join(brokenBare, "HEAD")),
          ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);
    expect(
      (
        await authorize({
          workspace,
          event: makeWriteEventFromPath(join(healthyBare, "HEAD")),
          ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
          gitEnv: { PATH: "" },
        })
      ).block,
    ).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("treats marker-positive bare repos with locked store dirs as indeterminate and refuses mutations", async () => {
    const fixture = await suite.makeFixture();
    const plainDir = join(fixture.cwd, "plain");
    const lockedObjectsBare = join(fixture.outsideDir, "bare-locked-objects");
    const lockedRefsBare = join(fixture.outsideDir, "bare-locked-refs");
    const colonWorktree = join(fixture.root, "wt:colon");
    const nestedInColonWt = join(colonWorktree, "nested-bare");
    const nestedBare = join(fixture.cwd, "wrapper", "bare-no-search");
    const externalBare = join(fixture.outsideDir, "ext-bare-no-search");
    await Promise.all([
      mkdir(plainDir, { recursive: true }),
      initTestGitRepo(colonWorktree),
      suite.initLockedBareRepo({
        bareDir: lockedObjectsBare,
        subDirName: "objects",
        mode: 0o600,
      }),
      suite.initLockedBareRepo({
        bareDir: lockedRefsBare,
        subDirName: "refs",
        mode: 0o000,
      }),
      suite.initLockedBareRepo({
        bareDir: nestedBare,
        subDirName: "objects",
        mode: 0o600,
        emptyStore: true,
      }),
      suite.initLockedBareRepo({
        bareDir: externalBare,
        subDirName: "objects",
        mode: 0o600,
        emptyStore: true,
      }),
    ]);
    await suite.initLockedBareRepo({
      bareDir: nestedInColonWt,
      subDirName: "objects",
      mode: 0o000,
    });

    expect(await inspectGitAdminRoot(plainDir, { PATH: "" })).toEqual({
      status: "outside",
    });
    expect(await inspectGitAdminRoot(lockedObjectsBare)).toMatchObject({
      status: "indeterminate",
    });
    expect(await inspectGitAdminRoot(lockedRefsBare)).toMatchObject({
      status: "indeterminate",
    });
    expect(await inspectGitAdminRoot(nestedInColonWt)).toMatchObject({
      status: "indeterminate",
    });

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });
    for (const event of [
      makeWriteEventFromPath(join(nestedBare, "HEAD")),
      makeWriteEventFromPath(join(externalBare, "HEAD")),
      makeBashEventFromCommand("rm -rf wrapper"),
    ]) {
      expect(
        (
          await authorize({
            workspace,
            event,
            ctx,
            remainingMs: getSixtySecondsMs,
            isCurrent: isAlwaysCurrent,
          })
        ).block,
      ).toBe(true);
    }
    expect(confirm).not.toHaveBeenCalled();
  });
});

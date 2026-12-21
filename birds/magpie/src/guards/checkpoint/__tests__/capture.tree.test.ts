import { createHash } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseChecks } from "../../evidence/declarations.ts";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { capture } from "../capture.ts";
import {
  MAX_CHECKPOINT_BYTES,
  MAX_CHECKPOINT_FILES,
} from "../checkpoint.types.ts";
import {
  createRetainedPathTracker,
  createTreeIdentity,
} from "../treeIdentity.ts";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  makeSha256HexFromContent,
  populateManyEmptyFiles,
  runCheckpointGit,
  trackChmodRestore,
} from "./checkpointTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

/** Returns a real declaration digest from `parseChecks` for tree scan tests. */
function _makeDigestFromCommand(command: string): string {
  const parsed = parseChecks(JSON.stringify([{ id: "check", command }]));
  if (parsed.kind !== "declared") {
    throw new Error("Expected declared check selection in test.");
  }
  return parsed.declarationDigest;
}

/** Computes the exact expected version-1 tree identity SHA-256 digest. */
function _computeExpectedTreeDigest(
  options: Readonly<{
    runId: string;
    cwd: string;
    dev: bigint;
    ino: bigint;
    sourceMode: "git" | "plain";
    declarationDigest: string;
    rows: ReadonlyArray<
      | readonly [string, "absent"]
      | readonly [string, "present", string, number, string]
    >;
  }>,
): string {
  const payload = [
    1,
    options.runId,
    options.cwd,
    options.dev.toString(10),
    options.ino.toString(10),
    options.sourceMode,
    options.declarationDigest,
    options.rows,
  ];
  return createHash("sha256")
    .update(JSON.stringify(payload), "utf8")
    .digest("hex");
}

describe("checkpoint read-only tree identity scans", () => {
  it("scan cannot spend progress, reads fresh bytes despite matching length/timestamps, and preserves Git state", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const dirtyPath = join(fixture.cwd, "dirty.txt");
    await writeFile(dirtyPath, "AAAA\n", "utf8");
    await chmod(dirtyPath, 0o644);
    await chmod(join(fixture.cwd, "README.md"), 0o644);

    const headPath = join(fixture.cwd, ".git", "HEAD");
    const indexPath = join(fixture.cwd, ".git", "index");
    const headBefore = await readFile(headPath);
    const indexBefore = await readFile(indexPath);
    const refsBefore = await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["show-ref"],
    });

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const { tree } = checkpoint;

    expect(basename(checkpoint.directory)).toBe(`run-${tree.runId}`);
    expect(tree.runId).toMatch(/^[0-9a-f]{16,64}$/);
    const runStats = await lstat(checkpoint.directory, { bigint: true });
    expect(tree.runDirectoryIdentity).toEqual({
      dev: runStats.dev,
      ino: runStats.ino,
    });
    const manifestPath = join(checkpoint.directory, "manifest.json");
    const manifestStats = await lstat(manifestPath, { bigint: true });
    const manifestBytes = await readFile(manifestPath);
    expect(tree.manifestIdentity).toEqual({
      dev: manifestStats.dev,
      ino: manifestStats.ino,
    });
    expect(tree.manifestSha256).toBe(
      createHash("sha256").update(manifestBytes).digest("hex"),
    );
    expect(Object.isFrozen(tree.manifestIdentity)).toBe(true);
    expect(tree.sourceMode).toBe("git");
    expect(tree.omissions).toEqual({});
    expect(Object.isFrozen(tree)).toBe(true);
    expect(Object.isFrozen(tree.omissions)).toBe(true);

    const digest = _makeDigestFromCommand("pnpm test");
    const otherDigest = _makeDigestFromCommand("pnpm type-check");

    const before = await tree.scan(digest);
    expect(before).toBe(
      _computeExpectedTreeDigest({
        runId: tree.runId,
        cwd: workspace.cwd,
        dev: workspace.cwdIdentity.dev,
        ino: workspace.cwdIdentity.ino,
        sourceMode: "git",
        declarationDigest: digest,
        rows: [
          [
            "README.md",
            "present",
            "0644",
            8,
            makeSha256HexFromContent("initial\n"),
          ],
          [
            "dirty.txt",
            "present",
            "0644",
            5,
            makeSha256HexFromContent("AAAA\n"),
          ],
        ],
      }),
    );
    expect(await tree.scan(digest)).toBe(before);
    expect(await tree.scan(otherDigest)).not.toBe(before);

    const originalStats = await lstat(dirtyPath);
    await writeFile(dirtyPath, "BBBB\n", "utf8");
    await utimes(dirtyPath, originalStats.atime, originalStats.mtime);

    expect(await tree.scan(digest)).not.toBe(before);
    expect(await checkpoint.observe()).toBe("changed");
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 1,
      deleted: 0,
    });

    expect(await readFile(headPath)).toEqual(headBefore);
    expect(await readFile(indexPath)).toEqual(indexBefore);
    expect(
      await runCheckpointGit({
        repositoryDirectory: fixture.cwd,
        args: ["show-ref"],
      }),
    ).toBe(refsBefore);
  });

  it("covers plain cwd, mode-only edits, renames, code-unit sorting, and tracked absence/restoration", async () => {
    const plainFixture = await createCheckpointTempFixture();
    await writeFile(join(plainFixture.cwd, "a.txt"), "a\n", "utf8");
    await writeFile(join(plainFixture.cwd, "B.txt"), "B\n", "utf8");
    await writeFile(join(plainFixture.cwd, "_a.txt"), "_\n", "utf8");
    await chmod(join(plainFixture.cwd, "a.txt"), 0o644);
    await chmod(join(plainFixture.cwd, "B.txt"), 0o644);
    await chmod(join(plainFixture.cwd, "_a.txt"), 0o644);

    const plainWorkspace = await createWorkspace({
      cwd: plainFixture.cwd,
      packageDir: plainFixture.packageDir,
    });
    const plainCheckpoint = await capture(plainWorkspace);
    expect(plainCheckpoint.tree.sourceMode).toBe("plain");

    const digest = _makeDigestFromCommand("pnpm test");
    const plainInitial = await plainCheckpoint.tree.scan(digest);
    // Code-unit order: "B.txt" (0x42) < "_a.txt" (0x5f) < "a.txt" (0x61).
    expect(plainInitial).toBe(
      _computeExpectedTreeDigest({
        runId: plainCheckpoint.tree.runId,
        cwd: plainWorkspace.cwd,
        dev: plainWorkspace.cwdIdentity.dev,
        ino: plainWorkspace.cwdIdentity.ino,
        sourceMode: "plain",
        declarationDigest: digest,
        rows: [
          ["B.txt", "present", "0644", 2, makeSha256HexFromContent("B\n")],
          ["_a.txt", "present", "0644", 2, makeSha256HexFromContent("_\n")],
          ["a.txt", "present", "0644", 2, makeSha256HexFromContent("a\n")],
        ],
      }),
    );

    await chmod(join(plainFixture.cwd, "a.txt"), 0o755);
    const afterModeEdit = await plainCheckpoint.tree.scan(digest);
    expect(afterModeEdit).not.toBe(plainInitial);

    await chmod(join(plainFixture.cwd, "a.txt"), 0o644);
    expect(await plainCheckpoint.tree.scan(digest)).toBe(plainInitial);

    await rename(
      join(plainFixture.cwd, "a.txt"),
      join(plainFixture.cwd, "renamed.txt"),
    );
    const afterRename = await plainCheckpoint.tree.scan(digest);
    expect(afterRename).not.toBe(plainInitial);
    expect(await plainCheckpoint.observe()).toBe("changed");

    const repoFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(repoFixture.cwd);
    await writeFile(join(repoFixture.cwd, "gone.txt"), "old\n", "utf8");
    await runCheckpointGit({
      repositoryDirectory: repoFixture.cwd,
      args: ["add", "gone.txt"],
    });
    await runCheckpointGit({
      repositoryDirectory: repoFixture.cwd,
      args: ["commit", "-m", "track gone"],
    });
    await unlink(join(repoFixture.cwd, "gone.txt"));
    await chmod(join(repoFixture.cwd, "README.md"), 0o644);

    const repoWorkspace = await createWorkspace({
      cwd: repoFixture.cwd,
      packageDir: repoFixture.packageDir,
    });
    const repoCheckpoint = await capture(repoWorkspace);
    const absentDigest = await repoCheckpoint.tree.scan(digest);
    expect(absentDigest).toBe(
      _computeExpectedTreeDigest({
        runId: repoCheckpoint.tree.runId,
        cwd: repoWorkspace.cwd,
        dev: repoWorkspace.cwdIdentity.dev,
        ino: repoWorkspace.cwdIdentity.ino,
        sourceMode: "git",
        declarationDigest: digest,
        rows: [
          [
            "README.md",
            "present",
            "0644",
            8,
            makeSha256HexFromContent("initial\n"),
          ],
          ["gone.txt", "absent"],
        ],
      }),
    );

    await writeFile(join(repoFixture.cwd, "gone.txt"), "restored\n", "utf8");
    const restoredDigest = await repoCheckpoint.tree.scan(digest);
    expect(restoredDigest).not.toBe(absentDigest);

    await unlink(join(repoFixture.cwd, "gone.txt"));
    expect(await repoCheckpoint.tree.scan(digest)).toBe(absentDigest);
  });

  it("retains tool-turn untracked paths and case aliases across later ignore rules, edits, and deletions", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const digest = _makeDigestFromCommand("pnpm test");

    const toolOnlyPath = join(fixture.cwd, "tool-only.txt");
    await writeFile(toolOnlyPath, "turn-1\n", "utf8");
    expect(await checkpoint.observe()).toBe("changed");

    await writeFile(join(fixture.cwd, ".gitignore"), "tool-only.txt\n", "utf8");
    const afterIgnore = await checkpoint.tree.scan(digest);

    await writeFile(toolOnlyPath, "turn-2\n", "utf8");
    const afterIgnoredEdit = await checkpoint.tree.scan(digest);
    expect(afterIgnoredEdit).not.toBe(afterIgnore);

    await unlink(toolOnlyPath);
    const afterIgnoredDelete = await checkpoint.tree.scan(digest);
    expect(afterIgnoredDelete).not.toBe(afterIgnoredEdit);

    await writeFile(toolOnlyPath, "turn-4\n", "utf8");
    const afterIgnoredRecreate = await checkpoint.tree.scan(digest);
    expect(afterIgnoredRecreate).not.toBe(afterIgnoredDelete);

    // An M4 unknown observation clears previousSnapshot, but evidence retention
    // must still keep tool-only.txt across the gap.
    const unreadablePath = join(fixture.cwd, "temp-unreadable.txt");
    await writeFile(unreadablePath, "x\n", "utf8");
    await chmod(unreadablePath, 0o000);
    trackChmodRestore({ targetPath: unreadablePath, mode: 0o600 });
    expect(await checkpoint.observe()).toBe("unknown");
    await expect(checkpoint.tree.scan(digest)).rejects.toThrow();
    await chmod(unreadablePath, 0o600);
    await unlink(unreadablePath);
    const afterGapBeforeEdit = await checkpoint.tree.scan(digest);
    await writeFile(toolOnlyPath, "turn-5-after-gap\n", "utf8");
    expect(await checkpoint.tree.scan(digest)).not.toBe(afterGapBeforeEdit);
    // Re-establishing M4 after the unknown gap still returns "unknown" first,
    // confirming tree.scan() never mutated M4's previousSnapshot.
    expect(await checkpoint.observe()).toBe("unknown");

    const scanOnlyPath = join(fixture.cwd, "scan-only.txt");
    await writeFile(scanOnlyPath, "v1\n", "utf8");
    const afterScanSeen = await checkpoint.tree.scan(digest);
    await writeFile(
      join(fixture.cwd, ".git", "info", "exclude"),
      "scan-only.txt\n",
      "utf8",
    );
    expect(await checkpoint.tree.scan(digest)).toBe(afterScanSeen);
    await writeFile(scanOnlyPath, "v2\n", "utf8");
    expect(await checkpoint.tree.scan(digest)).not.toBe(afterScanSeen);
    await unlink(scanOnlyPath);
    const afterScanOnlyDelete = await checkpoint.tree.scan(digest);
    expect(afterScanOnlyDelete).not.toBe(afterScanSeen);

    if (workspace.isCaseInsensitive) {
      const upperPath = join(fixture.cwd, "CaseAlias.log");
      const lowerPath = join(fixture.cwd, "casealias.log");
      await writeFile(upperPath, "alias-1\n", "utf8");
      expect(await checkpoint.observe()).toBe("changed");
      await rename(upperPath, lowerPath);
      expect(await checkpoint.observe()).toBe("changed");
      await writeFile(
        join(fixture.cwd, ".git", "info", "exclude"),
        "scan-only.txt\n*.log\n",
        "utf8",
      );
      const afterAliasIgnore = await checkpoint.tree.scan(digest);
      await writeFile(lowerPath, "alias-2\n", "utf8");
      const afterAliasEdit = await checkpoint.tree.scan(digest);
      expect(afterAliasEdit).not.toBe(afterAliasIgnore);
      await unlink(lowerPath);
      expect(await checkpoint.tree.scan(digest)).not.toBe(afterAliasEdit);
    }
  });

  it("rejects retained hard links, cwd/Git root swaps, and invalid declaration digests", async () => {
    const digest = _makeDigestFromCommand("pnpm test");

    const hardlinkFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(hardlinkFixture.cwd);
    const trackedPath = join(hardlinkFixture.cwd, "tracked.txt");
    await writeFile(trackedPath, "stable\n", "utf8");
    const hardlinkWorkspace = await createWorkspace({
      cwd: hardlinkFixture.cwd,
      packageDir: hardlinkFixture.packageDir,
    });
    const hardlinkCheckpoint = await capture(hardlinkWorkspace);

    await expect(
      hardlinkCheckpoint.tree.scan("not-a-valid-sha256"),
    ).rejects.toThrow();

    const externalAlias = join(hardlinkFixture.root, "hardlink-alias.txt");
    await link(trackedPath, externalAlias);
    await expect(hardlinkCheckpoint.tree.scan(digest)).rejects.toThrow();

    await unlink(externalAlias);
    expect(await hardlinkCheckpoint.tree.scan(digest)).toMatch(
      /^[0-9a-f]{64}$/,
    );

    const cwdSwapFixture = await createCheckpointTempFixture();
    await writeFile(join(cwdSwapFixture.cwd, "a.txt"), "a\n", "utf8");
    const cwdSwapWorkspace = await createWorkspace({
      cwd: cwdSwapFixture.cwd,
      packageDir: cwdSwapFixture.packageDir,
    });
    const cwdSwapCheckpoint = await capture(cwdSwapWorkspace);
    await rename(cwdSwapFixture.cwd, `${cwdSwapFixture.cwd}-moved`);
    await mkdir(cwdSwapFixture.cwd, { recursive: true });
    await writeFile(join(cwdSwapFixture.cwd, "a.txt"), "a\n", "utf8");
    await expect(cwdSwapCheckpoint.tree.scan(digest)).rejects.toThrow();

    const plainToGitFixture = await createCheckpointTempFixture();
    await writeFile(join(plainToGitFixture.cwd, "a.txt"), "a\n", "utf8");
    const plainToGitWorkspace = await createWorkspace({
      cwd: plainToGitFixture.cwd,
      packageDir: plainToGitFixture.packageDir,
    });
    const plainToGitCheckpoint = await capture(plainToGitWorkspace);
    await initCheckpointGitRepo(plainToGitFixture.cwd);
    await expect(plainToGitCheckpoint.tree.scan(digest)).rejects.toThrow();

    const subdirSwapFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(subdirSwapFixture.cwd);
    const subDir = join(subdirSwapFixture.cwd, "packages", "sub");
    await mkdir(subDir, { recursive: true });
    await writeFile(join(subDir, "item.txt"), "v1\n", "utf8");
    const subdirWorkspace = await createWorkspace({
      cwd: subDir,
      packageDir: subdirSwapFixture.packageDir,
    });
    const subdirCheckpoint = await capture(subdirWorkspace);
    await initCheckpointGitRepo(subDir);
    await expect(subdirCheckpoint.tree.scan(digest)).rejects.toThrow();

    const dotGitSwapFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(dotGitSwapFixture.cwd);
    const dotGitWorkspace = await createWorkspace({
      cwd: dotGitSwapFixture.cwd,
      packageDir: dotGitSwapFixture.packageDir,
    });
    const dotGitCheckpoint = await capture(dotGitWorkspace);
    await rename(
      join(dotGitSwapFixture.cwd, ".git"),
      join(dotGitSwapFixture.root, "old-dot-git"),
    );
    await initCheckpointGitRepo(dotGitSwapFixture.cwd);
    await expect(dotGitCheckpoint.tree.scan(digest)).rejects.toThrow();

    const symlinkParentFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(symlinkParentFixture.cwd);
    await mkdir(join(symlinkParentFixture.cwd, "sub"), { recursive: true });
    await writeFile(
      join(symlinkParentFixture.cwd, "sub", "note.txt"),
      "v1\n",
      "utf8",
    );
    const symlinkParentWorkspace = await createWorkspace({
      cwd: symlinkParentFixture.cwd,
      packageDir: symlinkParentFixture.packageDir,
    });
    const symlinkParentCheckpoint = await capture(symlinkParentWorkspace);
    await writeFile(
      join(symlinkParentFixture.cwd, ".gitignore"),
      "sub/\n",
      "utf8",
    );
    const outsideDir = join(symlinkParentFixture.root, "outside");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "note.txt"), "outside\n", "utf8");
    await rm(join(symlinkParentFixture.cwd, "sub"), {
      recursive: true,
      force: true,
    });
    await symlink(outsideDir, join(symlinkParentFixture.cwd, "sub"));
    await expect(symlinkParentCheckpoint.tree.scan(digest)).rejects.toThrow();
  });

  it("rejects 100 MiB and retained-union overflows without disrupting M4 observe", async () => {
    const digest = _makeDigestFromCommand("pnpm test");

    const trackerFixture = await createCheckpointTempFixture();
    await writeFile(join(trackerFixture.cwd, "a.txt"), "a\n", "utf8");
    await writeFile(join(trackerFixture.cwd, "b.txt"), "b\n", "utf8");
    const trackerWorkspace = await createWorkspace({
      cwd: trackerFixture.cwd,
      packageDir: trackerFixture.packageDir,
    });
    const trackerCapture = await capture(trackerWorkspace);
    const runStats = await lstat(trackerCapture.directory, { bigint: true });
    const boundedTracker = createRetainedPathTracker({
      isCaseInsensitive: trackerWorkspace.isCaseInsensitive,
      initialPaths: new Set(["a.txt", "b.txt"]),
      maxPaths: 2,
    });
    const smallBoundTree = createTreeIdentity({
      workspace: trackerWorkspace,
      storage: {
        runDirectory: trackerCapture.directory,
        runDirectoryIdentity: { dev: runStats.dev, ino: runStats.ino },
      },
      manifest: {
        identity: trackerCapture.tree.manifestIdentity,
        sha256: trackerCapture.tree.manifestSha256,
      },
      sourceMode: "plain",
      omissions: {},
      baselinePaths: new Set(["a.txt", "b.txt"]),
      retainedTracker: boundedTracker,
    });
    expect(await smallBoundTree.scan(digest)).toMatch(/^[0-9a-f]{64}$/);
    await unlink(join(trackerFixture.cwd, "a.txt"));
    await writeFile(join(trackerFixture.cwd, "c.txt"), "c\n", "utf8");
    await expect(smallBoundTree.scan(digest)).rejects.toThrow(
      /retained|limit|overflow/i,
    );

    const bytesFixture = await createCheckpointTempFixture();
    const halfBytes = MAX_CHECKPOINT_BYTES / 2;
    const partA = join(bytesFixture.cwd, "part-a.bin");
    const partB = join(bytesFixture.cwd, "part-b.bin");
    await writeFile(partA, "");
    await writeFile(partB, "");
    await truncate(partA, halfBytes);
    await truncate(partB, halfBytes);
    const bytesWorkspace = await createWorkspace({
      cwd: bytesFixture.cwd,
      packageDir: bytesFixture.packageDir,
    });
    const bytesCheckpoint = await capture(bytesWorkspace);
    expect(await bytesCheckpoint.tree.scan(digest)).toMatch(/^[0-9a-f]{64}$/);
    await writeFile(join(bytesFixture.cwd, "extra.bin"), Buffer.from([0x41]));
    await expect(bytesCheckpoint.tree.scan(digest)).rejects.toThrow();

    const filesFixture = await createCheckpointTempFixture();
    await populateManyEmptyFiles({
      baseDirectory: filesFixture.cwd,
      fileCount: MAX_CHECKPOINT_FILES,
    });
    const filesWorkspace = await createWorkspace({
      cwd: filesFixture.cwd,
      packageDir: filesFixture.packageDir,
    });
    const filesCheckpoint = await capture(filesWorkspace);
    expect(await filesCheckpoint.tree.scan(digest)).toMatch(/^[0-9a-f]{64}$/);

    // Deleting 1 file and adding 1 new path keeps live count at 10,000 for M4,
    // while pushing evidence retained-path union to 10,001.
    await unlink(join(filesFixture.cwd, "bucket-0", "file-0.txt"));
    await writeFile(join(filesFixture.cwd, "overflow-10001.txt"), "", "utf8");
    expect(await filesCheckpoint.observe()).toBe("changed");
    await expect(filesCheckpoint.tree.scan(digest)).rejects.toThrow(
      /retained|limit|overflow/i,
    );
  }, 60_000);

  it("tracks case-aware aliases and bounds in createRetainedPathTracker across platforms", () => {
    const sampleRecord = {
      mode: "0644",
      size: 2,
      sha256: makeSha256HexFromContent("a\n"),
    };

    const caseInsensitiveTracker = createRetainedPathTracker({
      isCaseInsensitive: true,
      initialPaths: new Set(["Foo.txt"]),
      maxPaths: 1,
    });
    caseInsensitiveTracker.recordSnapshot({
      presentFiles: new Map([["foo.txt", sampleRecord]]),
      absentPaths: new Set(),
      incomparablePaths: new Set(),
      totalBytes: 2,
    });
    expect(caseInsensitiveTracker.hasOverflowed()).toBe(false);
    expect(caseInsensitiveTracker.snapshotPaths()).toEqual(
      new Set(["foo.txt"]),
    );

    caseInsensitiveTracker.recordSnapshot({
      presentFiles: new Map(),
      absentPaths: new Set(["Foo.txt"]),
      incomparablePaths: new Set(),
      totalBytes: 0,
    });
    expect(caseInsensitiveTracker.hasOverflowed()).toBe(false);
    expect(caseInsensitiveTracker.snapshotPaths()).toEqual(
      new Set(["foo.txt"]),
    );

    caseInsensitiveTracker.recordSnapshot({
      presentFiles: new Map([["ignored-incomparable.txt", sampleRecord]]),
      absentPaths: new Set(),
      incomparablePaths: new Set(["foo.txt"]),
      totalBytes: 2,
    });
    expect(caseInsensitiveTracker.hasOverflowed()).toBe(false);

    caseInsensitiveTracker.recordSnapshot({
      presentFiles: new Map([["bar.txt", sampleRecord]]),
      absentPaths: new Set(),
      incomparablePaths: new Set(),
      totalBytes: 2,
    });
    expect(caseInsensitiveTracker.hasOverflowed()).toBe(true);
    expect(caseInsensitiveTracker.snapshotPaths()).toEqual(
      new Set(["foo.txt"]),
    );

    const caseSensitiveTracker = createRetainedPathTracker({
      isCaseInsensitive: false,
      initialPaths: new Set(["Foo.txt"]),
      maxPaths: 1,
    });
    caseSensitiveTracker.recordSnapshot({
      presentFiles: new Map([["foo.txt", sampleRecord]]),
      absentPaths: new Set(),
      incomparablePaths: new Set(),
      totalBytes: 2,
    });
    expect(caseSensitiveTracker.hasOverflowed()).toBe(true);
    expect(caseSensitiveTracker.snapshotPaths()).toEqual(new Set(["Foo.txt"]));
  });
});

import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  readFile,
  rename,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseChecks } from "../../evidence/declarations/declarationsHelpers.ts";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { capture } from "../capture.ts";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  makeSha256HexFromContent,
  runCheckpointGit,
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

/** Builds the exact expected version-1 tree identity SHA-256 digest. */
function _buildExpectedTreeDigest(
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
      _buildExpectedTreeDigest({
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

  it("hashes plain cwd, mode-only edits, renames, code-unit sorting, and tracked absence/restoration", async () => {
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
      _buildExpectedTreeDigest({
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
      _buildExpectedTreeDigest({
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
});

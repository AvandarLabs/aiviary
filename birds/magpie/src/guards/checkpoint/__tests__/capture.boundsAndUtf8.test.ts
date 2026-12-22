import {
  chmod,
  mkdir,
  readdir,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { capture } from "../capture.ts";
import {
  MAX_CHECKPOINT_BYTES,
  MAX_CHECKPOINT_FILES,
} from "../checkpoint.types.ts";
import {
  enumerate,
  enumerateDetailed,
} from "../enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import {
  decodeStrictUtf8Bytes,
  extractStrictNulEntries,
} from "../enumerateWorkspaceHelpers/gitSubprocessHelpers.ts";
import { openPlainDirectory } from "../enumerateWorkspaceHelpers/plainEnumerateHelpers.ts";
import { readCheckpointManifest } from "../storageHelpers/manifestStorageHelpers.ts";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  initLockedEmptyObjectsBare,
  populateManyEmptyFiles,
  runCheckpointGit,
  runCheckpointGitWithBytes,
  trackChmodRestore,
} from "./checkpointTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("capture bounds, nested bare repos, and strict UTF-8 decoding", () => {
  it("enforces exact 100 MiB (104_857_600 bytes) and +1 byte overflow on capture and rescan", async () => {
    expect(MAX_CHECKPOINT_BYTES).toBe(104_857_600);
    const fixture = await createCheckpointTempFixture();
    const halfLimit = MAX_CHECKPOINT_BYTES / 2;
    const firstFile = join(fixture.cwd, "part-a.bin");
    const secondFile = join(fixture.cwd, "part-b.bin");
    await writeFile(firstFile, "");
    await writeFile(secondFile, "");
    await truncate(firstFile, halfLimit);
    await truncate(secondFile, halfLimit);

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

    const overflowFile = join(fixture.cwd, "one-byte.bin");
    await writeFile(overflowFile, Buffer.from([0x41]));

    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");
    await expect(capture(workspace)).rejects.toThrow(/size|byte|limit|bound/i);

    await unlink(overflowFile);
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });
  }, 30_000);

  it("enforces exact 10_000 files and 10_001 overflow on capture and rescan", async () => {
    expect(MAX_CHECKPOINT_FILES).toBe(10_000);
    const fixture = await createCheckpointTempFixture();
    await populateManyEmptyFiles({
      baseDirectory: fixture.cwd,
      fileCount: MAX_CHECKPOINT_FILES,
    });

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

    const extraFile = join(fixture.cwd, "file-10001.txt");
    await writeFile(extraFile, "", "utf8");

    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.delta()).toBe("unknown");
    await expect(capture(workspace)).rejects.toThrow(/file|limit|bound/i);

    await unlink(extraFile);
    expect(await checkpoint.observe()).toBe("unknown");
    expect(await checkpoint.observe()).toBe("unchanged");
    expect(await checkpoint.delta()).toEqual({
      added: 0,
      changed: 0,
      deleted: 0,
    });
  }, 60_000);

  it("prunes nested bare repositories in plain and Git projects and fails closed on inspection errors", async () => {
    const plainFixture = await createCheckpointTempFixture();
    await writeFile(join(plainFixture.cwd, "ordinary.txt"), "keep\n", "utf8");
    const nestedBare = join(plainFixture.cwd, "nested-bare");
    await mkdir(nestedBare, { recursive: true });
    await runCheckpointGit({
      repositoryDirectory: nestedBare,
      args: ["init", "--bare"],
    });

    const plainWorkspace = await createWorkspace({
      cwd: plainFixture.cwd,
      packageDir: plainFixture.packageDir,
    });
    expect(plainWorkspace.git.status).toBe("none");

    const plainEnumerated = await enumerate(plainWorkspace);
    expect(plainEnumerated.paths).toEqual(["ordinary.txt"]);
    expect(plainEnumerated.omissions["nested-repo"]).toBe(1);

    const plainCheckpoint = await capture(plainWorkspace);
    const plainManifest = await readCheckpointManifest(
      plainCheckpoint.directory,
    );
    expect(
      plainManifest.entries.map((entry) => {
        return entry.path;
      }),
    ).toEqual(["ordinary.txt"]);

    const bareConfigPath = join(nestedBare, "config");
    await chmod(bareConfigPath, 0o000);
    trackChmodRestore({ targetPath: bareConfigPath, mode: 0o644 });
    await expect(enumerate(plainWorkspace)).rejects.toThrow(/git|inspect/i);
    await expect(capture(plainWorkspace)).rejects.toThrow(/git|inspect/i);

    const gitFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(gitFixture.cwd);
    const gitNestedBare = join(gitFixture.cwd, "vendor-bare");
    await mkdir(gitNestedBare, { recursive: true });
    await runCheckpointGit({
      repositoryDirectory: gitNestedBare,
      args: ["init", "--bare"],
    });

    const gitWorkspace = await createWorkspace({
      cwd: gitFixture.cwd,
      packageDir: gitFixture.packageDir,
    });
    const gitEnumerated = await enumerate(gitWorkspace);
    expect(gitEnumerated.paths).toEqual(["README.md"]);
    expect(gitEnumerated.omissions["nested-repo"]).toBe(1);
  });

  it("fails closed in plain and Git checkpoint enumeration when a nested bare repo objects dir lacks search permission", async () => {
    const plainFixture = await createCheckpointTempFixture();
    await writeFile(join(plainFixture.cwd, "keep.txt"), "ok\n", "utf8");
    await initLockedEmptyObjectsBare(join(plainFixture.cwd, "bare-locked"));
    const plainWorkspace = await createWorkspace({
      cwd: plainFixture.cwd,
      packageDir: plainFixture.packageDir,
    });
    await expect(enumerate(plainWorkspace)).rejects.toThrow(
      /git|inspect|inconclusive/i,
    );
    await expect(capture(plainWorkspace)).rejects.toThrow(
      /git|inspect|inconclusive/i,
    );

    const gitFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(gitFixture.cwd);
    await initLockedEmptyObjectsBare(
      join(gitFixture.cwd, "vendor-bare-locked"),
    );
    const gitWorkspace = await createWorkspace({
      cwd: gitFixture.cwd,
      packageDir: gitFixture.packageDir,
    });
    await expect(enumerate(gitWorkspace)).rejects.toThrow(
      /git|inspect|inconclusive/i,
    );
    await expect(capture(gitWorkspace)).rejects.toThrow(
      /git|inspect|inconclusive/i,
    );
  });

  it("fails capture on invalid UTF-8 bytes in Git listings and plain directory entries", async () => {
    const gitFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(gitFixture.cwd);
    const blobHash = await runCheckpointGit({
      repositoryDirectory: gitFixture.cwd,
      args: ["hash-object", "-w", "README.md"],
    });
    const rawIndexRecord = Buffer.concat([
      Buffer.from(`100644 blob ${blobHash}\tbad`, "utf8"),
      Buffer.from([0xff]),
      Buffer.from(".txt\0", "utf8"),
    ]);
    await runCheckpointGitWithBytes({
      repositoryDirectory: gitFixture.cwd,
      args: ["update-index", "-z", "--index-info"],
      stdinBytes: rawIndexRecord,
    });

    const gitWorkspace = await createWorkspace({
      cwd: gitFixture.cwd,
      packageDir: gitFixture.packageDir,
    });
    await expect(enumerate(gitWorkspace)).rejects.toThrow(/utf-8|encoding/i);
    await expect(capture(gitWorkspace)).rejects.toThrow(/utf-8|encoding/i);
    const gitGuardRuns = await readdir(
      join(gitFixture.birdHome, "guards"),
    ).catch(() => {
      return [];
    });
    expect(gitGuardRuns).toEqual([]);

    const plainFixture = await createCheckpointTempFixture();
    await writeFile(join(plainFixture.cwd, "good.txt"), "ok\n", "utf8");
    const plainWorkspace = await createWorkspace({
      cwd: plainFixture.cwd,
      packageDir: plainFixture.packageDir,
    });
    let observedBufferEncoding = false;
    await expect(
      enumerateDetailed({
        workspace: plainWorkspace,
        plainWalkIo: {
          opendir: async (directoryPath, options) => {
            if (options?.encoding === "buffer") {
              observedBufferEncoding = true;
            }
            const realHandle = await openPlainDirectory(directoryPath, options);
            let emittedInvalid = false;
            return {
              path: realHandle.path,
              read: async () => {
                if (!emittedInvalid) {
                  emittedInvalid = true;
                  return {
                    name: Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74]),
                  };
                }
                return realHandle.read();
              },
              close: () => {
                return realHandle.close();
              },
            };
          },
        },
      }),
    ).rejects.toThrow(/utf-8|encoding/i);
    expect(observedBufferEncoding).toBe(true);

    expect(() => {
      return extractStrictNulEntries(
        Buffer.from([0x62, 0x61, 0x64, 0xff, 0x00]),
      );
    }).toThrow(/utf-8|encoding/i);
    expect(() => {
      return extractStrictNulEntries(
        Buffer.from([0x62, 0x61, 0x64, 0xfe, 0x00]),
      );
    }).toThrow(/utf-8|encoding/i);
    expect(() => {
      return decodeStrictUtf8Bytes(Buffer.from([0xe2, 0x82]));
    }).toThrow(/utf-8|encoding/i);
    expect(
      extractStrictNulEntries(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x00]))
        .extracted,
    ).toEqual(["\uFEFFa"]);
  });
});

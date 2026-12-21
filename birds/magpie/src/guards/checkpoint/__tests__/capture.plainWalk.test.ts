import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { enumerateDetailed } from "../enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import { openPlainDirectory } from "../enumerateWorkspaceHelpers/plainEnumerateHelpers.ts";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "./checkpointTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("enumerateDetailed plain-folder opendir edge cases", () => {
  it("skips duplicate opendir entries in plain-folder walk instead of emitting duplicate paths", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, "dup.txt"), "hello\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });

    const result = await enumerateDetailed({
      workspace,
      plainWalkIo: {
        opendir: async (directoryPath, options) => {
          const realHandle = await openPlainDirectory(directoryPath, options);
          if (String(directoryPath) !== workspace.cwd) {
            return realHandle;
          }
          let replayedDuplicate = false;
          let cachedDuplicateEntry: { name: Buffer | string } | undefined;
          return {
            path: realHandle.path,
            read: async () => {
              if (cachedDuplicateEntry !== undefined && !replayedDuplicate) {
                replayedDuplicate = true;
                return cachedDuplicateEntry;
              }
              const entry = await realHandle.read();
              const entryText =
                entry === undefined
                  ? undefined
                  : Buffer.isBuffer(entry.name)
                    ? entry.name.toString("utf8")
                    : entry.name;
              if (entry !== undefined && entryText === "dup.txt") {
                cachedDuplicateEntry = entry;
              }
              return entry;
            },
            close: () => {
              return realHandle.close();
            },
          };
        },
      },
    });

    expect(result.paths).toEqual(["dup.txt"]);
  });

  it("rejects queued plain-folder directories swapped to symlinks or replaced before opendir", async () => {
    const symlinkFixture = await createCheckpointTempFixture();
    await mkdir(join(symlinkFixture.cwd, "dir-a"), { recursive: true });
    await mkdir(join(symlinkFixture.cwd, "dir-b"), { recursive: true });
    await writeFile(join(symlinkFixture.cwd, "dir-a", "a.txt"), "a\n", "utf8");
    await writeFile(join(symlinkFixture.cwd, "dir-b", "b.txt"), "b\n", "utf8");
    const outsideDir = join(symlinkFixture.root, "outside-plain");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "secret.txt"), "outside\n", "utf8");

    const symlinkWorkspace = await createWorkspace({
      cwd: symlinkFixture.cwd,
      packageDir: symlinkFixture.packageDir,
    });
    const dirAPath = join(symlinkWorkspace.cwd, "dir-a");
    const dirBPath = join(symlinkWorkspace.cwd, "dir-b");
    await expect(
      enumerateDetailed({
        workspace: symlinkWorkspace,
        plainWalkIo: {
          opendir: async (directoryPath, options) => {
            if (String(directoryPath) === dirAPath) {
              await rm(dirBPath, { recursive: true, force: true });
              await symlink(outsideDir, dirBPath);
            }
            return openPlainDirectory(directoryPath, options);
          },
        },
      }),
    ).rejects.toThrow(/symlink|directory|identity/i);

    const replaceFixture = await createCheckpointTempFixture();
    await mkdir(join(replaceFixture.cwd, "dir-a"), { recursive: true });
    await mkdir(join(replaceFixture.cwd, "dir-b"), { recursive: true });
    await writeFile(join(replaceFixture.cwd, "dir-a", "a.txt"), "a\n", "utf8");
    await writeFile(join(replaceFixture.cwd, "dir-b", "b.txt"), "b\n", "utf8");

    const replaceWorkspace = await createWorkspace({
      cwd: replaceFixture.cwd,
      packageDir: replaceFixture.packageDir,
    });
    const replaceDirA = join(replaceWorkspace.cwd, "dir-a");
    const replaceDirB = join(replaceWorkspace.cwd, "dir-b");
    await expect(
      enumerateDetailed({
        workspace: replaceWorkspace,
        plainWalkIo: {
          opendir: async (directoryPath, options) => {
            if (String(directoryPath) === replaceDirA) {
              await rm(replaceDirB, { recursive: true, force: true });
              await mkdir(replaceDirB, { recursive: true });
              await writeFile(join(replaceDirB, "new.txt"), "new\n", "utf8");
            }
            return openPlainDirectory(directoryPath, options);
          },
        },
      }),
    ).rejects.toThrow(/identity|directory/i);

    const parentSwapFixture = await createCheckpointTempFixture();
    await mkdir(join(parentSwapFixture.cwd, "a-dir", "sub"), {
      recursive: true,
    });
    await mkdir(join(parentSwapFixture.cwd, "b-dir", "child"), {
      recursive: true,
    });
    await writeFile(
      join(parentSwapFixture.cwd, "a-dir", "sub", "a.txt"),
      "a\n",
      "utf8",
    );
    await writeFile(
      join(parentSwapFixture.cwd, "b-dir", "child", "b.txt"),
      "b\n",
      "utf8",
    );
    const outsideParent = join(parentSwapFixture.root, "outside-parent");
    await mkdir(join(outsideParent, "child"), { recursive: true });
    await writeFile(
      join(outsideParent, "child", "secret.txt"),
      "secret\n",
      "utf8",
    );

    const parentSwapWorkspace = await createWorkspace({
      cwd: parentSwapFixture.cwd,
      packageDir: parentSwapFixture.packageDir,
    });
    const aSubPath = join(parentSwapWorkspace.cwd, "a-dir", "sub");
    const bDirPath = join(parentSwapWorkspace.cwd, "b-dir");
    await expect(
      enumerateDetailed({
        workspace: parentSwapWorkspace,
        plainWalkIo: {
          opendir: async (directoryPath, options) => {
            if (String(directoryPath) === aSubPath) {
              await rm(bDirPath, { recursive: true, force: true });
              await symlink(outsideParent, bDirPath);
            }
            return openPlainDirectory(directoryPath, options);
          },
        },
      }),
    ).rejects.toThrow(/symlink|unsafe|parent/i);
  });
});

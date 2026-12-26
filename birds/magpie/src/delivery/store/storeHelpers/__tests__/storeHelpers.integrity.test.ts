import {
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { WorkspaceScope } from "../../../../guards/safety/safety.types.ts";
import {
  hashFileBytes,
  pathExists,
} from "../../../../planning/store/__tests__/storeFixtureHelpers.ts";
import { createPlanHarness } from "../../../../planning/store/__tests__/storeTestHelpers.ts";
import { createPlanningScope } from "../../../../planning/workspace/workspaceHelpers.ts";
import {
  BLOCKING_MARKER_FILENAME,
  LOCK_FILENAME,
} from "../../../../privateRecords/privateRecords.constants.ts";
import type { RecordIo } from "../../../../privateRecords/privateRecords.types.ts";
import { createWorkspaceBuild } from "../../../__tests__/deliveryTestHelpers.ts";
import type { BuildRecord } from "../../../records/delivery.types.ts";
import {
  MAX_BUILD_BYTES,
  NEW_BUILD_REMEDY,
  createBuild,
  readBuild,
  updateBuild,
  type SavedBuild,
} from "../storeHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

type SavedBuildFixture = {
  root: string;
  cwd: string;
  home: string;
  scope: WorkspaceScope;
  saved: SavedBuild;
  buildId: string;
  buildDirectory: string;
  buildPath: string;
};

/** Saves one build in a disposable project. */
async function _createSavedBuild(): Promise<SavedBuildFixture> {
  const { root, cwd, home, scope } = await createPlanHarness();
  const saved = await createBuild({
    scope,
    build: createWorkspaceBuild({ scope }),
  });
  const { buildId } = saved.record;
  const buildDirectory = join(home, "builds", buildId);
  const buildPath = join(buildDirectory, "build.json");
  return {
    root,
    cwd,
    home,
    scope,
    saved,
    buildId,
    buildDirectory,
    buildPath,
  };
}

/** Swaps `build.json` for another private file with the given content. */
async function _replaceBuildFile(
  options: Readonly<{
    fixture: Readonly<Pick<SavedBuildFixture, "root" | "buildPath">>;
    content: Buffer | string;
  }>,
): Promise<void> {
  const { fixture, content } = options;
  const clonePath = join(fixture.root, "clone.json");
  await writeFile(clonePath, content, { mode: 0o600 });
  await rename(clonePath, fixture.buildPath);
}

/** Expects that reading and updating both fail with `message`. */
async function _expectRefused(
  options: Readonly<{
    scope: WorkspaceScope;
    saved: SavedBuild;
    message: string;
  }>,
): Promise<void> {
  const { scope, saved, message } = options;
  await expect(
    readBuild({ scope, buildId: saved.record.buildId }),
  ).rejects.toThrow(message);
  await expect(
    updateBuild({ scope, expectedBuild: saved, nextRecord: saved.record }),
  ).rejects.toThrow(message);
}

describe("saved build integrity", () => {
  it("refuses a build from another folder of the same Magpie home", async () => {
    const { root, cwd, home, saved, buildId } = await _createSavedBuild();
    const otherCwd = join(root, "other");
    await mkdir(otherCwd);
    const otherScope = await createPlanningScope({
      cwd: otherCwd,
      home,
      create: false,
    });
    const message = `Build ${buildId} belongs to ${cwd}. Run the command in that folder.`;

    await _expectRefused({ scope: otherScope, saved, message });
    await expect(
      createBuild({
        scope: otherScope,
        build: { ...saved.record, buildId: "e".repeat(32) },
      }),
    ).rejects.toThrow(`belongs to ${cwd}`);
    expect(await readdir(join(home, "builds"))).toEqual([buildId]);
  });

  it("refuses a build whose folder was replaced at the same path", async () => {
    const { root, cwd, home, saved, buildId } = await _createSavedBuild();
    await rename(cwd, join(root, "moved"));
    await mkdir(cwd);
    const newScope = await createPlanningScope({ cwd, home, create: false });

    await _expectRefused({
      scope: newScope,
      saved,
      message: `The folder ${cwd} was replaced since build ${buildId} started. ${NEW_BUILD_REMEDY}`,
    });
  });

  it("refuses an update once the file was replaced, even by equal bytes", async () => {
    const fixture = await _createSavedBuild();
    const { scope, saved, buildId, buildPath } = fixture;
    await _replaceBuildFile({ fixture, content: await readFile(buildPath) });
    expect(await hashFileBytes(buildPath)).toBe(saved.pin.sha256);

    await expect(
      updateBuild({ scope, expectedBuild: saved, nextRecord: saved.record }),
    ).rejects.toThrow(`Build ${buildId} was changed by another command`);
  });

  it("refuses an update once the file was edited in place", async () => {
    const { scope, saved, buildId, buildPath } = await _createSavedBuild();
    const edited = { ...saved.record, state: "closed" };
    await writeFile(buildPath, `${JSON.stringify(edited)}\n`);

    await expect(
      updateBuild({ scope, expectedBuild: saved, nextRecord: saved.record }),
    ).rejects.toThrow(`Build ${buildId} was changed by another command`);
  });

  it("refuses the record of another build", async () => {
    const { scope, home, saved, buildPath } = await _createSavedBuild();
    const other = await createBuild({
      scope,
      build: createWorkspaceBuild({
        scope,
        overrides: { buildId: "e".repeat(32) },
      }),
    });
    const otherId = other.record.buildId;
    await copyFile(buildPath, join(home, "builds", otherId, "build.json"));

    await _expectRefused({
      scope,
      saved: other,
      message: `The record of build ${otherId} belongs to build ${saved.record.buildId}.`,
    });
  });

  it("refuses a build that an interrupted save blocked", async () => {
    const { scope, saved, buildId, buildDirectory } = await _createSavedBuild();
    await writeFile(join(buildDirectory, BLOCKING_MARKER_FILENAME), "", {
      mode: 0o600,
    });

    await _expectRefused({
      scope,
      saved,
      message: `Delivery record ${buildId} is blocked after an interrupted publication or uncertain sync. ${NEW_BUILD_REMEDY}`,
    });
  });

  it("refuses a build with a leftover lock and says what to do", async () => {
    const { scope, saved, buildId, buildDirectory } = await _createSavedBuild();
    await writeFile(join(buildDirectory, LOCK_FILENAME), "", { mode: 0o600 });

    await _expectRefused({
      scope,
      saved,
      message: `Delivery record ${buildId} is locked by another writer or a leftover lock.`,
    });
    await expect(readBuild({ scope, buildId })).rejects.toMatchObject({
      fix: expect.stringContaining(NEW_BUILD_REMEDY),
    });
  });

  it("refuses unsafe, oversized and damaged files", async () => {
    const fixture = await _createSavedBuild();
    const { root, scope, saved, buildId, buildPath } = fixture;
    const originalBytes = await readFile(buildPath);

    await chmod(buildPath, 0o644);
    await _expectRefused({ scope, saved, message: "must be 0600" });

    await _replaceBuildFile({
      fixture,
      content: Buffer.alloc(MAX_BUILD_BYTES + 1, " "),
    });
    await _expectRefused({ scope, saved, message: "exceeds maximum byte cap" });

    await _replaceBuildFile({ fixture, content: '{"version":1' });
    await _expectRefused({ scope, saved, message: "malformed JSON" });

    const withUnknownKey = { ...saved.record, note: "added by hand" };
    await _replaceBuildFile({
      fixture,
      content: JSON.stringify(withUnknownKey),
    });
    await _expectRefused({
      scope,
      saved,
      message: `The record of build ${buildId} is not valid. ${NEW_BUILD_REMEDY}`,
    });

    const targetPath = join(root, "target.json");
    await writeFile(targetPath, originalBytes, { mode: 0o600 });
    await rename(buildPath, join(root, "removed.json"));
    await symlink(targetPath, buildPath);
    await _expectRefused({ scope, saved, message: "must be a regular file" });
  });

  it("names a build that does not exist", async () => {
    const { scope } = await createPlanHarness();
    const buildId = "f".repeat(32);
    const message = `No saved build ${buildId} exists. ${NEW_BUILD_REMEDY}`;

    await expect(readBuild({ scope, buildId })).rejects.toThrow(message);
    await createBuild({ scope, build: createWorkspaceBuild({ scope }) });
    await expect(readBuild({ scope, buildId })).rejects.toThrow(message);
    await expect(readBuild({ scope, buildId: "../escape" })).rejects.toThrow(
      "expected 32 hex chars",
    );
  });
});

describe("invalid build updates", () => {
  it("never saves an invalid record", async () => {
    const { scope, home } = await createPlanHarness();
    const build = createWorkspaceBuild({ scope });
    const invalid = { ...build, tasks: [] };
    const message = `The record of build ${build.buildId} is not valid.`;

    await expect(createBuild({ scope, build: invalid })).rejects.toThrow(
      message,
    );
    expect(await pathExists(join(home, "builds"))).toBe(false);

    const saved = await createBuild({ scope, build });
    await expect(
      updateBuild({ scope, expectedBuild: saved, nextRecord: invalid }),
    ).rejects.toThrow(message);
    expect(await readBuild({ scope, buildId: build.buildId })).toStrictEqual(
      saved,
    );
  });

  it.each<[string, Partial<BuildRecord>]>([
    ["plan", { planId: "e".repeat(32) }],
    ["creation time", { createdAt: "2026-12-24T09:00:01.000Z" }],
    [
      "plan pins",
      {
        planPins: {
          draft: { identity: { dev: "1", ino: "2" }, sha256: "a".repeat(64) },
          decision: {
            identity: { dev: "1", ino: "3" },
            sha256: "a".repeat(64),
          },
          draftSha256: "a".repeat(64),
        },
      },
    ],
    ["checks", { checks: [{ id: "dates", command: "node --test" }] }],
    ["first Git state", { startGit: undefined }],
  ])("never changes the %s of a build", async (_name, change) => {
    const { scope } = await createPlanHarness();
    const saved = await createBuild({
      scope,
      build: createWorkspaceBuild({
        scope,
        overrides: {
          startGit: { indexSha256: "b".repeat(64), dirtyPaths: [] },
        },
      }),
    });
    const { buildId } = saved.record;

    await expect(
      updateBuild({
        scope,
        expectedBuild: saved,
        nextRecord: { ...saved.record, ...change },
      }),
    ).rejects.toThrow(
      `Build ${buildId} cannot change its plan, checks, creation time or first Git state.`,
    );
    expect(await readBuild({ scope, buildId })).toStrictEqual(saved);
  });

  it("removes the new directory when the first save writes nothing", async () => {
    const { scope, home } = await createPlanHarness();
    const build = createWorkspaceBuild({ scope });
    const fullDiskIo: RecordIo = {
      open: async (filePath, flags, mode) => {
        if (String(filePath).endsWith(".tmp")) {
          throw new Error("Simulated ENOSPC");
        }
        return open(filePath, flags, mode);
      },
    };

    await expect(createBuild({ scope, build, io: fullDiskIo })).rejects.toThrow(
      "Simulated ENOSPC",
    );
    expect(await readdir(join(home, "builds"))).toEqual([]);
    await createBuild({ scope, build });
  });
});

import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSmevalsToolEnv } from "../../inner/smevalsCli/smevalsCli.ts";
import { getCanonicalDockerMountTempRootFromEnv } from "../../supervisor/docker.ts";
import { createGradingStageRoot } from "../dockerGrader/createGradingStageRoot.ts";
import { ensureRecordedGradingStagingDirsRemoved } from "../dockerGrader/gradingResourceTrackingHelpers.ts";

describe("innerGrade platform staging root permissions and symlink rejection", () => {
  it("enforces mode 0700 on dedicated macOS cache root even via explicit stagingMountRoot while preserving Linux temp permissions (I4)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-i4-darwin-mode-")),
    );
    const fakeHome = join(tempRoot, "fake-home");
    const darwinCacheRoot = join(
      fakeHome,
      ".cache",
      "avandar-magpie-docker-tmp",
    );
    const linuxTmpDir = join(tempRoot, "linux-shared-tmp");
    try {
      await mkdir(darwinCacheRoot, { recursive: true, mode: 0o755 });
      await chmod(darwinCacheRoot, 0o755);
      expect((await lstat(darwinCacheRoot)).mode & 0o777).toBe(0o755);

      const explicitDarwinRoot = getCanonicalDockerMountTempRootFromEnv({
        platform: "darwin",
        home: fakeHome,
      });
      expect(explicitDarwinRoot).toBe(darwinCacheRoot);

      const darwinStageRoot = await createGradingStageRoot({
        fixtureId: "csv-quoted-fields",
        stagingMountRoot: explicitDarwinRoot,
        rootOptions: { platform: "darwin", home: fakeHome },
      });
      expect(dirname(darwinStageRoot)).toBe(darwinCacheRoot);
      expect((await lstat(darwinStageRoot)).mode & 0o777).toBe(0o755);
      // Widened macOS cache root must be tightened back to 0700 even on the
      // explicit-root path.
      expect((await lstat(darwinCacheRoot)).mode & 0o777).toBe(0o700);

      // General-purpose Linux temp parents must preserve their existing
      // permissions.
      await mkdir(linuxTmpDir, { mode: 0o755 });
      await chmod(linuxTmpDir, 0o755);
      const explicitLinuxRoot = getCanonicalDockerMountTempRootFromEnv({
        platform: "linux",
        osTmpDir: linuxTmpDir,
      });
      const linuxStageRoot = await createGradingStageRoot({
        fixtureId: "csv-quoted-fields",
        stagingMountRoot: explicitLinuxRoot,
        rootOptions: { platform: "linux", osTmpDir: linuxTmpDir },
      });
      expect(dirname(linuxStageRoot)).toBe(linuxTmpDir);
      expect((await lstat(linuxTmpDir)).mode & 0o777).toBe(0o755);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves exact canonical pathnames including trailing spaces in getCanonicalDockerMountTempRootFromEnv (M1)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-m1-trailing-space-")),
    );
    const siblingTrimmed = join(tempRoot, "grading scratch");
    const trailingSpaceDir = join(tempRoot, "grading scratch ");
    const symlinkToTrailing = join(tempRoot, "tmp-trailing-link");
    try {
      await mkdir(siblingTrimmed, { mode: 0o700 });
      await mkdir(trailingSpaceDir, { mode: 0o700 });
      await symlink(trailingSpaceDir, symlinkToTrailing);

      const resolvedDirect = getCanonicalDockerMountTempRootFromEnv({
        platform: "linux",
        osTmpDir: trailingSpaceDir,
      });
      expect(resolvedDirect).toBe(trailingSpaceDir);

      const resolvedFromLink = getCanonicalDockerMountTempRootFromEnv({
        platform: "linux",
        osTmpDir: symlinkToTrailing,
      });
      expect(resolvedFromLink).toBe(trailingSpaceDir);

      // Verify staging and recorded cleanup succeed under the trailing-space
      // root.
      const stageRoot = await createGradingStageRoot({
        fixtureId: "csv-quoted-fields",
        stagingMountRoot: resolvedDirect,
        rootOptions: { platform: "linux", osTmpDir: trailingSpaceDir },
      });
      expect(dirname(stageRoot)).toBe(trailingSpaceDir);
      const stagingDirsFile = join(tempRoot, "staging-dirs.txt");
      await writeFile(stagingDirsFile, `${stageRoot}\n`, { mode: 0o600 });
      expect(
        await ensureRecordedGradingStagingDirsRemoved({
          stagingDirsFile,
          stagingMountRoot: resolvedDirect,
        }),
      ).toBe(true);
      await expect(lstat(stageRoot)).rejects.toThrow();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects a symlinked dedicated macOS cache leaf before exporting or staging while preserving unrelated shared roots (R5-3)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-r5-3-darwin-symlink-")),
    );
    const fakeHome = join(tempRoot, "fake-home");
    const danglingHome = join(tempRoot, "dangling-home");
    const sharedTarget = join(tempRoot, "shared-target");
    const unrelatedDarwinRoot = join(tempRoot, "unrelated-darwin-root");
    const linuxTmpDir = join(tempRoot, "linux-shared-tmp");
    const emptyHome = join(tempRoot, "empty-home");
    const uvCacheDir = join(tempRoot, "uv-cache");
    const darwinCacheLeaf = join(
      fakeHome,
      ".cache",
      "avandar-magpie-docker-tmp",
    );
    const danglingLeaf = join(
      danglingHome,
      ".cache",
      "avandar-magpie-docker-tmp",
    );
    try {
      await Promise.all([
        mkdir(join(fakeHome, ".cache"), { recursive: true, mode: 0o700 }),
        mkdir(join(danglingHome, ".cache"), { recursive: true, mode: 0o700 }),
        mkdir(sharedTarget, { mode: 0o755 }),
        mkdir(unrelatedDarwinRoot, { mode: 0o755 }),
        mkdir(linuxTmpDir, { mode: 0o755 }),
        mkdir(emptyHome, { mode: 0o700 }),
        mkdir(uvCacheDir, { mode: 0o700 }),
      ]);
      await chmod(sharedTarget, 0o755);
      await chmod(unrelatedDarwinRoot, 0o755);
      await chmod(linuxTmpDir, 0o755);
      await symlink(sharedTarget, darwinCacheLeaf);
      await symlink(join(tempRoot, "missing-target"), danglingLeaf);

      // Parent env resolution must reject a symlinked dedicated macOS cache
      // leaf before exporting.
      expect(() => {
        getCanonicalDockerMountTempRootFromEnv({
          platform: "darwin",
          home: fakeHome,
        });
      }).toThrow(/symlink|regular/i);
      expect(() => {
        buildSmevalsToolEnv({
          emptyHome,
          uvCacheDir,
          dockerMountTempRootOptions: { platform: "darwin", home: fakeHome },
        });
      }).toThrow(/symlink|regular/i);
      expect(() => {
        buildSmevalsToolEnv({
          emptyHome,
          uvCacheDir,
          dockerMountTempRootOptions: {
            platform: "darwin",
            home: danglingHome,
          },
        });
      }).toThrow(/symlink|regular/i);

      // Staging must reject both the symlinked leaf and its resolved target
      // before creating files.
      await expect(
        createGradingStageRoot({
          fixtureId: "csv-quoted-fields",
          stagingMountRoot: sharedTarget,
          rootOptions: { platform: "darwin", home: fakeHome },
        }),
      ).rejects.toThrow(/symlink|regular/i);
      await expect(
        createGradingStageRoot({
          fixtureId: "csv-quoted-fields",
          stagingMountRoot: darwinCacheLeaf,
          rootOptions: { platform: "darwin", home: fakeHome },
        }),
      ).rejects.toThrow(/symlink|regular/i);
      await expect(
        createGradingStageRoot({
          fixtureId: "csv-quoted-fields",
          rootOptions: { platform: "darwin", home: fakeHome },
        }),
      ).rejects.toThrow(/symlink|regular/i);
      await expect(
        createGradingStageRoot({
          fixtureId: "csv-quoted-fields",
          stagingMountRoot: danglingLeaf,
          rootOptions: { platform: "darwin", home: danglingHome },
        }),
      ).rejects.toThrow(/symlink|regular/i);
      expect(await readdir(sharedTarget)).toEqual([]);
      expect((await lstat(sharedTarget)).mode & 0o777).toBe(0o755);

      // Unrelated shared Linux and explicit roots preserve their existing
      // permissions.
      const linuxStageRoot = await createGradingStageRoot({
        fixtureId: "csv-quoted-fields",
        stagingMountRoot: linuxTmpDir,
        rootOptions: { platform: "linux", osTmpDir: linuxTmpDir },
      });
      expect(dirname(linuxStageRoot)).toBe(linuxTmpDir);
      expect((await lstat(linuxTmpDir)).mode & 0o777).toBe(0o755);

      const unrelatedStageRoot = await createGradingStageRoot({
        fixtureId: "csv-quoted-fields",
        stagingMountRoot: unrelatedDarwinRoot,
        rootOptions: { platform: "darwin", home: fakeHome },
      });
      expect(dirname(unrelatedStageRoot)).toBe(unrelatedDarwinRoot);
      expect((await lstat(unrelatedDarwinRoot)).mode & 0o777).toBe(0o755);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

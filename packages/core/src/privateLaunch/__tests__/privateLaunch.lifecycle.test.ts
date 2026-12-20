import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePinnedPi } from "../../pinnedPi/pinnedPi.ts";
import {
  assertConfigDirAbsentInTree,
  chooseAbsentConfigDir,
  createPrivateLaunch,
  readPrivateConfigDir,
  verifyPrivateLaunchBeforeSpawn,
} from "../privateLaunch.ts";

const tempDirs: string[] = [];

async function _makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return realpath(dir);
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("createPrivateLaunch lifecycle and confinement", () => {
  it("allocates a random sibling on collision and isolates disposal", async () => {
    const pi = await resolvePinnedPi();
    const home = await _makeTempDir("private-launch-concurrent-");
    const cwd = await _makeTempDir("private-launch-concurrent-cwd-");

    const first = await createPrivateLaunch({ home, cwd, pi });
    const second = await createPrivateLaunch({ home, cwd, pi });
    try {
      expect(first.root).toBe(join(home, "launch"));
      expect(second.root).not.toBe(first.root);
      expect(dirname(second.root)).toBe(home);
      await first.dispose();
      await expect(lstat(first.root)).rejects.toThrow();
      expect((await lstat(second.root)).isDirectory()).toBe(true);
    } finally {
      await second.dispose();
    }
  });

  it("rejects escaping parents, symlink homes, unsafe links, and dangling collisions", async () => {
    const pi = await resolvePinnedPi();
    const base = await _makeTempDir("private-launch-unsafe-");
    const realHome = join(base, "real-home");
    const aliasHome = join(base, "alias-home");
    const cwd = join(base, "parent", "child");
    await mkdir(realHome, { mode: 0o700 });
    await mkdir(cwd, { recursive: true });
    await symlink(realHome, aliasHome);

    await expect(
      createPrivateLaunch({ home: aliasHome, cwd, pi }),
    ).rejects.toThrow(/symlink/i);
    await expect(
      createPrivateLaunch({ home: join(aliasHome, "nested"), cwd, pi }),
    ).rejects.toThrow(/symlink/i);
    await expect(
      createPrivateLaunch({ home: `${realHome}/../escape`, cwd, pi }),
    ).rejects.toThrow(/escape|relative|\.\./i);

    const danglingLaunchHome = join(base, "dangling-launch-home");
    await mkdir(danglingLaunchHome, { mode: 0o700 });
    await symlink("/nonexistent/launch", join(danglingLaunchHome, "launch"));
    await expect(
      createPrivateLaunch({ home: danglingLaunchHome, cwd, pi }),
    ).rejects.toThrow(/symlink/i);

    const colliding = `.pi-isolated-${"b".repeat(32)}`;
    const fallback = `.pi-isolated-${"c".repeat(32)}`;
    await symlink("/nonexistent/ancestor", join(base, "parent", colliding));
    await expect(
      assertConfigDirAbsentInTree({ cwd, configDir: colliding }),
    ).rejects.toThrow(/exists|collision/i);

    const candidates = [colliding, fallback];
    let index = 0;
    const chosen = await chooseAbsentConfigDir(cwd, () => {
      const value = candidates[index];
      index += 1;
      return value ?? fallback;
    });
    expect(chosen).toBe(fallback);

    const launch = await createPrivateLaunch({ home: realHome, cwd, pi });
    try {
      const configDir = await readPrivateConfigDir(launch.packageDir);
      const aliasRoot = join(base, "alias-pkg-parent");
      await symlink(launch.root, aliasRoot);
      await expect(
        readPrivateConfigDir(join(aliasRoot, "package")),
      ).rejects.toThrow(/symlink/i);

      const linkedManifestDir = join(base, "linked-manifest-pkg");
      await mkdir(linkedManifestDir, { mode: 0o700 });
      await symlink(
        join(launch.packageDir, "package.json"),
        join(linkedManifestDir, "package.json"),
      );
      await expect(readPrivateConfigDir(linkedManifestDir)).rejects.toThrow(
        /symlink/i,
      );

      await symlink("/nonexistent/raced", join(cwd, configDir));
      await expect(
        verifyPrivateLaunchBeforeSpawn({ launch, cwd, pi }),
      ).rejects.toThrow(/exists|collision/i);
    } finally {
      await launch.dispose();
    }

    const missingHomeOnBadCwd = join(base, "missing-home-bad-cwd");
    await expect(
      createPrivateLaunch({
        home: missingHomeOnBadCwd,
        cwd: join(base, "no-such-cwd"),
        pi,
      }),
    ).rejects.toThrow();
    await expect(lstat(missingHomeOnBadCwd)).rejects.toThrow();

    const missingHomeOnBadPi = join(base, "missing-home-bad-pi");
    await expect(
      createPrivateLaunch({
        home: missingHomeOnBadPi,
        cwd,
        pi: {
          root: join(base, "no-such-pi"),
          cliPath: join(base, "no-such-pi", "dist", "bundle", "cli.js"),
          version: "1.8.0",
        },
      }),
    ).rejects.toThrow();
    await expect(lstat(missingHomeOnBadPi)).rejects.toThrow();

    // Non-collision ENOENT on a path whose name contains "collision" must not
    // retry.
    let generatorCalls = 0;
    const missingCollisionPath = join(base, "my-collision-missing");
    await expect(
      chooseAbsentConfigDir(missingCollisionPath, () => {
        generatorCalls += 1;
        return fallback;
      }),
    ).rejects.toThrow(/ENOENT/);
    expect(generatorCalls).toBe(1);
  });

  it("shares in-flight dispose, supports retry after failure, and stays idempotent", async () => {
    const pi = await resolvePinnedPi();
    const base = await _makeTempDir("private-launch-dispose-");
    const home = join(base, "home");
    const cwd = join(base, "cwd");
    await mkdir(home, { mode: 0o700 });
    await mkdir(cwd);

    const first = await createPrivateLaunch({ home, cwd, pi });
    if (process.getuid?.() !== 0) {
      await chmod(first.root, 0o500);
      try {
        await expect(first.dispose()).rejects.toThrow();
      } finally {
        await chmod(first.root, 0o700);
      }
      expect((await lstat(first.root)).isDirectory()).toBe(true);
    }

    const firstCall = first.dispose();
    const secondCall = first.dispose();
    expect(secondCall).toBe(firstCall);
    await Promise.all([firstCall, secondCall]);
    await expect(lstat(first.root)).rejects.toThrow();

    const replacement = await createPrivateLaunch({ home, cwd, pi });
    try {
      expect(replacement.root).toBe(first.root);
      await first.dispose();
      expect((await lstat(replacement.root)).isDirectory()).toBe(true);
    } finally {
      await replacement.dispose();
    }
  });
});

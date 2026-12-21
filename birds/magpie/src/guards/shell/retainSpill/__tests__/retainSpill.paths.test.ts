import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { retainSpill } from "../retainSpill.ts";
import {
  cleanupShellTempFixtures,
  createShellTempFixture,
} from "./retainSpillTestHelpers.ts";

const _execFileAsync = promisify(execFile);

afterEach(cleanupShellTempFixtures);

describe("retainSpill path and storage validation", () => {
  it("writes retained spills as regular files named bash-<32-hex>.log", async () => {
    const fixture = await createShellTempFixture();
    const spillPath = join(
      fixture.tempDirectory,
      "pi-bash-abcdef0123456789.log",
    );
    await writeFile(spillPath, "verify basename\n");

    const { path: retainedPath } = await retainSpill({
      source: spillPath,
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(basename(retainedPath)).toMatch(/^bash-[0-9a-f]{32}\.log$/);
    expect((await stat(retainedPath)).isFile()).toBe(true);
  });

  it("retains an empty 0-byte valid spill file cleanly", async () => {
    const fixture = await createShellTempFixture();
    const sourcePath = join(
      fixture.tempDirectory,
      "pi-bash-fedcba9876543210.log",
    );
    await writeFile(sourcePath, Buffer.alloc(0), { mode: 0o600 });

    const retained = await retainSpill({
      source: sourcePath,
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    const retainedBytes = await readFile(retained.path);
    const retainedStats = await lstat(retained.path, { bigint: true });
    expect(retainedBytes.length).toBe(0);
    expect(retained.byteLength).toBe(0n);
    expect(retained.identity).toEqual({
      dev: retainedStats.dev,
      ino: retainedStats.ino,
    });
    expect(retained.sha256).toBe(createHash("sha256").digest("hex"));
  });

  it.skipIf(process.platform !== "darwin")(
    "accepts verified macOS /var or /tmp system alias prefixes for launch tmp",
    async () => {
      const fixture = await createShellTempFixture();
      if (
        !fixture.tempDirectory.startsWith("/private/var/") &&
        !fixture.tempDirectory.startsWith("/private/tmp/")
      ) {
        return;
      }
      const canonicalSource = join(
        fixture.tempDirectory,
        "pi-bash-1122334455667788.log",
      );
      await writeFile(canonicalSource, "darwin alias payload\n", {
        mode: 0o600,
      });
      const aliasedSource = canonicalSource.replace(/^\/private/, "");

      const { path: retainedPath } = await retainSpill({
        source: aliasedSource,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
      });
      expect(await readFile(retainedPath, "utf8")).toBe(
        "darwin alias payload\n",
      );
    },
  );

  it("rejects wrong temp roots and nested subdirectories under launch tmp", async () => {
    const fixture = await createShellTempFixture();
    const nestedDirectory = join(fixture.tempDirectory, "nested");
    const siblingDirectory = join(fixture.root, "other-tmp");
    await Promise.all([
      mkdir(nestedDirectory, { recursive: true }),
      mkdir(siblingDirectory, { recursive: true }),
    ]);

    const nestedSpill = join(nestedDirectory, "pi-bash-0123456789abcdef.log");
    const siblingSpill = join(siblingDirectory, "pi-bash-0123456789abcdef.log");
    const homeSpill = join(fixture.birdHome, "pi-bash-0123456789abcdef.log");
    await Promise.all([
      writeFile(nestedSpill, "nested\n"),
      writeFile(siblingSpill, "sibling\n"),
      writeFile(homeSpill, "home\n"),
    ]);

    await expect(
      retainSpill({
        source: nestedSpill,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
      }),
    ).rejects.toThrow();
    await expect(
      retainSpill({
        source: siblingSpill,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
      }),
    ).rejects.toThrow();
    await expect(
      retainSpill({
        source: homeSpill,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
      }),
    ).rejects.toThrow();
  });

  it("rejects invalid basenames, uppercase hex, wrong prefixes, and traversal segments", async () => {
    const fixture = await createShellTempFixture();
    const badNames = [
      "pi-bash-0123456789ABCDEF.log",
      "pi-bash-0123456789abcde.log",
      "pi-bash-0123456789abcdef0.log",
      "pi-output-0123456789abcdef.log",
      "pi-bash-0123456789abcdef.txt",
      "pi-bash-0123456789abcdeg.log",
    ];
    await Promise.all(
      badNames.map((fileName) => {
        return writeFile(join(fixture.tempDirectory, fileName), "bad\n");
      }),
    );

    for (const fileName of badNames) {
      await expect(
        retainSpill({
          source: join(fixture.tempDirectory, fileName),
          workspace: fixture.workspace,
          directory: fixture.runDirectory,
        }),
      ).rejects.toThrow();
    }

    const traversalPath = `${fixture.tempDirectory}/../tmp/pi-bash-0123456789abcdef.log`;
    await writeFile(
      join(fixture.tempDirectory, "pi-bash-0123456789abcdef.log"),
      "data\n",
    );
    await expect(
      retainSpill({
        source: traversalPath,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
      }),
    ).rejects.toThrow();
    await expect(
      retainSpill({
        source: "pi-bash-0123456789abcdef.log",
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
      }),
    ).rejects.toThrow();
  });

  it("rejects symlinks, hard links, and FIFO special files without hanging", async () => {
    const fixture = await createShellTempFixture();
    const realTarget = join(fixture.cwd, "secret.txt");
    await writeFile(realTarget, "secret bytes\n");

    const symlinkPath = join(
      fixture.tempDirectory,
      "pi-bash-aaaa0000bbbb1111.log",
    );
    const hardlinkPath = join(
      fixture.tempDirectory,
      "pi-bash-cccc2222dddd3333.log",
    );
    const fifoPath = join(
      fixture.tempDirectory,
      "pi-bash-eeee4444ffff5555.log",
    );
    await symlink(realTarget, symlinkPath);
    await link(realTarget, hardlinkPath);
    await _execFileAsync("mkfifo", [fifoPath], { timeout: 5_000 });

    await expect(
      retainSpill({
        source: symlinkPath,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
      }),
    ).rejects.toThrow();
    await expect(
      retainSpill({
        source: hardlinkPath,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
      }),
    ).rejects.toThrow();
    await expect(
      retainSpill({
        source: fifoPath,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
      }),
    ).rejects.toThrow();
  });

  it("rejects unsafe destination directories outside private bird guards", async () => {
    const fixture = await createShellTempFixture();
    const sourcePath = join(
      fixture.tempDirectory,
      "pi-bash-aabbccddeeff0011.log",
    );
    await writeFile(sourcePath, "payload\n");

    const launchDestination = join(fixture.launchRoot, "run-inside-launch");
    await mkdir(launchDestination, { mode: 0o700 });
    await expect(
      retainSpill({
        source: sourcePath,
        workspace: fixture.workspace,
        directory: launchDestination,
      }),
    ).rejects.toThrow();

    const wideModeRunDirectory = join(fixture.birdHome, "guards", "run-wide");
    await mkdir(wideModeRunDirectory, { mode: 0o755 });
    await chmod(wideModeRunDirectory, 0o755);
    await expect(
      retainSpill({
        source: sourcePath,
        workspace: fixture.workspace,
        directory: wideModeRunDirectory,
      }),
    ).rejects.toThrow();
  });

  it("does not create spills directory when source validation or open fails", async () => {
    const fixture = await createShellTempFixture();
    const outsideSource = join(fixture.root, "pi-bash-1020304050607080.log");
    const missingSource = join(
      fixture.tempDirectory,
      "pi-bash-1122334455667799.log",
    );
    const symlinkTarget = join(fixture.cwd, "target.txt");
    const symlinkSource = join(
      fixture.tempDirectory,
      "pi-bash-8070605040302010.log",
    );
    await Promise.all([
      writeFile(outsideSource, "outside\n"),
      writeFile(symlinkTarget, "target\n"),
    ]);
    await symlink(symlinkTarget, symlinkSource);

    const mkdirPaths: string[] = [];
    // Narrowed test wrapper forwarding only the overload used by `retainSpill`.
    const trackedMkdir = ((
      directoryPath: Parameters<typeof mkdir>[0],
      mkdirOptions?: Parameters<typeof mkdir>[1],
    ) => {
      mkdirPaths.push(String(directoryPath));
      return mkdir(directoryPath, mkdirOptions);
    }) as typeof mkdir;
    const rejectedSources = [outsideSource, missingSource, symlinkSource];
    const rejectionResults = await Promise.allSettled(
      rejectedSources.map((sourcePath) => {
        return retainSpill({
          source: sourcePath,
          workspace: fixture.workspace,
          directory: fixture.runDirectory,
          io: { mkdir: trackedMkdir },
        });
      }),
    );

    expect(
      rejectionResults.every((outcome) => {
        return outcome.status === "rejected";
      }),
    ).toBe(true);
    expect(mkdirPaths).toEqual([]);
    expect(await readdir(fixture.runDirectory)).not.toContain("spills");
  });
});

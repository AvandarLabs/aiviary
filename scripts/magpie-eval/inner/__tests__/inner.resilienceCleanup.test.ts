import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GRADER_CONTAINERS_FILE_ENV } from "../innerTypes.ts";
import {
  runTrackedNativeProcess,
  spawnNativeProcess,
} from "../smevalsCli/nativeProcessRunnerHelpers.ts";

describe("inner native process cleanup and spawn-error teardown propagation", () => {
  it("propagates container-removal failure to registered native teardown (R2)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-teardown-r2-")),
    );
    const fakeBinDir = join(tempRoot, "bin");
    const fakeDocker = join(fakeBinDir, "docker");
    const containersFile = join(tempRoot, "grader-containers.txt");
    await mkdir(fakeBinDir, { mode: 0o700 });
    await writeFile(
      fakeDocker,
      [
        `#!${process.execPath}`,
        'process.stderr.write("Error response from daemon: busy\\n");',
        "process.exit(1);",
      ].join("\n"),
      { mode: 0o755 },
    );
    await chmod(fakeDocker, 0o755);
    await writeFile(containersFile, "magpie-grade-deadbeef01234567\n", {
      mode: 0o600,
    });
    let registeredTeardown: (() => Promise<void>) | undefined;
    try {
      await expect(
        runTrackedNativeProcess({
          runner: spawnNativeProcess,
          abortLabel: "Inner smevals run",
          onTeardownRegistered: (teardown) => {
            registeredTeardown = teardown;
          },
          invocation: {
            command: process.execPath,
            argv: ["-e", "process.exit(0);"],
            cwd: tempRoot,
            env: {
              PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
              [GRADER_CONTAINERS_FILE_ENV]: containersFile,
            },
          },
        }),
      ).rejects.toThrow(/container removal/i);
      expect(registeredTeardown).toBeTypeOf("function");
      await expect(registeredTeardown!()).rejects.toThrow(/container removal/i);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("resolves registered teardown cleanly on ENOENT spawn error while keeping cleanup rejections fatal (F2)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-teardown-f2-")),
    );
    const missingBin = join(tempRoot, "definitely-missing-uvx");
    let absentTeardown: (() => Promise<void>) | undefined;
    try {
      await expect(
        runTrackedNativeProcess({
          runner: spawnNativeProcess,
          abortLabel: "Inner smevals run",
          onTeardownRegistered: (teardown) => {
            absentTeardown = teardown;
          },
          invocation: {
            command: missingBin,
            argv: ["--version"],
            cwd: tempRoot,
            env: { PATH: process.env.PATH ?? "" },
          },
        }),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(absentTeardown).toBeTypeOf("function");
      await expect(absentTeardown!()).resolves.toBeUndefined();

      // Absent command paired with real cleanup failure must STILL reject
      // teardown.
      const fakeBinDir = join(tempRoot, "bin");
      const fakeDocker = join(fakeBinDir, "docker");
      const containersFile = join(tempRoot, "grader-containers.txt");
      await mkdir(fakeBinDir, { mode: 0o700 });
      await writeFile(
        fakeDocker,
        [
          `#!${process.execPath}`,
          'process.stderr.write("Error response from daemon: busy\\n");',
          "process.exit(1);",
        ].join("\n"),
        { mode: 0o755 },
      );
      await chmod(fakeDocker, 0o755);
      await writeFile(containersFile, "magpie-grade-abcdef0123456789\n", {
        mode: 0o600,
      });
      let cleanupFailTeardown: (() => Promise<void>) | undefined;
      await expect(
        runTrackedNativeProcess({
          runner: spawnNativeProcess,
          abortLabel: "Inner smevals run",
          onTeardownRegistered: (teardown) => {
            cleanupFailTeardown = teardown;
          },
          invocation: {
            command: missingBin,
            argv: ["--version"],
            cwd: tempRoot,
            env: {
              PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
              [GRADER_CONTAINERS_FILE_ENV]: containersFile,
            },
          },
        }),
      ).rejects.toThrow(/container removal/i);
      expect(cleanupFailTeardown).toBeTypeOf("function");
      await expect(cleanupFailTeardown!()).rejects.toThrow(
        /container removal/i,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("resolves registered teardown cleanly on synchronous E2BIG spawn error while failing closed on unconfirmed resources (I2)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-teardown-i2-")),
    );
    const oversizedValue = "x".repeat(3 * 1024 * 1024);
    let e2bigTeardown: (() => Promise<void>) | undefined;
    try {
      await expect(
        runTrackedNativeProcess({
          runner: spawnNativeProcess,
          abortLabel: "Inner smevals run",
          onTeardownRegistered: (teardown) => {
            e2bigTeardown = teardown;
          },
          invocation: {
            command: process.execPath,
            argv: ["-e", "process.exit(0);"],
            cwd: tempRoot,
            env: {
              PATH: process.env.PATH ?? "",
              OVERSIZED_E2BIG_TEST: oversizedValue,
            },
          },
        }),
      ).rejects.toMatchObject({ code: "E2BIG" });
      expect(e2bigTeardown).toBeTypeOf("function");
      await expect(e2bigTeardown!()).resolves.toBeUndefined();

      // Synchronous E2BIG paired with an unconfirmed recorded container must
      // STILL fail closed.
      const fakeBinDir = join(tempRoot, "bin");
      const fakeDocker = join(fakeBinDir, "docker");
      const containersFile = join(tempRoot, "grader-containers.txt");
      await mkdir(fakeBinDir, { mode: 0o700 });
      await writeFile(
        fakeDocker,
        [
          `#!${process.execPath}`,
          'process.stderr.write("Error response from daemon: busy\\n");',
          "process.exit(1);",
        ].join("\n"),
        { mode: 0o755 },
      );
      await chmod(fakeDocker, 0o755);
      await writeFile(containersFile, "magpie-grade-deadbeef01234567\n", {
        mode: 0o600,
      });
      let cleanupFailTeardown: (() => Promise<void>) | undefined;
      await expect(
        runTrackedNativeProcess({
          runner: spawnNativeProcess,
          abortLabel: "Inner smevals run",
          onTeardownRegistered: (teardown) => {
            cleanupFailTeardown = teardown;
          },
          invocation: {
            command: process.execPath,
            argv: ["-e", "process.exit(0);"],
            cwd: tempRoot,
            env: {
              PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
              [GRADER_CONTAINERS_FILE_ENV]: containersFile,
              OVERSIZED_E2BIG_TEST: oversizedValue,
            },
          },
        }),
      ).rejects.toThrow(/container removal/i);
      expect(cleanupFailTeardown).toBeTypeOf("function");
      await expect(cleanupFailTeardown!()).rejects.toThrow(
        /container removal/i,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

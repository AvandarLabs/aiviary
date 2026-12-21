import { execFile } from "node:child_process";
import type { BigIntStats } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type {
  ToolExecutionUpdateEvent,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPrivateRunStorage } from "../checkpoint/storageHelpers.ts";
import { createWorkspace } from "../safety/paths.ts";
import type { Workspace } from "../safety/safety.types.ts";
import { buildTimeout, createShell, SPILL_LOSS_MESSAGE } from "./shell.ts";
import { retainSpill } from "./spill.ts";

const _execFileAsync = promisify(execFile);

type BashResultEvent = Extract<ToolResultEvent, { toolName: "bash" }>;
type ReadResultEvent = Extract<ToolResultEvent, { toolName: "read" }>;

type ShellTempFixture = {
  root: string;
  cwd: string;
  birdHome: string;
  launchRoot: string;
  packageDir: string;
  tempDirectory: string;
  workspace: Workspace;
  runDirectory: string;
  cleanup: () => Promise<void>;
};

const _fixtures: ShellTempFixture[] = [];

async function _createShellFixture(): Promise<ShellTempFixture> {
  const rawRoot = await mkdtemp(join(tmpdir(), "magpie-shell-"));
  const root = await realpath(rawRoot);
  const cwd = join(root, "workspace");
  const birdHome = join(root, "bird-home");
  const launchRoot = join(birdHome, "launch-0123456789abcdef");
  const packageDir = join(launchRoot, "package");
  const childHome = join(launchRoot, "home");
  const tempDirectory = join(launchRoot, "tmp");

  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(packageDir, { recursive: true }),
    mkdir(childHome, { recursive: true }),
    mkdir(tempDirectory, { recursive: true }),
  ]);

  const workspace = await createWorkspace({ cwd, packageDir });
  const storage = await createPrivateRunStorage(workspace);
  const fixture: ShellTempFixture = {
    root,
    cwd,
    birdHome,
    launchRoot,
    packageDir,
    tempDirectory,
    workspace,
    runDirectory: storage.runDirectory,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
  _fixtures.push(fixture);
  return fixture;
}

function _createSampleUsage(): NonNullable<BashResultEvent["usage"]> {
  return {
    input: 120,
    output: 34,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 154,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}

function _createBashUpdate(options: {
  toolCallId: string;
  fullOutputPath?: string;
  fullOutputError?: string;
}): ToolExecutionUpdateEvent {
  return {
    type: "tool_execution_update",
    toolCallId: options.toolCallId,
    toolName: "bash",
    args: { command: "echo test" },
    partialResult: {
      content: [{ type: "text", text: "partial tail" }],
      details: {
        ...(options.fullOutputPath !== undefined
          ? { fullOutputPath: options.fullOutputPath }
          : {}),
        ...(options.fullOutputError !== undefined
          ? { fullOutputError: options.fullOutputError }
          : {}),
      },
    },
  };
}

function _readResultText(
  result: Readonly<ToolResultEventResult> | undefined,
): string | undefined {
  const firstBlock = result?.content?.[0];
  return firstBlock?.type === "text" ? firstBlock.text : undefined;
}

function _readResultFullOutputPath(
  result: Readonly<ToolResultEventResult> | undefined,
): string | undefined {
  const details = result?.details;
  if (typeof details !== "object" || details === null) {
    return undefined;
  }
  const pathValue = (details as { fullOutputPath?: unknown }).fullOutputPath;
  return typeof pathValue === "string" ? pathValue : undefined;
}

function _createBashResult(options: {
  toolCallId: string;
  text: string;
  isError?: boolean;
  details?: BashResultEvent["details"];
  structuredContent?: BashResultEvent["structuredContent"];
  usage?: BashResultEvent["usage"];
}): BashResultEvent {
  return {
    type: "tool_result",
    toolName: "bash",
    toolCallId: options.toolCallId,
    input: { command: "echo test" },
    content: [{ type: "text", text: options.text }],
    details: options.details,
    ...(options.structuredContent !== undefined
      ? { structuredContent: options.structuredContent }
      : {}),
    isError: options.isError ?? false,
    ...(options.usage !== undefined ? { usage: options.usage } : {}),
  };
}

afterEach(async () => {
  while (_fixtures.length > 0) {
    const fixture = _fixtures.pop();
    if (fixture !== undefined) {
      await fixture.cleanup();
    }
  }
});

describe("buildTimeout", () => {
  it("defaults to 120 seconds when requested is undefined or omitted", () => {
    expect(buildTimeout({ requested: undefined, remainingMs: 900_000 })).toBe(
      120,
    );
    expect(buildTimeout({ remainingMs: 900_000 })).toBe(120);
  });

  it("caps excessive requested seconds at 600 and preserves exact 600", () => {
    expect(buildTimeout({ requested: 600, remainingMs: 900_000 })).toBe(600);
    expect(buildTimeout({ requested: 900, remainingMs: 900_000 })).toBe(600);
    expect(
      buildTimeout({ requested: Number.MAX_VALUE, remainingMs: 900_000 }),
    ).toBe(600);
  });

  it("preserves smaller fractional seconds and clamps to remaining ms after approval", () => {
    expect(buildTimeout({ requested: 0.25, remainingMs: 900_000 })).toBe(0.25);
    expect(buildTimeout({ requested: 8, remainingMs: 1_250 })).toBe(1.25);
    expect(buildTimeout({ requested: undefined, remainingMs: 45_500 })).toBe(
      45.5,
    );
    expect(buildTimeout({ requested: 600, remainingMs: 500 })).toBe(0.5);
  });

  it("refuses zero, negative, nonfinite, wrong-type, and exhausted inputs", () => {
    expect(
      buildTimeout({ requested: 0, remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(
      buildTimeout({ requested: -0, remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(
      buildTimeout({ requested: -5, remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(
      buildTimeout({ requested: Number.NaN, remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(
      buildTimeout({
        requested: Number.POSITIVE_INFINITY,
        remainingMs: 900_000,
      }),
    ).toBeUndefined();
    expect(
      buildTimeout({
        requested: Number.NEGATIVE_INFINITY,
        remainingMs: 900_000,
      }),
    ).toBeUndefined();
    expect(
      buildTimeout({ requested: "30", remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(
      buildTimeout({ requested: null, remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(
      buildTimeout({ requested: true, remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(
      buildTimeout({ requested: {}, remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(buildTimeout({ requested: 10, remainingMs: 0 })).toBeUndefined();
    expect(buildTimeout({ requested: 10, remainingMs: -500 })).toBeUndefined();
    expect(
      buildTimeout({ requested: 10, remainingMs: Number.NaN }),
    ).toBeUndefined();
    expect(
      buildTimeout({ requested: 10, remainingMs: Number.POSITIVE_INFINITY }),
    ).toBeUndefined();
    expect(
      buildTimeout({ requested: 10, remainingMs: Number.MIN_VALUE }),
    ).toBeUndefined();
    expect(
      buildTimeout({
        requested: 10,
        remainingMs: "900000" as unknown as number,
      }),
    ).toBeUndefined();
  });
});

describe("retainSpill", () => {
  it("streams a valid pi bash spill in bounded chunks to an exclusive 0600 private file", async () => {
    const fixture = await _createShellFixture();
    const sourcePath = join(
      fixture.tempDirectory,
      "pi-bash-0123456789abcdef.log",
    );
    const payload = Buffer.concat([
      Buffer.from("caf\u00e9 \u{1f985} header\n", "utf8"),
      Buffer.alloc(200_000, 0x61),
      Buffer.from([0x00, 0xff, 0x0a]),
    ]);
    await writeFile(sourcePath, payload, { mode: 0o600 });

    const observedReadSizes: number[] = [];
    const trackedOpen: typeof open = async (filePath, flags, mode) => {
      const handle = await open(filePath, flags, mode);
      if (String(filePath) !== sourcePath) {
        return handle;
      }
      const wrappedRead = handle.read.bind(handle);
      return new Proxy(handle, {
        get(target, property, receiver) {
          if (property === "read") {
            return async (
              buffer: NodeJS.ArrayBufferView,
              offset: number,
              length: number,
              position: number | null,
            ) => {
              observedReadSizes.push(length);
              return wrappedRead(buffer, offset, length, position);
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };

    const retainedPath = await retainSpill({
      source: sourcePath,
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
      io: { open: trackedOpen },
    });

    expect(retainedPath.startsWith(join(fixture.runDirectory, "spills"))).toBe(
      true,
    );
    expect(observedReadSizes.length).toBeGreaterThan(2);
    expect(Math.max(...observedReadSizes)).toBeLessThanOrEqual(65_536);

    const [retainedBytes, spillsDirectoryStats, retainedStats] =
      await Promise.all([
        readFile(retainedPath),
        lstat(join(fixture.runDirectory, "spills")),
        lstat(retainedPath),
      ]);
    expect(retainedBytes.equals(payload)).toBe(true);
    expect(spillsDirectoryStats.mode & 0o777).toBe(0o700);
    expect(retainedStats.mode & 0o777).toBe(0o600);

    await unlink(sourcePath);
    const persistedAfterCleanup = await readFile(retainedPath);
    expect(persistedAfterCleanup.equals(payload)).toBe(true);
  });

  it("retains an empty 0-byte valid spill file cleanly", async () => {
    const fixture = await _createShellFixture();
    const sourcePath = join(
      fixture.tempDirectory,
      "pi-bash-fedcba9876543210.log",
    );
    await writeFile(sourcePath, Buffer.alloc(0), { mode: 0o600 });

    const retainedPath = await retainSpill({
      source: sourcePath,
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    const retainedBytes = await readFile(retainedPath);
    expect(retainedBytes.length).toBe(0);
  });

  it("accepts verified macOS /var or /tmp system alias prefixes when resolving launch tmp", async () => {
    const fixture = await _createShellFixture();
    if (
      process.platform !== "darwin" ||
      (!fixture.tempDirectory.startsWith("/private/var/") &&
        !fixture.tempDirectory.startsWith("/private/tmp/"))
    ) {
      return;
    }
    const canonicalSource = join(
      fixture.tempDirectory,
      "pi-bash-1122334455667788.log",
    );
    await writeFile(canonicalSource, "darwin alias payload\n", { mode: 0o600 });
    const aliasedSource = canonicalSource.replace(/^\/private/, "");

    const retainedPath = await retainSpill({
      source: aliasedSource,
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(await readFile(retainedPath, "utf8")).toBe("darwin alias payload\n");
  });

  it("rejects wrong temp roots and nested subdirectories under launch tmp", async () => {
    const fixture = await _createShellFixture();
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
    const fixture = await _createShellFixture();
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
    const fixture = await _createShellFixture();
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

  it("rejects swapped inodes before open and after streaming, leaving no partial spill", async () => {
    const fixture = await _createShellFixture();
    const sourcePath = join(
      fixture.tempDirectory,
      "pi-bash-1234567890abcdef.log",
    );
    const alternatePath = join(fixture.cwd, "alternate.log");
    await writeFile(sourcePath, "original bytes\n");
    await writeFile(alternatePath, "original bytes\n");
    const alternateStats = await lstat(alternatePath, { bigint: true });

    let preOpenCount = 0;
    const preSwapLstat = ((filePath: string, options?: unknown) => {
      if (String(filePath) === sourcePath) {
        preOpenCount += 1;
        if (preOpenCount === 1) {
          return Promise.resolve(alternateStats);
        }
      }
      return lstat(filePath, options as { bigint: true });
    }) as typeof lstat;

    await expect(
      retainSpill({
        source: sourcePath,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
        io: { lstat: preSwapLstat },
      }),
    ).rejects.toThrow();

    let postReadCount = 0;
    const postSwapLstat = ((filePath: string, options?: unknown) => {
      if (String(filePath) === sourcePath) {
        postReadCount += 1;
        if (postReadCount >= 2) {
          return Promise.resolve(alternateStats);
        }
      }
      return lstat(filePath, options as { bigint: true });
    }) as typeof lstat;

    await expect(
      retainSpill({
        source: sourcePath,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
        io: { lstat: postSwapLstat },
      }),
    ).rejects.toThrow();

    const spillsDirectory = join(fixture.runDirectory, "spills");
    const remainingEntries = await readdir(spillsDirectory).catch(() => {
      return [];
    });
    expect(remainingEntries).toEqual([]);
  });

  it("rejects short reads, short writes, and post-copy size mismatches and cleans up", async () => {
    const fixture = await _createShellFixture();
    const sourcePath = join(
      fixture.tempDirectory,
      "pi-bash-2233445566778899.log",
    );
    await writeFile(sourcePath, "0123456789abcdef".repeat(4));

    const shortReadOpen: typeof open = async (filePath, flags, mode) => {
      const handle = await open(filePath, flags, mode);
      if (String(filePath) !== sourcePath) {
        return handle;
      }
      let calls = 0;
      const realRead = handle.read.bind(handle);
      return new Proxy(handle, {
        get(target, property, receiver) {
          if (property === "read") {
            return async (
              buffer: NodeJS.ArrayBufferView,
              offset: number,
              length: number,
              position: number | null,
            ) => {
              calls += 1;
              if (calls === 1) {
                return realRead(buffer, offset, Math.min(length, 10), position);
              }
              return { bytesRead: 0, buffer };
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };

    await expect(
      retainSpill({
        source: sourcePath,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
        io: { open: shortReadOpen },
      }),
    ).rejects.toThrow();

    const shortWriteOpen: typeof open = async (filePath, flags, mode) => {
      const handle = await open(filePath, flags, mode);
      if (String(filePath) === sourcePath) {
        return handle;
      }
      return new Proxy(handle, {
        get(target, property, receiver) {
          if (property === "write") {
            return async (buffer: NodeJS.ArrayBufferView) => {
              return { bytesWritten: 0, buffer };
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };

    await expect(
      retainSpill({
        source: sourcePath,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
        io: { open: shortWriteOpen },
      }),
    ).rejects.toThrow();

    const lyingSizeOpen: typeof open = async (filePath, flags, mode) => {
      const handle = await open(filePath, flags, mode);
      if (String(filePath) === sourcePath) {
        return handle;
      }
      let statCalls = 0;
      const realStat = handle.stat.bind(handle);
      return new Proxy(handle, {
        get(target, property, receiver) {
          if (property === "stat") {
            return async (statOptions?: { bigint?: boolean }) => {
              statCalls += 1;
              const stats = (await realStat(
                statOptions as { bigint: true },
              )) as BigIntStats;
              if (statCalls >= 2) {
                return Object.assign(
                  Object.create(Object.getPrototypeOf(stats) as object),
                  stats,
                  { size: 4n },
                ) as BigIntStats;
              }
              return stats;
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };

    await expect(
      retainSpill({
        source: sourcePath,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
        io: { open: lyingSizeOpen },
      }),
    ).rejects.toThrow();

    const spillsDirectory = join(fixture.runDirectory, "spills");
    expect(await readdir(spillsDirectory)).toEqual([]);
  });

  it("rejects disk failures during destination open, write, and close and removes partials", async () => {
    const fixture = await _createShellFixture();
    const sourcePath = join(
      fixture.tempDirectory,
      "pi-bash-9988776655443322.log",
    );
    await writeFile(sourcePath, "disk test content\n");

    const failOnDestinationOpen: typeof open = async (
      filePath,
      flags,
      mode,
    ) => {
      if (String(filePath) !== sourcePath) {
        const diskError = new Error("ENOSPC: no space left on device");
        Object.assign(diskError, { code: "ENOSPC" });
        throw diskError;
      }
      return open(filePath, flags, mode);
    };

    await expect(
      retainSpill({
        source: sourcePath,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
        io: { open: failOnDestinationOpen },
      }),
    ).rejects.toThrow();

    const failOnDestinationWrite: typeof open = async (
      filePath,
      flags,
      mode,
    ) => {
      const handle = await open(filePath, flags, mode);
      if (String(filePath) === sourcePath) {
        return handle;
      }
      return new Proxy(handle, {
        get(target, property, receiver) {
          if (property === "write") {
            return async () => {
              const diskError = new Error("ENOSPC: write failed");
              Object.assign(diskError, { code: "ENOSPC" });
              throw diskError;
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };

    await expect(
      retainSpill({
        source: sourcePath,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
        io: { open: failOnDestinationWrite },
      }),
    ).rejects.toThrow();

    const failOnDestinationClose: typeof open = async (
      filePath,
      flags,
      mode,
    ) => {
      const handle = await open(filePath, flags, mode);
      if (String(filePath) === sourcePath) {
        return handle;
      }
      const realClose = handle.close.bind(handle);
      let failedOnce = false;
      return new Proxy(handle, {
        get(target, property, receiver) {
          if (property === "close") {
            return async () => {
              await realClose();
              if (!failedOnce) {
                failedOnce = true;
                const closeError = new Error("EIO: flush failed on close");
                Object.assign(closeError, { code: "EIO" });
                throw closeError;
              }
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as FileHandle;
    };

    await expect(
      retainSpill({
        source: sourcePath,
        workspace: fixture.workspace,
        directory: fixture.runDirectory,
        io: { open: failOnDestinationClose },
      }),
    ).rejects.toThrow();

    expect(await readdir(join(fixture.runDirectory, "spills"))).toEqual([]);
  });

  it("rejects unsafe destination directories outside private bird guards", async () => {
    const fixture = await _createShellFixture();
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

  it("drains an in-flight destination write before closing and rejecting on read error", async () => {
    const fixture = await _createShellFixture();
    const sourcePath = join(
      fixture.tempDirectory,
      "pi-bash-3141592653589793.log",
    );
    await writeFile(sourcePath, Buffer.alloc(150_000, 0x62), { mode: 0o600 });

    const events: string[] = [];
    let resolveWriteStarted = () => {};
    const writeStarted = new Promise<void>((resolve) => {
      resolveWriteStarted = resolve;
    });
    let resolveWriteGate = () => {};
    const writeGate = new Promise<void>((resolve) => {
      resolveWriteGate = resolve;
    });
    let resolveReadTwoFailed = () => {};
    const readTwoFailed = new Promise<void>((resolve) => {
      resolveReadTwoFailed = resolve;
    });

    const racingOpen: typeof open = async (filePath, flags, mode) => {
      const handle = await open(filePath, flags, mode);
      if (String(filePath) === sourcePath) {
        let readCount = 0;
        const realRead = handle.read.bind(handle);
        return new Proxy(handle, {
          get(target, property, receiver) {
            if (property === "read") {
              return async (
                buffer: NodeJS.ArrayBufferView,
                offset: number,
                length: number,
                position: number | null,
              ) => {
                readCount += 1;
                if (readCount === 2) {
                  await writeStarted;
                  events.push("src.read2:throw");
                  resolveReadTwoFailed();
                  const readError = new Error("EIO: read failed");
                  Object.assign(readError, { code: "EIO" });
                  throw readError;
                }
                return realRead(buffer, offset, length, position);
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }
      const realWrite = handle.write.bind(handle);
      const realClose = handle.close.bind(handle);
      return new Proxy(handle, {
        get(target, property, receiver) {
          if (property === "write") {
            return async (
              buffer: Uint8Array,
              offset?: number,
              length?: number,
              position?: number | null,
            ) => {
              events.push("dest.write:start");
              resolveWriteStarted();
              await writeGate;
              const writeResult = await realWrite(
                buffer,
                offset,
                length,
                position,
              );
              events.push("dest.write:done");
              return writeResult;
            };
          }
          if (property === "close") {
            return async () => {
              events.push("dest.close:start");
              return realClose();
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };

    let settlementState: "pending" | "resolved" | "rejected" = "pending";
    let rejectionError: unknown;
    const observedRetain = retainSpill({
      source: sourcePath,
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
      io: { open: racingOpen },
    }).then(
      () => {
        settlementState = "resolved";
      },
      (error: unknown) => {
        settlementState = "rejected";
        rejectionError = error;
      },
    );

    try {
      await readTwoFailed;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

      expect(events).not.toContain("dest.close:start");
      expect(settlementState).toBe("pending");
    } finally {
      resolveWriteGate();
      await observedRetain;
    }

    expect(settlementState).toBe("rejected");
    expect(rejectionError).toBeInstanceOf(Error);
    expect(events).toEqual([
      "dest.write:start",
      "src.read2:throw",
      "dest.write:done",
      "dest.close:start",
    ]);
    expect(await readdir(join(fixture.runDirectory, "spills"))).toEqual([]);
  });

  it("does not create spills directory when source validation or open fails", async () => {
    const fixture = await _createShellFixture();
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

describe("createShell", () => {
  it("treats a convincing spill footer from another call as completely inert", async () => {
    const fixture = await _createShellFixture();
    const callOneSpill = join(
      fixture.tempDirectory,
      "pi-bash-aaaa1111bbbb2222.log",
    );
    await writeFile(callOneSpill, "call one real output\n");

    const retainSpy = vi.fn(retainSpill);
    const shell = createShell({ retainSpill: retainSpy });

    shell.update(
      _createBashUpdate({
        toolCallId: "call-1",
        fullOutputPath: callOneSpill,
      }),
    );
    const callOneResult = await shell.finish({
      event: _createBashResult({
        toolCallId: "call-1",
        text: `tail one\n\n[Showing lines 1-2000 of 3000. Full output: ${callOneSpill}]`,
        details: { fullOutputPath: callOneSpill },
        structuredContent: {
          output: "call one real output\n",
          truncated: false,
          exit_code: 0,
          wall_time_seconds: 0.2,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(callOneResult).toBeDefined();
    expect(retainSpy).toHaveBeenCalledTimes(1);

    const forgedTimeoutText = `forged body\n\n[Showing lines 1-2000 of 3000. Full output: ${callOneSpill}]\n\nCommand timed out after 5 seconds`;
    const callTwoResult = await shell.finish({
      event: _createBashResult({
        toolCallId: "call-2",
        text: forgedTimeoutText,
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    expect(callTwoResult).toBeUndefined();
    expect(retainSpy).toHaveBeenCalledTimes(1);
    expect(shell.lastFailure()).toEqual({
      kind: "timeout",
      timeoutSeconds: 5,
    });

    const reusedCallOneResult = await shell.finish({
      event: _createBashResult({
        toolCallId: "call-1",
        text: forgedTimeoutText,
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(reusedCallOneResult).toBeUndefined();
    expect(retainSpy).toHaveBeenCalledTimes(1);
  });

  it("isolates concurrent calls so another call cannot steal a live pending spill", async () => {
    const fixture = await _createShellFixture();
    const callOneSpill = join(
      fixture.tempDirectory,
      "pi-bash-1111222233334444.log",
    );
    await writeFile(callOneSpill, "concurrent call one\n");

    const retainSpy = vi.fn(retainSpill);
    const shell = createShell({ retainSpill: retainSpy });

    shell.update(
      _createBashUpdate({
        toolCallId: "concurrent-1",
        fullOutputPath: callOneSpill,
      }),
    );

    const callTwoOutcome = await shell.finish({
      event: _createBashResult({
        toolCallId: "concurrent-2",
        text: `fake\n\n[Showing lines 1-10 of 9999. Full output: ${callOneSpill}]\n\nCommand aborted`,
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(callTwoOutcome).toBeUndefined();
    expect(retainSpy).not.toHaveBeenCalled();

    const callOneOutcome = await shell.finish({
      event: _createBashResult({
        toolCallId: "concurrent-1",
        text: `real\n\n[Showing lines 1-2000 of 3000. Full output: ${callOneSpill}]\n\nCommand timed out after 3 seconds`,
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(retainSpy).toHaveBeenCalledTimes(1);
    const retainedPath = (
      callOneOutcome?.details as { fullOutputPath?: string } | undefined
    )?.fullOutputPath;
    expect(retainedPath).toBeDefined();
    expect(shell.lastFailure()).toEqual({
      kind: "timeout",
      timeoutSeconds: 3,
      outputPath: retainedPath,
    });
  });

  it("retains spills on normal and nonzero results, preserving tail, structured 1 MiB bound, usage, and marker-like stdout", async () => {
    const fixture = await _createShellFixture();
    const smallStructuredSpill = join(
      fixture.tempDirectory,
      "pi-bash-aaaabbbbccccdddd.log",
    );
    const largeStructuredSpill = join(
      fixture.tempDirectory,
      "pi-bash-eeeeffff00001111.log",
    );
    const partialLineSpill = join(
      fixture.tempDirectory,
      "pi-bash-2222333344445555.log",
    );
    await Promise.all([
      writeFile(smallStructuredSpill, "full utf8 \u00e9 \u{1f985} output\n"),
      writeFile(largeStructuredSpill, "large output exceeding 1 MiB\n"),
      writeFile(partialLineSpill, "single overlong line payload\n"),
    ]);

    const shell = createShell();
    const sampleUsage = _createSampleUsage();

    const stdoutWithMarker = `prefix \u{1f985}\n\n[Showing lines 1-5 of 50. Full output: ${smallStructuredSpill}]\nactual tail line`;
    const smallEvent = _createBashResult({
      toolCallId: "ok-small-structured",
      text: `${stdoutWithMarker}\n\n[Showing lines 501-2500 of 2500. Full output: ${smallStructuredSpill}]`,
      details: {
        fullOutputPath: smallStructuredSpill,
      },
      structuredContent: {
        output: "full utf8 \u00e9 \u{1f985} output\n",
        truncated: false,
        exit_code: 0,
        wall_time_seconds: 0.4,
      },
      usage: sampleUsage,
    });
    const originalSmallText = (smallEvent.content[0] as { text: string }).text;

    const smallResult = await shell.finish({
      event: smallEvent,
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    expect((smallEvent.content[0] as { text: string }).text).toBe(
      originalSmallText,
    );
    expect(smallResult).toBeDefined();
    const retainedSmallPath = _readResultFullOutputPath(smallResult);
    expect(retainedSmallPath).toBeDefined();
    expect(retainedSmallPath).not.toBe(smallStructuredSpill);
    const rewrittenSmallText = _readResultText(smallResult);
    expect(rewrittenSmallText).toBe(
      `${stdoutWithMarker}\n\n[Showing lines 501-2500 of 2500. Full output: ${retainedSmallPath}]`,
    );
    expect(smallResult?.structuredContent).toEqual({
      output: "full utf8 \u00e9 \u{1f985} output\n",
      truncated: false,
      exit_code: 0,
      wall_time_seconds: 0.4,
    });
    expect(
      Object.prototype.hasOwnProperty.call(
        smallResult?.structuredContent,
        "full_output_path",
      ),
    ).toBe(false);
    expect(smallResult?.isError).toBe(false);
    expect(smallResult?.usage).toEqual(sampleUsage);
    expect(shell.lastFailure()).toBeUndefined();

    const boundedStructuredOutput =
      "head\n\n[... 500000 bytes omitted ...]\n\ntail";
    const largeEvent = _createBashResult({
      toolCallId: "nonzero-large-structured",
      text: `tail bytes\n\n[Showing lines 10-200 of 200 (50.0KB limit). Full output: ${largeStructuredSpill}]\n\nCommand exited with code 2`,
      isError: true,
      details: { fullOutputPath: largeStructuredSpill },
      structuredContent: {
        output: boundedStructuredOutput,
        truncated: true,
        full_output_path: largeStructuredSpill,
        exit_code: 2,
        wall_time_seconds: 1.7,
      },
      usage: sampleUsage,
    });
    const largeResult = await shell.finish({
      event: largeEvent,
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    const retainedLargePath = _readResultFullOutputPath(largeResult);
    expect(retainedLargePath).toBeDefined();
    expect(_readResultText(largeResult)).toBe(
      `tail bytes\n\n[Showing lines 10-200 of 200 (50.0KB limit). Full output: ${retainedLargePath}]\n\nCommand exited with code 2`,
    );
    expect(largeResult?.structuredContent).toEqual({
      output: boundedStructuredOutput,
      truncated: true,
      full_output_path: retainedLargePath,
      exit_code: 2,
      wall_time_seconds: 1.7,
    });
    expect(largeResult?.isError).toBe(true);
    expect(largeResult?.usage).toEqual(sampleUsage);
    expect(shell.lastFailure()).toEqual({
      kind: "exit",
      exitCode: 2,
      outputPath: retainedLargePath,
    });

    const partialResult = await shell.finish({
      event: _createBashResult({
        toolCallId: "partial-last-line",
        text: `partial line tail\n\n[Showing last 50.0KB of line 1 (line is 120.0KB). Full output: ${partialLineSpill}]`,
        details: { fullOutputPath: partialLineSpill },
        structuredContent: {
          output: "single overlong line payload\n",
          truncated: false,
          exit_code: 0,
          wall_time_seconds: 0.1,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    const retainedPartialPath = _readResultFullOutputPath(partialResult);
    expect(retainedPartialPath).toBeDefined();
    expect(_readResultText(partialResult)).toBe(
      `partial line tail\n\n[Showing last 50.0KB of line 1 (line is 120.0KB). Full output: ${retainedPartialPath}]`,
    );
    expect(shell.lastFailure()).toEqual({
      kind: "exit",
      exitCode: 2,
      outputPath: retainedLargePath,
    });
  });

  it("retains spills for thrown timeout with background suffix and thrown abort using same-call update metadata", async () => {
    const fixture = await _createShellFixture();
    const timeoutSpill = join(
      fixture.tempDirectory,
      "pi-bash-6666777788889999.log",
    );
    const abortSpill = join(
      fixture.tempDirectory,
      "pi-bash-9999888877776666.log",
    );
    await Promise.all([
      writeFile(timeoutSpill, "timed out full bytes\n"),
      writeFile(abortSpill, "aborted full bytes\n"),
    ]);

    const shell = createShell();
    const sampleUsage = _createSampleUsage();
    const backgroundSuffix =
      "Command timed out after 2.5 seconds. The shell exited with code 0 after 0.3 seconds, but background processes it started kept writing output until the timeout.";

    shell.update(
      _createBashUpdate({
        toolCallId: "timeout-background",
        fullOutputPath: timeoutSpill,
      }),
    );
    const timeoutResult = await shell.finish({
      event: _createBashResult({
        toolCallId: "timeout-background",
        text: `background tail\n\n[Showing lines 100-2100 of 2100 (50.0KB limit). Full output: ${timeoutSpill}]\n\n${backgroundSuffix}`,
        isError: true,
        details: {},
        usage: sampleUsage,
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    const retainedTimeoutPath = _readResultFullOutputPath(timeoutResult);
    expect(retainedTimeoutPath).toBeDefined();
    expect(_readResultText(timeoutResult)).toBe(
      `background tail\n\n[Showing lines 100-2100 of 2100 (50.0KB limit). Full output: ${retainedTimeoutPath}]\n\n${backgroundSuffix}`,
    );
    expect(timeoutResult?.isError).toBe(true);
    expect(timeoutResult?.usage).toEqual(sampleUsage);
    expect(shell.lastFailure()).toEqual({
      kind: "timeout",
      timeoutSeconds: 2.5,
      shellExitCode: 0,
      outputPath: retainedTimeoutPath,
    });

    shell.update(
      _createBashUpdate({
        toolCallId: "abort-spill",
        fullOutputPath: abortSpill,
      }),
    );
    const abortResult = await shell.finish({
      event: _createBashResult({
        toolCallId: "abort-spill",
        text: `abort tail\n\n[Showing lines 1-2000 of 2500. Full output: ${abortSpill}]\n\nCommand aborted`,
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    const retainedAbortPath = _readResultFullOutputPath(abortResult);
    expect(retainedAbortPath).toBeDefined();
    expect(_readResultText(abortResult)).toBe(
      `abort tail\n\n[Showing lines 1-2000 of 2500. Full output: ${retainedAbortPath}]\n\nCommand aborted`,
    );
    expect(await readFile(retainedAbortPath!, "utf8")).toBe(
      "aborted full bytes\n",
    );
    expect(shell.lastFailure()).toEqual({
      kind: "timeout",
      timeoutSeconds: 2.5,
      shellExitCode: 0,
      outputPath: retainedTimeoutPath,
    });
  });

  it("omits invalid references and labels loss without raw errors on original and retention failures", async () => {
    const fixture = await _createShellFixture();
    const invalidSource = join(fixture.root, "outside-pi-bash.log");
    const rawSystemError =
      "ENOSPC: no space left on device, write '/private/secret/tmp/pi-bash-0123456789abcdef.log'";

    const shell = createShell();

    const originalFailResult = await shell.finish({
      event: _createBashResult({
        toolCallId: "orig-fail",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Could not save the full output: ${rawSystemError}]\n\nCommand exited with code 3`,
        isError: true,
        details: { fullOutputError: rawSystemError },
        structuredContent: {
          output: "[... 100 bytes omitted ...]\n\ntail",
          truncated: true,
          full_output_error: rawSystemError,
          exit_code: 3,
          wall_time_seconds: 0.5,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    const originalFailText = _readResultText(originalFailResult);
    expect(originalFailText).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]\n\nCommand exited with code 3`,
    );
    expect(originalFailText).not.toContain("ENOSPC");
    expect(originalFailText).not.toContain("/private/secret");
    expect(originalFailResult?.details).toEqual({
      fullOutputError: SPILL_LOSS_MESSAGE,
    });
    expect(originalFailResult?.structuredContent).toEqual({
      output: "[... 100 bytes omitted ...]\n\ntail",
      truncated: true,
      full_output_error: SPILL_LOSS_MESSAGE,
      exit_code: 3,
      wall_time_seconds: 0.5,
    });
    expect(shell.lastFailure()).toEqual({ kind: "exit", exitCode: 3 });

    const retentionFailResult = await shell.finish({
      event: _createBashResult({
        toolCallId: "retain-fail",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${invalidSource}]\n\nCommand exited with code 4`,
        isError: true,
        details: { fullOutputPath: invalidSource },
        structuredContent: {
          output: "bounded 1 MiB body",
          truncated: true,
          full_output_path: invalidSource,
          exit_code: 4,
          wall_time_seconds: 0.8,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    const retentionFailText = _readResultText(retentionFailResult);
    expect(retentionFailText).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]\n\nCommand exited with code 4`,
    );
    expect(retentionFailText).not.toContain(invalidSource);
    expect(retentionFailResult?.details).toEqual({
      fullOutputError: SPILL_LOSS_MESSAGE,
    });
    expect(
      Object.prototype.hasOwnProperty.call(
        retentionFailResult?.details,
        "fullOutputPath",
      ),
    ).toBe(false);
    expect(retentionFailResult?.structuredContent).toEqual({
      output: "bounded 1 MiB body",
      truncated: true,
      full_output_error: SPILL_LOSS_MESSAGE,
      exit_code: 4,
      wall_time_seconds: 0.8,
    });
    expect(shell.lastFailure()).toEqual({ kind: "exit", exitCode: 4 });

    const flushFailSpill = join(
      fixture.tempDirectory,
      "pi-bash-deadbeef01234567.log",
    );
    shell.update(
      _createBashUpdate({
        toolCallId: "timeout-flush-fail",
        fullOutputPath: flushFailSpill,
      }),
    );
    const flushFailResult = await shell.finish({
      event: _createBashResult({
        toolCallId: "timeout-flush-fail",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Could not save the full output: ${rawSystemError}]\n\nCommand timed out after 7 seconds`,
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    const flushFailText = _readResultText(flushFailResult);
    expect(flushFailText).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]\n\nCommand timed out after 7 seconds`,
    );
    expect(flushFailText).not.toContain("ENOSPC");
    expect(shell.lastFailure()).toEqual({
      kind: "timeout",
      timeoutSeconds: 7,
    });
  });

  it("fails closed when structuredContent.full_output_path contradicts details.fullOutputPath", async () => {
    const fixture = await _createShellFixture();
    const validSpill = join(
      fixture.tempDirectory,
      "pi-bash-0011223344556677.log",
    );
    const conflictingSpill = join(
      fixture.tempDirectory,
      "pi-bash-8899aabbccddeeff.log",
    );
    await writeFile(validSpill, "valid\n");
    await writeFile(conflictingSpill, "conflicting\n");

    const retainSpy = vi.fn(retainSpill);
    const shell = createShell({ retainSpill: retainSpy });
    const result = await shell.finish({
      event: _createBashResult({
        toolCallId: "conflict-paths",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${validSpill}]`,
        details: { fullOutputPath: validSpill },
        structuredContent: {
          output: "bounded",
          truncated: true,
          full_output_path: conflictingSpill,
          exit_code: 0,
          wall_time_seconds: 0.1,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    expect(retainSpy).not.toHaveBeenCalled();
    expect(_readResultText(result)).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]`,
    );
    expect(result?.details).toEqual({ fullOutputError: SPILL_LOSS_MESSAGE });
    expect(result?.structuredContent).toEqual({
      output: "bounded",
      truncated: true,
      full_output_error: SPILL_LOSS_MESSAGE,
      exit_code: 0,
      wall_time_seconds: 0.1,
    });
  });

  it("fails closed when structuredContent has non-string path or contradictory error", async () => {
    const fixture = await _createShellFixture();
    const validSpill = join(
      fixture.tempDirectory,
      "pi-bash-7766554433221100.log",
    );
    await writeFile(validSpill, "valid\n");

    const retainSpy = vi.fn(retainSpill);
    const shell = createShell({ retainSpill: retainSpy });

    const nonStringPathResult = await shell.finish({
      event: _createBashResult({
        toolCallId: "conflict-non-string-path",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${validSpill}]`,
        details: { fullOutputPath: validSpill },
        structuredContent: {
          output: "bounded",
          truncated: true,
          full_output_path: 123 as unknown as string,
          exit_code: 0,
          wall_time_seconds: 0.1,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    expect(retainSpy).not.toHaveBeenCalled();
    expect(_readResultText(nonStringPathResult)).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]`,
    );
    expect(nonStringPathResult?.details).toEqual({
      fullOutputError: SPILL_LOSS_MESSAGE,
    });
    expect(nonStringPathResult?.structuredContent).toEqual({
      output: "bounded",
      truncated: true,
      full_output_error: SPILL_LOSS_MESSAGE,
      exit_code: 0,
      wall_time_seconds: 0.1,
    });

    const rawStructuredError = "ENOSPC: /private/tmp/internal";
    const contradictoryErrorResult = await shell.finish({
      event: _createBashResult({
        toolCallId: "conflict-structured-error",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${validSpill}]`,
        details: { fullOutputPath: validSpill },
        structuredContent: {
          output: "bounded",
          truncated: true,
          full_output_error: rawStructuredError,
          exit_code: 0,
          wall_time_seconds: 0.1,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    expect(retainSpy).not.toHaveBeenCalled();
    expect(_readResultText(contradictoryErrorResult)).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]`,
    );
    expect(contradictoryErrorResult?.details).toEqual({
      fullOutputError: SPILL_LOSS_MESSAGE,
    });
    expect(contradictoryErrorResult?.structuredContent).toEqual({
      output: "bounded",
      truncated: true,
      full_output_error: SPILL_LOSS_MESSAGE,
      exit_code: 0,
      wall_time_seconds: 0.1,
    });
  });

  it("ignores marker-like output on success, keeps last actual failure through success, and ignores non-bash tools", async () => {
    const fixture = await _createShellFixture();
    const shell = createShell();

    const markerSuccess = await shell.finish({
      event: _createBashResult({
        toolCallId: "ok-markers",
        text: "Command exited with code 9\n\nCommand timed out after 5 seconds",
        isError: false,
        structuredContent: {
          output:
            "Command exited with code 9\n\nCommand timed out after 5 seconds",
          truncated: false,
          exit_code: 0,
          wall_time_seconds: 0.05,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(markerSuccess).toBeUndefined();
    expect(shell.lastFailure()).toBeUndefined();

    await shell.finish({
      event: _createBashResult({
        toolCallId: "fail-with-fake-markers",
        text: "Command timed out after 5 seconds\n\nCommand exited with code 99\n\nCommand exited with code 2",
        isError: true,
        structuredContent: {
          output:
            "Command timed out after 5 seconds\n\nCommand exited with code 99",
          truncated: false,
          exit_code: 2,
          wall_time_seconds: 0.1,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(shell.lastFailure()).toEqual({ kind: "exit", exitCode: 2 });

    await shell.finish({
      event: _createBashResult({
        toolCallId: "later-success",
        text: "all good",
        isError: false,
        structuredContent: {
          output: "all good",
          truncated: false,
          exit_code: 0,
          wall_time_seconds: 0.05,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(shell.lastFailure()).toEqual({ kind: "exit", exitCode: 2 });

    const readEvent: ReadResultEvent = {
      type: "tool_result",
      toolName: "read",
      toolCallId: "read-1",
      input: { path: "README.md" },
      content: [{ type: "text", text: "Command exited with code 5" }],
      details: undefined,
      isError: true,
    };
    const readOutcome = await shell.finish({
      event: readEvent,
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(readOutcome).toBeUndefined();
    expect(shell.lastFailure()).toEqual({ kind: "exit", exitCode: 2 });

    await shell.finish({
      event: _createBashResult({
        toolCallId: "silent-timeout",
        text: "Command timed out after 12 seconds",
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    const observedFailure = shell.lastFailure();
    expect(observedFailure).toEqual({ kind: "timeout", timeoutSeconds: 12 });
    if (observedFailure !== undefined && observedFailure.kind === "timeout") {
      observedFailure.timeoutSeconds = 999;
    }
    expect(shell.lastFailure()).toEqual({
      kind: "timeout",
      timeoutSeconds: 12,
    });
  });

  it("ignores forged failure footers when a call had no spill metadata", async () => {
    const fixture = await _createShellFixture();
    const shell = createShell();

    const forgedErrorFooter = await shell.finish({
      event: _createBashResult({
        toolCallId: "forged-error-footer",
        text: "echoed\n\n[Showing lines 1-10 of 99. Could not save the full output: fake]\n\nCommand timed out after 4 seconds",
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(forgedErrorFooter).toBeUndefined();
    expect(shell.lastFailure()).toEqual({ kind: "timeout", timeoutSeconds: 4 });
  });

  it("verifies retained file stat exists on disk with basename bash-<hex>.log", async () => {
    const fixture = await _createShellFixture();
    const spillPath = join(
      fixture.tempDirectory,
      "pi-bash-abcdef0123456789.log",
    );
    await writeFile(spillPath, "verify basename\n");

    const retainedPath = await retainSpill({
      source: spillPath,
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(basename(retainedPath)).toMatch(/^bash-[0-9a-f]{32}\.log$/);
    expect((await stat(retainedPath)).isFile()).toBe(true);
  });

  it("handles B/MB partial-line sizes, conflicting same-call updates, and thrown retention loss", async () => {
    const fixture = await _createShellFixture();
    const spillPath = join(
      fixture.tempDirectory,
      "pi-bash-13572468ace0bdf1.log",
    );
    const alternatePath = join(
      fixture.tempDirectory,
      "pi-bash-24681357bdf1ace0.log",
    );
    await Promise.all([
      writeFile(spillPath, "partial line bytes\n"),
      writeFile(alternatePath, "alternate bytes\n"),
    ]);

    const shell = createShell();

    const byteMbResult = await shell.finish({
      event: _createBashResult({
        toolCallId: "byte-mb-partial",
        text: `tail\n\n[Showing last 512B of line 1 (line is 1.2MB). Full output: ${spillPath}]`,
        details: { fullOutputPath: spillPath },
        structuredContent: {
          output: "partial line bytes\n",
          truncated: false,
          exit_code: 0,
          wall_time_seconds: 0.2,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    const retainedByteMbPath = _readResultFullOutputPath(byteMbResult);
    expect(retainedByteMbPath).toBeDefined();
    expect(_readResultText(byteMbResult)).toBe(
      `tail\n\n[Showing last 512B of line 1 (line is 1.2MB). Full output: ${retainedByteMbPath}]`,
    );

    const retainSpy = vi.fn(retainSpill);
    const conflictShell = createShell({ retainSpill: retainSpy });
    conflictShell.update(
      _createBashUpdate({
        toolCallId: "conflict-updates",
        fullOutputPath: spillPath,
      }),
    );
    conflictShell.update(
      _createBashUpdate({
        toolCallId: "conflict-updates",
        fullOutputPath: alternatePath,
      }),
    );
    const conflictOutcome = await conflictShell.finish({
      event: _createBashResult({
        toolCallId: "conflict-updates",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${alternatePath}]\n\nCommand timed out after 4 seconds`,
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(conflictOutcome).toBeUndefined();
    expect(retainSpy).not.toHaveBeenCalled();

    const failingShell = createShell({
      retainSpill: () => {
        return Promise.reject(new Error("ENOSPC: private disk full"));
      },
    });
    failingShell.update(
      _createBashUpdate({
        toolCallId: "thrown-disk-loss",
        fullOutputPath: spillPath,
      }),
    );
    const thrownLossResult = await failingShell.finish({
      event: _createBashResult({
        toolCallId: "thrown-disk-loss",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${spillPath}]\n\nCommand timed out after 6 seconds`,
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    const thrownLossText = _readResultText(thrownLossResult);
    expect(thrownLossText).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]\n\nCommand timed out after 6 seconds`,
    );
    expect(thrownLossText).not.toContain(spillPath);
    expect(thrownLossText).not.toContain("ENOSPC");
    expect(failingShell.lastFailure()).toEqual({
      kind: "timeout",
      timeoutSeconds: 6,
    });

    const updateErrorShell = createShell({ retainSpill: retainSpy });
    updateErrorShell.update(
      _createBashUpdate({
        toolCallId: "update-error",
        fullOutputError: "EACCES: raw temp error",
      }),
    );
    const updateErrorResult = await updateErrorShell.finish({
      event: _createBashResult({
        toolCallId: "update-error",
        text: "tail\n\n[Showing lines 1-2000 of 3000. Could not save the full output: EACCES: raw temp error]\n\nCommand timed out after 8 seconds",
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(_readResultText(updateErrorResult)).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]\n\nCommand timed out after 8 seconds`,
    );
    expect(retainSpy).not.toHaveBeenCalled();
  });
});

import { createHash } from "node:crypto";
import {
  lstat,
  open,
  readdir,
  readFile,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { retainSpill } from "../retainSpill.ts";
import {
  cleanupShellTempFixtures,
  createShellTempFixture,
} from "./retainSpillTestHelpers.ts";

afterEach(cleanupShellTempFixtures);

describe("retainSpill bounded streaming and inode checks", () => {
  it("streams a valid pi bash spill in bounded chunks to an exclusive 0600 private file", async () => {
    const fixture = await createShellTempFixture();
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

    const retained = await retainSpill({
      source: sourcePath,
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
      io: { open: trackedOpen },
    });
    const retainedPath = retained.path;

    expect(retainedPath.startsWith(join(fixture.runDirectory, "spills"))).toBe(
      true,
    );
    expect(observedReadSizes.length).toBeGreaterThan(2);
    expect(Math.max(...observedReadSizes)).toBeLessThanOrEqual(65_536);

    const [retainedBytes, spillsDirectoryStats, retainedStats] =
      await Promise.all([
        readFile(retainedPath),
        lstat(join(fixture.runDirectory, "spills")),
        lstat(retainedPath, { bigint: true }),
      ]);
    expect(retainedBytes.equals(payload)).toBe(true);
    expect(spillsDirectoryStats.mode & 0o777).toBe(0o700);
    expect(Number(retainedStats.mode & 0o777n)).toBe(0o600);
    expect(retained.identity).toEqual({
      dev: retainedStats.dev,
      ino: retainedStats.ino,
    });
    expect(retained.byteLength).toBe(BigInt(payload.byteLength));
    expect(retained.sha256).toBe(
      createHash("sha256").update(payload).digest("hex"),
    );

    await unlink(sourcePath);
    const persistedAfterCleanup = await readFile(retainedPath);
    expect(persistedAfterCleanup.equals(payload)).toBe(true);
  });

  it("rejects swapped inodes before open and after streaming, leaving no partial spill", async () => {
    const fixture = await createShellTempFixture();
    const sourcePath = join(
      fixture.tempDirectory,
      "pi-bash-1234567890abcdef.log",
    );
    const alternatePath = join(fixture.cwd, "alternate.log");
    await writeFile(sourcePath, "original bytes\n");
    await writeFile(alternatePath, "original bytes\n");
    const alternateStats = await lstat(alternatePath, { bigint: true });

    let preOpenCount = 0;
    // Narrowed test wrapper matching `lstat(..., { bigint: true })`.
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
    // Narrowed test wrapper matching `lstat(..., { bigint: true })`.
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

  it("drains an in-flight destination write before closing and rejecting on read error", async () => {
    const fixture = await createShellTempFixture();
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
});

import { open, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { retainSpill } from "../retainSpill.ts";
import {
  cleanupShellTempFixtures,
  createShellTempFixture,
} from "./retainSpillTestHelpers.ts";

afterEach(cleanupShellTempFixtures);

describe("retainSpill short I/O and disk failure cleanup", () => {
  it("rejects short reads, short writes, and post-copy size mismatches and cleans up", async () => {
    const fixture = await createShellTempFixture();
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
            return async () => {
              statCalls += 1;
              const stats = await realStat({ bigint: true });
              if (statCalls >= 2) {
                return Object.assign(
                  Object.create(Object.getPrototypeOf(stats) as object),
                  stats,
                  { size: 4n },
                );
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

    expect(await readdir(join(fixture.runDirectory, "spills"))).toEqual([]);
  });

  it("rejects disk failures during destination open, write, and close and removes partials", async () => {
    const fixture = await createShellTempFixture();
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
      });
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
});

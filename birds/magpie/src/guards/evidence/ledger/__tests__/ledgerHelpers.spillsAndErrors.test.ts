import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../../checkpoint/capture.ts";
import { createWorkspace } from "../../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import type { CheckResult } from "../../recordsHelpers/recordsHelpers.ts";
import { isFresh, openLedger, readEvidence } from "../ledgerHelpers.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  declareChecks,
  makeOrdinaryResult,
} from "./ledgerTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("evidence ledger spill integrity and writer error handling", () => {
  it("validates retained spill integrity, rejects missing or unsafe spills, and blocks lost spills from certification", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const selection = declareChecks([{ id: "unit", command: "pnpm test" }]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);

    const spillsDir = join(checkpoint.directory, "spills");
    await mkdir(spillsDir, { mode: 0o700 });
    const spillRelative = "spills/bash-0123456789abcdef0123456789abcdef.log";
    const spillAbsolute = join(checkpoint.directory, spillRelative);
    const spillOriginalBytes = Buffer.from("full test log\n", "utf8");
    await writeFile(spillAbsolute, spillOriginalBytes, { mode: 0o600 });
    await chmod(spillAbsolute, 0o600);
    const spillStats = await lstat(spillAbsolute, { bigint: true });
    const retainedSpill: CheckResult["spill"] = {
      status: "retained",
      path: spillRelative,
      identity: {
        dev: spillStats.dev.toString(10),
        ino: spillStats.ino.toString(10),
      },
      byteLength: spillOriginalBytes.byteLength,
      sha256: createHash("sha256").update(spillOriginalBytes).digest("hex"),
    };

    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest,
        exitCode: 1,
        truncated: true,
        spill: retainedSpill,
      }),
    );
    await ledger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest,
        exitCode: 0,
        truncated: true,
        spill: retainedSpill,
      }),
    );
    await ledger.finish({
      verdict: "verified",
      reason: "All checks passed with retained spill.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: digest,
      endedAt: RUN_ENDED_AT,
    });
    expect(await isFresh(ledger.ref)).toBe(false);
    expect(ledger.acceptPublication()).toBe(true);
    expect(await isFresh(ledger.ref)).toBe(true);

    // Loose permissions on spill file or spills directory reject reading.
    await chmod(spillAbsolute, 0o644);
    await expect(readEvidence(ledger.ref)).rejects.toThrow();
    await chmod(spillAbsolute, 0o600);
    expect(await isFresh(ledger.ref)).toBe(true);

    // Same-length in-place edit on same inode fails streaming SHA-256 check.
    const sameLenHandle = await open(spillAbsolute, "r+");
    try {
      const forged = Buffer.from("FAKE test log\n", "utf8");
      await sameLenHandle.write(forged, 0, forged.byteLength, 0);
    } finally {
      await sameLenHandle.close();
    }
    await expect(readEvidence(ledger.ref)).rejects.toThrow(/SHA-256|digest/i);
    expect(await isFresh(ledger.ref)).toBe(false);

    // Different-length in-place truncation fails byte-length check.
    const truncHandle = await open(spillAbsolute, "r+");
    try {
      await truncHandle.truncate(4);
    } finally {
      await truncHandle.close();
    }
    await expect(readEvidence(ledger.ref)).rejects.toThrow(/byte count/i);
    expect(await isFresh(ledger.ref)).toBe(false);

    // Restore original bytes on the original inode -> fresh again.
    const restoreSpillHandle = await open(spillAbsolute, "r+");
    try {
      await restoreSpillHandle.truncate(0);
      await restoreSpillHandle.write(
        spillOriginalBytes,
        0,
        spillOriginalBytes.byteLength,
        0,
      );
    } finally {
      await restoreSpillHandle.close();
    }
    expect(await isFresh(ledger.ref)).toBe(true);

    // Same-path replacement with byte-identical copy on a new inode fails.
    const replacementSpill = join(spillsDir, "replacement.log");
    await writeFile(replacementSpill, spillOriginalBytes, { mode: 0o600 });
    await chmod(replacementSpill, 0o600);
    await rename(replacementSpill, spillAbsolute);
    await expect(readEvidence(ledger.ref)).rejects.toThrow(/identity/i);
    expect(await isFresh(ledger.ref)).toBe(false);

    // Deleting retained spill invalidates evidence immediately.
    await unlink(spillAbsolute);
    await expect(readEvidence(ledger.ref)).rejects.toThrow();
    expect(await isFresh(ledger.ref)).toBe(false);

    // A zero exit with lost spill cannot produce a verified End.
    const lostFixture = await createCheckpointTempFixture();
    await writeFile(join(lostFixture.cwd, "app.txt"), "v1\n", "utf8");
    const lostWorkspace = await createWorkspace({
      cwd: lostFixture.cwd,
      packageDir: lostFixture.packageDir,
    });
    const lostCheckpoint = await capture(lostWorkspace);
    const lostDigest = await lostCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const lostLedger = await openLedger({
      selection,
      workspace: lostWorkspace,
      checkpoint: lostCheckpoint,
      startedAt: RUN_STARTED_AT,
    });
    await lostLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: lostDigest,
        exitCode: 0,
      }),
    );
    await lostLedger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: lostDigest,
        exitCode: 0,
        truncated: true,
        spill: { status: "lost" },
      }),
    );
    await expect(
      lostLedger.finish({
        verdict: "verified",
        reason: "cannot verify lost spill",
        finalAttempt: 1,
        repairs: 0,
        finalDigest: lostDigest,
        endedAt: RUN_ENDED_AT,
      }),
    ).rejects.toThrow();
    expect(await isFresh(lostLedger.ref)).toBe(false);
    await lostLedger.close();
  });

  it("poisons the writer and closes handles cleanly on write/sync errors and idempotent close", async () => {
    const selection = declareChecks([{ id: "unit", command: "pnpm test" }]);

    const wrapHandle = (
      handle: FileHandle,
      overrides: Readonly<{
        failWriteOnCall?: number;
        failSyncOnCall?: number;
        onClose: () => void;
      }>,
    ): FileHandle => {
      let writeCalls = 0;
      let syncCalls = 0;
      const originalWrite = handle.write.bind(handle);
      const originalSync = handle.sync.bind(handle);
      const originalClose = handle.close.bind(handle);
      return new Proxy(handle, {
        get(target, property) {
          if (property === "write") {
            return (...args: Parameters<FileHandle["write"]>) => {
              writeCalls += 1;
              if (writeCalls === overrides.failWriteOnCall) {
                return Promise.reject(
                  new Error("Injected disk write failure."),
                );
              }
              return originalWrite(...args);
            };
          }
          if (property === "sync") {
            return () => {
              syncCalls += 1;
              if (syncCalls === overrides.failSyncOnCall) {
                return Promise.reject(new Error("Injected fsync failure."));
              }
              return originalSync();
            };
          }
          if (property === "close") {
            return () => {
              overrides.onClose();
              return originalClose();
            };
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };

    // 1. Sync failure during openLedger closes the handle and rejects.
    const openFailFixture = await createCheckpointTempFixture();
    await writeFile(join(openFailFixture.cwd, "a.txt"), "a\n", "utf8");
    const openFailWorkspace = await createWorkspace({
      cwd: openFailFixture.cwd,
      packageDir: openFailFixture.packageDir,
    });
    const openFailCheckpoint = await capture(openFailWorkspace);
    const openFailCloseSpy = vi.fn();
    await expect(
      openLedger({
        selection,
        workspace: openFailWorkspace,
        checkpoint: openFailCheckpoint,
        startedAt: RUN_STARTED_AT,
        io: {
          open: async (filePath, flags, mode) => {
            const handle = await open(filePath, flags, mode);
            return String(filePath).endsWith("ledger.jsonl")
              ? wrapHandle(handle, {
                  failSyncOnCall: 1,
                  onClose: openFailCloseSpy,
                })
              : handle;
          },
        },
      }),
    ).rejects.toThrow(/fsync/i);
    expect(openFailCloseSpy).toHaveBeenCalledTimes(1);

    // 2. Write failure poisons writer, closes handle, keeps prior bytes.
    const appendFailFixture = await createCheckpointTempFixture();
    await writeFile(join(appendFailFixture.cwd, "a.txt"), "a\n", "utf8");
    const appendFailWorkspace = await createWorkspace({
      cwd: appendFailFixture.cwd,
      packageDir: appendFailFixture.packageDir,
    });
    const appendFailCheckpoint = await capture(appendFailWorkspace);
    const appendDigest = await appendFailCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const appendCloseSpy = vi.fn();
    const appendLedger = await openLedger({
      selection,
      workspace: appendFailWorkspace,
      checkpoint: appendFailCheckpoint,
      startedAt: RUN_STARTED_AT,
      io: {
        open: async (filePath, flags, mode) => {
          const handle = await open(filePath, flags, mode);
          return String(filePath).endsWith("ledger.jsonl")
            ? wrapHandle(handle, {
                failWriteOnCall: 2,
                onClose: appendCloseSpy,
              })
            : handle;
        },
      },
    });
    const runBytes = await readFile(appendLedger.path);
    await expect(
      appendLedger.append(
        makeOrdinaryResult({
          phase: "baseline",
          attempt: 0,
          id: "unit",
          digest: appendDigest,
          exitCode: 0,
        }),
      ),
    ).rejects.toThrow(/write failure/i);
    expect(appendCloseSpy).toHaveBeenCalledTimes(1);
    expect(await readFile(appendLedger.path)).toEqual(runBytes);
    await expect(
      appendLedger.finish({
        verdict: "unverified",
        reason: "poisoned",
        finalAttempt: 0,
        repairs: 0,
        finalDigest: "unknown",
        endedAt: RUN_ENDED_AT,
      }),
    ).rejects.toThrow();
    // Repeated close is idempotent and does not double-close the handle.
    await appendLedger.close();
    await appendLedger.close();
    expect(appendCloseSpy).toHaveBeenCalledTimes(1);
  });
});

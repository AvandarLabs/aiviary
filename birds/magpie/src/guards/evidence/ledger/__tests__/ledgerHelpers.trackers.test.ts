import {
  chmod,
  lstat,
  open,
  readFile,
  rename,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../../checkpoint/capture.ts";
import { createWorkspace } from "../../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { encodeLedgerRecordLine } from "../../recordsHelpers/recordsHelpers.ts";
import {
  isFresh,
  openLedger,
  readEvidence,
  type EvidenceRef,
} from "../ledgerHelpers.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  declareChecks,
  makeOrdinaryResult,
  writeCraftedLedger,
} from "./ledgerTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("evidence ledger tracker pinning and concurrency", () => {
  it("pins checkpoint.tree trackers across cloned refs, failed opens, re-statted replacements, and concurrent writes", async () => {
    const selection = declareChecks([{ id: "unit", command: "pnpm test" }]);

    // 1. Pre-existing ledger.jsonl on a fresh checkpoint fails O_EXCL safely.
    const preexistingFixture = await createCheckpointTempFixture();
    await writeFile(join(preexistingFixture.cwd, "a.txt"), "a\n", "utf8");
    const preexistingWorkspace = await createWorkspace({
      cwd: preexistingFixture.cwd,
      packageDir: preexistingFixture.packageDir,
    });
    const preexistingCheckpoint = await capture(preexistingWorkspace);
    const preexistingPath = join(
      preexistingCheckpoint.directory,
      "ledger.jsonl",
    );
    await writeFile(preexistingPath, "existing\n", { mode: 0o600 });
    await chmod(preexistingPath, 0o600);
    await expect(
      openLedger({
        selection,
        workspace: preexistingWorkspace,
        checkpoint: preexistingCheckpoint,
        startedAt: RUN_STARTED_AT,
      }),
    ).rejects.toThrow();
    expect(await readFile(preexistingPath, "utf8")).toBe("existing\n");

    // 2. Re-statted replaced inode and second open on same checkpoint fail.
    const pinFixture = await createCheckpointTempFixture();
    await writeFile(join(pinFixture.cwd, "a.txt"), "a\n", "utf8");
    const pinWorkspace = await createWorkspace({
      cwd: pinFixture.cwd,
      packageDir: pinFixture.packageDir,
    });
    const pinCheckpoint = await capture(pinWorkspace);
    const pinDigest = await pinCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const pinLedger = await openLedger({
      selection,
      workspace: pinWorkspace,
      checkpoint: pinCheckpoint,
      startedAt: RUN_STARTED_AT,
    });
    await pinLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: pinDigest,
        exitCode: 0,
      }),
    );
    await pinLedger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: pinDigest,
        exitCode: 0,
      }),
    );
    await pinLedger.finish({
      verdict: "verified",
      reason: "ok",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: pinDigest,
      endedAt: RUN_ENDED_AT,
    });

    const originalBytes = await readFile(pinLedger.path);
    const replacedPath = join(pinCheckpoint.directory, "replaced.jsonl");
    await writeFile(replacedPath, originalBytes, { mode: 0o600 });
    await chmod(replacedPath, 0o600);
    await rename(replacedPath, pinLedger.path);
    const replacedStats = await lstat(pinLedger.path, { bigint: true });
    const restattedRef: EvidenceRef = Object.freeze({
      selection,
      workspace: pinWorkspace,
      checkpoint: pinCheckpoint,
      startedAt: RUN_STARTED_AT,
      ledgerIdentity: Object.freeze({
        dev: replacedStats.dev,
        ino: replacedStats.ino,
      }),
    });
    await expect(readEvidence(restattedRef)).rejects.toThrow(/identity/i);
    expect(await isFresh(restattedRef)).toBe(false);

    // Unlinking ledger.jsonl cannot reopen a second ledger on the same tree.
    await unlink(pinLedger.path);
    await expect(
      openLedger({
        selection,
        workspace: pinWorkspace,
        checkpoint: pinCheckpoint,
        startedAt: RUN_STARTED_AT,
      }),
    ).rejects.toThrow(/already opened/i);

    // 3. Failed openLedger poisons checkpoint.tree for crafted or cloned reads.
    const poisonOpenFixture = await createCheckpointTempFixture();
    await writeFile(join(poisonOpenFixture.cwd, "a.txt"), "a\n", "utf8");
    const poisonOpenWorkspace = await createWorkspace({
      cwd: poisonOpenFixture.cwd,
      packageDir: poisonOpenFixture.packageDir,
    });
    const poisonOpenCheckpoint = await capture(poisonOpenWorkspace);
    const poisonDigest = await poisonOpenCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    await expect(
      openLedger({
        selection,
        workspace: poisonOpenWorkspace,
        checkpoint: poisonOpenCheckpoint,
        startedAt: RUN_STARTED_AT,
        io: {
          open: async (filePath, flags, mode) => {
            const handle = await open(filePath, flags, mode);
            if (!String(filePath).endsWith("ledger.jsonl")) {
              return handle;
            }
            return new Proxy(handle, {
              get(target, property) {
                if (property === "sync") {
                  return () => {
                    return Promise.reject(
                      new Error("Injected open sync fail."),
                    );
                  };
                }
                const value: unknown = Reflect.get(target, property, target);
                return typeof value === "function" ? value.bind(target) : value;
              },
            });
          },
        },
      }),
    ).rejects.toThrow(/open sync fail/i);
    const craftedOnPoisoned = await writeCraftedLedger({
      selection,
      workspace: poisonOpenWorkspace,
      checkpoint: poisonOpenCheckpoint,
      content: Buffer.concat([
        encodeLedgerRecordLine({
          version: 1,
          type: "run",
          runId: poisonOpenCheckpoint.tree.runId,
          cwd: poisonOpenWorkspace.cwd,
          cwdIdentity: {
            dev: poisonOpenWorkspace.cwdIdentity.dev.toString(10),
            ino: poisonOpenWorkspace.cwdIdentity.ino.toString(10),
          },
          sourceMode: poisonOpenCheckpoint.tree.sourceMode,
          omissions: { ...poisonOpenCheckpoint.tree.omissions },
          manifest: "manifest.json",
          manifestIdentity: {
            dev: poisonOpenCheckpoint.tree.manifestIdentity.dev.toString(10),
            ino: poisonOpenCheckpoint.tree.manifestIdentity.ino.toString(10),
          },
          manifestSha256: poisonOpenCheckpoint.tree.manifestSha256,
          checks: selection.checks.map((check) => {
            return { id: check.id, command: check.command };
          }),
          declarationDigest: selection.declarationDigest,
          startedAt: RUN_STARTED_AT,
        }),
        encodeLedgerRecordLine({
          version: 1,
          type: "result",
          ...makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "unit",
            digest: poisonDigest,
            exitCode: 0,
          }),
        }),
        encodeLedgerRecordLine({
          version: 1,
          type: "result",
          ...makeOrdinaryResult({
            phase: "completion",
            attempt: 1,
            id: "unit",
            digest: poisonDigest,
            exitCode: 0,
          }),
        }),
        encodeLedgerRecordLine({
          version: 1,
          type: "end",
          verdict: "verified",
          reason: "crafted after failed open",
          finalAttempt: 1,
          repairs: 0,
          finalDigest: poisonDigest,
          endedAt: RUN_ENDED_AT,
        }),
      ]),
    });
    await expect(readEvidence(craftedOnPoisoned)).rejects.toThrow(
      /poisoned|identity/i,
    );
    expect(await isFresh(craftedOnPoisoned)).toBe(false);

    // 4. Concurrent write awaits in-flight syscall before closing handle once.
    const raceFixture = await createCheckpointTempFixture();
    await writeFile(join(raceFixture.cwd, "a.txt"), "a\n", "utf8");
    const raceWorkspace = await createWorkspace({
      cwd: raceFixture.cwd,
      packageDir: raceFixture.packageDir,
    });
    const raceCheckpoint = await capture(raceWorkspace);
    const raceDigest = await raceCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const events: string[] = [];
    let releaseWrite: (() => void) | undefined;
    const writeBlocked = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    let writeStarted: (() => void) | undefined;
    const writeHasStarted = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    let writeCount = 0;
    const raceLedger = await openLedger({
      selection,
      workspace: raceWorkspace,
      checkpoint: raceCheckpoint,
      startedAt: RUN_STARTED_AT,
      io: {
        open: async (filePath, flags, mode) => {
          const handle = await open(filePath, flags, mode);
          if (!String(filePath).endsWith("ledger.jsonl")) {
            return handle;
          }
          const originalWrite = handle.write.bind(handle);
          const originalClose = handle.close.bind(handle);
          return new Proxy(handle, {
            get(target, property) {
              if (property === "write") {
                return async (...args: Parameters<FileHandle["write"]>) => {
                  writeCount += 1;
                  if (writeCount === 2) {
                    writeStarted?.();
                    await writeBlocked;
                  }
                  const result = await originalWrite(...args);
                  if (writeCount === 2) {
                    events.push("write-done");
                  }
                  return result;
                };
              }
              if (property === "close") {
                return () => {
                  events.push("close");
                  return originalClose();
                };
              }
              const value: unknown = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      },
    });
    const firstAppend = raceLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: raceDigest,
        exitCode: 0,
      }),
    );
    await writeHasStarted;
    const secondAppend = raceLedger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: raceDigest,
        exitCode: 0,
      }),
    );
    // Give secondAppend a tick to enter _runExclusiveWrite before releasing.
    await Promise.resolve();
    expect(events).toEqual([]);
    releaseWrite?.();
    await expect(firstAppend).rejects.toThrow();
    await expect(secondAppend).rejects.toThrow();
    expect(events).toEqual(["write-done", "close"]);
  });
});

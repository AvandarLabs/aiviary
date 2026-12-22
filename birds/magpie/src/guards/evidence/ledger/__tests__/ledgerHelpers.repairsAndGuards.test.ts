import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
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
} from "./ledgerTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("evidence ledger repair attempts and guard directory verification", () => {
  it("validates multi-attempt repairs and rejects stale green attempts, guards-dir swaps, bad manifests, and missing spills at finish", async () => {
    const selection = declareChecks([
      { id: "first", command: "pnpm test" },
      { id: "second", command: "pnpm type-check" },
    ]);

    // 1. Multi-attempt recovery (baseline -> red -> red -> green, repairs=2).
    const multiFixture = await createCheckpointTempFixture();
    await writeFile(join(multiFixture.cwd, "app.txt"), "v0\n", "utf8");
    const multiWorkspace = await createWorkspace({
      cwd: multiFixture.cwd,
      packageDir: multiFixture.packageDir,
    });
    const multiCheckpoint = await capture(multiWorkspace);
    const d0 = await multiCheckpoint.tree.scan(selection.declarationDigest);
    const multiLedger = await openLedger({
      selection,
      workspace: multiWorkspace,
      checkpoint: multiCheckpoint,
      startedAt: RUN_STARTED_AT,
    });
    await multiLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "first",
        digest: d0,
        exitCode: 1,
      }),
    );
    await multiLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "second",
        digest: d0,
        exitCode: 1,
      }),
    );

    await writeFile(join(multiFixture.cwd, "app.txt"), "v1\n", "utf8");
    const d1 = await multiCheckpoint.tree.scan(selection.declarationDigest);
    await multiLedger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "first",
        digest: d1,
        exitCode: 1,
      }),
    );
    await multiLedger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "second",
        digest: d1,
        exitCode: 0,
      }),
    );

    await writeFile(join(multiFixture.cwd, "app.txt"), "v2\n", "utf8");
    const d2 = await multiCheckpoint.tree.scan(selection.declarationDigest);
    await multiLedger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 2,
        id: "first",
        digest: d2,
        exitCode: 0,
      }),
    );
    await multiLedger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 2,
        id: "second",
        digest: d2,
        exitCode: 2,
      }),
    );

    await writeFile(join(multiFixture.cwd, "app.txt"), "v3\n", "utf8");
    const d3 = await multiCheckpoint.tree.scan(selection.declarationDigest);
    await multiLedger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 3,
        id: "first",
        digest: d3,
        exitCode: 0,
      }),
    );
    await multiLedger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 3,
        id: "second",
        digest: d3,
        exitCode: 0,
      }),
    );
    await multiLedger.finish({
      verdict: "verified",
      reason: "Recovered on attempt 3 after 2 repairs.",
      finalAttempt: 3,
      repairs: 2,
      finalDigest: d3,
      endedAt: RUN_ENDED_AT,
    });
    const multiEvidence = await readEvidence(multiLedger.ref);
    expect(multiEvidence.completions).toHaveLength(3);
    expect(await isFresh(multiLedger.ref)).toBe(false);
    expect(multiLedger.acceptPublication()).toBe(true);
    expect(await isFresh(multiLedger.ref)).toBe(true);

    // Swapping <birdHome>/guards while keeping runDir/ledger inodes rejects.
    const guardsDir = join(multiFixture.birdHome, "guards");
    const movedGuards = join(multiFixture.root, "old-guards");
    const runBasename = multiCheckpoint.directory.slice(
      multiCheckpoint.directory.lastIndexOf("/") + 1,
    );
    await rename(guardsDir, movedGuards);
    await mkdir(guardsDir, { mode: 0o700 });
    await rename(join(movedGuards, runBasename), join(guardsDir, runBasename));
    const multiClonedRef: EvidenceRef = Object.freeze({
      ...multiLedger.ref,
      ledgerIdentity: Object.freeze({
        dev: multiLedger.ref.ledgerIdentity.dev,
        ino: multiLedger.ref.ledgerIdentity.ino,
      }),
    });
    await expect(readEvidence(multiLedger.ref)).rejects.toThrow();
    expect(await isFresh(multiLedger.ref)).toBe(false);
    await expect(readEvidence(multiClonedRef)).rejects.toThrow();
    expect(await isFresh(multiClonedRef)).toBe(false);

    // Restore guards directory, then deleting manifest.json fails closed.
    await rename(join(guardsDir, runBasename), join(movedGuards, runBasename));
    await rename(guardsDir, join(multiFixture.root, "spare-guards"));
    await rename(movedGuards, guardsDir);
    expect(await isFresh(multiLedger.ref)).toBe(true);
    const manifestPath = join(multiCheckpoint.directory, "manifest.json");
    await unlink(manifestPath);
    await expect(readEvidence(multiLedger.ref)).rejects.toThrow();

    // 2. Rejects unescaped control/bidi in tail and repairs > 2.
    expect(() => {
      encodeLedgerRecordLine({
        version: 1,
        type: "result",
        ...makeOrdinaryResult({
          phase: "baseline",
          attempt: 0,
          id: "first",
          digest: d0,
          exitCode: 0,
          tail: "unsafe\x1b[31mred",
        }),
      });
    }).toThrow();
    expect(() => {
      encodeLedgerRecordLine({
        version: 1,
        type: "result",
        ...makeOrdinaryResult({
          phase: "baseline",
          attempt: 0,
          id: "first",
          digest: d0,
          exitCode: 0,
          tail: "bidi\u202ehidden",
        }),
      });
    }).toThrow();
    expect(() => {
      encodeLedgerRecordLine({
        version: 1,
        type: "end",
        verdict: "verified",
        reason: "too many repairs",
        finalAttempt: 4,
        repairs: 3,
        finalDigest: d0,
        endedAt: RUN_ENDED_AT,
      });
    }).toThrow();
    expect(() => {
      encodeLedgerRecordLine({
        version: 1,
        type: "end",
        verdict: "unverified",
        reason: "repairs exceed attempts",
        finalAttempt: 1,
        repairs: 2,
        finalDigest: "unknown",
        endedAt: RUN_ENDED_AT,
      });
    }).toThrow();
    expect(() => {
      encodeLedgerRecordLine({
        version: 1,
        type: "end",
        verdict: "unverified",
        reason: "aborted during first repair",
        finalAttempt: 1,
        repairs: 1,
        finalDigest: "unknown",
        endedAt: RUN_ENDED_AT,
      });
    }).not.toThrow();

    // 3. Earlier green attempt followed by red cannot be certified verified.
    const singleSelection = declareChecks([
      { id: "unit", command: "pnpm test" },
    ]);
    const staleGreenFixture = await createCheckpointTempFixture();
    await writeFile(join(staleGreenFixture.cwd, "a.txt"), "a\n", "utf8");
    const staleGreenWorkspace = await createWorkspace({
      cwd: staleGreenFixture.cwd,
      packageDir: staleGreenFixture.packageDir,
    });
    const staleGreenCheckpoint = await capture(staleGreenWorkspace);
    const sgDigest = await staleGreenCheckpoint.tree.scan(
      singleSelection.declarationDigest,
    );
    const sgLedger = await openLedger({
      selection: singleSelection,
      workspace: staleGreenWorkspace,
      checkpoint: staleGreenCheckpoint,
      startedAt: RUN_STARTED_AT,
    });
    await sgLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: sgDigest,
        exitCode: 0,
      }),
    );
    await sgLedger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: sgDigest,
        exitCode: 0,
      }),
    );
    await sgLedger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 2,
        id: "unit",
        digest: sgDigest,
        exitCode: 1,
      }),
    );
    await expect(
      sgLedger.finish({
        verdict: "verified",
        reason: "stale attempt 1 passed",
        finalAttempt: 1,
        repairs: 0,
        finalDigest: sgDigest,
        endedAt: RUN_ENDED_AT,
      }),
    ).rejects.toThrow();
    await sgLedger.close();

    // 4. Missing retained spill rejects finish() via read-back validation.
    const missingSpillFixture = await createCheckpointTempFixture();
    await writeFile(join(missingSpillFixture.cwd, "a.txt"), "a\n", "utf8");
    const missingSpillWorkspace = await createWorkspace({
      cwd: missingSpillFixture.cwd,
      packageDir: missingSpillFixture.packageDir,
    });
    const missingSpillCheckpoint = await capture(missingSpillWorkspace);
    const msDigest = await missingSpillCheckpoint.tree.scan(
      singleSelection.declarationDigest,
    );
    const msLedger = await openLedger({
      selection: singleSelection,
      workspace: missingSpillWorkspace,
      checkpoint: missingSpillCheckpoint,
      startedAt: RUN_STARTED_AT,
    });
    await msLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: msDigest,
        exitCode: 0,
      }),
    );
    await msLedger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: msDigest,
        exitCode: 0,
        truncated: true,
        spill: {
          status: "retained",
          path: "spills/bash-ffffffffffffffffffffffffffffffff.log",
          identity: { dev: "1", ino: "999999" },
          byteLength: 10,
          sha256: "a".repeat(64),
        },
      }),
    );
    await expect(
      msLedger.finish({
        verdict: "verified",
        reason: "spill missing on disk",
        finalAttempt: 1,
        repairs: 0,
        finalDigest: msDigest,
        endedAt: RUN_ENDED_AT,
      }),
    ).rejects.toThrow();
    expect(await isFresh(msLedger.ref)).toBe(false);
    await msLedger.close();
  });
});

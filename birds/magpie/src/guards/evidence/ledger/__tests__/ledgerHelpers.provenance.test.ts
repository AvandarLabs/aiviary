import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../../checkpoint/capture.ts";
import { createWorkspace } from "../../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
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

describe("evidence ledger tree provenance and publication lifecycle", () => {
  it("requires original tracked checkpoint.tree provenance for isFresh, invalidates publication on demand, and returns verified Evidence once from finish", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const selection = declareChecks([{ id: "unit", command: "pnpm test" }]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    let inFinish = false;
    let finishLedgerReadOpens = 0;
    let finishManifestReadOpens = 0;
    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: RUN_STARTED_AT,
      io: {
        open: async (filePath, flags, mode) => {
          if (inFinish) {
            if (String(filePath).endsWith("ledger.jsonl")) {
              finishLedgerReadOpens += 1;
            }
            if (String(filePath).endsWith("manifest.json")) {
              finishManifestReadOpens += 1;
            }
          }
          return open(filePath, flags, mode);
        },
      },
    });
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest,
        exitCode: 0,
      }),
    );
    await ledger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest,
        exitCode: 0,
      }),
    );
    inFinish = true;
    const finishedEvidence = await ledger.finish({
      verdict: "verified",
      reason: "All checks passed.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: digest,
      endedAt: RUN_ENDED_AT,
    });
    inFinish = false;
    expect(finishedEvidence.verdict).toBe("verified");
    expect(finishedEvidence.finalDigest).toBe(digest);
    expect(finishedEvidence.baseline).toHaveLength(1);
    expect(finishedEvidence.completions).toHaveLength(1);
    expect(finishLedgerReadOpens).toBe(1);
    expect(finishManifestReadOpens).toBe(1);

    // Successful finish read-back stays provisional until owner calls
    // synchronous acceptPublication().
    expect(await isFresh(ledger.ref)).toBe(false);
    expect(ledger.acceptPublication()).toBe(true);
    expect(await isFresh(ledger.ref)).toBe(true);
    await expect(ledger.verifyPublishedArtifacts()).resolves.toBeUndefined();

    // Legitimate clone of outer EvidenceRef referencing original tree passes.
    const outerClone: EvidenceRef = Object.freeze({
      selection: ledger.ref.selection,
      workspace: { ...ledger.ref.workspace },
      checkpoint: { ...ledger.ref.checkpoint },
      startedAt: ledger.ref.startedAt,
      ledgerIdentity: Object.freeze({
        dev: ledger.ref.ledgerIdentity.dev,
        ino: ledger.ref.ledgerIdentity.ino,
      }),
    });
    expect(await isFresh(outerClone)).toBe(true);

    // Detached/reconstructed tree serves historical readEvidence but fails
    // isFresh without even invoking the unrecognized scanner.
    const forgedScan = vi.fn(async () => {
      return digest;
    });
    const detachedRef: EvidenceRef = Object.freeze({
      ...ledger.ref,
      checkpoint: {
        ...ledger.ref.checkpoint,
        tree: Object.freeze({
          ...ledger.ref.checkpoint.tree,
          scan: forgedScan,
        }),
      },
    });
    const detachedEvidence = await readEvidence(detachedRef);
    expect(detachedEvidence.verdict).toBe("verified");
    expect(detachedEvidence.finalDigest).toBe(digest);
    expect(await isFresh(detachedRef)).toBe(false);
    expect(forgedScan).not.toHaveBeenCalled();

    // Structural clone of checkpoint.tree with original scan fails isFresh.
    const clonedTreeRef: EvidenceRef = Object.freeze({
      ...ledger.ref,
      checkpoint: {
        ...ledger.ref.checkpoint,
        tree: Object.freeze({ ...ledger.ref.checkpoint.tree }),
      },
    });
    expect((await readEvidence(clonedTreeRef)).verdict).toBe("verified");
    expect(await isFresh(clonedTreeRef)).toBe(false);

    // invalidatePublication marks the published ledger ineligible for isFresh
    // while keeping readEvidence usable for historical inspection, and
    // permanently prevents a later acceptPublication() call.
    ledger.invalidatePublication();
    ledger.invalidatePublication();
    expect(ledger.acceptPublication()).toBe(false);
    expect(await isFresh(ledger.ref)).toBe(false);
    expect(await isFresh(outerClone)).toBe(false);
    expect((await readEvidence(ledger.ref)).verdict).toBe("verified");

    // Pre-finish invalidatePublication prevents finish from authorizing fresh.
    const preInvFixture = await createCheckpointTempFixture();
    await writeFile(join(preInvFixture.cwd, "app.txt"), "v1\n", "utf8");
    const preInvWorkspace = await createWorkspace({
      cwd: preInvFixture.cwd,
      packageDir: preInvFixture.packageDir,
    });
    const preInvCheckpoint = await capture(preInvWorkspace);
    const preInvDigest = await preInvCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const preInvLedger = await openLedger({
      selection,
      workspace: preInvWorkspace,
      checkpoint: preInvCheckpoint,
      startedAt: RUN_STARTED_AT,
    });
    await preInvLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: preInvDigest,
        exitCode: 0,
      }),
    );
    await preInvLedger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: preInvDigest,
        exitCode: 0,
      }),
    );
    preInvLedger.invalidatePublication();
    const preInvEvidence = await preInvLedger.finish({
      verdict: "verified",
      reason: "Completed after ownership loss.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: preInvDigest,
      endedAt: RUN_ENDED_AT,
    });
    expect(preInvEvidence.verdict).toBe("verified");
    expect(preInvLedger.acceptPublication()).toBe(false);
    expect(await isFresh(preInvLedger.ref)).toBe(false);

    // Tampering manifest or retained spill between openLedger and finish fails
    // publication and prevents freshness even via a detached reference.
    const midFixture = await createCheckpointTempFixture();
    await writeFile(join(midFixture.cwd, "app.txt"), "v1\n", "utf8");
    const midWorkspace = await createWorkspace({
      cwd: midFixture.cwd,
      packageDir: midFixture.packageDir,
    });
    const midCheckpoint = await capture(midWorkspace);
    const midDigest = await midCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const midSpillsDir = join(midCheckpoint.directory, "spills");
    await mkdir(midSpillsDir, { mode: 0o700 });
    const midSpillRel = "spills/bash-abcdef0123456789abcdef0123456789.log";
    const midSpillAbs = join(midCheckpoint.directory, midSpillRel);
    const midSpillBytes = Buffer.from("original spill\n", "utf8");
    await writeFile(midSpillAbs, midSpillBytes, { mode: 0o600 });
    await chmod(midSpillAbs, 0o600);
    const midSpillStats = await lstat(midSpillAbs, { bigint: true });
    const midLedger = await openLedger({
      selection,
      workspace: midWorkspace,
      checkpoint: midCheckpoint,
      startedAt: RUN_STARTED_AT,
    });
    await midLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: midDigest,
        exitCode: 0,
      }),
    );
    await midLedger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: midDigest,
        exitCode: 0,
        truncated: true,
        spill: {
          status: "retained",
          path: midSpillRel,
          identity: {
            dev: midSpillStats.dev.toString(10),
            ino: midSpillStats.ino.toString(10),
          },
          byteLength: midSpillBytes.byteLength,
          sha256: createHash("sha256").update(midSpillBytes).digest("hex"),
        },
      }),
    );
    const midEditHandle = await open(midSpillAbs, "r+");
    try {
      const forged = Buffer.from("TAMPERED spill\n", "utf8");
      await midEditHandle.write(forged, 0, forged.byteLength, 0);
    } finally {
      await midEditHandle.close();
    }
    await expect(
      midLedger.finish({
        verdict: "verified",
        reason: "spill altered before finish",
        finalAttempt: 1,
        repairs: 0,
        finalDigest: midDigest,
        endedAt: RUN_ENDED_AT,
      }),
    ).rejects.toThrow(/SHA-256|digest/i);
    expect(await isFresh(midLedger.ref)).toBe(false);
    // Even if original spill bytes are later restored, a detached clone still
    // fails isFresh because the failed run was poisoned and unpublished.
    const midRestoreHandle = await open(midSpillAbs, "r+");
    try {
      await midRestoreHandle.write(
        midSpillBytes,
        0,
        midSpillBytes.byteLength,
        0,
      );
    } finally {
      await midRestoreHandle.close();
    }
    expect(await isFresh(midLedger.ref)).toBe(false);
    expect(
      await isFresh(
        Object.freeze({
          ...midLedger.ref,
          checkpoint: {
            ...midLedger.ref.checkpoint,
            tree: Object.freeze({ ...midLedger.ref.checkpoint.tree }),
          },
        }),
      ),
    ).toBe(false);
  });
});

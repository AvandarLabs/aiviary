import { afterEach, describe, expect, it } from "vitest";
import { closeTrackedFixtures } from "../../guards/__tests__/cliGuardsHelpers.ts";
import { cleanupCheckpointTestFixtures } from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  declareChecks,
  makeOrdinaryResult,
  writeCraftedLedger,
} from "../../guards/evidence/ledger/__tests__/ledgerTestHelpers.ts";
import { openLedger } from "../../guards/evidence/ledger/ledgerHelpers.ts";
import { makeExpectedRunRecordFromRun } from "../../guards/evidence/ledger/ledgerReadHelpers.ts";
import type { CheckResult } from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import { loadBaseline } from "../baseline/loadBaseline.ts";
import {
  baselineCliFixtures,
  createBaselineHarness,
  encodeRecords,
  makeUnverifiedBaselineEnd,
  toResultRecord,
} from "./planningBaselineTestHelpers.ts";

afterEach(async () => {
  await Promise.all([
    closeTrackedFixtures(baselineCliFixtures),
    cleanupCheckpointTestFixtures(),
  ]);
});

describe("Magpie planning historical baseline validation", () => {
  it("returns undefined with no sourceId without selecting latest, and rejects expected without sourceId", async () => {
    const { workspace, checkpoint, scope } = await createBaselineHarness();
    const selection = declareChecks([
      { id: "dates", command: "pnpm test dates" },
    ]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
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
        id: "dates",
        digest,
        exitCode: 0,
      }),
    );
    await ledger.finish({
      verdict: "unverified",
      reason: "Baseline complete.",
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: RUN_ENDED_AT,
    });

    expect(
      await loadBaseline({ scope, selection: { kind: "omitted" } }),
    ).toBeUndefined();
    expect(await loadBaseline({ scope, selection })).toBeUndefined();

    const loaded = await loadBaseline({
      scope,
      selection,
      sourceId: checkpoint.tree.runId,
    });
    expect(
      loaded?.rows.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([0]);

    await expect(
      loadBaseline({ scope, selection, expected: loaded }),
    ).rejects.toThrow(/sourceId/i);
  });

  it("rejects omitted or partial baseline rows and missing End records", async () => {
    const selection = declareChecks([
      { id: "dates", command: "pnpm test dates" },
      { id: "lint", command: "pnpm lint" },
    ]);

    const omittedHarness = await createBaselineHarness();
    const omittedRun = makeExpectedRunRecordFromRun({
      selection,
      workspace: omittedHarness.workspace,
      checkpoint: omittedHarness.checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await writeCraftedLedger({
      selection,
      workspace: omittedHarness.workspace,
      checkpoint: omittedHarness.checkpoint,
      content: encodeRecords([omittedRun, makeUnverifiedBaselineEnd()]),
    });
    await expect(
      loadBaseline({
        scope: omittedHarness.scope,
        selection,
        sourceId: omittedHarness.checkpoint.tree.runId,
      }),
    ).rejects.toThrow(/missing|baseline/i);

    const partialHarness = await createBaselineHarness();
    const partialDigest = await partialHarness.checkpoint.tree.scan(
      selection.declarationDigest,
    );
    const partialRun = makeExpectedRunRecordFromRun({
      selection,
      workspace: partialHarness.workspace,
      checkpoint: partialHarness.checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await writeCraftedLedger({
      selection,
      workspace: partialHarness.workspace,
      checkpoint: partialHarness.checkpoint,
      content: encodeRecords([
        partialRun,
        toResultRecord(
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "dates",
            digest: partialDigest,
            exitCode: 0,
          }),
        ),
        makeUnverifiedBaselineEnd(),
      ]),
    });
    await expect(
      loadBaseline({
        scope: partialHarness.scope,
        selection,
        sourceId: partialHarness.checkpoint.tree.runId,
      }),
    ).rejects.toThrow(/missing|baseline/i);

    const noEndHarness = await createBaselineHarness();
    const noEndDigest = await noEndHarness.checkpoint.tree.scan(
      selection.declarationDigest,
    );
    const noEndRun = makeExpectedRunRecordFromRun({
      selection,
      workspace: noEndHarness.workspace,
      checkpoint: noEndHarness.checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await writeCraftedLedger({
      selection,
      workspace: noEndHarness.workspace,
      checkpoint: noEndHarness.checkpoint,
      content: encodeRecords([
        noEndRun,
        toResultRecord(
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "dates",
            digest: noEndDigest,
            exitCode: 0,
          }),
        ),
        toResultRecord(
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "lint",
            digest: noEndDigest,
            exitCode: 0,
          }),
        ),
      ]),
    });
    await expect(
      loadBaseline({
        scope: noEndHarness.scope,
        selection,
        sourceId: noEndHarness.checkpoint.tree.runId,
      }),
    ).rejects.toThrow(/End/i);
  });

  it("rejects unstable, unknown, non-ordinary, or lost-spill baseline rows even with unverified End", async () => {
    const selection = declareChecks([
      { id: "dates", command: "pnpm test dates" },
      { id: "lint", command: "pnpm lint" },
    ]);
    const otherDigest = "a".repeat(64);

    const buildAndLoad = async (
      makeRows: (digest: string) => CheckResult[],
    ) => {
      const harness = await createBaselineHarness();
      const digest = await harness.checkpoint.tree.scan(
        selection.declarationDigest,
      );
      const runRecord = makeExpectedRunRecordFromRun({
        selection,
        workspace: harness.workspace,
        checkpoint: harness.checkpoint,
        startedAt: RUN_STARTED_AT,
      });
      await writeCraftedLedger({
        selection,
        workspace: harness.workspace,
        checkpoint: harness.checkpoint,
        content: encodeRecords([
          runRecord,
          ...makeRows(digest).map(toResultRecord),
          makeUnverifiedBaselineEnd(),
        ]),
      });
      return loadBaseline({
        scope: harness.scope,
        selection,
        sourceId: harness.checkpoint.tree.runId,
      });
    };

    // Within-check drift on attempt 0.
    await expect(
      buildAndLoad((digest) => {
        return [
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "dates",
            digest,
            afterDigest: otherDigest,
            exitCode: 0,
          }),
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "lint",
            digest,
            exitCode: 0,
          }),
        ];
      }),
    ).rejects.toThrow(/unstable|incomplete/i);

    // Between-check drift on attempt 0.
    await expect(
      buildAndLoad((digest) => {
        return [
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "dates",
            digest,
            exitCode: 0,
          }),
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "lint",
            digest: otherDigest,
            exitCode: 0,
          }),
        ];
      }),
    ).rejects.toThrow(/unstable|incomplete/i);

    // Unknown digest on attempt 0.
    await expect(
      buildAndLoad(() => {
        return [
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "dates",
            digest: "unknown",
            exitCode: 0,
          }),
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "lint",
            digest: "unknown",
            exitCode: 0,
          }),
        ];
      }),
    ).rejects.toThrow(/known tree digest/i);

    // Non-ordinary failureKind on attempt 0.
    await expect(
      buildAndLoad((digest) => {
        return [
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "dates",
            digest,
            exitCode: 0,
          }),
          {
            phase: "baseline",
            attempt: 0,
            id: "lint",
            recordedAt: RUN_STARTED_AT,
            durationMs: 100,
            beforeDigest: digest,
            afterDigest: digest,
            failureKind: "timeout",
            tail: "",
            truncated: false,
            spill: { status: "none" },
          },
        ];
      }),
    ).rejects.toThrow(/unstable|incomplete/i);

    // Lost spill on attempt 0.
    await expect(
      buildAndLoad((digest) => {
        return [
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "dates",
            digest,
            exitCode: 0,
            spill: { status: "lost" },
          }),
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "lint",
            digest,
            exitCode: 0,
          }),
        ];
      }),
    ).rejects.toThrow(/spill|unstable|incomplete/i);
  });
});

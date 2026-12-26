import { appendFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type {
  CheckFailureKind,
  ResultRecord,
} from "../../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import { makeUnverifiedBaselineEnd } from "../../../planning/__tests__/planningBaselineTestHelpers.ts";
import {
  DATES_CHECK,
  createStepHarness,
  createResultRow,
  createEnd,
} from "./readStepEvidenceTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

/** Builds one row of a check that did not finish. */
function _createUnfinishedRow(
  options: Readonly<{
    id: string;
    failureKind: CheckFailureKind;
    beforeDigest?: string;
    attempt?: number;
  }>,
): ResultRecord {
  const { id, failureKind, beforeDigest = "unknown", attempt } = options;
  const { exitCode: _unused, ...row } = createResultRow({
    id,
    attempt,
    digest: beforeDigest,
    afterDigest: "unknown",
    exitCode: 0,
  });
  return { ...row, failureKind };
}

describe("readStepEvidence of an incomplete pass", () => {
  it("returns a check that timed out", async () => {
    const harness = await createStepHarness();
    const digest = await harness.scanDigest();
    await harness.writeLedger([
      harness.run,
      createResultRow({ id: "dates", digest, exitCode: 1 }),
      _createUnfinishedRow({
        id: "types",
        failureKind: "timeout",
        beforeDigest: digest,
      }),
      makeUnverifiedBaselineEnd(),
    ]);

    expect(await harness.read()).toMatchObject({
      rows: [
        { id: "dates", exitCode: 1 },
        { id: "types", failureKind: "timeout" },
      ],
      isComplete: false,
      isTreeStable: true,
      isCurrent: true,
    });
  });

  it.each([{ useGit: false }, { useGit: true }])(
    "calls a refused first check current until a file changes (Git: $useGit)",
    async ({ useGit }) => {
      const harness = await createStepHarness({ useGit });
      await harness.writeLedger([
        harness.run,
        _createUnfinishedRow({ id: "dates", failureKind: "denied" }),
        makeUnverifiedBaselineEnd(),
      ]);

      expect(await harness.read()).toMatchObject({
        rows: [{ id: "dates", failureKind: "denied" }],
        isComplete: false,
        isTreeStable: true,
        isCurrent: true,
      });
      await appendFile(harness.datePath, "// changed\n");
      expect((await harness.read()).isCurrent).toBe(false);
    },
  );

  it("returns a check whose output was lost", async () => {
    const harness = await createStepHarness({ checks: [DATES_CHECK] });
    const digest = await harness.scanDigest();
    await harness.writeLedger([
      harness.run,
      createResultRow({
        id: "dates",
        digest,
        exitCode: 0,
        spill: { status: "lost" },
      }),
      makeUnverifiedBaselineEnd(),
    ]);

    expect(await harness.read()).toMatchObject({
      rows: [{ id: "dates", exitCode: 0 }],
      isComplete: false,
      isCurrent: true,
    });
  });

  it("returns no rows when no check ran", async () => {
    const harness = await createStepHarness();
    await harness.writeLedger([harness.run, makeUnverifiedBaselineEnd()]);

    expect(await harness.read()).toMatchObject({
      startRows: [],
      rows: [],
      results: [],
      isComplete: false,
      isTreeStable: true,
      isCurrent: true,
    });
  });

  it("does not call files changed when a completion check was refused", async () => {
    const harness = await createStepHarness({ checks: [DATES_CHECK] });
    const digest = await harness.scanDigest();
    await harness.writeLedger([
      harness.run,
      createResultRow({ id: "dates", digest, exitCode: 1 }),
      _createUnfinishedRow({ id: "dates", failureKind: "denied", attempt: 1 }),
      createEnd({ finalAttempt: 1 }),
    ]);

    const evidence = await harness.read();

    expect(evidence).toMatchObject({
      rows: [{ id: "dates", failureKind: "denied" }],
      isComplete: false,
      isTreeStable: true,
    });
    expect(evidence.isCurrent).toBeUndefined();
  });
});

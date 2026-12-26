import { afterEach, describe, expect, it } from "vitest";
import { createNumberedChecks } from "../../../../delivery/buildChild/__tests__/buildChildTestHelpers.ts";
import { cleanupCheckpointTestFixtures } from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  MAX_LEDGER_CHECKS,
  createSelectionFromChecks,
  makeDeclarationDigestFromChecks,
  parseChecks,
} from "../../declarations/declarationsHelpers.ts";
import { createBaselineHarness } from "../../../../planning/__tests__/planningBaselineTestHelpers.ts";
import { loadBaseline } from "../../../../planning/baseline/loadBaseline.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  makeOrdinaryResult,
} from "../../ledger/__tests__/ledgerTestHelpers.ts";
import type { WorkspaceScope } from "../../../safety/safety.types.ts";
import { openLedger, readEvidence } from "../../ledger/ledgerHelpers.ts";
import {
  LEDGER_RECORD_VERSION,
  MANIFEST_RELATIVE_PATH,
  decodeLedgerLines,
  encodeLedgerRecordLine,
  type DeclaredSelection,
  type RunRecord,
} from "../recordsHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

/** Builds a declared selection, even one above every limit. */
function _createSelection(count: number): DeclaredSelection {
  const checks = createNumberedChecks(count);
  return {
    kind: "declared",
    checks,
    declarationDigest: makeDeclarationDigestFromChecks(checks),
  };
}

/** Builds the first ledger record of a run with `count` checks. */
function _createRunRecord(count: number): RunRecord {
  const { checks, declarationDigest } = _createSelection(count);
  return {
    version: LEDGER_RECORD_VERSION,
    type: "run",
    runId: "0".repeat(32),
    cwd: "/project",
    cwdIdentity: { dev: "1", ino: "2" },
    sourceMode: "plain",
    omissions: {},
    manifest: MANIFEST_RELATIVE_PATH,
    manifestIdentity: { dev: "1", ino: "3" },
    manifestSha256: "0".repeat(64),
    checks: [...checks],
    declarationDigest,
    startedAt: RUN_STARTED_AT,
  };
}

/** Writes the ledger of a run that only measured `count` checks. */
async function _writeMeasuredLedger(count: number): Promise<{
  scope: WorkspaceScope;
  selection: DeclaredSelection;
  ledger: Awaited<ReturnType<typeof openLedger>>;
  sourceId: string;
}> {
  const { workspace, checkpoint, scope } = await createBaselineHarness();
  const selection = _createSelection(count);
  const digest = await checkpoint.tree.scan(selection.declarationDigest);
  const ledger = await openLedger({
    selection,
    workspace,
    checkpoint,
    startedAt: RUN_STARTED_AT,
  });
  await selection.checks.reduce<Promise<void>>(async (previous, { id }) => {
    await previous;
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id,
        digest,
        exitCode: 1,
      }),
    );
  }, Promise.resolve());
  await ledger.finish({
    verdict: "unverified",
    reason: "Measured only.",
    finalAttempt: 0,
    repairs: 0,
    finalDigest: digest,
    endedAt: RUN_ENDED_AT,
  });
  await ledger.close();
  return { scope, selection, ledger, sourceId: checkpoint.tree.runId };
}

describe("check limits", () => {
  it.each([
    { count: 8, isCallerLimitMet: true, isLedgerLimitMet: true },
    { count: 9, isCallerLimitMet: false, isLedgerLimitMet: true },
    { count: 16, isCallerLimitMet: false, isLedgerLimitMet: true },
    { count: 17, isCallerLimitMet: false, isLedgerLimitMet: false },
  ])(
    "accepts $count checks under the caller limit: $isCallerLimitMet, under the ledger limit: $isLedgerLimitMet",
    ({ count, isCallerLimitMet, isLedgerLimitMet }) => {
      const checks = createNumberedChecks(count);
      const bytes = Buffer.from(`${JSON.stringify(_createRunRecord(count))}\n`);
      const decode = (maxChecks?: number) => {
        return () => {
          return decodeLedgerLines({ rawBytes: bytes, maxChecks });
        };
      };

      expect(parseChecks(JSON.stringify(checks)).kind).toBe(
        isCallerLimitMet ? "declared" : "invalid",
      );
      expect(
        createSelectionFromChecks({ checks, maxChecks: MAX_LEDGER_CHECKS })
          .kind,
      ).toBe(isLedgerLimitMet ? "declared" : "invalid");
      if (isCallerLimitMet) {
        expect(decode()).not.toThrow();
      } else {
        expect(decode()).toThrow();
      }
      if (isLedgerLimitMet) {
        expect(decode(MAX_LEDGER_CHECKS)).not.toThrow();
        expect(encodeLedgerRecordLine(_createRunRecord(count))).toEqual(bytes);
      } else {
        expect(decode(MAX_LEDGER_CHECKS)).toThrow();
        expect(() => {
          return encodeLedgerRecordLine(_createRunRecord(count));
        }).toThrow();
      }
    },
  );

  it("still reads eight checks at most as a planning baseline", async () => {
    const { ledger, ...eight } = await _writeMeasuredLedger(8);
    const nine = await _writeMeasuredLedger(9);

    expect((await readEvidence(ledger.ref)).baseline).toHaveLength(8);
    expect((await loadBaseline(eight))?.rows).toHaveLength(8);
    await expect(loadBaseline(nine)).rejects.toThrow();
  });

  it.each([9, 16])(
    "writes and reads %i checks when the reader allows 16",
    async (count) => {
      const { ledger, ...source } = await _writeMeasuredLedger(count);

      const evidence = await readEvidence(ledger.ref);
      const baseline = await loadBaseline({
        ...source,
        maxChecks: MAX_LEDGER_CHECKS,
      });

      expect(evidence.baseline).toHaveLength(count);
      expect(baseline?.rows).toHaveLength(count);
      expect(
        await loadBaseline({
          ...source,
          expected: baseline,
          maxChecks: MAX_LEDGER_CHECKS,
        }),
      ).toEqual(baseline);
    },
  );

  it("never opens or loads a ledger with 17 checks", async () => {
    const { workspace, checkpoint, scope } = await createBaselineHarness();
    const selection = _createSelection(17);

    await expect(
      openLedger({
        selection,
        workspace,
        checkpoint,
        startedAt: RUN_STARTED_AT,
      }),
    ).rejects.toThrow();
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId: checkpoint.tree.runId,
        maxChecks: MAX_LEDGER_CHECKS,
      }),
    ).rejects.toThrow("integrity validation");
  });
});

import { readFile, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { makeDeclarationDigestFromChecks } from "../../../guards/evidence/declarations/declarationsHelpers.ts";
import type {
  LedgerRecord,
  RunRecord,
} from "../../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import {
  createRetainedSpillFile,
  makeUnverifiedBaselineEnd,
} from "../../../planning/__tests__/planningBaselineTestHelpers.ts";
import {
  DATES_CHECK,
  hashFile,
  createStepHarness,
  createResultRow,
  createEnd,
  writeMeasurement,
} from "./readStepEvidenceTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("readStepEvidence of an untrusted ledger", () => {
  it("refuses a row that was edited after the step ended", async () => {
    const harness = await createStepHarness();
    const { ledgerPath } = await writeMeasurement(harness);
    const ledgerSha256 = await hashFile(ledgerPath);
    expect((await harness.read({ ledgerSha256 })).rows[0]?.exitCode).toBe(1);
    const content = await readFile(ledgerPath, "utf8");
    await writeFile(
      ledgerPath,
      content.replace('"exitCode":1', '"exitCode":0'),
    );

    await expect(harness.read({ ledgerSha256 })).rejects.toThrow(
      /changed after the step ended/,
    );
  });

  it.each<{
    name: string;
    tamper: (records: readonly LedgerRecord[]) => LedgerRecord[];
    error: RegExp;
  }>([
    {
      name: "with its rows in another order",
      tamper: ([run, dates, types, end]) => {
        return [run, types, dates, end].filter((record) => {
          return record !== undefined;
        });
      },
      error: /declaration order/,
    },
    {
      name: "without its End",
      tamper: (records) => {
        return records.slice(0, -1);
      },
      error: /terminate with End/,
    },
    {
      name: "with an edited command",
      tamper: ([run, ...rest]) => {
        const checks = [DATES_CHECK, { id: "types", command: "pnpm lint" }];
        const editedRun: RunRecord = {
          ...(run as RunRecord),
          checks,
          declarationDigest: makeDeclarationDigestFromChecks(checks),
        };
        return [editedRun, ...rest];
      },
      error: /does not match the expected run/,
    },
    {
      name: "of another run",
      tamper: ([run, ...rest]) => {
        return [{ ...(run as RunRecord), runId: "0".repeat(32) }, ...rest];
      },
      error: /does not match the expected run/,
    },
  ])("refuses a ledger $name", async ({ tamper, error }) => {
    const harness = await createStepHarness();
    const { records } = await writeMeasurement(harness);
    await harness.writeLedger(tamper(records));

    await expect(harness.read()).rejects.toThrow(error);
  });

  it("refuses a row that contradicts the verdict", async () => {
    const harness = await createStepHarness({ checks: [DATES_CHECK] });
    const digest = await harness.scanDigest();
    const ledgerPath = await harness.writeLedger([
      harness.run,
      createResultRow({ id: "dates", digest, exitCode: 0 }),
      createResultRow({ id: "dates", digest, exitCode: 0, attempt: 1 }),
      createEnd({ verdict: "verified", finalAttempt: 1, finalDigest: digest }),
    ]);
    expect((await harness.read()).verdict).toBe("verified");
    const lines = (await readFile(ledgerPath, "utf8")).split("\n");
    lines[2] = lines[2]?.replace('"exitCode":0', '"exitCode":1') ?? "";
    await writeFile(ledgerPath, lines.join("\n"));

    await expect(harness.read()).rejects.toThrow(/all-zero/);
  });

  it("refuses checks that the step did not run", async () => {
    const harness = await createStepHarness();
    await writeMeasurement(harness);

    await expect(harness.read({ checks: [DATES_CHECK] })).rejects.toThrow(
      /does not match the expected run/,
    );
    await expect(
      harness.read({
        checks: [DATES_CHECK, { id: "types", command: "pnpm lint" }],
      }),
    ).rejects.toThrow(/does not match the expected run/);
  });

  it("refuses a missing ledger", async () => {
    const harness = await createStepHarness();

    await expect(harness.read()).rejects.toThrow(/ledger|ENOENT/);
  });

  it("refuses to read a step without checks", async () => {
    const harness = await createStepHarness();
    await writeMeasurement(harness);

    await expect(harness.read({ checks: [] })).rejects.toThrow(/no evidence/);
  });

  it("refuses saved output that was changed", async () => {
    const harness = await createStepHarness({ checks: [DATES_CHECK] });
    const { spill, spillPath } = await createRetainedSpillFile({
      runDirectory: harness.checkpoint.directory,
      content: "full output\n",
    });
    await harness.writeLedger([
      harness.run,
      createResultRow({
        id: "dates",
        digest: await harness.scanDigest(),
        exitCode: 1,
        spill,
      }),
      makeUnverifiedBaselineEnd(),
    ]);
    expect((await harness.read()).isComplete).toBe(true);

    await writeFile(spillPath, "fake output\n");

    await expect(harness.read()).rejects.toThrow(/spill/i);
  });
});

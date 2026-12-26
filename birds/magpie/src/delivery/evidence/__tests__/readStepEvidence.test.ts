import { appendFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { MAX_LEDGER_CHECKS } from "../../../guards/evidence/declarations/declarationsHelpers.ts";
import { makeUnverifiedBaselineEnd } from "../../../planning/__tests__/planningBaselineTestHelpers.ts";
import { createNumberedChecks } from "../../buildChild/__tests__/buildChildTestHelpers.ts";
import type { StepEvidence } from "../readStepEvidence.ts";
import { SEEN_PATHS_FILE_NAME } from "../seenPathsHelpers.ts";
import {
  createEnd,
  createResultRow,
  createStepHarness,
  DATES_CHECK,
  writeMeasurement,
  type StepHarness,
} from "./readStepEvidenceTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("readStepEvidence", () => {
  it.each([{ useGit: false }, { useGit: true }])(
    "returns the rows of a complete, current measurement (Git: $useGit)",
    async ({ useGit }) => {
      const harness = await createStepHarness({ useGit });
      await writeMeasurement(harness);

      const evidence = await harness.read();

      const rows = [
        { id: "dates", exitCode: 1 },
        { id: "types", exitCode: 0 },
      ];
      expect(evidence).toEqual<StepEvidence>({
        verdict: "unverified",
        startRows: rows,
        rows,
        results: [
          expect.objectContaining({ id: "dates", tail: "1 failed" }),
          expect.objectContaining({ id: "types", tail: "" }),
        ],
        repairs: 0,
        isComplete: true,
        isTreeStable: true,
        isCurrent: true,
      });
      expect(evidence.results[0]).not.toHaveProperty("version");
      expect(evidence.results[0]).not.toHaveProperty("type");
    },
  );

  it("reads the last completion pass next to the start", async () => {
    const harness = await createStepHarness({ checks: [DATES_CHECK] });
    const startDigest = await harness.scanDigest();
    await writeFile(harness.datePath, "return undefined\n");
    const firstDigest = await harness.scanDigest();
    await writeFile(harness.datePath, "throw new Error()\n");
    const lastDigest = await harness.scanDigest();
    const id = "dates";
    await harness.writeLedger([
      harness.run,
      createResultRow({ id, digest: startDigest, exitCode: 1 }),
      createResultRow({ id, digest: firstDigest, exitCode: 2, attempt: 1 }),
      createResultRow({ id, digest: lastDigest, exitCode: 0, attempt: 2 }),
      createEnd({
        verdict: "verified",
        finalAttempt: 2,
        repairs: 1,
        finalDigest: lastDigest,
      }),
    ]);

    expect(await harness.read()).toMatchObject({
      verdict: "verified",
      startRows: [{ id, exitCode: 1 }],
      rows: [{ id, exitCode: 0 }],
      results: [{ id, attempt: 2 }],
      repairs: 1,
      isComplete: true,
      isTreeStable: true,
      isCurrent: true,
    });
  });

  it("reads as many checks as a build may have", async () => {
    const checks = createNumberedChecks(MAX_LEDGER_CHECKS);
    const harness = await createStepHarness({ checks });
    const digest = await harness.scanDigest();
    await harness.writeLedger([
      harness.run,
      ...checks.map(({ id }) => {
        return createResultRow({ id, digest, exitCode: 0 });
      }),
      makeUnverifiedBaselineEnd(),
    ]);

    const evidence = await harness.read();

    expect(evidence.rows).toHaveLength(MAX_LEDGER_CHECKS);
    expect(evidence.isComplete).toBe(true);
  });

  it("reads a command that could not start as an exit code", async () => {
    const harness = await createStepHarness({ checks: [DATES_CHECK] });
    const digest = await harness.scanDigest();
    await harness.writeLedger([
      harness.run,
      createResultRow({ id: "dates", digest, exitCode: 127 }),
      makeUnverifiedBaselineEnd(),
    ]);

    expect(await harness.read()).toMatchObject({
      rows: [{ id: "dates", exitCode: 127 }],
      isComplete: true,
    });
  });
});

describe("readStepEvidence and the working files", () => {
  it("reports a check that changed a file", async () => {
    const harness = await createStepHarness();
    const digest = await harness.scanDigest();
    await writeFile(join(harness.cwd, "report.txt"), "made by dates\n");
    const afterDigest = await harness.scanDigest();
    await harness.writeLedger([
      harness.run,
      createResultRow({ id: "dates", digest, afterDigest, exitCode: 0 }),
      makeUnverifiedBaselineEnd(),
    ]);

    expect(await harness.read()).toMatchObject({
      rows: [{ id: "dates", exitCode: 0 }],
      isComplete: false,
      isTreeStable: false,
      isCurrent: true,
    });
  });

  it("reports files that changed before settlement", async () => {
    const harness = await createStepHarness({ checks: [DATES_CHECK] });
    const digest = await harness.scanDigest();
    await appendFile(harness.datePath, "// late\n");
    await harness.writeLedger([
      harness.run,
      createResultRow({ id: "dates", digest, exitCode: 0 }),
      createEnd({ finalDigest: await harness.scanDigest() }),
    ]);

    expect(await harness.read()).toMatchObject({
      isTreeStable: false,
      isCurrent: true,
    });
  });

  it.each([
    {
      name: "changed",
      change: ({ datePath }: Readonly<StepHarness>) => {
        return appendFile(datePath, "// later\n");
      },
    },
    {
      name: "deleted",
      change: ({ datePath }: Readonly<StepHarness>) => {
        return rm(datePath);
      },
    },
    {
      name: "added",
      change: ({ cwd }: Readonly<StepHarness>) => {
        return writeFile(join(cwd, "later.txt"), "later\n");
      },
    },
  ])("sees a file that was $name after the step", async ({ change }) => {
    const harness = await createStepHarness();
    await writeMeasurement(harness);

    await change(harness);

    expect(await harness.read()).toMatchObject({
      isTreeStable: true,
      isCurrent: false,
    });
  });
});

describe("readStepEvidence and paths that only the child saw", () => {
  /** Ends a step whose files are the ones on disk now. */
  const writeStep = async (harness: Readonly<StepHarness>): Promise<void> => {
    const digest = await harness.scanDigest();
    await harness.writeLedger([
      harness.run,
      createResultRow({ id: "dates", digest, exitCode: 1 }),
      makeUnverifiedBaselineEnd(),
    ]);
    await harness.saveSeenPaths();
  };

  it("accepts a file that came and went during the step", async () => {
    const harness = await createStepHarness({ checks: [DATES_CHECK] });
    const scratchPath = join(harness.cwd, "scratch.txt");
    await writeFile(scratchPath, "temporary\n");
    await harness.scanDigest();
    await rm(scratchPath);
    await writeStep(harness);

    expect((await harness.read()).isCurrent).toBe(true);

    await writeFile(scratchPath, "back again\n");
    expect((await harness.read()).isCurrent).toBe(false);
  });

  it("still sees that a new file was changed or deleted", async () => {
    const harness = await createStepHarness({ checks: [DATES_CHECK] });
    const newPath = join(harness.cwd, "new.txt");
    await writeFile(newPath, "new\n");
    await writeStep(harness);
    expect((await harness.read()).isCurrent).toBe(true);

    await writeFile(newPath, "edited\n");
    expect((await harness.read()).isCurrent).toBe(false);
    await rm(newPath);
    expect((await harness.read()).isCurrent).toBe(false);
  });

  it("still sees a change to a new file that Git ignores by now", async () => {
    const harness = await createStepHarness({
      checks: [DATES_CHECK],
      useGit: true,
    });
    const logPath = join(harness.cwd, "out.log");
    await writeFile(logPath, "log\n");
    await harness.scanDigest();
    await writeFile(join(harness.cwd, ".gitignore"), "*.log\n");
    await writeStep(harness);
    expect((await harness.read()).isCurrent).toBe(true);

    await appendFile(logPath, "more\n");
    expect((await harness.read()).isCurrent).toBe(false);
  });

  it("never accepts more files when the saved list is missing", async () => {
    const harness = await createStepHarness({ checks: [DATES_CHECK] });
    const scratchPath = join(harness.cwd, "scratch.txt");
    await writeFile(scratchPath, "temporary\n");
    await harness.scanDigest();
    await rm(scratchPath);
    await writeStep(harness);
    const listPath = join(harness.checkpoint.directory, SEEN_PATHS_FILE_NAME);
    await rm(listPath);

    expect((await harness.read()).isCurrent).toBe(false);
  });

  it("refuses a damaged list", async () => {
    const harness = await createStepHarness({ checks: [DATES_CHECK] });
    await writeStep(harness);
    const listPath = join(harness.checkpoint.directory, SEEN_PATHS_FILE_NAME);

    await writeFile(listPath, '{"version":1,"paths":["../outside"]}\n');
    await expect(harness.read()).rejects.toThrow();
    await writeFile(listPath, '{"version":1,"paths":');
    await expect(harness.read()).rejects.toThrow(/list of paths/);
  });
});

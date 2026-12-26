import { createHash } from "node:crypto";
import { appendFile, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  initCheckpointGitRepo,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../../guards/checkpoint/capture.ts";
import {
  MAX_LEDGER_CHECKS,
  createSelectionFromChecks,
  makeDeclarationDigestFromChecks,
  type Check,
} from "../../../guards/evidence/declarations/declarationsHelpers.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  makeOrdinaryResult,
  writeCraftedLedger,
} from "../../../guards/evidence/ledger/__tests__/ledgerTestHelpers.ts";
import { makeExpectedRunRecordFromRun } from "../../../guards/evidence/ledger/ledgerReadHelpers.ts";
import type {
  CheckFailureKind,
  EndRecord,
  LedgerRecord,
  ResultRecord,
  RunRecord,
} from "../../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import { createWorkspace } from "../../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import {
  createBaselineHarness,
  createRetainedSpillFile,
  encodeRecords,
  makeUnverifiedBaselineEnd,
  toResultRecord,
} from "../../../planning/__tests__/planningBaselineTestHelpers.ts";
import { createPlanningScope } from "../../../planning/workspace/workspaceHelpers.ts";
import { createNumberedChecks } from "../../buildChild/__tests__/buildChildTestHelpers.ts";
import { readStepEvidence, type StepEvidence } from "../readStepEvidence.ts";
import { SEEN_PATHS_FILE_NAME, saveSeenPaths } from "../seenPathsHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

const _DATES = { id: "dates", command: "pnpm test dates" };
const _TYPES = { id: "types", command: "pnpm type-check" };
const _CHECKS = [_DATES, _TYPES];

type StepHarness = Awaited<ReturnType<typeof _createStepHarness>>;

/** Hashes a file as it is now. */
async function _hashFile(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

/** Captures a disposable project the way the child does before its checks. */
async function _createStepHarness(
  options: Readonly<{ checks?: readonly Check[]; useGit?: boolean }> = {},
) {
  const { checks = _CHECKS, useGit = false } = options;
  const plain = await createBaselineHarness();
  if (useGit) {
    await initCheckpointGitRepo(plain.fixture.cwd);
  }
  const { cwd, packageDir, birdHome } = plain.fixture;
  const workspace = useGit
    ? await createWorkspace({ cwd, packageDir })
    : plain.workspace;
  const checkpoint = useGit ? await capture(workspace) : plain.checkpoint;
  const scope = useGit
    ? await createPlanningScope({ cwd, home: birdHome, create: false })
    : plain.scope;
  const selection = createSelectionFromChecks({
    checks,
    maxChecks: MAX_LEDGER_CHECKS,
  });
  if (selection.kind !== "declared") {
    throw new Error(`The test checks are not valid: ${selection.kind}.`);
  }
  const run = makeExpectedRunRecordFromRun({
    selection,
    workspace,
    checkpoint,
    startedAt: RUN_STARTED_AT,
  });
  const ledgerPath = join(checkpoint.directory, "ledger.jsonl");
  return {
    cwd,
    run,
    datePath: plain.datePath,
    checkpoint,
    scanDigest: () => {
      return checkpoint.tree.scan(selection.declarationDigest);
    },
    writeLedger: async (records: readonly LedgerRecord[]) => {
      const content = encodeRecords(records);
      await writeCraftedLedger({ selection, workspace, checkpoint, content });
      return ledgerPath;
    },
    saveSeenPaths: () => {
      return saveSeenPaths(checkpoint);
    },
    /** Reads with the hash of the ledger as it is now, unless one is given. */
    read: async (
      overrides: Readonly<{
        checks?: readonly Check[];
        ledgerSha256?: string;
      }> = {},
    ) => {
      return readStepEvidence({
        scope,
        checks: overrides.checks ?? checks,
        guardRunId: checkpoint.tree.runId,
        ledgerSha256:
          overrides.ledgerSha256 ??
          (await _hashFile(ledgerPath).catch(() => {
            return "0".repeat(64);
          })),
      });
    },
  };
}

/** Builds one row with an exit code. Attempt zero is the baseline. */
function _createRow(
  options: Readonly<{
    id: string;
    digest: string;
    exitCode: number;
    attempt?: number;
    afterDigest?: string;
    tail?: string;
    spill?: ResultRecord["spill"];
  }>,
): ResultRecord {
  const { attempt = 0 } = options;
  return toResultRecord(
    makeOrdinaryResult({
      ...options,
      phase: attempt === 0 ? "baseline" : "completion",
      attempt,
    }),
  );
}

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
  const { exitCode: _unused, ...row } = _createRow({
    id,
    attempt,
    digest: beforeDigest,
    afterDigest: "unknown",
    exitCode: 0,
  });
  return { ...row, failureKind };
}

/** Builds an End that follows completion passes. */
function _createEnd(overrides: Readonly<Partial<EndRecord>>): EndRecord {
  return {
    ...makeUnverifiedBaselineEnd(),
    endedAt: RUN_ENDED_AT,
    ...overrides,
  };
}

/** Writes a finished measurement of `dates` (exit 1) and `types` (exit 0). */
async function _writeMeasurement(
  harness: Readonly<StepHarness>,
): Promise<{ ledgerPath: string; records: LedgerRecord[] }> {
  const digest = await harness.scanDigest();
  const records = [
    harness.run,
    _createRow({ id: "dates", digest, exitCode: 1, tail: "1 failed" }),
    _createRow({ id: "types", digest, exitCode: 0 }),
    makeUnverifiedBaselineEnd(),
  ];
  return { ledgerPath: await harness.writeLedger(records), records };
}

describe("readStepEvidence", () => {
  it.each([{ useGit: false }, { useGit: true }])(
    "reads a measurement (Git: $useGit)",
    async ({ useGit }) => {
      const harness = await _createStepHarness({ useGit });
      await _writeMeasurement(harness);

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
    const harness = await _createStepHarness({ checks: [_DATES] });
    const startDigest = await harness.scanDigest();
    await writeFile(harness.datePath, "return undefined\n");
    const firstDigest = await harness.scanDigest();
    await writeFile(harness.datePath, "throw new Error()\n");
    const lastDigest = await harness.scanDigest();
    const id = "dates";
    await harness.writeLedger([
      harness.run,
      _createRow({ id, digest: startDigest, exitCode: 1 }),
      _createRow({ id, digest: firstDigest, exitCode: 2, attempt: 1 }),
      _createRow({ id, digest: lastDigest, exitCode: 0, attempt: 2 }),
      _createEnd({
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
    const harness = await _createStepHarness({ checks });
    const digest = await harness.scanDigest();
    await harness.writeLedger([
      harness.run,
      ...checks.map(({ id }) => {
        return _createRow({ id, digest, exitCode: 0 });
      }),
      makeUnverifiedBaselineEnd(),
    ]);

    const evidence = await harness.read();

    expect(evidence.rows).toHaveLength(MAX_LEDGER_CHECKS);
    expect(evidence.isComplete).toBe(true);
  });

  it("reads a command that could not start as an exit code", async () => {
    const harness = await _createStepHarness({ checks: [_DATES] });
    const digest = await harness.scanDigest();
    await harness.writeLedger([
      harness.run,
      _createRow({ id: "dates", digest, exitCode: 127 }),
      makeUnverifiedBaselineEnd(),
    ]);

    expect(await harness.read()).toMatchObject({
      rows: [{ id: "dates", exitCode: 127 }],
      isComplete: true,
    });
  });
});

describe("readStepEvidence of an incomplete pass", () => {
  it("returns a check that timed out", async () => {
    const harness = await _createStepHarness();
    const digest = await harness.scanDigest();
    await harness.writeLedger([
      harness.run,
      _createRow({ id: "dates", digest, exitCode: 1 }),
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
    "compares a refused first check with the snapshot (Git: $useGit)",
    async ({ useGit }) => {
      const harness = await _createStepHarness({ useGit });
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
    const harness = await _createStepHarness({ checks: [_DATES] });
    const digest = await harness.scanDigest();
    await harness.writeLedger([
      harness.run,
      _createRow({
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
    const harness = await _createStepHarness();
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
    const harness = await _createStepHarness({ checks: [_DATES] });
    const digest = await harness.scanDigest();
    await harness.writeLedger([
      harness.run,
      _createRow({ id: "dates", digest, exitCode: 1 }),
      _createUnfinishedRow({ id: "dates", failureKind: "denied", attempt: 1 }),
      _createEnd({ finalAttempt: 1 }),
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

describe("readStepEvidence and the working files", () => {
  it("reports a check that changed a file", async () => {
    const harness = await _createStepHarness();
    const digest = await harness.scanDigest();
    await writeFile(join(harness.cwd, "report.txt"), "made by dates\n");
    const afterDigest = await harness.scanDigest();
    await harness.writeLedger([
      harness.run,
      _createRow({ id: "dates", digest, afterDigest, exitCode: 0 }),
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
    const harness = await _createStepHarness({ checks: [_DATES] });
    const digest = await harness.scanDigest();
    await appendFile(harness.datePath, "// late\n");
    await harness.writeLedger([
      harness.run,
      _createRow({ id: "dates", digest, exitCode: 0 }),
      _createEnd({ finalDigest: await harness.scanDigest() }),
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
    const harness = await _createStepHarness();
    await _writeMeasurement(harness);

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
      _createRow({ id: "dates", digest, exitCode: 1 }),
      makeUnverifiedBaselineEnd(),
    ]);
    await harness.saveSeenPaths();
  };

  it("accepts a file that came and went during the step", async () => {
    const harness = await _createStepHarness({ checks: [_DATES] });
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
    const harness = await _createStepHarness({ checks: [_DATES] });
    const newPath = join(harness.cwd, "new.txt");
    await writeFile(newPath, "new\n");
    await writeStep(harness);
    expect((await harness.read()).isCurrent).toBe(true);

    await writeFile(newPath, "edited\n");
    expect((await harness.read()).isCurrent).toBe(false);
    await rm(newPath);
    expect((await harness.read()).isCurrent).toBe(false);
  });

  it("looks up a new file that Git ignores by now", async () => {
    const harness = await _createStepHarness({
      checks: [_DATES],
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
    const harness = await _createStepHarness({ checks: [_DATES] });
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
    const harness = await _createStepHarness({ checks: [_DATES] });
    await writeStep(harness);
    const listPath = join(harness.checkpoint.directory, SEEN_PATHS_FILE_NAME);

    await writeFile(listPath, '{"version":1,"paths":["../outside"]}\n');
    await expect(harness.read()).rejects.toThrow();
    await writeFile(listPath, '{"version":1,"paths":');
    await expect(harness.read()).rejects.toThrow(/list of paths/);
  });
});

describe("readStepEvidence of an untrusted ledger", () => {
  it("refuses a row that was edited after the step ended", async () => {
    const harness = await _createStepHarness();
    const { ledgerPath } = await _writeMeasurement(harness);
    const ledgerSha256 = await _hashFile(ledgerPath);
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
        const checks = [_DATES, { id: "types", command: "pnpm lint" }];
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
    const harness = await _createStepHarness();
    const { records } = await _writeMeasurement(harness);
    await harness.writeLedger(tamper(records));

    await expect(harness.read()).rejects.toThrow(error);
  });

  it("refuses a row that contradicts the verdict", async () => {
    const harness = await _createStepHarness({ checks: [_DATES] });
    const digest = await harness.scanDigest();
    const ledgerPath = await harness.writeLedger([
      harness.run,
      _createRow({ id: "dates", digest, exitCode: 0 }),
      _createRow({ id: "dates", digest, exitCode: 0, attempt: 1 }),
      _createEnd({ verdict: "verified", finalAttempt: 1, finalDigest: digest }),
    ]);
    expect((await harness.read()).verdict).toBe("verified");
    const lines = (await readFile(ledgerPath, "utf8")).split("\n");
    lines[2] = lines[2]?.replace('"exitCode":0', '"exitCode":1') ?? "";
    await writeFile(ledgerPath, lines.join("\n"));

    await expect(harness.read()).rejects.toThrow(/all-zero/);
  });

  it("refuses checks that the step did not run", async () => {
    const harness = await _createStepHarness();
    await _writeMeasurement(harness);

    await expect(harness.read({ checks: [_DATES] })).rejects.toThrow(
      /does not match the expected run/,
    );
    await expect(
      harness.read({
        checks: [_DATES, { id: "types", command: "pnpm lint" }],
      }),
    ).rejects.toThrow(/does not match the expected run/);
  });

  it("refuses a missing ledger", async () => {
    const harness = await _createStepHarness();

    await expect(harness.read()).rejects.toThrow(/ledger|ENOENT/);
  });

  it("refuses to read a step without checks", async () => {
    const harness = await _createStepHarness();
    await _writeMeasurement(harness);

    await expect(harness.read({ checks: [] })).rejects.toThrow(/no evidence/);
  });

  it("refuses saved output that was changed", async () => {
    const harness = await _createStepHarness({ checks: [_DATES] });
    const { spill, spillPath } = await createRetainedSpillFile({
      runDirectory: harness.checkpoint.directory,
      content: "full output\n",
    });
    await harness.writeLedger([
      harness.run,
      _createRow({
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

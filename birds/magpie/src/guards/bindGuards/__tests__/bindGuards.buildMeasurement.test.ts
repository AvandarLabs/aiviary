import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBuildStep } from "../../../delivery/buildChild/__tests__/buildChildTestHelpers.ts";
import { SEEN_PATHS_FILE_NAME } from "../../../delivery/evidence/seenPathsHelpers.ts";
import { MAGPIE_BUILD_MEASURE_COMMAND } from "../../../delivery/buildChild/buildStatusHelpers/buildStatusHelpers.ts";
import { createDeferred } from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import { readEvidence } from "../../evidence/ledger/ledgerHelpers.ts";
import { makeBashToolResult } from "../../evidence/runChecks/__tests__/runChecksTestHelpers.ts";
import { runChecks } from "../../evidence/runChecks/runChecks.ts";
import { WALL_BUDGET_MS } from "../bindGuards.types.ts";
import {
  buildGuardSuite,
  createBuildHarness,
  emitRunStart,
  emitSettled,
  getBuildStatuses,
  getNamedSnapshots,
  runBuildPrompt,
  runMeasurement,
} from "./bindGuardsBuildTestHelpers.ts";
import {
  abortFakeAgentSession,
  recordSyntheticPass,
} from "./bindGuardsEvidenceTestHelpers.ts";
import { createGuardTestHarness } from "./bindGuardsTestHelpers.ts";

afterEach(buildGuardSuite.cleanupAll);

const _DATES = { id: "dates", command: "pnpm test dates" };
const _TYPES = { id: "types", command: "pnpm type-check" };
const _HEX_ID = expect.stringMatching(/^[0-9a-f]{32}$/);

/** Builds a step that only runs checks. */
function _createMeasurementStep(
  overrides: Parameters<typeof createBuildStep>[0] = {},
): ReturnType<typeof createBuildStep> {
  return createBuildStep({ kind: "measurement", ...overrides });
}

describe("bindGuards build measurement", () => {
  it("records every check once and settles as measured", async () => {
    const { harness, openLedgerFn, runChecksFn } = await createBuildHarness({
      steps: [_createMeasurementStep({ checks: [_DATES, _TYPES] })],
      exits: { baseline: [1, 0] },
    });

    await runMeasurement({ harness });

    expect(runChecksFn).toHaveBeenCalledTimes(1);
    const ledger = await openLedgerFn.mock.results[0]?.value;
    const evidence = await readEvidence(ledger.ref);
    expect(evidence.baseline).toMatchObject([
      { id: "dates", exitCode: 1 },
      { id: "types", exitCode: 0 },
    ]);
    expect(evidence.completions).toEqual([]);
    expect(evidence.verdict).toBe("unverified");
    expect(getBuildStatuses(harness).slice(1)).toEqual([
      expect.objectContaining({
        phase: "settled",
        stepNumber: 1,
        outcome: "measured",
        guardRunId: ledger.ref.checkpoint.tree.runId,
        ledgerSha256: createHash("sha256")
          .update(await readFile(ledger.path))
          .digest("hex"),
      }),
    ]);
    expect(getNamedSnapshots(harness)).toEqual([
      { stepNumber: 1, guardRunId: ledger.ref.checkpoint.tree.runId },
    ]);
    expect(getBuildStatuses(harness).at(-1)).not.toHaveProperty("reason");
    expect(harness.reportError).not.toHaveBeenCalled();
  });

  it("saves the paths that its scans saw", async () => {
    const { harness, openLedgerFn } = await createBuildHarness({
      steps: [_createMeasurementStep({ checks: [_DATES] })],
      exits: { baseline: [1] },
    });

    await runMeasurement({ harness });

    const ledger = await openLedgerFn.mock.results[0]?.value;
    const listPath = join(
      ledger.ref.checkpoint.directory,
      SEEN_PATHS_FILE_NAME,
    );
    expect(JSON.parse(await readFile(listPath, "utf8"))).toEqual({
      version: 1,
      paths: ["src/date.ts"],
    });
  });

  it("only takes a snapshot when the step has no checks", async () => {
    const { harness, openLedgerFn, runChecksFn } = await createBuildHarness({
      steps: [_createMeasurementStep()],
    });

    await runMeasurement({ harness });

    expect(openLedgerFn).not.toHaveBeenCalled();
    expect(runChecksFn).not.toHaveBeenCalled();
    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "measured",
      guardRunId: _HEX_ID,
    });
    expect(getBuildStatuses(harness).at(-1)).not.toHaveProperty("ledgerSha256");
  });

  it("reports a snapshot that could not be taken as stopped", async () => {
    const { harness } = await createBuildHarness({
      steps: [_createMeasurementStep()],
      bindOverrides: {
        captureFn: async () => {
          throw new Error("over 100 MiB");
        },
      },
    });

    await runMeasurement({ harness });

    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "stopped",
      reason: expect.stringContaining("capture workspace checkpoint"),
    });
    expect(getNamedSnapshots(harness)).toEqual([]);
  });

  it("says why a measurement is incomplete", async () => {
    const executeBash = vi.fn(async () => {
      return makeBashToolResult({ exitCode: 0, text: "ok" });
    });
    const { harness } = await createBuildHarness({
      steps: [
        _createMeasurementStep({
          checks: [{ id: "push", command: "git push" }, _DATES],
        }),
      ],
      bindOverrides: {
        runChecksFn: runChecks,
        createBashToolFn: () => {
          return { execute: executeBash };
        },
      },
    });

    await runMeasurement({ harness });

    expect(executeBash).not.toHaveBeenCalled();
    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "measured",
      reason: expect.stringContaining("Blocked git"),
    });
  });

  it("takes turns with model steps in one child", async () => {
    const { harness } = await createBuildHarness({
      steps: [
        _createMeasurementStep({ stepNumber: 1, checks: [_DATES] }),
        createBuildStep({ stepNumber: 2, checks: [_TYPES] }),
        _createMeasurementStep({ stepNumber: 3, checks: [_DATES] }),
      ],
      exits: { baseline: [1], completion: [0] },
    });

    await runMeasurement({ harness });
    const { modelRequests } = await runBuildPrompt({ harness });
    await runMeasurement({ harness });

    expect(modelRequests).toBe(1);
    expect(getBuildStatuses(harness).slice(1)).toMatchObject([
      { stepNumber: 1, outcome: "measured" },
      { stepNumber: 2, outcome: "verified" },
      { stepNumber: 3, outcome: "measured" },
    ]);
  });

  it("is registered in build mode only", async () => {
    const { harness } = await createBuildHarness();
    const ordinary = await createGuardTestHarness();
    buildGuardSuite.trackSession(ordinary.session);

    expect([...harness.ext.registeredCommands.keys()]).toEqual([
      MAGPIE_BUILD_MEASURE_COMMAND,
    ]);
    expect(ordinary.ext.registeredCommands.size).toBe(0);
  });
});

describe("bindGuards build measurement refusals", () => {
  it("refuses arguments without using up the step", async () => {
    const { harness, readStep } = await createBuildHarness({
      steps: [_createMeasurementStep()],
    });

    await expect(
      runMeasurement({ harness, commandArgs: "dates" }),
    ).rejects.toThrow(/no arguments/);

    expect(readStep).not.toHaveBeenCalled();
    await runMeasurement({ harness });
    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "measured",
    });
  });

  it("refuses a child that is not ready", async () => {
    const { harness, readStep } = await createBuildHarness({
      steps: [_createMeasurementStep()],
      emitSessionStart: false,
    });

    await expect(runMeasurement({ harness })).rejects.toThrow(/not ready/);

    expect(readStep).not.toHaveBeenCalled();
  });

  it("refuses a child whose session failed", async () => {
    const { harness, readStep } = await createBuildHarness({
      steps: [_createMeasurementStep()],
    });
    harness.session.fail({
      available: false,
      code: "lease-lost",
      message: "The model lease was lost.",
      fix: "Relaunch.",
    });

    await expect(runMeasurement({ harness })).rejects.toThrow(/not ready/);

    expect(readStep).not.toHaveBeenCalled();
  });

  it("refuses to start while pi or another step is busy", async () => {
    const { harness, readStep } = await createBuildHarness({
      steps: [createBuildStep(), _createMeasurementStep({ stepNumber: 2 })],
    });
    harness.ctxHandle.setIdle(false);
    await expect(runMeasurement({ harness })).rejects.toThrow(/busy/);
    harness.ctxHandle.setIdle(true);
    await emitRunStart(harness);

    await expect(runMeasurement({ harness })).rejects.toThrow(/busy/);

    expect(readStep).toHaveBeenCalledTimes(1);
    await emitSettled({ harness, aborted: true });
    await runMeasurement({ harness });
    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      stepNumber: 2,
      outcome: "measured",
    });
  });

  it("refuses to measure a model step", async () => {
    const { harness, runChecksFn, openLedgerFn } = await createBuildHarness({
      steps: [createBuildStep({ checks: [_DATES] })],
    });

    await expect(runMeasurement({ harness })).rejects.toThrow(
      /model step.*measurement/,
    );

    expect(runChecksFn).not.toHaveBeenCalled();
    expect(openLedgerFn).not.toHaveBeenCalled();
    expect(getBuildStatuses(harness)).toMatchObject([{ phase: "ready" }]);
  });

  it("refuses a model prompt for a measurement step", async () => {
    const { harness, runChecksFn } = await createBuildHarness({
      steps: [_createMeasurementStep({ checks: [_DATES] })],
    });

    const { modelRequests } = await runBuildPrompt({ harness });

    expect(modelRequests).toBe(0);
    expect(runChecksFn).not.toHaveBeenCalled();
    expect(getBuildStatuses(harness)).toMatchObject([{ phase: "ready" }]);
    expect(harness.reportError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringMatching(/measurement step/),
      }),
    );
  });

  it("refuses a stale step", async () => {
    const { harness, runChecksFn } = await createBuildHarness({
      steps: [
        _createMeasurementStep({ stepNumber: 4 }),
        _createMeasurementStep({ stepNumber: 4, checks: [_DATES] }),
      ],
    });
    await runMeasurement({ harness });

    await expect(runMeasurement({ harness })).rejects.toThrow(
      /expected step 5/,
    );

    expect(runChecksFn).not.toHaveBeenCalled();
    expect(getBuildStatuses(harness)).toHaveLength(2);
  });
});

describe("bindGuards build measurement interruptions", () => {
  it("reports an abort as stopped", async () => {
    const { harness } = await createBuildHarness({
      steps: [_createMeasurementStep({ checks: [_DATES] })],
      bindOverrides: {
        runChecksFn: runChecks,
        createBashToolFn: () => {
          return {
            execute: async () => {
              await abortFakeAgentSession(
                harness.ctxHandle.ctx["sessionManager"],
              );
              throw new Error("(no output)\n\nCommand aborted");
            },
          };
        },
      },
    });

    await runMeasurement({ harness });

    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "stopped",
      reason: "The run was aborted.",
    });
  });

  it("reports the end of its time budget as stopped", async () => {
    const deadlines: Array<() => void> = [];
    let elapsedMs = 0;
    const { harness } = await createBuildHarness({
      steps: [_createMeasurementStep({ checks: [_DATES] })],
      bindOverrides: {
        now: () => {
          return elapsedMs;
        },
        clock: {
          setTimeout: (onExpired) => {
            deadlines.push(onExpired);
            return deadlines.length;
          },
          clearTimeout: () => {},
        },
        runChecksFn: async ({ phase, attempt }) => {
          elapsedMs = WALL_BUDGET_MS;
          deadlines[0]?.();
          return {
            complete: false,
            phase,
            attempt,
            reason: "Run wall-time budget exhausted.",
            failureKind: "timeout",
            results: [],
          };
        },
      },
    });

    await runMeasurement({ harness });

    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "stopped",
      reason: expect.stringContaining("wall-time budget"),
    });
  });

  it("never lets a prompt join a running measurement", async () => {
    const passStarted = createDeferred<void>();
    const passHeld = createDeferred<void>();
    const { harness, readStep } = await createBuildHarness({
      steps: [_createMeasurementStep({ checks: [_DATES] })],
      bindOverrides: {
        runChecksFn: async (passOptions) => {
          passStarted.resolve();
          await passHeld.promise;
          return recordSyntheticPass({ passOptions, exitCodes: [1] });
        },
      },
    });
    const measurement = runMeasurement({ harness });
    await passStarted.promise;

    const promptStart = emitRunStart(harness);
    passHeld.resolve();
    const { wasAborted } = await promptStart;
    await measurement;

    expect(wasAborted).toBe(true);
    expect(readStep).toHaveBeenCalledTimes(1);
    expect(getBuildStatuses(harness).slice(1)).toMatchObject([
      { outcome: "measured" },
    ]);
  });
});

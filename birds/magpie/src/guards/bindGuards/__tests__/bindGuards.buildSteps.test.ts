import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILD_TEST_ID,
  BUILD_TEST_NONCE,
  createBuildStep,
  createNumberedChecks,
} from "../../../delivery/buildChild/__tests__/buildChildTestHelpers.ts";
import type { BuildStep } from "../../../delivery/buildChild/buildChild.types.ts";
import { createDeferred } from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import {
  buildGuardSuite,
  createBuildHarness,
  emitRunStart,
  emitSettled,
  getBuildStatuses,
  runBuildPrompt,
} from "./bindGuardsBuildTestHelpers.ts";

afterEach(buildGuardSuite.cleanupAll);

const _TYPES = { id: "types", command: "pnpm type-check" };
const _DATES = { id: "dates", command: "pnpm test dates" };

describe("bindGuards build steps", () => {
  it("runs each step with its own checks and reads the step once", async () => {
    const { harness, readStep, openLedgerFn } = await createBuildHarness({
      steps: [
        createBuildStep({ stepNumber: 1, checks: [_TYPES] }),
        createBuildStep({ stepNumber: 2, checks: [_DATES] }),
      ],
      exits: { baseline: [1], completion: [0] },
    });
    expect(readStep).not.toHaveBeenCalled();

    await runBuildPrompt({ harness });
    await runBuildPrompt({ harness });

    const ledgerCheckIds = openLedgerFn.mock.calls.map(([run]) => {
      return run.selection.checks.map((check) => {
        return check.id;
      });
    });
    expect(ledgerCheckIds).toEqual([["types"], ["dates"]]);
    expect(readStep).toHaveBeenCalledTimes(2);
    expect(getBuildStatuses(harness)).toMatchObject([
      { phase: "ready" },
      { phase: "settled", stepNumber: 1, outcome: "verified" },
      { phase: "settled", stepNumber: 2, outcome: "verified" },
    ]);
  });

  it("keeps the step for every repair turn of its run", async () => {
    const { harness, readStep, runChecksFn } = await createBuildHarness({
      steps: [createBuildStep({ checks: [_TYPES, _DATES] })],
      exits: { baseline: [0, 1], completion: [0, 1] },
    });

    const result = await runBuildPrompt({ harness });

    expect(result.modelRequests).toBe(3);
    expect(readStep).toHaveBeenCalledTimes(1);
    const passes = runChecksFn.mock.calls.map(([pass]) => {
      return [pass.attempt, pass.run.selection.checks.length];
    });
    expect(passes).toEqual([
      [0, 2],
      [1, 2],
      [2, 2],
      [3, 2],
    ]);
  });

  it.each<{ name: string; steps: BuildStep[]; reason: RegExp }>([
    {
      name: "a wrong nonce",
      steps: [createBuildStep({ nonce: "0".repeat(32), checks: [_TYPES] })],
      reason: /another launch/,
    },
    {
      name: "another build",
      steps: [createBuildStep({ buildId: "0".repeat(32), checks: [_TYPES] })],
      reason: /another build/,
    },
    {
      name: "a digest of other checks",
      steps: [
        createBuildStep({
          checks: [_TYPES],
          declarationDigest: "0".repeat(64),
        }),
      ],
      reason: /digest/,
    },
    {
      name: "17 checks",
      steps: [createBuildStep({ checks: createNumberedChecks(17) })],
      reason: /1 to 16/,
    },
  ])(
    "refuses $name before any command or model request",
    async ({ steps, reason }) => {
      const { harness, runChecksFn, openLedgerFn } = await createBuildHarness({
        steps,
      });

      const { modelRequests } = await runBuildPrompt({ harness });

      expect(modelRequests).toBe(0);
      expect(runChecksFn).not.toHaveBeenCalled();
      expect(openLedgerFn).not.toHaveBeenCalled();
      expect(harness.reportError).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringMatching(reason) }),
      );
    },
  );

  it.each([
    { name: "a repeated step", next: 4 },
    { name: "an older step", next: 3 },
    { name: "a skipped step", next: 6 },
  ])(
    "refuses $name after a first step numbered 4",
    async ({ next: nextStepNumber }) => {
      const { harness, runChecksFn } = await createBuildHarness({
        steps: [
          createBuildStep({ stepNumber: 4 }),
          createBuildStep({ stepNumber: nextStepNumber, checks: [_TYPES] }),
        ],
      });
      await runBuildPrompt({ harness });

      const { modelRequests } = await runBuildPrompt({ harness });

      expect(modelRequests).toBe(0);
      expect(runChecksFn).not.toHaveBeenCalled();
      expect(harness.reportError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("expected step 5"),
        }),
      );
      expect(getBuildStatuses(harness)).toMatchObject([
        { phase: "ready" },
        { phase: "settled", stepNumber: 4, outcome: "omitted" },
      ]);
    },
  );

  it("runs up to 16 checks in one step", async () => {
    const checks = createNumberedChecks(16);
    const { harness, openLedgerFn } = await createBuildHarness({
      steps: [createBuildStep({ checks })],
      exits: { baseline: [1], completion: [] },
    });

    await runBuildPrompt({ harness });

    expect(openLedgerFn.mock.calls[0]?.[0].selection.checks).toEqual(checks);
    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "verified",
    });
  });

  it("does not let a late step read replace the checks of a newer run", async () => {
    const lateStep = createDeferred<BuildStep>();
    const readStep = vi
      .fn<() => Promise<BuildStep>>()
      .mockReturnValueOnce(lateStep.promise)
      .mockResolvedValueOnce(
        createBuildStep({ stepNumber: 1, checks: [_DATES] }),
      )
      .mockResolvedValueOnce(
        createBuildStep({ stepNumber: 2, checks: [_TYPES] }),
      );
    const { harness, openLedgerFn } = await createBuildHarness({
      buildOverrides: { readStep },
      exits: { baseline: [1], completion: [0] },
    });
    const firstStart = emitRunStart(harness);
    await vi.waitFor(() => {
      expect(readStep).toHaveBeenCalledTimes(1);
    });
    const firstSettled = emitSettled({ harness, aborted: true });

    const secondStart = emitRunStart(harness);
    await vi.waitFor(() => {
      expect(readStep).toHaveBeenCalledTimes(2);
    });
    await secondStart;
    lateStep.resolve(createBuildStep({ stepNumber: 2, checks: [_TYPES] }));
    await firstStart;
    await firstSettled;
    await harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      harness.ctxHandle.ctx,
    );
    await emitSettled({ harness });
    await runBuildPrompt({ harness });

    const ledgerCheckIds = openLedgerFn.mock.calls.map(([run]) => {
      return run.selection.checks.map((check) => {
        return check.id;
      });
    });
    expect(ledgerCheckIds).toEqual([["dates"], ["types"]]);
  });

  it("reads the step in the bird home and names the build and checkpoint in its status", async () => {
    const { harness, fixture, readStep, openLedgerFn } =
      await createBuildHarness({
        steps: [createBuildStep({ checks: [_TYPES] })],
        exits: { baseline: [1], completion: [0] },
      });

    await runBuildPrompt({ harness });

    expect(readStep.mock.calls[0]?.[0].birdHome).toBe(fixture.birdHome);
    const checkpoint = openLedgerFn.mock.calls[0]?.[0].checkpoint;
    const ledger = await readFile(
      join(checkpoint?.directory ?? "", "ledger.jsonl"),
      "utf8",
    );
    expect(getBuildStatuses(harness).at(-1)).toEqual({
      phase: "settled",
      buildId: BUILD_TEST_ID,
      nonce: BUILD_TEST_NONCE,
      cwd: fixture.cwd,
      stepNumber: 1,
      outcome: "verified",
      guardRunId: checkpoint?.tree.runId,
      ledgerSha256: createHash("sha256").update(ledger).digest("hex"),
    });
    expect(ledger).toContain('"type":"end","verdict":"verified"');
  });
});

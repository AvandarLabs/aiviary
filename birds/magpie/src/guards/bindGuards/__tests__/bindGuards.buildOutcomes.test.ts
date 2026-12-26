import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBuildStep } from "../../../delivery/buildChild/__tests__/buildChildTestHelpers.ts";
import {
  openLedger,
  readEvidence,
  type Ledger,
} from "../../evidence/ledger/ledgerHelpers.ts";
import { runChecks } from "../../evidence/runChecks/runChecks.ts";
import { MAGPIE_BUILD_STATUS_KEY } from "../../../delivery/buildChild/buildStatusHelpers/buildStatusHelpers.ts";
import { WALL_BUDGET_MS } from "../bindGuards.types.ts";
import { abortFakeAgentSession } from "./bindGuardsEvidenceTestHelpers.ts";
import {
  buildGuardSuite,
  createBuildHarness,
  emitRunStart,
  emitSettled,
  getBuildStatuses,
  runBuildPrompt,
} from "./bindGuardsBuildTestHelpers.ts";

afterEach(buildGuardSuite.cleanupAll);

const _DATES = { id: "dates", command: "pnpm test dates" };
const _HEX_ID = expect.stringMatching(/^[0-9a-f]{32}$/);

describe("bindGuards build outcomes", () => {
  it("reports a check that stays red as failed", async () => {
    const { harness } = await createBuildHarness({
      steps: [createBuildStep({ checks: [_DATES] })],
      exits: { baseline: [1], completion: [1] },
    });

    await runBuildPrompt({ harness });

    expect(getBuildStatuses(harness)).toMatchObject([
      { phase: "ready" },
      {
        phase: "settled",
        outcome: "failed",
        guardRunId: _HEX_ID,
        reason: expect.any(String),
      },
    ]);
  });

  it("reports an answer that was cut short as unverified", async () => {
    const { harness } = await createBuildHarness({
      steps: [createBuildStep({ checks: [_DATES] })],
    });

    await runBuildPrompt({ harness, stopReason: "length" });

    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "unverified",
      reason: expect.stringContaining("output token limit"),
    });
  });

  it("reports a step without checks as omitted, unless its answer broke off", async () => {
    const { harness } = await createBuildHarness({
      steps: [
        createBuildStep({ stepNumber: 1 }),
        createBuildStep({ stepNumber: 2 }),
      ],
    });

    await runBuildPrompt({ harness });
    await runBuildPrompt({ harness, stopReason: "error" });

    expect(getBuildStatuses(harness).slice(1)).toMatchObject([
      { stepNumber: 1, outcome: "omitted" },
      {
        stepNumber: 2,
        outcome: "stopped",
        reason: expect.stringContaining("(error)"),
      },
    ]);
  });

  it("reports a guard stop as stopped", async () => {
    const deadlines: Array<() => void> = [];
    let elapsedMs = 0;
    const { harness } = await createBuildHarness({
      steps: [createBuildStep({ checks: [_DATES] })],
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
      },
    });
    await emitRunStart(harness);

    elapsedMs = WALL_BUDGET_MS;
    deadlines[0]?.();
    await emitSettled({ harness, aborted: true });

    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "stopped",
      reason: expect.stringContaining("wall-time budget"),
      guardStop: "wall-time",
    });
  });

  it.each([{ checks: [_DATES] }, { checks: [] }])(
    "reports an abort as stopped, with checks $checks",
    async ({ checks }) => {
      const { harness } = await createBuildHarness({
        steps: [createBuildStep({ checks })],
      });
      await emitRunStart(harness);

      await abortFakeAgentSession(harness.ctxHandle.ctx["sessionManager"]);
      await emitSettled({ harness, aborted: true });

      expect(getBuildStatuses(harness).at(-1)).toMatchObject({
        outcome: "stopped",
        reason: "The run was aborted.",
      });
    },
  );

  it("reports an abort while the first checks run as stopped", async () => {
    const { harness } = await createBuildHarness({
      steps: [createBuildStep({ checks: [_DATES] })],
      bindOverrides: {
        openLedgerFn: async (run) => {
          await abortFakeAgentSession(harness.ctxHandle.ctx["sessionManager"]);
          return openLedger(run);
        },
      },
    });

    await emitRunStart(harness);
    await emitSettled({ harness, aborted: true });

    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "stopped",
      reason: "The run was aborted.",
    });
  });

  it.each([
    { name: "a plain step", stepOverrides: {} },
    { name: "a fix step", stepOverrides: { requiresFailing: _DATES.id } },
  ])(
    "reports an abort inside the first check of $name as stopped",
    async ({ stepOverrides }) => {
      const { harness, openLedgerFn } = await createBuildHarness({
        steps: [createBuildStep({ checks: [_DATES], ...stepOverrides })],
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

      await emitRunStart(harness);
      await emitSettled({ harness, aborted: true });

      expect(getBuildStatuses(harness).at(-1)).toMatchObject({
        outcome: "stopped",
        reason: "The run was aborted.",
      });
      const ledger = await openLedgerFn.mock.results[0]?.value;
      const evidence = await readEvidence(ledger.ref);
      expect(evidence.baseline).toMatchObject([{ failureKind: "aborted" }]);
      expect(await readFile(ledger.path, "utf8")).not.toContain(
        "not reproduced",
      );
    },
  );

  it("reports an aborted first pass as stopped", async () => {
    const { harness } = await createBuildHarness({
      steps: [createBuildStep({ checks: [_DATES] })],
      bindOverrides: {
        runChecksFn: async ({ phase, attempt }) => {
          await abortFakeAgentSession(harness.ctxHandle.ctx["sessionManager"]);
          return {
            complete: false,
            phase,
            attempt,
            reason: "Check execution was aborted.",
            failureKind: "aborted",
            results: [],
          };
        },
      },
    });

    await emitRunStart(harness);
    await emitSettled({ harness, aborted: true });

    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "stopped",
      reason: "The run was aborted.",
    });
  });

  it("reports nothing after a runtime failure", async () => {
    const { harness } = await createBuildHarness({
      steps: [createBuildStep({ checks: [_DATES] })],
    });
    await emitRunStart(harness);

    harness.session.fail({
      available: false,
      code: "lease-lost",
      message: "The model lease was lost.",
      fix: "Relaunch.",
    });
    await emitSettled({ harness });

    expect(getBuildStatuses(harness)).toMatchObject([{ phase: "ready" }]);
  });

  it.each<{ name: string; openLedgerFn: typeof openLedger }>([
    {
      name: "could not be opened",
      openLedgerFn: async () => {
        throw new Error("no space left");
      },
    },
    {
      name: "could not be finished",
      openLedgerFn: async (run) => {
        const ledger = await openLedger(run);
        return {
          ...ledger,
          finish: async () => {
            throw new Error("no space left");
          },
        };
      },
    },
  ])("reports a ledger that $name as stopped", async ({ openLedgerFn }) => {
    const { harness } = await createBuildHarness({
      steps: [createBuildStep({ checks: [_DATES] })],
      bindOverrides: { openLedgerFn },
    });

    await runBuildPrompt({ harness });

    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "stopped",
    });
  });

  it("settles once, after the ledger is closed", async () => {
    const close = vi.fn<Ledger["close"]>();
    const { harness } = await createBuildHarness({
      steps: [createBuildStep({ checks: [_DATES] })],
      bindOverrides: {
        openLedgerFn: async (run) => {
          const ledger = await openLedger(run);
          close.mockImplementation(ledger.close);
          return { ...ledger, close };
        },
      },
    });

    await runBuildPrompt({ harness });
    await emitSettled({ harness });

    const { setStatus } = harness.ctxHandle;
    const settledOrders = setStatus.mock.calls.flatMap((call, index) => {
      return call[0] === MAGPIE_BUILD_STATUS_KEY &&
        String(call[1]).includes('"settled"')
        ? [setStatus.mock.invocationCallOrder[index] ?? 0]
        : [];
    });
    expect(settledOrders).toHaveLength(1);
    expect(settledOrders[0]).toBeGreaterThan(
      close.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });
});

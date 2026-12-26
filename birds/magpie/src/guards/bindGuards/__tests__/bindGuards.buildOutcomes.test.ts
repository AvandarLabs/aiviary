import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBuildStep } from "../../../delivery/buildChild/__tests__/buildChildTestHelpers.ts";
import {
  openLedger,
  readEvidence,
  type Ledger,
} from "../../evidence/ledger/ledgerHelpers.ts";
import { makeBashToolResult } from "../../evidence/runChecks/__tests__/runChecksTestHelpers.ts";
import { runChecks } from "../../evidence/runChecks/runChecks.ts";
import type { CreateBashToolFunction } from "../../evidence/runChecks/runChecks.types.ts";
import { MAGPIE_BUILD_STATUS_KEY } from "../../../delivery/buildChild/buildStatusHelpers.ts";
import { authorizeBuildCommand } from "../../safety/buildCommandPolicy/buildCommandPolicy.ts";
import { WALL_BUDGET_MS } from "../bindGuards.types.ts";
import { abortFakeAgentSession } from "./bindGuardsEvidenceTestHelpers.ts";
import {
  buildGuardSuite,
  createBuildHarness,
  emitRunStart,
  emitSettled,
  getBuildStatuses,
  runBuildPrompt,
  type BuildHarness,
} from "./bindGuardsBuildTestHelpers.ts";

afterEach(buildGuardSuite.cleanupAll);

const _DATES = { id: "dates", command: "pnpm test dates" };
const _FINDING = { id: "finding", command: "pnpm test finding" };
const _HEX_ID = expect.stringMatching(/^[0-9a-f]{32}$/);

/** Creates a bash tool that times out on one command and passes the others. */
function _createBashToolWithTimeout(
  slowCommand: string,
): CreateBashToolFunction {
  return () => {
    return {
      execute: async (_toolCallId, { command }) => {
        if (command.includes(slowCommand)) {
          throw new Error("(no output)\n\nCommand timed out after 5 seconds");
        }
        return makeBashToolResult({ exitCode: 0, text: "ok" });
      },
    };
  };
}

/** What an interrupted check did before pi gave up on it. */
type FindingInterruption = {
  name: string;
  /** Runs when the finding's check is authorized. */
  onAuthorize?: (setup: Readonly<BuildHarness>) => Promise<void>;
  /** Runs as the finding's command. */
  onExecute?: (setup: Readonly<BuildHarness>) => Promise<void>;
  isTimeout?: boolean;
  reason: string;
};

/** Returns the source file that the build fixtures share. */
function _getDatePath(setup: Readonly<BuildHarness>): string {
  return join(setup.fixture.cwd, "src", "date.ts");
}

/** Replaces a scanned file with a link, so that no later scan can finish. */
async function _breakScans(setup: Readonly<BuildHarness>): Promise<void> {
  await rm(_getDatePath(setup));
  await symlink("elsewhere.ts", _getDatePath(setup));
}

/** Runs a fix whose finding check is interrupted, with M5's real checks. */
async function _runInterruptedFix(
  interruption: Readonly<FindingInterruption>,
): Promise<{ setup: BuildHarness; modelRequests: number }> {
  const { onAuthorize, onExecute, isTimeout = false } = interruption;
  const setup = await createBuildHarness({
    steps: [
      createBuildStep({
        checks: [_DATES, _FINDING],
        requiresFailing: _FINDING.id,
      }),
    ],
    bindOverrides: {
      runChecksFn: runChecks,
      authorizeFn: async (options) => {
        const admission = await authorizeBuildCommand(options);
        const { input } = options.event;
        if ("command" in input && input.command === _FINDING.command) {
          await onAuthorize?.(setup);
        }
        return admission;
      },
      createBashToolFn: () => {
        return {
          execute: async (_toolCallId, { command }) => {
            const isFinding = command.includes(_FINDING.command);
            if (isFinding) {
              await onExecute?.(setup);
            }
            if (isFinding && isTimeout) {
              throw new Error(
                "(no output)\n\nCommand timed out after 5 seconds",
              );
            }
            return makeBashToolResult({ exitCode: isFinding ? 1 : 0 });
          },
        };
      },
    },
  });
  const { modelRequests } = await runBuildPrompt({ harness: setup.harness });
  return { setup, modelRequests };
}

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

  it.each([{}, { requiresFailing: _DATES.id }])(
    "reports an abort inside a first check as stopped, with $requiresFailing",
    async (stepOverrides) => {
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

describe("bindGuards build fixes", () => {
  it.each([0, 126, 127, 130])(
    "does not start a fix whose check exits %i",
    async (exitCode) => {
      const { harness, openLedgerFn } = await createBuildHarness({
        steps: [
          createBuildStep({
            checks: [_DATES, _FINDING],
            requiresFailing: _FINDING.id,
          }),
        ],
        exits: { baseline: [1, exitCode] },
      });

      const { modelRequests } = await runBuildPrompt({ harness });

      expect(modelRequests).toBe(0);
      expect(getBuildStatuses(harness).at(-1)).toMatchObject({
        outcome: "not-reproduced",
        guardRunId: _HEX_ID,
        reason: expect.stringContaining(`finding did not fail`),
      });
      const ledger = await openLedgerFn.mock.results[0]?.value;
      const evidence = await readEvidence(ledger.ref);
      expect(evidence.verdict).toBe("unverified");
      expect(evidence.baseline).toHaveLength(2);
    },
  );

  it.each([1, 125])("starts a fix whose check exits %i", async (exitCode) => {
    const { harness } = await createBuildHarness({
      steps: [
        createBuildStep({
          checks: [_DATES, _FINDING],
          requiresFailing: _FINDING.id,
        }),
      ],
      exits: { baseline: [0, exitCode], completion: [0, 0] },
    });

    const { modelRequests } = await runBuildPrompt({ harness });

    expect(modelRequests).toBe(1);
    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "verified",
    });
  });

  it.each([
    {
      name: "times out",
      finding: { id: "finding", command: "sleep 5" },
      detail: "Check timed out after 5s.",
    },
    {
      name: "is refused",
      finding: { id: "finding", command: "git push" },
      detail: "Blocked git",
    },
  ])("does not start a fix whose check $name", async ({ finding, detail }) => {
    const { harness } = await createBuildHarness({
      steps: [
        createBuildStep({
          checks: [_DATES, finding],
          requiresFailing: finding.id,
        }),
      ],
      bindOverrides: {
        runChecksFn: runChecks,
        createBashToolFn: _createBashToolWithTimeout("sleep 5"),
      },
    });

    const { modelRequests } = await runBuildPrompt({ harness });

    expect(modelRequests).toBe(0);
    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "not-reproduced",
      reason: expect.stringContaining(`finding was not reproduced. ${detail}`),
    });
  });

  it.each<FindingInterruption>([
    {
      name: "files changed before its check",
      onAuthorize: (setup) => {
        return writeFile(_getDatePath(setup), "changed\n");
      },
      reason: "changed between checks",
    },
    {
      name: "the files cannot be scanned after its check",
      onExecute: _breakScans,
      reason: "scan failed after check execution",
    },
    {
      name: "its check changed files and timed out",
      onExecute: (setup) => {
        return writeFile(_getDatePath(setup), "changed\n");
      },
      isTimeout: true,
      reason: "timed out",
    },
    {
      name: "its check timed out and the files cannot be scanned",
      onExecute: _breakScans,
      isTimeout: true,
      reason: "timed out",
    },
    {
      name: "the working directory moved",
      onAuthorize: async ({ fixture, harness }) => {
        harness.ctxHandle.ctx["cwd"] = join(fixture.cwd, "src");
      },
      reason: "switching away from the launch working directory",
    },
  ])("reports a fix as unverified when $name", async (interruption) => {
    const { setup, modelRequests } = await _runInterruptedFix(interruption);

    expect(modelRequests).toBe(0);
    expect(getBuildStatuses(setup.harness).at(-1)).toMatchObject({
      outcome: "unverified",
      reason: expect.stringContaining(interruption.reason),
    });
    expect(getBuildStatuses(setup.harness).at(-1)).not.toMatchObject({
      reason: expect.stringContaining("not reproduced"),
    });
  });

  it("reports a fix as unverified when an earlier check did not finish", async () => {
    const { harness } = await createBuildHarness({
      steps: [
        createBuildStep({
          checks: [_DATES, _FINDING],
          requiresFailing: _FINDING.id,
        }),
      ],
      bindOverrides: {
        runChecksFn: runChecks,
        createBashToolFn: _createBashToolWithTimeout(_DATES.command),
      },
    });

    const { modelRequests } = await runBuildPrompt({ harness });

    expect(modelRequests).toBe(0);
    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "unverified",
      reason: expect.stringContaining("timed out"),
    });
  });

  it("reports a fix as unverified when its check changed files", async () => {
    const { fixture, harness } = await createBuildHarness({
      steps: [
        createBuildStep({
          checks: [_FINDING],
          requiresFailing: _FINDING.id,
        }),
      ],
      bindOverrides: {
        runChecksFn: runChecks,
        createBashToolFn: () => {
          return {
            execute: async () => {
              await writeFile(join(fixture.cwd, "src", "date.ts"), "changed\n");
              return makeBashToolResult({ exitCode: 0, text: "ok" });
            },
          };
        },
      },
    });

    const { modelRequests } = await runBuildPrompt({ harness });

    expect(modelRequests).toBe(0);
    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      outcome: "unverified",
      reason: expect.stringContaining("changed during check execution"),
    });
  });
});

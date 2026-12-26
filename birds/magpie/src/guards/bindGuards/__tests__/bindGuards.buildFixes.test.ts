import { rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBuildStep } from "../../../delivery/buildChild/__tests__/buildChildTestHelpers.ts";
import { readEvidence } from "../../evidence/ledger/ledgerHelpers.ts";
import { makeBashToolResult } from "../../evidence/runChecks/__tests__/runChecksTestHelpers.ts";
import { runChecks } from "../../evidence/runChecks/runChecks.ts";
import type { CreateBashToolFunction } from "../../evidence/runChecks/runChecks.types.ts";
import { authorizeBuildCommand } from "../../safety/buildCommandPolicy/buildCommandPolicy.ts";
import {
  buildGuardSuite,
  createBuildHarness,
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

/**
 * Runs a fix whose finding check is interrupted, with the real check runner.
 */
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

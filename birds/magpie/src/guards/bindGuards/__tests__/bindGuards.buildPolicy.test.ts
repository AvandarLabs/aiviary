import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBuildStep } from "../../../delivery/buildChild/__tests__/buildChildTestHelpers.ts";
import { makeBashToolResult } from "../../evidence/runChecks/__tests__/runChecksTestHelpers.ts";
import { runChecks } from "../../evidence/runChecks/runChecks.ts";
import { makeBashEventFromCommand } from "../../safety/__tests__/safetyTestHelpers.ts";
import {
  buildGuardSuite,
  createBuildHarness,
  getBuildStatuses,
  runBuildPrompt,
} from "./bindGuardsBuildTestHelpers.ts";

afterEach(buildGuardSuite.cleanupAll);

const _GIT_WRITES = ["git commit --allow-empty -m done", "git push"];

describe("bindGuards build command policy", () => {
  it.each(_GIT_WRITES)("refuses %s from the model", async (command) => {
    const { harness } = await createBuildHarness({
      steps: [createBuildStep()],
    });

    const { toolOutcomes } = await runBuildPrompt({
      harness,
      toolCalls: [
        makeBashEventFromCommand(command),
        makeBashEventFromCommand("git status"),
      ],
    });

    expect(toolOutcomes).toEqual([
      {
        block: true,
        reason: expect.stringContaining("Magpie handles Git and publishing"),
      },
      undefined,
    ]);
    expect(harness.ctxHandle.confirm).not.toHaveBeenCalled();
  });

  it.each(_GIT_WRITES)("refuses %s as a declared check", async (command) => {
    const executeBash = vi.fn(async () => {
      return makeBashToolResult({ exitCode: 0, text: "ok" });
    });
    const { harness, openLedgerFn } = await createBuildHarness({
      steps: [
        createBuildStep({
          checks: [
            { id: "clean", command: "git status" },
            { id: "write", command },
          ],
        }),
      ],
      bindOverrides: {
        runChecksFn: runChecks,
        createBashToolFn: () => {
          return { execute: executeBash };
        },
      },
    });

    const { modelRequests } = await runBuildPrompt({ harness });

    expect(modelRequests).toBe(0);
    expect(executeBash).toHaveBeenCalledTimes(1);
    expect(harness.ctxHandle.confirm).not.toHaveBeenCalled();
    const ledger = await openLedgerFn.mock.results[0]?.value;
    expect(await readFile(ledger.path, "utf8")).toContain(
      '"failureKind":"denied"',
    );
    expect(getBuildStatuses(harness).at(-1)).toMatchObject({
      phase: "settled",
      outcome: "unverified",
    });
  });
});

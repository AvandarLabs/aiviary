import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { Check } from "../../../guards/evidence/declarations/declarationsHelpers.ts";
import type { SettledBuildStatus } from "../../conversation/buildConversation.types.ts";
import type { RunStepOptions } from "../runStep.types.ts";
import { DATES_CHECK, runFakeStep, getStop } from "./runStepTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("runStep doubts what the child says", () => {
  const _CHECKS: readonly Check[] = [DATES_CHECK];

  it.each<[string, Partial<SettledBuildStatus>, Partial<RunStepOptions>]>([
    ["omitted checks", { outcome: "omitted" }, { checks: _CHECKS }],
    ["a pass without checks", { outcome: "verified" }, {}],
    ["a measured model step", { outcome: "measured" }, {}],
    [
      "a verified measurement",
      { outcome: "verified" },
      { kind: "measurement", checks: _CHECKS, message: undefined },
    ],
    [
      "an unreproduced finding that nobody asked for",
      { outcome: "not-reproduced" },
      { checks: _CHECKS },
    ],
    ["a pass without a ledger", { outcome: "verified" }, { checks: _CHECKS }],
    [
      "a ledger that does not exist",
      {
        outcome: "verified",
        guardRunId: "0".repeat(32),
        ledgerSha256: "0".repeat(64),
      },
      { checks: _CHECKS },
    ],
    [
      "a snapshot that does not exist",
      { outcome: "omitted", guardRunId: "0".repeat(32) },
      {},
    ],
    [
      "a measurement without a snapshot",
      { outcome: "measured" },
      { kind: "measurement", message: undefined },
    ],
  ])("stops on %s", async (_label, status, request) => {
    const { context, close, result } = await runFakeStep({
      onStep: async () => {
        return status;
      },
      request,
    });

    expect((await getStop(result)).stage).toBe("T1");
    expect(close).toHaveBeenCalled();
    expect(context.getBuild().record.steps).toMatchObject([
      { outcome: "stopped" },
    ]);
  });

  it("stops when files changed without a snapshot", async () => {
    const { result } = await runFakeStep({
      onStep: async (cwd) => {
        await writeFile(join(cwd, "made.ts"), "new\n");
        return { outcome: "omitted" };
      },
    });

    expect((await getStop(result)).reason).toContain("made.ts");
  });

  it("does not accept an omitted step after an abort", async () => {
    const controller = new AbortController();
    const { result } = await runFakeStep({
      signal: controller.signal,
      onStep: async () => {
        controller.abort();
        return { outcome: "omitted" };
      },
    });

    expect((await getStop(result)).reason).toContain("aborted");
  });

  it("leaves the workspace as the step left it", async () => {
    const { context, result } = await runFakeStep({
      onStep: async (cwd) => {
        await writeFile(join(cwd, "src", "date.ts"), "half done\n");
        return { outcome: "verified" };
      },
    });
    await getStop(result);

    expect(
      await readFile(join(context.scope.cwd, "src", "date.ts"), "utf8"),
    ).toBe("half done\n");
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { createBuildStep } from "../../../delivery/buildChild/__tests__/buildChildTestHelpers.ts";
import {
  buildGuardSuite,
  createBuildHarness,
  emitRunStart,
  emitSessionStart,
  emitSettled,
  getBuildStatuses,
  runBuildPrompt,
} from "./bindGuardsBuildTestHelpers.ts";

afterEach(buildGuardSuite.cleanupAll);

describe("bindGuards build lifecycle", () => {
  it("reads no step before the child is ready", async () => {
    const { harness, readStep } = await createBuildHarness({
      steps: [createBuildStep()],
      emitSessionStart: false,
    });

    const { isHandled } = await runBuildPrompt({ harness });
    const { wasAborted } = await emitRunStart(harness);
    await emitSettled({ harness, aborted: true });

    expect(isHandled).toBe(true);
    expect(wasAborted).toBe(true);
    expect(readStep).not.toHaveBeenCalled();
    expect(getBuildStatuses(harness)).toEqual([]);
  });

  it.each([
    {
      name: "outside RPC mode",
      options: { mode: "tui" as const },
      message: "Build mode requires RPC execution.",
    },
    {
      name: "with other flags",
      options: {
        buildOverrides: {
          verifyLaunchFlags: () => {
            return { ok: false as const, reason: "The flags differ." };
          },
        },
      },
      message: "The flags differ.",
    },
    {
      name: "in another folder",
      options: { buildOverrides: { launchCwd: "/" } },
      message: "Build session cwd does not match pinned launch cwd.",
    },
  ])("refuses to start $name", async ({ options, message }) => {
    const { harness } = await createBuildHarness(options);

    expect(getBuildStatuses(harness)).toEqual([]);
    expect(harness.session.getFailure()).toMatchObject({
      code: "build-policy-failed",
      message,
    });
  });

  it("refuses a second session, a switch, and direct shell commands", async () => {
    const reloaded = await createBuildHarness();
    const switched = await createBuildHarness();
    const shelled = await createBuildHarness();

    await emitSessionStart({ harness: reloaded.harness, reason: "reload" });
    const switchResult = await switched.harness.ext.emit(
      "session_before_switch",
      { type: "session_before_switch", reason: "new" },
      switched.harness.ctxHandle.ctx,
    );
    const shellResult = await shelled.harness.ext.emit(
      "user_bash",
      { type: "user_bash", command: "git push" },
      shelled.harness.ctxHandle.ctx,
    );

    expect(switchResult).toEqual({ cancel: true });
    expect(shellResult).toMatchObject({ result: { exitCode: 1 } });
    const messages = [reloaded, switched, shelled].map(({ harness }) => {
      return harness.session.getFailure()?.message;
    });
    expect(messages).toEqual([
      "Magpie refused session replacement in build mode.",
      "Magpie refused session switching in build mode.",
      "Magpie refused direct bash execution in build mode.",
    ]);
  });

  it("cannot be mixed with declared checks or planning", async () => {
    const mixed = /cannot bind build mode together/;

    await expect(
      createBuildHarness({
        bindOverrides: {
          readChecks: async () => {
            return { selection: { kind: "omitted" }, launchCwd: "/" };
          },
        },
      }),
    ).rejects.toThrow(mixed);
    await expect(
      createBuildHarness({
        bindOverrides: {
          planning: { runId: "0".repeat(32), correlation: "0".repeat(32) },
        },
      }),
    ).rejects.toThrow(mixed);
  });
});

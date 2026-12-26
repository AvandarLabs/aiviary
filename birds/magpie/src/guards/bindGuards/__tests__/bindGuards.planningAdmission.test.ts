import { rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { enumerateDetailed } from "../../checkpoint/enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import { makeWorkspacePathFromInput } from "../../safety/workspacePathHelpers/workspacePathHelpers.ts";
import {
  PLANNING_TEST_CORRELATION,
  PLANNING_TEST_RUN_ID,
  runSerially,
} from "./bindGuardsPlanningReadTestHelpers.ts";
import {
  createDateWorkspaceFixture,
  createMixedDeniedBatch,
  createPlanningHarness,
  emitAssistantTurnEnd,
  emitToolCalls,
  expectZeroSideEffectCalls,
  getPlanStatuses,
  planningGuardSuite,
  seedAttackEntries,
  startPromptTurn,
  type ToolOutcomeRecord,
} from "./bindGuardsPlanningTestHelpers.ts";
import { makeReadToolCallFromPath } from "./bindGuardsTurnTestHelpers.ts";

afterEach(async () => {
  await planningGuardSuite.cleanupAll();
});

describe("bindGuards planning read-only admission", () => {
  it("blocks mixed write/edit/bash/unknown across prompts and continuations while allowing eligible stock reads with zero side-effect calls", async () => {
    const fixture = await createDateWorkspaceFixture({ git: true });
    const bundle = await createPlanningHarness({ fixture });
    const { harness } = bundle;

    expect(getPlanStatuses(harness)).toEqual([
      {
        version: 1,
        phase: "ready",
        runId: PLANNING_TEST_RUN_ID,
        correlation: PLANNING_TEST_CORRELATION,
        cwd: fixture.cwd,
        promptOrdinal: 0,
      },
    ]);

    await startPromptTurn({ harness, turnIndex: 0 });
    const blocked1 = await emitToolCalls({
      harness,
      calls: createMixedDeniedBatch("p1"),
    });
    expect(
      blocked1.map((result) => {
        return result?.block;
      }),
    ).toEqual([true, true, true, true]);

    const vccAndSearch = await emitToolCalls({
      harness,
      calls: [
        {
          type: "tool_call",
          toolCallId: "p1-vcc",
          toolName: "vcc_recall",
          input: { query: "date" },
        },
        {
          type: "tool_call",
          toolCallId: "p1-grep",
          toolName: "bash",
          input: { command: "grep -rn null src" },
        },
      ],
    });
    expect(
      vccAndSearch.map((result) => {
        return result?.block;
      }),
    ).toEqual([true, true]);

    const readCall = {
      type: "tool_call" as const,
      toolCallId: "p1-read-1",
      toolName: "read" as const,
      input: { path: "src/date.ts", offset: 1, limit: 1 },
    };
    const readSnapshot = structuredClone(readCall.input);
    expect(
      await harness.ext.emit("tool_call", readCall, harness.ctxHandle.ctx),
    ).toBeUndefined();
    expect(readCall.input).toEqual(readSnapshot);

    // Continuation within prompt 1 keeps read-only policy active and ordinal 1.
    await harness.ext.emit(
      "agent_end",
      { type: "agent_end", messages: [] },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "turn_start",
      { type: "turn_start", turnIndex: 1, timestamp: 0 },
      harness.ctxHandle.ctx,
    );
    const blockedCont = await emitToolCalls({
      harness,
      calls: createMixedDeniedBatch("p1-cont"),
    });
    expect(
      blockedCont.map((result) => {
        return result?.block;
      }),
    ).toEqual([true, true, true, true]);
    expect(
      await harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("p1-cont-read", "src/date.ts"),
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    await emitAssistantTurnEnd({ harness, turnIndex: 1, stopReason: "stop" });
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      harness.ctxHandle.ctx,
    );

    // Second prompt stays read-only and advances promptOrdinal to 2.
    await startPromptTurn({ harness, turnIndex: 0 });
    const blocked2 = await emitToolCalls({
      harness,
      calls: createMixedDeniedBatch("p2"),
    });
    expect(
      blocked2.map((result) => {
        return result?.block;
      }),
    ).toEqual([true, true, true, true]);
    expect(
      await harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("p2-read", "src/date.ts"),
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    await emitAssistantTurnEnd({ harness, turnIndex: 0, stopReason: "stop" });
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      harness.ctxHandle.ctx,
    );

    expect(getPlanStatuses(harness)).toEqual([
      {
        version: 1,
        phase: "ready",
        runId: PLANNING_TEST_RUN_ID,
        correlation: PLANNING_TEST_CORRELATION,
        cwd: fixture.cwd,
        promptOrdinal: 0,
      },
      {
        version: 1,
        phase: "settled",
        runId: PLANNING_TEST_RUN_ID,
        correlation: PLANNING_TEST_CORRELATION,
        cwd: fixture.cwd,
        promptOrdinal: 1,
      },
      {
        version: 1,
        phase: "settled",
        runId: PLANNING_TEST_RUN_ID,
        correlation: PLANNING_TEST_CORRELATION,
        cwd: fixture.cwd,
        promptOrdinal: 2,
      },
    ]);
    expectZeroSideEffectCalls(bundle);
  });

  it("blocks invalid paging, path aliases, links, directories, FIFO, ignored files, nested repos, dependencies, .env, and Git data", async () => {
    const fixture = await createDateWorkspaceFixture({ git: true });
    await seedAttackEntries(fixture);
    const bundle = await createPlanningHarness({ fixture });
    const { harness } = bundle;
    await startPromptTurn({ harness, turnIndex: 0 });

    const deniedPaths = [
      "../outside/outside.txt",
      "src/../src/date.ts",
      join(fixture.cwd, "src", "date.ts"),
      "/etc/passwd",
      "@src/date.ts",
      "src/\u00A0date.ts",
      "shot\u202FAM.txt",
      "shot AM.txt",
      "SRC/date.ts",
      "src/Date.ts",
      `file://${join(fixture.cwd, "src", "date.ts")}`,
      "~",
      "~/src/date.ts",
      "linkdir/date.ts",
      "link.ts",
      "hardlink.txt",
      "hard-source.txt",
      "src",
      ".",
      "named.fifo",
      "ignored.txt",
      "nested/inside.ts",
      "node_modules/pkg/index.js",
      ".env",
      ".env.local",
      ".git/HEAD",
      ".git/config",
    ];
    await runSerially({
      items: deniedPaths,
      step: async (badPath, index) => {
        const outcome = (await harness.ext.emit(
          "tool_call",
          makeReadToolCallFromPath(`bad-path-${index}`, badPath),
          harness.ctxHandle.ctx,
        )) as ToolOutcomeRecord | undefined;
        expect(outcome?.block, `Expected path to be blocked: ${badPath}`).toBe(
          true,
        );
        expect(typeof outcome?.reason).toBe("string");
      },
    });

    const badPagingInputs: Array<Record<string, unknown>> = [
      { path: "src/date.ts", offset: 0 },
      { path: "src/date.ts", offset: -1 },
      { path: "src/date.ts", offset: 1.5 },
      { path: "src/date.ts", offset: Number.NaN },
      { path: "src/date.ts", limit: 0 },
      { path: "src/date.ts", limit: -3 },
      { path: "src/date.ts", limit: 2.5 },
      { path: "src/date.ts", limit: Number.POSITIVE_INFINITY },
      { path: "src/date.ts", offset: "1" },
      { path: "src/date.ts", file_path: "src/date.ts" },
    ];
    await runSerially({
      items: badPagingInputs,
      step: async (input, index) => {
        const outcome = (await harness.ext.emit(
          "tool_call",
          {
            type: "tool_call",
            toolCallId: `bad-paging-${index}`,
            toolName: "read",
            input,
          },
          harness.ctxHandle.ctx,
        )) as ToolOutcomeRecord | undefined;
        expect(outcome?.block).toBe(true);
      },
    });

    expect(
      await harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("good-read", "src/date.ts"),
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expectZeroSideEffectCalls(bundle);
  });

  it("blocks target swaps while awaiting admission and converts admission errors into explicit blocks", async () => {
    const fixture = await createDateWorkspaceFixture({ git: false });
    await writeFile(
      join(fixture.outsideDir, "secret.txt"),
      "top-secret\n",
      "utf8",
    );
    const targetFile = join(fixture.cwd, "src", "date.ts");
    let swapStage:
      | "none"
      | "symlink-after-enum"
      | "inode-after-pi-read"
      | "throw" = "symlink-after-enum";

    const bundle = await createPlanningHarness({
      fixture,
      planningOverrides: {
        enumerateDetailedFn: async (enumOptions) => {
          if (swapStage === "throw") {
            throw new Error("simulated enumeration failure");
          }
          const result = await enumerateDetailed(enumOptions);
          if (swapStage === "symlink-after-enum") {
            await unlink(targetFile);
            await symlink(join(fixture.outsideDir, "secret.txt"), targetFile);
          }
          return result;
        },
        makeWorkspacePathFromInputFn: async (pathOptions) => {
          const result = await makeWorkspacePathFromInput(pathOptions);
          if (swapStage === "inode-after-pi-read") {
            const replacement = join(fixture.cwd, "src", "replacement.tmp");
            await writeFile(replacement, "swapped-inode\n", "utf8");
            await rename(replacement, targetFile);
          }
          return result;
        },
      },
    });
    const { harness } = bundle;
    await startPromptTurn({ harness, turnIndex: 0 });

    const symlinkSwapOutcome = (await harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("swap-symlink", "src/date.ts"),
      harness.ctxHandle.ctx,
    )) as ToolOutcomeRecord | undefined;
    expect(symlinkSwapOutcome?.block).toBe(true);

    // Restore regular file and test inode swap after pi-read resolution.
    await unlink(targetFile);
    await writeFile(
      targetFile,
      "export function parseDate() { return null; }\n",
      "utf8",
    );
    swapStage = "inode-after-pi-read";
    const inodeSwapOutcome = (await harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("swap-inode", "src/date.ts"),
      harness.ctxHandle.ctx,
    )) as ToolOutcomeRecord | undefined;
    expect(inodeSwapOutcome?.block).toBe(true);

    // Unexpected errors must return explicit block, never throw.
    swapStage = "throw";
    const throwOutcome = (await harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("throw-err", "src/date.ts"),
      harness.ctxHandle.ctx,
    )) as ToolOutcomeRecord | undefined;
    expect(throwOutcome?.block).toBe(true);
    expect(typeof throwOutcome?.reason).toBe("string");
    expectZeroSideEffectCalls(bundle);
  });
});

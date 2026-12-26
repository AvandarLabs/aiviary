import { afterEach, describe, expect, it } from "vitest";
import { MAX_UNCHANGED_TURNS } from "../bindGuards.types.ts";
import { createRun } from "../createRun/createRun.ts";
import { makeHandBackFromRun } from "../makeHandBackFromRun.ts";
import {
  asExtensionContext,
  createGuardSuiteTracker,
  createGuardTestContext,
  createGuardTestHarness,
  createStubCheckpoint,
  createStubWorkspace,
} from "./bindGuardsTestHelpers.ts";
import {
  emitTurnWithTools,
  makeReadToolCallFromPath,
} from "./bindGuardsTurnTestHelpers.ts";

const suite = createGuardSuiteTracker();

afterEach(async () => {
  await suite.cleanupAll();
});

/** Creates a stubbed progress harness replaying `observationsQueue`. */
async function _startObservationHarness(
  options: Readonly<{
    observationsQueue: Array<"changed" | "unchanged" | "unknown">;
    deltaResult?: { added: number; changed: number; deleted: number };
  }>,
) {
  const {
    observationsQueue,
    deltaResult = { added: 1, changed: 0, deleted: 0 },
  } = options;
  const checkpointStub = createStubCheckpoint({
    observeImpl: async () => {
      return observationsQueue.shift() ?? "unchanged";
    },
    deltaImpl: async () => {
      return deltaResult;
    },
  });
  const harness = await createGuardTestHarness({
    mode: "rpc",
    bindOverrides: {
      createWorkspaceFn: async () => {
        return createStubWorkspace();
      },
      authorizeFn: async () => {
        return {
          block: false,
          target: { path: "/tmp/seed.txt", exists: false },
        };
      },
      captureFn: async () => {
        return checkpointStub.checkpoint;
      },
    },
  });
  suite.trackSession(harness.session);
  await harness.ext.emit(
    "before_agent_start",
    { type: "before_agent_start" },
    harness.ctxHandle.ctx,
  );
  await emitTurnWithTools({
    ext: harness.ext,
    ctx: harness.ctxHandle.ctx,
    turnIndex: 0,
    toolCalls: [
      {
        type: "tool_call",
        toolCallId: "seed-write",
        toolName: "write",
        input: { path: "seed.txt", content: "v1\n" },
      },
    ],
  });
  return harness;
}

describe("makeHandBackFromRun formatting and unknown scan tracking", () => {
  it("escapes control, ANSI, and bidi characters in paths and reports unknown deltas safely", async () => {
    const ctxHandle = createGuardTestContext({ mode: "print" });
    let nowMs = 1_000;
    const run = createRun({
      ctx: asExtensionContext(ctxHandle.ctx),
      now: () => {
        return nowMs;
      },
    });
    const dirtyDirectory = "/tmp/guards/run-\x1b[31m\n\u202eevil";
    await run.ensureCheckpoint({
      workspace: createStubWorkspace(),
      captureFn: async () => {
        return createStubCheckpoint({
          directory: dirtyDirectory,
          observeImpl: async () => {
            return "unknown";
          },
          deltaImpl: async () => {
            return "unknown";
          },
        }).checkpoint;
      },
    });
    run.recordTurnStart();
    run.recordToolTurnProgress("unknown");
    run.incrementSafetyBlocks();
    nowMs = 13_500;
    run.stop("unchanged-turns");

    const frozenBeforeDelay = run.freeze();
    nowMs = 999_000;
    const report = await makeHandBackFromRun(run);

    expect(frozenBeforeDelay.elapsedMs).toBe(12_500);
    expect(report.message).toContain("elapsed=12.5s");
    expect(report.message).toContain("turns=1/100");
    expect(report.message).toContain("unchanged=1/20 (unknown_scans=1)");
    expect(report.message).toContain("repetition_blocks=0, safety_blocks=1");
    expect(report.message).toContain("baseline delta=unknown");
    expect(report.message).toContain("checks unverified");
    const hasUnsafeControl = (text: string): boolean => {
      return [...text].some((character) => {
        const code = character.codePointAt(0) ?? 0;
        return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x202e;
      });
    };
    expect(report.message).toContain("\\x1b[31m\\n\\u202eevil");
    expect(hasUnsafeControl(report.message)).toBe(false);
    expect(hasUnsafeControl(report.fix)).toBe(false);
    expect(report.fix).toContain("manifest.json");
  });

  it("counts unknown scans toward the 20-turn limit and reports nonzero unknown_scans even when final delta succeeds", async () => {
    const queue: Array<"changed" | "unchanged" | "unknown"> = [
      "changed",
      ...Array.from({ length: 17 }, (): "unchanged" => {
        return "unchanged";
      }),
      "unknown",
      "unknown",
      "unknown",
    ];
    const harness = await _startObservationHarness({
      observationsQueue: queue,
      deltaResult: { added: 1, changed: 0, deleted: 0 },
    });

    for (let index = 1; index <= 19; index += 1) {
      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: index,
        toolCalls: [makeReadToolCallFromPath(`r-${index}`, `f-${index}.txt`)],
      });
    }
    expect(harness.ctxHandle.abort).not.toHaveBeenCalled();

    await emitTurnWithTools({
      ext: harness.ext,
      ctx: harness.ctxHandle.ctx,
      turnIndex: 20,
      toolCalls: [makeReadToolCallFromPath("r-20", "f-20.txt")],
    });
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
    expect(message).toContain(
      "unchanged tool-turn budget exhausted (20 turns without verified progress)",
    );
    expect(message).toContain("unchanged=20/20 (unknown_scans=3)");
    expect(message).toContain("baseline delta: added=1, changed=0, deleted=0");
  });

  it("resets unknown scan count on verified progress and omits unknown_scans for verified unchanged streaks", async () => {
    const queue: Array<"changed" | "unchanged" | "unknown"> = [
      "changed",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
      "changed",
      ...Array.from({ length: MAX_UNCHANGED_TURNS }, (): "unchanged" => {
        return "unchanged";
      }),
    ];
    const harness = await _startObservationHarness({
      observationsQueue: queue,
    });

    for (let index = 1; index <= 5; index += 1) {
      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: index,
        toolCalls: [
          makeReadToolCallFromPath(`pre-${index}`, `pre-${index}.txt`),
        ],
      });
    }
    expect(harness.ctxHandle.abort).not.toHaveBeenCalled();

    for (let index = 6; index < 6 + MAX_UNCHANGED_TURNS; index += 1) {
      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: index,
        toolCalls: [
          makeReadToolCallFromPath(`post-${index}`, `post-${index}.txt`),
        ],
      });
    }
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
    expect(message).toContain(
      "unchanged tool-turn budget exhausted (20 unchanged turns)",
    );
    expect(message).toContain("unchanged=20/20");
    expect(message).not.toContain("unknown_scans");
  });

  it("resets unknown scan count on verified progress so later streaks count only post-reset unknowns", async () => {
    const queue: Array<"changed" | "unchanged" | "unknown"> = [
      "changed",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
      "changed",
      ...Array.from({ length: 18 }, (): "unchanged" => {
        return "unchanged";
      }),
      "unknown",
      "unknown",
    ];
    const harness = await _startObservationHarness({
      observationsQueue: queue,
    });

    for (let index = 1; index < 6 + MAX_UNCHANGED_TURNS; index += 1) {
      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: index,
        toolCalls: [
          makeReadToolCallFromPath(`mix-${index}`, `mix-${index}.txt`),
        ],
      });
    }
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
    expect(message).toContain(
      "unchanged tool-turn budget exhausted (20 turns without verified progress)",
    );
    expect(message).toContain("unchanged=20/20 (unknown_scans=2)");
  });

  it("includes nonzero unknown_scans when stopping for another reason and omits it for verified unchanged turns", async () => {
    const ctxHandle = createGuardTestContext({ mode: "print" });
    const unknownRun = createRun({
      ctx: asExtensionContext(ctxHandle.ctx),
      now: () => {
        return 1_000;
      },
    });
    unknownRun.recordToolTurnProgress("unchanged");
    unknownRun.recordToolTurnProgress("unknown");
    unknownRun.recordToolTurnProgress("unknown");
    unknownRun.stop("wall-time");
    expect((await makeHandBackFromRun(unknownRun)).message).toContain(
      "unchanged=3/20 (unknown_scans=2)",
    );

    const verifiedRun = createRun({
      ctx: asExtensionContext(ctxHandle.ctx),
      now: () => {
        return 1_000;
      },
    });
    verifiedRun.recordToolTurnProgress("unchanged");
    verifiedRun.recordToolTurnProgress("unchanged");
    verifiedRun.stop("wall-time");
    const verifiedReport = await makeHandBackFromRun(verifiedRun);
    expect(verifiedReport.message).toContain("unchanged=2/20");
    expect(verifiedReport.message).not.toContain("unknown_scans");
  });
});

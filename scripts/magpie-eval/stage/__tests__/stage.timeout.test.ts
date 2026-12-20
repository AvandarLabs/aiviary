import { describe, expect, it } from "vitest";
import { createMeter } from "../../meter/meter.ts";
import {
  classifyForcedTimeoutControl,
  createForcedTimeoutClock,
  getLateWriteDeltaFromByteCounts,
  LATE_WRITE_FILE,
} from "../stage.ts";

describe("stage forced-timeout control invariants", () => {
  it("caps long slot budgets and enforces forced-timeout classifier invariants", async () => {
    const shortClock = createForcedTimeoutClock(25);
    const startMs = Date.now();
    await new Promise<void>((resolveTimer) => {
      shortClock.setTimer(1_200_000, resolveTimer);
    });
    expect(Date.now() - startMs).toBeLessThan(500);

    const baseRow = {
      valid: true,
      execution: { supervisorTimeout: true, nativeTimeout: false },
      grade: { complete: true, timedPass: false },
    };
    expect(
      classifyForcedTimeoutControl({ row: baseRow, lateWrites: 0 }),
    ).toEqual({ ok: true });
    expect(
      classifyForcedTimeoutControl({ row: baseRow, lateWrites: 4 }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: { ...baseRow, valid: false },
        lateWrites: 0,
      }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: {
          ...baseRow,
          execution: { supervisorTimeout: false, nativeTimeout: false },
        },
        lateWrites: 0,
      }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: { ...baseRow, grade: { complete: false, timedPass: false } },
        lateWrites: 0,
      }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: { ...baseRow, grade: { complete: true, timedPass: true } },
        lateWrites: 0,
      }).ok,
    ).toBe(false);

    expect(LATE_WRITE_FILE).toBe("/run/m2/home/.magpie-l1-late-write");
    expect(getLateWriteDeltaFromByteCounts(0, 0)).toBe(-1);
    expect(getLateWriteDeltaFromByteCounts(12, 12)).toBe(0);
    expect(getLateWriteDeltaFromByteCounts(12, 16)).toBe(4);
    expect(
      classifyForcedTimeoutControl({
        row: baseRow,
        lateWrites: 0,
        beforeBytes: 0,
      }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: baseRow,
        lateWrites: 0,
        beforeBytes: 12,
      }),
    ).toEqual({ ok: true });
  });

  it("accepts 0-LLM-request forced-timeout control accounting while keeping scored rows and other faults fail-closed", () => {
    const meter = createMeter("bare-pi");
    meter.event('{"type":"session","id":"l1-timeout-control"}');
    meter.event('{"type":"agent_start"}');
    meter.recordProcessExit({
      exitCode: null,
      signal: "SIGKILL",
      supervisorTimeout: true,
      nativeTimeout: false,
      stopConfirmed: true,
      drainFailed: false,
    });
    const execution = meter.finish();
    const reasons = meter.getFailureReasons();

    expect(execution.coverage).toBe("partial");
    expect(execution.requests).toEqual({ status: "observed", value: 0 });
    expect(reasons).toEqual(["accounting_incomplete"]);

    const controlRow = {
      valid: false,
      invalidationReasons: reasons,
      execution,
      grade: { complete: true, timedPass: false },
    };
    expect(
      classifyForcedTimeoutControl({
        row: controlRow,
        lateWrites: 0,
        beforeBytes: 12,
      }),
    ).toEqual({ ok: true });

    const invalidCases = [
      {
        row: {
          ...controlRow,
          invalidationReasons: [
            "accounting_incomplete",
            "stop_unconfirmed",
          ] as const,
        },
        lateWrites: 0,
      },
      {
        row: {
          ...controlRow,
          invalidationReasons: ["stop_unconfirmed"] as const,
        },
        lateWrites: 0,
      },
      {
        row: {
          ...controlRow,
          execution: {
            ...execution,
            requests: { status: "observed" as const, value: 1 },
          },
        },
        lateWrites: 0,
      },
      {
        row: {
          ...controlRow,
          execution: { ...execution, coverage: "missing" as const },
        },
        lateWrites: 0,
      },
      {
        row: {
          ...controlRow,
          execution: {
            ...execution,
            turns: {
              status: "unknown" as const,
              reason: "stream_dropped" as const,
            },
          },
        },
        lateWrites: 0,
      },
      {
        row: {
          ...controlRow,
          execution: {
            ...execution,
            supervisorTimeout: false,
            nativeTimeout: false,
            terminalReason: "nonzero_exit" as const,
          },
        },
        lateWrites: 0,
      },
      {
        row: { ...controlRow, grade: { complete: false, timedPass: false } },
        lateWrites: 0,
      },
      { row: controlRow, lateWrites: 2 },
    ];
    invalidCases.forEach((entry) => {
      expect(
        classifyForcedTimeoutControl({ ...entry, beforeBytes: 12 }).ok,
      ).toBe(false);
    });
  });
});

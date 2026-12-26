import { describe, expect, it } from "vitest";
import type { BuildStatus } from "../buildChild.types.ts";
import {
  formatBuildStatusText,
  parseBuildStatusText,
} from "./buildStatusHelpers.ts";
import {
  BUILD_TEST_ID,
  BUILD_TEST_NONCE,
} from "../__tests__/buildChildTestHelpers.ts";

const _READY: BuildStatus = {
  phase: "ready",
  buildId: BUILD_TEST_ID,
  nonce: BUILD_TEST_NONCE,
  cwd: "/project",
};
const _SNAPSHOT: BuildStatus = {
  ..._READY,
  phase: "snapshot",
  stepNumber: 2,
  guardRunId: "0".repeat(32),
};
const _SETTLED: BuildStatus = {
  ..._READY,
  phase: "settled",
  stepNumber: 2,
  outcome: "failed",
  guardRunId: "0".repeat(32),
  reason: "Check dates failed.",
};

describe("buildStatusHelpers", () => {
  it.each([
    _READY,
    _SNAPSHOT,
    _SETTLED,
    {
      ..._SETTLED,
      outcome: "stopped" as const,
      guardStop: "turn-limit" as const,
    },
  ])("round-trips a $phase status", (status) => {
    const statusText = formatBuildStatusText(status);
    expect(parseBuildStatusText(statusText)).toEqual(status);
  });

  it.each([
    { name: "a relative folder", status: { ..._READY, cwd: "project" } },
    { name: "a short nonce", status: { ..._READY, nonce: "abc" } },
    { name: "an extra field", status: { ..._READY, stepNumber: 1 } },
    {
      name: "a snapshot without a run",
      status: { ..._SNAPSHOT, guardRunId: undefined },
    },
    { name: "step zero", status: { ..._SETTLED, stepNumber: 0 } },
    { name: "an unknown outcome", status: { ..._SETTLED, outcome: "ok" } },
    { name: "an unknown guard", status: { ..._SETTLED, guardStop: "tired" } },
    {
      name: "a long reason",
      status: { ..._SETTLED, reason: "x".repeat(1025) },
    },
  ])("refuses $name", ({ status }) => {
    expect(parseBuildStatusText(JSON.stringify(status))).toBeUndefined();
  });

  it.each([undefined, 1, "", "{"])("refuses %j", (rawText) => {
    expect(parseBuildStatusText(rawText)).toBeUndefined();
  });
});

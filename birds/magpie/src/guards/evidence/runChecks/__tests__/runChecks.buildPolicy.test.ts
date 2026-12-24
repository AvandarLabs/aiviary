import { afterEach, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { createFakeSafetyContext } from "../../../safety/__tests__/safetyTestHelpers.ts";
import { authorizeBuildCommand } from "../../../safety/buildCommandPolicy/buildCommandPolicy.ts";
import { runChecks } from "../runChecks.ts";
import {
  createCheckRunHarness,
  makeBashToolResult,
  readLedgerResults,
} from "./runChecksTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

it("never runs a declared check that a build refuses", async () => {
  const harness = await createCheckRunHarness({
    checks: [
      { id: "clean", command: "git diff --exit-code" },
      { id: "release", command: "npm test && npm publish" },
    ],
  });
  const { ctx, confirm } = createFakeSafetyContext({
    cwd: harness.workspace.cwd,
    confirm: async () => {
      return true;
    },
  });
  const execute = vi.fn(async () => {
    return makeBashToolResult({ exitCode: 0, text: "ok" });
  });

  const pass = await runChecks({
    run: harness.run,
    ledger: harness.ledger,
    phase: "baseline",
    attempt: 0,
    ctx,
    authorize: authorizeBuildCommand,
    remainingMs: () => {
      return 60_000;
    },
    isCurrent: () => {
      return true;
    },
    createBashTool: () => {
      return { execute };
    },
  });

  expect(pass).toMatchObject({ complete: false, failureKind: "denied" });
  const rows = await readLedgerResults(harness.ledger.path);
  expect(
    rows.map(({ id, exitCode, failureKind }) => {
      return { id, exitCode, failureKind };
    }),
  ).toEqual([
    { id: "clean", exitCode: 0, failureKind: undefined },
    { id: "release", exitCode: undefined, failureKind: "denied" },
  ]);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(confirm).not.toHaveBeenCalled();
  await harness.ledger.close();
});

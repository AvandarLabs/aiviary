import { link, open, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { PlanStoreIo, SavedPlan } from "../../store/store.types.ts";
import { readPlan } from "../../store/storeHelpers.ts";
import {
  writeDatesFile,
  wrapFileHandle,
} from "../../store/__tests__/storeFixtureHelpers.ts";
import {
  createPendingPlan,
  createPlanHarness,
  createRealBaselineRun,
} from "../../store/__tests__/storeTestHelpers.ts";
import * as workspaceHelpers from "../../workspace/workspaceHelpers.ts";
import { decidePlan } from "../decisionHelpers.ts";
import type { DecidePlanOptions } from "../decision.types.ts";

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupCheckpointTestFixtures();
});

function _createStageIo(
  options: Readonly<{
    onOpen?: () => Promise<void>;
    onSync?: () => Promise<void>;
  }>,
): PlanStoreIo {
  return {
    open: async (filePath, flags, mode) => {
      const handle = await open(filePath, flags, mode);
      if (!String(filePath).includes(".decision-")) {
        return handle;
      }
      await options.onOpen?.();
      return wrapFileHandle({
        handle,
        onSync: async () => {
          await options.onSync?.();
          await handle.sync();
        },
      });
    },
  };
}

function _createApprovalOptions(
  pending: Readonly<SavedPlan>,
): Pick<DecidePlanOptions, "expected" | "decision" | "digest" | "source"> {
  return {
    expected: pending,
    decision: "approved" as const,
    digest: pending.draftSha256 ?? "",
    source: "flag" as const,
  };
}

describe("decision staging revalidation", () => {
  it("rejects a persistent same-size tracked edit made when the decision temp opens", async () => {
    const harness = await createPlanHarness({ git: true });
    const pending = await createPendingPlan({ scope: harness.scope });
    const io = _createStageIo({
      onOpen: async () => {
        await writeFile(harness.datePath, "return true\n", "utf8");
      },
    });
    await expect(
      decidePlan({
        scope: harness.scope,
        ..._createApprovalOptions(pending),
        io,
      }),
    ).rejects.toThrow(/tree drifted.*--magpie-plan/i);
    expect(await readdir(join(harness.home, "plans", pending.runId))).toEqual([
      "draft.json",
      "progress.json",
    ]);
    const saved = await readPlan({ scope: harness.scope, id: pending.runId });
    expect(saved.state).toBe("pending");
    expect(saved.receipt).toBeUndefined();
  });

  it("rejects historical evidence removed before syncing the staged decision", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeDatesFile(fixture.cwd);
    const scope = await workspaceHelpers.createPlanningScope({
      cwd: fixture.cwd,
      home: fixture.birdHome,
      create: false,
    });
    const { baseline, runDirectory } = await createRealBaselineRun({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
      scope,
    });
    const pending = await createPendingPlan({ scope, baseline });
    const io = _createStageIo({
      onSync: async () => {
        await unlink(join(runDirectory, "ledger.jsonl"));
      },
    });
    await expect(
      decidePlan({ scope, ..._createApprovalOptions(pending), io }),
    ).rejects.toThrow(/baseline failed revalidation.*--magpie-plan/i);
    expect(
      await readdir(join(fixture.birdHome, "plans", pending.runId)),
    ).toEqual(["draft.json", "progress.json"]);
    const saved = await readPlan({ scope, id: pending.runId });
    expect(saved.state).toBe("pending");
    expect(saved.receipt).toBeUndefined();
  });

  it("scans once and publishes one decision when staging leaves the workspace unchanged", async () => {
    const harness = await createPlanHarness({ git: true });
    const pending = await createPendingPlan({ scope: harness.scope });
    const scan = vi.spyOn(workspaceHelpers, "scanPlanTree");
    const linkFile = vi.fn(link);
    const approved = await decidePlan({
      scope: harness.scope,
      ..._createApprovalOptions(pending),
      io: { link: linkFile },
    });
    expect(approved.receipt?.decision).toBe("approved");
    expect(scan).toHaveBeenCalledTimes(1);
    expect(linkFile).toHaveBeenCalledTimes(1);
    expect(await readdir(join(harness.home, "plans", pending.runId))).toEqual([
      "decision.json",
      "draft.json",
      "progress.json",
    ]);
  });
});

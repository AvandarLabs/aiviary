import { chmod, lstat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  DATES_DECLARATIONS,
  FIXED_NOW,
  pathExists,
  writeDatesFile,
} from "../../store/__tests__/storeFixtureHelpers.ts";
import {
  createPendingPlan,
  createPlanHarness,
  createRealBaselineRun,
} from "../../store/__tests__/storeTestHelpers.ts";
import { DECISION_FILENAME } from "../../store/store.constants.ts";
import { readPlan } from "../../store/storeHelpers.ts";
import { createPlanningScope } from "../../workspace/workspaceHelpers.ts";
import { decidePlan, revalidatePlan } from "../decisionHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("decision race, workspace drift, and historical baseline checks", () => {
  it("serializes racing approval against decline so exactly one decision wins", async () => {
    const harness = await createPlanHarness();
    const pending = await createPendingPlan({ scope: harness.scope });
    const digest = pending.draftSha256 ?? "";

    const results = await Promise.allSettled([
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "flag",
      }),
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "declined",
        digest,
        source: "terminal",
      }),
    ]);

    expect(
      results.filter((result) => {
        return result.status === "fulfilled";
      }),
    ).toHaveLength(1);
    expect(
      results.filter((result) => {
        return result.status === "rejected";
      }),
    ).toHaveLength(1);

    const winner = results.find((result) => {
      return result.status === "fulfilled";
    });
    expect(winner?.status).toBe("fulfilled");
    if (winner?.status !== "fulfilled") {
      return;
    }
    const reread = await readPlan({
      scope: harness.scope,
      id: pending.runId,
    });
    expect(reread.state).toBe(winner.value.state);
    expect(reread.decision).toEqual(winner.value.decision);
    if (reread.state === "approved") {
      expect(reread.receipt).toEqual(reread.decision);
    } else {
      expect(reread.state).toBe("declined");
      expect(reread.receipt).toBeUndefined();
    }
    const decisionPath = join(
      harness.home,
      "plans",
      pending.runId,
      DECISION_FILENAME,
    );
    const decisionStats = await lstat(decisionPath, { bigint: true });
    expect(Number(decisionStats.mode & 0o7777n)).toBe(0o600);
    expect(decisionStats.nlink).toBe(1n);
  });

  it("rejects crossed cwd, file drift, and new ignore rules hiding initially visible files with new-run remedy", async () => {
    const harness = await createPlanHarness({ git: true });
    const notesPath = join(harness.cwd, "notes.txt");
    await writeFile(notesPath, "initial-note\n", "utf8");
    await chmod(notesPath, 0o644);
    await chmod(harness.datePath, 0o644);

    const pending = await createPendingPlan({ scope: harness.scope });
    const digest = pending.draftSha256 ?? "";

    // Crossed cwd using the same bird home.
    const otherFixture = await createCheckpointTempFixture();
    await writeDatesFile(otherFixture.cwd);
    const crossedScope = await createPlanningScope({
      cwd: otherFixture.cwd,
      home: harness.home,
      create: false,
    });
    await expect(
      readPlan({ scope: crossedScope, id: pending.runId }),
    ).rejects.toThrow(/cwd|workspace|--magpie-plan/i);
    await expect(
      decidePlan({
        scope: crossedScope,
        expected: pending,
        decision: "approved",
        digest,
        source: "flag",
      }),
    ).rejects.toThrow(/cwd|workspace|--magpie-plan/i);

    // Same-size edit preserving mtime is caught on revalidatePlan & decidePlan.
    const originalStats = await lstat(harness.datePath);
    await writeFile(harness.datePath, "return zero\n", "utf8");
    await utimes(harness.datePath, originalStats.atime, originalStats.mtime);
    await expect(
      revalidatePlan({ scope: harness.scope, plan: pending }),
    ).rejects.toThrow(/drift|--magpie-plan/i);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "flag",
      }),
    ).rejects.toThrow(/drift|--magpie-plan/i);
    await writeFile(harness.datePath, "return null\n", "utf8");
    await chmod(harness.datePath, 0o644);
    await expect(
      revalidatePlan({ scope: harness.scope, plan: pending }),
    ).resolves.toBeUndefined();

    // Approve a Git-backed pending plan and verify workspace.git in receipt.
    const gitPending = await createPendingPlan({ scope: harness.scope });
    const gitApproved = await decidePlan({
      scope: harness.scope,
      expected: gitPending,
      decision: "approved",
      digest: gitPending.draftSha256 ?? "",
      source: "flag",
      now: () => {
        return FIXED_NOW;
      },
    });
    expect(gitApproved.state).toBe("approved");
    expect(gitApproved.receipt?.workspace.sourceMode).toBe("git");
    expect(gitApproved.receipt?.workspace.git).toEqual(
      gitPending.progress.tree.git,
    );

    // New ignore rule hiding an initially visible file must NOT hide edits.
    await writeFile(
      join(harness.cwd, ".git", "info", "exclude"),
      "notes.txt\n",
      "utf8",
    );
    await writeFile(notesPath, "edited-after-ignore\n", "utf8");
    await expect(
      revalidatePlan({ scope: harness.scope, plan: pending }),
    ).rejects.toThrow(/drift|--magpie-plan/i);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "flag",
      }),
    ).rejects.toThrow(/drift|--magpie-plan/i);
    expect(
      await pathExists(
        join(harness.home, "plans", pending.runId, DECISION_FILENAME),
      ),
    ).toBe(false);
  });

  it("revalidates pinned historical baseline and rejects lost history with a new-run remedy", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeDatesFile(fixture.cwd);
    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: fixture.birdHome,
      create: false,
    });
    const { baseline, runDirectory } = await createRealBaselineRun({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
      scope,
    });

    const pending = await createPendingPlan({
      scope,
      declarations: DATES_DECLARATIONS,
      baseline,
    });
    await expect(
      revalidatePlan({ scope, plan: pending }),
    ).resolves.toBeUndefined();

    // Delete historical baseline ledger (lost history).
    await unlink(join(runDirectory, "ledger.jsonl"));
    await expect(revalidatePlan({ scope, plan: pending })).rejects.toThrow(
      /baseline|history|--magpie-plan/i,
    );
    await expect(
      decidePlan({
        scope,
        expected: pending,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
      }),
    ).rejects.toThrow(/baseline|history|--magpie-plan/i);
  });
});

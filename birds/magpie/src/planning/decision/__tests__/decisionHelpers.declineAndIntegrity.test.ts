import {
  chmod,
  copyFile,
  mkdir,
  open,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  EMPTY_DECLARATIONS,
  FIXED_NOW,
  makeDraftFixture,
  pathExists,
} from "../../store/__tests__/storeFixtureHelpers.ts";
import {
  createInitialProgress,
  createPendingPlan,
  createPlanHarness,
} from "../../store/__tests__/storeTestHelpers.ts";
import type {
  PlanProgressInput,
  PlanStoreIo,
} from "../../store/store.types.ts";
import {
  DECISION_FILENAME,
  PROGRESS_FILENAME,
} from "../../store/storeConstants.ts";
import {
  allocatePlanRunId,
  publishDraft,
  readPlan,
  saveProgress,
} from "../../store/storeHelpers.ts";
import { decidePlan } from "../decisionHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("decline handling, forbidden fields, mid-read swaps, and targets", () => {
  it("declines cleanly without yielding a receipt, rejects forbidden fields, mid-read parent swaps, and ineligible targets", async () => {
    const harness = await createPlanHarness();

    // Lookup never creates plans/ when missing.
    const missingId = allocatePlanRunId();
    await expect(
      readPlan({ scope: harness.scope, id: missingId }),
    ).rejects.toThrow();
    expect(await pathExists(join(harness.home, "plans"))).toBe(false);

    // Reject extra forbidden fields (rawRpc / draftPin).
    const initial = await createInitialProgress({ scope: harness.scope });
    await expect(
      saveProgress({
        scope: harness.scope,
        progress: {
          ...initial,
          rawRpc: "forbidden",
        } as unknown as PlanProgressInput,
      }),
    ).rejects.toThrow();
    await expect(
      saveProgress({
        scope: harness.scope,
        progress: {
          ...initial,
          draftPin: {
            identity: { dev: "1", ino: "2" },
            sha256: "a".repeat(64),
          },
        } as unknown as PlanProgressInput,
      }),
    ).rejects.toThrow();

    // Reject early forged decision.json on disk before draft publication.
    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });
    const earlyDecisionPath = join(
      harness.home,
      "plans",
      created.runId,
      DECISION_FILENAME,
    );
    await writeFile(earlyDecisionPath, '{"version":1}\n', { mode: 0o600 });
    await chmod(earlyDecisionPath, 0o600);
    await expect(
      readPlan({ scope: harness.scope, id: created.runId }),
    ).rejects.toThrow(/unexpected|unreferenced/i);
    await unlink(earlyDecisionPath);

    // Reject reusing an existing runId for a new run creation.
    await expect(
      saveProgress({
        scope: harness.scope,
        progress: initial,
      }),
    ).rejects.toThrow(/already exists/i);

    // Clean decline produces no receipt and refuses replay.
    const pending = await createPendingPlan({ scope: harness.scope });
    const declined = await decidePlan({
      scope: harness.scope,
      expected: pending,
      decision: "declined",
      digest: pending.draftSha256 ?? "",
      source: "terminal",
      now: () => {
        return FIXED_NOW;
      },
    });
    expect(declined.state).toBe("declined");
    expect(declined.decision?.decision).toBe("declined");
    expect(declined.receipt).toBeUndefined();
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: declined,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
      }),
    ).rejects.toThrow(/already|--magpie-plan/i);

    // Mid-operation parent directory swap during readPlan fails closed.
    const runDir = join(harness.home, "plans", declined.runId);
    const backupDir = join(harness.root, "mid-swap-backup");
    let didSwap = false;
    const midReadSwapIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (!didSwap && String(filePath).endsWith(PROGRESS_FILENAME)) {
          didSwap = true;
          await rename(runDir, backupDir);
          await mkdir(runDir, { mode: 0o700 });
          await copyFile(
            join(backupDir, PROGRESS_FILENAME),
            join(runDir, PROGRESS_FILENAME),
          );
          await chmod(join(runDir, PROGRESS_FILENAME), 0o600);
        }
        return handle;
      },
    };
    await expect(
      readPlan({ scope: harness.scope, id: declined.runId, io: midReadSwapIo }),
    ).rejects.toThrow(/identity|drifted/i);
    await rm(runDir, { recursive: true, force: true });
    await rename(backupDir, runDir);

    // Ineligible live target parent (file where dir expected) fails publish.
    const targetHarness = await createPlanHarness();
    const targetInitial = await createInitialProgress({
      scope: targetHarness.scope,
      depth: "standard",
      declarations: EMPTY_DECLARATIONS,
    });
    await writeFile(join(targetHarness.cwd, "test"), "not-a-dir\n", "utf8");
    const targetInitialAfterFile = await createInitialProgress({
      scope: targetHarness.scope,
      depth: "standard",
      declarations: EMPTY_DECLARATIONS,
    });
    expect(targetInitial.runId).not.toBe(targetInitialAfterFile.runId);
    const targetCreated = await saveProgress({
      scope: targetHarness.scope,
      progress: targetInitialAfterFile,
    });
    await expect(
      publishDraft({
        scope: targetHarness.scope,
        expected: targetCreated,
        draft: makeDraftFixture({ useDeclaredCheck: false }),
      }),
    ).rejects.toThrow(/directory|target/i);
  });
});

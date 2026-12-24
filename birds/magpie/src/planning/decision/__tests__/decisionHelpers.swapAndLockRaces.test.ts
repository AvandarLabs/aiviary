import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  pathExists,
  wrapFileHandle,
} from "../../store/__tests__/storeFixtureHelpers.ts";
import {
  createPendingPlan,
  createPlanHarness,
  swapDraftToIdenticalReplacementInode,
} from "../../store/__tests__/storeTestHelpers.ts";
import type { PlanStoreIo } from "../../store/store.types.ts";
import {
  BLOCKING_MARKER_FILENAME,
  DECISION_FILENAME,
  LOCK_FILENAME,
} from "../../store/store.constants.ts";
import { readPlan } from "../../store/storeHelpers.ts";
import { decidePlan, revalidatePlan } from "../decisionHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("decision swap races, leftover locks, and symlink marker safety", () => {
  it("rejects mid-revalidation and post-link identical replacement draft+progress swaps in decidePlan", async () => {
    const harness = await createPlanHarness();

    // 1. Pre-link swap during temp decision write (after revalidation).
    const preLinkPending = await createPendingPlan({ scope: harness.scope });
    const preLinkRunDir = join(harness.home, "plans", preLinkPending.runId);
    let didPreLinkSwap = false;
    const preLinkSwapIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (!didPreLinkSwap && String(filePath).includes(".decision-")) {
          didPreLinkSwap = true;
          await swapDraftToIdenticalReplacementInode({
            root: harness.root,
            runDir: preLinkRunDir,
            pending: preLinkPending,
            tag: "prelink",
          });
        }
        return handle;
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: preLinkPending,
        decision: "approved",
        digest: preLinkPending.draftSha256 ?? "",
        source: "flag",
        io: preLinkSwapIo,
      }),
    ).rejects.toThrow(/identity|mismatch/i);
    expect(await pathExists(join(preLinkRunDir, DECISION_FILENAME))).toBe(
      false,
    );

    // 2. Post-link swap right before read-back verification blocks the run.
    const postLinkPending = await createPendingPlan({ scope: harness.scope });
    const postLinkRunDir = join(harness.home, "plans", postLinkPending.runId);
    let didPostLinkSwap = false;
    const postLinkSwapIo: PlanStoreIo = {
      unlink: async (filePath) => {
        await unlink(filePath);
        if (!didPostLinkSwap && String(filePath).includes(".decision-")) {
          didPostLinkSwap = true;
          await swapDraftToIdenticalReplacementInode({
            root: harness.root,
            runDir: postLinkRunDir,
            pending: postLinkPending,
            tag: "postlink",
          });
        }
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: postLinkPending,
        decision: "approved",
        digest: postLinkPending.draftSha256 ?? "",
        source: "flag",
        io: postLinkSwapIo,
      }),
    ).rejects.toThrow(/blocked|verification|identity/i);
    expect(
      await pathExists(join(postLinkRunDir, BLOCKING_MARKER_FILENAME)),
    ).toBe(true);
    await expect(
      readPlan({ scope: harness.scope, id: postLinkPending.runId }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);
  });

  it("fails closed in unlocked readPlan on leftover .lock or .tmp artifacts including failed-marker fallback", async () => {
    const harness = await createPlanHarness();
    const pending = await createPendingPlan({ scope: harness.scope });
    const runDir = join(harness.home, "plans", pending.runId);

    // Post-publish dir sync fails AND blocking marker creation also fails.
    const failedSyncAndMarkerIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const target = String(filePath);
        if (target.endsWith(BLOCKING_MARKER_FILENAME)) {
          throw new Error("Simulated EIO creating blocking marker");
        }
        const handle = await open(filePath, flags, mode);
        if (target !== runDir) {
          return handle;
        }
        return wrapFileHandle({
          handle,
          onSync: async () => {
            throw new Error("Simulated dir fsync EIO");
          },
        });
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
        io: failedSyncAndMarkerIo,
      }),
    ).rejects.toThrow(/blocked|sync/i);
    expect(await pathExists(join(runDir, DECISION_FILENAME))).toBe(true);
    expect(await pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      false,
    );
    expect(await pathExists(join(runDir, LOCK_FILENAME))).toBe(true);

    // Unlocked readPlan and revalidatePlan MUST fail closed on leftover .lock.
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/lock|interrupted|--magpie-plan/i);
    await expect(
      revalidatePlan({ scope: harness.scope, plan: pending }),
    ).rejects.toThrow(/lock|interrupted|--magpie-plan/i);

    // On a clean approved run, leftover .tmp fails readPlan closed.
    const cleanPending = await createPendingPlan({ scope: harness.scope });
    const cleanApproved = await decidePlan({
      scope: harness.scope,
      expected: cleanPending,
      decision: "approved",
      digest: cleanPending.draftSha256 ?? "",
      source: "flag",
    });
    expect(cleanApproved.receipt?.decision).toBe("approved");
    const cleanRunDir = join(harness.home, "plans", cleanApproved.runId);
    const orphanTempPath = join(
      cleanRunDir,
      ".decision-0123456789abcdef0123456789abcdef.tmp",
    );
    await writeFile(orphanTempPath, "{}\n", { mode: 0o600 });
    await chmod(orphanTempPath, 0o600);
    await expect(
      readPlan({ scope: harness.scope, id: cleanApproved.runId }),
    ).rejects.toThrow(/interrupted|artifact|--magpie-plan/i);
    await unlink(orphanTempPath);
    expect(
      (await readPlan({ scope: harness.scope, id: cleanApproved.runId }))
        .receipt,
    ).toEqual(cleanApproved.receipt);
  });

  it("refuses to write .publication-blocked through a symlinked parent swap", async () => {
    const harness = await createPlanHarness();
    const pending = await createPendingPlan({ scope: harness.scope });
    const runDir = join(harness.home, "plans", pending.runId);
    const movedRunDir = join(harness.root, "moved-real-run-dir");
    const externalTargetDir = join(harness.root, "external-symlink-target");
    await mkdir(externalTargetDir, { mode: 0o700 });

    let swappedToSymlink = false;
    const symlinkSwapIo: PlanStoreIo = {
      unlink: async (filePath) => {
        await unlink(filePath);
        if (!swappedToSymlink && String(filePath).includes(".decision-")) {
          swappedToSymlink = true;
          await rename(runDir, movedRunDir);
          await symlink(externalTargetDir, runDir);
        }
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
        io: symlinkSwapIo,
      }),
    ).rejects.toThrow(/blocked|directory|symlink/i);

    // Marker MUST NOT be written into the symlink target directory.
    expect(
      await pathExists(join(externalTargetDir, BLOCKING_MARKER_FILENAME)),
    ).toBe(false);
    expect(await readdir(externalTargetDir)).toEqual([]);
  });

  it("blocks the run instead of leaving an unblocked receipt when .lock disappears right before lock release", async () => {
    const harness = await createPlanHarness();
    const pending = await createPendingPlan({ scope: harness.scope });
    const runDir = join(harness.home, "plans", pending.runId);
    const lockPath = join(runDir, LOCK_FILENAME);
    let removedLockBeforeRelease = false;
    let sawDecisionReadBack = false;
    const vanishLockIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        if (String(filePath).endsWith(DECISION_FILENAME)) {
          sawDecisionReadBack = true;
        }
        return open(filePath, flags, mode);
      },
      lstat: (async (filePath, options) => {
        if (
          sawDecisionReadBack &&
          !removedLockBeforeRelease &&
          String(filePath) === lockPath
        ) {
          removedLockBeforeRelease = true;
          await unlink(lockPath);
        }
        return lstat(filePath, options);
      }) as typeof lstat,
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
        io: vanishLockIo,
      }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);
    expect(removedLockBeforeRelease).toBe(true);
    expect(await pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(true);
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);
  });
});

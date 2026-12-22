import { link, lstat, open, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  FIXED_NOW,
  pathExists,
} from "../../store/__tests__/storeFixtureHelpers.ts";
import {
  createPendingPlan,
  createPlanHarness,
} from "../../store/__tests__/storeTestHelpers.ts";
import type { PlanStoreIo } from "../../store/store.types.ts";
import {
  BLOCKING_MARKER_FILENAME,
  DECISION_FILENAME,
  DRAFT_FILENAME,
  LOCK_FILENAME,
  PROGRESS_FILENAME,
} from "../../store/storeConstants.ts";
import { readPlan } from "../../store/storeHelpers.ts";
import { decidePlan } from "../decisionHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("decision commit-point cancellation and post-commit reconciliation", () => {
  it("cancels cleanly right before the exclusive link commit point and reconciles post-commit interruption with --status guidance", async () => {
    const harness = await createPlanHarness();
    const pending = await createPendingPlan({ scope: harness.scope });
    const digest = pending.draftSha256 ?? "";
    const runDir = join(harness.home, "plans", pending.runId);
    const decisionPath = join(runDir, DECISION_FILENAME);
    const lockPath = join(runDir, LOCK_FILENAME);

    // 1. Cancel during the final beforeLink check (`decision.json` lstat):
    // must abort before link, clean up temp file, and leave draft pending.
    const beforeLinkAbort = new AbortController();
    let beforeLinkCount = 0;
    let linkCallsBeforeCommit = 0;
    const abortAtDecisionAbsentCheckIo: PlanStoreIo = {
      lstat: (async (filePath, options) => {
        if (String(filePath) === decisionPath) {
          beforeLinkCount += 1;
          if (beforeLinkCount === 2) {
            beforeLinkAbort.abort(
              new Error("Ctrl-C during decision absence check"),
            );
          }
        }
        return lstat(filePath, options);
      }) as typeof lstat,
      link: async (existingPath, newPath) => {
        linkCallsBeforeCommit += 1;
        return link(existingPath, newPath);
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "terminal",
        signal: beforeLinkAbort.signal,
        io: abortAtDecisionAbsentCheckIo,
      }),
    ).rejects.toThrow(/cancel|abort/i);
    expect(linkCallsBeforeCommit).toBe(0);
    expect(await pathExists(decisionPath)).toBe(false);
    expect(await pathExists(lockPath)).toBe(false);
    expect(await pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      false,
    );
    expect((await readdir(runDir)).sort()).toEqual([
      DRAFT_FILENAME,
      PROGRESS_FILENAME,
    ]);

    // 2. Cancel during final lock validation (`lstat` of `.lock` after
    // `beforeLink`): must abort synchronously before `link()`.
    const lockCheckAbort = new AbortController();
    let sawTempCreate = false;
    let sawDecisionAbsentAfterTemp = false;
    let abortedAtPreCommitLockCheck = false;
    let lockChecksAfterDecisionAbsent = 0;
    let linkCallsAtLockCheck = 0;
    const abortAtFinalLockValidationIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        if (String(filePath).includes(".decision-")) {
          sawTempCreate = true;
        }
        return open(filePath, flags, mode);
      },
      lstat: (async (filePath, options) => {
        const target = String(filePath);
        if (sawTempCreate && target === decisionPath) {
          sawDecisionAbsentAfterTemp = true;
        }
        if (sawDecisionAbsentAfterTemp && target === lockPath) {
          lockChecksAfterDecisionAbsent += 1;
          if (!abortedAtPreCommitLockCheck) {
            abortedAtPreCommitLockCheck = true;
            lockCheckAbort.abort(new Error("Ctrl-C during final lock check"));
          }
        }
        return lstat(filePath, options);
      }) as typeof lstat,
      link: async (existingPath, newPath) => {
        linkCallsAtLockCheck += 1;
        return link(existingPath, newPath);
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "terminal",
        signal: lockCheckAbort.signal,
        io: abortAtFinalLockValidationIo,
      }),
    ).rejects.toThrow(/cancel|abort/i);
    expect(abortedAtPreCommitLockCheck).toBe(true);
    expect(lockChecksAfterDecisionAbsent).toBe(2);
    expect(linkCallsAtLockCheck).toBe(0);
    expect(await pathExists(decisionPath)).toBe(false);
    expect(await pathExists(lockPath)).toBe(false);
    expect(await pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      false,
    );
    const stillPending = await readPlan({
      scope: harness.scope,
      id: pending.runId,
    });
    expect(stillPending.state).toBe("pending");

    // 3. Interrupt AFTER the exclusive link commit point: decision finishes
    // durably, lock releases, and decidePlan directs to --status.
    const postCommitAbort = new AbortController();
    let linkSubmitted = false;
    const abortAfterCommitIo: PlanStoreIo = {
      link: async (existingPath, newPath) => {
        await link(existingPath, newPath);
        linkSubmitted = true;
        postCommitAbort.abort(new Error("Ctrl-C right after link"));
      },
    };
    let postCommitError: Error | undefined;
    try {
      await decidePlan({
        scope: harness.scope,
        expected: stillPending,
        decision: "approved",
        digest,
        source: "flag",
        signal: postCommitAbort.signal,
        now: () => {
          return FIXED_NOW;
        },
        io: abortAfterCommitIo,
      });
    } catch (error: unknown) {
      postCommitError =
        error instanceof Error ? error : new Error(String(error));
    }
    expect(linkSubmitted).toBe(true);
    expect(postCommitError).toBeDefined();
    expect(postCommitError?.message).toContain("approval");
    expect(postCommitError?.message).toContain("durable");
    expect(postCommitError?.message).toContain(pending.runId);
    expect(postCommitError?.message).toContain(digest);
    expect(postCommitError?.message).toContain(
      `--resume ${pending.runId} --status`,
    );
    expect(await pathExists(lockPath)).toBe(false);
    expect(await pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      false,
    );
    const reconciled = await readPlan({
      scope: harness.scope,
      id: pending.runId,
    });
    expect(reconciled.state).toBe("approved");
    expect(reconciled.receipt?.draftSha256).toBe(digest);

    // 4. Post-commit interruption for decline also reconciles with --status.
    const declinePending = await createPendingPlan({ scope: harness.scope });
    const declineDigest = declinePending.draftSha256 ?? "";
    const declineAbort = new AbortController();
    const abortAfterDeclineLinkIo: PlanStoreIo = {
      unlink: async (filePath) => {
        if (String(filePath).includes(".decision-")) {
          declineAbort.abort(new Error("Ctrl-C during temp unlink"));
        }
        return unlink(filePath);
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: declinePending,
        decision: "declined",
        digest: declineDigest,
        source: "terminal",
        signal: declineAbort.signal,
        io: abortAfterDeclineLinkIo,
      }),
    ).rejects.toThrow(
      new RegExp(
        `decline.*durable.*--resume ${declinePending.runId} --status`,
        "i",
      ),
    );
    const reconciledDecline = await readPlan({
      scope: harness.scope,
      id: declinePending.runId,
    });
    expect(reconciledDecline.state).toBe("declined");
    expect(reconciledDecline.receipt).toBeUndefined();
  });
});

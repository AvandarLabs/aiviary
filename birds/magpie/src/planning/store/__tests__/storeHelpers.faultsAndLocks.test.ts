import {
  chmod,
  lstat,
  open,
  readdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { applyAnswers } from "../../applyAnswers/applyAnswers.ts";
import { decidePlan } from "../../decision/decisionHelpers.ts";
import type { PlanStoreIo } from "../store.types.ts";
import {
  BLOCKING_MARKER_FILENAME,
  DECISION_FILENAME,
  LOCK_FILENAME,
  PROGRESS_FILENAME,
} from "../store.constants.ts";
import { publishDraft, readPlan, saveProgress } from "../storeHelpers.ts";
import {
  EMPTY_DECLARATIONS,
  makeDraftFixture,
  pathExists,
  wrapFileHandle,
} from "./storeFixtureHelpers.ts";
import {
  createInitialProgress,
  createPendingPlan,
  createPlanHarness,
} from "./storeTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("atomic publication faults and lock handling", () => {
  it("completes partial short writes and fails closed on zero-byte short writes without publishing", async () => {
    const harness = await createPlanHarness();
    const initial = await createInitialProgress({ scope: harness.scope });

    const chunkedIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (!String(filePath).endsWith(".tmp")) {
          return handle;
        }
        return wrapFileHandle({
          handle,
          onWrite: (async (
            buffer: Uint8Array,
            offset?: number,
            length?: number,
          ) => {
            const safeOffset = offset ?? 0;
            const remaining = length ?? buffer.byteLength - safeOffset;
            const step = Math.min(remaining, 23);
            return handle.write(buffer, safeOffset, step);
          }) as FileHandle["write"],
        });
      },
    };

    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
      io: chunkedIo,
    });
    const reread = await readPlan({ scope: harness.scope, id: created.runId });
    expect(reread.files.progress.sha256).toBe(created.files.progress.sha256);

    const zeroWriteIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (!String(filePath).endsWith(".tmp")) {
          return handle;
        }
        return wrapFileHandle({
          handle,
          onWrite: (async (buffer: Uint8Array) => {
            return { bytesWritten: 0, buffer };
          }) as FileHandle["write"],
        });
      },
    };
    const nextResolutions = applyAnswers({
      questions: created.progress.questions,
      answers: JSON.stringify({ Q1: "B" }),
    });
    await expect(
      saveProgress({
        scope: harness.scope,
        expected: created,
        progress: { ...created.progress, resolutions: nextResolutions },
        io: zeroWriteIo,
      }),
    ).rejects.toThrow(/short/i);

    // Prior state on disk stayed intact and temp file was cleaned up.
    const afterZeroWrite = await readPlan({
      scope: harness.scope,
      id: created.runId,
    });
    expect(afterZeroWrite.files.progress).toEqual(created.files.progress);
    const entries = await readdir(join(harness.home, "plans", created.runId));
    expect(entries).toEqual([PROGRESS_FILENAME]);
  });

  it("recovers from failed temp sync cleanly and retains a blocking marker on uncertain directory sync or interrupted publication", async () => {
    const harness = await createPlanHarness();
    const pending = await createPendingPlan({ scope: harness.scope });
    const digest = pending.draftSha256 ?? "";
    const runDir = join(harness.home, "plans", pending.runId);

    // 1. Pre-publish temp file sync failure must never publish decision.json.
    const failedTempSyncIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (!String(filePath).endsWith(".tmp")) {
          return handle;
        }
        return wrapFileHandle({
          handle,
          onSync: async () => {
            throw new Error("Simulated temp fsync EIO");
          },
        });
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "flag",
        io: failedTempSyncIo,
      }),
    ).rejects.toThrow(/fsync|sync/i);
    expect(await pathExists(join(runDir, DECISION_FILENAME))).toBe(false);
    expect(await pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      false,
    );
    expect(
      (await readPlan({ scope: harness.scope, id: pending.runId })).state,
    ).toBe("pending");

    // 2. Post-publish dir sync failure retains a blocking marker.
    const failedDirSyncIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (String(filePath) !== runDir) {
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
        digest,
        source: "flag",
        io: failedDirSyncIo,
      }),
    ).rejects.toThrow(/sync|blocked/i);
    expect(await pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(true);
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "flag",
      }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);

    // 3. Interrupted publishDraft retains a blocking marker and fails closed.
    const secondInitial = await createInitialProgress({
      scope: harness.scope,
      depth: "standard",
      declarations: EMPTY_DECLARATIONS,
    });
    const secondCreated = await saveProgress({
      scope: harness.scope,
      progress: secondInitial,
    });
    const secondRunDir = join(harness.home, "plans", secondCreated.runId);
    const interruptedPublishIo: PlanStoreIo = {
      rename: async () => {
        throw new Error("Simulated rename interruption");
      },
    };
    await expect(
      publishDraft({
        scope: harness.scope,
        expected: secondCreated,
        draft: makeDraftFixture({ useDeclaredCheck: false }),
        io: interruptedPublishIo,
      }),
    ).rejects.toThrow(/publish|rename|interrupt/i);
    expect(await pathExists(join(secondRunDir, BLOCKING_MARKER_FILENAME))).toBe(
      true,
    );
    await expect(
      readPlan({ scope: harness.scope, id: secondCreated.runId }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);
  });

  it("refuses stale locks without stealing them and rejects stale answer updates", async () => {
    const harness = await createPlanHarness();
    const initial = await createInitialProgress({ scope: harness.scope });
    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });
    const runDir = join(harness.home, "plans", created.runId);
    const lockPath = join(runDir, LOCK_FILENAME);

    await writeFile(lockPath, "", { mode: 0o600 });
    await chmod(lockPath, 0o600);
    const lockStatsBefore = await lstat(lockPath, { bigint: true });

    const q1Resolved = applyAnswers({
      questions: created.progress.questions,
      answers: JSON.stringify({ Q1: "B" }),
    });
    await expect(
      saveProgress({
        scope: harness.scope,
        expected: created,
        progress: { ...created.progress, resolutions: q1Resolved },
      }),
    ).rejects.toMatchObject({
      name: "PlanRunLockedError",
      fix: expect.stringContaining(
        "Wait for the other planning command to finish",
      ),
    });

    await expect(
      readPlan({ scope: harness.scope, id: created.runId }),
    ).rejects.toMatchObject({
      name: "PlanRunLockedError",
      fix: expect.stringContaining(
        "Wait for the other planning command to finish",
      ),
    });

    // Stale lock must remain untouched (never stolen or unlinked).
    const lockStatsAfter = await lstat(lockPath, { bigint: true });
    expect(lockStatsAfter.ino).toBe(lockStatsBefore.ino);
    await unlink(lockPath);

    // Concurrent/stale writer loses to newer saved progress.
    const writerAExpected = await readPlan({
      scope: harness.scope,
      id: created.runId,
    });
    const writerBExpected = await readPlan({
      scope: harness.scope,
      id: created.runId,
    });
    await saveProgress({
      scope: harness.scope,
      expected: writerAExpected,
      progress: { ...writerAExpected.progress, resolutions: q1Resolved },
    });
    const writerBAnswers = applyAnswers({
      questions: writerBExpected.progress.questions,
      answers: JSON.stringify({ Q1: "A" }),
    });
    await expect(
      saveProgress({
        scope: harness.scope,
        expected: writerBExpected,
        progress: { ...writerBExpected.progress, resolutions: writerBAnswers },
      }),
    ).rejects.toThrow(/stale|changed|mismatch/i);
  });
});

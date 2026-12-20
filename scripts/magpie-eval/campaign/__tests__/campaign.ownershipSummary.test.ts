import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import { SUMMARY_SCHEMA } from "../../evidence/schemas.ts";
import type { Summary } from "../../report/report.ts";
import { executePairs } from "../campaign.ts";
import {
  makeSiblingRuntimeDirFromOut,
  writePairMarkersAtomic,
} from "../recovery.ts";
import {
  buildSyntheticAttempt,
  getRepoPins,
  makeFakeOllama,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

describe("settled interruption summary publication inside machine lock lifetime", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("publishes settled interruption summary inside the machine-lock lifetime so a restarted owner's summary survives (R6-1)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r6-1-")),
    );
    const out = join(sandbox, "campaign-r6-1");
    const lockPath = join(sandbox, "r6-1.lock");
    try {
      await seedCalibratedCampaign({ out });
      let teardownConfirmed = false;
      let signalExitFired = false;
      let resumedSummaryPromise: Promise<Summary> | undefined;
      let releaseFirstSlot!: () => void;
      const firstSlotReleaseGate = new Promise<void>((resolveRelease) => {
        releaseFirstSlot = resolveRelease;
      });
      const postExitSaveKinds: string[] = [];
      const postExitMarkerWrites: number[] = [];
      const firstSummarySaves: Array<{
        afterSignalExit: boolean;
        completedPairs: number;
      }> = [];

      const runResumedSmoke = async (): Promise<Summary> => {
        await expect(lstat(lockPath)).rejects.toThrow();
        const resumed = await executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          runInnerSlot: async (context) => {
            return buildSyntheticAttempt({
              campaignId: context.campaignId,
              slot: context.slot,
              configId: context.configId,
              attemptGroup: context.attemptGroup,
              actualOrder: context.actualOrder,
              mode: "pass",
            });
          },
          runInnerReport: async () => {
            return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
          },
          runOuterSlot: async (context) => {
            return buildSyntheticAttempt({
              campaignId: context.campaignId,
              slot: context.slot,
              configId: context.configId,
              attemptGroup: context.attemptGroup,
              actualOrder: context.actualOrder,
              mode: "pass",
            });
          },
        });
        expect(resumed.completedPairs).toBe(2);
        return resumed;
      };

      const firstSummary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: makeFakeOllama([]),
        onSignalExit: () => {
          signalExitFired = true;
          resumedSummaryPromise = runResumedSmoke().finally(() => {
            releaseFirstSlot();
          });
        },
        writePairMarkers: async (runtimeDir, markers) => {
          if (signalExitFired) {
            postExitMarkerWrites.push(1);
          }
          await writePairMarkersAtomic(runtimeDir, markers);
        },
        saveEvidence: async (record) => {
          const afterSignalExit = signalExitFired;
          if (afterSignalExit) {
            postExitSaveKinds.push(record.kind);
          }
          if (record.kind === "summary") {
            const parsedSummary = SUMMARY_SCHEMA.parse(record.value);
            firstSummarySaves.push({
              afterSignalExit,
              completedPairs: parsedSummary.completedPairs,
            });
          }
          return saveEvidence(record);
        },
        runInnerSlot: async (context) => {
          context.registerTeardown(async () => {
            teardownConfirmed = true;
          });
          queueMicrotask(() => {
            process.emit("SIGINT", "SIGINT");
          });
          await firstSlotReleaseGate;
          return buildSyntheticAttempt({
            campaignId: context.campaignId,
            slot: context.slot,
            configId: context.configId,
            attemptGroup: context.attemptGroup,
            actualOrder: context.actualOrder,
            mode: "pass",
          });
        },
        runInnerReport: async () => {
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        runOuterSlot: async (context) => {
          return buildSyntheticAttempt({
            campaignId: context.campaignId,
            slot: context.slot,
            configId: context.configId,
            attemptGroup: context.attemptGroup,
            actualOrder: context.actualOrder,
            mode: "pass",
          });
        },
      });

      expect(resumedSummaryPromise).toBeDefined();
      const resumedSummary = await resumedSummaryPromise!;
      expect(teardownConfirmed).toBe(true);
      expect(signalExitFired).toBe(true);
      expect(firstSummary.completedPairs).toBe(0);
      expect(firstSummary.reasonCodes).toContain("interrupted");
      expect(resumedSummary.completedPairs).toBe(2);
      expect(postExitSaveKinds).toEqual([]);
      expect(postExitMarkerWrites).toEqual([]);
      expect(firstSummarySaves).toEqual([
        { afterSignalExit: false, completedPairs: 0 },
      ]);
      const persistedSummary = SUMMARY_SCHEMA.parse(
        JSON.parse(await readFile(join(out, "summary.json"), "utf8")),
      );
      expect(persistedSummary.completedPairs).toBe(2);
      expect(persistedSummary.tiers?.inner.validPairs).toBe(1);
      expect(persistedSummary.tiers?.outer.validPairs).toBe(1);
      const markersRaw = JSON.parse(
        await readFile(
          join(makeSiblingRuntimeDirFromOut(out), "pair-markers.json"),
          "utf8",
        ),
      ) as { completedPairs?: Record<string, unknown> };
      expect(Object.keys(markersRaw.completedPairs ?? {})).toHaveLength(2);
      expect((await readEvidence(out)).campaign.gates.L3).toBe("passed");
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("drains an in-flight smoke summary write before publishing settled summary and releasing the lock (R7-1)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r7-1-")),
    );
    const out = join(sandbox, "campaign-r7-1");
    const lockPath = join(sandbox, "r7-1.lock");
    let releaseHeldSummary: (() => void) | undefined;
    try {
      await seedCalibratedCampaign({ out });
      const events: string[] = [];
      let signalExitFired = false;
      let summarySaveCount = 0;
      let postExitSaveCount = 0;
      let postExitMarkerWrites = 0;
      let markHeldSummaryEntered!: () => void;
      const heldSummaryEntered = new Promise<void>((resolveEntered) => {
        markHeldSummaryEntered = resolveEntered;
      });
      const heldSummaryGate = new Promise<void>((resolveRelease) => {
        releaseHeldSummary = resolveRelease;
      });
      let markSignalExit!: () => void;
      const signalExitDone = new Promise<void>((resolveExit) => {
        markSignalExit = resolveExit;
      });

      const firstRunPromise = executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: makeFakeOllama([]),
        onSignalExit: () => {
          signalExitFired = true;
          events.push("signal-exit");
          markSignalExit();
        },
        writePairMarkers: async (runtimeDir, markers) => {
          if (signalExitFired) {
            postExitMarkerWrites += 1;
          }
          await writePairMarkersAtomic(runtimeDir, markers);
        },
        saveEvidence: async (record) => {
          if (signalExitFired) {
            postExitSaveCount += 1;
          }
          if (record.kind === "summary") {
            summarySaveCount += 1;
            const parsed = SUMMARY_SCHEMA.parse(record.value);
            if (summarySaveCount === 1 && parsed.completedPairs === 1) {
              events.push("smoke-summary-start");
              queueMicrotask(() => {
                events.push("sigint-delivered");
                process.emit("SIGINT", "SIGINT");
              });
              markHeldSummaryEntered();
              await heldSummaryGate;
              await saveEvidence(record);
              events.push("smoke-summary-finish");
              return;
            }
            events.push("settled-summary-start");
            await saveEvidence(record);
            events.push("settled-summary-finish");
            return;
          }
          await saveEvidence(record);
        },
        runInnerSlot: async (context) => {
          return buildSyntheticAttempt({
            campaignId: context.campaignId,
            slot: context.slot,
            configId: context.configId,
            attemptGroup: context.attemptGroup,
            actualOrder: context.actualOrder,
            mode: "pass",
          });
        },
        runInnerReport: async () => {
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        runOuterSlot: async (context) => {
          return buildSyntheticAttempt({
            campaignId: context.campaignId,
            slot: context.slot,
            configId: context.configId,
            attemptGroup: context.attemptGroup,
            actualOrder: context.actualOrder,
            mode: "pass",
          });
        },
      });

      await heldSummaryEntered;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 60);
      });
      const signalExitWhileHeld = signalExitFired;
      const summaryCountWhileHeld = summarySaveCount;
      const lockHeldWhileWritePending = await lstat(lockPath).then(
        (stat) => {
          return stat.isFile();
        },
        () => {
          return false;
        },
      );

      releaseHeldSummary?.();
      await signalExitDone;
      await expect(lstat(lockPath)).rejects.toThrow();

      const resumedSummary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: makeFakeOllama([]),
        runInnerSlot: async (context) => {
          return buildSyntheticAttempt({
            campaignId: context.campaignId,
            slot: context.slot,
            configId: context.configId,
            attemptGroup: context.attemptGroup,
            actualOrder: context.actualOrder,
            mode: "pass",
          });
        },
        runInnerReport: async () => {
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        runOuterSlot: async (context) => {
          return buildSyntheticAttempt({
            campaignId: context.campaignId,
            slot: context.slot,
            configId: context.configId,
            attemptGroup: context.attemptGroup,
            actualOrder: context.actualOrder,
            mode: "pass",
          });
        },
      });

      const firstSummary = await firstRunPromise;
      expect(signalExitWhileHeld).toBe(false);
      expect(lockHeldWhileWritePending).toBe(true);
      expect(summaryCountWhileHeld).toBe(1);
      expect(events).toEqual([
        "smoke-summary-start",
        "sigint-delivered",
        "smoke-summary-finish",
        "settled-summary-start",
        "settled-summary-finish",
        "signal-exit",
      ]);
      expect(firstSummary.completedPairs).toBe(1);
      expect(resumedSummary.completedPairs).toBe(2);
      expect(postExitSaveCount).toBe(0);
      expect(postExitMarkerWrites).toBe(0);

      const persistedSummary = SUMMARY_SCHEMA.parse(
        JSON.parse(await readFile(join(out, "summary.json"), "utf8")),
      );
      expect(persistedSummary.completedPairs).toBe(2);
      expect(persistedSummary.tiers?.inner.validPairs).toBe(1);
      expect(persistedSummary.tiers?.outer.validPairs).toBe(1);
      expect((await readEvidence(out)).campaign.gates.L3).toBe("passed");
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      releaseHeldSummary?.();
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

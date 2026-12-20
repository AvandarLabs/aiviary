import { lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { readEvidence } from "../../evidence/evidence.ts";
import { executePairs } from "../campaign.ts";
import { makeSiblingRuntimeDirFromOut } from "../recovery.ts";
import {
  buildSyntheticAttempt,
  DIG_B,
  getRepoPins,
  makeFakeOllama,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

describe("residency lookup abort and warmModel lock draining on SIGINT", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("aborts residency lookup on SIGINT without creating scratch directories or dispatching a slot (R7-2)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r7-2-")),
    );
    const out = join(sandbox, "campaign-r7-2");
    const lockPath = join(sandbox, "r7-2.lock");
    let releaseResidency: (() => void) | undefined;
    try {
      await seedCalibratedCampaign({ out });
      let signalExitFired = false;
      let dispatchCount = 0;
      let postExitOllamaCalls = 0;
      const residencyGate = new Promise<void>((resolveRelease) => {
        releaseResidency = resolveRelease;
      });
      let markSignalExit!: () => void;
      const signalExitDone = new Promise<void>((resolveExit) => {
        markSignalExit = resolveExit;
      });

      const runPromise = executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: {
          listTags: async () => {
            queueMicrotask(() => {
              process.emit("SIGINT", "SIGINT");
            });
            await residencyGate;
            return [{ name: "inkling-2-mini-128k:latest", digest: DIG_B }];
          },
          listRunning: async () => {
            if (signalExitFired) {
              postExitOllamaCalls += 1;
            }
            return [
              {
                name: "inkling-2-mini-128k:latest",
                digest: DIG_B,
                contextLength: 131072,
              },
            ];
          },
          warmModel: async () => {
            if (signalExitFired) {
              postExitOllamaCalls += 1;
            }
          },
        },
        onSignalExit: () => {
          signalExitFired = true;
          markSignalExit();
        },
        runInnerSlot: async (context) => {
          dispatchCount += 1;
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
          dispatchCount += 1;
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

      await signalExitDone;
      await expect(lstat(lockPath)).rejects.toThrow();

      releaseResidency?.();
      const summary = await runPromise;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });

      const scratchRoot = join(makeSiblingRuntimeDirFromOut(out), "scratch");
      const scratchEntries = await readdir(scratchRoot).catch(() => {
        return [];
      });
      expect(signalExitFired).toBe(true);
      expect(dispatchCount).toBe(0);
      expect(postExitOllamaCalls).toBe(0);
      expect(scratchEntries).toEqual([]);
      expect(summary.completedPairs).toBe(0);
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      releaseResidency?.();
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps machine lock held and delays signal exit until an admitted warmModel settles without overlap (R8-1)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r8-1-")),
    );
    const out = join(sandbox, "campaign-r8-1");
    const lockPath = join(sandbox, "r8-1.lock");
    let releaseWarm: (() => void) | undefined;
    try {
      await seedCalibratedCampaign({ out });
      const events: string[] = [];
      let signalExitFired = false;
      let firstRunResolved = false;
      let warmSettled = false;
      let warmSettledAtSignalExit = false;
      let dispatchCount = 0;
      let postExitOllamaCalls = 0;
      let receivedSignal: AbortSignal | undefined;
      let markWarmEntered!: () => void;
      const warmEntered = new Promise<void>((resolveEntered) => {
        markWarmEntered = resolveEntered;
      });
      const warmGate = new Promise<void>((resolveRelease) => {
        releaseWarm = resolveRelease;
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
        ollamaClient: {
          listTags: async () => {
            if (signalExitFired) {
              postExitOllamaCalls += 1;
            }
            return [{ name: "inkling-2-mini-128k:latest", digest: DIG_B }];
          },
          listRunning: async () => {
            if (signalExitFired) {
              postExitOllamaCalls += 1;
            }
            return [];
          },
          warmModel: async (signal?: AbortSignal) => {
            receivedSignal = signal;
            events.push("warm-start");
            markWarmEntered();
            queueMicrotask(() => {
              events.push("sigint-delivered");
              process.emit("SIGINT", "SIGINT");
            });
            await warmGate;
            warmSettled = true;
            events.push("warm-finish");
          },
        },
        onSignalExit: () => {
          signalExitFired = true;
          warmSettledAtSignalExit = warmSettled;
          events.push("signal-exit");
          markSignalExit();
        },
        runInnerSlot: async (context) => {
          dispatchCount += 1;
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
          dispatchCount += 1;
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
      void firstRunPromise.then(
        () => {
          firstRunResolved = true;
        },
        () => {
          firstRunResolved = true;
        },
      );

      await warmEntered;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 60);
      });
      const signalExitWhileWarmHeld = signalExitFired;
      const firstRunResolvedWhileWarmHeld = firstRunResolved;
      const receivedSignalAborted = receivedSignal?.aborted === true;
      const lockHeldWhileWarmHeld = await lstat(lockPath).then(
        (stat) => {
          return stat.isFile();
        },
        () => {
          return false;
        },
      );
      await expect(
        executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
        }),
      ).rejects.toThrow(/lock/i);

      releaseWarm?.();
      await signalExitDone;
      await expect(lstat(lockPath)).rejects.toThrow();

      const firstSummary = await firstRunPromise;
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

      const scratchEntries = await readdir(
        join(makeSiblingRuntimeDirFromOut(out), "scratch"),
      ).catch(() => {
        return [];
      });
      expect(signalExitWhileWarmHeld).toBe(false);
      expect(firstRunResolvedWhileWarmHeld).toBe(false);
      expect(lockHeldWhileWarmHeld).toBe(true);
      expect(receivedSignalAborted).toBe(true);
      expect(warmSettled).toBe(true);
      expect(warmSettledAtSignalExit).toBe(true);
      expect(events).toEqual([
        "warm-start",
        "sigint-delivered",
        "warm-finish",
        "signal-exit",
      ]);
      expect(dispatchCount).toBe(0);
      expect(postExitOllamaCalls).toBe(0);
      expect(firstSummary.completedPairs).toBe(0);
      expect(resumedSummary.completedPairs).toBe(2);
      expect(scratchEntries).toEqual([]);
      expect((await readEvidence(out)).campaign.gates.L3).toBe("passed");
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      releaseWarm?.();
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

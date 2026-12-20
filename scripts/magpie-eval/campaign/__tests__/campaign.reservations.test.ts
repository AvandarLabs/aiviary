import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { readEvidence } from "../../evidence/evidence.ts";
import { executePairs } from "../campaign.ts";
import { makeSiblingRuntimeDirFromOut, recoverCampaign } from "../recovery.ts";
import {
  buildSyntheticAttempt,
  getRepoPins,
  makeFakeOllama,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

/** Runs smoke and records allocated `(pairId, arm, group, order)` tuples. */
async function _runSmokeCapturingOrders(options: {
  out: string;
  lockPath: string;
}): Promise<{
  summary: Awaited<ReturnType<typeof executePairs>>;
  allocations: Array<{
    pairId: string;
    arm: string;
    group: number;
    order: number;
  }>;
}> {
  const allocations: Array<{
    pairId: string;
    arm: string;
    group: number;
    order: number;
  }> = [];
  const summary = await executePairs({
    out: options.out,
    phase: "smoke",
    repoRoot: REPO_ROOT,
    lockPath: options.lockPath,
    verifyRepoBaseline: verifyCachedBaseline,
    ollamaClient: makeFakeOllama([]),
    runInnerSlot: async (context) => {
      allocations.push({
        pairId: context.slot.pairId,
        arm: context.slot.arm,
        group: context.attemptGroup,
        order: context.actualOrder,
      });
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
      allocations.push({
        pairId: context.slot.pairId,
        arm: context.slot.arm,
        group: context.attemptGroup,
        order: context.actualOrder,
      });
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
  return { summary, allocations };
}

describe("durable pre-dispatch slot reservations and interruption settlement", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("reserves before dispatch, settles throws atomically, and advances group on resume", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-res-throw-")),
    );
    const lockPath = join(sandbox, "res.lock");
    try {
      const outThrow = join(sandbox, "campaign-throw");
      await seedCalibratedCampaign({ out: outThrow });
      const runtimeThrow = makeSiblingRuntimeDirFromOut(outThrow);
      let reservationBeforeThrow: unknown;
      let capturedMarkersSnapshot = "";
      await expect(
        executePairs({
          out: outThrow,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          runInnerSlot: async () => {
            capturedMarkersSnapshot = await readFile(
              join(runtimeThrow, "pair-markers.json"),
              "utf8",
            );
            const parsed = JSON.parse(capturedMarkersSnapshot) as {
              slotReservations?: Array<{
                pairId: string;
                arm: string;
                attemptGroup: number;
                actualOrder: number;
                status: string;
              }>;
            };
            reservationBeforeThrow = parsed.slotReservations?.[0];
            throw new Error("simulated failure reading native evidence");
          },
        }),
      ).rejects.toThrow(/reading native evidence/i);

      expect(reservationBeforeThrow).toMatchObject({
        pairId: "inner-r1-01-inclusive-date-filter",
        arm: "bare-pi",
        attemptGroup: 1,
        actualOrder: 1,
        status: "reserved",
      });
      const afterThrow = await readEvidence(outThrow);
      expect(afterThrow.attempts.length).toBe(1);
      expect(afterThrow.attempts[0]?.attemptGroup).toBe(1);
      expect(afterThrow.attempts[0]?.actualOrder).toBe(1);
      expect(afterThrow.attempts[0]?.valid).toBe(false);
      expect(
        afterThrow.attempts[0]?.invalidationReasons.length,
      ).toBeGreaterThan(0);

      const { summary, allocations } = await _runSmokeCapturingOrders({
        out: outThrow,
        lockPath,
      });
      expect(allocations).toEqual([
        {
          pairId: "inner-r1-01-inclusive-date-filter",
          arm: "bare-pi",
          group: 2,
          order: 2,
        },
        {
          pairId: "inner-r1-01-inclusive-date-filter",
          arm: "magpie-legacy",
          group: 2,
          order: 3,
        },
        {
          pairId: "outer-r1-01-constraints-scheduling",
          arm: "bare-pi",
          group: 1,
          order: 4,
        },
        {
          pairId: "outer-r1-01-constraints-scheduling",
          arm: "magpie-legacy",
          group: 1,
          order: 5,
        },
      ]);
      expect(summary.completedPairs).toBe(2);
      expect(summary.invalidGroups.length).toBe(1);

      const outCrash = join(sandbox, "campaign-crash");
      await seedCalibratedCampaign({ out: outCrash });
      await writeFile(
        join(makeSiblingRuntimeDirFromOut(outCrash), "pair-markers.json"),
        capturedMarkersSnapshot,
        { mode: 0o600 },
      );
      await recoverCampaign(outCrash, {
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
      });
      const afterCrash = await readEvidence(outCrash);
      expect(afterCrash.attempts.length).toBe(1);
      expect(afterCrash.attempts[0]?.invalidationReasons).toContain(
        "interrupted",
      );
      const crashResumed = await _runSmokeCapturingOrders({
        out: outCrash,
        lockPath,
      });
      expect(
        crashResumed.allocations.map((item) => {
          return { group: item.group, order: item.order };
        }),
      ).toEqual([
        { group: 2, order: 2 },
        { group: 2, order: 3 },
        { group: 1, order: 4 },
        { group: 1, order: 5 },
      ]);
      expect(crashResumed.summary.completedPairs).toBe(2);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("settles unfinished reservations across live SIGINT before row persistence", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-res-sig-")),
    );
    const lockPath = join(sandbox, "res-sig.lock");
    const outSignal = join(sandbox, "campaign-signal-window");
    try {
      await seedCalibratedCampaign({ out: outSignal });
      await new Promise<void>((resolveSig) => {
        const runPromise = executePairs({
          out: outSignal,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          onSignalExit: () => {
            resolveSig();
          },
          runInnerSlot: async (context) => {
            process.emit("SIGINT", "SIGINT");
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
        });
        runPromise.catch(() => {});
      });
      await recoverCampaign(outSignal, {
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
      });
      const afterSig = await readEvidence(outSignal);
      expect(afterSig.attempts.length).toBe(1);
      expect(afterSig.attempts[0]?.attemptGroup).toBe(1);
      expect(afterSig.attempts[0]?.actualOrder).toBe(1);
      expect(afterSig.attempts[0]?.valid).toBe(false);
      expect(afterSig.attempts[0]?.invalidationReasons).toContain(
        "interrupted",
      );
      const resumed = await _runSmokeCapturingOrders({
        out: outSignal,
        lockPath,
      });
      expect(
        resumed.allocations.map((item) => {
          return { group: item.group, order: item.order };
        }),
      ).toEqual([
        { group: 2, order: 2 },
        { group: 2, order: 3 },
        { group: 1, order: 4 },
        { group: 1, order: 5 },
      ]);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

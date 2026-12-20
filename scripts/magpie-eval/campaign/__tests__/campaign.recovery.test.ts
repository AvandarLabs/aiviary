import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createOwnedScratch, readEvidence } from "../../evidence/evidence.ts";
import type { Attempt } from "../../evidence/schemas.ts";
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

/** Runs a synthetic inner/outer smoke pair that crashes on a chosen hook. */
async function _runSmokeWithCrash(options: {
  out: string;
  lockPath: string;
  ollama: ReturnType<typeof makeFakeOllama>;
  repairOrder?: string[];
  afterSlotPersisted: (attempt: Readonly<Attempt>) => void;
}): Promise<void> {
  await executePairs({
    out: options.out,
    phase: "smoke",
    repoRoot: REPO_ROOT,
    lockPath: options.lockPath,
    verifyRepoBaseline: verifyCachedBaseline,
    ollamaClient: options.ollama,
    runInnerSlot: async (context) => {
      if (
        options.repairOrder !== undefined &&
        context.slot.pairId === "inner-r1-01-inclusive-date-filter"
      ) {
        options.repairOrder.push(context.slot.arm);
      }
      return buildSyntheticAttempt({
        campaignId: context.campaignId,
        slot: context.slot,
        configId: context.configId,
        attemptGroup: context.attemptGroup,
        actualOrder: context.actualOrder,
        mode: "loss",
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
        mode: "loss",
      });
    },
    afterSlotPersisted: options.afterSlotPersisted,
  });
}

/** Asserts that no completed pair in `out` mixes attempt groups. */
async function _assertNoMixedGroups(
  out: string,
  summary: Awaited<ReturnType<typeof executePairs>>,
): Promise<void> {
  const evidence = await readEvidence(out);
  expect(evidence.attempts.length).toBe(5);
  const observations = summary.tiers.inner.observations.concat(
    summary.tiers.outer.observations,
  );
  const mixedCount = observations.filter((observation) => {
    const groups = new Set(
      evidence.attempts
        .filter((row) => {
          return (
            row.slot.pairId === observation.pairId &&
            row.attemptGroup === observation.attemptGroup
          );
        })
        .map((row) => {
          return row.attemptGroup;
        }),
    );
    return groups.size !== 1;
  }).length;
  expect(mixedCount).toBe(0);
}

describe("campaign recovery for torn pairs and valid smoke losses", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("keeps a valid smoke loss and invalidates a torn pair", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-torn-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      const { campaign } = await seedCalibratedCampaign({ out });
      const leftoverScratch = await createOwnedScratch({
        parentDir: join(makeSiblingRuntimeDirFromOut(out), "scratch"),
        runId: campaign.runId,
        out,
      });
      const ollama = makeFakeOllama([]);
      await expect(
        _runSmokeWithCrash({
          out,
          lockPath,
          ollama,
          afterSlotPersisted: (attempt) => {
            if (attempt.slot.order === 1 && attempt.attemptGroup === 1) {
              throw new Error("simulated crash before arm 2");
            }
          },
        }),
      ).rejects.toThrow("simulated crash before arm 2");
      await expect(lstat(leftoverScratch)).rejects.toThrow();
      expect((await readEvidence(out)).attempts.length).toBe(1);

      const repairOrder: string[] = [];
      let outerRowsPersisted = 0;
      await expect(
        _runSmokeWithCrash({
          out,
          lockPath,
          ollama,
          repairOrder,
          afterSlotPersisted: (attempt) => {
            if (attempt.slot.tier === "outer") {
              outerRowsPersisted += 1;
              if (outerRowsPersisted === 2) {
                throw new Error("simulated crash before outer pair marker");
              }
            }
          },
        }),
      ).rejects.toThrow("simulated crash before outer pair marker");
      expect(repairOrder).toEqual(["bare-pi", "magpie-legacy"]);

      const recovered = await recoverCampaign(out, {
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
      });
      expect(recovered.gates.L3).toBe("passed");
      const replayedValidSlots: string[] = [];
      const smokeSummary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: ollama,
        runInnerSlot: async (context) => {
          replayedValidSlots.push(`${context.slot.pairId}:${context.slot.arm}`);
          throw new Error("should not replay valid inner smoke loss");
        },
        runOuterSlot: async (context) => {
          replayedValidSlots.push(`${context.slot.pairId}:${context.slot.arm}`);
          throw new Error("should not replay valid outer smoke loss");
        },
      });
      expect(replayedValidSlots).toEqual([]);
      expect(smokeSummary.completedPairs).toBe(2);
      expect(smokeSummary.tiers.inner.armA.timedPasses).toBe(0);
      expect(smokeSummary.tiers.inner.armB.timedPasses).toBe(0);
      expect(smokeSummary.tiers.outer.validPairs).toBe(1);
      await _assertNoMixedGroups(out, smokeSummary);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

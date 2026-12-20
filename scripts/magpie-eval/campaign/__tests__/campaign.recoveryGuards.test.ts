import {
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import type { Attempt } from "../../evidence/schemas.ts";
import { buildSchedule } from "../../schedule/schedule.ts";
import { executePairs } from "../campaign.ts";
import { makeSiblingRuntimeDirFromOut, recoverCampaign } from "../recovery.ts";
import {
  buildSyntheticAttempt,
  getRepoPins,
  makeFakeOllama,
  obs,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

/** Seeds an inner smoke pair and an outer smoke pair with 0 collected tests. */
async function _seedUnverifiedOuterSmoke(out: string): Promise<void> {
  const { campaign, bareId, legacyId } = await seedCalibratedCampaign({ out });
  const allSlots = buildSchedule(campaign.contractId, { root: REPO_ROOT });
  const rows: Attempt[] = [
    buildSyntheticAttempt({
      campaignId: campaign.runId,
      slot: allSlots[0]!,
      configId: bareId,
      attemptGroup: 1,
      actualOrder: 1,
      mode: "pass",
    }),
    buildSyntheticAttempt({
      campaignId: campaign.runId,
      slot: allSlots[1]!,
      configId: legacyId,
      attemptGroup: 1,
      actualOrder: 2,
      mode: "pass",
    }),
    buildSyntheticAttempt({
      campaignId: campaign.runId,
      slot: allSlots[2]!,
      configId: bareId,
      attemptGroup: 1,
      actualOrder: 3,
      mode: "loss",
    }),
    {
      ...buildSyntheticAttempt({
        campaignId: campaign.runId,
        slot: allSlots[3]!,
        configId: legacyId,
        attemptGroup: 1,
        actualOrder: 4,
        mode: "loss",
      }),
      grade: {
        nativeRunId: "harbor-job-0001",
        nativeGradeOrTrialId: "trial-out-0001",
        collected: obs(0),
        passed: obs(0),
        failed: obs(0),
        verifierStatus: "failed",
        outcome: "fail",
        reward: 0,
        timedPass: false,
        successAfterTimeout: false,
        complete: true,
        reasonCodes: ["task_failed"],
      },
    },
  ];
  for (const row of rows) {
    await saveEvidence({ out, kind: "attempt", value: row });
  }
}

describe("campaign recovery guards and smoke gate enforcement", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("rejects run before smoke, stale lock, and unowned scratch", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-guards-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      await seedCalibratedCampaign({ out });
      const ollama = makeFakeOllama([]);
      await expect(
        executePairs({
          out,
          phase: "run",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: ollama,
        }),
      ).rejects.toThrow(/L3|smoke/i);

      await writeFile(
        lockPath,
        `${JSON.stringify({
          pid: 999999,
          runId: "run-other999",
          token: "a".repeat(32),
          acquiredAtUtc: "2026-12-19T00:00:00.000Z",
        })}\n`,
        { mode: 0o600 },
      );
      await expect(
        executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: ollama,
        }),
      ).rejects.toThrow(/lock/i);
      expect((await lstat(lockPath)).isFile()).toBe(true);
      await rm(lockPath);

      const foreignScratch = join(
        makeSiblingRuntimeDirFromOut(out),
        "scratch",
        "unowned-dir",
      );
      await mkdir(foreignScratch, { recursive: true, mode: 0o700 });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/scratch/i);
      expect((await lstat(foreignScratch)).isDirectory()).toBe(true);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects unverified outer smoke and tampered cleanInputHashes", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-pins-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      const { campaign } = await seedCalibratedCampaign({ out });
      const summary = await executePairs({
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
            mode: "no_verifier_tests",
          });
        },
      });
      expect(summary.completedPairs).toBe(1);
      expect(summary.exitCode).toBe(1);
      expect((await readEvidence(out)).campaign.gates.L3).toBe("pending");

      await saveEvidence({
        out,
        kind: "campaign",
        value: {
          ...campaign,
          cleanInputHashes: {
            ...campaign.cleanInputHashes,
            scheduleManifest: "f".repeat(64),
          },
        },
      });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/pin|drift|hash/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects unverified outer smoke in recovery and missing arm pins", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-rec-outer-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      await _seedUnverifiedOuterSmoke(out);
      const recovered = await recoverCampaign(out, {
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
      });
      expect(recovered.gates.L3).toBe("pending");

      const executedOuterGroups: number[] = [];
      const smokeSummary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: makeFakeOllama([]),
        runOuterSlot: async (context) => {
          executedOuterGroups.push(context.attemptGroup);
          return buildSyntheticAttempt({
            campaignId: context.campaignId,
            slot: context.slot,
            configId: context.configId,
            attemptGroup: context.attemptGroup,
            actualOrder: context.actualOrder,
            mode: "loss",
          });
        },
      });
      expect(executedOuterGroups).toEqual([2, 2]);
      expect(smokeSummary.completedPairs).toBe(2);
      expect((await readEvidence(out)).campaign.gates.L3).toBe("passed");

      const loaded = await readEvidence(out);
      await saveEvidence({
        out,
        kind: "resources",
        value: loaded.resources.filter((item) => {
          return item.arm === "bare-pi";
        }),
      });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/configId|resource|pin/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

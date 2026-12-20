import { lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { readEvidence } from "../../evidence/evidence.ts";
import type { OllamaResidencyClient } from "../../supervisor/supervisor.ts";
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

/** Runs a campaign phase with optional fault injection on a chosen pair. */
async function _runPhaseWithFault(options: {
  out: string;
  lockPath: string;
  phase: "smoke" | "run";
  ollama: OllamaResidencyClient;
  faultPairId?: string;
  outerMode?: "pass" | "loss";
  executed?: string[];
  onReport?: () => void;
}): Promise<Awaited<ReturnType<typeof executePairs>>> {
  return executePairs({
    out: options.out,
    phase: options.phase,
    repoRoot: REPO_ROOT,
    lockPath: options.lockPath,
    verifyRepoBaseline: verifyCachedBaseline,
    ollamaClient: options.ollama,
    runInnerSlot: async (context) => {
      options.executed?.push(
        `${context.slot.pairId}:${context.slot.arm}:g${context.attemptGroup}`,
      );
      return buildSyntheticAttempt({
        campaignId: context.campaignId,
        slot: context.slot,
        configId: context.configId,
        attemptGroup: context.attemptGroup,
        actualOrder: context.actualOrder,
        mode: context.slot.pairId === options.faultPairId ? "fault" : "pass",
      });
    },
    runInnerReport: async () => {
      options.onReport?.();
      return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
    },
    runOuterSlot: async (context) => {
      options.executed?.push(
        `${context.slot.pairId}:${context.slot.arm}:g${context.attemptGroup}`,
      );
      return buildSyntheticAttempt({
        campaignId: context.campaignId,
        slot: context.slot,
        configId: context.configId,
        attemptGroup: context.attemptGroup,
        actualOrder: context.actualOrder,
        mode: options.outerMode ?? "pass",
      });
    },
  });
}

/** Creates an Ollama mock that evicts residency on demand to test reloads. */
function _createEvictableOllama(): {
  client: OllamaResidencyClient;
  evict: () => void;
} {
  let running = false;
  return {
    evict: () => {
      running = false;
    },
    client: {
      listTags: async () => {
        return [{ name: "inkling-2-mini-128k:latest", digest: DIG_B }];
      },
      listRunning: async () => {
        return running
          ? [
              {
                name: "inkling-2-mini-128k:latest",
                digest: DIG_B,
                contextLength: 131072,
              },
            ]
          : [];
      },
      warmModel: async () => {
        running = true;
      },
    },
  };
}

describe("campaign pair execution and residency forwarding", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("halts on fault, repairs in new group, and completes all 11 pairs", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-full-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      await seedCalibratedCampaign({ out });
      const ollama = makeFakeOllama([]);
      let nativeReportCalls = 0;
      const smokeSummary = await _runPhaseWithFault({
        out,
        lockPath,
        phase: "smoke",
        ollama,
        outerMode: "loss",
        onReport: () => {
          nativeReportCalls += 1;
        },
      });
      expect(smokeSummary.completedPairs).toBe(2);
      expect(nativeReportCalls).toBe(2);
      expect((await readEvidence(out)).campaign.gates.L3).toBe("passed");

      const executedBeforeFault: string[] = [];
      const faultSummary = await _runPhaseWithFault({
        out,
        lockPath,
        phase: "run",
        ollama,
        faultPairId: "inner-r1-02-stable-dedupe",
        executed: executedBeforeFault,
        onReport: () => {
          nativeReportCalls += 1;
        },
      });
      expect(executedBeforeFault).toEqual([
        "inner-r1-02-stable-dedupe:magpie-legacy:g1",
      ]);
      expect(faultSummary.complete).toBe(false);
      expect(faultSummary.exitCode).toBe(1);
      expect(faultSummary.reasonCodes).toContain("transport_failed");

      const resumedSlots: string[] = [];
      const fullSummary = await _runPhaseWithFault({
        out,
        lockPath,
        phase: "run",
        ollama,
        executed: resumedSlots,
        onReport: () => {
          nativeReportCalls += 1;
        },
      });
      expect(resumedSlots.slice(0, 2)).toEqual([
        "inner-r1-02-stable-dedupe:magpie-legacy:g2",
        "inner-r1-02-stable-dedupe:bare-pi:g2",
      ]);
      expect(resumedSlots.length).toBe(18);
      expect(fullSummary.complete).toBe(true);
      expect(fullSummary.exitCode).toBe(0);
      expect(fullSummary.completedPairs).toBe(11);
      expect(fullSummary.tiers.inner.validPairs).toBe(8);
      expect(fullSummary.tiers.outer.validPairs).toBe(3);
      expect(fullSummary.tiers.inner.armA.attempts).toBe(8);
      expect(fullSummary.tiers.inner.armB.attempts).toBe(8);
      expect(fullSummary.tiers.outer.armA.attempts).toBe(3);
      expect(fullSummary.tiers.outer.armB.attempts).toBe(3);
      expect(fullSummary.invalidGroups.length).toBe(1);
      expect((await readEvidence(out)).campaign.gates.L4).toBe("passed");

      const remainingScratch = await readdir(
        join(makeSiblingRuntimeDirFromOut(out), "scratch"),
      ).catch(() => {
        return [];
      });
      expect(remainingScratch).toEqual([]);
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("forwards campaignLock, reload state, and uvCacheDir to slots", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-residency-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      await seedCalibratedCampaign({ out });
      const { client, evict } = _createEvictableOllama();
      let slotCounter = 0;
      const seenContexts: Array<{
        hasLock: boolean;
        lockPathMatches: boolean;
        hasUpstream: boolean;
      }> = [];
      const seenReportUvCaches: string[] = [];
      const summary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        upstream: new URL("http://127.0.0.1:11434"),
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: client,
        runInnerSlot: async (context) => {
          slotCounter += 1;
          seenContexts.push({
            hasLock: context.campaignLock !== undefined,
            lockPathMatches: context.campaignLock.lockPath === lockPath,
            hasUpstream: context.upstream instanceof URL,
          });
          if (slotCounter === 1) {
            evict();
          }
          return buildSyntheticAttempt({
            campaignId: context.campaignId,
            slot: context.slot,
            configId: context.configId,
            attemptGroup: context.attemptGroup,
            actualOrder: context.actualOrder,
            mode: "pass",
          });
        },
        runInnerReport: async (context) => {
          seenReportUvCaches.push(context.uvCacheDir);
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        runOuterSlot: async (context) => {
          seenContexts.push({
            hasLock: context.campaignLock !== undefined,
            lockPathMatches: context.campaignLock.lockPath === lockPath,
            hasUpstream: context.upstream instanceof URL,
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
      expect(seenContexts.length).toBe(4);
      expect(
        seenContexts.every((item) => {
          return item.hasLock && item.lockPathMatches && item.hasUpstream;
        }),
      ).toBe(true);
      expect(summary.completedPairs).toBe(2);
      const persisted = await readEvidence(out);
      expect(persisted.attempts[0]?.warmState).toBe("warm");
      expect(persisted.attempts[0]?.reloaded).toBe(false);
      expect(persisted.attempts[1]?.warmState).toBe("reloaded");
      expect(persisted.attempts[1]?.reloaded).toBe(true);
      expect(seenReportUvCaches.length).toBe(2);
      expect(
        seenReportUvCaches.every((dir) => {
          return dir.endsWith(join("uv-tools", "smevals-cache"));
        }),
      ).toBe(true);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("halts with grader_failed when native inner report fails", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-repfail-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      await seedCalibratedCampaign({ out });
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
          throw new Error("uvx offline smevals report failed");
        },
      });
      expect(summary.complete).toBe(false);
      expect(summary.exitCode).toBe(1);
      expect(summary.completedPairs).toBe(0);
      expect(summary.reasonCodes).toContain("grader_failed");
      const persisted = await readEvidence(out);
      expect(persisted.attempts.length).toBe(1);
      expect(persisted.attempts[0]?.valid).toBe(false);
      expect(persisted.attempts[0]?.invalidationReasons).toContain(
        "grader_failed",
      );
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

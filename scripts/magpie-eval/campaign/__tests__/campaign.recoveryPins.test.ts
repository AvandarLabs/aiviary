import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import type { Attempt } from "../../evidence/schemas.ts";
import { buildSchedule } from "../../schedule/schedule.ts";
import {
  assertCampaignPinsUnchanged,
  makeSiblingRuntimeDirFromOut,
  recoverCampaign,
} from "../recovery.ts";
import {
  buildSyntheticAttempt,
  getRepoPins,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

/** Persists a list of attempts sequentially into `out`. */
async function _saveAttemptsInOrder(
  out: string,
  rows: readonly Attempt[],
): Promise<void> {
  for (const row of rows) {
    await saveEvidence({ out, kind: "attempt", value: row });
  }
}

describe("campaign recovery pins, pair markers, and chronology", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("fails closed on omitted sourceHashes, tampered markers, and conflicting configIds", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-rec-hardening-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      const { campaign } = await seedCalibratedCampaign({ out });
      const withoutSourceHashes = { ...campaign };
      delete withoutSourceHashes.sourceHashes;
      await expect(
        assertCampaignPinsUnchanged(
          withoutSourceHashes,
          REPO_ROOT,
          verifyCachedBaseline,
        ),
      ).rejects.toThrow(/sourceHashes|pin/i);
      await saveEvidence({ out, kind: "campaign", value: withoutSourceHashes });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/sourceHashes|pin/i);

      await saveEvidence({ out, kind: "campaign", value: campaign });
      const runtimeDir = makeSiblingRuntimeDirFromOut(out);
      await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
      const markerPath = join(runtimeDir, "pair-markers.json");
      await writeFile(
        markerPath,
        JSON.stringify({
          schemaVersion: 1,
          runId: campaign.runId,
          completedPairs: {},
          invalidGroups: {},
          LEAKED_KEY_9911: "SECRET_VALUE_8822",
        }),
        { mode: 0o600 },
      );
      let unknownKeyError = "";
      try {
        await recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        });
      } catch (error: unknown) {
        unknownKeyError =
          error instanceof Error ? error.message : String(error);
      }
      expect(unknownKeyError).toMatch(/pair-markers\.json|unknown_key/i);
      expect(unknownKeyError).not.toContain("LEAKED_KEY_9911");
      expect(unknownKeyError).not.toContain("SECRET_VALUE_8822");

      await writeFile(markerPath, '{ "bad": "CORRUPT_SECRET_7733"', {
        mode: 0o600,
      });
      let corruptJsonError = "";
      try {
        await recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        });
      } catch (error: unknown) {
        corruptJsonError =
          error instanceof Error ? error.message : String(error);
      }
      expect(corruptJsonError).toMatch(/invalid json/i);
      expect(corruptJsonError).not.toContain("CORRUPT_SECRET_7733");
      await rm(markerPath, { force: true });

      const loaded = await readEvidence(out);
      const bareResource = loaded.resources.find((item) => {
        return item.arm === "bare-pi";
      })!;
      await saveEvidence({
        out,
        kind: "resources",
        value: [
          ...loaded.resources,
          { ...bareResource, configId: "f".repeat(64) },
        ],
      });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/conflicting.*configId/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects duplicate ordinals, interleaved pairs, and out-of-order retries", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-chrono-")),
    );
    const lockPath = join(sandbox, "chrono.lock");
    try {
      const outDup = join(sandbox, "campaign-dup");
      const { campaign, bareId, legacyId } = await seedCalibratedCampaign({
        out: outDup,
      });
      const allSlots = buildSchedule(campaign.contractId, { root: REPO_ROOT });
      const dupRows = allSlots.map((slot) => {
        const firstArm = slot.pairOrder === "AB" ? "bare-pi" : "magpie-legacy";
        return buildSyntheticAttempt({
          campaignId: campaign.runId,
          slot,
          configId: slot.arm === "bare-pi" ? bareId : legacyId,
          attemptGroup: 1,
          actualOrder: slot.arm === firstArm ? 1 : 2,
          mode: "pass",
        });
      });
      await _saveAttemptsInOrder(outDup, dupRows);
      await expect(
        recoverCampaign(outDup, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/order|chronolog|ordinal|duplicate/i);

      const outInterleaved = join(sandbox, "campaign-interleaved");
      const { campaign: c2 } = await seedCalibratedCampaign({
        out: outInterleaved,
      });
      const interleavedItems = [
        { slot: allSlots[0]!, order: 1 },
        { slot: allSlots[2]!, order: 2 },
        { slot: allSlots[1]!, order: 3 },
        { slot: allSlots[3]!, order: 4 },
      ];
      await _saveAttemptsInOrder(
        outInterleaved,
        interleavedItems.map((item) => {
          return buildSyntheticAttempt({
            campaignId: c2.runId,
            slot: item.slot,
            configId: item.slot.arm === "bare-pi" ? bareId : legacyId,
            attemptGroup: 1,
            actualOrder: item.order,
            mode: "pass",
          });
        }),
      );
      await expect(
        recoverCampaign(outInterleaved, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/order|chronolog|interleav|sequence/i);

      const outRetry = join(sandbox, "campaign-bad-retry");
      const { campaign: c3 } = await seedCalibratedCampaign({ out: outRetry });
      const badRetryItems = [
        { slot: allSlots[0]!, group: 2, order: 1, mode: "pass" as const },
        { slot: allSlots[1]!, group: 2, order: 2, mode: "pass" as const },
        { slot: allSlots[0]!, group: 1, order: 3, mode: "fault" as const },
      ];
      await _saveAttemptsInOrder(
        outRetry,
        badRetryItems.map((item) => {
          return buildSyntheticAttempt({
            campaignId: c3.runId,
            slot: item.slot,
            configId: item.slot.arm === "bare-pi" ? bareId : legacyId,
            attemptGroup: item.group,
            actualOrder: item.order,
            mode: item.mode,
          });
        }),
      );
      await expect(
        recoverCampaign(outRetry, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/order|chronolog|retry|group/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("rejects a second arm recorded after an invalid first arm in group 1", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-invfirst-")),
    );
    try {
      const out = join(sandbox, "campaign-invfirst");
      const lockPath = join(sandbox, "invfirst.lock");
      const seeded = await seedCalibratedCampaign({ out });
      const slots = buildSchedule(seeded.commonId, { root: REPO_ROOT });
      const smokePair = slots.filter((slot) => {
        return slot.pairId === "inner-r1-01-inclusive-date-filter";
      });
      const resources = (await readEvidence(out)).resources;
      const bareCfg = resources.find((item) => {
        return item.arm === "bare-pi" && item.calibrationLabel === "bare";
      })!.configId;
      const legacyCfg = resources.find((item) => {
        return (
          item.arm === "magpie-legacy" && item.calibrationLabel === "addendum"
        );
      })!.configId;
      const cfgFor = (arm: "bare-pi" | "magpie-legacy") => {
        return arm === "bare-pi" ? bareCfg : legacyCfg;
      };
      const rows: Attempt[] = [
        buildSyntheticAttempt({
          campaignId: seeded.campaign.runId,
          slot: smokePair[0]!,
          configId: cfgFor(smokePair[0]!.arm),
          attemptGroup: 1,
          actualOrder: 1,
          mode: "fault",
        }),
        buildSyntheticAttempt({
          campaignId: seeded.campaign.runId,
          slot: smokePair[1]!,
          configId: cfgFor(smokePair[1]!.arm),
          attemptGroup: 1,
          actualOrder: 2,
          mode: "pass",
        }),
        buildSyntheticAttempt({
          campaignId: seeded.campaign.runId,
          slot: smokePair[0]!,
          configId: cfgFor(smokePair[0]!.arm),
          attemptGroup: 2,
          actualOrder: 3,
          mode: "pass",
        }),
        buildSyntheticAttempt({
          campaignId: seeded.campaign.runId,
          slot: smokePair[1]!,
          configId: cfgFor(smokePair[1]!.arm),
          attemptGroup: 2,
          actualOrder: 4,
          mode: "pass",
        }),
      ];
      await _saveAttemptsInOrder(out, rows);
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/chronological|invalid first arm/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});

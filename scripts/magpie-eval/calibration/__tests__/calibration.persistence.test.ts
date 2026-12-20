import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import type { Campaign } from "../../evidence/schemas.ts";
import {
  calibrate,
  getCalibrationIdFromResources,
  EXPECTED_ACTIVE_CONTEXT,
  loadCalibrationManifest,
  reconcileCalibrationSeries,
  verifyPersistedCalibration,
} from "../calibration.ts";
import {
  buildTestObservations,
  createProbeFixtureBodies,
  createTestCampaign,
  createValidL2Controls,
  REPO_ROOT,
} from "./calibrationTestHelpers.ts";
import type { ProbeFixtureBodies } from "./calibrationTestHelpers.ts";

describe("persisted calibration verification and recalibration guard", () => {
  let fixtures: ProbeFixtureBodies;

  beforeAll(async () => {
    fixtures = await createProbeFixtureBodies("magpie-cal-persist-");
  }, 45_000);

  afterAll(async () => {
    if (fixtures?.probeRoot) {
      await rm(fixtures.probeRoot, { recursive: true, force: true });
    }
  });

  it("verifies persisted calibration hash, ordered steps, configIds, and deltas", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const observations = buildTestObservations(
      fixtures,
      [20, 20, 20, 21, 20, 21, 25, 30],
    );
    const reconciled = reconcileCalibrationSeries({
      manifest,
      steps: observations.steps,
      unmodifiedLegacy: observations.unmodifiedLegacy,
      root: REPO_ROOT,
    });
    const validCampaign: Campaign = {
      ...createTestCampaign(manifest.commonId),
      calibrationId: reconciled.calibrationId,
      activeContext: EXPECTED_ACTIVE_CONTEXT,
      gates: {
        L1: "passed",
        L2: "passed",
        L3: "pending",
        L4: "pending",
        L5: "pending",
      },
    };
    expect(() => {
      verifyPersistedCalibration({
        campaign: validCampaign,
        resources: reconciled.resources,
        manifest,
      });
    }).not.toThrow();

    expect(() => {
      verifyPersistedCalibration({
        campaign: { ...validCampaign, calibrationId: "0".repeat(64) },
        resources: reconciled.resources,
        manifest,
      });
    }).toThrow(/calibration id mismatch/i);

    const swapped = [...reconciled.resources];
    swapped[1] = reconciled.resources[2]!;
    swapped[2] = reconciled.resources[1]!;
    expect(() => {
      verifyPersistedCalibration({
        campaign: {
          ...validCampaign,
          calibrationId: getCalibrationIdFromResources(swapped),
        },
        resources: swapped,
        manifest,
      });
    }).toThrow(/step|order|mismatch/i);

    const truncated = reconciled.resources.slice(0, 7);
    expect(() => {
      verifyPersistedCalibration({
        campaign: {
          ...validCampaign,
          calibrationId: getCalibrationIdFromResources(truncated),
        },
        resources: truncated,
        manifest,
      });
    }).toThrow(/count mismatch/i);

    const badConfig = reconciled.resources.map((item, index) => {
      return index === 4 ? { ...item, configId: "f".repeat(64) } : item;
    });
    expect(() => {
      verifyPersistedCalibration({
        campaign: {
          ...validCampaign,
          calibrationId: getCalibrationIdFromResources(badConfig),
        },
        resources: badConfig,
        manifest,
      });
    }).toThrow(/configId/i);

    const badDelta = reconciled.resources.map((item, index) => {
      return index === 7
        ? {
            ...item,
            signedCalibrationDeltas: {
              ...item.signedCalibrationDeltas,
              serverTokens: { status: "observed" as const, value: 999 },
            },
          }
        : item;
    });
    expect(() => {
      verifyPersistedCalibration({
        campaign: {
          ...validCampaign,
          calibrationId: getCalibrationIdFromResources(badDelta),
        },
        resources: badDelta,
        manifest,
      });
    }).toThrow(/signed deltas/i);
  }, 30_000);

  it("rejects recalibration once scored reservations or post-L2 gates exist", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const observationsA = buildTestObservations(
      fixtures,
      [20, 20, 20, 21, 20, 21, 25, 30],
    );
    const observationsB = buildTestObservations(
      fixtures,
      [22, 22, 22, 23, 22, 23, 27, 35],
    );
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cal-guard-")),
    );
    const lockPath = join(tempRoot, "guard.lock");
    try {
      const outReserved = join(tempRoot, "campaign-reserved");
      await saveEvidence({
        out: outReserved,
        kind: "campaign",
        value: createTestCampaign(manifest.commonId),
      });
      await calibrate(outReserved, {
        root: REPO_ROOT,
        lockPath,
        l2Controls: createValidL2Controls(),
        runProbe: async (probe) => {
          return probe.label === "unmodified-legacy"
            ? observationsA.unmodifiedLegacy
            : observationsA.steps.find((item) => {
                return item.label === probe.label;
              })!;
        },
      });
      const beforeReserved = await readEvidence(outReserved);
      const runtimeReserved = join(
        tempRoot,
        ".campaign-reserved.magpie-runtime",
      );
      await mkdir(runtimeReserved, { recursive: true, mode: 0o700 });
      await writeFile(
        join(runtimeReserved, "pair-markers.json"),
        JSON.stringify({
          schemaVersion: 1,
          runId: beforeReserved.campaign.runId,
          completedPairs: {},
          invalidGroups: {},
          slotReservations: [
            {
              pairId: "inner-r1-01-inclusive-date-filter",
              arm: "bare-pi",
              attemptGroup: 1,
              actualOrder: 1,
              configId: beforeReserved.resources[0]!.configId,
              reservedAtUtc: "2026-12-19T00:00:00.000Z",
              status: "reserved",
            },
          ],
        }),
        { mode: 0o600 },
      );

      let probesRanOnReserved = 0;
      await expect(
        calibrate(outReserved, {
          root: REPO_ROOT,
          lockPath,
          l2Controls: createValidL2Controls(),
          runProbe: async (probe) => {
            probesRanOnReserved += 1;
            return probe.label === "unmodified-legacy"
              ? observationsB.unmodifiedLegacy
              : observationsB.steps.find((item) => {
                  return item.label === probe.label;
                })!;
          },
        }),
      ).rejects.toThrow(/recalibrat|populated|scored/i);
      expect(probesRanOnReserved).toBe(0);
      expect((await readEvidence(outReserved)).campaign.calibrationId).toBe(
        beforeReserved.campaign.calibrationId,
      );

      const outPassedL3 = join(tempRoot, "campaign-passed-l3");
      await saveEvidence({
        out: outPassedL3,
        kind: "campaign",
        value: {
          ...beforeReserved.campaign,
          gates: {
            L1: "passed",
            L2: "passed",
            L3: "passed",
            L4: "pending",
            L5: "pending",
          },
        },
      });
      await saveEvidence({
        out: outPassedL3,
        kind: "resources",
        value: beforeReserved.resources,
      });
      let probesRanOnL3 = 0;
      await expect(
        calibrate(outPassedL3, {
          root: REPO_ROOT,
          lockPath,
          l2Controls: createValidL2Controls(),
          runProbe: async (probe) => {
            probesRanOnL3 += 1;
            return probe.label === "unmodified-legacy"
              ? observationsB.unmodifiedLegacy
              : observationsB.steps.find((item) => {
                  return item.label === probe.label;
                })!;
          },
        }),
      ).rejects.toThrow(/recalibrat|populated|scored/i);
      expect(probesRanOnL3).toBe(0);
      expect((await readEvidence(outPassedL3)).campaign.calibrationId).toBe(
        beforeReserved.campaign.calibrationId,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);
});

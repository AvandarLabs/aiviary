import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import {
  CALIBRATION_PROBE_LABELS,
  RESOURCE_SCHEMA,
} from "../../evidence/schemas.ts";
import { measureInitial } from "../../meter/meter.ts";
import {
  buildCalibrationManifest,
  buildPairedOverheadInputs,
  calibrate,
  EXPECTED_ACTIVE_CONTEXT,
  loadCalibrationManifest,
  reconcileCalibrationSeries,
} from "../calibration.ts";
import type {
  CalibrationManifest,
  CalibrationProbeObservation,
} from "../calibration.ts";
import {
  buildTestObservations,
  createProbeFixtureBodies,
  createTestCampaign,
  createValidL2Controls,
  REPO_ROOT,
} from "./calibrationTestHelpers.ts";
import type { ProbeFixtureBodies } from "./calibrationTestHelpers.ts";

/** Replaces the body at `targetIndex` in a copy of `steps`. */
function _replaceStepBody(
  steps: readonly CalibrationProbeObservation[],
  targetIndex: number,
  bodyObject: Record<string, unknown>,
): CalibrationProbeObservation[] {
  return steps.map((step, index) => {
    return index === targetIndex
      ? { ...step, body: Buffer.from(JSON.stringify(bodyObject), "utf8") }
      : step;
  });
}

describe("calibration series reconciliation", () => {
  let fixtures: ProbeFixtureBodies;
  let manifest: CalibrationManifest;

  beforeAll(async () => {
    fixtures = await createProbeFixtureBodies("magpie-cal-reconcile-");
    manifest = await loadCalibrationManifest(REPO_ROOT);
  }, 45_000);

  afterAll(async () => {
    if (fixtures?.probeRoot) {
      await rm(fixtures.probeRoot, { recursive: true, force: true });
    }
  });

  it("reconciles signed increments, paired overhead, and persistence", async () => {
    const rebuilt = await buildCalibrationManifest(REPO_ROOT);
    expect(manifest).toEqual(rebuilt);
    expect(manifest.steps).toHaveLength(8);
    expect(
      manifest.steps.map((step) => {
        return step.label;
      }),
    ).toEqual([...CALIBRATION_PROBE_LABELS]);

    const observations = buildTestObservations(
      fixtures,
      [20, 20, 20, 21, 20, 21, 25, 30],
    );
    const outDir = join(fixtures.probeRoot, "campaign-out");
    await saveEvidence({
      out: outDir,
      kind: "campaign",
      value: createTestCampaign(manifest.commonId),
    });
    const resources = await calibrate(outDir, {
      root: REPO_ROOT,
      lockPath: join(fixtures.probeRoot, "cal-series.lock"),
      l2Controls: createValidL2Controls(),
      runProbe: async (probe) => {
        if (probe.label === "unmodified-legacy") {
          return observations.unmodifiedLegacy;
        }
        return observations.steps.find((item) => {
          return item.label === probe.label;
        })!;
      },
    });
    expect(resources).toHaveLength(8);
    resources.forEach((resource) => {
      expect(() => {
        RESOURCE_SCHEMA.parse(resource);
      }).not.toThrow();
    });
    const deltas = resources.slice(1).map((resource) => {
      return resource.signedCalibrationDeltas.serverTokens.status === "observed"
        ? resource.signedCalibrationDeltas.serverTokens.value
        : Number.NaN;
    });
    expect(deltas).toEqual([0, 0, 1, -1, 1, 4, 5]);
    const persisted = await readEvidence(outDir);
    expect(persisted.resources).toEqual(resources);
    expect(persisted.attempts).toEqual([]);
    expect(persisted.campaign.gates.L2).toBe("passed");
    expect(persisted.campaign.activeContext).toBe(EXPECTED_ACTIVE_CONTEXT);
  }, 30_000);

  it("keeps scored task bytes distinct from calibration step bytes", () => {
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
    const scoredRequest = structuredClone(fixtures.legacyRequest);
    (scoredRequest["messages"] as Array<{ content: unknown }>)[1]!.content =
      "Fix src/filter.js to include both endpoints.";
    const scoredInitial = measureInitial(
      Buffer.from(JSON.stringify(scoredRequest), "utf8"),
      { arm: "magpie-legacy" },
    );
    const pairedOverhead = buildPairedOverheadInputs({
      initial: scoredInitial,
      firstPromptTokens: { status: "observed", value: 42 },
      calibrationResources: reconciled.resources,
      arm: "magpie-legacy",
    });
    expect(pairedOverhead.calibrationStepBytes).toEqual({
      status: "observed",
      value: reconciled.resources[7]!.resourceByteCounts.totalBytes,
    });
    expect(pairedOverhead.taskBytes).toBe(
      Buffer.byteLength("Fix src/filter.js to include both endpoints.", "utf8"),
    );
    expect(pairedOverhead.firstPromptTokens).toEqual({
      status: "observed",
      value: 42,
    });
  });

  it("rejects mismatched unmodified legacy, request params, and prompt drift", () => {
    const observations = buildTestObservations(
      fixtures,
      [20, 20, 20, 21, 20, 21, 25, 30],
    );
    const mutatedUnmodified = structuredClone(fixtures.legacyRequest);
    (mutatedUnmodified["messages"] as Array<{ content: string }>)[0]!.content +=
      "\ndrift";
    expect(() => {
      reconcileCalibrationSeries({
        manifest,
        steps: observations.steps,
        unmodifiedLegacy: {
          ...observations.unmodifiedLegacy,
          body: Buffer.from(JSON.stringify(mutatedUnmodified), "utf8"),
        },
        root: REPO_ROOT,
      });
    }).toThrow();

    const mutatedParams = structuredClone(fixtures.bareRequest);
    mutatedParams["temperature"] = 0.5;
    expect(() => {
      reconcileCalibrationSeries({
        manifest,
        steps: _replaceStepBody(observations.steps, 1, mutatedParams),
        unmodifiedLegacy: observations.unmodifiedLegacy,
        root: REPO_ROOT,
      });
    }).toThrow();

    const changedTask = structuredClone(fixtures.bareRequest);
    (changedTask["messages"] as Array<{ content: unknown }>)[1]!.content =
      "Reply with YES PLEASE.";
    expect(() => {
      reconcileCalibrationSeries({
        manifest,
        steps: _replaceStepBody(observations.steps, 2, changedTask),
        unmodifiedLegacy: observations.unmodifiedLegacy,
        root: REPO_ROOT,
      });
    }).toThrow();

    const sameLengthMutated = structuredClone(fixtures.bareRequest);
    (sameLengthMutated["messages"] as Array<{ content: unknown }>)[1]!.content =
      "Reply with NO.";
    expect(() => {
      reconcileCalibrationSeries({
        manifest,
        steps: _replaceStepBody(observations.steps, 1, sameLengthMutated),
        unmodifiedLegacy: observations.unmodifiedLegacy,
        root: REPO_ROOT,
      });
    }).toThrow();
  });

  it("rejects absent token counters and swapped calibration steps", () => {
    const observations = buildTestObservations(
      fixtures,
      [20, 20, 20, 21, 20, 21, 25, 30],
    );
    const absentCounterSteps = observations.steps.map((step, index) => {
      return index === 4
        ? {
            ...step,
            firstPromptTokens: {
              status: "unknown" as const,
              reason: "provider_omitted" as const,
            },
          }
        : step;
    });
    expect(() => {
      reconcileCalibrationSeries({
        manifest,
        steps: absentCounterSteps,
        unmodifiedLegacy: observations.unmodifiedLegacy,
        root: REPO_ROOT,
      });
    }).toThrow();

    const swappedSteps = [...observations.steps];
    const brandingStep = swappedSteps[1]!;
    swappedSteps[1] = swappedSteps[2]!;
    swappedSteps[2] = brandingStep;
    expect(() => {
      reconcileCalibrationSeries({
        manifest,
        steps: swappedSteps,
        unmodifiedLegacy: observations.unmodifiedLegacy,
        root: REPO_ROOT,
      });
    }).toThrow();

    const swappedPayloads = _replaceStepBody(
      _replaceStepBody(observations.steps, 5, fixtures.vccOnlyRequest),
      6,
      fixtures.bareRequest,
    );
    expect(() => {
      reconcileCalibrationSeries({
        manifest,
        steps: swappedPayloads,
        unmodifiedLegacy: observations.unmodifiedLegacy,
        root: REPO_ROOT,
      });
    }).toThrow();
  });
});

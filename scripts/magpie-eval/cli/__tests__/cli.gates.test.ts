import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { getCalibrationIdFromResources } from "../../calibration/calibration.ts";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import type { Summary } from "../../report/report.ts";
import { parseEvalArgs, runEval } from "../cli.ts";
import { makeCampaign, makeResources } from "./cliTestFixtures.ts";
import {
  captureStreams,
  DIG_B,
  getPins,
  REPO_ROOT,
  verifyCachedBaseline,
} from "./cliTestHelpers.ts";

describe("magpie-eval CLI gate enforcement and source/summary drift", () => {
  beforeAll(async () => {
    await getPins();
  }, 30_000);

  it("blocks failed gates, rejects source/summary drift, and checks L2 outcome", async () => {
    const pins = await getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-gates-")),
    );
    const out = join(sandbox, "campaign");
    try {
      await saveEvidence({
        out,
        kind: "campaign",
        value: makeCampaign(pins, {
          L1: "pending",
          L2: "pending",
          L3: "pending",
          L4: "pending",
          L5: "pending",
        }),
      });
      const calFail = captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          ...calFail,
        }),
      ).toBe(1);
      expect(calFail.stderr.join("")).toContain("L1");

      await saveEvidence({
        out,
        kind: "campaign",
        value: makeCampaign(pins, {
          L1: "passed",
          L2: "pending",
          L3: "pending",
          L4: "pending",
          L5: "pending",
        }),
      });
      const smokeFail = captureStreams();
      expect(
        await runEval(parseEvalArgs(["smoke", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          ...smokeFail,
        }),
      ).toBe(1);
      expect(smokeFail.stderr.join("")).toContain("L2");

      const l2Passed = makeCampaign(pins, {
        L1: "passed",
        L2: "passed",
        L3: "pending",
        L4: "pending",
        L5: "pending",
      });
      await saveEvidence({ out, kind: "campaign", value: l2Passed });
      await saveEvidence({
        out,
        kind: "resources",
        value: makeResources(pins),
      });
      const runFail = captureStreams();
      expect(
        await runEval(parseEvalArgs(["run", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          ...runFail,
        }),
      ).toBe(1);
      expect(runFail.stderr.join("")).toContain("L3");

      const partialRep = captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          ...partialRep,
        }),
      ).toBe(1);
      expect(JSON.parse(partialRep.stdout.join("")).complete).toBe(false);

      await saveEvidence({
        out,
        kind: "campaign",
        value: {
          ...l2Passed,
          sourceHashes: { ...pins.sourceHashes, adapter: "f".repeat(64) },
        },
      });
      const driftRep = captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          ...driftRep,
        }),
      ).toBe(1);
      expect(driftRep.stderr.join("")).toMatch(/drift|pin/i);

      await saveEvidence({ out, kind: "campaign", value: l2Passed });
      const tamperedSummary = JSON.parse(partialRep.stdout.join("")) as Summary;
      await saveEvidence({
        out,
        kind: "summary",
        value: { ...tamperedSummary, summarySha256: "e".repeat(64) },
      });
      const sumDriftRep = captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          ...sumDriftRep,
        }),
      ).toBe(1);
      expect(sumDriftRep.stderr.join("")).toMatch(/drift|differ/i);

      await saveEvidence({
        out,
        kind: "campaign",
        value: makeCampaign(pins, {
          L1: "passed",
          L2: "pending",
          L3: "pending",
          L4: "pending",
          L5: "pending",
        }),
      });
      const calPending = captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "cli-gates.lock"),
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          calibrate: async () => {
            return makeResources(pins);
          },
          ...calPending,
        }),
      ).toBe(1);
      expect(calPending.stderr.join("")).toMatch(/L2/i);

      let receivedL2Controls: unknown;
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "cli-gates.lock"),
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          runL2Controls: async () => {
            return {
              modelDigest: DIG_B,
              activeContext: 131072,
              localRoutesOnly: true,
              bareEditToolCall: { editEvents: 1, callStarts: 1 },
              legacyEditToolCall: { editEvents: 1, callStarts: 2 },
              legacyRecallVerified: true,
              legacySessionOnDisk: true,
            };
          },
          calibrate: async (targetOut, opts) => {
            receivedL2Controls = await opts?.runL2Controls?.({});
            const resources = makeResources(pins);
            const existing = await readEvidence(targetOut);
            await saveEvidence({
              out: targetOut,
              kind: "resources",
              value: resources,
            });
            await saveEvidence({
              out: targetOut,
              kind: "campaign",
              value: {
                ...existing.campaign,
                calibrationId: getCalibrationIdFromResources(resources),
                activeContext: 131072,
                gates: { ...existing.campaign.gates, L2: "passed" },
              },
            });
            return resources;
          },
          ...captureStreams(),
        }),
      ).toBe(0);
      expect(
        (receivedL2Controls as { activeContext?: number }).activeContext,
      ).toBe(131072);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

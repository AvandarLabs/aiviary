import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { getCalibrationIdFromResources } from "../../calibration/calibration.ts";
import { makeSiblingRuntimeDirFromOut } from "../../campaign/recovery.ts";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import type { Attempt } from "../../evidence/schemas.ts";
import { buildReport } from "../../report/report.ts";
import type { Summary } from "../../report/report.ts";
import { buildSchedule } from "../../schedule/schedule.ts";
import { preparePrivateSiblingStagedCache } from "../../stage/stagedCache.ts";
import { parseEvalArgs, runEval } from "../cli.ts";
import {
  makeCampaign,
  makeResources,
  makeZeroWinAttempt,
} from "./cliTestFixtures.ts";
import {
  captureStreams,
  getPins,
  REPO_ROOT,
  verifyCachedBaseline,
} from "./cliTestHelpers.ts";
import type { RepoPins } from "./cliTestHelpers.ts";

/** Builds synthetic CLI deps that execute a full zero-win campaign offline. */
function _createReplayFlowDeps(
  pins: Readonly<RepoPins>,
  counters: { modelCalls: number; graderCalls: number },
) {
  const allSlots = buildSchedule(pins.commonId, { root: REPO_ROOT });
  return {
    repoRoot: REPO_ROOT,
    isInteractive: false,
    verifyRepoBaseline: verifyCachedBaseline,
    stageInputs: async (opts: Readonly<{ inputs: string; out: string }>) => {
      const campaign = makeCampaign(pins, {
        L1: "passed",
        L2: "pending",
        L3: "pending",
        L4: "pending",
        L5: "pending",
      });
      await preparePrivateSiblingStagedCache({
        canonicalInputs: opts.inputs,
        canonicalOut: opts.out,
        runId: campaign.runId,
      });
      await saveEvidence({
        out: opts.out,
        inputs: opts.inputs,
        kind: "campaign",
        value: campaign,
      });
      return campaign;
    },
    calibrate: async (targetOut: string) => {
      counters.modelCalls += 9;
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
    executePairs: async (
      opts: Readonly<{ out: string; phase: "smoke" | "run" }>,
    ): Promise<Summary> => {
      const loaded = await readEvidence(opts.out);
      const existingKeys = new Set(
        loaded.attempts.map((row) => {
          return `${row.slot.pairId}:${row.slot.arm}`;
        }),
      );
      const targetSlots =
        opts.phase === "smoke" ? allSlots.slice(0, 4) : allSlots;
      const added: Attempt[] = [];
      for (const slot of targetSlots) {
        const key = `${slot.pairId}:${slot.arm}`;
        if (existingKeys.has(key)) {
          continue;
        }
        counters.modelCalls += 1;
        counters.graderCalls += 1;
        const row = makeZeroWinAttempt({
          runId: loaded.campaign.runId,
          slot,
          pins,
        });
        await saveEvidence({ out: opts.out, kind: "attempt", value: row });
        added.push(row);
      }
      const summary = buildReport({
        campaign: loaded.campaign,
        resources: loaded.resources,
        attempts: [...loaded.attempts, ...added],
        root: REPO_ROOT,
      });
      await saveEvidence({ out: opts.out, kind: "summary", value: summary });
      const nextGates =
        opts.phase === "smoke"
          ? { ...loaded.campaign.gates, L3: "passed" as const }
          : { ...loaded.campaign.gates, L4: "passed" as const };
      await saveEvidence({
        out: opts.out,
        kind: "campaign",
        value: { ...loaded.campaign, gates: nextGates },
      });
      return summary;
    },
  };
}

describe("magpie-eval CLI end-to-end replay and gate checks", () => {
  beforeAll(async () => {
    await getPins();
  }, 30_000);

  it("replays a completed campaign offline without inference or native grading", async () => {
    const pins = await getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-replay-")),
    );
    const inputs = join(sandbox, "private-inputs");
    const out = join(sandbox, "campaign-archive");
    await mkdir(join(inputs, "tasks", "constraints-scheduling"), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(
      join(inputs, "tasks", "constraints-scheduling", "instruction.md"),
      "Schedule meeting.\n",
      { mode: 0o600 },
    );
    const counters = { modelCalls: 0, graderCalls: 0 };
    const deps = _createReplayFlowDeps(pins, counters);
    try {
      const stageOut = captureStreams();
      expect(
        await runEval(
          parseEvalArgs([
            "stage",
            "--inputs",
            inputs,
            "--out",
            out,
            "--verbose",
          ]),
          { ...deps, ...stageOut },
        ),
      ).toBe(0);
      expect(JSON.parse(stageOut.stdout.join("")).gates.L1).toBe("passed");
      const runtimeDir = makeSiblingRuntimeDirFromOut(out);
      const cacheManifestRaw = await readFile(
        join(runtimeDir, "staged", "cache-manifest.json"),
        "utf8",
      );
      expect(cacheManifestRaw).not.toContain(inputs);
      expect(cacheManifestRaw).toContain(
        "tasks/constraints-scheduling/instruction.md",
      );
      expect(await readFile(join(out, "campaign.json"), "utf8")).not.toContain(
        inputs,
      );

      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          ...deps,
          lockPath: join(sandbox, "cli-flow.lock"),
          ...captureStreams(),
        }),
      ).toBe(0);
      expect(
        await runEval(parseEvalArgs(["smoke", "--out", out]), {
          ...deps,
          ...captureStreams(),
        }),
      ).toBe(0);

      const beforeCampaign = await readFile(join(out, "campaign.json"));
      const beforeAttempts = await readFile(join(out, "attempts.jsonl"));
      let repeatStageCalled = 0;
      const repeatOut = captureStreams();
      expect(
        await runEval(
          parseEvalArgs(["stage", "--inputs", inputs, "--out", out]),
          {
            ...deps,
            stageInputs: async () => {
              repeatStageCalled += 1;
              throw new Error("stageInputs must not run on occupied out");
            },
            ...repeatOut,
          },
        ),
      ).toBe(1);
      expect(repeatStageCalled).toBe(0);
      expect(repeatOut.stderr.join("")).toMatch(/occupied|existing/i);
      expect(await readFile(join(out, "campaign.json"))).toEqual(
        beforeCampaign,
      );
      expect(await readFile(join(out, "attempts.jsonl"))).toEqual(
        beforeAttempts,
      );

      const runOut = captureStreams();
      expect(
        await runEval(parseEvalArgs(["run", "--out", out]), {
          ...deps,
          ...runOut,
        }),
      ).toBe(0);
      const runSummary = JSON.parse(runOut.stdout.join("")) as Summary;
      expect(runSummary.complete).toBe(true);
      expect(runSummary.tiers.inner.armA.timedPasses).toBe(0);

      await rm(runtimeDir, { recursive: true, force: true });
      counters.modelCalls = 0;
      counters.graderCalls = 0;
      const rep1 = captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          ...deps,
          ...rep1,
        }),
      ).toBe(0);
      const rep2 = captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          ...deps,
          ...rep2,
        }),
      ).toBe(0);
      expect(rep2.stdout.join("")).toBe(rep1.stdout.join(""));
      expect([counters.modelCalls, counters.graderCalls]).toEqual([0, 0]);
      expect((await readEvidence(out)).campaign.gates.L5).toBe("passed");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

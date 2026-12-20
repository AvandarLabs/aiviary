import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../baseline/baseline.ts";
import { readEvidence } from "../../evidence/evidence.ts";
import { hashDirectoryTree, loadFixture } from "../../fixtures/fixtures.ts";
import { buildSchedule } from "../../schedule/schedule.ts";
import type { OllamaResidencyClient } from "../../supervisor/supervisor.ts";
import { executePairs } from "../campaign.ts";
import { makeSiblingRuntimeDirFromOut, recoverCampaign } from "../recovery.ts";
import {
  buildSyntheticAttempt,
  DIG_B,
  getRepoPins,
  makeFakeOllama,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

/** Seeds a staged outer task fixture and returns its expected metadata. */
async function _seedOuterTaskMetadata(
  outDir: string,
  runId: string,
): Promise<{
  bytes: number;
  instructionHash: string;
  verifierHash: string;
}> {
  const stagedDir = join(makeSiblingRuntimeDirFromOut(outDir), "staged");
  const taskDir = join(stagedDir, "tasks", "constraints-scheduling");
  await mkdir(join(taskDir, "tests"), { recursive: true });
  const instructionText = "Schedule the meetings cleanly without overlaps.\n";
  const testPyText = "def test_ok():\n    assert True\n";
  await writeFile(join(taskDir, "instruction.md"), instructionText, {
    mode: 0o600,
  });
  await writeFile(join(taskDir, "tests", "test_outputs.py"), testPyText, {
    mode: 0o600,
  });
  await writeFile(
    join(stagedDir, "cache-manifest.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        runId,
        entries: {
          "tasks/constraints-scheduling/instruction.md": {
            sha256: sha256Hex(Buffer.from(instructionText, "utf8")),
            bytes: Buffer.byteLength(instructionText, "utf8"),
            mode: 0o600,
          },
          "tasks/constraints-scheduling/tests/test_outputs.py": {
            sha256: sha256Hex(Buffer.from(testPyText, "utf8")),
            bytes: Buffer.byteLength(testPyText, "utf8"),
            mode: 0o600,
          },
        },
      },
      undefined,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  const verifierTree = await hashDirectoryTree(join(taskDir, "tests"));
  return {
    bytes: Buffer.byteLength(instructionText, "utf8"),
    instructionHash: `sha256:${sha256Hex(Buffer.from(instructionText, "utf8"))}`,
    verifierHash: `sha256:${verifierTree.treeHash}`,
  };
}

describe("sanitized dispatch fault row metadata and residency honesty", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("preserves inner metadata and provisioning phase on pre-launch throw", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-fault-pre-")),
    );
    const outPreLaunch = join(sandbox, "campaign-prelaunch");
    try {
      const fixture = await loadFixture("inclusive-date-filter", REPO_ROOT);
      const expectedBytes = Buffer.byteLength(fixture.prompt, "utf8");
      await seedCalibratedCampaign({ out: outPreLaunch });
      await expect(
        executePairs({
          out: outPreLaunch,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "pre.lock"),
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          provisionInnerContainer: async () => {
            throw new Error("docker compose up failed before worker start");
          },
        }),
      ).rejects.toThrow(/docker compose up failed/i);
      const preRow = (await readEvidence(outPreLaunch)).attempts[0]!;
      expect(preRow.valid).toBe(false);
      expect(preRow.taskBytes).toBe(expectedBytes);
      expect(preRow.pairedOverheadInputs.taskBytes).toBe(expectedBytes);
      expect(preRow.fixtureOrInstructionHash).toBe(
        `sha256:${fixture.publicTreeHash}`,
      );
      expect(preRow.verifierHash).toBe(`sha256:${fixture.verifierHash}`);
      expect(preRow.elapsedMs).toEqual({
        status: "unknown",
        reason: "unobserved",
      });
      expect(preRow.execution.lastObservedPhase).toBe("provisioning");
      expect(preRow.execution.terminalReason).toBe("launch_error");
      expect(preRow.reservedAtUtc).toMatch(/Z$/);
      expect(preRow.startedAtUtc).toEqual({
        status: "unknown",
        reason: "not_applicable",
      });
      expect(preRow.warmState).toBe("warm");
      expect(preRow.reloaded).toBe(false);
      expect(preRow.execution.supervisorTimeout).toBe(false);
      expect(preRow.execution.nativeTimeout).toBe(false);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("preserves observed reload and unknown timeouts on mid-dispatch throws", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-fault-disp-")),
    );
    const outDispatch = join(sandbox, "campaign-dispatch");
    const outDispatchWarm = join(sandbox, "campaign-dispatch-warm");
    try {
      const fixture = await loadFixture("inclusive-date-filter", REPO_ROOT);
      const expectedBytes = Buffer.byteLength(fixture.prompt, "utf8");
      await seedCalibratedCampaign({ out: outDispatch });
      let slotIndex = 0;
      let modelRunning = false;
      const evictingOllama: OllamaResidencyClient = {
        listTags: async () => {
          return [{ name: "inkling-2-mini-128k:latest", digest: DIG_B }];
        },
        listRunning: async () => {
          return modelRunning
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
          modelRunning = true;
        },
      };
      await expect(
        executePairs({
          out: outDispatch,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "disp.lock"),
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: evictingOllama,
          runInnerSlot: async (context) => {
            slotIndex += 1;
            if (slotIndex === 1) {
              modelRunning = false;
              return buildSyntheticAttempt({
                campaignId: context.campaignId,
                slot: context.slot,
                configId: context.configId,
                attemptGroup: context.attemptGroup,
                actualOrder: context.actualOrder,
                mode: "pass",
              });
            }
            throw new Error("unexpected dispatch error after worker start");
          },
          runInnerReport: async () => {
            return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
          },
        }),
      ).rejects.toThrow(/unexpected dispatch error/i);
      const dispRow = (await readEvidence(outDispatch)).attempts[1]!;
      expect(dispRow.valid).toBe(false);
      expect(dispRow.taskBytes).toBe(expectedBytes);
      expect(dispRow.warmState).toBe("reloaded");
      expect(dispRow.reloaded).toBe(true);
      expect(dispRow.startedAtUtc).toEqual({
        status: "unknown",
        reason: "unobserved",
      });
      expect(dispRow.execution.supervisorTimeout).toEqual({
        status: "unknown",
        reason: "unobserved",
      });
      expect(dispRow.execution.nativeTimeout).toEqual({
        status: "unknown",
        reason: "unobserved",
      });
      expect(dispRow.execution.lastObservedPhase).toBe("dispatching");
      expect(dispRow.execution.terminalReason).toBe("unknown");

      await seedCalibratedCampaign({ out: outDispatchWarm });
      await expect(
        executePairs({
          out: outDispatchWarm,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "disp-warm.lock"),
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          runInnerSlot: async () => {
            throw new Error("post-dispatch fault without reload");
          },
        }),
      ).rejects.toThrow(/post-dispatch fault/i);
      const dispWarmRow = (await readEvidence(outDispatchWarm)).attempts[0]!;
      expect(dispWarmRow.warmState).toBe("unknown");
      expect(dispWarmRow.reloaded).toEqual({
        status: "unknown",
        reason: "unobserved",
      });
      expect(dispWarmRow.execution.supervisorTimeout).toEqual({
        status: "unknown",
        reason: "unobserved",
      });
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("preserves reloaded residency on recovery and outer task metadata on throw", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-fault-outer-")),
    );
    const outRecoverReload = join(sandbox, "campaign-recover-reload");
    const outOuter = join(sandbox, "campaign-outer");
    try {
      const seededRec = await seedCalibratedCampaign({ out: outRecoverReload });
      const recSlots = buildSchedule(seededRec.commonId, { root: REPO_ROOT });
      const recRes = (await readEvidence(outRecoverReload)).resources;
      const recCfg = recRes.find((item) => {
        return (
          item.arm === recSlots[0]!.arm && item.calibrationLabel === "bare"
        );
      })!.configId;
      await writeFile(
        join(
          makeSiblingRuntimeDirFromOut(outRecoverReload),
          "pair-markers.json",
        ),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            runId: seededRec.campaign.runId,
            completedPairs: {},
            invalidGroups: {},
            slotReservations: [
              {
                pairId: recSlots[0]!.pairId,
                arm: recSlots[0]!.arm,
                attemptGroup: 1,
                actualOrder: 1,
                configId: recCfg,
                reservedAtUtc: "2026-12-19T12:00:00.000Z",
                status: "reserved",
                lastObservedPhase: "dispatching",
                observedWarmState: "reloaded",
                observedReloaded: true,
              },
            ],
          },
          undefined,
          2,
        )}\n`,
        { mode: 0o600 },
      );
      await recoverCampaign(outRecoverReload, {
        repoRoot: REPO_ROOT,
        lockPath: join(sandbox, "rec-reload.lock"),
        verifyRepoBaseline: verifyCachedBaseline,
      });
      const recRow = (await readEvidence(outRecoverReload)).attempts[0]!;
      expect(recRow.warmState).toBe("reloaded");
      expect(recRow.reloaded).toBe(true);
      expect(recRow.startedAtUtc).toEqual({
        status: "unknown",
        reason: "process_killed",
      });
      expect(recRow.execution.supervisorTimeout).toEqual({
        status: "unknown",
        reason: "process_killed",
      });

      const seededOuter = await seedCalibratedCampaign({ out: outOuter });
      const expected = await _seedOuterTaskMetadata(
        outOuter,
        seededOuter.campaign.runId,
      );
      await expect(
        executePairs({
          out: outOuter,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "outer.lock"),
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
          invokeRunOuter: async () => {
            throw new Error("outer dispatch threw mid-run");
          },
        }),
      ).rejects.toThrow(/outer dispatch threw/i);
      const outerFaultRow = (await readEvidence(outOuter)).attempts.find(
        (row) => {
          return row.slot.tier === "outer";
        },
      )!;
      expect(outerFaultRow.valid).toBe(false);
      expect(outerFaultRow.taskBytes).toBe(expected.bytes);
      expect(outerFaultRow.pairedOverheadInputs.taskBytes).toBe(expected.bytes);
      expect(outerFaultRow.fixtureOrInstructionHash).toBe(
        expected.instructionHash,
      );
      expect(outerFaultRow.verifierHash).toBe(expected.verifierHash);
      expect(outerFaultRow.execution.lastObservedPhase).toBe("dispatching");
      expect(outerFaultRow.execution.terminalReason).toBe("unknown");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

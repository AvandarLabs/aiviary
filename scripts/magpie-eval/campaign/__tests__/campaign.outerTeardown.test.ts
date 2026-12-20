import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { readEvidence } from "../../evidence/evidence.ts";
import { runOuter } from "../../outer/outer.ts";
import { executePairs } from "../campaign.ts";
import { makeSiblingRuntimeDirFromOut } from "../recovery.ts";
import {
  makeUnconfirmedSlotResult,
  seedOuterTaskCache,
  sendOuterControl,
  writeUnconfirmedHarborTrial,
} from "./campaignOuterTestHelpers.ts";
import {
  buildSyntheticAttempt,
  getRepoPins,
  makeFakeOllama,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

describe("outer teardown confirmation and machine lock settlement", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("releases lock when outer exits before dispatch and project deletion confirms", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-outer-pre-")),
    );
    const out = join(sandbox, "campaign-lock-clear");
    const lockPath = join(sandbox, "lock-clear.lock");
    try {
      const seeded = await seedCalibratedCampaign({ out });
      await seedOuterTaskCache(out, seeded.campaign.runId);
      await expect(
        executePairs({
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
          invokeRunOuter: (outerOpts) => {
            return runOuter({
              ...outerOpts,
              verifyWorkerAppWritable: async () => {},
              executeSlot: async () => {
                throw new Error("should not execute");
              },
              confirmOuterProjectDeleted: async () => {},
              cancelSlot: async (cid) => {
                throw new Error(`No such container: ${cid}`);
              },
              runProcess: async (inv) => {
                const socketPath = inv.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
                const token = inv.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
                await sendOuterControl(socketPath, {
                  op: "setup",
                  token,
                  arm: outerOpts.slot.arm,
                  model: outerOpts.slot.model,
                  containerId: "ctr-camp-deleted",
                });
                return { exitCode: 1, stdout: "", stderr: "" };
              },
            });
          },
        }),
      ).rejects.toThrow(/validated supervisor dispatch/i);
      await expect(lstat(lockPath)).rejects.toThrow();
      const markers = JSON.parse(
        await readFile(
          join(makeSiblingRuntimeDirFromOut(out), "pair-markers.json"),
          "utf8",
        ),
      ) as { ownershipRecords?: unknown[] };
      expect(markers.ownershipRecords ?? []).toEqual([]);
      const outerRow = (await readEvidence(out)).attempts.find((row) => {
        return row.slot.tier === "outer";
      })!;
      expect(outerRow.invalidationReasons).toEqual(["process_error"]);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("settles outer ownership when stopConfirmed is false but final teardown confirms", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-outer-settle-")),
    );
    const outConfirmed = join(sandbox, "campaign-confirmed");
    const lockConfirmed = join(sandbox, "confirmed.lock");
    const outFailed = join(sandbox, "campaign-delete-failed");
    const lockFailed = join(sandbox, "delete-failed.lock");
    try {
      const seeded = await seedCalibratedCampaign({ out: outConfirmed });
      const { instructionSha } = await seedOuterTaskCache(
        outConfirmed,
        seeded.campaign.runId,
      );
      let outerInvocations = 0;
      let confirmDeleteCalls = 0;
      const summary = await executePairs({
        out: outConfirmed,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath: lockConfirmed,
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
        invokeRunOuter: (outerOpts) => {
          outerInvocations += 1;
          return runOuter({
            ...outerOpts,
            verifyWorkerAppWritable: async () => {},
            executeSlot: async () => {
              return makeUnconfirmedSlotResult();
            },
            cancelSlot: async (cid) => {
              throw new Error(`No such container: ${cid}`);
            },
            confirmOuterProjectDeleted: async () => {
              confirmDeleteCalls += 1;
            },
            runProcess: async (inv) => {
              const socketPath = inv.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
              const token = inv.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
              await sendOuterControl(socketPath, {
                op: "setup",
                token,
                arm: outerOpts.slot.arm,
                model: outerOpts.slot.model,
                containerId: "ctr-dispatched-ok",
              });
              const reply = await sendOuterControl(socketPath, {
                op: "run",
                token,
                arm: outerOpts.slot.arm,
                model: outerOpts.slot.model,
                containerId: "ctr-dispatched-ok",
                instructionSha256: instructionSha,
                startNs: String(process.hrtime.bigint()),
              });
              expect(reply.accepted).toBe(false);
              expect(reply.reason).toBe("stop_unconfirmed");
              const jobName =
                inv.argv[inv.argv.indexOf("--job-name") + 1] ?? "";
              await writeUnconfirmedHarborTrial(outerOpts, jobName);
              return {
                exitCode: 0,
                stdout: "",
                stderr: "",
                creatorsStopped: true,
              };
            },
          });
        },
      });
      expect(summary.complete).toBe(false);
      expect(outerInvocations).toBe(1);
      expect(confirmDeleteCalls).toBe(1);
      const outerRows = (await readEvidence(outConfirmed)).attempts.filter(
        (row) => {
          return row.slot.tier === "outer";
        },
      );
      expect(outerRows).toHaveLength(1);
      expect(outerRows[0]!.valid).toBe(false);
      expect(outerRows[0]!.invalidationReasons).toContain("stop_unconfirmed");
      await expect(lstat(lockConfirmed)).rejects.toThrow();
      const confirmedMarkers = JSON.parse(
        await readFile(
          join(makeSiblingRuntimeDirFromOut(outConfirmed), "pair-markers.json"),
          "utf8",
        ),
      ) as {
        ownershipRecords?: unknown[];
        invalidGroups?: Record<string, number[]>;
      };
      expect(confirmedMarkers.ownershipRecords ?? []).toEqual([]);
      expect(
        confirmedMarkers.invalidGroups?.["outer-r1-01-constraints-scheduling"],
      ).toEqual([1]);

      const seededFailed = await seedCalibratedCampaign({ out: outFailed });
      const { instructionSha: failedSha } = await seedOuterTaskCache(
        outFailed,
        seededFailed.campaign.runId,
      );
      await expect(
        executePairs({
          out: outFailed,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockFailed,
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
          invokeRunOuter: (outerOpts) => {
            return runOuter({
              ...outerOpts,
              verifyWorkerAppWritable: async () => {},
              executeSlot: async () => {
                return makeUnconfirmedSlotResult();
              },
              cancelSlot: async () => {
                throw new Error("stop_unconfirmed");
              },
              confirmOuterProjectDeleted: async () => {
                throw new Error("stop_unconfirmed: container still alive");
              },
              runProcess: async (inv) => {
                const socketPath = inv.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
                const token = inv.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
                await sendOuterControl(socketPath, {
                  op: "setup",
                  token,
                  arm: outerOpts.slot.arm,
                  model: outerOpts.slot.model,
                  containerId: "ctr-stuck",
                });
                await sendOuterControl(socketPath, {
                  op: "run",
                  token,
                  arm: outerOpts.slot.arm,
                  model: outerOpts.slot.model,
                  containerId: "ctr-stuck",
                  instructionSha256: failedSha,
                  startNs: String(process.hrtime.bigint()),
                });
                const jobName =
                  inv.argv[inv.argv.indexOf("--job-name") + 1] ?? "";
                await writeUnconfirmedHarborTrial(outerOpts, jobName);
                return {
                  exitCode: 0,
                  stdout: "",
                  stderr: "",
                  creatorsStopped: true,
                };
              },
            });
          },
        }),
      ).rejects.toThrow(/stop_unconfirmed/i);
      expect((await lstat(lockFailed)).isFile()).toBe(true);
      const failedMarkers = JSON.parse(
        await readFile(
          join(makeSiblingRuntimeDirFromOut(outFailed), "pair-markers.json"),
          "utf8",
        ),
      ) as { ownershipRecords?: Array<Record<string, unknown>> };
      expect(failedMarkers.ownershipRecords).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "native_process",
            status: "cleanup_failed",
            faultCode: "stop_unconfirmed",
          }),
        ]),
      );
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { saveEvidence } from "../../evidence/evidence.ts";
import { SUMMARY_SCHEMA } from "../../evidence/schemas.ts";
import { runNativeSmevalsReport } from "../../inner/inner.ts";
import { spawnNativeProcess } from "../../inner/smevalsCli/nativeProcessRunnerHelpers.ts";
import { executePairs } from "../campaign.ts";
import {
  makeSiblingRuntimeDirFromOut,
  writePairMarkersAtomic,
} from "../recovery.ts";
import type { PairMarkersFile } from "../recovery.ts";
import {
  buildSyntheticAttempt,
  getRepoPins,
  makeFakeOllama,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

/** Reads `ownershipRecords` from `<runtimeDir>/pair-markers.json`. */
async function _readOwnershipRecords(
  out: string,
): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(
    join(makeSiblingRuntimeDirFromOut(out), "pair-markers.json"),
    "utf8",
  );
  const parsed = JSON.parse(raw) as {
    ownershipRecords?: Array<Record<string, unknown>>;
  };
  return parsed.ownershipRecords ?? [];
}

describe("serialized pair-markers writes and signal settlement ordering", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("serializes pair-markers.json writes so a delayed report-cleanup write cannot regress faulted reservation or drop invalidGroups (R5-1)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r5-1-")),
    );
    try {
      for (const delayedCleanupWriteOrdinal of [1, 2]) {
        const out = join(
          sandbox,
          `campaign-r5-1-${delayedCleanupWriteOrdinal}`,
        );
        const lockPath = join(
          sandbox,
          `r5-1-${delayedCleanupWriteOrdinal}.lock`,
        );
        await seedCalibratedCampaign({ out });
        let cleanupFailedWrites = 0;
        let delayedWrites = 0;
        let activeWrites = 0;
        let maxConcurrentWrites = 0;
        let signalExitCalled = false;
        const summary = await executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          onSignalExit: () => {
            signalExitCalled = true;
          },
          writePairMarkers: async (runtimeDir, markers) => {
            activeWrites += 1;
            maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
            try {
              const hasNativeCleanupFault =
                markers.ownershipRecords?.some((record) => {
                  return (
                    record.kind === "native_process" &&
                    record.status === "cleanup_failed"
                  );
                }) === true;
              if (hasNativeCleanupFault) {
                cleanupFailedWrites += 1;
                if (cleanupFailedWrites === delayedCleanupWriteOrdinal) {
                  delayedWrites += 1;
                  await new Promise((resolveWait) => {
                    setTimeout(resolveWait, 250);
                  });
                }
              }
              await writePairMarkersAtomic(runtimeDir, markers);
            } finally {
              activeWrites -= 1;
            }
          },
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
          runInnerReport: (context) => {
            return runNativeSmevalsReport({
              evalDir: context.evalDir,
              runsDir: context.runsDir,
              uvCacheDir: context.uvCacheDir,
              uvPythonInstallDir: context.uvPythonInstallDir,
              dockerHost: context.dockerHost,
              toolPath: context.toolPath,
              signal: context.signal,
              onTeardownRegistered: (teardown) => {
                context.registerTeardown(teardown);
              },
              runProcess: async (inv) => {
                const childPromise = spawnNativeProcess({
                  ...inv,
                  command: process.execPath,
                  argv: ["-e", "setInterval(() => {}, 1000);"],
                });
                queueMicrotask(() => {
                  process.emit("SIGINT", "SIGINT");
                });
                await childPromise;
                throw new Error(
                  "injected post-exit native report cleanup failure",
                );
              },
            });
          },
        });

        expect(signalExitCalled).toBe(true);
        expect(summary.completedPairs).toBe(0);
        expect(summary.reasonCodes).toContain("interrupted");
        expect(summary.reasonCodes).toContain("stop_unconfirmed");
        expect(delayedWrites).toBe(1);
        expect(maxConcurrentWrites).toBe(1);
        const markersRaw = JSON.parse(
          await readFile(
            join(makeSiblingRuntimeDirFromOut(out), "pair-markers.json"),
            "utf8",
          ),
        ) as {
          invalidGroups?: Record<string, number[]>;
          slotReservations?: Array<{
            pairId: string;
            attemptGroup: number;
            status: string;
            faultCode?: string;
          }>;
        };
        const reservation = markersRaw.slotReservations?.[0];
        expect(reservation?.status).toBe("faulted");
        expect(reservation?.faultCode).toBe("stop_unconfirmed");
        expect(markersRaw.invalidGroups?.[reservation?.pairId ?? ""]).toContain(
          reservation?.attemptGroup,
        );
      }
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("awaits active signal settlement before phase finalization saves summary.json under adverse rename timing (R5-2)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r5-2-")),
    );
    const out = join(sandbox, "campaign-r5-2");
    const lockPath = join(sandbox, "r5-2.lock");
    try {
      await seedCalibratedCampaign({ out });
      const writtenSummaryReasons: string[][] = [];
      let delayedAttemptPersist = false;
      let signalExitCalled = false;
      const summary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: makeFakeOllama([]),
        onSignalExit: () => {
          signalExitCalled = true;
        },
        saveEvidence: async (record) => {
          if (record.kind === "attempt") {
            delayedAttemptPersist = true;
            await new Promise((resolveWait) => {
              setTimeout(resolveWait, 150);
            });
          }
          if (record.kind === "summary") {
            const parsedSummary = SUMMARY_SCHEMA.parse(record.value);
            writtenSummaryReasons.push([...parsedSummary.reasonCodes]);
            if (!parsedSummary.reasonCodes.includes("interrupted")) {
              await new Promise((resolveWait) => {
                setTimeout(resolveWait, 300);
              });
            }
          }
          return saveEvidence(record);
        },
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
        runInnerReport: (context) => {
          return runNativeSmevalsReport({
            evalDir: context.evalDir,
            runsDir: context.runsDir,
            uvCacheDir: context.uvCacheDir,
            uvPythonInstallDir: context.uvPythonInstallDir,
            dockerHost: context.dockerHost,
            toolPath: context.toolPath,
            signal: context.signal,
            onTeardownRegistered: (teardown) => {
              context.registerTeardown(teardown);
            },
            runProcess: async (inv) => {
              const childPromise = spawnNativeProcess({
                ...inv,
                command: process.execPath,
                argv: ["-e", "setInterval(() => {}, 1000);"],
              });
              queueMicrotask(() => {
                process.emit("SIGINT", "SIGINT");
              });
              await childPromise;
              throw new Error(
                "injected post-exit native report cleanup failure",
              );
            },
          });
        },
      });

      expect(signalExitCalled).toBe(true);
      expect(summary.completedPairs).toBe(0);
      expect(summary.reasonCodes).toContain("interrupted");
      expect(summary.reasonCodes).toContain("stop_unconfirmed");
      expect(delayedAttemptPersist).toBe(true);
      expect(writtenSummaryReasons).toHaveLength(1);
      writtenSummaryReasons.forEach((reasons) => {
        expect(reasons).toContain("interrupted");
        expect(reasons).toContain("stop_unconfirmed");
      });
      const summaryRaw = JSON.parse(
        await readFile(join(out, "summary.json"), "utf8"),
      ) as { reasonCodes?: string[] };
      expect(summaryRaw.reasonCodes).toContain("interrupted");
      expect(summaryRaw.reasonCodes).toContain("stop_unconfirmed");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("persists pair-markers.json once during ordinary fault settlement before publishing partial summary (R8-3)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r8-3-")),
    );
    const out = join(sandbox, "campaign-r8-3");
    const lockPath = join(sandbox, "r8-3.lock");
    try {
      await seedCalibratedCampaign({ out });
      const writtenSnapshots: PairMarkersFile[] = [];
      const eventOrder: string[] = [];
      const isFaultSettlementSnapshot = (
        snapshot: Readonly<PairMarkersFile>,
      ): boolean => {
        const reservation = snapshot.slotReservations?.[0];
        const invalidGroups =
          reservation === undefined
            ? []
            : (snapshot.invalidGroups[reservation.pairId] ?? []);
        const hasScratchOwnership =
          snapshot.ownershipRecords?.some((record) => {
            return record.kind === "scratch_dir";
          }) === true;
        return (
          reservation?.status === "faulted" &&
          invalidGroups.includes(reservation.attemptGroup) &&
          hasScratchOwnership
        );
      };
      await expect(
        executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          writePairMarkers: async (runtimeDir, markers) => {
            const snapshot = structuredClone(markers);
            writtenSnapshots.push(snapshot);
            if (isFaultSettlementSnapshot(snapshot)) {
              eventOrder.push("markers:fault-settlement");
            }
            await writePairMarkersAtomic(runtimeDir, markers);
          },
          saveEvidence: async (record) => {
            if (record.kind === "summary") {
              eventOrder.push("summary");
            }
            await saveEvidence(record);
          },
          runInnerSlot: async () => {
            throw new Error("injected ordinary dispatch failure");
          },
        }),
      ).rejects.toThrow("injected ordinary dispatch failure");

      const faultSettlementWrites = writtenSnapshots.filter(
        isFaultSettlementSnapshot,
      );
      expect(faultSettlementWrites).toHaveLength(1);
      expect(eventOrder).toEqual(["markers:fault-settlement", "summary"]);
      expect(await _readOwnershipRecords(out)).toEqual([]);
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

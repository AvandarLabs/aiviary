import {
  chmod,
  lstat,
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
import { readEvidence } from "../../evidence/evidence.ts";
import { runNativeSmevalsReport } from "../../inner/inner.ts";
import { spawnNativeProcess } from "../../inner/smevalsCli/nativeProcessRunnerHelpers.ts";
import { executePairs } from "../campaign.ts";
import { makeSiblingRuntimeDirFromOut, recoverCampaign } from "../recovery.ts";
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

describe("durable native report ownership records and cancellation faults", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("persists durable native report ownership before spawn and settles attempt from cleanup outcome (F3)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-report-f3-")),
    );
    const outLive = join(sandbox, "campaign-report-live");
    const lockLive = join(sandbox, "report-live.lock");
    const outCleanupFail = join(sandbox, "campaign-report-cleanup-fail");
    const lockCleanupFail = join(sandbox, "report-cleanup-fail.lock");
    const fakeBinDir = join(sandbox, "bin");
    const readyFile = join(sandbox, "report-ready.txt");
    const releaseFile = join(sandbox, "report-release.txt");
    const fakeUvx = join(fakeBinDir, "uvx");
    await mkdir(fakeBinDir, { mode: 0o700 });
    await writeFile(
      fakeUvx,
      [
        `#!${process.execPath}`,
        'const { existsSync, writeFileSync } = require("node:fs");',
        `const ready = ${JSON.stringify(readyFile)};`,
        `const release = ${JSON.stringify(releaseFile)};`,
        "if (!existsSync(ready)) {",
        '  writeFileSync(ready, String(process.pid) + "\\n");',
        "}",
        "const poll = setInterval(() => {",
        "  if (existsSync(release)) {",
        "    clearInterval(poll);",
        '    process.stdout.write("# magpie-m2-inner\\n\\n- Grader: default (version abc1234)\\n- Graded: 1 runs (0 failed, 0 ungraded)\\n");',
        "    process.exit(0);",
        "  }",
        "}, 15);",
      ].join("\n"),
      { mode: 0o755 },
    );
    await chmod(fakeUvx, 0o755);
    let livePromise: Promise<unknown> | undefined;
    try {
      // 1. Live native report child via default _defaultRunInnerReport:
      // marker must show
      // native_process / active / teardownUncertain: true BEFORE exit.
      await seedCalibratedCampaign({ out: outLive });
      livePromise = executePairs({
        out: outLive,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath: lockLive,
        toolPath: `${fakeBinDir}:${process.env.PATH ?? ""}`,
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
        runOuterSlot: async () => {
          throw new Error("stop after inner smoke");
        },
      });
      for (let attempt = 0; attempt < 200; attempt += 1) {
        try {
          await lstat(readyFile);
          break;
        } catch {
          await new Promise((resolveWait) => {
            setTimeout(resolveWait, 20);
          });
        }
      }
      expect((await lstat(readyFile)).isFile()).toBe(true);
      const liveRecords = await _readOwnershipRecords(outLive);
      expect(liveRecords).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "scratch_dir",
            status: "active",
          }),
          expect.objectContaining({
            kind: "native_process",
            status: "active",
            teardownUncertain: true,
          }),
        ]),
      );
      await writeFile(releaseFile, "go\n", { mode: 0o600 });
      await expect(livePromise).rejects.toThrow("stop after inner smoke");
      // Once report children finish cleanly, no native_process
      // ownership remains.
      expect(await _readOwnershipRecords(outLive)).toEqual([]);
      await expect(lstat(lockLive)).rejects.toThrow();

      // 2. Post-exit report cleanup rejection: BOTH marker AND attempt
      // must record stop_unconfirmed.
      await seedCalibratedCampaign({ out: outCleanupFail });
      const failSummary = await executePairs({
        out: outCleanupFail,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath: lockCleanupFail,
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
              await spawnNativeProcess({
                ...inv,
                command: process.execPath,
                argv: ["-e", "process.exit(0);"],
              });
              throw new Error(
                "injected post-exit native report cleanup failure",
              );
            },
          });
        },
      });
      expect(failSummary.complete).toBe(false);
      expect(failSummary.exitCode).toBe(1);
      expect(failSummary.reasonCodes).toContain("stop_unconfirmed");
      expect((await lstat(lockCleanupFail)).isFile()).toBe(true);
      expect(await _readOwnershipRecords(outCleanupFail)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "native_process",
            status: "cleanup_failed",
            faultCode: "stop_unconfirmed",
            teardownUncertain: true,
          }),
          expect.objectContaining({ kind: "scratch_dir" }),
        ]),
      );
      const markersRaw = JSON.parse(
        await readFile(
          join(
            makeSiblingRuntimeDirFromOut(outCleanupFail),
            "pair-markers.json",
          ),
          "utf8",
        ),
      ) as { slotReservations?: Array<{ status: string; faultCode?: string }> };
      expect(markersRaw.slotReservations?.[0]?.status).toBe("faulted");
      expect(markersRaw.slotReservations?.[0]?.faultCode).toBe(
        "stop_unconfirmed",
      );
      const evidenceFail = await readEvidence(outCleanupFail);
      expect(evidenceFail.attempts).toHaveLength(1);
      expect(evidenceFail.attempts[0]?.valid).toBe(false);
      expect(evidenceFail.attempts[0]?.invalidationReasons).toContain(
        "stop_unconfirmed",
      );
      expect(evidenceFail.attempts[0]?.grade.reasonCodes).toContain(
        "stop_unconfirmed",
      );
      await rm(lockCleanupFail, { force: true });
      await expect(
        recoverCampaign(outCleanupFail, {
          repoRoot: REPO_ROOT,
          lockPath: lockCleanupFail,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/stop_unconfirmed|native_process|teardown/i);
    } finally {
      await writeFile(releaseFile, "go\n", { mode: 0o600 }).catch(() => {});
      await livePromise?.catch(() => {});
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("records both interrupted and stop_unconfirmed when cancellation hits failing report cleanup (I3)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-report-sig-i3-")),
    );
    const out = join(sandbox, "campaign-report-sig");
    const lockPath = join(sandbox, "report-sig.lock");
    try {
      await seedCalibratedCampaign({ out });
      let runPromise: Promise<unknown> | undefined;
      await new Promise<void>((resolveDone) => {
        runPromise = executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          onSignalExit: () => {
            resolveDone();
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
        runPromise.catch(() => {});
      });
      await runPromise?.catch(() => {});

      expect((await lstat(lockPath)).isFile()).toBe(true);
      expect(await _readOwnershipRecords(out)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "native_process",
            status: "cleanup_failed",
            faultCode: "stop_unconfirmed",
            teardownUncertain: true,
          }),
          expect.objectContaining({ kind: "scratch_dir" }),
        ]),
      );
      const markersRaw = JSON.parse(
        await readFile(
          join(makeSiblingRuntimeDirFromOut(out), "pair-markers.json"),
          "utf8",
        ),
      ) as { slotReservations?: Array<{ status: string; faultCode?: string }> };
      expect(markersRaw.slotReservations?.[0]?.status).toBe("faulted");
      expect(markersRaw.slotReservations?.[0]?.faultCode).toBe(
        "stop_unconfirmed",
      );
      const evidence = await readEvidence(out);
      expect(evidence.attempts).toHaveLength(1);
      expect(evidence.attempts[0]?.valid).toBe(false);
      expect(evidence.attempts[0]?.invalidationReasons).toContain(
        "interrupted",
      );
      expect(evidence.attempts[0]?.invalidationReasons).toContain(
        "stop_unconfirmed",
      );
      expect(evidence.attempts[0]?.grade.reasonCodes).toContain("interrupted");
      expect(evidence.attempts[0]?.grade.reasonCodes).toContain(
        "stop_unconfirmed",
      );
      expect(evidence.attempts[0]?.elapsedMs).toEqual({
        status: "unknown",
        reason: "process_killed",
      });
      const summaryRaw = JSON.parse(
        await readFile(join(out, "summary.json"), "utf8"),
      ) as { reasonCodes?: string[] };
      expect(summaryRaw.reasonCodes).toContain("interrupted");
      expect(summaryRaw.reasonCodes).toContain("stop_unconfirmed");

      await rm(lockPath, { force: true });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/stop_unconfirmed|native_process|teardown/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

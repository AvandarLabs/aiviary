import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import { SUMMARY_SCHEMA } from "../../evidence/schemas.ts";
import { runInner, runNativeSmevalsReport } from "../../inner/inner.ts";
import { GRADER_CONTAINERS_FILE_ENV } from "../../inner/innerTypes.ts";
import { spawnNativeProcess } from "../../inner/smevalsCli.ts";
import type { Summary } from "../../report/report.ts";
import { indexExtractedTrees } from "../../stage/cacheTreeDigest.ts";
import { executePairs } from "../campaign.ts";
import { provisionInnerContainer } from "../innerContainer.ts";
import {
  makeSiblingRuntimeDirFromOut,
  recoverCampaign,
  writePairMarkersAtomic,
} from "../recovery.ts";
import type { PairMarkersFile } from "../recovery.ts";
import {
  buildSyntheticAttempt,
  DIG_B,
  getRepoPins,
  makeFakeOllama,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

type MkdirFn = typeof mkdir;
type MkdirInterceptor = (
  realMkdir: MkdirFn,
  ...args: Parameters<MkdirFn>
) => ReturnType<MkdirFn>;

const mkdirHook = vi.hoisted(() => {
  return { interceptor: undefined as MkdirInterceptor | undefined };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const wrappedMkdir: MkdirFn = ((...args: Parameters<MkdirFn>) => {
    if (mkdirHook.interceptor !== undefined) {
      return mkdirHook.interceptor(actual.mkdir, ...args);
    }
    return actual.mkdir(...args);
  }) as MkdirFn;
  return {
    ...actual,
    mkdir: wrappedMkdir,
  };
});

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

describe("durable ownership records across scratch, Compose, and outer teardowns", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("retains scratch ownership on cleanup failure and clears it on recovery", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-scratch-")),
    );
    const outScratch = join(sandbox, "campaign-scratch");
    const lockScratch = join(sandbox, "scratch.lock");
    try {
      await seedCalibratedCampaign({ out: outScratch });
      let slotsDispatched = 0;
      let observedScratchDir = "";
      await expect(
        executePairs({
          out: outScratch,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockScratch,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          cleanupOwnedScratch: async (opts) => {
            observedScratchDir = opts.scratchDir;
            throw new Error("EACCES: injected scratch removal failure");
          },
          runInnerSlot: async (context) => {
            slotsDispatched += 1;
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
        }),
      ).rejects.toThrow(/process_error|scratch|cleanup/i);
      expect(slotsDispatched).toBe(1);
      expect((await lstat(observedScratchDir)).isDirectory()).toBe(true);
      expect(await _readOwnershipRecords(outScratch)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "scratch_dir",
            status: "cleanup_failed",
            faultCode: "process_error",
            teardownUncertain: false,
          }),
        ]),
      );
      await expect(lstat(lockScratch)).rejects.toThrow();

      await recoverCampaign(outScratch, {
        repoRoot: REPO_ROOT,
        lockPath: lockScratch,
        verifyRepoBaseline: verifyCachedBaseline,
      });
      await expect(lstat(observedScratchDir)).rejects.toThrow();
      expect(await _readOwnershipRecords(outScratch)).toEqual([]);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps machine lease and Compose ownership when teardown fails", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-compose-")),
    );
    const outCompose = join(sandbox, "campaign-compose");
    const lockCompose = join(sandbox, "compose.lock");
    const outUpDown = join(sandbox, "campaign-updown");
    const lockUpDown = join(sandbox, "updown.lock");
    try {
      await seedCalibratedCampaign({ out: outCompose });
      let composeSlotsDispatched = 0;
      let capturedProjectName = "";
      let capturedWorkRoot = "";
      await expect(
        executePairs({
          out: outCompose,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockCompose,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          provisionInnerContainer: (opts) => {
            capturedWorkRoot = opts.workRoot;
            return provisionInnerContainer({
              ...opts,
              execCommand: async (inv) => {
                if (inv.argv.includes("compose")) {
                  const projectIndex = inv.argv.indexOf("-p");
                  if (
                    projectIndex >= 0 &&
                    inv.argv[projectIndex + 1] !== undefined
                  ) {
                    capturedProjectName = inv.argv[projectIndex + 1]!;
                  }
                }
                if (
                  inv.argv.includes("ps") &&
                  inv.argv.includes("supervisor")
                ) {
                  return { stdout: "sup-cid-own\n", stderr: "" };
                }
                if (inv.argv.includes("ps") && inv.argv.includes("task")) {
                  return { stdout: "task-cid-own\n", stderr: "" };
                }
                if (inv.argv.includes("inspect")) {
                  return { stdout: "true\n", stderr: "" };
                }
                if (inv.argv.includes("down")) {
                  throw new Error("injected docker compose down failure");
                }
                return { stdout: "", stderr: "" };
              },
            });
          },
          invokeRunInner: async (innerOpts) => {
            composeSlotsDispatched += 1;
            return buildSyntheticAttempt({
              campaignId: innerOpts.campaignId!,
              slot: innerOpts.slot,
              configId: innerOpts.configId!,
              attemptGroup: innerOpts.attemptGroup!,
              actualOrder: innerOpts.actualOrder!,
              mode: "pass",
            });
          },
          runInnerReport: async () => {
            return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
          },
        }),
      ).rejects.toThrow(/stop_unconfirmed|compose down/i);

      expect(composeSlotsDispatched).toBe(1);
      expect((await lstat(lockCompose)).isFile()).toBe(true);
      expect(
        (await lstat(join(capturedWorkRoot, "compose-home"))).isDirectory(),
      ).toBe(true);
      expect(await _readOwnershipRecords(outCompose)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "compose_stack",
            status: "cleanup_failed",
            faultCode: "stop_unconfirmed",
            composeProject: capturedProjectName,
            containerId: "task-cid-own",
            teardownUncertain: true,
          }),
          expect.objectContaining({ kind: "scratch_dir" }),
        ]),
      );
      const afterFail = await readEvidence(outCompose);
      expect(afterFail.attempts[0]?.invalidationReasons).toContain(
        "stop_unconfirmed",
      );
      await rm(lockCompose, { force: true });
      await expect(
        recoverCampaign(outCompose, {
          repoRoot: REPO_ROOT,
          lockPath: lockCompose,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/stop_unconfirmed|compose|teardown/i);

      await seedCalibratedCampaign({ out: outUpDown });
      await expect(
        executePairs({
          out: outUpDown,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockUpDown,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          provisionInnerContainer: (opts) => {
            return provisionInnerContainer({
              ...opts,
              execCommand: async (inv) => {
                if (inv.argv.includes("up")) {
                  throw new Error("primary compose up failure");
                }
                if (inv.argv.includes("down")) {
                  throw new Error("secondary compose down failure");
                }
                return { stdout: "", stderr: "" };
              },
            });
          },
        }),
      ).rejects.toThrow("primary compose up failure");
      expect((await lstat(lockUpDown)).isFile()).toBe(true);
      expect(await _readOwnershipRecords(outUpDown)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "compose_stack",
            status: "cleanup_failed",
            faultCode: "stop_unconfirmed",
            teardownUncertain: true,
          }),
        ]),
      );
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("retains machine lock and native ownership when inner native cleanup fails despite clean Compose teardown (R2)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-native-r2-")),
    );
    const fakeBinDir = join(sandbox, "bin");
    const fakeDocker = join(fakeBinDir, "docker");
    await mkdir(fakeBinDir, { mode: 0o700 });
    await writeFile(
      fakeDocker,
      [
        `#!${process.execPath}`,
        'process.stderr.write("Error response from daemon: busy\\n");',
        "process.exit(1);",
      ].join("\n"),
      { mode: 0o755 },
    );
    await chmod(fakeDocker, 0o755);

    const outPrimary = join(sandbox, "campaign-native-primary");
    const lockPrimary = join(sandbox, "native-primary.lock");
    const outSignal = join(sandbox, "campaign-native-signal");
    const lockSignal = join(sandbox, "native-signal.lock");
    const makeCleanProvision = (
      opts: Parameters<typeof provisionInnerContainer>[0],
    ) => {
      return provisionInnerContainer({
        ...opts,
        execCommand: async (inv) => {
          if (inv.argv.includes("ps") && inv.argv.includes("supervisor")) {
            return { stdout: "sup-cid-r2\n", stderr: "" };
          }
          if (inv.argv.includes("ps") && inv.argv.includes("task")) {
            return { stdout: "task-cid-r2\n", stderr: "" };
          }
          if (inv.argv.includes("inspect")) {
            return { stdout: "true\n", stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
      });
    };
    try {
      // 1. Primary error path: native cleanup fails while Compose down succeeds.
      await seedCalibratedCampaign({ out: outPrimary });
      await expect(
        executePairs({
          out: outPrimary,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockPrimary,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          provisionInnerContainer: makeCleanProvision,
          invokeRunInner: (innerOpts) => {
            return runInner({
              ...innerOpts,
              runProcess: async (inv) => {
                const containersFile = inv.env[GRADER_CONTAINERS_FILE_ENV]!;
                await writeFile(
                  containersFile,
                  "magpie-grade-deadbeef01234567\n",
                  { mode: 0o600 },
                );
                return spawnNativeProcess({
                  ...inv,
                  command: process.execPath,
                  argv: ["-e", "process.exit(0);"],
                  env: {
                    ...inv.env,
                    PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
                  },
                });
              },
            });
          },
        }),
      ).rejects.toThrow(/container removal/i);

      expect((await lstat(lockPrimary)).isFile()).toBe(true);
      const primaryRecords = await _readOwnershipRecords(outPrimary);
      expect(primaryRecords).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "native_process",
            status: "cleanup_failed",
            faultCode: "stop_unconfirmed",
            teardownUncertain: true,
          }),
        ]),
      );
      expect(
        primaryRecords.some((record) => {
          return record.kind === "compose_stack";
        }),
      ).toBe(false);
      const afterPrimary = await readEvidence(outPrimary);
      expect(afterPrimary.attempts[0]?.invalidationReasons).toContain(
        "stop_unconfirmed",
      );
      await rm(lockPrimary, { force: true });
      await expect(
        recoverCampaign(outPrimary, {
          repoRoot: REPO_ROOT,
          lockPath: lockPrimary,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/stop_unconfirmed|native_process|teardown/i);

      // 2. SIGINT cancellation path: registered native teardown rejects -> lock retained.
      await seedCalibratedCampaign({ out: outSignal });
      await new Promise<void>((resolveDone) => {
        const runPromise = executePairs({
          out: outSignal,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockSignal,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          onSignalExit: () => {
            resolveDone();
          },
          provisionInnerContainer: makeCleanProvision,
          invokeRunInner: (innerOpts) => {
            return runInner({
              ...innerOpts,
              runProcess: async (inv) => {
                const containersFile = inv.env[GRADER_CONTAINERS_FILE_ENV]!;
                await writeFile(
                  containersFile,
                  "magpie-grade-cafebabe89abcdef\n",
                  { mode: 0o600 },
                );
                queueMicrotask(() => {
                  process.emit("SIGINT", "SIGINT");
                });
                return spawnNativeProcess({
                  ...inv,
                  command: process.execPath,
                  argv: ["-e", "setInterval(() => {}, 1000);"],
                  env: {
                    ...inv.env,
                    PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
                  },
                });
              },
            });
          },
        });
        runPromise.catch(() => {});
      });
      expect((await lstat(lockSignal)).isFile()).toBe(true);
      expect(await _readOwnershipRecords(outSignal)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "native_process",
            status: "cleanup_failed",
            faultCode: "stop_unconfirmed",
            teardownUncertain: true,
          }),
        ]),
      );
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("releases lock and native ownership on absent-command ENOENT when Compose cleanup succeeds (F2)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-enoent-f2-")),
    );
    const out = join(sandbox, "campaign-enoent");
    const lockPath = join(sandbox, "enoent.lock");
    const missingBin = join(sandbox, "nonexistent-uvx-binary");
    try {
      await seedCalibratedCampaign({ out });
      await expect(
        executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          provisionInnerContainer: (opts) => {
            return provisionInnerContainer({
              ...opts,
              execCommand: async (inv) => {
                if (
                  inv.argv.includes("ps") &&
                  inv.argv.includes("supervisor")
                ) {
                  return { stdout: "sup-cid-f2\n", stderr: "" };
                }
                if (inv.argv.includes("ps") && inv.argv.includes("task")) {
                  return { stdout: "task-cid-f2\n", stderr: "" };
                }
                if (inv.argv.includes("inspect")) {
                  return { stdout: "true\n", stderr: "" };
                }
                return { stdout: "", stderr: "" };
              },
            });
          },
          invokeRunInner: (innerOpts) => {
            return runInner({
              ...innerOpts,
              runProcess: (inv) => {
                return spawnNativeProcess({
                  ...inv,
                  command: missingBin,
                });
              },
            });
          },
        }),
      ).rejects.toMatchObject({ code: "ENOENT" });

      // Confirmed cleanup for a never-launched binary must release lock and ownership.
      await expect(lstat(lockPath)).rejects.toThrow();
      expect(await _readOwnershipRecords(out)).toEqual([]);
      const evidence = await readEvidence(out);
      expect(evidence.attempts).toHaveLength(1);
      expect(evidence.attempts[0]?.invalidationReasons).toContain(
        "process_error",
      );
      expect(evidence.attempts[0]?.invalidationReasons).not.toContain(
        "stop_unconfirmed",
      );
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).resolves.toBeDefined();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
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
      // 1. Live native report child via default _defaultRunInnerReport: marker must show
      //    native_process / active / teardownUncertain: true BEFORE child exits.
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
      // Once report children finish cleanly, no native_process ownership remains.
      expect(await _readOwnershipRecords(outLive)).toEqual([]);
      await expect(lstat(lockLive)).rejects.toThrow();

      // 2. Post-exit report cleanup rejection: BOTH marker AND attempt must record stop_unconfirmed.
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

  it("releases lock and native ownership on synchronous E2BIG spawn error when Compose cleanup succeeds (I2)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-e2big-i2-")),
    );
    const out = join(sandbox, "campaign-e2big");
    const lockPath = join(sandbox, "e2big.lock");
    const oversizedValue = "x".repeat(3 * 1024 * 1024);
    try {
      await seedCalibratedCampaign({ out });
      await expect(
        executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          provisionInnerContainer: (opts) => {
            return provisionInnerContainer({
              ...opts,
              execCommand: async (inv) => {
                if (
                  inv.argv.includes("ps") &&
                  inv.argv.includes("supervisor")
                ) {
                  return { stdout: "sup-cid-i2\n", stderr: "" };
                }
                if (inv.argv.includes("ps") && inv.argv.includes("task")) {
                  return { stdout: "task-cid-i2\n", stderr: "" };
                }
                if (inv.argv.includes("inspect")) {
                  return { stdout: "true\n", stderr: "" };
                }
                return { stdout: "", stderr: "" };
              },
            });
          },
          invokeRunInner: (innerOpts) => {
            return runInner({
              ...innerOpts,
              runProcess: (inv) => {
                return spawnNativeProcess({
                  ...inv,
                  command: process.execPath,
                  argv: ["-e", "process.exit(0);"],
                  env: {
                    ...inv.env,
                    OVERSIZED_E2BIG_TEST: oversizedValue,
                  },
                });
              },
            });
          },
        }),
      ).rejects.toMatchObject({ code: "E2BIG" });

      await expect(lstat(lockPath)).rejects.toThrow();
      expect(await _readOwnershipRecords(out)).toEqual([]);
      const evidence = await readEvidence(out);
      expect(evidence.attempts).toHaveLength(1);
      expect(evidence.attempts[0]?.invalidationReasons).toContain(
        "process_error",
      );
      expect(evidence.attempts[0]?.invalidationReasons).not.toContain(
        "stop_unconfirmed",
      );
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).resolves.toBeDefined();
    } finally {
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

  it("publishes settled interruption summary inside the machine-lock lifetime so a restarted owner's summary survives (R6-1)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r6-1-")),
    );
    const out = join(sandbox, "campaign-r6-1");
    const lockPath = join(sandbox, "r6-1.lock");
    try {
      await seedCalibratedCampaign({ out });
      let teardownConfirmed = false;
      let signalExitFired = false;
      let resumedSummaryPromise: Promise<Summary> | undefined;
      let releaseFirstSlot!: () => void;
      const firstSlotReleaseGate = new Promise<void>((resolveRelease) => {
        releaseFirstSlot = resolveRelease;
      });
      const postExitSaveKinds: string[] = [];
      const postExitMarkerWrites: number[] = [];
      const firstSummarySaves: Array<{
        afterSignalExit: boolean;
        completedPairs: number;
      }> = [];

      const runResumedSmoke = async (): Promise<Summary> => {
        await expect(lstat(lockPath)).rejects.toThrow();
        const resumed = await executePairs({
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
          runOuterSlot: async (context) => {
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
        expect(resumed.completedPairs).toBe(2);
        return resumed;
      };

      const firstSummary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: makeFakeOllama([]),
        onSignalExit: () => {
          signalExitFired = true;
          resumedSummaryPromise = runResumedSmoke().finally(() => {
            releaseFirstSlot();
          });
        },
        writePairMarkers: async (runtimeDir, markers) => {
          if (signalExitFired) {
            postExitMarkerWrites.push(1);
          }
          await writePairMarkersAtomic(runtimeDir, markers);
        },
        saveEvidence: async (record) => {
          const afterSignalExit = signalExitFired;
          if (afterSignalExit) {
            postExitSaveKinds.push(record.kind);
          }
          if (record.kind === "summary") {
            const parsedSummary = SUMMARY_SCHEMA.parse(record.value);
            firstSummarySaves.push({
              afterSignalExit,
              completedPairs: parsedSummary.completedPairs,
            });
          }
          return saveEvidence(record);
        },
        runInnerSlot: async (context) => {
          context.registerTeardown(async () => {
            teardownConfirmed = true;
          });
          queueMicrotask(() => {
            process.emit("SIGINT", "SIGINT");
          });
          await firstSlotReleaseGate;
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
        runOuterSlot: async (context) => {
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

      expect(resumedSummaryPromise).toBeDefined();
      const resumedSummary = await resumedSummaryPromise!;
      expect(teardownConfirmed).toBe(true);
      expect(signalExitFired).toBe(true);
      expect(firstSummary.completedPairs).toBe(0);
      expect(firstSummary.reasonCodes).toContain("interrupted");
      expect(resumedSummary.completedPairs).toBe(2);
      expect(postExitSaveKinds).toEqual([]);
      expect(postExitMarkerWrites).toEqual([]);
      expect(firstSummarySaves).toEqual([
        { afterSignalExit: false, completedPairs: 0 },
      ]);
      const persistedSummary = SUMMARY_SCHEMA.parse(
        JSON.parse(await readFile(join(out, "summary.json"), "utf8")),
      );
      expect(persistedSummary.completedPairs).toBe(2);
      expect(persistedSummary.tiers?.inner.validPairs).toBe(1);
      expect(persistedSummary.tiers?.outer.validPairs).toBe(1);
      const markersRaw = JSON.parse(
        await readFile(
          join(makeSiblingRuntimeDirFromOut(out), "pair-markers.json"),
          "utf8",
        ),
      ) as { completedPairs?: Record<string, unknown> };
      expect(Object.keys(markersRaw.completedPairs ?? {})).toHaveLength(2);
      expect((await readEvidence(out)).campaign.gates.L3).toBe("passed");
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("drains an in-flight smoke summary write before publishing settled summary and releasing the lock (R7-1)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r7-1-")),
    );
    const out = join(sandbox, "campaign-r7-1");
    const lockPath = join(sandbox, "r7-1.lock");
    let releaseHeldSummary: (() => void) | undefined;
    try {
      await seedCalibratedCampaign({ out });
      const events: string[] = [];
      let signalExitFired = false;
      let summarySaveCount = 0;
      let postExitSaveCount = 0;
      let postExitMarkerWrites = 0;
      let markHeldSummaryEntered!: () => void;
      const heldSummaryEntered = new Promise<void>((resolveEntered) => {
        markHeldSummaryEntered = resolveEntered;
      });
      const heldSummaryGate = new Promise<void>((resolveRelease) => {
        releaseHeldSummary = resolveRelease;
      });
      let markSignalExit!: () => void;
      const signalExitDone = new Promise<void>((resolveExit) => {
        markSignalExit = resolveExit;
      });

      const firstRunPromise = executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: makeFakeOllama([]),
        onSignalExit: () => {
          signalExitFired = true;
          events.push("signal-exit");
          markSignalExit();
        },
        writePairMarkers: async (runtimeDir, markers) => {
          if (signalExitFired) {
            postExitMarkerWrites += 1;
          }
          await writePairMarkersAtomic(runtimeDir, markers);
        },
        saveEvidence: async (record) => {
          if (signalExitFired) {
            postExitSaveCount += 1;
          }
          if (record.kind === "summary") {
            summarySaveCount += 1;
            const parsed = SUMMARY_SCHEMA.parse(record.value);
            if (summarySaveCount === 1 && parsed.completedPairs === 1) {
              events.push("smoke-summary-start");
              queueMicrotask(() => {
                events.push("sigint-delivered");
                process.emit("SIGINT", "SIGINT");
              });
              markHeldSummaryEntered();
              await heldSummaryGate;
              await saveEvidence(record);
              events.push("smoke-summary-finish");
              return;
            }
            events.push("settled-summary-start");
            await saveEvidence(record);
            events.push("settled-summary-finish");
            return;
          }
          await saveEvidence(record);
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
        runInnerReport: async () => {
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        runOuterSlot: async (context) => {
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

      await heldSummaryEntered;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 60);
      });
      const signalExitWhileHeld = signalExitFired;
      const summaryCountWhileHeld = summarySaveCount;
      const lockHeldWhileWritePending = await lstat(lockPath).then(
        (stat) => {
          return stat.isFile();
        },
        () => {
          return false;
        },
      );

      releaseHeldSummary?.();
      await signalExitDone;
      await expect(lstat(lockPath)).rejects.toThrow();

      const resumedSummary = await executePairs({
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
        runOuterSlot: async (context) => {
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

      const firstSummary = await firstRunPromise;
      expect(signalExitWhileHeld).toBe(false);
      expect(lockHeldWhileWritePending).toBe(true);
      expect(summaryCountWhileHeld).toBe(1);
      expect(events).toEqual([
        "smoke-summary-start",
        "sigint-delivered",
        "smoke-summary-finish",
        "settled-summary-start",
        "settled-summary-finish",
        "signal-exit",
      ]);
      expect(firstSummary.completedPairs).toBe(1);
      expect(resumedSummary.completedPairs).toBe(2);
      expect(postExitSaveCount).toBe(0);
      expect(postExitMarkerWrites).toBe(0);

      const persistedSummary = SUMMARY_SCHEMA.parse(
        JSON.parse(await readFile(join(out, "summary.json"), "utf8")),
      );
      expect(persistedSummary.completedPairs).toBe(2);
      expect(persistedSummary.tiers?.inner.validPairs).toBe(1);
      expect(persistedSummary.tiers?.outer.validPairs).toBe(1);
      expect((await readEvidence(out)).campaign.gates.L3).toBe("passed");
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      releaseHeldSummary?.();
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("aborts residency lookup on SIGINT without creating scratch directories or dispatching a slot (R7-2)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r7-2-")),
    );
    const out = join(sandbox, "campaign-r7-2");
    const lockPath = join(sandbox, "r7-2.lock");
    let releaseResidency: (() => void) | undefined;
    try {
      await seedCalibratedCampaign({ out });
      let signalExitFired = false;
      let dispatchCount = 0;
      let postExitOllamaCalls = 0;
      const residencyGate = new Promise<void>((resolveRelease) => {
        releaseResidency = resolveRelease;
      });
      let markSignalExit!: () => void;
      const signalExitDone = new Promise<void>((resolveExit) => {
        markSignalExit = resolveExit;
      });

      const runPromise = executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: {
          listTags: async () => {
            queueMicrotask(() => {
              process.emit("SIGINT", "SIGINT");
            });
            await residencyGate;
            return [{ name: "inkling-2-mini-128k:latest", digest: DIG_B }];
          },
          listRunning: async () => {
            if (signalExitFired) {
              postExitOllamaCalls += 1;
            }
            return [
              {
                name: "inkling-2-mini-128k:latest",
                digest: DIG_B,
                contextLength: 131072,
              },
            ];
          },
          warmModel: async () => {
            if (signalExitFired) {
              postExitOllamaCalls += 1;
            }
          },
        },
        onSignalExit: () => {
          signalExitFired = true;
          markSignalExit();
        },
        runInnerSlot: async (context) => {
          dispatchCount += 1;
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
        runOuterSlot: async (context) => {
          dispatchCount += 1;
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

      await signalExitDone;
      await expect(lstat(lockPath)).rejects.toThrow();

      releaseResidency?.();
      const summary = await runPromise;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 25);
      });

      const scratchRoot = join(makeSiblingRuntimeDirFromOut(out), "scratch");
      const scratchEntries = await readdir(scratchRoot).catch(() => {
        return [] as string[];
      });
      expect(signalExitFired).toBe(true);
      expect(dispatchCount).toBe(0);
      expect(postExitOllamaCalls).toBe(0);
      expect(scratchEntries).toEqual([]);
      expect(summary.completedPairs).toBe(0);
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      releaseResidency?.();
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps machine lock held and delays signal exit until an admitted warmModel settles without overlap (R8-1)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r8-1-")),
    );
    const out = join(sandbox, "campaign-r8-1");
    const lockPath = join(sandbox, "r8-1.lock");
    let releaseWarm: (() => void) | undefined;
    try {
      await seedCalibratedCampaign({ out });
      const events: string[] = [];
      let signalExitFired = false;
      let firstRunResolved = false;
      let warmSettled = false;
      let warmSettledAtSignalExit = false;
      let dispatchCount = 0;
      let postExitOllamaCalls = 0;
      let receivedSignal: AbortSignal | undefined;
      let markWarmEntered!: () => void;
      const warmEntered = new Promise<void>((resolveEntered) => {
        markWarmEntered = resolveEntered;
      });
      const warmGate = new Promise<void>((resolveRelease) => {
        releaseWarm = resolveRelease;
      });
      let markSignalExit!: () => void;
      const signalExitDone = new Promise<void>((resolveExit) => {
        markSignalExit = resolveExit;
      });

      const firstRunPromise = executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: {
          listTags: async () => {
            if (signalExitFired) {
              postExitOllamaCalls += 1;
            }
            return [{ name: "inkling-2-mini-128k:latest", digest: DIG_B }];
          },
          listRunning: async () => {
            if (signalExitFired) {
              postExitOllamaCalls += 1;
            }
            return [];
          },
          warmModel: async (signal?: AbortSignal) => {
            receivedSignal = signal;
            events.push("warm-start");
            markWarmEntered();
            queueMicrotask(() => {
              events.push("sigint-delivered");
              process.emit("SIGINT", "SIGINT");
            });
            await warmGate;
            warmSettled = true;
            events.push("warm-finish");
          },
        },
        onSignalExit: () => {
          signalExitFired = true;
          warmSettledAtSignalExit = warmSettled;
          events.push("signal-exit");
          markSignalExit();
        },
        runInnerSlot: async (context) => {
          dispatchCount += 1;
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
        runOuterSlot: async (context) => {
          dispatchCount += 1;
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
      void firstRunPromise.then(
        () => {
          firstRunResolved = true;
        },
        () => {
          firstRunResolved = true;
        },
      );

      await warmEntered;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 60);
      });
      const signalExitWhileWarmHeld = signalExitFired;
      const firstRunResolvedWhileWarmHeld = firstRunResolved;
      const receivedSignalAborted = receivedSignal?.aborted === true;
      const lockHeldWhileWarmHeld = await lstat(lockPath).then(
        (stat) => {
          return stat.isFile();
        },
        () => {
          return false;
        },
      );
      await expect(
        executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
        }),
      ).rejects.toThrow(/lock/i);

      releaseWarm?.();
      await signalExitDone;
      await expect(lstat(lockPath)).rejects.toThrow();

      const firstSummary = await firstRunPromise;
      const resumedSummary = await executePairs({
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
        runOuterSlot: async (context) => {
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

      const scratchEntries = await readdir(
        join(makeSiblingRuntimeDirFromOut(out), "scratch"),
      ).catch(() => {
        return [] as string[];
      });
      expect(signalExitWhileWarmHeld).toBe(false);
      expect(firstRunResolvedWhileWarmHeld).toBe(false);
      expect(lockHeldWhileWarmHeld).toBe(true);
      expect(receivedSignalAborted).toBe(true);
      expect(warmSettled).toBe(true);
      expect(warmSettledAtSignalExit).toBe(true);
      expect(events).toEqual([
        "warm-start",
        "sigint-delivered",
        "warm-finish",
        "signal-exit",
      ]);
      expect(dispatchCount).toBe(0);
      expect(postExitOllamaCalls).toBe(0);
      expect(firstSummary.completedPairs).toBe(0);
      expect(resumedSummary.completedPairs).toBe(2);
      expect(scratchEntries).toEqual([]);
      expect((await readEvidence(out)).campaign.gates.L3).toBe("passed");
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      releaseWarm?.();
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("aborts an in-flight default Ollama HTTP warm-up request on SIGINT (R8-1)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r8-1-http-")),
    );
    const out = join(sandbox, "campaign-r8-1-http");
    const lockPath = join(sandbox, "r8-1-http.lock");
    let warmRequestReceived = false;
    let warmRequestAbortedOnServer = false;
    let safetyTimer: ReturnType<typeof setTimeout> | undefined;
    const server = createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [{ name: "inkling-2-mini-128k:latest", digest: DIG_B }],
          }),
        );
        return;
      }
      if (req.url === "/api/ps") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        warmRequestReceived = true;
        req.on("close", () => {
          if (!res.writableEnded) {
            warmRequestAbortedOnServer = true;
          }
        });
        queueMicrotask(() => {
          process.emit("SIGINT", "SIGINT");
        });
        safetyTimer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: "fallback" }));
          }
        }, 600);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      await new Promise<void>((resolveListen) => {
        server.listen(0, "127.0.0.1", () => {
          resolveListen();
        });
      });
      const address = server.address() as AddressInfo;
      await seedCalibratedCampaign({ out });
      let signalExitFired = false;
      let markSignalExit!: () => void;
      const signalExitDone = new Promise<void>((resolveExit) => {
        markSignalExit = resolveExit;
      });
      const runPromise = executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        upstream: new URL(`http://127.0.0.1:${address.port}`),
        verifyRepoBaseline: verifyCachedBaseline,
        onSignalExit: () => {
          signalExitFired = true;
          markSignalExit();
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
        runInnerReport: async () => {
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
      });
      await signalExitDone;
      const summary = await runPromise;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 30);
      });
      expect(signalExitFired).toBe(true);
      expect(warmRequestReceived).toBe(true);
      expect(warmRequestAbortedOnServer).toBe(true);
      expect(summary.completedPairs).toBe(0);
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      if (safetyTimer !== undefined) {
        clearTimeout(safetyTimer);
      }
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
      });
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("drains a pending cache clone when concurrent scratch subdir mkdir fails under SIGINT, leaving zero orphan scratch (R8-2)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r8-2-")),
    );
    const out = join(sandbox, "campaign-r8-2");
    const lockPath = join(sandbox, "r8-2.lock");
    let releaseClone: (() => void) | undefined;
    try {
      const seeded = await seedCalibratedCampaign({ out });
      const runtimeDir = makeSiblingRuntimeDirFromOut(await realpath(out));
      const stagedDir = join(runtimeDir, "staged");
      const stagedCacheDir = join(stagedDir, "uv-tools", "smevals-cache");
      await mkdir(stagedCacheDir, { recursive: true, mode: 0o700 });
      await writeFile(join(stagedCacheDir, "fixture.txt"), "cached-bytes\n", {
        mode: 0o600,
      });
      const extractedTrees = await indexExtractedTrees(stagedDir);
      await writeFile(
        join(stagedDir, "cache-manifest.json"),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            runId: seeded.campaign.runId,
            entries: {},
            extractedTrees,
          },
          undefined,
          2,
        )}\n`,
        { mode: 0o600 },
      );

      let signalExitFired = false;
      let cloneMkdirRan = false;
      let capturedScratchDir = "";
      let markCloneEntered!: () => void;
      const cloneEntered = new Promise<void>((resolveEntered) => {
        markCloneEntered = resolveEntered;
      });
      const cloneGate = new Promise<void>((resolveRelease) => {
        releaseClone = resolveRelease;
      });
      let markSignalExit!: () => void;
      const signalExitDone = new Promise<void>((resolveExit) => {
        markSignalExit = resolveExit;
      });
      const scratchRoot = join(runtimeDir, "scratch");
      mkdirHook.interceptor = (async (realMkdir, targetPath, opts) => {
        const pathText = String(targetPath);
        if (pathText.startsWith(`${scratchRoot}/`)) {
          if (basename(pathText) === "uv-tools") {
            capturedScratchDir = dirname(pathText);
            markCloneEntered();
            await cloneGate;
            cloneMkdirRan = true;
            return realMkdir(targetPath, opts);
          }
          if (basename(pathText) === "runs") {
            await cloneEntered;
            process.emit("SIGINT", "SIGINT");
            await new Promise((resolveWait) => {
              setTimeout(resolveWait, 15);
            });
            throw new Error("EIO: injected runs mkdir failure");
          }
        }
        return realMkdir(targetPath, opts);
      }) as MkdirInterceptor;

      const runPromise = executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: makeFakeOllama([]),
        onSignalExit: () => {
          signalExitFired = true;
          markSignalExit();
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
        runInnerReport: async () => {
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
      });

      const runOutcome = runPromise.then(
        (value) => {
          return { status: "fulfilled" as const, value };
        },
        (reason: unknown) => {
          return { status: "rejected" as const, reason };
        },
      );

      await cloneEntered;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 80);
      });
      const signalExitWhileCloneHeld = signalExitFired;
      const lockHeldWhileCloneHeld = await lstat(lockPath).then(
        (stat) => {
          return stat.isFile();
        },
        () => {
          return false;
        },
      );
      const scratchExistsWhileCloneHeld = await lstat(capturedScratchDir).then(
        (stat) => {
          return stat.isDirectory();
        },
        () => {
          return false;
        },
      );

      releaseClone?.();
      await signalExitDone;
      const settledOutcome = await runOutcome;
      expect(settledOutcome.status).toBe("rejected");
      if (settledOutcome.status === "rejected") {
        expect(String(settledOutcome.reason)).toContain(
          "EIO: injected runs mkdir failure",
        );
      }
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 30);
      });

      const scratchEntries = await readdir(scratchRoot).catch(() => {
        return [] as string[];
      });
      expect(cloneMkdirRan).toBe(true);
      expect(signalExitWhileCloneHeld).toBe(false);
      expect(lockHeldWhileCloneHeld).toBe(true);
      expect(scratchExistsWhileCloneHeld).toBe(true);
      expect(signalExitFired).toBe(true);
      expect(scratchEntries).toEqual([]);
      expect(await _readOwnershipRecords(out)).toEqual([]);
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      mkdirHook.interceptor = undefined;
      releaseClone?.();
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
      await expect(
        executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          writePairMarkers: async (runtimeDir, markers) => {
            writtenSnapshots.push(structuredClone(markers));
            await writePairMarkersAtomic(runtimeDir, markers);
          },
          runInnerSlot: async () => {
            throw new Error("injected ordinary dispatch failure");
          },
        }),
      ).rejects.toThrow("injected ordinary dispatch failure");

      const faultSettlementWrites = writtenSnapshots.filter((snapshot) => {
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
      });
      expect(faultSettlementWrites).toHaveLength(1);
      expect(await _readOwnershipRecords(out)).toEqual([]);
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

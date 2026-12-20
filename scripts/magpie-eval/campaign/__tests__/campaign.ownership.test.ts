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
import { runInner } from "../../inner/inner.ts";
import { GRADER_CONTAINERS_FILE_ENV } from "../../inner/innerTypes.ts";
import { spawnNativeProcess } from "../../inner/smevalsCli.ts";
import { executePairs } from "../campaign.ts";
import { provisionInnerContainer } from "../innerContainer.ts";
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
});

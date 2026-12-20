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
import { spawnNativeProcess } from "../../inner/smevalsCli/nativeProcessRunnerHelpers.ts";
import { executePairs } from "../campaign.ts";
import { provisionInnerContainer } from "../innerContainer.ts";
import { makeSiblingRuntimeDirFromOut, recoverCampaign } from "../recovery.ts";
import {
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

describe("durable native ownership records on inner cleanup and spawn failures", () => {
  beforeAll(async () => {
    await getRepoPins();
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
      // 1. Primary error path: native cleanup fails while Compose down
      // succeeds.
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

      // 2. SIGINT cancellation path: registered native teardown rejects
      // -> lock retained.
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

      // Confirmed cleanup for a never-launched binary must release lock
      // and ownership.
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
});

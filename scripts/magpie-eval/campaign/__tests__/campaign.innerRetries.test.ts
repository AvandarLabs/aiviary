import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildSchedule } from "../../schedule/schedule.ts";
import { executePairs } from "../campaign.ts";
import { provisionInnerContainer } from "../innerContainer.ts";
import {
  buildSyntheticAttempt,
  getRepoPins,
  makeFakeOllama,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

describe("inner container loopback polling and port retry handling", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("bails on exited task container and retries loopback until ready", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-loopback-")),
    );
    try {
      const workDirExit = join(sandbox, "work-exit");
      const workDirRetry = join(sandbox, "work-retry");
      await mkdir(workDirExit, { recursive: true, mode: 0o700 });
      await mkdir(workDirRetry, { recursive: true, mode: 0o700 });
      const { campaign } = await seedCalibratedCampaign({
        out: join(sandbox, "campaign-ctr"),
      });
      const firstInnerSlot = buildSchedule(campaign.contractId, {
        root: REPO_ROOT,
      })[0]!;
      let exitDownCalled = 0;
      const startMs = Date.now();
      await expect(
        provisionInnerContainer({
          slot: firstInnerSlot,
          campaign,
          stagedCacheDir: join(sandbox, "staged-unused"),
          repoRoot: REPO_ROOT,
          workRoot: workDirExit,
          upstream: new URL("http://127.0.0.1:11434"),
          execCommand: async (inv) => {
            if (inv.argv.includes("ps") && inv.argv.includes("supervisor")) {
              return { stdout: "sup-cid-exit\n", stderr: "" };
            }
            if (inv.argv.includes("ps") && inv.argv.includes("task")) {
              return { stdout: "task-cid-exit\n", stderr: "" };
            }
            if (inv.argv.includes("inspect")) {
              return { stdout: "false\n", stderr: "" };
            }
            if (inv.argv.includes("down")) {
              exitDownCalled += 1;
            }
            return { stdout: "", stderr: "" };
          },
        }),
      ).rejects.toThrow(/exited|not running/i);
      expect(Date.now() - startMs).toBeLessThan(3_000);
      expect(exitDownCalled).toBe(1);

      let taskLoopbackChecks = 0;
      const readyHandle = await provisionInnerContainer({
        slot: firstInnerSlot,
        campaign,
        stagedCacheDir: join(sandbox, "staged-unused"),
        repoRoot: REPO_ROOT,
        workRoot: workDirRetry,
        upstream: new URL("http://127.0.0.1:11434"),
        execCommand: async (inv) => {
          if (inv.argv.includes("ps") && inv.argv.includes("supervisor")) {
            return { stdout: "sup-cid-retry\n", stderr: "" };
          }
          if (inv.argv.includes("ps") && inv.argv.includes("task")) {
            return { stdout: "task-cid-retry\n", stderr: "" };
          }
          if (inv.argv.includes("inspect")) {
            return { stdout: "true\n", stderr: "" };
          }
          if (
            inv.argv.includes("exec") &&
            inv.argv.includes("task-cid-retry")
          ) {
            taskLoopbackChecks += 1;
            if (taskLoopbackChecks === 1) {
              throw new Error("ECONNREFUSED");
            }
          }
          return { stdout: "", stderr: "" };
        },
      });
      expect(taskLoopbackChecks).toBe(2);
      await readyHandle.cleanup();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("retries EADDRINUSE and preserves primary error over cleanup error", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-eaddr-")),
    );
    const outRetry = join(sandbox, "campaign-eaddrinuse");
    const outMask = join(sandbox, "campaign-mask");
    const lockRetry = join(sandbox, "eaddrinuse.lock");
    const lockMask = join(sandbox, "mask.lock");
    try {
      await seedCalibratedCampaign({ out: outRetry });
      let provisionCount = 0;
      let retryCleanupCount = 0;
      const summaryRetry = await executePairs({
        out: outRetry,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath: lockRetry,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: makeFakeOllama([]),
        provisionInnerContainer: async (opts) => {
          provisionCount += 1;
          const index = provisionCount;
          return {
            containerId: `cid-retry-${index}`,
            containerWorkDir: join(opts.workRoot, `fixture-${index}`),
            relayPort: 20_000 + index,
            relayAuthToken: "c".repeat(48),
            projectName: `magpie-inner-r-${index}`,
            syncFixtureToContainer: async () => {},
            cleanup: async () => {
              retryCleanupCount += 1;
            },
          };
        },
        invokeRunInner: async (innerOpts) => {
          if (provisionCount === 1) {
            throw Object.assign(new Error("listen EADDRINUSE"), {
              code: "EADDRINUSE",
            });
          }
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
        invokeRunOuter: async (outerOpts) => {
          return buildSyntheticAttempt({
            campaignId: outerOpts.campaignId!,
            slot: outerOpts.slot,
            configId: outerOpts.configId!,
            attemptGroup: outerOpts.attemptGroup!,
            actualOrder: outerOpts.actualOrder!,
            mode: "pass",
          });
        },
      });
      expect(summaryRetry.completedPairs).toBe(2);
      expect(provisionCount).toBe(3);
      expect(retryCleanupCount).toBe(3);

      await seedCalibratedCampaign({ out: outMask });
      await expect(
        executePairs({
          out: outMask,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockMask,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          provisionInnerContainer: async (opts) => {
            return {
              containerId: "cid-mask",
              containerWorkDir: join(opts.workRoot, "fixture-mask"),
              relayPort: 21_000,
              relayAuthToken: "d".repeat(48),
              projectName: "magpie-inner-mask",
              syncFixtureToContainer: async () => {},
              cleanup: async () => {
                throw new Error("secondary cleanup error");
              },
            };
          },
          invokeRunInner: async () => {
            throw new Error("primary inner error");
          },
        }),
      ).rejects.toThrow("primary inner error");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("maps innerContainer subprocess failures to typed faults without leaking stderr", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-stderr-")),
    );
    const binDir = join(sandbox, "bin");
    const workDir = join(sandbox, "work");
    const sentinel = "SENTINEL_INNER_COMPOSE_STDERR_SECRET_882";
    await mkdir(binDir, { recursive: true, mode: 0o700 });
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    const fakeDocker = join(binDir, "docker");
    await writeFile(
      fakeDocker,
      `#!/bin/sh\necho "${sentinel}" >&2\nexit 17\n`,
      { mode: 0o755 },
    );
    await chmod(fakeDocker, 0o755);
    const { campaign } = await seedCalibratedCampaign({
      out: join(sandbox, "campaign"),
    });
    const firstInnerSlot = buildSchedule(campaign.contractId, {
      root: REPO_ROOT,
    })[0]!;
    try {
      let caughtError: unknown;
      try {
        await provisionInnerContainer({
          slot: firstInnerSlot,
          campaign,
          stagedCacheDir: join(sandbox, "staged"),
          repoRoot: REPO_ROOT,
          workRoot: workDir,
          upstream: new URL("http://127.0.0.1:11434"),
          dockerHost: "unix:///tmp/fake-stderr.sock",
          dockerComposePluginPath: fakeDocker,
          toolPath: `${binDir}:/usr/bin:/bin`,
        });
      } catch (error: unknown) {
        caughtError = error;
      }
      expect(caughtError).toBeInstanceOf(Error);
      const message =
        caughtError instanceof Error
          ? caughtError.message
          : String(caughtError);
      expect(message).not.toContain(sentinel);
      expect(message).toMatch(/process_error|inner-compose/i);
      expect(message).toMatch(/retry/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});

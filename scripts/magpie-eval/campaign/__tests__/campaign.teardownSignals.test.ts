import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { runInner } from "../../inner/inner.ts";
import { runOuter } from "../../outer/outer.ts";
import { executePairs } from "../campaign.ts";
import { provisionInnerContainer } from "../innerContainer.ts";
import {
  pathExistsOnDisk,
  seedOuterTaskCache,
  sendOuterControl,
} from "./campaignOuterTestHelpers.ts";
import {
  buildSyntheticAttempt,
  getRepoPins,
  makeFakeOllama,
  obs,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

describe("campaign teardown registration and subprocess fault sanitization", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("awaits Compose teardown before releasing lock on SIGINT during setup", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-sigsetup-")),
    );
    const outSetup = join(sandbox, "campaign-setup");
    const lockSetup = join(sandbox, "setup.lock");
    try {
      const { campaign } = await seedCalibratedCampaign({ out: outSetup });
      await seedOuterTaskCache(outSetup, campaign.runId);
      const setupEvents: string[] = [];
      let releaseComposeDown!: () => void;
      const composeDownGate = new Promise<void>((resolveGate) => {
        releaseComposeDown = resolveGate;
      });
      await new Promise<void>((resolveDone, rejectDone) => {
        const runPromise = executePairs({
          out: outSetup,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockSetup,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          onSignalExit: (signalName) => {
            setupEvents.push(`exit:${signalName}`);
            resolveDone();
          },
          provisionInnerContainer: (opts) => {
            return provisionInnerContainer({
              ...opts,
              execCommand: async (inv) => {
                if (inv.argv.includes("up")) {
                  setupEvents.push("compose-up-start");
                  return new Promise((_resolve, reject) => {
                    inv.signal?.addEventListener(
                      "abort",
                      () => {
                        setupEvents.push("compose-up-aborted");
                        reject(new Error("aborted during setup"));
                      },
                      { once: true },
                    );
                    queueMicrotask(() => {
                      process.emit("SIGINT", "SIGINT");
                      setTimeout(() => {
                        releaseComposeDown();
                      }, 20);
                    });
                  });
                }
                if (inv.argv.includes("down")) {
                  setupEvents.push("compose-down-start");
                  await composeDownGate;
                  const held = await pathExistsOnDisk(lockSetup);
                  setupEvents.push(`lock-during-down:${String(held)}`);
                  setupEvents.push("compose-down-end");
                }
                return { stdout: "", stderr: "" };
              },
            });
          },
        });
        runPromise.catch((error) => {
          if (setupEvents.length === 0) {
            rejectDone(error);
          }
        });
      });
      expect(setupEvents).toEqual([
        "compose-up-start",
        "compose-up-aborted",
        "compose-down-start",
        "lock-during-down:true",
        "compose-down-end",
        "exit:SIGINT",
      ]);
      await expect(lstat(lockSetup)).rejects.toThrow();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("holds lock until Harbor shuts down on SIGTERM during outer verification", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-sigouter-")),
    );
    const outOuter = join(sandbox, "campaign-outer");
    const lockOuter = join(sandbox, "outer.lock");
    try {
      const { campaign } = await seedCalibratedCampaign({ out: outOuter });
      await seedOuterTaskCache(outOuter, campaign.runId);
      const verifyEvents: string[] = [];
      let innerCount = 0;
      await new Promise<void>((resolveDone) => {
        const runPromise = executePairs({
          out: outOuter,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockOuter,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          onSignalExit: (signalName) => {
            verifyEvents.push(`exit:${signalName}`);
            resolveDone();
          },
          runInnerSlot: async (context) => {
            innerCount += 1;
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
                verifyEvents.push("outer-exec-done");
                return {
                  execution: {
                    exitCode: 0,
                    signal: null,
                    supervisorTimeout: false,
                    nativeTimeout: false,
                    terminalReason: "normal_stop",
                    turns: obs(1),
                    requestedCalls: obs(0),
                    callStarts: obs(0),
                    callFailures: obs(0),
                    errors: obs(0),
                    guardEvents: obs(0),
                    editEvents: obs(0),
                    compactionEvents: obs(0),
                    requests: obs(1),
                    firstPromptTokens: obs(100),
                    inputTokens: obs(100),
                    cacheReadTokens: obs(0),
                    cacheWriteTokens: obs(0),
                    outputTokens: obs(10),
                    interruptedRequests: obs(0),
                    drainedRequests: obs(0),
                    deliveredBytes: obs(64),
                    counterSource: "relay_and_pi",
                    coverage: "complete",
                  },
                  elapsedMs: 1000,
                  terminationLatencyMs: 5,
                  warmState: "warm",
                  reloaded: false,
                  startedAtUtc: "2026-12-19T00:00:00.000Z",
                  stopConfirmed: true,
                  failureReasons: [],
                };
              },
              runProcess: async (inv) => {
                const socketPath = inv.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
                const token = inv.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
                const instrSha = inv.env.MAGPIE_OUTER_INSTRUCTION_SHA256 ?? "";
                await sendOuterControl(socketPath, {
                  op: "setup",
                  token,
                  arm: outerOpts.slot.arm,
                  model: outerOpts.slot.model,
                  containerId: "ctr-verify-sig",
                });
                await sendOuterControl(socketPath, {
                  op: "run",
                  token,
                  arm: outerOpts.slot.arm,
                  model: outerOpts.slot.model,
                  containerId: "ctr-verify-sig",
                  instructionSha256: instrSha,
                  startNs: String(process.hrtime.bigint()),
                });
                verifyEvents.push("harbor-verify-start");
                await new Promise<void>((resolveShutdown) => {
                  inv.signal?.addEventListener(
                    "abort",
                    () => {
                      verifyEvents.push("harbor-verify-aborted");
                      setTimeout(async () => {
                        const held = await pathExistsOnDisk(lockOuter);
                        verifyEvents.push(
                          `lock-during-harbor-shutdown:${String(held)}`,
                        );
                        verifyEvents.push("harbor-shutdown-done");
                        resolveShutdown();
                      }, 20);
                    },
                    { once: true },
                  );
                  queueMicrotask(() => {
                    process.emit("SIGTERM", "SIGTERM");
                  });
                });
                return {
                  exitCode: null,
                  signal: "SIGTERM",
                  stdout: "",
                  stderr: "",
                };
              },
            });
          },
        });
        runPromise.catch(() => {});
      });
      expect(innerCount).toBe(2);
      expect(verifyEvents).toEqual([
        "outer-exec-done",
        "harbor-verify-start",
        "harbor-verify-aborted",
        "lock-during-harbor-shutdown:true",
        "harbor-shutdown-done",
        "exit:SIGTERM",
      ]);
      await expect(lstat(lockOuter)).rejects.toThrow();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("shuts down smevals and Compose before releasing lock on SIGINT", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-sigexec-")),
    );
    const outExec = join(sandbox, "campaign-exec");
    const lockExec = join(sandbox, "exec.lock");
    try {
      const { campaign } = await seedCalibratedCampaign({ out: outExec });
      await seedOuterTaskCache(outExec, campaign.runId);
      const execEvents: string[] = [];
      await new Promise<void>((resolveDone, rejectDone) => {
        const runPromise = executePairs({
          out: outExec,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockExec,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          onSignalExit: (signalName) => {
            execEvents.push(`exit:${signalName}`);
            resolveDone();
          },
          provisionInnerContainer: (opts) => {
            return provisionInnerContainer({
              ...opts,
              execCommand: async (inv) => {
                if (
                  inv.argv.includes("ps") &&
                  inv.argv.includes("supervisor")
                ) {
                  return { stdout: "sup-exec\n", stderr: "" };
                }
                if (inv.argv.includes("ps") && inv.argv.includes("task")) {
                  return { stdout: "task-exec\n", stderr: "" };
                }
                if (inv.argv.includes("inspect")) {
                  return { stdout: "true\n", stderr: "" };
                }
                if (inv.argv.includes("down")) {
                  const held = await pathExistsOnDisk(lockExec);
                  execEvents.push(`compose-down-lock:${String(held)}`);
                }
                return { stdout: "", stderr: "" };
              },
            });
          },
          invokeRunInner: (innerOpts) => {
            return runInner({
              ...innerOpts,
              runProcess: async (inv) => {
                execEvents.push("smevals-start");
                await new Promise<void>((resolveChild) => {
                  inv.signal?.addEventListener(
                    "abort",
                    () => {
                      execEvents.push("smevals-aborted");
                      setTimeout(async () => {
                        const held = await pathExistsOnDisk(lockExec);
                        execEvents.push(`smevals-exit-lock:${String(held)}`);
                        resolveChild();
                      }, 15);
                    },
                    { once: true },
                  );
                  queueMicrotask(() => {
                    process.emit("SIGINT", "SIGINT");
                  });
                });
                return { exitCode: null, stdout: "", stderr: "" };
              },
            });
          },
        });
        runPromise.catch((error) => {
          if (execEvents.length === 0) {
            rejectDone(error);
          }
        });
      });
      expect(execEvents).toContain("smevals-start");
      expect(execEvents).toContain("smevals-aborted");
      expect(execEvents).toContain("smevals-exit-lock:true");
      expect(execEvents).toContain("compose-down-lock:true");
      expect(execEvents.at(-1)).toBe("exit:SIGINT");
      await expect(lstat(lockExec)).rejects.toThrow();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

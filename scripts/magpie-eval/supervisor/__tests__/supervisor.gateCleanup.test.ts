import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startGatedWorkerLifecycle } from "../docker.ts";
import type {
  GatedWorkerLifecycleConfig,
  GatedWorkerLifecycleOps,
  GatedWorkerSpawnHandle,
} from "../docker.ts";
import { runSlot } from "../supervisor.ts";
import {
  createBaseFakeDriver,
  delayMs,
  getScheduleSlots,
  makeFakeResidencyClient,
  startControllableUpstream,
} from "./supervisorTestHelpers.ts";

const execFileAsync = promisify(execFile);

/** Builds a fake gated child handle whose close callback can be triggered. */
function _createFakeGatedChild(
  pid: string,
  onKill?: () => void,
): {
  spawnGatedChild: () => GatedWorkerSpawnHandle;
  closeChild: (code: number | null, signal: NodeJS.Signals | null) => void;
} {
  const stderr = new PassThrough();
  let closeCallback:
    | ((code: number | null, signal: NodeJS.Signals | null) => void)
    | undefined;
  return {
    spawnGatedChild: () => {
      queueMicrotask(() => {
        stderr.write(`__MAGPIE_WORKER_PID__${pid}\n`);
      });
      return {
        stdout: new PassThrough(),
        stderr,
        stdin: new PassThrough(),
        kill: () => {
          onKill?.();
          closeCallback?.(null, "SIGKILL");
        },
        onceError: () => {},
        onceClose: (callback) => {
          closeCallback = callback;
        },
      };
    },
    closeChild: (code, signal) => {
      closeCallback?.(code, signal);
    },
  };
}

/** Starts a lifecycle configured for cleanup error and abort-mode tests. */
function _startCleanupTestLifecycle(options: {
  containerId: string;
  pid: string;
  attachError?: Error;
  openMode: "wait-abort" | "resolve";
  killGatedWorkerPid: GatedWorkerLifecycleOps["killGatedWorkerPid"];
  unlinkGateFifo: GatedWorkerLifecycleOps["unlinkGateFifo"];
  config?: GatedWorkerLifecycleConfig;
  onKillChild?: () => void;
}) {
  let openReady!: () => void;
  const openReadyPromise = new Promise<void>((resolvePromise) => {
    openReady = resolvePromise;
  });
  const child = _createFakeGatedChild(options.pid, options.onKillChild);
  const handle = startGatedWorkerLifecycle(
    {
      containerId: options.containerId,
      cgroupName: "magpie-worker",
      argv: ["/opt/m2/bin/node", "/opt/m2/workspace/app.ts"],
      env: { TZ: "UTC" },
      cwd: "/app",
      input: Buffer.from("Reply OK.", "utf8"),
      onStdoutLine: () => {},
    },
    {
      createGateFifo: async () => {},
      spawnGatedChild: child.spawnGatedChild,
      attachWorkerPid: async () => {
        if (options.attachError !== undefined) {
          openReady();
          throw options.attachError;
        }
      },
      openGateFifo: ({ signal }) => {
        openReady();
        if (options.openMode === "resolve") {
          return Promise.resolve();
        }
        return new Promise<void>((_resolvePromise, rejectPromise) => {
          signal.addEventListener(
            "abort",
            () => {
              rejectPromise(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
      killGatedWorkerPid: options.killGatedWorkerPid,
      unlinkGateFifo: options.unlinkGateFifo,
    },
    options.config ?? { gateOpenTimeoutMs: 50, gateJoinTimeoutMs: 100 },
  );
  return { handle, openReadyPromise, closeChild: child.closeChild };
}

describe("gated FIFO open bounds, cancellation cleanup, and error uncertainty", () => {
  let tempRoot = "";

  beforeAll(async () => {
    tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-sup-gate-")),
    );
  });

  afterAll(async () => {
    if (tempRoot !== "") {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("aborts FIFO gate open when reader disappears and surfaces stop_unconfirmed on hung writer", async () => {
    let openStarted!: () => void;
    const openStartedPromise = new Promise<void>((resolvePromise) => {
      openStarted = resolvePromise;
    });
    let observedSignal: AbortSignal | undefined;
    let observedTimeoutMs: number | undefined;
    let unlinkCount = 0;
    const childA = _createFakeGatedChild("7001");
    const handleA = startGatedWorkerLifecycle(
      {
        containerId: "ctr-r2-reader-gone",
        cgroupName: "magpie-worker",
        argv: ["/opt/m2/bin/node", "/opt/m2/workspace/app.ts"],
        env: { TZ: "UTC" },
        cwd: "/app",
        input: Buffer.from("Reply OK.", "utf8"),
        onStdoutLine: () => {},
      },
      {
        createGateFifo: async () => {},
        spawnGatedChild: childA.spawnGatedChild,
        attachWorkerPid: async () => {},
        openGateFifo: ({ signal, timeoutMs }) => {
          observedSignal = signal;
          observedTimeoutMs = timeoutMs;
          openStarted();
          return new Promise<void>((_resolvePromise, rejectPromise) => {
            signal.addEventListener(
              "abort",
              () => {
                rejectPromise(new Error("gate open aborted"));
              },
              { once: true },
            );
          });
        },
        killGatedWorkerPid: async () => {},
        unlinkGateFifo: async () => {
          unlinkCount += 1;
        },
      },
      { gateOpenTimeoutMs: 500, gateJoinTimeoutMs: 500 },
    );
    await openStartedPromise;
    expect(observedSignal?.aborted).toBe(false);
    expect(observedTimeoutMs).toBe(500);
    childA.closeChild(1, null);
    await handleA.exitPromise;
    expect(observedSignal?.aborted).toBe(true);
    expect(await handleA.waitLaunchSettled?.()).toBe(true);
    expect(unlinkCount).toBeGreaterThanOrEqual(1);

    let hungOpenStarted!: () => void;
    const hungOpenPromise = new Promise<void>((resolvePromise) => {
      hungOpenStarted = resolvePromise;
    });
    const childB = _createFakeGatedChild("7002");
    const slot = getScheduleSlots()[0]!;
    const residency = makeFakeResidencyClient(true);
    const upstream = await startControllableUpstream((request, response) => {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end("data: [DONE]\n\n");
      });
    });
    let freezeCalled = false;
    let unfreezeCalled = false;
    try {
      const slotPromise = runSlot({
        slot,
        containerId: "ctr-r2-hung-writer",
        input: Buffer.from("Reply OK.", "utf8"),
        startNs: process.hrtime.bigint(),
        upstream: upstream.url,
        lockPath: join(tempRoot, "r2-hung-writer.lock"),
        ollamaClient: residency.client,
        skipBaselineVerify: true,
        driver: createBaseFakeDriver({
          execInWorkerCgroup: (execOptions) => {
            return startGatedWorkerLifecycle(
              execOptions,
              {
                createGateFifo: async () => {},
                spawnGatedChild: childB.spawnGatedChild,
                attachWorkerPid: async () => {},
                openGateFifo: () => {
                  hungOpenStarted();
                  return new Promise<void>(() => {});
                },
                killGatedWorkerPid: async () => {},
                unlinkGateFifo: async () => {},
              },
              { gateOpenTimeoutMs: 40, gateJoinTimeoutMs: 60 },
            );
          },
          freezeWorkerCgroup: async () => {
            freezeCalled = true;
          },
          unfreezeWorkerCgroup: async () => {
            unfreezeCalled = true;
          },
        }),
      });
      await hungOpenPromise;
      childB.closeChild(125, null);
      const result = await slotPromise;
      expect(freezeCalled).toBe(true);
      expect(unfreezeCalled).toBe(false);
      expect(result.stopConfirmed).toBe(false);
      expect(result.failureReasons).toContain("stop_unconfirmed");
    } finally {
      await upstream.close();
    }
  });

  it("bounds FIFO unlink and worker-kill cancellation cleanup under one deadline", async () => {
    let releaseUnlink!: () => void;
    const unlinkGate = new Promise<void>((resolvePromise) => {
      releaseUnlink = resolvePromise;
    });
    let unlinkOptions: { timeoutMs?: number; signal?: AbortSignal } | undefined;
    let childKilled = false;
    const hungUnlink = _startCleanupTestLifecycle({
      containerId: "ctr-r2-hung-unlink",
      pid: "7101",
      openMode: "wait-abort",
      killGatedWorkerPid: async () => {},
      unlinkGateFifo: async (_containerId, _fifo, execOptions) => {
        unlinkOptions = execOptions;
        await unlinkGate;
      },
      config: { gateOpenTimeoutMs: 15, gateJoinTimeoutMs: 30 },
      onKillChild: () => {
        childKilled = true;
      },
    });
    await hungUnlink.openReadyPromise;
    const start1 = Date.now();
    expect(await hungUnlink.handle.cancelLaunch!()).toBe(false);
    expect(Date.now() - start1).toBeLessThan(200);
    expect(childKilled).toBe(true);
    expect(unlinkOptions?.timeoutMs).toBeGreaterThan(0);
    expect(unlinkOptions?.signal?.aborted).toBe(true);
    expect(await hungUnlink.handle.waitLaunchSettled!()).toBe(false);
    releaseUnlink();

    let releaseKill!: () => void;
    const killGate = new Promise<void>((resolvePromise) => {
      releaseKill = resolvePromise;
    });
    let killOptions: { timeoutMs?: number; signal?: AbortSignal } | undefined;
    const hungKill = _startCleanupTestLifecycle({
      containerId: "ctr-r2-hung-kill",
      pid: "7102",
      openMode: "resolve",
      killGatedWorkerPid: async (_containerId, _pid, execOptions) => {
        killOptions = execOptions;
        await killGate;
      },
      unlinkGateFifo: async () => {},
      config: { gateOpenTimeoutMs: 15, gateJoinTimeoutMs: 30 },
    });
    await hungKill.openReadyPromise;
    await delayMs(10);
    const start2 = Date.now();
    expect(await hungKill.handle.cancelLaunch!()).toBe(false);
    expect(Date.now() - start2).toBeLessThan(200);
    expect(killOptions?.timeoutMs).toBeGreaterThan(0);
    expect(killOptions?.signal?.aborted).toBe(true);
    releaseKill();
  });

  it("preserves cleanup uncertainty on non-absent rejections while accepting resolved adapters", async () => {
    const bothReject = _startCleanupTestLifecycle({
      containerId: "ctr-r2-both-reject",
      pid: "7201",
      openMode: "wait-abort",
      killGatedWorkerPid: async () => {
        throw new Error("docker exec kill failed");
      },
      unlinkGateFifo: async () => {
        throw new Error("docker exec unlink failed");
      },
    });
    await bothReject.openReadyPromise;
    expect(await bothReject.handle.cancelLaunch!()).toBe(false);
    expect(await bothReject.handle.waitLaunchSettled!()).toBe(false);

    const attachReject = _startCleanupTestLifecycle({
      containerId: "ctr-r2-attach-kill-reject",
      pid: "7202",
      attachError: new Error("cgroup attach failed"),
      openMode: "resolve",
      killGatedWorkerPid: async () => {
        throw Object.assign(new Error("operation not permitted"), {
          code: "EPERM",
        });
      },
      unlinkGateFifo: async () => {},
    });
    await attachReject.openReadyPromise;
    expect(await attachReject.handle.waitLaunchSettled!()).toBe(false);
    expect(await attachReject.handle.cancelLaunch!()).toBe(false);

    const unlinkReject = _startCleanupTestLifecycle({
      containerId: "ctr-r2-unlink-reject",
      pid: "7203",
      openMode: "resolve",
      killGatedWorkerPid: async () => {},
      unlinkGateFifo: async () => {
        throw new Error("read-only filesystem");
      },
    });
    await unlinkReject.openReadyPromise;
    await delayMs(10);
    expect(await unlinkReject.handle.cancelLaunch!()).toBe(false);
    expect(await unlinkReject.handle.waitLaunchSettled!()).toBe(false);

    const resolvedAdapter = _startCleanupTestLifecycle({
      containerId: "ctr-r2-adapter-resolved",
      pid: "7204",
      openMode: "wait-abort",
      killGatedWorkerPid: async () => {},
      unlinkGateFifo: async () => {},
    });
    await resolvedAdapter.openReadyPromise;
    expect(await resolvedAdapter.handle.cancelLaunch!()).toBe(true);
    expect(await resolvedAdapter.handle.waitLaunchSettled!()).toBe(true);

    const spawnEnoentUnlink = _startCleanupTestLifecycle({
      containerId: "ctr-r2-spawn-enoent",
      pid: "7205",
      openMode: "wait-abort",
      killGatedWorkerPid: async () => {},
      unlinkGateFifo: async () => {
        await execFileAsync("/nonexistent-magpie-r2-helper-binary", []);
      },
    });
    await spawnEnoentUnlink.openReadyPromise;
    expect(await spawnEnoentUnlink.handle.cancelLaunch!()).toBe(false);
    expect(await spawnEnoentUnlink.handle.waitLaunchSettled!()).toBe(false);

    const rawErrnoRejected = _startCleanupTestLifecycle({
      containerId: "ctr-r2-raw-errno-rejected",
      pid: "7206",
      openMode: "wait-abort",
      killGatedWorkerPid: async () => {
        throw Object.assign(new Error("No such process"), { code: "ESRCH" });
      },
      unlinkGateFifo: async () => {
        throw Object.assign(new Error("No such file or directory"), {
          code: "ENOENT",
        });
      },
    });
    await rawErrnoRejected.openReadyPromise;
    expect(await rawErrnoRejected.handle.cancelLaunch!()).toBe(false);
    expect(await rawErrnoRejected.handle.waitLaunchSettled!()).toBe(false);
  });
});

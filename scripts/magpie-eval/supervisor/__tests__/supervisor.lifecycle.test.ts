import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startGatedWorkerLifecycle } from "../docker.ts";
import type {
  GatedWorkerLifecycleOps,
  GatedWorkerSpawnHandle,
  SupervisorDockerDriver,
} from "../docker.ts";
import { runSlot, stopSlot } from "../supervisor.ts";
import {
  createBaseFakeDriver,
  delayMs,
  getScheduleSlots,
  makeFakeResidencyClient,
  startControllableUpstream,
  validContainerInspection,
} from "./supervisorTestHelpers.ts";

/** Starts a minimal SSE upstream that immediately returns `[DONE]`. */
function _startDoneSseUpstream(): Promise<{
  url: URL;
  close: () => Promise<void>;
}> {
  return startControllableUpstream((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: [DONE]\n\n");
    });
  });
}

describe("unified gated worker lifecycle and launch cancellation", () => {
  let tempRoot = "";

  beforeAll(async () => {
    tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-sup-lifecycle-")),
    );
  });

  afterAll(async () => {
    if (tempRoot !== "") {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("prevents spawn and gate open when cancelled during FIFO creation", async () => {
    let releaseFifo!: () => void;
    const fifoGate = new Promise<void>((resolvePromise) => {
      releaseFifo = resolvePromise;
    });
    let fifoSpawned = false;
    let fifoGateOpened = false;
    let fifoUnlinked = false;
    const fifoOps: GatedWorkerLifecycleOps = {
      createGateFifo: async () => {
        await fifoGate;
      },
      spawnGatedChild: () => {
        fifoSpawned = true;
        throw new Error("spawnGatedChild must not run after cancel");
      },
      attachWorkerPid: async () => {
        throw new Error("attachWorkerPid must not run after cancel");
      },
      openGateFifo: async () => {
        fifoGateOpened = true;
      },
      killGatedWorkerPid: async () => {},
      unlinkGateFifo: async () => {
        fifoUnlinked = true;
      },
    };
    const handle = startGatedWorkerLifecycle(
      {
        containerId: "ctr-i8-fifo",
        cgroupName: "magpie-worker",
        argv: ["/opt/m2/bin/node", "/opt/m2/workspace/app.ts"],
        env: { TZ: "UTC" },
        cwd: "/app",
        input: Buffer.from("Reply OK.", "utf8"),
        onStdoutLine: () => {},
      },
      fifoOps,
    );
    let cancelSettled = false;
    const cancelPromise = handle.cancelLaunch!().then(() => {
      cancelSettled = true;
    });
    await delayMs(10);
    expect(cancelSettled).toBe(false);
    releaseFifo();
    await cancelPromise;
    expect(cancelSettled).toBe(true);
    expect(await handle.exitPromise).toEqual({
      exitCode: null,
      signal: "SIGKILL",
    });
    expect(fifoSpawned).toBe(false);
    expect(fifoGateOpened).toBe(false);
    expect(fifoUnlinked).toBe(true);
  });

  it("blocks gate open and cleans up PID and FIFO when cancelled during cgroup attachment", async () => {
    let attachStarted!: () => void;
    const attachStartedPromise = new Promise<void>((resolvePromise) => {
      attachStarted = resolvePromise;
    });
    let releaseAttach!: () => void;
    const attachGate = new Promise<void>((resolvePromise) => {
      releaseAttach = resolvePromise;
    });
    let gateOpened = false;
    let killedWorkerPid = "";
    let fifoUnlinked = false;
    const attachEvents: string[] = [];
    const stderrStream = new PassThrough();
    let closeCallback:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | undefined;
    const fakeChild: GatedWorkerSpawnHandle = {
      stdout: new PassThrough(),
      stderr: stderrStream,
      stdin: new PassThrough(),
      kill: () => {
        attachEvents.push("child-kill");
        closeCallback?.(null, "SIGKILL");
      },
      onceError: () => {},
      onceClose: (callback) => {
        closeCallback = callback;
      },
    };
    const attachOps: GatedWorkerLifecycleOps = {
      createGateFifo: async () => {},
      spawnGatedChild: () => {
        queueMicrotask(() => {
          stderrStream.write("__MAGPIE_WORKER_PID__4242\n");
        });
        return fakeChild;
      },
      attachWorkerPid: async ({ pid }) => {
        attachEvents.push(`attach-start:${pid}`);
        attachStarted();
        await attachGate;
        attachEvents.push(`attach-end:${pid}`);
      },
      openGateFifo: async () => {
        gateOpened = true;
        attachEvents.push("gate-open");
      },
      killGatedWorkerPid: async (_containerId, pid) => {
        killedWorkerPid = pid;
        attachEvents.push(`kill-pid:${pid}`);
      },
      unlinkGateFifo: async () => {
        fifoUnlinked = true;
        attachEvents.push("unlink-fifo");
      },
    };
    const handle = startGatedWorkerLifecycle(
      {
        containerId: "ctr-i8-attach",
        cgroupName: "magpie-worker",
        argv: ["/opt/m2/bin/node", "/opt/m2/workspace/app.ts"],
        env: { TZ: "UTC" },
        cwd: "/app",
        input: Buffer.from("Reply OK.", "utf8"),
        onStdoutLine: () => {},
      },
      attachOps,
    );
    await attachStartedPromise;
    let cancelSettled = false;
    const cancelPromise = handle.cancelLaunch!().then(() => {
      cancelSettled = true;
    });
    await delayMs(10);
    expect(cancelSettled).toBe(false);
    releaseAttach();
    await cancelPromise;
    expect(cancelSettled).toBe(true);
    expect(gateOpened).toBe(false);
    expect(killedWorkerPid).toBe("4242");
    expect(fifoUnlinked).toBe(true);
    expect(attachEvents).not.toContain("gate-open");
    expect(attachEvents.indexOf("attach-end:4242")).toBeGreaterThan(-1);
  });

  it("skips worker exec on preflight abort and joins pending launch before freezing in stopSlot", async () => {
    const slot = getScheduleSlots()[0]!;
    const residency = makeFakeResidencyClient(true);
    const upstream = await _startDoneSseUpstream();
    try {
      const preflightAbort = new AbortController();
      let preflightExecs = 0;
      const preflightResult = await runSlot({
        slot,
        containerId: "ctr-i8-preflight",
        input: Buffer.from("Reply OK.", "utf8"),
        startNs: process.hrtime.bigint(),
        signal: preflightAbort.signal,
        upstream: upstream.url,
        lockPath: join(tempRoot, "i8-preflight.lock"),
        ollamaClient: residency.client,
        skipBaselineVerify: true,
        driver: createBaseFakeDriver({
          inspectContainer: async () => {
            preflightAbort.abort(new Error("cancelled in preflight"));
            return validContainerInspection();
          },
          execInWorkerCgroup: () => {
            preflightExecs += 1;
            return {
              exitPromise: Promise.resolve({ exitCode: 0, signal: null }),
            };
          },
        }),
      });
      expect(preflightExecs).toBe(0);
      expect(preflightResult.stopConfirmed).toBe(true);

      const stopOrder: string[] = [];
      let releaseCancelLaunch!: () => void;
      const cancelLaunchGate = new Promise<void>((resolvePromise) => {
        releaseCancelLaunch = resolvePromise;
      });
      let execStarted!: () => void;
      const execStartedPromise = new Promise<void>((resolvePromise) => {
        execStarted = resolvePromise;
      });
      let resolveExit!: (value: { exitCode: null; signal: "SIGKILL" }) => void;
      const joinDriver: SupervisorDockerDriver = createBaseFakeDriver({
        execInWorkerCgroup: () => {
          execStarted();
          return {
            exitPromise: new Promise((resolvePromise) => {
              resolveExit = resolvePromise;
            }),
            cancelLaunch: async () => {
              stopOrder.push("cancel-launch-start");
              await cancelLaunchGate;
              stopOrder.push("cancel-launch-end");
            },
            waitLaunchSettled: async () => {
              await cancelLaunchGate;
            },
          };
        },
        freezeWorkerCgroup: async () => {
          stopOrder.push("freeze");
        },
        killWorkerCgroup: async () => {
          stopOrder.push("kill");
          resolveExit({ exitCode: null, signal: "SIGKILL" });
          return { confirmed: true };
        },
        unfreezeWorkerCgroup: async () => {
          stopOrder.push("unfreeze");
        },
      });
      const runningSlotPromise = runSlot({
        slot,
        containerId: "ctr-i8-join-stop",
        input: Buffer.from("Reply OK.", "utf8"),
        startNs: process.hrtime.bigint(),
        upstream: upstream.url,
        lockPath: join(tempRoot, "i8-join-stop.lock"),
        ollamaClient: residency.client,
        skipBaselineVerify: true,
        driver: joinDriver,
      });
      await execStartedPromise;
      const stopPromise = stopSlot("ctr-i8-join-stop", { driver: joinDriver });
      await delayMs(15);
      expect(stopOrder).toEqual(["cancel-launch-start"]);
      releaseCancelLaunch();
      await stopPromise;
      await runningSlotPromise;
      expect(stopOrder.indexOf("cancel-launch-end")).toBeLessThan(
        stopOrder.indexOf("freeze"),
      );
    } finally {
      await upstream.close();
    }
  });
});

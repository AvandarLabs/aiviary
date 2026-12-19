import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXECUTION_SCHEMA } from "../evidence/schemas.ts";
import { buildSchedule } from "../schedule/schedule.ts";
import {
  buildColimaCgroupCommand,
  execColimaCgroupCommand,
  resolveCgroupBackend,
  resolveFullContainerId,
} from "./cgroup.ts";
import {
  assertContainerIsolation,
  buildAttachErrorFifoCleanupArgv,
  buildAttachErrorWorkerKillArgv,
  buildCgroupFallbackWorkerKillArgv,
  buildDefaultHostToolPath,
  buildDockerControlArgv,
  buildGateFifoCreateArgs,
  buildWorkerAppProvisionArgs,
  buildWorkerAppWritePreflightArgv,
  buildWorkerExecArgv,
  createDockerMountTempDir,
  linkDockerComposePlugin,
  loadRuntimeCompose,
  parseDockerComposePluginPathJson,
  parseWorkerPidFromStderr,
  resolveDockerComposePluginPath,
  resolveDockerHost,
  resolveDockerMountTempRoot,
  resolveUvPythonInstallDir,
  startGatedWorkerLifecycle,
  SUPERVISOR_UID_GID,
  WORKER_UID_GID,
} from "./docker.ts";
import type {
  ContainerInspection,
  GatedWorkerLifecycleOps,
  GatedWorkerSpawnHandle,
  SupervisorDockerDriver,
  WorkerExecHandle,
} from "./docker.ts";
import {
  acquireMachineLock,
  ensureModelResidency,
  runSlot,
  stopSlot,
} from "./supervisor.ts";
import type { MonotonicClock, OllamaResidencyClient } from "./supervisor.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const COMMON_ID =
  "e4e0b8d8105cfc3fdf25e75fab3056dd0fa7097ce3e36c9c428522f4e761abba";

/** Deterministic fake monotonic clock with manually advanceable timers. */
function _createFakeClock(initialNs = 1_000_000_000n): {
  clock: MonotonicClock;
  advanceMs: (deltaMs: number) => void;
} {
  let now = initialNs;
  const timers = new Set<{ fireAt: bigint; cb: () => void }>();
  return {
    clock: {
      nowNs: () => {
        return now;
      },
      setTimer: (delayMs, cb) => {
        const entry = {
          fireAt: now + BigInt(Math.max(0, Math.trunc(delayMs))) * 1_000_000n,
          cb,
        };
        timers.add(entry);
        return {
          cancel: () => {
            timers.delete(entry);
          },
        };
      },
    },
    advanceMs: (deltaMs) => {
      now += BigInt(deltaMs) * 1_000_000n;
      const due = [...timers]
        .filter((entry) => {
          return entry.fireAt <= now;
        })
        .sort((left, right) => {
          return left.fireAt < right.fireAt ? -1 : 1;
        });
      due.forEach((entry) => {
        if (timers.has(entry)) {
          timers.delete(entry);
          entry.cb();
        }
      });
    },
  };
}

/** Builds a valid inspected container description satisfying Task 15 isolation. */
function _validContainerInspection(): ContainerInspection {
  return {
    id: "container-slot-1",
    imageDigest: `sha256:${"a".repeat(64)}`,
    networkMode: "none",
    user: SUPERVISOR_UID_GID,
    privileged: false,
    capDrop: ["ALL"],
    capAdd: [],
    securityOpt: ["no-new-privileges:true"],
    mounts: [
      {
        source: "/var/lib/m2/runtime",
        destination: "/opt/m2/workspace",
        readOnly: true,
      },
      {
        source: "/var/lib/m2/node",
        destination: "/opt/m2/bin",
        readOnly: true,
      },
      {
        source: "slot-1-relay",
        destination: "/run/m2/relay",
        readOnly: false,
      },
    ],
  };
}

/** Builds a minimal valid synthetic chat request matching `validateInitialRequest`. */
function _syntheticChatBody(prompt = "Reply with OK."): Buffer {
  return Buffer.from(
    JSON.stringify({
      model: "inkling-2-mini-128k",
      stream: true,
      stream_options: { include_usage: true },
      store: false,
      max_tokens: 32768,
      messages: [
        {
          role: "system",
          content: [
            "You are a coding assistant.",
            "<tools>\nread, bash, edit, write\n</tools>",
            "<rules>\nStay focused.\n</rules>",
            "<docs>\n- Main documentation: /run/m2/home/launch/package/README.md\n</docs>",
            "<cwd>\n/app\n</cwd>",
          ].join("\n\n"),
        },
        { role: "user", content: prompt },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            description: "Read a file",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
    }),
    "utf8",
  );
}

/** Builds a warm fake Ollama residency client. */
function _makeFakeResidencyClient(initiallyLoaded: boolean): {
  client: OllamaResidencyClient;
  warmCalls: () => number;
  setLoaded: (loaded: boolean) => void;
} {
  let loaded = initiallyLoaded;
  let warms = 0;
  const pinnedDigest =
    "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0";
  return {
    client: {
      listTags: async () => {
        return [{ name: "inkling-2-mini-128k:latest", digest: pinnedDigest }];
      },
      listRunning: async () => {
        return loaded
          ? [
              {
                name: "inkling-2-mini-128k:latest",
                digest: pinnedDigest,
                contextLength: 131072,
              },
              { name: "other-model:latest" },
            ]
          : [{ name: "other-model:latest" }];
      },
      warmModel: async () => {
        warms += 1;
        loaded = true;
      },
    },
    warmCalls: () => {
      return warms;
    },
    setLoaded: (nextLoaded) => {
      loaded = nextLoaded;
    },
  };
}

/** Starts a local fake upstream HTTP server returning controllable SSE responses. */
async function _startControllableUpstream(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: URL; close: () => Promise<void> }> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      resolvePromise();
    });
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP address.");
  }
  return {
    url: new URL(`http://127.0.0.1:${addr.port}`),
    close: () => {
      return new Promise<void>((resolvePromise) => {
        server.closeAllConnections();
        server.close(() => {
          resolvePromise();
        });
      });
    },
  };
}

describe("slot supervisor, deadline freeze, and container isolation", () => {
  let tempRoot = "";

  beforeAll(async () => {
    tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-supervisor-")),
    );
  });

  afterAll(async () => {
    if (tempRoot !== "") {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("freezes writes at deadline and drains without delivery", async () => {
    const slots = buildSchedule(COMMON_ID, { root: REPO_ROOT });
    const slot1 = slots[0]!;
    const slot2 = slots[1]!;
    const fake = _createFakeClock(10_000_000_000n);
    const residency = _makeFakeResidencyClient(true);
    const lockPath = join(tempRoot, "machine-deadline.lock");

    let releaseUpstreamTail: (() => void) | undefined;
    let firstChunkSent: (() => void) | undefined;
    const firstChunkPromise = new Promise<void>((resolvePromise) => {
      firstChunkSent = resolvePromise;
    });
    const earlyFrame = 'data: {"choices":[{"delta":{"content":"early"}}]}\n\n';
    const lateFrame =
      'data: {"choices":[{"delta":{"content":"tail"}}],"usage":{"prompt_tokens":30,"completion_tokens":11}}\n\ndata: [DONE]\n\n';

    const upstream = await _startControllableUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.url === "/api/tags") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              models: [{ name: "inkling-2-mini-128k:latest" }],
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(earlyFrame);
        firstChunkSent?.();
        void new Promise<void>((resolvePromise) => {
          releaseUpstreamTail = resolvePromise;
        }).then(() => {
          res.write(lateFrame);
          res.end();
        });
      });
    });

    let frozen = false;
    let killed = false;
    let unfrozen = false;
    let lateWrites = 0;
    let deadlineReached = false;
    let secondDispatch = false;
    let dispatchCount = 0;
    let finishWorker1:
      | ((code: number | null, signal: "SIGKILL" | null) => void)
      | undefined;

    const driver: SupervisorDockerDriver = {
      inspectContainer: async () => {
        return _validContainerInspection();
      },
      verifyWorkerCgroup: async () => {},
      execInWorkerCgroup: ({ relayUrl, onStdoutLine }) => {
        dispatchCount += 1;
        if (dispatchCount === 2) {
          secondDispatch = true;
          onStdoutLine(JSON.stringify({ type: "agent_start" }));
          onStdoutLine(JSON.stringify({ type: "turn_start" }));
          onStdoutLine(
            JSON.stringify({
              type: "message_end",
              message: {
                role: "assistant",
                timestamp: 500,
                stopReason: "stop",
                content: [],
                usage: {
                  input: 30,
                  cacheRead: 0,
                  cacheWrite: 0,
                  output: 11,
                  totalTokens: 41,
                },
              },
            }),
          );
          onStdoutLine(
            JSON.stringify({
              type: "agent_end",
              messages: [{ role: "assistant" }],
              willRetry: false,
            }),
          );
          const done = fetch(`${relayUrl!.origin}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: _syntheticChatBody(),
          }).then(async (r) => {
            await r.text();
            return { exitCode: 0, signal: null as "SIGKILL" | null };
          });
          return { exitPromise: done } satisfies WorkerExecHandle;
        }

        // Slot 1: emit agent_start + turn_start like real pi, then start upstream request.
        onStdoutLine(JSON.stringify({ type: "agent_start" }));
        onStdoutLine(JSON.stringify({ type: "turn_start" }));
        void fetch(`${relayUrl!.origin}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: _syntheticChatBody(),
        })
          .then((r) => {
            return r.text();
          })
          .catch(() => {
            return "";
          });

        const exitPromise = new Promise<{
          exitCode: number | null;
          signal: "SIGKILL" | null;
        }>((resolvePromise) => {
          finishWorker1 = (exitCode, signal) => {
            resolvePromise({ exitCode, signal });
          };
        });
        return { exitPromise } satisfies WorkerExecHandle;
      },
      freezeWorkerCgroup: async () => {
        frozen = true;
      },
      killWorkerCgroup: async () => {
        // Attempt a detached write after deadline: because cgroup is frozen, it cannot execute!
        if (!frozen && deadlineReached) {
          lateWrites += 1;
        }
        killed = true;
        fake.advanceMs(15);
        finishWorker1?.(null, "SIGKILL");
        return { confirmed: true };
      },
      unfreezeWorkerCgroup: async () => {
        expect(killed).toBe(true);
        unfrozen = true;
      },
    };

    const campaignLock = await acquireMachineLock({
      lockPath,
      runId: "run-test01",
    });
    try {
      const slot1Promise = runSlot({
        slot: slot1,
        containerId: "container-slot-1",
        input: Buffer.from("Reply with OK.", "utf8"),
        startNs: fake.clock.nowNs(),
        upstream: upstream.url,
        driver,
        clock: fake.clock,
        campaignLock,
        ollamaClient: residency.client,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });

      await firstChunkPromise;
      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, 25);
      });

      // Trigger exact 300 s deadline on fake monotonic clock.
      deadlineReached = true;
      fake.advanceMs(300_000);
      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, 25);
      });

      // Simulate detached writer trying to run after deadline while worker cgroup is frozen.
      if (!frozen) {
        lateWrites += 1;
      }

      // Queue slot 2 while slot 1 is still draining upstream!
      const slot2Promise = runSlot({
        slot: slot2,
        containerId: "container-slot-2",
        input: Buffer.from("Reply with OK.", "utf8"),
        startNs: fake.clock.nowNs(),
        upstream: upstream.url,
        driver,
        clock: fake.clock,
        campaignLock,
        ollamaClient: residency.client,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });

      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, 30);
      });
      // Next slot MUST remain blocked while slot 1 drains late final usage frame!
      expect(secondDispatch).toBe(false);

      // Now release late final usage frame for slot 1; slot 2 will also get fast completion.
      releaseUpstreamTail?.();
      const result1 = await slot1Promise;
      const exec1 = EXECUTION_SCHEMA.parse(result1.execution);

      expect(result1.elapsedMs).toBe(300000);
      expect(lateWrites).toBe(0);
      expect(frozen).toBe(true);
      expect(unfrozen).toBe(true);
      expect(result1.terminationLatencyMs).toBe(15);
      expect(exec1.supervisorTimeout).toBe(true);
      expect(exec1.terminalReason).toBe("supervisor_timeout");
      expect(exec1.deliveredBytes).toEqual({
        status: "observed",
        value: Buffer.byteLength(earlyFrame, "utf8"),
      });
      expect(exec1.outputTokens).toEqual({ status: "observed", value: 11 });
      expect(exec1.firstPromptTokens).toEqual({
        status: "observed",
        value: 30,
      });
      expect(exec1.interruptedRequests).toEqual({
        status: "observed",
        value: 1,
      });
      expect(exec1.drainedRequests).toEqual({ status: "observed", value: 1 });
      expect(exec1.coverage).toBe("complete");

      // Release slot 2's upstream response and confirm slot 2 dispatched only after slot 1 finished.
      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, 30);
      });
      releaseUpstreamTail?.();
      const result2 = await slot2Promise;
      expect(secondDispatch).toBe(true);
      expect(result2.execution.coverage).toBe("complete");
    } finally {
      releaseUpstreamTail?.();
      await campaignLock.release();
      await upstream.close();
    }
  });

  it("handles exit just before deadline, late signal, 600s drain expiry, simultaneous locks, and lost stop confirmation", async () => {
    const slots = buildSchedule(COMMON_ID, { root: REPO_ROOT });
    const slot = slots[0]!;
    const lockPath = join(tempRoot, "machine-edge.lock");
    const residency = _makeFakeResidencyClient(false);

    // 1. Simultaneous machine locks rejected immediately.
    const lockA = await acquireMachineLock({ lockPath, runId: "run-locka" });
    await expect(
      acquireMachineLock({ lockPath, runId: "run-lockb" }),
    ).rejects.toThrow(/lock/i);

    // 2. Residency check warms once outside timing, detects reload after residency loss.
    const warm1 = await ensureModelResidency({
      client: residency.client,
      previouslyWarm: false,
    });
    expect(warm1).toMatchObject({
      warmState: "warm",
      reloaded: false,
      activeContext: 131072,
    });
    expect(residency.warmCalls()).toBe(1);
    residency.setLoaded(false);
    const warm2 = await ensureModelResidency({
      client: residency.client,
      previouslyWarm: true,
    });
    expect(warm2).toMatchObject({
      warmState: "reloaded",
      reloaded: true,
      activeContext: 131072,
    });
    expect(residency.warmCalls()).toBe(2);

    // 3. Exit 1 ms before deadline (299999 ms) with normal stop + detached cleanup + late signal.
    const normalUpstream = await _startControllableUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          'data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":4}}\n\ndata: [DONE]\n\n',
        );
      });
    });

    const fakeNormal = _createFakeClock(5_000_000_000n);
    let stopCalls = 0;
    const normalDriver: SupervisorDockerDriver = {
      inspectContainer: async () => {
        return _validContainerInspection();
      },
      verifyWorkerCgroup: async () => {},
      execInWorkerCgroup: ({ relayUrl, onStdoutLine }) => {
        const exitPromise = fetch(`${relayUrl!.origin}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: _syntheticChatBody(),
        }).then(async (r) => {
          await r.text();
          onStdoutLine(
            JSON.stringify({
              type: "message_end",
              message: {
                role: "assistant",
                timestamp: 100,
                stopReason: "stop",
                content: [],
                usage: {
                  input: 15,
                  cacheRead: 0,
                  cacheWrite: 0,
                  output: 4,
                  totalTokens: 19,
                },
              },
            }),
          );
          onStdoutLine(
            JSON.stringify({
              type: "agent_end",
              messages: [{ role: "assistant" }],
              willRetry: false,
            }),
          );
          fakeNormal.advanceMs(299_999);
          return { exitCode: 0, signal: null };
        });
        return { exitPromise };
      },
      freezeWorkerCgroup: async () => {},
      killWorkerCgroup: async () => {
        stopCalls += 1;
        fakeNormal.advanceMs(5);
        return { confirmed: true };
      },
      unfreezeWorkerCgroup: async () => {},
    };

    try {
      const beforeDeadline = await runSlot({
        slot,
        containerId: "container-just-before",
        input: Buffer.from("Reply with OK.", "utf8"),
        startNs: fakeNormal.clock.nowNs(),
        upstream: normalUpstream.url,
        driver: normalDriver,
        clock: fakeNormal.clock,
        campaignLock: lockA,
        ollamaClient: residency.client,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });
      expect(beforeDeadline.elapsedMs).toBe(299_999);
      expect(beforeDeadline.terminationLatencyMs).toBe(5);
      expect(beforeDeadline.execution.supervisorTimeout).toBe(false);
      expect(beforeDeadline.execution.terminalReason).toBe("normal_stop");
      expect(beforeDeadline.execution.coverage).toBe("complete");
      expect(stopCalls).toBe(1);

      // Idempotent stopSlot succeeds even if called repeatedly after exit.
      await stopSlot("container-just-before", { driver: normalDriver });
      await stopSlot("container-just-before", { driver: normalDriver });

      // 3b. Late signal (SIGTERM) exits cleanly with terminalReason="signal" and stop confirmed.
      const fakeSignal = _createFakeClock(15_000_000_000n);
      const signalDriver: SupervisorDockerDriver = {
        ...normalDriver,
        execInWorkerCgroup: ({ relayUrl, onStdoutLine }) => {
          onStdoutLine(JSON.stringify({ type: "agent_start" }));
          onStdoutLine(JSON.stringify({ type: "turn_start" }));
          const exitPromise = fetch(`${relayUrl!.origin}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: _syntheticChatBody(),
          }).then(async (r) => {
            await r.text();
            fakeSignal.advanceMs(12_000);
            return { exitCode: null, signal: "SIGTERM" as const };
          });
          return { exitPromise };
        },
        killWorkerCgroup: async () => {
          return { confirmed: true };
        },
      };
      const signalResult = await runSlot({
        slot,
        containerId: "container-late-signal",
        input: Buffer.from("Reply with OK.", "utf8"),
        startNs: fakeSignal.clock.nowNs(),
        upstream: normalUpstream.url,
        driver: signalDriver,
        clock: fakeSignal.clock,
        campaignLock: lockA,
        ollamaClient: residency.client,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });
      expect(signalResult.elapsedMs).toBe(12_000);
      expect(signalResult.execution.signal).toBe("SIGTERM");
      expect(signalResult.execution.terminalReason).toBe("signal");
      expect(signalResult.stopConfirmed).toBe(true);
      expect(signalResult.execution.coverage).toBe("complete");

      // 4. 600 s drain expiry leaves evidence partial with drain_failed.
      let releaseHanging: (() => void) | undefined;
      let startedHanging: (() => void) | undefined;
      const startedHangingPromise = new Promise<void>((resolvePromise) => {
        startedHanging = resolvePromise;
      });
      const hangingUpstream = await _startControllableUpstream((req, res) => {
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write('data: {"choices":[{"delta":{"content":"stuck"}}]}\n\n');
          startedHanging?.();
          void new Promise<void>((resolvePromise) => {
            releaseHanging = resolvePromise;
          }).then(() => {
            res.end();
          });
        });
      });
      const fakeDrain = _createFakeClock(20_000_000_000n);
      let finishHangingWorker: (() => void) | undefined;
      const drainDriver: SupervisorDockerDriver = {
        ...normalDriver,
        execInWorkerCgroup: ({ relayUrl }) => {
          void fetch(`${relayUrl!.origin}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: _syntheticChatBody(),
          }).catch(() => {});
          return {
            exitPromise: new Promise((resolvePromise) => {
              finishHangingWorker = () => {
                resolvePromise({ exitCode: null, signal: "SIGTERM" });
              };
            }),
          };
        },
        killWorkerCgroup: async () => {
          finishHangingWorker?.();
          return { confirmed: true };
        },
      };

      const drainPromise = runSlot({
        slot,
        containerId: "container-drain-timeout",
        input: Buffer.from("Reply with OK.", "utf8"),
        startNs: fakeDrain.clock.nowNs(),
        upstream: hangingUpstream.url,
        driver: drainDriver,
        clock: fakeDrain.clock,
        campaignLock: lockA,
        ollamaClient: residency.client,
        drainTimeoutMs: 600_000,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });
      await startedHangingPromise;
      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, 25);
      });
      // Hit 300 s deadline, then advance 600 s to trigger drain expiry.
      fakeDrain.advanceMs(300_000);
      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, 25);
      });
      fakeDrain.advanceMs(600_000);
      const drainResult = await drainPromise;
      releaseHanging?.();
      await hangingUpstream.close();

      expect(drainResult.execution.terminalReason).toBe("drain_timeout");
      expect(drainResult.execution.coverage).toBe("partial");
      expect(drainResult.failureReasons).toContain("drain_failed");

      // 5. Lost stop confirmation keeps workspace frozen and marks stop_unconfirmed.
      const fakeUnconfirmed = _createFakeClock(30_000_000_000n);
      let unfrozeUnconfirmed = false;
      let finishUnconfirmed: (() => void) | undefined;
      const unconfirmedDriver: SupervisorDockerDriver = {
        ...normalDriver,
        execInWorkerCgroup: () => {
          return {
            exitPromise: new Promise((resolvePromise) => {
              finishUnconfirmed = () => {
                resolvePromise({ exitCode: null, signal: "SIGKILL" });
              };
            }),
          };
        },
        killWorkerCgroup: async () => {
          finishUnconfirmed?.();
          return { confirmed: false };
        },
        unfreezeWorkerCgroup: async () => {
          unfrozeUnconfirmed = true;
        },
      };
      const unconfirmedPromise = runSlot({
        slot,
        containerId: "container-unconfirmed",
        input: Buffer.from("Reply with OK.", "utf8"),
        startNs: fakeUnconfirmed.clock.nowNs(),
        upstream: normalUpstream.url,
        driver: unconfirmedDriver,
        clock: fakeUnconfirmed.clock,
        campaignLock: lockA,
        ollamaClient: residency.client,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });
      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, 25);
      });
      fakeUnconfirmed.advanceMs(300_000);
      const unconfirmedResult = await unconfirmedPromise;
      expect(unconfirmedResult.stopConfirmed).toBe(false);
      expect(unfrozeUnconfirmed).toBe(false);
      expect(unconfirmedResult.execution.coverage).toBe("missing");
      expect(unconfirmedResult.failureReasons).toContain("stop_unconfirmed");
      await expect(
        stopSlot("container-unconfirmed", { driver: unconfirmedDriver }),
      ).rejects.toThrow(/stop confirmation/i);
    } finally {
      await lockA.release();
      await normalUpstream.close();
    }
  });

  it("validates compose.yaml and rejects unsafe container configurations before dispatch", async () => {
    const compose = await loadRuntimeCompose(REPO_ROOT);
    expect(compose.services.task.network_mode).toBe("none");
    expect(compose.services.supervisor.user).toBe(SUPERVISOR_UID_GID);
    expect(compose.services.task.user).toBe(SUPERVISOR_UID_GID);
    expect(SUPERVISOR_UID_GID).not.toBe(WORKER_UID_GID);
    expect(compose.services.task.cap_drop).toContain("ALL");
    expect(compose.services.task.security_opt).toContain(
      "no-new-privileges:true",
    );
    const homeTmpfs = compose.services.task.tmpfs.find((entry) => {
      return entry.startsWith("/run/m2/home:");
    });
    expect(homeTmpfs).toContain("uid=10001");
    expect(homeTmpfs).toContain("gid=10001");

    const controlArgv = buildDockerControlArgv("container-1", [
      "cat",
      "/sys/fs/cgroup/magpie-worker/cgroup.procs",
    ]);
    expect(controlArgv.slice(0, 4)).toEqual(["exec", "-u", "0", "container-1"]);

    const fifoArgs = buildGateFifoCreateArgs("/tmp/magpie-gates/gate-abc");
    expect(fifoArgs.join(" ")).not.toContain("chown");
    expect(fifoArgs.join(" ")).toContain("0644");
    expect(fifoArgs.join(" ")).toContain("0755");

    expect(parseWorkerPidFromStderr("__MAGPIE_WORKER_PID__12")).toBeUndefined();
    expect(parseWorkerPidFromStderr("__MAGPIE_WORKER_PID__12345\n")).toBe(
      "12345",
    );

    const killArgv = buildAttachErrorWorkerKillArgv("container-1", "12345");
    expect(killArgv.slice(0, 4)).toEqual([
      "exec",
      "-u",
      WORKER_UID_GID,
      "container-1",
    ]);
    expect(killArgv.join(" ")).toContain('kill -9 "$1"');
    expect(killArgv).toContain("12345");
    expect(killArgv.join(" ")).not.toContain("rm -f");
    expect(() => {
      buildAttachErrorWorkerKillArgv("container-1", "123;bad");
    }).toThrow(/Invalid container worker PID/);

    const unlinkArgv = buildAttachErrorFifoCleanupArgv(
      "container-1",
      "/tmp/magpie-gates/gate-abc",
    );
    expect(unlinkArgv.slice(0, 4)).toEqual(["exec", "-u", "0", "container-1"]);
    expect(unlinkArgv.join(" ")).toContain('rm -f "$1"');
    expect(unlinkArgv).toContain("/tmp/magpie-gates/gate-abc");
    expect(unlinkArgv.join(" ")).not.toContain("kill");

    const fallbackKillArgv = buildCgroupFallbackWorkerKillArgv("container-1", [
      "101",
      "202",
    ]);
    expect(fallbackKillArgv.slice(0, 4)).toEqual([
      "exec",
      "-u",
      WORKER_UID_GID,
      "container-1",
    ]);
    expect(fallbackKillArgv.join(" ")).toContain('kill -9 "$p"');
    expect(fallbackKillArgv).toContain("101");
    expect(fallbackKillArgv).toContain("202");
    expect(() => {
      buildCgroupFallbackWorkerKillArgv("container-1", []);
    }).toThrow();
    expect(() => {
      buildCgroupFallbackWorkerKillArgv("container-1", ["101;bad"]);
    }).toThrow();

    const badRepoRoot = await mkdtemp(join(tempRoot, "symlink-compose-"));
    await mkdir(join(badRepoRoot, "evals", "magpie"), { recursive: true });
    await symlink(
      join(REPO_ROOT, "evals", "magpie", "runtime"),
      join(badRepoRoot, "evals", "magpie", "runtime"),
    );
    await expect(loadRuntimeCompose(badRepoRoot)).rejects.toThrow(/symlink/i);

    const workerArgv = buildWorkerExecArgv({
      containerId: "container-1",
      cwd: "/app",
      env: { TZ: "UTC" },
      gateFifoPath: "/tmp/magpie-gates/gate-abc",
      argv: [
        "/opt/m2/bin/node",
        "/opt/m2/workspace/scripts/magpie-eval/barePi/main.ts",
      ],
    });
    expect(workerArgv.slice(0, 4)).toEqual([
      "exec",
      "-i",
      "-u",
      WORKER_UID_GID,
    ]);
    expect(workerArgv.join(" ")).not.toContain("cgroup.procs");

    const valid = _validContainerInspection();
    expect(() => {
      assertContainerIsolation(valid);
    }).not.toThrow();

    expect(() => {
      assertContainerIsolation({ ...valid, user: WORKER_UID_GID });
    }).toThrow();
    expect(() => {
      assertContainerIsolation({ ...valid, user: "10002:10001" });
    }).toThrow();

    expect(() => {
      assertContainerIsolation({ ...valid, networkMode: "bridge" });
    }).toThrow();
    expect(() => {
      assertContainerIsolation({ ...valid, user: "root" });
    }).toThrow();
    expect(() => {
      assertContainerIsolation({ ...valid, privileged: true });
    }).toThrow();
    expect(() => {
      assertContainerIsolation({
        ...valid,
        mounts: [
          ...valid.mounts,
          {
            source: "/var/run/docker.sock",
            destination: "/var/run/docker.sock",
            readOnly: false,
          },
        ],
      });
    }).toThrow();
    expect(() => {
      assertContainerIsolation({
        ...valid,
        mounts: valid.mounts.map((mount) => {
          return mount.destination === "/opt/m2/workspace"
            ? { ...mount, readOnly: false }
            : mount;
        }),
      });
    }).toThrow();

    // harbor-main allows default verifier user without capDrop ALL, but still rejects added caps.
    const validHarborMain: ContainerInspection = {
      ...valid,
      user: "",
      capDrop: [],
      capAdd: [],
      mounts: valid.mounts.filter((mount) => {
        return mount.destination !== "/run/m2/relay";
      }),
    };
    expect(() => {
      assertContainerIsolation(validHarborMain, undefined, {
        profile: "harbor-main",
      });
    }).not.toThrow();
    expect(() => {
      assertContainerIsolation(
        { ...validHarborMain, capAdd: ["SYS_ADMIN"] },
        undefined,
        { profile: "harbor-main" },
      );
    }).toThrow(/capabilities/i);

    // Controlled host tool PATH includes active node dir + standard host dirs, never /opt/m2/bin.
    const hostPath = buildDefaultHostToolPath();
    const pathDirs = hostPath.split(":");
    expect(pathDirs).toContain(dirname(process.execPath));
    expect(pathDirs).toContain("/opt/homebrew/bin");
    expect(pathDirs).toContain("/usr/local/bin");
    expect(pathDirs).toContain("/usr/bin");
    expect(pathDirs).toContain("/bin");
    expect(pathDirs).not.toContain("/opt/m2/bin");

    // resolveDockerHost honors explicit > env.DOCKER_HOST > context inspect and rejects invalid URIs.
    expect(
      await resolveDockerHost({
        explicit: "unix:///tmp/explicit.sock",
        env: { DOCKER_HOST: "unix:///tmp/env.sock" },
        inspectContextHost: async () => {
          return "unix:///tmp/ctx.sock";
        },
      }),
    ).toBe("unix:///tmp/explicit.sock");
    expect(
      await resolveDockerHost({
        env: { DOCKER_HOST: "unix:///tmp/env.sock" },
        inspectContextHost: async () => {
          return "unix:///tmp/ctx.sock";
        },
      }),
    ).toBe("unix:///tmp/env.sock");
    expect(
      await resolveDockerHost({
        env: {},
        inspectContextHost: async () => {
          return "unix:///Users/example/.colima/default/docker.sock";
        },
      }),
    ).toBe("unix:///Users/example/.colima/default/docker.sock");
    expect(
      await resolveDockerHost({
        env: {},
        inspectContextHost: async () => {
          return undefined;
        },
      }),
    ).toBeUndefined();
    await expect(
      resolveDockerHost({ explicit: "not-a-valid-docker-host" }),
    ).rejects.toThrow(/DOCKER_HOST/);
  });

  it("resolves and links only docker-compose plugin into isolated HOME and resolves UV_PYTHON_INSTALL_DIR", async () => {
    const pluginRoot = await realpath(
      await mkdtemp(join(tempRoot, "docker-plugin-")),
    );
    const fakeRealBin = join(pluginRoot, "real-docker-compose");
    await writeFile(fakeRealBin, "#!/bin/sh\necho compose\n", { mode: 0o755 });
    await chmod(fakeRealBin, 0o755);
    const fakePluginLink = join(pluginRoot, "docker-compose-link");
    await symlink(fakeRealBin, fakePluginLink);

    // 1. Parse compose plugin path and ignore invalid/null JSON payloads.
    expect(
      parseDockerComposePluginPathJson(
        JSON.stringify([
          { Name: "buildx", Path: "/tmp/docker-buildx" },
          { Name: "compose", Path: fakePluginLink },
        ]),
      ),
    ).toBe(fakePluginLink);
    expect(
      parseDockerComposePluginPathJson(
        JSON.stringify([{ Name: "buildx", Path: "/tmp/docker-buildx" }]),
      ),
    ).toBeUndefined();
    expect(parseDockerComposePluginPathJson("null")).toBeUndefined();
    expect(parseDockerComposePluginPathJson("{corrupt")).toBeUndefined();

    // 2. Canonicalize explicit & inspected symlink plugin paths via realpath.
    expect(
      await resolveDockerComposePluginPath({
        explicit: fakePluginLink,
        inspectPluginsJson: async () => {
          return JSON.stringify([{ Name: "compose", Path: "/should/not/use" }]);
        },
      }),
    ).toBe(fakeRealBin);
    expect(
      await resolveDockerComposePluginPath({
        inspectPluginsJson: async () => {
          return JSON.stringify([
            { Name: "buildx", Path: "/tmp/docker-buildx" },
            { Name: "compose", Path: fakePluginLink },
          ]);
        },
      }),
    ).toBe(fakeRealBin);
    expect(
      await resolveDockerComposePluginPath({
        inspectPluginsJson: async () => {
          return JSON.stringify([
            { Name: "compose", Path: join(pluginRoot, "missing-compose") },
          ]);
        },
      }),
    ).toBeUndefined();
    expect(
      await resolveDockerComposePluginPath({
        inspectPluginsJson: async () => {
          return undefined;
        },
      }),
    ).toBeUndefined();
    await expect(
      resolveDockerComposePluginPath({
        explicit: join(pluginRoot, "does-not-exist"),
      }),
    ).rejects.toThrow(/dockerComposePluginPath/);
    await expect(
      resolveDockerComposePluginPath({ explicit: pluginRoot }),
    ).rejects.toThrow(/dockerComposePluginPath/);
    await expect(
      resolveDockerComposePluginPath({ explicit: "relative/docker-compose" }),
    ).rejects.toThrow(/dockerComposePluginPath/);

    // 3. Create 0700 .docker/cli-plugins and link ONLY docker-compose.
    const emptyHome = await realpath(
      await mkdtemp(join(tempRoot, "isolated-home-")),
    );
    const createdLink = await linkDockerComposePlugin(
      emptyHome,
      fakePluginLink,
    );
    expect(createdLink).toBe(
      join(emptyHome, ".docker", "cli-plugins", "docker-compose"),
    );
    const dockerDirStat = await lstat(join(emptyHome, ".docker"));
    const pluginsDirStat = await lstat(
      join(emptyHome, ".docker", "cli-plugins"),
    );
    const linkStat = await lstat(createdLink);
    expect(dockerDirStat.mode & 0o777).toBe(0o700);
    expect(pluginsDirStat.mode & 0o777).toBe(0o700);
    expect(linkStat.isSymbolicLink()).toBe(true);
    expect(await readlink(createdLink)).toBe(fakeRealBin);
    expect(await readdir(join(emptyHome, ".docker"))).toEqual(["cli-plugins"]);
    expect(await readdir(join(emptyHome, ".docker", "cli-plugins"))).toEqual([
      "docker-compose",
    ]);
    await expect(
      lstat(join(emptyHome, ".docker", "config.json")),
    ).rejects.toThrow();

    // Symlinked emptyHome must be rejected.
    const linkedHome = join(pluginRoot, "linked-home");
    await symlink(emptyHome, linkedHome);
    await expect(
      linkDockerComposePlugin(linkedHome, fakeRealBin),
    ).rejects.toThrow(/emptyHome/);

    // 4. Honor explicit > env.UV_PYTHON_INSTALL_DIR > uv python dir.
    expect(
      await resolveUvPythonInstallDir({
        explicit: "/opt/explicit/uv/python",
        env: { UV_PYTHON_INSTALL_DIR: "/opt/env/uv/python" },
        inspectUvPythonDir: async () => {
          return "/opt/cmd/uv/python";
        },
      }),
    ).toBe("/opt/explicit/uv/python");
    expect(
      await resolveUvPythonInstallDir({
        env: { UV_PYTHON_INSTALL_DIR: "/opt/env/uv/python" },
        inspectUvPythonDir: async () => {
          return "/opt/cmd/uv/python";
        },
      }),
    ).toBe("/opt/env/uv/python");
    expect(
      await resolveUvPythonInstallDir({
        env: {},
        inspectUvPythonDir: async () => {
          return "  /Users/example/.local/share/uv/python\n";
        },
      }),
    ).toBe("/Users/example/.local/share/uv/python");
    expect(
      await resolveUvPythonInstallDir({
        env: {},
        inspectUvPythonDir: async () => {
          return undefined;
        },
      }),
    ).toBeUndefined();
    await expect(
      resolveUvPythonInstallDir({ explicit: "relative/uv/python" }),
    ).rejects.toThrow(/UV_PYTHON_INSTALL_DIR/);
    await expect(
      resolveUvPythonInstallDir({ explicit: "/tmp/../etc/uv" }),
    ).rejects.toThrow(/UV_PYTHON_INSTALL_DIR/);
    await expect(
      resolveUvPythonInstallDir({
        env: { UV_PYTHON_INSTALL_DIR: "relative/env/python" },
      }),
    ).rejects.toThrow(/UV_PYTHON_INSTALL_DIR/);
  });

  it("excludes preflight and model warm-up duration from agent wall-time budget", async () => {
    const slots = buildSchedule(COMMON_ID, { root: REPO_ROOT });
    const slot = slots[0]!;
    const fake = _createFakeClock(1_000_000_000n);
    const lockPath = join(tempRoot, "machine-preflight-budget.lock");
    const upstream = await _startControllableUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          'data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":4}}\n\ndata: [DONE]\n\n',
        );
      });
    });

    let loaded = false;
    const pinnedModelDigest =
      "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0";
    const slowWarmClient: OllamaResidencyClient = {
      listTags: async () => {
        fake.advanceMs(5_000);
        return [
          { name: "inkling-2-mini-128k:latest", digest: pinnedModelDigest },
        ];
      },
      listRunning: async () => {
        return loaded
          ? [
              {
                name: "inkling-2-mini-128k:latest",
                digest: pinnedModelDigest,
                contextLength: 131072,
              },
            ]
          : [];
      },
      warmModel: async () => {
        fake.advanceMs(40_000);
        loaded = true;
      },
    };

    const driver: SupervisorDockerDriver = {
      inspectContainer: async () => {
        fake.advanceMs(2_000);
        return _validContainerInspection();
      },
      verifyWorkerCgroup: async () => {
        fake.advanceMs(3_000);
      },
      execInWorkerCgroup: ({ relayUrl, onStdoutLine }) => {
        const exitPromise = fetch(`${relayUrl!.origin}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: _syntheticChatBody(),
        }).then(async (r) => {
          await r.text();
          onStdoutLine(JSON.stringify({ type: "agent_start" }));
          onStdoutLine(JSON.stringify({ type: "turn_start" }));
          onStdoutLine(
            JSON.stringify({
              type: "message_end",
              message: {
                role: "assistant",
                timestamp: 700,
                stopReason: "stop",
                content: [],
                usage: {
                  input: 15,
                  cacheRead: 0,
                  cacheWrite: 0,
                  output: 4,
                  totalTokens: 19,
                },
              },
            }),
          );
          onStdoutLine(
            JSON.stringify({
              type: "agent_end",
              messages: [{ role: "assistant" }],
              willRetry: false,
            }),
          );
          fake.advanceMs(10_000);
          return { exitCode: 0, signal: null };
        });
        return { exitPromise };
      },
      freezeWorkerCgroup: async () => {},
      killWorkerCgroup: async () => {
        return { confirmed: true };
      },
      unfreezeWorkerCgroup: async () => {},
    };

    const lock = await acquireMachineLock({ lockPath, runId: "run-warm01" });
    try {
      const harborEntryNs = fake.clock.nowNs();
      fake.advanceMs(2_500);
      const result = await runSlot({
        slot,
        containerId: "container-warm-budget",
        input: Buffer.from("Reply with OK.", "utf8"),
        startNs: harborEntryNs,
        upstream: upstream.url,
        driver,
        clock: fake.clock,
        campaignLock: lock,
        ollamaClient: slowWarmClient,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });
      expect(result.elapsedMs).toBe(12_500);
      expect(result.execution.supervisorTimeout).toBe(false);
      expect(result.execution.coverage).toBe("complete");

      loaded = false;
      let finishStalled: (() => void) | undefined;
      const stalledDriver: SupervisorDockerDriver = {
        ...driver,
        execInWorkerCgroup: ({ relayUrl, onStdoutLine }) => {
          onStdoutLine(JSON.stringify({ type: "agent_start" }));
          onStdoutLine(JSON.stringify({ type: "turn_start" }));
          void fetch(`${relayUrl!.origin}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: _syntheticChatBody(),
          }).catch(() => {});
          return {
            exitPromise: new Promise((resolvePromise) => {
              finishStalled = () => {
                resolvePromise({ exitCode: null, signal: "SIGKILL" });
              };
            }),
          };
        },
        killWorkerCgroup: async () => {
          finishStalled?.();
          return { confirmed: true };
        },
      };
      const harborEntry2Ns = fake.clock.nowNs();
      fake.advanceMs(2_500);
      const stalledPromise = runSlot({
        slot,
        containerId: "container-warm-timeout",
        input: Buffer.from("Reply with OK.", "utf8"),
        startNs: harborEntry2Ns,
        upstream: upstream.url,
        driver: stalledDriver,
        clock: fake.clock,
        campaignLock: lock,
        ollamaClient: slowWarmClient,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });
      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, 25);
      });
      fake.advanceMs(297_500);
      const stalledResult = await stalledPromise;
      expect(stalledResult.elapsedMs).toBe(300_000);
      expect(stalledResult.execution.supervisorTimeout).toBe(true);
    } finally {
      await lock.release();
      await upstream.close();
    }
  });

  it("places Docker bind-mount temp dirs under ~/.cache on darwin and tmpdir on linux, rejecting symlinks", async () => {
    expect(
      resolveDockerMountTempRoot({
        platform: "darwin",
        home: "/Users/example",
        osTmpDir: "/var/folders/xx/yy/T",
      }),
    ).toBe("/Users/example/.cache/avandar-magpie-docker-tmp");
    expect(
      resolveDockerMountTempRoot({
        platform: "linux",
        home: "/home/example",
        osTmpDir: "/tmp",
      }),
    ).toBe("/tmp");
    if (process.platform === "darwin") {
      const savedHome = process.env["HOME"];
      process.env["HOME"] = "/tmp/sterile-empty-home";
      try {
        const resolved = resolveDockerMountTempRoot();
        expect(resolved.startsWith("/tmp/sterile-empty-home")).toBe(false);
        expect(resolved).toMatch(
          /^\/Users\/[^/]+\/\.cache\/avandar-magpie-docker-tmp$/,
        );
      } finally {
        if (savedHome === undefined) {
          delete process.env["HOME"];
        } else {
          process.env["HOME"] = savedHome;
        }
      }
    }

    const fakeBase = join(tempRoot, "docker-mount-base");
    const created = await createDockerMountTempDir("magpie-test-", {
      baseDir: fakeBase,
    });
    try {
      const baseStat = await lstat(fakeBase);
      const dirStat = await lstat(created);
      expect(baseStat.mode & 0o777).toBe(0o700);
      expect(dirStat.isDirectory()).toBe(true);
      expect(dirStat.isSymbolicLink()).toBe(false);
      expect(dirStat.mode & 0o777).toBe(0o755);
      expect(created).toBe(await realpath(created));
    } finally {
      await rm(created, { recursive: true, force: true });
    }

    const linkedBase = join(tempRoot, "docker-mount-linked-base");
    await symlink(fakeBase, linkedBase);
    await expect(
      createDockerMountTempDir("magpie-test-", { baseDir: linkedBase }),
    ).rejects.toThrow(/symlink|directory/i);
  });

  it("allows Colima staged runtime and Harbor log mounts under /Users while rejecting home roots, dotfiles, and extra destinations", () => {
    const base = _validContainerInspection();
    const colimaHarbor: ContainerInspection = {
      ...base,
      user: "",
      capDrop: [],
      capAdd: [],
      mounts: [
        {
          source: "/Users/example/.cache/avandar-magpie-docker-tmp/ws",
          destination: "/opt/m2/workspace",
          readOnly: true,
        },
        {
          source: "/Users/example/.local/state/aiviary/m2/inputs/runtime/bin",
          destination: "/opt/m2/bin",
          readOnly: true,
        },
        {
          source: "/Users/example/.cache/avandar-magpie-docker-tmp/jobs/agent",
          destination: "/logs/agent",
          readOnly: false,
        },
        {
          source:
            "/Users/example/.cache/avandar-magpie-docker-tmp/jobs/verifier",
          destination: "/logs/verifier",
          readOnly: false,
        },
        {
          source:
            "/Users/example/.cache/avandar-magpie-docker-tmp/jobs/artifacts",
          destination: "/logs/artifacts",
          readOnly: false,
        },
      ],
    };
    expect(() => {
      assertContainerIsolation(colimaHarbor, undefined, {
        profile: "harbor-main",
      });
    }).not.toThrow();

    // Reject personal home root, personal dotdirs/bird homes, git repos, and unallowlisted destinations.
    const badSources = [
      "/Users/example",
      "/Users/example/",
      "/home/example",
      "/Users/example/.ssh",
      "/Users/example/.magpie/sessions",
      "/Users/example/.pi/agent",
      "/Users/example/src/repo/.git",
      "/Users/example/tasks/solution",
    ];
    for (const source of badSources) {
      expect(() => {
        assertContainerIsolation(
          {
            ...colimaHarbor,
            mounts: [
              { ...colimaHarbor.mounts[0]!, source },
              ...colimaHarbor.mounts.slice(1),
            ],
          },
          undefined,
          { profile: "harbor-main" },
        );
      }, `expected rejection for source ${source}`).toThrow();
    }

    // Reject unallowlisted destinations (e.g. /tests on harbor-main, /logs/agent on inner).
    expect(() => {
      assertContainerIsolation(
        {
          ...colimaHarbor,
          mounts: [
            ...colimaHarbor.mounts,
            {
              source: "/Users/example/.cache/avandar-magpie-docker-tmp/extra",
              destination: "/tests",
              readOnly: true,
            },
          ],
        },
        undefined,
        { profile: "harbor-main" },
      );
    }).toThrow();
    expect(() => {
      assertContainerIsolation({
        ...base,
        mounts: [
          ...base.mounts,
          {
            source: "/var/lib/m2/logs",
            destination: "/logs/agent",
            readOnly: false,
          },
        ],
      });
    }).toThrow();
  });

  it("builds validated Colima host-side cgroup v2 commands for verify, attach, freeze, kill, and unfreeze", () => {
    const fullId = "a".repeat(64);
    expect(resolveCgroupBackend({ dockerContext: "colima" })).toBe(
      "colima-host",
    );
    expect(resolveCgroupBackend({ dockerContext: "colima-custom" })).toBe(
      "colima-host",
    );
    expect(resolveCgroupBackend({ dockerContext: "default" })).toBe(
      "in-container",
    );

    const verifyCmd = buildColimaCgroupCommand({
      op: "verify",
      fullContainerId: fullId,
      cgroupName: "magpie-worker",
    });
    expect(verifyCmd.argv).toEqual([
      "ssh",
      "--",
      "sudo",
      "sh",
      "-s",
      "--",
      fullId,
      "magpie-worker",
    ]);
    expect(verifyCmd.script).toContain("cgroup.freeze");
    expect(verifyCmd.script).toContain("cgroup.kill");

    const attachCmd = buildColimaCgroupCommand({
      op: "attach",
      fullContainerId: fullId,
      cgroupName: "magpie-worker",
      containerPid: "42",
      dockerContext: "colima-gpu",
    });
    expect(attachCmd.argv.slice(0, 4)).toEqual([
      "ssh",
      "--profile",
      "gpu",
      "--",
    ]);
    expect(attachCmd.argv.at(-1)).toBe("42");
    expect(attachCmd.script).toContain("NSpid:");
    expect(attachCmd.script).toContain("10001");

    const freezeCmd = buildColimaCgroupCommand({
      op: "freeze",
      fullContainerId: fullId,
      cgroupName: "magpie-worker",
    });
    expect(freezeCmd.script).toContain("frozen 1");

    const unfreezeCmd = buildColimaCgroupCommand({
      op: "unfreeze",
      fullContainerId: fullId,
      cgroupName: "magpie-worker",
    });
    expect(unfreezeCmd.script).toContain("cgroup.procs");

    expect(() => {
      buildColimaCgroupCommand({
        op: "verify",
        fullContainerId: "short-id",
        cgroupName: "magpie-worker",
      });
    }).toThrow(/container/i);
    expect(() => {
      buildColimaCgroupCommand({
        op: "attach",
        fullContainerId: fullId,
        cgroupName: "magpie-worker",
        containerPid: "42;rm -rf /",
      });
    }).toThrow(/PID/i);
  });

  it("clears inherited container environment variables with env -i before starting the wrapper", async () => {
    const workerArgv = buildWorkerExecArgv({
      containerId: "container-env-clean",
      cwd: "/app",
      env: {
        PATH: "/opt/m2/bin:/usr/bin:/bin",
        TZ: "UTC",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        TERM: "dumb",
        NO_COLOR: "1",
        HOME: "/nonexistent",
        MAGPIE_LEGACY_HOME: "/run/m2/home",
      },
      gateFifoPath: "/tmp/magpie-gates/gate-clean",
      argv: [
        "/opt/m2/bin/node",
        "/opt/m2/workspace/birds/magpie-legacy/src/main.ts",
        "--mode",
        "json",
        "--print",
      ],
    });

    // Must NOT rely on docker exec -e overrides over an inherited container env.
    expect(workerArgv).not.toContain("-e");
    const containerIdx = workerArgv.indexOf("container-env-clean");
    expect(containerIdx).toBeGreaterThan(-1);
    const inContainerArgv = workerArgv.slice(containerIdx + 1);
    // Outer gate starts under empty env -i, and inner exec hands off through env -i.
    expect(inContainerArgv.slice(0, 4)).toEqual([
      "/usr/bin/env",
      "-i",
      "PATH=/usr/bin:/bin",
      "/bin/sh",
    ]);
    expect(inContainerArgv[4]).toBe("-c");
    expect(inContainerArgv[5]).toContain('exec /usr/bin/env -i "$@"');
    expect(inContainerArgv[7]).toBe("/tmp/magpie-gates/gate-clean");
    expect(inContainerArgv).toContain("MAGPIE_LEGACY_HOME=/run/m2/home");
    expect(inContainerArgv).toContain("HOME=/nonexistent");
    const nodeIdx = inContainerArgv.indexOf("/opt/m2/bin/node");
    expect(nodeIdx).toBeGreaterThan(
      inContainerArgv.indexOf("HOME=/nonexistent"),
    );
    expect(inContainerArgv.slice(nodeIdx)).toEqual([
      "/opt/m2/bin/node",
      "/opt/m2/workspace/birds/magpie-legacy/src/main.ts",
      "--mode",
      "json",
      "--print",
    ]);

    // Reject invalid env keys, NUL values, empty argv, or non-absolute/assignment argv[0].
    expect(() => {
      buildWorkerExecArgv({
        containerId: "container-env-clean",
        cwd: "/app",
        env: { "-i": "bad" },
        gateFifoPath: "/tmp/magpie-gates/gate-clean",
        argv: ["/opt/m2/bin/node"],
      });
    }).toThrow(/env/i);
    expect(() => {
      buildWorkerExecArgv({
        containerId: "container-env-clean",
        cwd: "/app",
        env: { TZ: "UTC\0bad" },
        gateFifoPath: "/tmp/magpie-gates/gate-clean",
        argv: ["/opt/m2/bin/node"],
      });
    }).toThrow(/env/i);
    expect(() => {
      buildWorkerExecArgv({
        containerId: "container-env-clean",
        cwd: "/app",
        env: { TZ: "UTC" },
        gateFifoPath: "/tmp/magpie-gates/gate-clean",
        argv: ["node", "script.ts"],
      });
    }).toThrow(/absolute/i);
    expect(() => {
      buildWorkerExecArgv({
        containerId: "container-env-clean",
        cwd: "/app",
        env: { TZ: "UTC" },
        gateFifoPath: "/tmp/magpie-gates/gate-clean",
        argv: ["/tmp/FOO=BAR"],
      });
    }).toThrow(/executable/i);

    // Execute the exact in-container env -i gate locally under a poisoned parent env
    // and assert inherited image variables (PYTHON_VERSION, PYTHON_SHA256, PYTHONPATH) vanish.
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileP = promisify(execFile);
    const gateFile = join(tempRoot, "gate-env-probe.txt");
    await writeFile(gateFile, "go\n", { mode: 0o600 });
    const sterileEnv = {
      PATH: "/opt/m2/bin:/usr/bin:/bin",
      TZ: "UTC",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      TERM: "dumb",
      NO_COLOR: "1",
      HOME: "/nonexistent",
      MAGPIE_LEGACY_HOME: "/run/m2/home",
    };
    const probeArgv = buildWorkerExecArgv({
      containerId: "container-env-clean",
      cwd: "/app",
      env: sterileEnv,
      gateFifoPath: gateFile,
      argv: [
        process.execPath,
        "-e",
        "process.stdout.write(JSON.stringify(process.env))",
      ],
    });
    const containerPos = probeArgv.indexOf("container-env-clean");
    const cmd = probeArgv[containerPos + 1]!;
    const cmdArgs = probeArgv.slice(containerPos + 2);
    const { stdout } = await execFileP(cmd, cmdArgs, {
      env: {
        PATH: "/usr/bin:/bin",
        PYTHON_VERSION: "3.11.18",
        PYTHON_SHA256:
          "9120e0a653868f6e3698d36cdd99e5a58903ec9469e448f21d98f7b16d8fa290",
        PYTHONPATH: "/app:",
        GPG_KEY: "A035C8C1",
        HOSTNAME: "leaked-host",
        MAGPIE_WORKER_UID_GID: "10001:10001",
      },
    });
    const observedEnv = JSON.parse(stdout) as Record<string, string>;
    if (process.platform === "darwin") {
      delete observedEnv["__CF_USER_TEXT_ENCODING"];
    }
    expect(observedEnv).toEqual(sterileEnv);
    expect(observedEnv["PYTHON_VERSION"]).toBeUndefined();
    expect(observedEnv["PYTHON_SHA256"]).toBeUndefined();
    expect(observedEnv["PYTHONPATH"]).toBeUndefined();
    expect(observedEnv["HOSTNAME"]).toBeUndefined();
    expect(observedEnv["PWD"]).toBeUndefined();
    expect(observedEnv["MAGPIE_WORKER_UID_GID"]).toBeUndefined();
  });

  it("builds non-recursive /app provisioning and disposable UID-10001 write-and-remove preflight commands", () => {
    const provisionArgs = buildWorkerAppProvisionArgs();
    const provisionJoined = provisionArgs.join(" ");
    expect(provisionJoined).toContain("chown 10001:10001");
    expect(provisionJoined).toContain("chmod 0755");
    expect(provisionJoined).toContain('test -d "$1"');
    expect(provisionJoined).toContain('test ! -L "$1"');
    expect(provisionJoined).not.toContain("-R");
    expect(provisionArgs.at(-1)).toBe("/app");

    const preflightArgv = buildWorkerAppWritePreflightArgv(
      "ctr-preflight-1",
      ".magpie-preflight-0123456789abcdef",
    );
    expect(preflightArgv.slice(0, 7)).toEqual([
      "exec",
      "-u",
      WORKER_UID_GID,
      "-w",
      "/app",
      "ctr-preflight-1",
      "/usr/bin/env",
    ]);
    expect(preflightArgv).toContain("-i");
    expect(preflightArgv.join(" ")).toContain("set -C");
    expect(preflightArgv.join(" ")).toContain('rm -f "/app/$probe"');
    expect(preflightArgv.at(-1)).toBe(".magpie-preflight-0123456789abcdef");

    expect(() => {
      buildWorkerAppWritePreflightArgv("ctr-preflight-1", "../escape");
    }).toThrow(/probe/i);
    expect(() => {
      buildWorkerAppWritePreflightArgv("bad;ctr", ".magpie-preflight-abc");
    }).toThrow(/container/i);
  });

  it("rejects same-name Ollama digest drift and active context drift before dispatch and after rewarm (I3)", async () => {
    const slots = buildSchedule(COMMON_ID, { root: REPO_ROOT });
    const slot = slots[0]!;
    const pinnedDigest =
      "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0";
    const driftedDigest = `sha256:${"e".repeat(64)}`;
    let tagsPayload: Record<string, unknown> = {
      models: [{ name: "inkling-2-mini-128k:latest", digest: pinnedDigest }],
    };
    let psPayload: Record<string, unknown> = {
      models: [
        {
          name: "inkling-2-mini-128k:latest",
          digest: pinnedDigest,
          context_length: 131072,
        },
      ],
    };
    let onWarm: (() => void) | undefined;
    const fakeOllamaServer = await _startControllableUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/api/tags") {
          res.end(JSON.stringify(tagsPayload));
          return;
        }
        if (req.url === "/api/ps") {
          res.end(JSON.stringify(psPayload));
          return;
        }
        onWarm?.();
        res.end(JSON.stringify({ id: "warm", choices: [] }));
      });
    });

    let execCalls = 0;
    const noopDriver: SupervisorDockerDriver = {
      inspectContainer: async () => {
        return _validContainerInspection();
      },
      verifyWorkerCgroup: async () => {},
      execInWorkerCgroup: () => {
        execCalls += 1;
        return { exitPromise: Promise.resolve({ exitCode: 0, signal: null }) };
      },
      freezeWorkerCgroup: async () => {},
      killWorkerCgroup: async () => {
        return { confirmed: true };
      },
      unfreezeWorkerCgroup: async () => {},
    };
    const lockPath = join(tempRoot, "machine-i3-drift.lock");
    try {
      // 1. Same-name tag with drifted digest in /api/tags must reject before worker exec.
      tagsPayload = {
        models: [{ name: "inkling-2-mini-128k:latest", digest: driftedDigest }],
      };
      await expect(
        runSlot({
          slot,
          containerId: "ctr-i3-tag-drift",
          input: Buffer.from("Reply OK.", "utf8"),
          startNs: process.hrtime.bigint(),
          upstream: fakeOllamaServer.url,
          driver: noopDriver,
          lockPath,
          skipBaselineVerify: true,
        }),
      ).rejects.toThrow(/digest/i);
      expect(execCalls).toBe(0);

      // 2. Installed digest matches, but loaded /api/ps has wrong active context (32768 vs 131072).
      tagsPayload = {
        models: [{ name: "inkling-2-mini-128k:latest", digest: pinnedDigest }],
      };
      psPayload = {
        models: [
          {
            name: "inkling-2-mini-128k:latest",
            digest: pinnedDigest,
            context_length: 32768,
          },
        ],
      };
      await expect(
        runSlot({
          slot,
          containerId: "ctr-i3-ctx-drift",
          input: Buffer.from("Reply OK.", "utf8"),
          startNs: process.hrtime.bigint(),
          upstream: fakeOllamaServer.url,
          driver: noopDriver,
          lockPath,
          skipBaselineVerify: true,
        }),
      ).rejects.toThrow(/context/i);
      expect(execCalls).toBe(0);

      // 3. Cold model rewarmed into wrong context or wrong loaded digest must reject before exec.
      psPayload = { models: [] };
      onWarm = () => {
        psPayload = {
          models: [
            {
              name: "inkling-2-mini-128k:latest",
              digest: driftedDigest,
              context_length: 131072,
            },
          ],
        };
      };
      await expect(
        runSlot({
          slot,
          containerId: "ctr-i3-rewarm-drift",
          input: Buffer.from("Reply OK.", "utf8"),
          startNs: process.hrtime.bigint(),
          upstream: fakeOllamaServer.url,
          driver: noopDriver,
          lockPath,
          skipBaselineVerify: true,
        }),
      ).rejects.toThrow(/digest/i);
      expect(execCalls).toBe(0);

      // 4. Cold model rewarmed into wrong active context (65536) must also reject before exec.
      psPayload = { models: [] };
      onWarm = () => {
        psPayload = {
          models: [
            {
              name: "inkling-2-mini-128k:latest",
              digest: pinnedDigest,
              context_length: 65536,
            },
          ],
        };
      };
      await expect(
        runSlot({
          slot,
          containerId: "ctr-i3-rewarm-ctx",
          input: Buffer.from("Reply OK.", "utf8"),
          startNs: process.hrtime.bigint(),
          upstream: fakeOllamaServer.url,
          driver: noopDriver,
          lockPath,
          skipBaselineVerify: true,
        }),
      ).rejects.toThrow(/context/i);
      expect(execCalls).toBe(0);
    } finally {
      await fakeOllamaServer.close();
    }
  });

  it("never clamps an overdue exit with a delayed timer to in-budget and rejects already-expired dispatches without launching worker (I10)", async () => {
    const slots = buildSchedule(COMMON_ID, { root: REPO_ROOT });
    const slot = slots[0]!;
    const budgetMs = slot.agentSeconds * 1000;
    const residency = _makeFakeResidencyClient(true);
    const lockPath = join(tempRoot, "machine-i10-deadline.lock");
    const upstream = await _startControllableUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\ndata: [DONE]\n\n',
        );
      });
    });

    // Fake clock whose timer NEVER fires automatically on manual clock jump (simulating delayed event loop timer).
    let nowNs = 10_000_000_000n;
    const delayedClock: MonotonicClock = {
      nowNs: () => {
        return nowNs;
      },
      setTimer: () => {
        return { cancel: () => {} };
      },
    };

    try {
      // 1. Overdue exit observed 250 ms past deadline before timer callback fires.
      const overdueDriver: SupervisorDockerDriver = {
        inspectContainer: async () => {
          return _validContainerInspection();
        },
        verifyWorkerCgroup: async () => {},
        execInWorkerCgroup: ({ relayUrl, onStdoutLine }) => {
          const exitPromise = fetch(`${relayUrl!.origin}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: _syntheticChatBody(),
          }).then(async (r) => {
            await r.text();
            onStdoutLine(JSON.stringify({ type: "agent_start" }));
            onStdoutLine(JSON.stringify({ type: "turn_start" }));
            onStdoutLine(
              JSON.stringify({
                type: "message_end",
                message: {
                  role: "assistant",
                  timestamp: 8001,
                  stopReason: "stop",
                  content: [],
                  usage: {
                    input: 12,
                    cacheRead: 0,
                    cacheWrite: 0,
                    output: 4,
                  },
                },
              }),
            );
            onStdoutLine(
              JSON.stringify({
                type: "agent_end",
                messages: [{ role: "assistant" }],
                willRetry: false,
              }),
            );
            // Advance clock 250ms PAST deadline without firing the delayed timer!
            nowNs += BigInt(budgetMs + 250) * 1_000_000n;
            return { exitCode: 0, signal: null };
          });
          return { exitPromise };
        },
        freezeWorkerCgroup: async () => {},
        killWorkerCgroup: async () => {
          return { confirmed: true };
        },
        unfreezeWorkerCgroup: async () => {},
      };
      const overdueResult = await runSlot({
        slot,
        containerId: "ctr-i10-overdue",
        input: Buffer.from("Reply OK.", "utf8"),
        startNs: nowNs,
        upstream: upstream.url,
        driver: overdueDriver,
        clock: delayedClock,
        lockPath,
        ollamaClient: residency.client,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });
      expect(overdueResult.execution.supervisorTimeout).toBe(true);
      expect(overdueResult.execution.terminalReason).toBe("supervisor_timeout");
      expect(overdueResult.elapsedMs).toBeGreaterThan(budgetMs);
      expect(overdueResult.elapsedMs).toBe(budgetMs + 250);

      // 2. Already-expired dispatch (startNs already past budget before entry) must NOT spawn worker.
      let expiredExecCalls = 0;
      const expiredDriver: SupervisorDockerDriver = {
        ...overdueDriver,
        execInWorkerCgroup: () => {
          expiredExecCalls += 1;
          return {
            exitPromise: Promise.resolve({ exitCode: 0, signal: null }),
          };
        },
      };
      const expiredStartNs = nowNs;
      nowNs += BigInt(budgetMs + 500) * 1_000_000n;
      const expiredResult = await runSlot({
        slot,
        containerId: "ctr-i10-expired",
        input: Buffer.from("Reply OK.", "utf8"),
        startNs: expiredStartNs,
        upstream: upstream.url,
        driver: expiredDriver,
        clock: delayedClock,
        lockPath,
        ollamaClient: residency.client,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });
      expect(expiredExecCalls).toBe(0);
      expect(expiredResult.execution.supervisorTimeout).toBe(true);
      expect(expiredResult.elapsedMs).toBeGreaterThan(budgetMs);
      expect(expiredResult.stopConfirmed).toBe(true);
    } finally {
      await upstream.close();
    }
  });

  it("unifies worker FIFO setup, spawn, cgroup attach, gate open, and cancellation across preflight, FIFO creation, and attachment (I8)", async () => {
    const { PassThrough } = await import("node:stream");

    // 1. Cancellation during FIFO creation prevents worker spawn and gate open, unlinks FIFO, and joins before settling.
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
    const fifoHandle = startGatedWorkerLifecycle(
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
    let fifoCancelSettled = false;
    const fifoCancelPromise = fifoHandle.cancelLaunch!().then(() => {
      fifoCancelSettled = true;
    });
    await new Promise((r) => {
      setTimeout(r, 10);
    });
    // Cancel must NOT settle before in-flight FIFO setup finishes.
    expect(fifoCancelSettled).toBe(false);
    releaseFifo();
    await fifoCancelPromise;
    expect(fifoCancelSettled).toBe(true);
    const fifoExit = await fifoHandle.exitPromise;
    expect(fifoExit).toEqual({ exitCode: null, signal: "SIGKILL" });
    expect(fifoSpawned).toBe(false);
    expect(fifoGateOpened).toBe(false);
    expect(fifoUnlinked).toBe(true);

    // 2. Cancellation during cgroup attachment prevents opening gate, kills worker PID, unlinks FIFO, and joins attachment before settling.
    let attachStarted!: () => void;
    const attachStartedPromise = new Promise<void>((resolvePromise) => {
      attachStarted = resolvePromise;
    });
    let releaseAttach!: () => void;
    const attachGate = new Promise<void>((resolvePromise) => {
      releaseAttach = resolvePromise;
    });
    let attachGateOpened = false;
    let killedWorkerPid = "";
    let attachFifoUnlinked = false;
    const attachEvents: string[] = [];
    const stderrStream = new PassThrough();
    const stdoutStream = new PassThrough();
    const stdinStream = new PassThrough();
    let closeCb:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | undefined;
    const fakeChild: GatedWorkerSpawnHandle = {
      stdout: stdoutStream,
      stderr: stderrStream,
      stdin: stdinStream,
      kill: () => {
        attachEvents.push("child-kill");
        closeCb?.(null, "SIGKILL");
      },
      onceError: () => {},
      onceClose: (cb) => {
        closeCb = cb;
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
        attachGateOpened = true;
        attachEvents.push("gate-open");
      },
      killGatedWorkerPid: async (_containerId, pid) => {
        killedWorkerPid = pid;
        attachEvents.push(`kill-pid:${pid}`);
      },
      unlinkGateFifo: async () => {
        attachFifoUnlinked = true;
        attachEvents.push("unlink-fifo");
      },
    };
    const attachHandle = startGatedWorkerLifecycle(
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
    let attachCancelSettled = false;
    const attachCancelPromise = attachHandle.cancelLaunch!().then(() => {
      attachCancelSettled = true;
    });
    await new Promise((r) => {
      setTimeout(r, 10);
    });
    expect(attachCancelSettled).toBe(false);
    releaseAttach();
    await attachCancelPromise;
    expect(attachCancelSettled).toBe(true);
    expect(attachGateOpened).toBe(false);
    expect(killedWorkerPid).toBe("4242");
    expect(attachFifoUnlinked).toBe(true);
    expect(attachEvents).not.toContain("gate-open");
    expect(attachEvents.indexOf("attach-end:4242")).toBeGreaterThan(-1);

    // 3. runSlot abort during preflight prevents execInWorkerCgroup, and stopSlot joins active launch before freezing cgroup.
    const slots = buildSchedule(COMMON_ID, { root: REPO_ROOT });
    const slot = slots[0]!;
    const residency = _makeFakeResidencyClient(true);
    const upstream = await _startControllableUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end("data: [DONE]\n\n");
      });
    });
    try {
      const preflightAbort = new AbortController();
      let preflightExecs = 0;
      const preflightRes = await runSlot({
        slot,
        containerId: "ctr-i8-preflight",
        input: Buffer.from("Reply OK.", "utf8"),
        startNs: process.hrtime.bigint(),
        signal: preflightAbort.signal,
        upstream: upstream.url,
        lockPath: join(tempRoot, "i8-preflight.lock"),
        ollamaClient: residency.client,
        skipBaselineVerify: true,
        driver: {
          inspectContainer: async () => {
            preflightAbort.abort(new Error("cancelled in preflight"));
            return _validContainerInspection();
          },
          verifyWorkerCgroup: async () => {},
          execInWorkerCgroup: () => {
            preflightExecs += 1;
            return {
              exitPromise: Promise.resolve({ exitCode: 0, signal: null }),
            };
          },
          freezeWorkerCgroup: async () => {},
          killWorkerCgroup: async () => {
            return { confirmed: true };
          },
          unfreezeWorkerCgroup: async () => {},
        },
      });
      expect(preflightExecs).toBe(0);
      expect(preflightRes.stopConfirmed).toBe(true);

      // Verify stopSlot joins pending launch continuation BEFORE freezing cgroup!
      const stopOrder: string[] = [];
      let releaseCancelLaunch!: () => void;
      const cancelLaunchGate = new Promise<void>((resolvePromise) => {
        releaseCancelLaunch = resolvePromise;
      });
      let execStarted!: () => void;
      const execStartedPromise = new Promise<void>((resolvePromise) => {
        execStarted = resolvePromise;
      });
      let resolveExit!: (v: { exitCode: null; signal: "SIGKILL" }) => void;
      const joinDriver: SupervisorDockerDriver = {
        inspectContainer: async () => {
          return _validContainerInspection();
        },
        verifyWorkerCgroup: async () => {},
        execInWorkerCgroup: () => {
          execStarted();
          return {
            exitPromise: new Promise((r) => {
              resolveExit = r;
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
      };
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
      await new Promise((r) => {
        setTimeout(r, 15);
      });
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

  it("maps Colima cgroup and docker inspect subprocess failures to typed faults without leaking raw stderr (I18)", async () => {
    const binDir = join(tempRoot, "i18-cgroup-bin");
    const sentinelColima = "SENTINEL_CGROUP_STDERR_SECRET_991";
    const sentinelDocker = "SENTINEL_DOCKER_INSPECT_SECRET_992";
    await mkdir(binDir, { recursive: true, mode: 0o700 });
    const fakeColima = join(binDir, "colima");
    await writeFile(
      fakeColima,
      `#!/bin/sh\necho "${sentinelColima}" >&2\nexit 23\n`,
      { mode: 0o755 },
    );
    await chmod(fakeColima, 0o755);
    const fakeDocker = join(binDir, "docker");
    await writeFile(
      fakeDocker,
      `#!/bin/sh\necho "${sentinelDocker}" >&2\nexit 19\n`,
      { mode: 0o755 },
    );
    await chmod(fakeDocker, 0o755);

    const prevPath = process.env["PATH"];
    process.env["PATH"] = `${binDir}:${prevPath ?? "/usr/bin:/bin"}`;
    try {
      const fullId = "f".repeat(64);
      const freezeCmd = buildColimaCgroupCommand({
        op: "freeze",
        fullContainerId: fullId,
        cgroupName: "magpie-worker",
      });
      let colimaErr: unknown;
      try {
        await execColimaCgroupCommand(freezeCmd);
      } catch (error: unknown) {
        colimaErr = error;
      }
      expect(colimaErr).toBeInstanceOf(Error);
      const colimaMsg =
        colimaErr instanceof Error ? colimaErr.message : String(colimaErr);
      expect(colimaMsg).not.toContain(sentinelColima);
      expect(colimaMsg).toMatch(/stop_unconfirmed|process_error/i);
      expect(colimaMsg).toMatch(/cgroup:colima-freeze/i);
      expect(colimaMsg).toMatch(/retry/i);

      let dockerErr: unknown;
      try {
        await resolveFullContainerId("short-ctr-id");
      } catch (error: unknown) {
        dockerErr = error;
      }
      expect(dockerErr).toBeInstanceOf(Error);
      const dockerMsg =
        dockerErr instanceof Error ? dockerErr.message : String(dockerErr);
      expect(dockerMsg).not.toContain(sentinelDocker);
      expect(dockerMsg).toMatch(/process_error/i);
      expect(dockerMsg).toMatch(/cgroup:container-inspect/i);
      expect(dockerMsg).toMatch(/retry/i);
    } finally {
      if (prevPath === undefined) {
        delete process.env["PATH"];
      } else {
        process.env["PATH"] = prevPath;
      }
    }
  });

  it("R2: bounds and cancels FIFO gate open when reader disappears and surfaces stop_unconfirmed if writer cannot be joined", async () => {
    const { PassThrough } = await import("node:stream");

    // 1. Reader disappears during openGateFifo -> signal aborts immediately, writer stops, waitLaunchSettled confirms cleanly.
    let openStarted!: () => void;
    const openStartedPromise = new Promise<void>((resolvePromise) => {
      openStarted = resolvePromise;
    });
    let observedSignal: AbortSignal | undefined;
    let observedTimeoutMs: number | undefined;
    let unlinkCount = 0;
    const stderrA = new PassThrough();
    let closeChildA:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | undefined;
    const childA: GatedWorkerSpawnHandle = {
      stdout: new PassThrough(),
      stderr: stderrA,
      stdin: new PassThrough(),
      kill: () => {
        closeChildA?.(null, "SIGKILL");
      },
      onceError: () => {},
      onceClose: (cb) => {
        closeChildA = cb;
      },
    };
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
        spawnGatedChild: () => {
          queueMicrotask(() => {
            stderrA.write("__MAGPIE_WORKER_PID__7001\n");
          });
          return childA;
        },
        attachWorkerPid: async () => {},
        openGateFifo: ({ signal, timeoutMs }) => {
          observedSignal = signal;
          observedTimeoutMs = timeoutMs;
          openStarted();
          return new Promise<void>((_res, rej) => {
            signal.addEventListener(
              "abort",
              () => {
                rej(new Error("gate open aborted"));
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
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);
    expect(observedTimeoutMs).toBe(500);
    // Reader shell exits before opening its read end of the FIFO!
    closeChildA?.(1, null);
    await handleA.exitPromise;
    expect(observedSignal?.aborted).toBe(true);
    const settledA = await handleA.waitLaunchSettled?.();
    expect(settledA).toBe(true);
    expect(unlinkCount).toBeGreaterThanOrEqual(1);

    // 2. Unresponsive writer ignores abort during gate open -> bounded join returns false and runSlot surfaces stop_unconfirmed.
    let hungOpenStarted!: () => void;
    const hungOpenStartedPromise = new Promise<void>((resolvePromise) => {
      hungOpenStarted = resolvePromise;
    });
    const stderrB = new PassThrough();
    let closeChildB:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | undefined;
    const childB: GatedWorkerSpawnHandle = {
      stdout: new PassThrough(),
      stderr: stderrB,
      stdin: new PassThrough(),
      kill: () => {
        closeChildB?.(null, "SIGKILL");
      },
      onceError: () => {},
      onceClose: (cb) => {
        closeChildB = cb;
      },
    };
    const slots = buildSchedule(COMMON_ID, { root: REPO_ROOT });
    const slot = slots[0]!;
    const residency = _makeFakeResidencyClient(true);
    const upstream = await _startControllableUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end("data: [DONE]\n\n");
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
        driver: {
          inspectContainer: async () => {
            return _validContainerInspection();
          },
          verifyWorkerCgroup: async () => {},
          execInWorkerCgroup: (execOpts) => {
            return startGatedWorkerLifecycle(
              execOpts,
              {
                createGateFifo: async () => {},
                spawnGatedChild: () => {
                  queueMicrotask(() => {
                    stderrB.write("__MAGPIE_WORKER_PID__7002\n");
                  });
                  return childB;
                },
                attachWorkerPid: async () => {},
                openGateFifo: () => {
                  hungOpenStarted();
                  // Intentionally never settles to simulate unjoinable blocked FIFO writer.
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
          killWorkerCgroup: async () => {
            return { confirmed: true };
          },
          unfreezeWorkerCgroup: async () => {
            unfreezeCalled = true;
          },
        },
      });
      await hungOpenStartedPromise;
      // Reader disappears while the FIFO writer is stuck forever.
      closeChildB?.(125, null);
      const res = await slotPromise;
      expect(freezeCalled).toBe(true);
      expect(unfreezeCalled).toBe(false);
      expect(res.stopConfirmed).toBe(false);
      expect(res.failureReasons).toContain("stop_unconfirmed");
    } finally {
      await upstream.close();
    }
  });

  it("R2: bounds entire cancellation cleanup (FIFO unlink and worker-kill) under one deadline and returns false on expiry", async () => {
    const { PassThrough } = await import("node:stream");

    // Case 1: Codex reproduction - openGateFifo aborts promptly, unlinkGateFifo hangs past deadline.
    let openStarted!: () => void;
    const openStartedPromise = new Promise<void>((r) => {
      openStarted = r;
    });
    let releaseUnlink!: () => void;
    const unlinkGate = new Promise<void>((r) => {
      releaseUnlink = r;
    });
    let unlinkOptions: { timeoutMs?: number; signal?: AbortSignal } | undefined;
    let childKilled = false;
    const stderr1 = new PassThrough();
    let close1:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | undefined;
    const handle1 = startGatedWorkerLifecycle(
      {
        containerId: "ctr-r2-hung-unlink",
        cgroupName: "magpie-worker",
        argv: ["/opt/m2/bin/node", "/opt/m2/workspace/app.ts"],
        env: { TZ: "UTC" },
        cwd: "/app",
        input: Buffer.from("Reply OK.", "utf8"),
        onStdoutLine: () => {},
      },
      {
        createGateFifo: async () => {},
        spawnGatedChild: () => {
          queueMicrotask(() => {
            stderr1.write("__MAGPIE_WORKER_PID__7101\n");
          });
          return {
            stdout: new PassThrough(),
            stderr: stderr1,
            stdin: new PassThrough(),
            kill: () => {
              childKilled = true;
              close1?.(null, "SIGKILL");
            },
            onceError: () => {},
            onceClose: (cb) => {
              close1 = cb;
            },
          };
        },
        attachWorkerPid: async () => {},
        openGateFifo: ({ signal }) => {
          openStarted();
          return new Promise<void>((_res, rej) => {
            signal.addEventListener(
              "abort",
              () => {
                rej(new Error("aborted"));
              },
              { once: true },
            );
          });
        },
        killGatedWorkerPid: async () => {},
        unlinkGateFifo: async (_ctr, _fifo, execOptions) => {
          unlinkOptions = execOptions;
          await unlinkGate;
        },
      },
      { gateOpenTimeoutMs: 15, gateJoinTimeoutMs: 30 },
    );

    await openStartedPromise;
    const start1 = Date.now();
    const cancelResult1 = await handle1.cancelLaunch!();
    const elapsed1 = Date.now() - start1;
    expect(cancelResult1).toBe(false);
    expect(elapsed1).toBeLessThan(200);
    expect(childKilled).toBe(true);
    expect(unlinkOptions?.timeoutMs).toBeGreaterThan(0);
    expect(unlinkOptions?.signal?.aborted).toBe(true);
    expect(await handle1.waitLaunchSettled!()).toBe(false);
    releaseUnlink();

    // Case 2: Placement already settled, then cancelLaunch runs cleanup while killGatedWorkerPid hangs.
    let openDone!: () => void;
    const openDonePromise = new Promise<void>((r) => {
      openDone = r;
    });
    let releaseKill!: () => void;
    const killGate = new Promise<void>((r) => {
      releaseKill = r;
    });
    let killOptions: { timeoutMs?: number; signal?: AbortSignal } | undefined;
    const stderr2 = new PassThrough();
    let close2:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | undefined;
    const handle2 = startGatedWorkerLifecycle(
      {
        containerId: "ctr-r2-hung-kill",
        cgroupName: "magpie-worker",
        argv: ["/opt/m2/bin/node", "/opt/m2/workspace/app.ts"],
        env: { TZ: "UTC" },
        cwd: "/app",
        input: Buffer.from("Reply OK.", "utf8"),
        onStdoutLine: () => {},
      },
      {
        createGateFifo: async () => {},
        spawnGatedChild: () => {
          queueMicrotask(() => {
            stderr2.write("__MAGPIE_WORKER_PID__7102\n");
          });
          return {
            stdout: new PassThrough(),
            stderr: stderr2,
            stdin: new PassThrough(),
            kill: () => {
              close2?.(null, "SIGKILL");
            },
            onceError: () => {},
            onceClose: (cb) => {
              close2 = cb;
            },
          };
        },
        attachWorkerPid: async () => {},
        openGateFifo: async () => {
          openDone();
        },
        killGatedWorkerPid: async (_ctr, _pid, execOptions) => {
          killOptions = execOptions;
          await killGate;
        },
        unlinkGateFifo: async () => {},
      },
      { gateOpenTimeoutMs: 15, gateJoinTimeoutMs: 30 },
    );

    await openDonePromise;
    // Allow placementPromise to settle cleanly after openGateFifo completes.
    await new Promise((r) => {
      setTimeout(r, 10);
    });
    const start2 = Date.now();
    const cancelResult2 = await handle2.cancelLaunch!();
    const elapsed2 = Date.now() - start2;
    expect(cancelResult2).toBe(false);
    expect(elapsed2).toBeLessThan(200);
    expect(killOptions?.timeoutMs).toBeGreaterThan(0);
    expect(killOptions?.signal?.aborted).toBe(true);
    releaseKill();
  });

  it("R2: preserves cleanup uncertainty when unlink or PID-kill rejects with non-absent errors while accepting confirmed absent targets", async () => {
    const { PassThrough } = await import("node:stream");

    const buildLifecycle = (options: {
      containerId: string;
      pid: string;
      attachError?: Error;
      openMode: "wait-abort" | "resolve";
      killGatedWorkerPid: GatedWorkerLifecycleOps["killGatedWorkerPid"];
      unlinkGateFifo: GatedWorkerLifecycleOps["unlinkGateFifo"];
    }) => {
      let openReady!: () => void;
      const openReadyPromise = new Promise<void>((r) => {
        openReady = r;
      });
      const stderr = new PassThrough();
      let closeCb:
        | ((code: number | null, signal: NodeJS.Signals | null) => void)
        | undefined;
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
          spawnGatedChild: () => {
            queueMicrotask(() => {
              stderr.write(`__MAGPIE_WORKER_PID__${options.pid}\n`);
            });
            return {
              stdout: new PassThrough(),
              stderr,
              stdin: new PassThrough(),
              kill: () => {
                closeCb?.(null, "SIGKILL");
              },
              onceError: () => {},
              onceClose: (cb) => {
                closeCb = cb;
              },
            };
          },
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
            return new Promise<void>((_res, rej) => {
              signal.addEventListener(
                "abort",
                () => {
                  rej(new Error("aborted"));
                },
                { once: true },
              );
            });
          },
          killGatedWorkerPid: options.killGatedWorkerPid,
          unlinkGateFifo: options.unlinkGateFifo,
        },
        { gateOpenTimeoutMs: 50, gateJoinTimeoutMs: 100 },
      );
      return { handle, openReadyPromise };
    };

    // 1. Codex reproduction: both unlink and PID-kill reject promptly with generic errors.
    const bothReject = buildLifecycle({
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

    // 2. Attach failure where PID kill rejects with EPERM: waitLaunchSettled and cancelLaunch both report false.
    const attachReject = buildLifecycle({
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

    // 3. Unlink rejects with non-absent error after placement settled while kill resolves.
    const unlinkReject = buildLifecycle({
      containerId: "ctr-r2-unlink-reject",
      pid: "7203",
      openMode: "resolve",
      killGatedWorkerPid: async () => {},
      unlinkGateFifo: async () => {
        throw new Error("read-only filesystem");
      },
    });
    await unlinkReject.openReadyPromise;
    await new Promise((r) => {
      setTimeout(r, 10);
    });
    expect(await unlinkReject.handle.cancelLaunch!()).toBe(false);
    expect(await unlinkReject.handle.waitLaunchSettled!()).toBe(false);

    // 4. Control: adapters that map target-specific absence to resolve() succeed cleanly.
    const resolvedAdapter = buildLifecycle({
      containerId: "ctr-r2-adapter-resolved",
      pid: "7204",
      openMode: "wait-abort",
      killGatedWorkerPid: async () => {},
      unlinkGateFifo: async () => {},
    });
    await resolvedAdapter.openReadyPromise;
    expect(await resolvedAdapter.handle.cancelLaunch!()).toBe(true);
    expect(await resolvedAdapter.handle.waitLaunchSettled!()).toBe(true);

    // 5. R2 Codex re-review #5: a spawn ENOENT from unlink (e.g. missing helper executable)
    //    MUST NOT be misread as FIFO already absent; both cancelLaunch and waitLaunchSettled return false.
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const spawnEnoentUnlink = buildLifecycle({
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

    // 6. Any rejected cleanup promise (including raw ENOENT/ESRCH) stays unconfirmed until
    //    the concrete adapter explicitly maps target-specific absence to resolve().
    const rawErrnoRejected = buildLifecycle({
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

import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SupervisorDockerDriver } from "../docker.ts";
import {
  acquireMachineLock,
  ensureModelResidency,
  runSlot,
  stopSlot,
} from "../supervisor.ts";
import {
  createBaseFakeDriver,
  createFakeClock,
  delayMs,
  getScheduleSlots,
  makeFakeResidencyClient,
  startControllableUpstream,
  syntheticChatBody,
} from "./supervisorTestHelpers.ts";

/** Starts an immediate SSE upstream returning one short completion. */
function _startNormalSseUpstream(): Promise<{
  url: URL;
  close: () => Promise<void>;
}> {
  return startControllableUpstream((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        'data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":4}}\n\ndata: [DONE]\n\n',
      );
    });
  });
}

/** Emits normal completion lines for a 19-token assistant response. */
function _emitNormalStopLines(onStdoutLine: (line: string) => void): void {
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
}

describe("slot supervisor lock, residency, signal, drain, and stop outcomes", () => {
  let tempRoot = "";

  beforeAll(async () => {
    tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-sup-edges-")),
    );
  });

  afterAll(async () => {
    if (tempRoot !== "") {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects simultaneous machine locks and detects model residency reload", async () => {
    const lockPath = join(tempRoot, "machine-edge-lock.lock");
    const residency = makeFakeResidencyClient(false);
    const lockA = await acquireMachineLock({ lockPath, runId: "run-locka" });
    try {
      await expect(
        acquireMachineLock({ lockPath, runId: "run-lockb" }),
      ).rejects.toThrow(/lock/i);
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
    } finally {
      await lockA.release();
    }
  });

  it("records normal_stop when worker exits 1 ms before deadline and keeps stopSlot idempotent", async () => {
    const slot = getScheduleSlots()[0]!;
    const residency = makeFakeResidencyClient(true);
    const upstream = await _startNormalSseUpstream();
    const fake = createFakeClock(5_000_000_000n);
    let stopCalls = 0;
    const driver: SupervisorDockerDriver = createBaseFakeDriver({
      execInWorkerCgroup: ({ relayUrl, onStdoutLine }) => {
        const exitPromise = fetch(`${relayUrl!.origin}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: syntheticChatBody(),
        }).then(async (response) => {
          await response.text();
          _emitNormalStopLines(onStdoutLine);
          fake.advanceMs(299_999);
          return { exitCode: 0, signal: null };
        });
        return { exitPromise };
      },
      killWorkerCgroup: async () => {
        stopCalls += 1;
        fake.advanceMs(5);
        return { confirmed: true };
      },
    });
    const lock = await acquireMachineLock({
      lockPath: join(tempRoot, "before-deadline.lock"),
      runId: "run-before",
    });
    try {
      const result = await runSlot({
        slot,
        containerId: "container-just-before",
        input: Buffer.from("Reply with OK.", "utf8"),
        startNs: fake.clock.nowNs(),
        upstream: upstream.url,
        driver,
        clock: fake.clock,
        campaignLock: lock,
        ollamaClient: residency.client,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });
      expect(result.elapsedMs).toBe(299_999);
      expect(result.terminationLatencyMs).toBe(5);
      expect(result.execution.supervisorTimeout).toBe(false);
      expect(result.execution.terminalReason).toBe("normal_stop");
      expect(result.execution.coverage).toBe("complete");
      expect(stopCalls).toBe(1);
      await stopSlot("container-just-before", { driver });
      await stopSlot("container-just-before", { driver });
    } finally {
      await lock.release();
      await upstream.close();
    }
  });

  it("records signal terminal reason with confirmed stop on late SIGTERM exit", async () => {
    const slot = getScheduleSlots()[0]!;
    const residency = makeFakeResidencyClient(true);
    const upstream = await _startNormalSseUpstream();
    const fake = createFakeClock(15_000_000_000n);
    const driver = createBaseFakeDriver({
      execInWorkerCgroup: ({ relayUrl, onStdoutLine }) => {
        onStdoutLine(JSON.stringify({ type: "agent_start" }));
        onStdoutLine(JSON.stringify({ type: "turn_start" }));
        const exitPromise = fetch(`${relayUrl!.origin}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: syntheticChatBody(),
        }).then(async (response) => {
          await response.text();
          fake.advanceMs(12_000);
          return { exitCode: null, signal: "SIGTERM" as const };
        });
        return { exitPromise };
      },
    });
    const lock = await acquireMachineLock({
      lockPath: join(tempRoot, "late-signal.lock"),
      runId: "run-signal",
    });
    try {
      const result = await runSlot({
        slot,
        containerId: "container-late-signal",
        input: Buffer.from("Reply with OK.", "utf8"),
        startNs: fake.clock.nowNs(),
        upstream: upstream.url,
        driver,
        clock: fake.clock,
        campaignLock: lock,
        ollamaClient: residency.client,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });
      expect(result.elapsedMs).toBe(12_000);
      expect(result.execution.signal).toBe("SIGTERM");
      expect(result.execution.terminalReason).toBe("signal");
      expect(result.stopConfirmed).toBe(true);
      expect(result.execution.coverage).toBe("complete");
    } finally {
      await lock.release();
      await upstream.close();
    }
  });

  it("marks partial coverage and drain_failed when 600s upstream drain expires", async () => {
    const slot = getScheduleSlots()[0]!;
    const residency = makeFakeResidencyClient(true);
    let releaseHanging: (() => void) | undefined;
    let startedHanging: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolvePromise) => {
      startedHanging = resolvePromise;
    });
    const upstream = await startControllableUpstream((request, response) => {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write('data: {"choices":[{"delta":{"content":"stuck"}}]}\n\n');
        startedHanging?.();
        void new Promise<void>((resolvePromise) => {
          releaseHanging = resolvePromise;
        }).then(() => {
          response.end();
        });
      });
    });
    const fake = createFakeClock(20_000_000_000n);
    let finishWorker: (() => void) | undefined;
    const driver = createBaseFakeDriver({
      execInWorkerCgroup: ({ relayUrl }) => {
        void fetch(`${relayUrl!.origin}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: syntheticChatBody(),
        }).catch(() => {});
        return {
          exitPromise: new Promise((resolvePromise) => {
            finishWorker = () => {
              resolvePromise({ exitCode: null, signal: "SIGTERM" });
            };
          }),
        };
      },
      killWorkerCgroup: async () => {
        finishWorker?.();
        return { confirmed: true };
      },
    });
    const lock = await acquireMachineLock({
      lockPath: join(tempRoot, "drain-timeout.lock"),
      runId: "run-drain",
    });
    try {
      const resultPromise = runSlot({
        slot,
        containerId: "container-drain-timeout",
        input: Buffer.from("Reply with OK.", "utf8"),
        startNs: fake.clock.nowNs(),
        upstream: upstream.url,
        driver,
        clock: fake.clock,
        campaignLock: lock,
        ollamaClient: residency.client,
        drainTimeoutMs: 600_000,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });
      await startedPromise;
      await delayMs(25);
      fake.advanceMs(300_000);
      await delayMs(25);
      fake.advanceMs(600_000);
      const result = await resultPromise;
      expect(result.execution.terminalReason).toBe("drain_timeout");
      expect(result.execution.coverage).toBe("partial");
      expect(result.failureReasons).toContain("drain_failed");
    } finally {
      releaseHanging?.();
      await lock.release();
      await upstream.close();
    }
  });

  it("keeps workspace frozen and reports stop_unconfirmed when kill confirmation fails", async () => {
    const slot = getScheduleSlots()[0]!;
    const residency = makeFakeResidencyClient(true);
    const upstream = await _startNormalSseUpstream();
    const fake = createFakeClock(30_000_000_000n);
    let unfrozen = false;
    let finishWorker: (() => void) | undefined;
    const driver = createBaseFakeDriver({
      execInWorkerCgroup: () => {
        return {
          exitPromise: new Promise((resolvePromise) => {
            finishWorker = () => {
              resolvePromise({ exitCode: null, signal: "SIGKILL" });
            };
          }),
        };
      },
      killWorkerCgroup: async () => {
        finishWorker?.();
        return { confirmed: false };
      },
      unfreezeWorkerCgroup: async () => {
        unfrozen = true;
      },
    });
    const lock = await acquireMachineLock({
      lockPath: join(tempRoot, "unconfirmed.lock"),
      runId: "run-unconfirmed",
    });
    try {
      const resultPromise = runSlot({
        slot,
        containerId: "container-unconfirmed",
        input: Buffer.from("Reply with OK.", "utf8"),
        startNs: fake.clock.nowNs(),
        upstream: upstream.url,
        driver,
        clock: fake.clock,
        campaignLock: lock,
        ollamaClient: residency.client,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });
      await delayMs(25);
      fake.advanceMs(300_000);
      const result = await resultPromise;
      expect(result.stopConfirmed).toBe(false);
      expect(unfrozen).toBe(false);
      expect(result.execution.coverage).toBe("missing");
      expect(result.failureReasons).toContain("stop_unconfirmed");
      await expect(
        stopSlot("container-unconfirmed", { driver }),
      ).rejects.toThrow(/stop confirmation/i);
    } finally {
      await lock.release();
      await upstream.close();
    }
  });
});

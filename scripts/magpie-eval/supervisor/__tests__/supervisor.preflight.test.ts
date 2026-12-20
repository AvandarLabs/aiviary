import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SupervisorDockerDriver } from "../docker.ts";
import { acquireMachineLock, runSlot } from "../supervisor.ts";
import type { MonotonicClock, OllamaResidencyClient } from "../supervisor.ts";
import {
  createBaseFakeDriver,
  createFakeClock,
  delayMs,
  getScheduleSlots,
  makeFakeResidencyClient,
  PINNED_TEST_DIGEST,
  startControllableUpstream,
  syntheticChatBody,
  validContainerInspection,
} from "./supervisorTestHelpers.ts";

/** Starts an SSE upstream returning one 19-token completion. */
function _startShortSseUpstream(): Promise<{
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

/** Emits a minimal assistant completion sequence on worker stdout. */
function _emitAssistantCompletion(
  onStdoutLine: (line: string) => void,
  inputTokens: number,
  outputTokens: number,
): void {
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
          input: inputTokens,
          cacheRead: 0,
          cacheWrite: 0,
          output: outputTokens,
          totalTokens: inputTokens + outputTokens,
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

/** Creates a slow Ollama warm-up client that advances the fake clock. */
function _createSlowWarmClient(advanceMs: (deltaMs: number) => void): {
  client: OllamaResidencyClient;
  resetLoaded: () => void;
} {
  let loaded = false;
  return {
    client: {
      listTags: async () => {
        advanceMs(5_000);
        return [
          { name: "inkling-2-mini-128k:latest", digest: PINNED_TEST_DIGEST },
        ];
      },
      listRunning: async () => {
        return loaded
          ? [
              {
                name: "inkling-2-mini-128k:latest",
                digest: PINNED_TEST_DIGEST,
                contextLength: 131072,
              },
            ]
          : [];
      },
      warmModel: async () => {
        advanceMs(40_000);
        loaded = true;
      },
    },
    resetLoaded: () => {
      loaded = false;
    },
  };
}

describe("slot preflight budget exclusion, drift checks, and overdue exits", () => {
  let tempRoot = "";

  beforeAll(async () => {
    tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-sup-preflight-")),
    );
  });

  afterAll(async () => {
    if (tempRoot !== "") {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("excludes preflight and model warm-up duration from agent wall-time budget", async () => {
    const slot = getScheduleSlots()[0]!;
    const fake = createFakeClock(1_000_000_000n);
    const upstream = await _startShortSseUpstream();
    const slowWarm = _createSlowWarmClient(fake.advanceMs);
    let finishStalled: (() => void) | undefined;
    const baseDriver: SupervisorDockerDriver = {
      inspectContainer: async () => {
        fake.advanceMs(2_000);
        return validContainerInspection();
      },
      verifyWorkerCgroup: async () => {
        fake.advanceMs(3_000);
      },
      execInWorkerCgroup: ({ relayUrl, onStdoutLine }) => {
        const exitPromise = fetch(`${relayUrl!.origin}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: syntheticChatBody(),
        }).then(async (response) => {
          await response.text();
          _emitAssistantCompletion(onStdoutLine, 15, 4);
          fake.advanceMs(10_000);
          return { exitCode: 0, signal: null };
        });
        return { exitPromise };
      },
      freezeWorkerCgroup: async () => {},
      killWorkerCgroup: async () => {
        finishStalled?.();
        return { confirmed: true };
      },
      unfreezeWorkerCgroup: async () => {},
    };
    const lock = await acquireMachineLock({
      lockPath: join(tempRoot, "machine-preflight-budget.lock"),
      runId: "run-warm01",
    });
    try {
      const harborEntryNs = fake.clock.nowNs();
      fake.advanceMs(2_500);
      const result = await runSlot({
        slot,
        containerId: "container-warm-budget",
        input: Buffer.from("Reply with OK.", "utf8"),
        startNs: harborEntryNs,
        upstream: upstream.url,
        driver: baseDriver,
        clock: fake.clock,
        campaignLock: lock,
        ollamaClient: slowWarm.client,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });
      expect(result.elapsedMs).toBe(12_500);
      expect(result.execution.supervisorTimeout).toBe(false);
      expect(result.execution.coverage).toBe("complete");

      slowWarm.resetLoaded();
      const stalledDriver: SupervisorDockerDriver = {
        ...baseDriver,
        execInWorkerCgroup: ({ relayUrl, onStdoutLine }) => {
          onStdoutLine(JSON.stringify({ type: "agent_start" }));
          onStdoutLine(JSON.stringify({ type: "turn_start" }));
          void fetch(`${relayUrl!.origin}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: syntheticChatBody(),
          }).catch(() => {});
          return {
            exitPromise: new Promise((resolvePromise) => {
              finishStalled = () => {
                resolvePromise({ exitCode: null, signal: "SIGKILL" });
              };
            }),
          };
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
        ollamaClient: slowWarm.client,
        validateInitialRequest: () => {},
        skipBaselineVerify: true,
      });
      await delayMs(25);
      fake.advanceMs(297_500);
      const stalledResult = await stalledPromise;
      expect(stalledResult.elapsedMs).toBe(300_000);
      expect(stalledResult.execution.supervisorTimeout).toBe(true);
    } finally {
      await lock.release();
      await upstream.close();
    }
  });

  it("rejects same-name Ollama digest drift and active context drift before dispatch and after rewarm", async () => {
    const slot = getScheduleSlots()[0]!;
    const driftedDigest = `sha256:${"e".repeat(64)}`;
    let tagsPayload: Record<string, unknown> = {
      models: [{ name: "inkling-2-mini-128k:latest", digest: driftedDigest }],
    };
    let psPayload: Record<string, unknown> = { models: [] };
    let onWarm: (() => void) | undefined;
    const fakeOllama = await startControllableUpstream((request, response) => {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        if (request.url === "/api/tags") {
          response.end(JSON.stringify(tagsPayload));
          return;
        }
        if (request.url === "/api/ps") {
          response.end(JSON.stringify(psPayload));
          return;
        }
        onWarm?.();
        response.end(JSON.stringify({ id: "warm", choices: [] }));
      });
    });
    let execCalls = 0;
    const noopDriver = createBaseFakeDriver({
      execInWorkerCgroup: () => {
        execCalls += 1;
        return { exitPromise: Promise.resolve({ exitCode: 0, signal: null }) };
      },
    });
    const runDriftCheck = (containerId: string) => {
      return runSlot({
        slot,
        containerId,
        input: Buffer.from("Reply OK.", "utf8"),
        startNs: process.hrtime.bigint(),
        upstream: fakeOllama.url,
        driver: noopDriver,
        lockPath: join(tempRoot, "machine-i3-drift.lock"),
        skipBaselineVerify: true,
      });
    };
    const setRunning = (digest: string, contextLength: number) => {
      psPayload = {
        models: [
          {
            name: "inkling-2-mini-128k:latest",
            digest,
            context_length: contextLength,
          },
        ],
      };
    };
    try {
      await expect(runDriftCheck("ctr-i3-tag-drift")).rejects.toThrow(
        /digest/i,
      );
      tagsPayload = {
        models: [
          { name: "inkling-2-mini-128k:latest", digest: PINNED_TEST_DIGEST },
        ],
      };
      setRunning(PINNED_TEST_DIGEST, 32768);
      await expect(runDriftCheck("ctr-i3-ctx-drift")).rejects.toThrow(
        /context/i,
      );
      psPayload = { models: [] };
      onWarm = () => {
        setRunning(driftedDigest, 131072);
      };
      await expect(runDriftCheck("ctr-i3-rewarm-drift")).rejects.toThrow(
        /digest/i,
      );
      psPayload = { models: [] };
      onWarm = () => {
        setRunning(PINNED_TEST_DIGEST, 65536);
      };
      await expect(runDriftCheck("ctr-i3-rewarm-ctx")).rejects.toThrow(
        /context/i,
      );
      expect(execCalls).toBe(0);
    } finally {
      await fakeOllama.close();
    }
  });

  it("never clamps an overdue exit with a delayed timer and skips already-expired dispatches", async () => {
    const slot = getScheduleSlots()[0]!;
    const budgetMs = slot.agentSeconds * 1000;
    const residency = makeFakeResidencyClient(true);
    const lockPath = join(tempRoot, "machine-i10-deadline.lock");
    const upstream = await _startShortSseUpstream();
    let nowNs = 10_000_000_000n;
    const delayedClock: MonotonicClock = {
      nowNs: () => {
        return nowNs;
      },
      setTimer: () => {
        return { cancel: () => {} };
      },
    };
    const overdueDriver = createBaseFakeDriver({
      execInWorkerCgroup: ({ relayUrl, onStdoutLine }) => {
        const exitPromise = fetch(`${relayUrl!.origin}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: syntheticChatBody(),
        }).then(async (response) => {
          await response.text();
          _emitAssistantCompletion(onStdoutLine, 12, 4);
          nowNs += BigInt(budgetMs + 250) * 1_000_000n;
          return { exitCode: 0, signal: null };
        });
        return { exitPromise };
      },
    });
    try {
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
      expect(overdueResult.elapsedMs).toBe(budgetMs + 250);

      let expiredExecCalls = 0;
      const expiredDriver = createBaseFakeDriver({
        execInWorkerCgroup: () => {
          expiredExecCalls += 1;
          return {
            exitPromise: Promise.resolve({ exitCode: 0, signal: null }),
          };
        },
      });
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
});

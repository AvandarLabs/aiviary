import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXECUTION_SCHEMA } from "../../evidence/schemas.ts";
import type { SupervisorDockerDriver, WorkerExecHandle } from "../docker.ts";
import { acquireMachineLock, runSlot } from "../supervisor.ts";
import {
  createFakeClock,
  delayMs,
  getScheduleSlots,
  makeFakeResidencyClient,
  startControllableUpstream,
  syntheticChatBody,
  validContainerInspection,
} from "./supervisorTestHelpers.ts";

const EARLY_FRAME = 'data: {"choices":[{"delta":{"content":"early"}}]}\n\n';
const LATE_FRAME =
  'data: {"choices":[{"delta":{"content":"tail"}}],"usage":{"prompt_tokens":30,"completion_tokens":11}}\n\ndata: [DONE]\n\n';

type DeadlineDriverState = {
  frozen: boolean;
  killed: boolean;
  unfrozen: boolean;
  lateWrites: number;
  deadlineReached: boolean;
  secondDispatch: boolean;
};

/** Emits synthetic completed-turn stdout lines for slot 2's fast worker. */
function _emitCompletedTurnLines(onStdoutLine: (line: string) => void): void {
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
}

/** Creates the two-slot worker exec callback for the deadline test driver. */
function _createDeadlineExec(
  state: DeadlineDriverState,
  onFinishWorker1: (
    finish: (code: number | null, signal: "SIGKILL" | null) => void,
  ) => void,
): SupervisorDockerDriver["execInWorkerCgroup"] {
  let dispatchCount = 0;
  return ({ relayUrl, onStdoutLine }) => {
    dispatchCount += 1;
    if (dispatchCount === 2) {
      state.secondDispatch = true;
      _emitCompletedTurnLines(onStdoutLine);
      const done = fetch(`${relayUrl!.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: syntheticChatBody(),
      }).then(async (response) => {
        await response.text();
        return { exitCode: 0, signal: null as "SIGKILL" | null };
      });
      return { exitPromise: done } satisfies WorkerExecHandle;
    }
    onStdoutLine(JSON.stringify({ type: "agent_start" }));
    onStdoutLine(JSON.stringify({ type: "turn_start" }));
    void fetch(`${relayUrl!.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: syntheticChatBody(),
    })
      .then((response) => {
        return response.text();
      })
      .catch(() => {
        return "";
      });
    return {
      exitPromise: new Promise((resolvePromise) => {
        onFinishWorker1((exitCode, signal) => {
          resolvePromise({ exitCode, signal });
        });
      }),
    } satisfies WorkerExecHandle;
  };
}

/** Creates a two-slot fake driver tracking freeze, kill, and serial gating. */
function _createDeadlineDriver(advanceMs: (deltaMs: number) => void): {
  driver: SupervisorDockerDriver;
  state: DeadlineDriverState;
} {
  const state: DeadlineDriverState = {
    frozen: false,
    killed: false,
    unfrozen: false,
    lateWrites: 0,
    deadlineReached: false,
    secondDispatch: false,
  };
  let finishWorker1:
    | ((code: number | null, signal: "SIGKILL" | null) => void)
    | undefined;
  const driver: SupervisorDockerDriver = {
    inspectContainer: async () => {
      return validContainerInspection();
    },
    verifyWorkerCgroup: async () => {},
    execInWorkerCgroup: _createDeadlineExec(state, (finish) => {
      finishWorker1 = finish;
    }),
    freezeWorkerCgroup: async () => {
      state.frozen = true;
    },
    killWorkerCgroup: async () => {
      if (!state.frozen && state.deadlineReached) {
        state.lateWrites += 1;
      }
      state.killed = true;
      advanceMs(15);
      finishWorker1?.(null, "SIGKILL");
      return { confirmed: true };
    },
    unfreezeWorkerCgroup: async () => {
      expect(state.killed).toBe(true);
      state.unfrozen = true;
    },
  };
  return { driver, state };
}

/** Starts an SSE upstream that holds the late usage frame until released. */
async function _startGatedSseUpstream(): Promise<{
  url: URL;
  firstChunkPromise: Promise<void>;
  releaseTail: () => void;
  close: () => Promise<void>;
}> {
  let releaseTail: (() => void) | undefined;
  let firstChunkSent: (() => void) | undefined;
  const firstChunkPromise = new Promise<void>((resolvePromise) => {
    firstChunkSent = resolvePromise;
  });
  const upstream = await startControllableUpstream((request, response) => {
    request.resume();
    request.on("end", () => {
      if (request.url === "/api/tags") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            models: [{ name: "inkling-2-mini-128k:latest" }],
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(EARLY_FRAME);
      firstChunkSent?.();
      void new Promise<void>((resolvePromise) => {
        releaseTail = resolvePromise;
      }).then(() => {
        response.write(LATE_FRAME);
        response.end();
      });
    });
  });
  return {
    url: upstream.url,
    firstChunkPromise,
    releaseTail: () => {
      releaseTail?.();
    },
    close: upstream.close,
  };
}

/** Verifies slot 1 timeout accounting and drain completeness assertions. */
function _assertTimedOutSlotResult(
  result: Awaited<ReturnType<typeof runSlot>>,
  state: Readonly<DeadlineDriverState>,
): void {
  const execution = EXECUTION_SCHEMA.parse(result.execution);
  expect(result.elapsedMs).toBe(300000);
  expect(state.lateWrites).toBe(0);
  expect(state.frozen).toBe(true);
  expect(state.unfrozen).toBe(true);
  expect(result.terminationLatencyMs).toBe(15);
  expect(execution.supervisorTimeout).toBe(true);
  expect(execution.terminalReason).toBe("supervisor_timeout");
  expect(execution.deliveredBytes).toEqual({
    status: "observed",
    value: Buffer.byteLength(EARLY_FRAME, "utf8"),
  });
  expect(execution.outputTokens).toEqual({ status: "observed", value: 11 });
  expect(execution.firstPromptTokens).toEqual({
    status: "observed",
    value: 30,
  });
  expect(execution.interruptedRequests).toEqual({
    status: "observed",
    value: 1,
  });
  expect(execution.drainedRequests).toEqual({ status: "observed", value: 1 });
  expect(execution.coverage).toBe("complete");
}

describe("slot supervisor deadline freeze and drain serialization", () => {
  let tempRoot = "";

  beforeAll(async () => {
    tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-sup-deadline-")),
    );
  });

  afterAll(async () => {
    if (tempRoot !== "") {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("freezes writes at deadline and drains without delivery", async () => {
    const [slot1, slot2] = getScheduleSlots();
    const fake = createFakeClock(10_000_000_000n);
    const residency = makeFakeResidencyClient(true);
    const upstream = await _startGatedSseUpstream();
    const { driver, state } = _createDeadlineDriver(fake.advanceMs);
    const campaignLock = await acquireMachineLock({
      lockPath: join(tempRoot, "machine-deadline.lock"),
      runId: "run-test01",
    });
    const shared = {
      input: Buffer.from("Reply with OK.", "utf8"),
      upstream: upstream.url,
      driver,
      clock: fake.clock,
      campaignLock,
      ollamaClient: residency.client,
      validateInitialRequest: () => {},
      skipBaselineVerify: true,
    };
    try {
      const slot1Promise = runSlot({
        ...shared,
        slot: slot1!,
        containerId: "container-slot-1",
        startNs: fake.clock.nowNs(),
      });
      await upstream.firstChunkPromise;
      await delayMs(25);
      state.deadlineReached = true;
      fake.advanceMs(300_000);
      await delayMs(25);
      if (!state.frozen) {
        state.lateWrites += 1;
      }
      const slot2Promise = runSlot({
        ...shared,
        slot: slot2!,
        containerId: "container-slot-2",
        startNs: fake.clock.nowNs(),
      });
      await delayMs(30);
      expect(state.secondDispatch).toBe(false);
      upstream.releaseTail();
      _assertTimedOutSlotResult(await slot1Promise, state);
      await delayMs(30);
      upstream.releaseTail();
      const result2 = await slot2Promise;
      expect(state.secondDispatch).toBe(true);
      expect(result2.execution.coverage).toBe("complete");
    } finally {
      upstream.releaseTail();
      await campaignLock.release();
      await upstream.close();
    }
  });
});

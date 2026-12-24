import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakeChild,
  type FakeChildHarness,
} from "../../planning/conversation/__tests__/createFakeChild.ts";
import {
  createRpcChildState,
  createRpcChildTimeouts,
} from "../createRpcChildState.ts";
import { MAX_RPC_FRAME_BYTES } from "../rpcChild.constants.ts";
import type { RpcChildHooks, RpcChildState } from "../rpcChild.types.ts";
import { consumeStdoutChunk } from "../rpcFramingHelpers.ts";
import { attachRpcChildListeners } from "../rpcListenerHelpers.ts";
import {
  armRpcChildDeadline,
  failRpcChild,
  failStartupWithStderr,
  teardownAndReap,
} from "../rpcProcessHelpers.ts";

type RpcChildLabel = RpcChildHooks["label"];

type StartedRpcChild = {
  harness: FakeChildHarness;
  state: RpcChildState;
  events: Array<Readonly<Record<string, unknown>>>;
  failures: Error[];
};

const LABELS: ReadonlyArray<{ label: RpcChildLabel; title: string }> = [
  { label: "planning", title: "Planning" },
  { label: "build", title: "Build" },
];

/** Attaches the shared child code to a fake process and records its hooks. */
function _startRpcChild(
  options: Readonly<{
    label?: RpcChildLabel;
    signal?: AbortSignal;
    ignoresShutdown?: boolean;
  }> = {},
): StartedRpcChild {
  const { label = "build", signal, ignoresShutdown = false } = options;
  const harness = createFakeChild({ autoExitOnStdinEnd: !ignoresShutdown });
  const events: Array<Readonly<Record<string, unknown>>> = [];
  const failures: Error[] = [];
  const state = createRpcChildState({
    hooks: {
      label,
      onEvent: (event) => {
        events.push(event);
      },
      onFailure: (error) => {
        failures.push(error);
      },
    },
    child: harness.child,
    isDetached: true,
    timeouts: createRpcChildTimeouts(),
    signal,
    killProcessGroup: (pid, killSignal) => {
      harness.signalsReceived.push({ pid, signal: killSignal });
    },
  });
  attachRpcChildListeners(state);
  return { harness, state, events, failures };
}

/** Lists the signals sent to the fake process group, in order. */
function _listSignals(harness: Readonly<FakeChildHarness>): string[] {
  return harness.signalsReceived.map((entry) => {
    return entry.signal;
  });
}

/** Lists the messages passed to `onFailure`, in order. */
function _listMessages(failures: readonly Error[]): string[] {
  return failures.map((error) => {
    return error.message;
  });
}

/** Builds one JSON object that is exactly `byteLength` bytes long. */
function _buildJsonOfSize(byteLength: number): Buffer {
  const overhead = JSON.stringify({ pad: "" }).length;
  return Buffer.from(
    JSON.stringify({ pad: "x".repeat(byteLength - overhead) }),
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe("rpcChild framing", () => {
  it("reports one event that arrives split across three chunks", () => {
    const { state, events, failures } = _startRpcChild();
    const line = Buffer.from('{"type":"agent_settled","aborted":false}\r\n');
    consumeStdoutChunk({ state, chunk: line.subarray(0, 9) });
    consumeStdoutChunk({ state, chunk: line.subarray(9, 30) });
    expect(events).toEqual([]);
    consumeStdoutChunk({ state, chunk: line.subarray(30) });
    expect(events).toEqual([{ type: "agent_settled", aborted: false }]);
    expect(failures).toEqual([]);
  });

  it.each(LABELS)(
    "accepts a 4 MiB $label frame and refuses one byte more",
    async ({ label, title }) => {
      const { harness, state, events, failures } = _startRpcChild({ label });
      const newline = Buffer.from("\n");
      consumeStdoutChunk({
        state,
        chunk: Buffer.concat([_buildJsonOfSize(MAX_RPC_FRAME_BYTES), newline]),
      });
      expect(events).toHaveLength(1);
      expect(state.phase).toBe("starting");

      consumeStdoutChunk({
        state,
        chunk: Buffer.concat([
          _buildJsonOfSize(MAX_RPC_FRAME_BYTES + 1),
          newline,
        ]),
      });
      expect(state.phase).toBe("closed");
      await teardownAndReap({ state, sendAbort: false });
      expect(events).toHaveLength(1);
      expect(harness.isExited()).toBe(true);
      expect(_listMessages(failures)).toEqual([
        `${title} RPC JSONL frame exceeded 4 MiB byte limit.`,
      ]);
    },
  );

  it("drops an endless unterminated frame instead of buffering it", async () => {
    const { state, events, failures } = _startRpcChild();
    consumeStdoutChunk({
      state,
      chunk: Buffer.alloc(MAX_RPC_FRAME_BYTES + 2, 0x61),
    });
    expect(state.frameBuffer).toEqual({ chunks: [], pendingBytes: 0 });
    await teardownAndReap({ state, sendAbort: false });
    expect(events).toEqual([]);
    expect(_listMessages(failures)).toEqual([
      "Build RPC JSONL frame exceeded 4 MiB byte limit.",
    ]);
  });
});

describe("rpcChild failures", () => {
  it.each(LABELS)(
    "names the $label child that exits early",
    async ({ label, title }) => {
      const { harness, state, failures } = _startRpcChild({ label });
      harness.finishProcess(3);
      await vi.waitFor(() => {
        expect(failures).toHaveLength(1);
      });
      expect(_listMessages(failures)).toEqual([
        `${title} RPC child exited unexpectedly before readiness or settlement (code=3, signal=undefined).`,
      ]);
      expect(state.phase).toBe("closed");
      expect(harness.sentAborts).toHaveLength(0);
    },
  );

  it.each(LABELS)(
    "names the $label child that closes stdout before readiness",
    async ({ label, title }) => {
      const { harness, failures } = _startRpcChild({ label });
      harness.endStdout();
      await vi.waitFor(() => {
        expect(failures).toHaveLength(1);
      });
      expect(_listMessages(failures)).toEqual([
        `${title} RPC child closed stdout before emitting ${label} readiness.`,
      ]);
    },
  );

  it.each(LABELS)(
    "prefers the refusal a $label child printed over the fallback",
    async ({ label, title }) => {
      const { harness, state, failures } = _startRpcChild({ label });
      harness.emitStderr("❌ magpie: launch refused\n  ⚠️ Relaunch.\n");
      failStartupWithStderr({
        state,
        fallbackMessage: "generic",
        sendAbort: true,
      });
      await vi.waitFor(() => {
        expect(failures).toHaveLength(1);
      });
      expect(_listMessages(failures)).toEqual([
        `${title} RPC child refused startup before readiness: launch refused Remedy: Relaunch.`,
      ]);
    },
  );

  it("cancels once through the caller's signal and then lets go of it", async () => {
    const controller = new AbortController();
    const { harness, state, failures } = _startRpcChild({
      signal: controller.signal,
    });
    controller.abort();
    failRpcChild({ state, error: new Error("too late") });
    await teardownAndReap({ state, sendAbort: true });
    expect(_listMessages(failures)).toEqual([
      "Build conversation was cancelled.",
    ]);
    expect(harness.sentAborts).toHaveLength(1);
    expect(state.onAbortSignal).toBeUndefined();
  });

  it("cancels at once when the caller's signal has already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { harness, state, failures } = _startRpcChild({
      signal: controller.signal,
    });
    expect(state.phase).toBe("closed");
    await teardownAndReap({ state, sendAbort: false });
    expect(_listMessages(failures)).toEqual([
      "Build conversation was cancelled.",
    ]);
    expect(harness.sentAborts).toHaveLength(1);
    expect(harness.isExited()).toBe(true);
  });

  it("keeps an idle failure so that a later close can report it", async () => {
    const { state, failures } = _startRpcChild();
    const lost = new Error("lost while idle");
    state.phase = "idle";
    failRpcChild({ state, error: lost });
    expect(state.idleFailure).toBe(lost);
    expect(state.failedByOperation).toBe(false);
    expect(failures).toEqual([]);
    await teardownAndReap({ state, sendAbort: false });
    expect(failures).toEqual([lost]);
  });
});

describe("rpcChild teardown", () => {
  it.each([
    { label: "planning", abortId: "plan-abort-1" },
    { label: "build", abortId: "build-abort-1" },
  ] as const)(
    "escalates at 5 and 10 seconds when a $label child ignores abort",
    async ({ label, abortId }) => {
      vi.useFakeTimers();
      const { harness, state, failures } = _startRpcChild({
        label,
        ignoresShutdown: true,
      });
      state.phase = "prompting";
      failRpcChild({ state, error: new Error("step timed out") });
      await harness.waitForSentCommands(1);
      expect(harness.sentCommands).toEqual([{ id: abortId, type: "abort" }]);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(_listSignals(harness)).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(_listSignals(harness)).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(_listSignals(harness)).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(_listSignals(harness)).toEqual(["SIGTERM", "SIGKILL"]);
      expect(failures).toEqual([]);

      harness.finishProcess(null, "SIGKILL");
      await expect(
        teardownAndReap({ state, sendAbort: true }),
      ).resolves.toMatchObject({ signal: "SIGKILL" });
      expect(_listMessages(failures)).toEqual(["step timed out"]);
      expect(harness.sentAborts).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("ends an ordinary shutdown without events, failures, or commands", async () => {
    const controller = new AbortController();
    const { harness, state, events, failures } = _startRpcChild({
      signal: controller.signal,
      ignoresShutdown: true,
    });
    state.phase = "idle";
    const reaped = teardownAndReap({ state, sendAbort: false });
    expect(state.phase).toBe("closed");

    consumeStdoutChunk({ state, chunk: Buffer.from('{"type":"late"}\n') });
    controller.abort();
    harness.finishProcess(0);
    await expect(reaped).resolves.toMatchObject({ code: 0 });
    expect(events).toEqual([]);
    expect(failures).toEqual([]);
    expect(state.idleFailure).toBeUndefined();
    expect(harness.sentCommands).toEqual([]);
  });

  it("drops the pending deadline as soon as the child is torn down", async () => {
    vi.useFakeTimers();
    const { state, failures } = _startRpcChild();
    let expiredCount = 0;
    armRpcChildDeadline({
      state,
      timeoutMs: 50,
      onExpired: () => {
        expiredCount += 1;
      },
    });
    await teardownAndReap({ state, sendAbort: false });
    await vi.advanceTimersByTimeAsync(50);
    expect(expiredCount).toBe(0);
    expect(failures).toEqual([]);
  });
});

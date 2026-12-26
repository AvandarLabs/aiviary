import { afterEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEnd } from "../../../planning/conversation/__tests__/conversationTestHelpers.ts";
import {
  createFakeChild,
  type FakeChildHarness,
} from "../../../planning/conversation/__tests__/createFakeChild.ts";
import {
  BUILD_TEST_ID,
  BUILD_TEST_NONCE,
} from "../../buildChild/__tests__/buildChildTestHelpers.ts";
import type { BuildStatus } from "../../buildChild/buildChild.types.ts";
import type { BuildConversation } from "../buildConversation.types.ts";
import {
  emitBuildStatus,
  emitPromptResponse,
  createReadyStatus,
  createSettledStatus,
  createSnapshotStatus,
  openFakeBuild,
  openReadyFakeBuild,
} from "./buildConversationTestHelpers.ts";

type PendingStep = {
  harness: FakeChildHarness;
  conversation: BuildConversation;
  step: Promise<Extract<BuildStatus, { phase: "settled" }>>;
};

const _MESSAGE = "Build task T1.";
const _AGENT_SETTLED = { type: "agent_settled", aborted: false };

afterEach(() => {
  vi.useRealTimers();
});

/** Sends step 1 to a ready fake child. */
async function _sendFirstStep(
  options: Readonly<
    { message?: string; onSnapshot?: (guardRunId: string) => void } & Omit<
      Parameters<typeof openReadyFakeBuild>[0],
      "harness"
    >
  > = {},
): Promise<PendingStep> {
  const harness = createFakeChild();
  const conversation = await openReadyFakeBuild({ ...options, harness });
  const step = conversation.sendStep({
    stepNumber: 1,
    message: options.message,
    onSnapshot: options.onSnapshot,
  });
  // A failing step rejects before some tests look at it.
  step.catch(() => {
    return undefined;
  });
  await harness.waitForSentCommands(1);
  return { harness, conversation, step };
}

describe("openBuildConversation startup", () => {
  it("launches a build child with a fresh nonce and closes it", async () => {
    const harness = createFakeChild();
    const onSpawn = vi.fn();

    const conversation = await openReadyFakeBuild({ harness, onSpawn });

    expect(conversation.nonce).toBe(BUILD_TEST_NONCE);
    expect(onSpawn.mock.calls[0]?.[0]).toContain(
      `${BUILD_TEST_ID}.${BUILD_TEST_NONCE}`,
    );
    await conversation.close();
    expect(harness.isExited()).toBe(true);
  });

  it.each([
    ["another build", createReadyStatus({ buildId: "0".repeat(32) })],
    ["another launch", createReadyStatus({ nonce: "0".repeat(32) })],
    ["another folder", createReadyStatus({ cwd: "/elsewhere" })],
    ["an early settlement", createSettledStatus()],
    ["a broken status", "{"],
  ])("refuses %s", async (_label, status) => {
    const harness = createFakeChild();
    const opening = openFakeBuild({ harness });
    emitBuildStatus({ harness, status });

    await expect(opening).rejects.toThrow(/status/);
    expect(harness.isExited()).toBe(true);
  });

  it("refuses a second ready status", async () => {
    const harness = createFakeChild();
    const conversation = await openReadyFakeBuild({ harness });
    emitBuildStatus({ harness, status: createReadyStatus() });

    await vi.waitFor(() => {
      expect(harness.isExited()).toBe(true);
    });
    await expect(conversation.sendStep({ stepNumber: 1 })).rejects.toThrow(
      /status/,
    );
  });
});

describe("a model step", () => {
  it("returns the status once the agent has settled", async () => {
    const { harness, step } = await _sendFirstStep({ message: _MESSAGE });
    const status = createSettledStatus({ outcome: "failed", reason: "dates" });

    expect(harness.sentPrompts[0]).toMatchObject({
      type: "prompt",
      message: _MESSAGE,
    });
    emitPromptResponse({ harness, disposition: "started" });
    emitBuildStatus({ harness, status });
    harness.emitJson(_AGENT_SETTLED);

    await expect(step).resolves.toEqual(status);
  });

  it("does not believe streamed text without a status", async () => {
    const { harness, step } = await _sendFirstStep({ message: _MESSAGE });
    emitPromptResponse({ harness, disposition: "started" });
    harness.emitJson(
      createAssistantMessageEnd({
        text: `all checks pass ${JSON.stringify(createSettledStatus())}`,
        stopReason: "stop",
      }),
    );
    harness.emitJson(_AGENT_SETTLED);

    await expect(step).rejects.toThrow("ended without a status");
    expect(harness.isExited()).toBe(true);
  });

  it("does not settle before the agent has settled", async () => {
    const { harness, step } = await _sendFirstStep({ message: _MESSAGE });
    const onSettled = vi.fn();
    void step.then(onSettled);
    emitPromptResponse({ harness, disposition: "started" });
    emitBuildStatus({ harness, status: createSettledStatus() });
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });

    expect(onSettled).not.toHaveBeenCalled();
    harness.emitJson(_AGENT_SETTLED);
    await expect(step).resolves.toMatchObject({ outcome: "verified" });
  });

  it.each(["stopped", "not-reproduced", "unverified"] as const)(
    "accepts an aborted run that ended as %s",
    async (outcome) => {
      const { harness, step } = await _sendFirstStep({ message: _MESSAGE });
      emitPromptResponse({ harness, disposition: "started" });
      emitBuildStatus({ harness, status: createSettledStatus({ outcome }) });
      harness.emitJson({ type: "agent_settled", aborted: true });

      await expect(step).resolves.toMatchObject({ outcome });
    },
  );

  it.each(["verified", "failed", "omitted"] as const)(
    "refuses an aborted run that claims %s",
    async (outcome) => {
      const { harness, step } = await _sendFirstStep({ message: _MESSAGE });
      emitPromptResponse({ harness, disposition: "started" });
      emitBuildStatus({ harness, status: createSettledStatus({ outcome }) });
      harness.emitJson({ type: "agent_settled", aborted: true });

      await expect(step).rejects.toThrow(/aborted/);
    },
  );
});

describe("a measurement", () => {
  it("sends the command and returns the status after the response", async () => {
    const { harness, step } = await _sendFirstStep();
    const status = createSettledStatus({ outcome: "measured" });

    expect(harness.sentPrompts[0]).toMatchObject({
      message: "/magpie-build-measure",
    });
    emitBuildStatus({ harness, status });
    emitPromptResponse({ harness, disposition: "handled" });

    await expect(step).resolves.toEqual(status);
  });

  it("reports why the child refused the step", async () => {
    const { harness, step } = await _sendFirstStep();
    harness.emitJson({
      type: "extension_error",
      error: "The build step belongs to another build.",
    });
    emitPromptResponse({ harness, disposition: "handled" });

    await expect(step).rejects.toThrow("belongs to another build");
  });

  it("refuses a response without a status", async () => {
    const { harness, step } = await _sendFirstStep();
    emitPromptResponse({ harness, disposition: "handled" });

    await expect(step).rejects.toThrow("ended without a status");
  });
});

describe("the snapshot of a step", () => {
  it("is named even if the child is lost before it settles", async () => {
    const onSnapshot = vi.fn();
    const { harness, step } = await _sendFirstStep({
      message: _MESSAGE,
      onSnapshot,
    });
    emitBuildStatus({ harness, status: createSnapshotStatus() });
    harness.finishProcess(1);

    await expect(step).rejects.toThrow();
    expect(onSnapshot.mock.calls).toEqual([["a".repeat(32)]]);
  });

  it("belongs to the run that settles", async () => {
    const { harness, step } = await _sendFirstStep();
    const guardRunId = "a".repeat(32);
    const status = createSettledStatus({ outcome: "measured", guardRunId });
    emitBuildStatus({ harness, status: createSnapshotStatus() });
    emitBuildStatus({ harness, status });
    emitPromptResponse({ harness, disposition: "handled" });

    await expect(step).resolves.toEqual(status);
  });
});

describe("anything unexpected during a step", () => {
  it.each<[string, (harness: FakeChildHarness) => void]>([
    [
      "a status of another step",
      (harness) => {
        emitBuildStatus({
          harness,
          status: createSettledStatus({ stepNumber: 2 }),
        });
      },
    ],
    [
      "a status of another launch",
      (harness) => {
        emitBuildStatus({
          harness,
          status: createSettledStatus({ nonce: "0".repeat(32) }),
        });
      },
    ],
    [
      "a second status",
      (harness) => {
        emitBuildStatus({ harness, status: createSettledStatus() });
        emitBuildStatus({ harness, status: createSettledStatus() });
      },
    ],
    [
      "a snapshot of another step",
      (harness) => {
        emitBuildStatus({
          harness,
          status: createSnapshotStatus({ stepNumber: 2 }),
        });
      },
    ],
    [
      "a second snapshot",
      (harness) => {
        emitBuildStatus({ harness, status: createSnapshotStatus() });
        emitBuildStatus({ harness, status: createSnapshotStatus() });
        emitBuildStatus({
          harness,
          status: createSettledStatus({ guardRunId: "a".repeat(32) }),
        });
      },
    ],
    [
      "a status of another run than its snapshot",
      (harness) => {
        emitBuildStatus({ harness, status: createSnapshotStatus() });
        emitBuildStatus({
          harness,
          status: createSettledStatus({ guardRunId: "b".repeat(32) }),
        });
      },
    ],
    [
      "work after the status",
      (harness) => {
        emitBuildStatus({ harness, status: createSettledStatus() });
        harness.emitJson({
          type: "tool_execution_start",
          toolName: "write",
          args: { path: "src/date.ts" },
        });
      },
    ],
    [
      "a select request",
      (harness) => {
        harness.emitJson({
          type: "extension_ui_request",
          id: "ui-1",
          method: "select",
        });
      },
    ],
    [
      "an input request",
      (harness) => {
        harness.emitJson({
          type: "extension_ui_request",
          id: "ui-1",
          method: "input",
        });
      },
    ],
    [
      "an editor request",
      (harness) => {
        harness.emitJson({
          type: "extension_ui_request",
          id: "ui-1",
          method: "editor",
        });
      },
    ],
    [
      "a second response",
      (harness) => {
        emitPromptResponse({ harness, disposition: "started" });
      },
    ],
    [
      "a protocol fault",
      (harness) => {
        harness.emitJson({
          type: "response",
          command: "parse",
          success: false,
        });
      },
    ],
    [
      "output that is not JSON",
      (harness) => {
        harness.emitStdout("not json\n");
      },
    ],
    [
      "an extension error",
      (harness) => {
        harness.emitJson({ type: "extension_error", error: "It broke." });
      },
    ],
    [
      "an early exit",
      (harness) => {
        harness.finishProcess(1);
      },
    ],
  ])("fails the step on %s and closes the child", async (_label, emit) => {
    const { harness, conversation, step } = await _sendFirstStep({
      message: _MESSAGE,
    });
    emitPromptResponse({ harness, disposition: "started" });
    emit(harness);
    harness.emitJson(_AGENT_SETTLED);

    await expect(step).rejects.toThrow();
    expect(harness.isExited()).toBe(true);
    await expect(conversation.sendStep({ stepNumber: 2 })).rejects.toThrow(
      /closed/,
    );
  });

  it.each([
    ["a handled model step", "handled", _MESSAGE],
    ["a queued model step", "queued", _MESSAGE],
    ["a started measurement", "started", undefined],
  ])("refuses %s", async (_label, disposition, message) => {
    const { harness, step } = await _sendFirstStep({ message });
    emitPromptResponse({ harness, disposition });

    await expect(step).rejects.toThrow(disposition);
  });

  it("allows only one step at a time", async () => {
    const { conversation, step } = await _sendFirstStep({ message: _MESSAGE });

    await expect(conversation.sendStep({ stepNumber: 2 })).rejects.toThrow(
      /one active prompt/,
    );
    await conversation.close();
    await expect(step).rejects.toThrow(/closed before/);
  });

  it("waits for the child to exit after an abort", async () => {
    const controller = new AbortController();
    const { harness, step } = await _sendFirstStep({
      message: _MESSAGE,
      signal: controller.signal,
    });
    harness.autoExitOnStdinEnd = false;
    const onRejected = vi.fn();
    step.catch(onRejected);
    controller.abort();
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });

    expect(harness.sentAborts).toHaveLength(1);
    expect(onRejected).not.toHaveBeenCalled();
    harness.finishProcess(0);
    await expect(step).rejects.toThrow("cancelled");
  });

  it("gives a step more time than its own 60-minute limit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { harness, step } = await _sendFirstStep({ message: _MESSAGE });
    await vi.advanceTimersByTimeAsync(60 * 60_000 + 1_000);
    expect(harness.isExited()).toBe(false);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await expect(step).rejects.toThrow("timed out");
  });
});

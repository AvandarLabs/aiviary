import { afterEach, describe, expect, it, vi } from "vitest";
import type { FakeChildHarness } from "../../../planning/conversation/__tests__/createFakeChild.ts";
import {
  emitBuildStatus,
  emitPromptResponse,
  createSettledStatus,
  createSnapshotStatus,
  BUILD_TEST_MESSAGE,
  AGENT_SETTLED_EVENT,
  sendFirstStep,
} from "./buildConversationTestHelpers.ts";

afterEach(() => {
  vi.useRealTimers();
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
    const { harness, conversation, step } = await sendFirstStep({
      message: BUILD_TEST_MESSAGE,
    });
    emitPromptResponse({ harness, disposition: "started" });
    emit(harness);
    harness.emitJson(AGENT_SETTLED_EVENT);

    await expect(step).rejects.toThrow();
    expect(harness.isExited()).toBe(true);
    await expect(conversation.sendStep({ stepNumber: 2 })).rejects.toThrow(
      /closed/,
    );
  });

  it.each([
    ["a handled model step", "handled", BUILD_TEST_MESSAGE],
    ["a queued model step", "queued", BUILD_TEST_MESSAGE],
    ["a started measurement", "started", undefined],
  ])("refuses %s", async (_label, disposition, message) => {
    const { harness, step } = await sendFirstStep({ message });
    emitPromptResponse({ harness, disposition });

    await expect(step).rejects.toThrow(disposition);
  });

  it("allows only one step at a time", async () => {
    const { conversation, step } = await sendFirstStep({
      message: BUILD_TEST_MESSAGE,
    });

    await expect(conversation.sendStep({ stepNumber: 2 })).rejects.toThrow(
      /one active prompt/,
    );
    await conversation.close();
    await expect(step).rejects.toThrow(/closed before/);
  });

  it("waits for the child to exit after an abort", async () => {
    const controller = new AbortController();
    const { harness, step } = await sendFirstStep({
      message: BUILD_TEST_MESSAGE,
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
    const { harness, step } = await sendFirstStep({
      message: BUILD_TEST_MESSAGE,
    });
    await vi.advanceTimersByTimeAsync(60 * 60_000 + 1_000);
    expect(harness.isExited()).toBe(false);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await expect(step).rejects.toThrow("timed out");
  });
});

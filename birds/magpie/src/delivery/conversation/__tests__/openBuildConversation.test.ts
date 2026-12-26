import { afterEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEnd } from "../../../planning/conversation/__tests__/conversationTestHelpers.ts";
import { createFakeChild } from "../../../planning/conversation/__tests__/createFakeChild.ts";
import {
  BUILD_TEST_ID,
  BUILD_TEST_NONCE,
} from "../../buildChild/__tests__/buildChildTestHelpers.ts";
import {
  AGENT_SETTLED_EVENT,
  BUILD_TEST_MESSAGE,
  sendFirstStep,
  createReadyStatus,
  createSettledStatus,
  createSnapshotStatus,
  emitBuildStatus,
  emitPromptResponse,
  openFakeBuild,
  openReadyFakeBuild,
} from "./buildConversationTestHelpers.ts";

afterEach(() => {
  vi.useRealTimers();
});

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
    const { harness, step } = await sendFirstStep({
      message: BUILD_TEST_MESSAGE,
    });
    const status = createSettledStatus({ outcome: "failed", reason: "dates" });

    expect(harness.sentPrompts[0]).toMatchObject({
      type: "prompt",
      message: BUILD_TEST_MESSAGE,
    });
    emitPromptResponse({ harness, disposition: "started" });
    emitBuildStatus({ harness, status });
    harness.emitJson(AGENT_SETTLED_EVENT);

    await expect(step).resolves.toEqual(status);
  });

  it("does not believe streamed text without a status", async () => {
    const { harness, step } = await sendFirstStep({
      message: BUILD_TEST_MESSAGE,
    });
    emitPromptResponse({ harness, disposition: "started" });
    harness.emitJson(
      createAssistantMessageEnd({
        text: `all checks pass ${JSON.stringify(createSettledStatus())}`,
        stopReason: "stop",
      }),
    );
    harness.emitJson(AGENT_SETTLED_EVENT);

    await expect(step).rejects.toThrow("ended without a status");
    expect(harness.isExited()).toBe(true);
  });

  it("does not settle before the agent has settled", async () => {
    const { harness, step } = await sendFirstStep({
      message: BUILD_TEST_MESSAGE,
    });
    const onSettled = vi.fn();
    void step.then(onSettled);
    emitPromptResponse({ harness, disposition: "started" });
    emitBuildStatus({ harness, status: createSettledStatus() });
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });

    expect(onSettled).not.toHaveBeenCalled();
    harness.emitJson(AGENT_SETTLED_EVENT);
    await expect(step).resolves.toMatchObject({ outcome: "verified" });
  });

  it.each(["stopped", "not-reproduced", "unverified"] as const)(
    "accepts an aborted run that ended as %s",
    async (outcome) => {
      const { harness, step } = await sendFirstStep({
        message: BUILD_TEST_MESSAGE,
      });
      emitPromptResponse({ harness, disposition: "started" });
      emitBuildStatus({ harness, status: createSettledStatus({ outcome }) });
      harness.emitJson({ type: "agent_settled", aborted: true });

      await expect(step).resolves.toMatchObject({ outcome });
    },
  );

  it.each(["verified", "failed", "omitted"] as const)(
    "refuses an aborted run that claims %s",
    async (outcome) => {
      const { harness, step } = await sendFirstStep({
        message: BUILD_TEST_MESSAGE,
      });
      emitPromptResponse({ harness, disposition: "started" });
      emitBuildStatus({ harness, status: createSettledStatus({ outcome }) });
      harness.emitJson({ type: "agent_settled", aborted: true });

      await expect(step).rejects.toThrow(/aborted/);
    },
  );
});

describe("a measurement", () => {
  it("sends the command and returns the status after the response", async () => {
    const { harness, step } = await sendFirstStep();
    const status = createSettledStatus({ outcome: "measured" });

    expect(harness.sentPrompts[0]).toMatchObject({
      message: "/magpie-build-measure",
    });
    emitBuildStatus({ harness, status });
    emitPromptResponse({ harness, disposition: "handled" });

    await expect(step).resolves.toEqual(status);
  });

  it("reports why the child refused the step", async () => {
    const { harness, step } = await sendFirstStep();
    harness.emitJson({
      type: "extension_error",
      error: "The build step belongs to another build.",
    });
    emitPromptResponse({ harness, disposition: "handled" });

    await expect(step).rejects.toThrow("belongs to another build");
  });

  it("refuses a response without a status", async () => {
    const { harness, step } = await sendFirstStep();
    emitPromptResponse({ harness, disposition: "handled" });

    await expect(step).rejects.toThrow("ended without a status");
  });
});

describe("the snapshot of a step", () => {
  it("is named even if the child is lost before it settles", async () => {
    const onSnapshot = vi.fn();
    const { harness, step } = await sendFirstStep({
      message: BUILD_TEST_MESSAGE,
      onSnapshot,
    });
    emitBuildStatus({ harness, status: createSnapshotStatus() });
    harness.finishProcess(1);

    await expect(step).rejects.toThrow();
    expect(onSnapshot.mock.calls).toEqual([["a".repeat(32)]]);
  });

  it("belongs to the run that settles", async () => {
    const { harness, step } = await sendFirstStep();
    const guardRunId = "a".repeat(32);
    const status = createSettledStatus({ outcome: "measured", guardRunId });
    emitBuildStatus({ harness, status: createSnapshotStatus() });
    emitBuildStatus({ harness, status });
    emitPromptResponse({ harness, disposition: "handled" });

    await expect(step).resolves.toEqual(status);
  });
});

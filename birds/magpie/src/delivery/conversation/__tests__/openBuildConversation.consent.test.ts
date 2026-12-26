import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakeChild,
  type FakeChildHarness,
} from "../../../planning/conversation/__tests__/createFakeChild.ts";
import type { AskConsent, BuildProgress } from "../buildConversation.types.ts";
import {
  emitBuildStatus,
  emitPromptResponse,
  createSettledStatus,
  openReadyFakeBuild,
} from "./buildConversationTestHelpers.ts";

const _CONFIRM = {
  type: "extension_ui_request",
  id: "ui-7",
  method: "confirm",
  title: "Allow this command?",
  message: "rm -r build",
  timeout: 60_000,
};

afterEach(() => {
  vi.useRealTimers();
});

/** Starts step 1 and returns the child that runs it. */
async function _startStep(
  options: Readonly<{
    askConsent?: AskConsent;
    onProgress?: (progress: BuildProgress) => void;
  }>,
): Promise<{ harness: FakeChildHarness; step: Promise<unknown> }> {
  const harness = createFakeChild();
  const conversation = await openReadyFakeBuild({ ...options, harness });
  const step = conversation.sendStep({ stepNumber: 1, message: "Build T1." });
  step.catch(() => {
    return undefined;
  });
  await harness.waitForSentCommands(1);
  emitPromptResponse({ harness, disposition: "started" });
  return { harness, step };
}

describe("consent in a build conversation", () => {
  it.each<[string, AskConsent, boolean]>([
    [
      "approval",
      async () => {
        return true;
      },
      true,
    ],
    [
      "refusal",
      async () => {
        return false;
      },
      false,
    ],
    [
      "failed question",
      async () => {
        throw new Error("The terminal is gone.");
      },
      false,
    ],
    [
      "question that throws at once",
      () => {
        throw new Error("The terminal is gone.");
      },
      false,
    ],
    [
      "answer that is not a boolean",
      (async () => {
        return "yes";
      }) as unknown as AskConsent,
      false,
    ],
  ])(
    "confirms only on approval, after a(n) %s",
    async (_label, answer, confirmed) => {
      const askConsent = vi.fn(answer);
      const { harness } = await _startStep({ askConsent });
      harness.emitJson(_CONFIRM);
      await harness.waitForSentCommands(2);

      expect(askConsent).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Allow this command?",
          message: "rm -r build",
        }),
      );
      expect(harness.sentCommands[1]).toEqual({
        type: "extension_ui_response",
        id: "ui-7",
        confirmed,
      });
    },
  );

  it("refuses after 60 seconds without an answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let questionSignal: AbortSignal | undefined;
    const { harness } = await _startStep({
      askConsent: ({ signal }) => {
        questionSignal = signal;
        return new Promise(() => {
          return undefined;
        });
      },
    });
    harness.emitJson(_CONFIRM);
    await vi.waitFor(() => {
      expect(questionSignal).toBeDefined();
    });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(harness.sentCommands).toHaveLength(1);
    expect(questionSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    await harness.waitForSentCommands(2);
    expect(harness.sentCommands[1]).toMatchObject({ confirmed: false });
    expect(questionSignal?.aborted).toBe(true);
  });

  it("withdraws the question when the step ends", async () => {
    let questionSignal: AbortSignal | undefined;
    const { harness, step } = await _startStep({
      askConsent: ({ signal }) => {
        questionSignal = signal;
        return new Promise(() => {
          return undefined;
        });
      },
    });
    harness.emitJson(_CONFIRM);
    await vi.waitFor(() => {
      expect(questionSignal).toBeDefined();
    });
    emitBuildStatus({
      harness,
      status: createSettledStatus({ outcome: "stopped" }),
    });
    harness.emitJson({ type: "agent_settled", aborted: true });

    await expect(step).resolves.toMatchObject({ outcome: "stopped" });
    expect(questionSignal?.aborted).toBe(true);
  });

  it("fails on a question between steps, or one that is repeated", async () => {
    const askConsent = vi.fn(async () => {
      return true;
    });
    const idleHarness = createFakeChild();
    await openReadyFakeBuild({ harness: idleHarness, askConsent });
    idleHarness.emitJson(_CONFIRM);
    await vi.waitFor(() => {
      expect(idleHarness.isExited()).toBe(true);
    });
    expect(askConsent).not.toHaveBeenCalled();

    const { harness, step } = await _startStep({ askConsent });
    harness.emitJson(_CONFIRM);
    harness.emitJson(_CONFIRM);
    await expect(step).rejects.toThrow(/confirm/);
    expect(askConsent).toHaveBeenCalledTimes(1);
  });
});

describe("progress of a build step", () => {
  it("reports tools and compaction, but no text or reasoning", async () => {
    const reported: BuildProgress[] = [];
    const { harness, step } = await _startStep({
      onProgress: (progress) => {
        reported.push(progress);
      },
    });
    const emitTool = (toolName: string, args: unknown): void => {
      harness.emitJson({ type: "tool_execution_start", toolName, args });
    };
    emitTool("write", { path: "src/date.ts", content: "SECRET" });
    emitTool("bash", { command: "echo \u001b[31mred\nrm x" });
    emitTool("bash", { command: "x".repeat(5_000) });
    emitTool("ls", undefined);
    harness.emitJson({ type: "compaction_start", reason: "threshold" });
    harness.emitJson({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "SECRET" },
    });
    emitBuildStatus({ harness, status: createSettledStatus() });
    harness.emitJson({ type: "agent_settled", aborted: false });
    await step;

    expect(reported).toHaveLength(5);
    expect(reported[0]).toEqual({
      kind: "tool",
      name: "write",
      target: "src/date.ts",
    });
    expect(reported[1]).toMatchObject({ kind: "tool", name: "bash" });
    expect(reported[3]).toEqual({ kind: "tool", name: "ls" });
    expect(reported[4]).toEqual({ kind: "compaction" });
    const targets = reported.flatMap((progress) => {
      return progress.kind === "tool" ? [progress.target ?? ""] : [];
    });
    expect(targets[1]).toContain("\\nrm x");
    ["\n", "\u001b", "SECRET"].forEach((unsafeText) => {
      expect(targets.join("")).not.toContain(unsafeText);
    });
    expect(targets[2]?.length).toBeLessThan(200);
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { MAX_UNCHANGED_TURNS } from "../bindGuards.types.ts";
import {
  createGuardSuiteTracker,
  createGuardTestHarness,
  createStubCheckpoint,
  createStubWorkspace,
} from "./bindGuardsTestHelpers.ts";
import {
  emitTurnWithTools,
  makeReadToolCallFromPath,
} from "./bindGuardsTurnTestHelpers.ts";

const suite = createGuardSuiteTracker();

afterEach(async () => {
  await suite.cleanupAll();
});

describe("bindGuards assistant repetition and unchanged-turn progress resets", () => {
  it("pins 19 vs 20 unchanged turns, gives no credit for failed/identical/unknown observations, and resets on real changes", async () => {
    const observationsQueue: Array<"unchanged" | "unknown" | "changed"> = [
      "unchanged",
      "unchanged",
      "unknown",
      "changed",
    ];
    const checkpointStub = createStubCheckpoint({
      observeImpl: async () => {
        return observationsQueue.shift() ?? "unchanged";
      },
    });
    const harness = await createGuardTestHarness({
      mode: "rpc",
      bindOverrides: {
        createWorkspaceFn: async () => {
          return createStubWorkspace();
        },
        authorizeFn: async () => {
          return {
            block: false,
            target: { path: "/tmp/a.txt", exists: true },
          };
        },
        captureFn: async () => {
          return checkpointStub.checkpoint;
        },
      },
    });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );
    for (let index = 0; index < 16; index += 1) {
      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: index,
        toolCalls: [
          makeReadToolCallFromPath(`pre-${index}`, `file-${index}.txt`),
        ],
      });
    }
    for (let index = 16; index < 19; index += 1) {
      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: index,
        toolCalls: [
          {
            type: "tool_call",
            toolCallId: `edit-${index}`,
            toolName: "edit",
            input: { path: `f-${index}.txt`, edits: [] },
          },
        ],
      });
    }
    expect(harness.ctxHandle.abort).not.toHaveBeenCalled();

    const dupCall = makeReadToolCallFromPath("dup-1", "same.txt");
    expect(
      await harness.ext.emit("tool_call", dupCall, harness.ctxHandle.ctx),
    ).toBeUndefined();
    expect(
      await harness.ext.emit("tool_call", dupCall, harness.ctxHandle.ctx),
    ).toBeUndefined();
    expect(
      await harness.ext.emit("tool_call", dupCall, harness.ctxHandle.ctx),
    ).toMatchObject({ block: true });
    expect(
      await harness.ext.emit("tool_call", dupCall, harness.ctxHandle.ctx),
    ).toMatchObject({ block: true });
    expect(harness.ctxHandle.abort).not.toHaveBeenCalled();

    await emitTurnWithTools({
      ext: harness.ext,
      ctx: harness.ctxHandle.ctx,
      turnIndex: 19,
      toolCalls: [
        {
          type: "tool_call",
          toolCallId: "real-edit",
          toolName: "edit",
          input: { path: "real.txt", edits: [] },
        },
      ],
    });
    expect(harness.ctxHandle.abort).not.toHaveBeenCalled();
    expect(
      await harness.ext.emit("tool_call", dupCall, harness.ctxHandle.ctx),
    ).toBeUndefined();

    for (let index = 20; index < 20 + MAX_UNCHANGED_TURNS; index += 1) {
      await emitTurnWithTools({
        ext: harness.ext,
        ctx: harness.ctxHandle.ctx,
        turnIndex: index,
        toolCalls: [
          makeReadToolCallFromPath(`post-${index}`, `p-${index}.txt`),
        ],
      });
    }
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
    expect(message).toContain("unchanged tool-turn budget exhausted");
    expect(message).toContain("unchanged=20/20");
    expect(message).toContain("repetition_blocks=2");
  });

  it("returns an empty same-role aborted replacement on final-only match and never prints reasoning", async () => {
    const harness = await createGuardTestHarness({ mode: "print" });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "message_start",
      { type: "message_start", message: { role: "assistant", content: [] } },
      harness.ctxHandle.ctx,
    );

    const secretThinking =
      "TOP-SECRET-REASONING-0123456789abcdefghijklmnopqrstuvwxyzABCDEFG";
    const finalMessage = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: secretThinking.repeat(3) },
        {
          type: "toolCall",
          id: "tc-1",
          name: "write",
          arguments: { path: "x" },
        },
      ],
      stopReason: "toolUse",
    };
    const replacement = await harness.ext.emit(
      "message_end",
      { type: "message_end", message: finalMessage },
      harness.ctxHandle.ctx,
    );
    expect(replacement).toEqual({
      message: {
        ...finalMessage,
        role: "assistant",
        content: [],
        stopReason: "aborted",
        errorMessage: "Request was aborted",
      },
    });
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(harness.reportError.mock.calls)).not.toContain(
      "TOP-SECRET-REASONING",
    );
    expect(harness.reportError.mock.calls[0]?.[0].message).toContain(
      "repeated assistant output detected",
    );
  });

  it("detects streamed thinking repetition on message_update and replaces racing message_end", async () => {
    const harness = await createGuardTestHarness({ mode: "json" });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "message_start",
      { type: "message_start", message: { role: "assistant", content: [] } },
      harness.ctxHandle.ctx,
    );

    const unit =
      "PRIVATE-THOUGHT-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKL";
    const paddedPrefix = Array.from({ length: 120 }, (_unused, index) => {
      return String.fromCharCode(65 + (index % 26));
    }).join("");
    const streamedMessage = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: `${paddedPrefix}${unit.repeat(3)}` },
      ],
      stopReason: "toolUse",
    };
    await harness.ext.emit(
      "message_update",
      {
        type: "message_update",
        message: streamedMessage,
        assistantMessageEvent: { type: "thinking_delta" },
      },
      harness.ctxHandle.ctx,
    );
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    const replacement = await harness.ext.emit(
      "message_end",
      { type: "message_end", message: streamedMessage },
      harness.ctxHandle.ctx,
    );
    expect(replacement).toEqual({
      message: {
        ...streamedMessage,
        role: "assistant",
        content: [],
        stopReason: "aborted",
        errorMessage: "Request was aborted",
      },
    });
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportError).toHaveBeenCalledTimes(1);
    expect(harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(harness.reportError.mock.calls)).not.toContain(
      "PRIVATE-THOUGHT",
    );
  });

  it("counts safety denials separately from loop blocks and stops mixed batches on the 3rd loop block", async () => {
    const harness = await createGuardTestHarness({
      mode: "rpc",
      bindOverrides: {
        createWorkspaceFn: async () => {
          return createStubWorkspace();
        },
        authorizeFn: async () => {
          return { block: true, reason: "Refused protected path." };
        },
      },
    });
    suite.trackSession(harness.session);

    await harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      harness.ctxHandle.ctx,
    );

    for (let index = 0; index < 3; index += 1) {
      expect(
        await harness.ext.emit(
          "tool_call",
          {
            type: "tool_call",
            toolCallId: `safe-${index}`,
            toolName: "write",
            input: { path: `.env.${index}`, content: "SECRET=1" },
          },
          harness.ctxHandle.ctx,
        ),
      ).toMatchObject({ block: true });
    }
    expect(harness.ctxHandle.abort).not.toHaveBeenCalled();

    const dupRead = makeReadToolCallFromPath("dup", "a.txt");
    expect(
      await harness.ext.emit("tool_call", dupRead, harness.ctxHandle.ctx),
    ).toBeUndefined();
    expect(
      await harness.ext.emit("tool_call", dupRead, harness.ctxHandle.ctx),
    ).toBeUndefined();
    expect(
      await harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("other", "b.txt"),
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(
      await harness.ext.emit("tool_call", dupRead, harness.ctxHandle.ctx),
    ).toMatchObject({ block: true });
    expect(
      await harness.ext.emit("tool_call", dupRead, harness.ctxHandle.ctx),
    ).toMatchObject({ block: true });
    expect(
      await harness.ext.emit("tool_call", dupRead, harness.ctxHandle.ctx),
    ).toMatchObject({ block: true, terminate: true });
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    expect(
      await harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: "marker",
          toolName: "write",
          input: { path: "marker.txt", content: "nope" },
        },
        harness.ctxHandle.ctx,
      ),
    ).toMatchObject({ block: true, terminate: true });

    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    const message = harness.reportError.mock.calls[0]?.[0].message ?? "";
    expect(message).toContain("repetition_blocks=3, safety_blocks=3");
    expect(message).not.toContain("SECRET=1");
  });
});

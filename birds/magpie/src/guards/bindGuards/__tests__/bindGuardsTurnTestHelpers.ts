import type {
  ToolCallEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import type { GuardTestExtension } from "./bindGuardsTestHelpers.ts";

/** Options for emitting one synthetic turn with optional tool calls. */
export type EmitTurnWithToolsOptions = {
  ext: GuardTestExtension;
  ctx: Record<string, unknown>;
  turnIndex: number;
  toolCalls?: readonly ToolCallEvent[];
  toolResultCount?: number;
  messageStopReason?: "stop" | "toolUse" | "aborted" | "error" | "length";
  shouldContinue?: boolean;
};

/** Builds synthetic `toolResult` list for `turn_end` fixtures. */
function _makeSyntheticToolResults(
  options: Readonly<{ turnIndex: number; count: number }>,
): Array<Record<string, unknown>> {
  return Array.from({ length: options.count }, (_unused, index) => {
    return {
      role: "toolResult",
      toolCallId: `tr-${options.turnIndex}-${index}`,
      toolName: "read",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 0,
    };
  });
}

/** Emits one turn (`turn_start` -> optional `tool_call`s -> `turn_end`). */
export async function emitTurnWithTools(
  options: Readonly<EmitTurnWithToolsOptions>,
): Promise<unknown[]> {
  const {
    ext,
    ctx,
    turnIndex,
    toolCalls = [],
    toolResultCount = toolCalls.length,
    messageStopReason = toolResultCount > 0 ? "toolUse" : "stop",
    shouldContinue = false,
  } = options;
  await ext.emit(
    "turn_start",
    { type: "turn_start", turnIndex, timestamp: 0 },
    ctx,
  );
  const toolOutcomes: unknown[] = [];
  for (const toolCall of toolCalls) {
    toolOutcomes.push(await ext.emit("tool_call", toolCall, ctx));
  }
  await ext.emit(
    "turn_end",
    {
      type: "turn_end",
      turnIndex,
      message: {
        role: "assistant",
        content: [],
        stopReason: messageStopReason,
      },
      toolResults: _makeSyntheticToolResults({
        turnIndex,
        count: toolResultCount,
      }),
      messageEntryId: `msg-${turnIndex}`,
      toolResultEntryIds: [],
      entries: [],
      continue: shouldContinue,
      outcome: "completed",
    },
    ctx,
  );
  return toolOutcomes;
}

/** Builds a stock `read` `ToolCallEvent` with a unique path. */
export function makeReadToolCallFromPath(
  id: string,
  path: string,
): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: id,
    toolName: "read",
    input: { path },
  };
}

/** Builds a stock `read` `ToolResultEvent`. */
export function makeReadToolResultFromPath(
  id: string,
  path: string,
  isError = false,
): ToolResultEvent {
  return {
    type: "tool_result",
    toolCallId: id,
    toolName: "read",
    input: { path },
    content: [{ type: "text", text: "content" }],
    details: undefined,
    isError,
  };
}

import type {
  ToolExecutionUpdateEvent,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import type { BashResultEvent } from "../bashAnalysisHelpers.ts";

/** Options for synthesizing one bash `ToolResultEvent` in unit tests. */
export type CreateBashResultOptions = {
  toolCallId: string;
  text: string;
  isError?: boolean;
  details?: BashResultEvent["details"];
  structuredContent?: BashResultEvent["structuredContent"];
  usage?: BashResultEvent["usage"];
};

/** Returns a deterministic token-usage payload for bash result tests. */
export function createSampleUsage(): NonNullable<BashResultEvent["usage"]> {
  return {
    input: 120,
    output: 34,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 154,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}

/** Synthesizes one bash `tool_execution_update` event carrying spill details. */
export function makeBashUpdateFromOptions(
  options: Readonly<{
    toolCallId: string;
    fullOutputPath?: string;
    fullOutputError?: string;
  }>,
): ToolExecutionUpdateEvent {
  return {
    type: "tool_execution_update",
    toolCallId: options.toolCallId,
    toolName: "bash",
    args: { command: "echo test" },
    partialResult: {
      content: [{ type: "text", text: "partial tail" }],
      details: {
        ...(options.fullOutputPath !== undefined
          ? { fullOutputPath: options.fullOutputPath }
          : {}),
        ...(options.fullOutputError !== undefined
          ? { fullOutputError: options.fullOutputError }
          : {}),
      },
    },
  };
}

/** Reads the first text block from a tool result or returns `undefined`. */
export function readResultText(
  result: Readonly<ToolResultEventResult | ToolResultEvent> | undefined,
): string | undefined {
  const firstBlock = result?.content?.[0];
  return firstBlock?.type === "text" ? firstBlock.text : undefined;
}

/** Reads `details.fullOutputPath` from a tool result when it is a string. */
export function readResultFullOutputPath(
  result: Readonly<ToolResultEventResult> | undefined,
): string | undefined {
  const details = result?.details;
  if (typeof details !== "object" || details === null) {
    return undefined;
  }
  const pathValue =
    "fullOutputPath" in details ? details.fullOutputPath : undefined;
  return typeof pathValue === "string" ? pathValue : undefined;
}

/** Synthesizes one bash `ToolResultEvent` for `createShell` unit tests. */
export function makeBashResultFromOptions(
  options: Readonly<CreateBashResultOptions>,
): BashResultEvent {
  return {
    type: "tool_result",
    toolName: "bash",
    toolCallId: options.toolCallId,
    input: { command: "echo test" },
    content: [{ type: "text", text: options.text }],
    details: options.details,
    ...(options.structuredContent !== undefined
      ? { structuredContent: options.structuredContent }
      : {}),
    isError: options.isError ?? false,
    ...(options.usage !== undefined ? { usage: options.usage } : {}),
  };
}

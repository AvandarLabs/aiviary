import type { Finding } from "../../records/records.types.ts";
import type { VisibleReadTracker } from "../citations.types.ts";

/** Options for recording one paired stock `read` start and end event. */
export type RecordStockReadOptions = {
  tracker: VisibleReadTracker;
  toolCallId: string;
  path: string;
  offset?: number;
  limit?: number;
  text: string;
  isError?: boolean;
  details?: Record<string, unknown>;
  content?: unknown[];
};

/** Builds one valid `Finding` fixture with optional field overrides. */
export function createFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    observation: "parseDate returns null for invalid input.",
    path: "src/date.ts",
    line: 1,
    excerpt: "return null",
    ...overrides,
  };
}

/** Records one paired `tool_execution_start` and `tool_execution_end`. */
export function recordStockRead(
  options: Readonly<RecordStockReadOptions>,
): void {
  const args: Record<string, unknown> = {
    path: options.path,
    ...(options.offset !== undefined ? { offset: options.offset } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  };
  options.tracker.recordToolExecutionStart({
    type: "tool_execution_start",
    toolCallId: options.toolCallId,
    toolName: "read",
    args,
  });
  options.tracker.recordToolExecutionEnd({
    type: "tool_execution_end",
    toolCallId: options.toolCallId,
    toolName: "read",
    isError: options.isError ?? false,
    result: {
      content: options.content ?? [{ type: "text", text: options.text }],
      ...(options.details !== undefined ? { details: options.details } : {}),
    },
  });
}

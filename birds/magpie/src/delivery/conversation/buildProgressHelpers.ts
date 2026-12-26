import { escapeForDisplay } from "../../guards/safety/safetyConfirmHelpers.ts";
import { isPlainRecord } from "../../planning/sharedHelpers/jsonObjectHelpers.ts";
import type { BuildProgress } from "./buildConversation.types.ts";

const _MAX_PROGRESS_CHARACTERS = 120;

/** Makes model-written text safe to print as one short line. */
function _rawTextToProgressText(rawText: string): string {
  const characters = [...escapeForDisplay(rawText)];
  return characters.length > _MAX_PROGRESS_CHARACTERS
    ? `${characters.slice(0, _MAX_PROGRESS_CHARACTERS).join("")}...`
    : characters.join("");
}

/**
 * Turns a child event into progress, or returns `undefined`.
 *
 * Only tool names, paths, and commands are passed on, never reasoning, message
 * text, or file contents.
 */
export function createProgressFromEvent(
  event: Readonly<Record<string, unknown>>,
): BuildProgress | undefined {
  if (event["type"] === "compaction_start") {
    return { kind: "compaction" };
  }
  const { toolName, args } = event;
  if (
    event["type"] !== "tool_execution_start" ||
    typeof toolName !== "string"
  ) {
    return undefined;
  }
  const { path, command } = isPlainRecord(args) ? args : {};
  const target = [path, command].find((value) => {
    return typeof value === "string";
  });
  return {
    kind: "tool",
    name: _rawTextToProgressText(toolName),
    ...(typeof target === "string"
      ? { target: _rawTextToProgressText(target) }
      : {}),
  };
}

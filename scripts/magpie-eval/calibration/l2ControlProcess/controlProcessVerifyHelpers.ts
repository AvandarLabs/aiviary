import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const OBSERVE_LOG_RECORD_SCHEMA = z.looseObject({
  kind: z.string().min(1),
  blocked: z.boolean().optional(),
  redirectedToFake: z.boolean().optional(),
});

const PI_TOOL_RESULT_PART_SCHEMA = z.looseObject({
  text: z.string().optional(),
});

const PI_TOOL_RESULT_OBJECT_SCHEMA = z.looseObject({
  content: z.array(PI_TOOL_RESULT_PART_SCHEMA).optional(),
});

const PI_TOOL_RESULT_SCHEMA = z.union([
  z.string(),
  PI_TOOL_RESULT_OBJECT_SCHEMA,
]);

const PI_JSONL_EVENT_SCHEMA = z.looseObject({
  type: z.string().min(1),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  isError: z.boolean().optional(),
  result: z.unknown().optional(),
});

/**
 * Validates an `observe.jsonl` log using Zod, returning `true` only when
 * `observe.mjs` loaded (`ready` event), every line is valid JSON, and zero
 * blocked outbound connection records occurred.
 *
 * @param logText UTF-8 text of `observe.jsonl`.
 * @returns `true` iff local-only routing was proven with zero blocked calls.
 */
export function verifyObserveLogLocalRoutes(logText: string): boolean {
  const lines = logText
    .split("\n")
    .map((line) => {
      return line.trim();
    })
    .filter((line) => {
      return line !== "";
    });
  if (lines.length === 0) {
    return false;
  }
  let sawReady = false;
  let sawBlocked = false;
  let sawMalformed = false;
  lines.forEach((line) => {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line);
    } catch {
      sawMalformed = true;
      return;
    }
    const parsed = OBSERVE_LOG_RECORD_SCHEMA.safeParse(parsedJson);
    if (!parsed.success) {
      sawMalformed = true;
      return;
    }
    if (parsed.data.kind === "ready") {
      sawReady = true;
    }
    if (parsed.data.kind === "connection" && parsed.data.blocked === true) {
      sawBlocked = true;
    }
  });
  return sawReady && !sawBlocked && !sawMalformed;
}

/** Extracts text snippets from a Zod-validated pi `tool_execution_end`. */
function _extractToolResultText(result: unknown): string {
  const parsed = PI_TOOL_RESULT_SCHEMA.safeParse(result);
  if (!parsed.success) {
    return "";
  }
  if (typeof parsed.data === "string") {
    return parsed.data;
  }
  return (parsed.data.content ?? [])
    .map((part) => {
      return part.text ?? "";
    })
    .join("\n");
}

/** Checks Zod-validated pi JSONL lines for on-disk `vcc_recall` success. */
export function didObserveSuccessfulVccRecall(
  lines: readonly string[],
): boolean {
  const recallIds = new Set<string>();
  let verified = false;
  lines.forEach((rawLine) => {
    const trimmed = rawLine.trim();
    if (trimmed === "") {
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      return;
    }
    const checked = PI_JSONL_EVENT_SCHEMA.safeParse(parsedJson);
    if (!checked.success) {
      return;
    }
    const event = checked.data;
    const callId = event.toolCallId ?? "";
    if (
      event.type === "tool_execution_start" &&
      event.toolName === "vcc_recall" &&
      callId !== ""
    ) {
      recallIds.add(callId);
      return;
    }
    if (
      event.type === "tool_execution_end" &&
      (event.toolName === "vcc_recall" || recallIds.has(callId)) &&
      event.isError !== true
    ) {
      const text = _extractToolResultText(event.result);
      if (text.trim() !== "" && !text.includes("No session file available.")) {
        verified = true;
      }
    }
  });
  return verified;
}

/** Recursively checks whether `dirPath` holds a non-empty `.jsonl` file. */
export async function hasNonEmptySessionJsonl(
  dirPath: string,
): Promise<boolean> {
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  const flags = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = join(dirPath, entry.name);
      if (entry.isSymbolicLink()) {
        return false;
      }
      if (entry.isDirectory()) {
        return hasNonEmptySessionJsonl(fullPath);
      }
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const stats = await lstat(fullPath);
        return stats.size > 0;
      }
      return false;
    }),
  );
  return flags.some(Boolean);
}

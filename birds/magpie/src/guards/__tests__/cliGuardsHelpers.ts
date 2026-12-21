import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type {
  CliEndpointHandler,
  CliEndpointResponse,
  CliFixture,
  CliHttpRequest,
  CliServerHandlers,
  CliSseToolCall,
  RpcDriverEvent,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  createSseChatResponse,
  estimateChatPayloadTokens,
} from "../../runtime/__tests__/cliFixture/cliFixtureSseHelpers.ts";
import { createCliFixture } from "../../runtime/__tests__/cliFixture/createCliFixture.ts";
import { createFollowUpTextResponse } from "../../runtime/__tests__/cliIntegritySseHelpers.ts";

/** Options for building a tool-call SSE response with valid input usage. */
export type GuardToolTurnOptions = {
  body: unknown;
  toolCall?: Readonly<CliSseToolCall>;
  toolCalls?: readonly CliSseToolCall[];
  text?: string;
  thinking?: string;
  finishReason?: "stop" | "tool_calls" | "length";
};

/** Parsed guard checkpoint manifest returned by test inspection helpers. */
export type ParsedCheckpointManifest = {
  version: number;
  cwd: string;
  sourceMode: "git" | "plain";
  omissions: Record<string, number>;
  entries: Array<
    | { path: string; status: "absent" }
    | {
        path: string;
        status: "present";
        id: string;
        mode: string;
        size: number;
        sha256: string;
      }
  >;
};

/** Options for building a `read` tool-call descriptor. */
export type ReadToolCallOptions = {
  id: string;
  path: string;
  offset?: number;
  limit?: number;
};

/** Options for building a stock `edit` tool-call descriptor. */
export type EditToolCallOptions = {
  id: string;
  path: string;
  oldText: string;
  newText: string;
};

/** One scripted turn callback used by `createScriptedChatHandler`. */
export type ScriptedChatStep = (
  request: Readonly<CliHttpRequest>,
) => CliEndpointResponse | Promise<CliEndpointResponse>;

const _MANIFEST_ENTRY_SCHEMA = z.union([
  z.object({
    path: z.string(),
    status: z.literal("absent"),
  }),
  z.object({
    path: z.string(),
    status: z.literal("present"),
    id: z.string(),
    mode: z.string(),
    size: z.number(),
    sha256: z.string(),
  }),
]);

const _CHECKPOINT_MANIFEST_SCHEMA = z.object({
  version: z.number(),
  cwd: z.string(),
  sourceMode: z.enum(["git", "plain"]),
  omissions: z.record(z.string(), z.number()),
  entries: z.array(_MANIFEST_ENTRY_SCHEMA),
});

/** Creates a disposable fixture and registers it in `tracked` for cleanup. */
export async function createTrackedFixture(
  tracked: CliFixture[],
  options: Readonly<{
    initialResident?: "warm" | "cold";
    handlers?: Readonly<CliServerHandlers>;
  }> = {},
): Promise<CliFixture> {
  const fixture = await createCliFixture({
    initialResident: options.initialResident ?? "warm",
    handlers: options.handlers,
  });
  tracked.push(fixture);
  return fixture;
}

/** Closes every fixture in `tracked` and empties the array. */
export async function closeTrackedFixtures(
  tracked: CliFixture[],
): Promise<void> {
  await Promise.all(
    tracked.splice(0).map((fixture) => {
      return fixture.close();
    }),
  );
}

/** Builds a valid SSE tool-call or assistant turn matching `options.body`. */
export function createGuardSseTurn(
  options: Readonly<GuardToolTurnOptions>,
): CliEndpointResponse {
  const tokens = estimateChatPayloadTokens(options.body);
  return createSseChatResponse({
    text: options.text,
    thinking: options.thinking,
    toolCall: options.toolCall,
    toolCalls: options.toolCalls,
    finishReason: options.finishReason,
    includeNullIntermediateUsage: true,
    usagePlacement: "final-frame",
    usage: {
      prompt_tokens: tokens,
      completion_tokens: 12,
      total_tokens: tokens + 12,
    },
  });
}

/** Wraps a chat handler with a hard call cap so missed stops fail promptly. */
export function createCappedChatHandler(
  options: Readonly<{
    maxCalls: number;
    handle: CliEndpointHandler;
  }>,
): CliEndpointHandler {
  return (request, context) => {
    if (context.callIndex >= options.maxCalls) {
      return {
        status: 400,
        headers: { "x-should-retry": "false" },
        body: {
          error: `Test cap exceeded: unexpected chat call ${context.callIndex + 1}`,
        },
      };
    }
    return options.handle(request, context);
  };
}

/** Dispatches ordered scripted chat steps and rejects any extra requests. */
export function createScriptedChatHandler(
  steps: readonly ScriptedChatStep[],
): CliEndpointHandler {
  return createCappedChatHandler({
    maxCalls: steps.length,
    handle: (request, context) => {
      const step = steps[context.callIndex];
      return step === undefined ? undefined : step(request);
    },
  });
}

/** Creates one scripted chat step returning a single tool-call SSE turn. */
export function createToolCallStep(
  toolCall: Readonly<CliSseToolCall>,
): ScriptedChatStep {
  return (req) => {
    return createGuardSseTurn({ body: req.body, toolCall });
  };
}

/** Creates one scripted chat step returning a multi-call batch SSE turn. */
export function createToolBatchStep(
  toolCalls: readonly CliSseToolCall[],
): ScriptedChatStep {
  return (req) => {
    return createGuardSseTurn({ body: req.body, toolCalls });
  };
}

/** Creates one scripted chat step returning a verified final text reply. */
export function createTextReplyStep(text: string): ScriptedChatStep {
  return (req) => {
    return createFollowUpTextResponse({ body: req.body, text });
  };
}

/** Builds a `read` tool-call descriptor for `path` with optional paging. */
export function buildReadToolCall(
  options: Readonly<ReadToolCallOptions>,
): CliSseToolCall {
  const args: Record<string, unknown> = { path: options.path };
  if (options.offset !== undefined) {
    args["offset"] = options.offset;
  }
  if (options.limit !== undefined) {
    args["limit"] = options.limit;
  }
  return {
    id: options.id,
    name: "read",
    argumentsJson: JSON.stringify(args),
  };
}

/** Builds a `write` tool-call descriptor for `path` and `content`. */
export function buildWriteToolCall(
  options: Readonly<{ id: string; path: string; content: string }>,
): CliSseToolCall {
  return {
    id: options.id,
    name: "write",
    argumentsJson: JSON.stringify({
      path: options.path,
      content: options.content,
    }),
  };
}

/** Builds a stock `edit` tool-call descriptor using `{ path, edits }`. */
export function buildEditToolCall(
  options: Readonly<EditToolCallOptions>,
): CliSseToolCall {
  return {
    id: options.id,
    name: "edit",
    argumentsJson: JSON.stringify({
      path: options.path,
      edits: [{ oldText: options.oldText, newText: options.newText }],
    }),
  };
}

/** Builds a `bash` tool-call descriptor with an optional timeout in seconds. */
export function buildBashToolCall(
  options: Readonly<{ id: string; command: string; timeout?: unknown }>,
): CliSseToolCall {
  const args: Record<string, unknown> = { command: options.command };
  if (options.timeout !== undefined) {
    args["timeout"] = options.timeout;
  }
  return {
    id: options.id,
    name: "bash",
    argumentsJson: JSON.stringify(args),
  };
}

/** Returns true for an RPC `extension_ui_request` asking for confirmation. */
export function isConfirmRequest(event: Readonly<RpcDriverEvent>): boolean {
  return (
    event["type"] === "extension_ui_request" && event["method"] === "confirm"
  );
}

/** Lists every `run-*` directory stored under `<birdHome>/guards`. */
export async function listGuardRunDirectories(
  birdHome: string,
): Promise<string[]> {
  const guardsDir = join(birdHome, "guards");
  const entries = await readdir(guardsDir).catch(() => {
    return [];
  });
  return entries
    .filter((entry) => {
      return entry.startsWith("run-");
    })
    .sort()
    .map((entry) => {
      return join(guardsDir, entry);
    });
}

/** Reads and validates `manifest.json` inside one guard run directory. */
export async function readCheckpointManifest(
  runDirectory: string,
): Promise<ParsedCheckpointManifest> {
  const raw = await readFile(join(runDirectory, "manifest.json"), "utf8");
  return _CHECKPOINT_MANIFEST_SCHEMA.parse(JSON.parse(raw));
}

/** Extracts the `tool_execution_end` event matching `toolCallId`. */
export function findToolExecutionEnd(
  events: ReadonlyArray<Readonly<Record<string, unknown>>>,
  toolCallId: string,
): Record<string, unknown> | undefined {
  return events.find((event) => {
    return (
      event["type"] === "tool_execution_end" &&
      event["toolCallId"] === toolCallId
    );
  });
}

/** Extracts text concatenated from a `tool_execution_end` event result. */
export function readToolResultText(
  event: Readonly<Record<string, unknown>> | undefined,
): string {
  const result = event?.["result"] as Record<string, unknown> | undefined;
  const content = result?.["content"];
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((block) => {
      const record = block as Record<string, unknown>;
      return record["type"] === "text" && typeof record["text"] === "string"
        ? [record["text"]]
        : [];
    })
    .join("");
}

/** Measures added UTF-8 bytes and estimated tokens of `fragment` in a turn. */
export function measureAddedToolContentContext(
  options: Readonly<{ body: unknown; fragment?: string }>,
): { addedBytes: number; addedTokens: number; toolContent: string } {
  const bodyRecord = options.body as Record<string, unknown>;
  const messages = bodyRecord["messages"] as Array<Record<string, unknown>>;
  const lastMessage = messages.at(-1);
  const toolContent =
    typeof lastMessage?.["content"] === "string" ? lastMessage["content"] : "";
  const reducedContent =
    options.fragment === undefined
      ? ""
      : toolContent.replace(options.fragment, "");
  const baselineBody = {
    ...bodyRecord,
    messages: [
      ...messages.slice(0, -1),
      { ...lastMessage, content: reducedContent },
    ],
  };
  return {
    addedBytes:
      Buffer.byteLength(toolContent, "utf8") -
      Buffer.byteLength(reducedContent, "utf8"),
    addedTokens:
      estimateChatPayloadTokens(bodyRecord) -
      estimateChatPayloadTokens(baselineBody),
    toolContent,
  };
}

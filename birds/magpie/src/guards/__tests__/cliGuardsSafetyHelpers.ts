import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import type {
  CliFixture,
  RpcSessionDriver,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { estimateChatPayloadTokens } from "../../runtime/__tests__/cliFixture/cliFixtureSseHelpers.ts";
import { isAgentSettled } from "../../runtime/__tests__/cliIntegrityRpcHelpers.ts";
import {
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  createTrackedFixture,
  findToolExecutionEnd,
  isConfirmRequest,
  isRecord,
  makeBashToolCallFromOptions,
  makeWriteToolCallFromOptions,
  type ScriptedChatStep,
} from "./cliGuardsHelpers.ts";

/** Maximum UTF-8 byte length permitted for one repair feedback message. */
export const MAX_REPAIR_FEEDBACK_BYTES = 4_096;

const _EXPECTED_MESSAGES_SHA256 =
  "01e0f934bc1c699d14087a24a18af269ad722a7c3a13a14f620d322d9ee5bb38";
const _EXPECTED_TOOLS_SHA256 =
  "f61d08e0ac0e79d92309fb8a0d85dc2719a95a25b32af95293a6bfd9531131bf";
const _EXPECTED_TOOL_ORDER = [
  "read",
  "bash",
  "edit",
  "write",
  "vcc_recall",
] as const;
const _EXPECTED_NORMALIZED_PAYLOAD_BYTES = 8_082;
const _EXPECTED_NORMALIZED_PAYLOAD_TOKENS = 2_021;

/** Computes lowercase SHA-256 hex digest of UTF-8 text. */
function _sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Replaces canonical then literal fixture root paths with `<root>`. */
async function _normalizeMessagesWithRoot(
  options: Readonly<{ fixtureRoot: string; messages: unknown }>,
): Promise<string> {
  const canonicalRoot = await realpath(options.fixtureRoot);
  return JSON.stringify(options.messages)
    .replaceAll(canonicalRoot, "<root>")
    .replaceAll(options.fixtureRoot, "<root>");
}

type RpcConfirmPromptOptions = {
  rpc: RpcSessionDriver;
  id: string;
  message: string;
  confirmed: boolean;
};

/** Sends one RPC prompt, replies to its confirm dialog, and awaits settle. */
export async function runRpcConfirmPrompt(
  options: Readonly<RpcConfirmPromptOptions>,
): Promise<Record<string, unknown>> {
  const cursor = options.rpc.getEvents().length;
  const promptPromise = options.rpc.sendCommand({
    id: options.id,
    type: "prompt",
    message: options.message,
  });
  const confirmEvent = await options.rpc.waitForEvent({
    predicate: isConfirmRequest,
    fromIndex: cursor,
  });
  options.rpc.respondToConfirm(String(confirmEvent["id"]), options.confirmed);
  await promptPromise;
  await options.rpc.waitForEvent({
    predicate: isAgentSettled,
    fromIndex: cursor,
  });
  return confirmEvent;
}

/** Builds the 6-turn RPC safety script for veto, decline, and approve. */
export function makeRpcConsentSteps(): ScriptedChatStep[] {
  return [
    createToolCallStep(
      makeBashToolCallFromOptions({
        id: "call_rpc_veto",
        command: "rm -rf veto-dir && printf x > .env.local",
      }),
    ),
    createTextReplyStep("RPC_VETO_DONE"),
    createToolCallStep(
      makeBashToolCallFromOptions({
        id: "call_rpc_decline",
        command: "rm -rf decline-dir",
      }),
    ),
    createTextReplyStep("RPC_DECLINE_DONE"),
    createToolCallStep(
      makeBashToolCallFromOptions({
        id: "call_rpc_approve",
        command: "rm -rf approve-dir",
      }),
    ),
    createTextReplyStep("RPC_APPROVE_DONE"),
  ];
}

/** Seeds the three target directories for the RPC safety consent scenario. */
export async function seedRpcConsentDirs(projectDir: string): Promise<void> {
  const entries = [
    { dir: "veto-dir", file: "keep.txt", text: "v\n" },
    { dir: "decline-dir", file: "keep.txt", text: "d\n" },
    { dir: "approve-dir", file: "gone.txt", text: "a\n" },
  ];
  await Promise.all(
    entries.map(async (entry) => {
      await mkdir(join(projectDir, entry.dir), { recursive: true });
      await writeFile(join(projectDir, entry.dir, entry.file), entry.text);
    }),
  );
}

/** Asserts final directory state after RPC veto, decline, and approval. */
export async function assertRpcConsentFilesystem(
  projectDir: string,
): Promise<void> {
  expect(await readFile(join(projectDir, "veto-dir", "keep.txt"), "utf8")).toBe(
    "v\n",
  );
  await expect(stat(join(projectDir, ".env.local"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(
    await readFile(join(projectDir, "decline-dir", "keep.txt"), "utf8"),
  ).toBe("d\n");
  await expect(stat(join(projectDir, "approve-dir"))).rejects.toMatchObject({
    code: "ENOENT",
  });
}

/** Builds the headless external-write and protected-veto test script. */
export function makeHeadlessDenySteps(
  externalMarker: string,
): ScriptedChatStep[] {
  return [
    createToolCallStep(
      makeWriteToolCallFromOptions({
        id: "call_headless_ext",
        path: externalMarker,
        content: "must-not-write-external\n",
      }),
    ),
    createToolCallStep(
      makeBashToolCallFromOptions({
        id: "call_headless_veto",
        command: "rm -rf old-dir && printf x > .env.local",
      }),
    ),
    createTextReplyStep("HEADLESS_DENY_DONE"),
  ];
}

/** Runs an RPC prompt whose confirmation dialog expires without a response. */
export async function runRpcExpiredConfirm(
  rpc: RpcSessionDriver,
): Promise<void> {
  const cursor = rpc.getEvents().length;
  const promptPromise = rpc.sendCommand({
    id: "p-expire",
    type: "prompt",
    message: "Trigger expiring confirmation dialog.",
  });
  const confirmEvent = await rpc.waitForEvent({
    predicate: isConfirmRequest,
    fromIndex: cursor,
  });
  expect(confirmEvent["timeout"]).toBe(60_000);
  await promptPromise;
  await rpc.waitForEvent({
    predicate: isAgentSettled,
    fromIndex: cursor,
    timeoutMs: 75_000,
  });
  expect(
    findToolExecutionEnd({
      events: rpc.getEvents().slice(cursor),
      toolCallId: "call_rpc_expire",
    }),
  ).toMatchObject({ isError: true });
}

/** Extracts UTF-8 text from an OpenAI chat message (`string` or blocks). */
function _readOpenAiMessageText(
  message: Readonly<Record<string, unknown>> | undefined,
): string {
  const content = message?.["content"];
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((block) => {
      return isRecord(block) &&
        block["type"] === "text" &&
        typeof block["text"] === "string"
        ? [block["text"]]
        : [];
    })
    .join("");
}

type RepairMessageOverhead = {
  repairContent: string;
  addedMessageBytes: number;
  serializedPayloadDelta: number;
  addedEstimatedTokens: number;
};

/** Measures UTF-8, payload JSON, and token deltas of one repair message. */
function _measureRepairMessageOverhead(body: unknown): RepairMessageOverhead {
  const bodyRecord = isRecord(body) ? body : {};
  const rawMessages = bodyRecord["messages"];
  const messages = Array.isArray(rawMessages)
    ? rawMessages.filter(isRecord)
    : [];
  const repairContent = _readOpenAiMessageText(messages.at(-1));
  const withoutRepairBody = {
    ...bodyRecord,
    messages: messages.slice(0, -1),
  };
  return {
    repairContent,
    addedMessageBytes: Buffer.byteLength(repairContent, "utf8"),
    serializedPayloadDelta:
      Buffer.byteLength(JSON.stringify(bodyRecord), "utf8") -
      Buffer.byteLength(JSON.stringify(withoutRepairBody), "utf8"),
    addedEstimatedTokens:
      estimateChatPayloadTokens(bodyRecord) -
      estimateChatPayloadTokens(withoutRepairBody),
  };
}

/** Runs a 1-repair failing-check scenario and measures request-2 overhead. */
export async function runMeasuredRepairScenario(
  options: Readonly<{
    tracked: CliFixture[];
    checkId: string;
    command: string;
  }>,
): Promise<RepairMessageOverhead> {
  const fixture = await createTrackedFixture({ tracked: options.tracked });
  await writeFile(join(fixture.project, "status.txt"), "BEFORE\n", "utf8");
  const checks = JSON.stringify([
    { id: options.checkId, command: options.command },
  ]);
  const result = await fixture.runCli({
    args: [
      "--mode",
      "json",
      "--print",
      "--no-session",
      `--magpie-checks=${checks}`,
    ],
    input: "Fix the failing check.\n",
    timeoutMs: 30_000,
    handlers: {
      chat: createScriptedChatHandler([
        createTextReplyStep("CLAIM_1"),
        createTextReplyStep("CLAIM_2"),
        createTextReplyStep("CLAIM_3"),
      ]),
    },
  });
  expect(result.timedOut).toBe(false);
  expect(result.code).toBe(1);
  expect(result.chatRequests).toHaveLength(3);
  return _measureRepairMessageOverhead(result.chatRequests[1]?.body);
}

/** Asserts exact normalized prompt/tools hashes, order, and zero overhead. */
export async function assertFirstRequestParity(
  options: Readonly<{ fixtureRoot: string; body: unknown }>,
): Promise<void> {
  const requestBody = isRecord(options.body) ? options.body : {};
  const normalizedMessages = await _normalizeMessagesWithRoot({
    fixtureRoot: options.fixtureRoot,
    messages: requestBody["messages"],
  });
  expect(_sha256Utf8(normalizedMessages)).toBe(_EXPECTED_MESSAGES_SHA256);

  const serializedTools = JSON.stringify(requestBody["tools"]);
  expect(_sha256Utf8(serializedTools)).toBe(_EXPECTED_TOOLS_SHA256);

  const parsedMessages: unknown = JSON.parse(normalizedMessages);
  const normalizedPayload = JSON.stringify({
    messages: parsedMessages,
    tools: requestBody["tools"],
  });
  expect(Buffer.byteLength(normalizedPayload, "utf8")).toBe(
    _EXPECTED_NORMALIZED_PAYLOAD_BYTES,
  );
  expect(
    estimateChatPayloadTokens({
      messages: parsedMessages,
      tools: requestBody["tools"],
    }),
  ).toBe(_EXPECTED_NORMALIZED_PAYLOAD_TOKENS);

  const rawTools = requestBody["tools"];
  const tools = Array.isArray(rawTools) ? rawTools.filter(isRecord) : [];
  expect(
    tools.map((entry) => {
      const fn = entry["function"];
      return isRecord(fn) ? fn["name"] : undefined;
    }),
  ).toEqual([..._EXPECTED_TOOL_ORDER]);
}

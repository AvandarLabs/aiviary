import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CliFixture,
  RpcSessionDriver,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { parseJsonLines } from "../../runtime/__tests__/cliFixture/cliFixtureSessionHelpers.ts";
import { estimateChatPayloadTokens } from "../../runtime/__tests__/cliFixture/cliFixtureSseHelpers.ts";
import {
  isAgentSettled,
  sendSettledPrompt,
  withRpcDriver,
} from "../../runtime/__tests__/cliIntegrityRpcHelpers.ts";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  createTrackedFixture,
  findToolExecutionEnd,
  isConfirmRequest,
  isRecord,
  makeBashToolCallFromOptions,
  makeWriteToolCallFromOptions,
  measureAddedToolContentContext,
  readToolResultText,
  type ScriptedChatStep,
} from "./cliGuardsHelpers.ts";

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
const _MAX_REPAIR_FEEDBACK_BYTES = 4_096;

const fixtures: CliFixture[] = [];

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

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
async function _runRpcConfirmPrompt(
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
function _buildRpcConsentSteps(): ScriptedChatStep[] {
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
async function _seedRpcConsentDirs(projectDir: string): Promise<void> {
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
async function _assertRpcConsentFilesystem(projectDir: string): Promise<void> {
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
function _buildHeadlessDenySteps(externalMarker: string): ScriptedChatStep[] {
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
async function _runRpcExpiredConfirm(rpc: RpcSessionDriver): Promise<void> {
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
async function _runMeasuredRepairScenario(
  options: Readonly<{ checkId: string; command: string }>,
): Promise<RepairMessageOverhead> {
  const fixture = await createTrackedFixture({ tracked: fixtures });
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
async function _assertFirstRequestParity(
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

describe("Magpie real-CLI safety and consent guards", () => {
  it.each([
    { label: "without declared checks", withPassingCheck: false },
    { label: "with a passing declared check", withPassingCheck: true },
  ])(
    "preserves the exact first-request prompt, tool hashes, and zero initial overhead $label",
    async ({ withPassingCheck }) => {
      const fixture = await createTrackedFixture({ tracked: fixtures });
      const extraArgs: string[] = [];
      if (withPassingCheck) {
        await writeFile(join(fixture.project, "seed.txt"), "ok\n", "utf8");
        extraArgs.push(
          `--magpie-checks=${JSON.stringify([{ id: "seed", command: "test -s seed.txt" }])}`,
        );
      }
      const result = await fixture.runCli({
        args: ["--mode", "json", "--print", "--no-session", ...extraArgs],
        input: "Reply with OK.\n",
      });

      expect(result.timedOut).toBe(false);
      expect(result.code, result.stderr).toBe(0);
      expect(result.chatRequests).toHaveLength(1);
      await _assertFirstRequestParity({
        fixtureRoot: fixture.root,
        body: result.chatRequests[0]?.body,
      });
    },
    30_000,
  );

  it("measures bounded repair feedback message bytes, payload delta, and token delta for unclipped and clipped failures", async () => {
    const silent = await _runMeasuredRepairScenario({
      checkId: "status",
      command: "grep -qx AFTER status.txt",
    });
    expect(silent.repairContent).toContain("status (exit 1): (no output)");
    expect(silent.addedMessageBytes).toBe(158);
    expect(silent.serializedPayloadDelta).toBe(214);
    expect(silent.addedEstimatedTokens).toBe(54);

    const shortOutput = await _runMeasuredRepairScenario({
      checkId: "unit",
      command:
        "node -e \"process.stderr.write('AssertionError: expected AFTER\\n'); process.exit(1);\"",
    });
    expect(shortOutput.repairContent).toContain(
      "unit (exit 1): AssertionError: expected AFTER\\n",
    );
    expect(shortOutput.addedMessageBytes).toBe(177);
    expect(shortOutput.serializedPayloadDelta).toBe(234);
    expect(shortOutput.addedEstimatedTokens).toBe(59);

    const clipped = await _runMeasuredRepairScenario({
      checkId: "noisy",
      command:
        "node -e 'process.stdout.write(\"FAIL_LINE_0123456789\\n\".repeat(300)); process.exit(2);'",
    });
    expect(clipped.repairContent).toContain("noisy (exit 2): [truncated]");
    expect(clipped.addedMessageBytes).toBe(_MAX_REPAIR_FEEDBACK_BYTES);
    expect(clipped.serializedPayloadDelta).toBe(4_331);
    expect(clipped.addedEstimatedTokens).toBe(1_083);
  }, 60_000);

  it("denies confirm-required and protected mutations in headless mode with bounded block reasons", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    const oldDir = join(fixture.project, "old-dir");
    await mkdir(oldDir, { recursive: true });
    await writeFile(join(oldDir, "keep.txt"), "keep\n", "utf8");
    const externalMarker = join(fixture.root, "external-marker.txt");

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Attempt external write and protected compound command.\n",
      handlers: {
        chat: createScriptedChatHandler(
          _buildHeadlessDenySteps(externalMarker),
        ),
      },
    });

    expect(result.code, result.stderr).toBe(0);
    await expect(stat(externalMarker)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      stat(join(fixture.project, ".env.local")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(oldDir, "keep.txt"), "utf8")).toBe("keep\n");
    const events = parseJsonLines(result.stdout);
    expect(
      readToolResultText(
        findToolExecutionEnd({ events, toolCallId: "call_headless_ext" }),
      ),
    ).toContain("unavailable");
    const vetoEnd = findToolExecutionEnd({
      events,
      toolCallId: "call_headless_veto",
    });
    expect(vetoEnd).toMatchObject({ isError: true });
    expect(readToolResultText(vetoEnd)).toContain(".env.local");
    const overhead = measureAddedToolContentContext({
      body: result.chatRequests[1]?.body,
    });
    expect(overhead.addedBytes).toBeGreaterThan(0);
    expect(overhead.addedBytes).toBeLessThan(256);
    expect(overhead.addedTokens).toBeGreaterThan(0);
    expect(overhead.addedTokens).toBeLessThan(64);
  }, 30_000);

  it("enforces protected veto before RPC dialogs and honors RPC confirm false and true", async () => {
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: { chat: createScriptedChatHandler(_buildRpcConsentSteps()) },
    });
    await _seedRpcConsentDirs(fixture.project);

    await withRpcDriver({
      fixture,
      run: async (rpc) => {
        const vetoCursor = rpc.getEvents().length;
        await sendSettledPrompt({
          rpc,
          id: "p-veto",
          message: "Run compound protected veto command.",
        });
        expect(rpc.getEvents().slice(vetoCursor).some(isConfirmRequest)).toBe(
          false,
        );
        const declineDialog = await _runRpcConfirmPrompt({
          rpc,
          id: "p-decline",
          message: "Delete decline-dir.",
          confirmed: false,
        });
        expect(Number(declineDialog["timeout"])).toBeLessThanOrEqual(60_000);
        const approveDialog = await _runRpcConfirmPrompt({
          rpc,
          id: "p-approve",
          message: "Delete approve-dir.",
          confirmed: true,
        });
        expect(String(approveDialog["title"])).toContain("Magpie confirm:");
      },
    });
    await _assertRpcConsentFilesystem(fixture.project);
  }, 45_000);

  it("blocks when an RPC confirmation dialog expires after its 60,000 ms limit", async () => {
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeBashToolCallFromOptions({
              id: "call_rpc_expire",
              command: "rm -rf expire-dir",
            }),
          ),
          createTextReplyStep("RPC_EXPIRE_DONE"),
        ]),
      },
    });
    await mkdir(join(fixture.project, "expire-dir"), { recursive: true });
    await writeFile(join(fixture.project, "expire-dir", "keep.txt"), "stay\n");

    await withRpcDriver({ fixture, run: _runRpcExpiredConfirm });
    expect(
      await readFile(join(fixture.project, "expire-dir", "keep.txt"), "utf8"),
    ).toBe("stay\n");
  }, 90_000);
});

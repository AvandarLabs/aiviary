import { mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect } from "vitest";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import type {
  CliEndpointResponse,
  CliFixture,
  RpcSessionDriver,
} from "./cliFixture/cliFixture.types.ts";
import {
  encodeSessionCwd,
  findFinalAssistantMessage,
  writeReloadProbeExtension,
} from "./cliFixture/cliFixtureSessionHelpers.ts";
import {
  createSseChatResponse,
  estimateChatPayloadTokens,
} from "./cliFixture/cliFixtureSseHelpers.ts";
import { startRpcDriver } from "./cliFixture/startRpcDriver.ts";

/** Builds seed JSONL entries for a same-dir foreign-model session file. */
function _buildSameDirSeedLines(
  options: Readonly<{ nowIso: string; realProject: string }>,
): string {
  const entries = [
    {
      type: "session",
      version: 3,
      id: "same01",
      timestamp: options.nowIso,
      cwd: options.realProject,
    },
    {
      type: "model_change",
      id: "mc1",
      parentId: null,
      timestamp: options.nowIso,
      provider: "openai",
      modelId: "gpt-4o",
    },
    {
      type: "message",
      id: "m1",
      parentId: "mc1",
      timestamp: options.nowIso,
      message: { role: "user", content: "earlier turn", timestamp: 1 },
    },
  ];
  return `${entries
    .map((entry) => {
      return JSON.stringify(entry);
    })
    .join("\n")}\n`;
}

/** Triggers a broken reload in an RPC session after writing `markerPath`. */
async function _triggerBrokenReload(
  options: Readonly<{ rpc: Readonly<RpcSessionDriver>; markerPath: string }>,
): Promise<void> {
  await writeFile(options.markerPath, "1", "utf8");
  const statusCursor = options.rpc.getStatusHistory().length;
  await options.rpc.sendCommand({
    id: "reload-broken",
    type: "prompt",
    message: "/probe-reload",
  });
  await options.rpc.waitForStatus({
    predicate: (text) => {
      return text === undefined;
    },
    fromIndex: statusCursor,
  });
}

/** Reads the active session file reported by RPC `get_state`. */
async function _readRpcSessionFile(
  options: Readonly<{ rpc: Readonly<RpcSessionDriver>; id: string }>,
): Promise<string | undefined> {
  const state = await options.rpc.sendCommand({
    id: options.id,
    type: "get_state",
  });
  return (state["data"] as { sessionFile?: string } | undefined)?.sessionFile;
}

/** Creates an SSE `read` tool-call response with matching prompt tokens. */
export function createReadToolSseResponse(
  options: Readonly<{ toolCallId: string; path: string; body: unknown }>,
): CliEndpointResponse {
  const tokens = estimateChatPayloadTokens(options.body);
  return createSseChatResponse({
    toolCall: {
      id: options.toolCallId,
      name: "read",
      argumentsJson: JSON.stringify({ path: options.path }),
    },
    finishReason: "tool_calls",
    usagePlacement: "inline",
    usage: {
      prompt_tokens: tokens,
      completion_tokens: 12,
      total_tokens: tokens + 12,
    },
  });
}

/** Seeds foreign and same-directory session files plus the reload probe ext. */
export async function seedSessionSwitchFiles(
  fixture: Readonly<CliFixture>,
): Promise<{
  sessionDir: string;
  foreignFile: string;
  sameDirFile: string;
  reloadExt: string;
}> {
  const realProject = await realpath(fixture.project).catch(() => {
    return resolve(fixture.project);
  });
  const sessionDir = join(
    fixture.birdHome,
    "agent",
    "sessions",
    encodeSessionCwd(realProject),
  );
  const foreignDir = join(fixture.root, "foreign");
  const reloadExt = await writeReloadProbeExtension(fixture.root);
  await Promise.all([
    mkdir(sessionDir, { recursive: true }),
    mkdir(foreignDir, { recursive: true }),
  ]);
  const nowIso = new Date().toISOString();
  const foreignFile = join(foreignDir, "foreign.jsonl");
  const sameDirFile = join(sessionDir, "2026-12-20_same01.jsonl");
  await Promise.all([
    writeFile(
      foreignFile,
      `${JSON.stringify({ type: "session", version: 3, id: "foreign01", timestamp: nowIso, cwd: realProject })}\n`,
      "utf8",
    ),
    writeFile(
      sameDirFile,
      _buildSameDirSeedLines({ nowIso, realProject }),
      "utf8",
    ),
  ]);
  return { sessionDir, foreignFile, sameDirFile, reloadExt };
}

/** Returns true when a footer status string reports a ready runtime. */
export function isReadyStatus(text: string | undefined): boolean {
  return text !== undefined && text.startsWith("ready ·");
}

/** Returns true when a footer status string reports a blocked runtime. */
export function isBlockedStatus(text: string | undefined): boolean {
  return text !== undefined && text.startsWith("blocked ·");
}

/** Asserts every stdout line emitted by an RPC session is valid JSON. */
export function assertValidJsonlOutput(rpc: Readonly<RpcSessionDriver>): void {
  expect(() => {
    rpc.getAllStdoutLines().forEach((line) => {
      JSON.parse(line);
    });
  }).not.toThrow();
}

/** Runs `run` against a managed RPC session and always closes it afterward. */
export async function withRpcSession(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    extraArgs?: readonly string[];
    failMagpieReloadMarkerPath?: string;
    run: (rpc: RpcSessionDriver) => Promise<void>;
  }>,
): Promise<void> {
  const rpc = await startRpcDriver({
    fixture: options.fixture,
    extraArgs: options.extraArgs,
    failMagpieReloadMarkerPath: options.failMagpieReloadMarkerPath,
  });
  let closed = false;
  try {
    await options.run(rpc);
    await rpc.close();
    closed = true;
  } finally {
    if (!closed) {
      await rpc.close();
    }
  }
}

/** Drops residency, triggers `/probe-reload`, and verifies blocked status. */
export async function triggerReloadLatch(
  options: Readonly<{ rpc: Readonly<RpcSessionDriver>; onDrop: () => void }>,
): Promise<void> {
  const { rpc, onDrop } = options;
  const failCursor = rpc.getStatusHistory().length;
  onDrop();
  const reloadFail = await rpc.sendCommand({
    id: "reload-fail",
    type: "prompt",
    message: "/probe-reload",
  });
  expect(reloadFail).toMatchObject({
    success: true,
    data: { disposition: "handled" },
  });
  await rpc.waitForStatus({
    predicate: isBlockedStatus,
    fromIndex: failCursor,
  });
  const failTransitions = rpc.getStatusHistory().slice(failCursor);
  expect(failTransitions).toContain(undefined);
  expect(
    failTransitions.some((text) => {
      return text !== undefined && text.startsWith("waiting ·");
    }),
  ).toBe(true);
  expect(failTransitions.at(-1)).toMatch(/^blocked ·/);
}

/** Verifies a broken reload blocks subsequent provider prompts cleanly. */
export async function assertFailedReloadBlocksPrompt(
  options: Readonly<{
    rpc: Readonly<RpcSessionDriver>;
    markerPath: string;
    expectedStderrFragment: string;
  }>,
): Promise<void> {
  const { rpc, markerPath, expectedStderrFragment } = options;
  await _triggerBrokenReload({ rpc, markerPath });

  const eventCursor = rpc.getEvents().length;
  await rpc.sendCommand({
    id: "prompt-after-broken-reload",
    type: "prompt",
    message: "Should never reach provider.",
  });
  await rpc.waitForEvent({
    predicate: (event) => {
      return event["type"] === "agent_settled";
    },
    fromIndex: eventCursor,
  });

  const postEvents = rpc.getEvents().slice(eventCursor);
  expect(findFinalAssistantMessage(postEvents)).toMatchObject({
    role: "assistant",
    stopReason: "error",
  });
  await rpc.waitForStderr({ text: expectedStderrFragment });
  expect(rpc.isAlive()).toBe(true);
  assertValidJsonlOutput(rpc);
}

/** Verifies a broken reload still blocks switching to a foreign session. */
export async function assertFailedReloadBlocksForeignSwitch(
  options: Readonly<{
    rpc: Readonly<RpcSessionDriver>;
    markerPath: string;
    sessionDir: string;
    foreignFile: string;
    expectedStderrFragment: string;
  }>,
): Promise<void> {
  const { rpc, markerPath, sessionDir, foreignFile, expectedStderrFragment } =
    options;
  const originalSession = await _readRpcSessionFile({
    rpc,
    id: "state-before",
  });
  const beforeInventory = (await readdir(sessionDir)).sort();
  await _triggerBrokenReload({ rpc, markerPath });

  const foreignSwitch = await rpc.sendCommand({
    id: "foreign-after-broken-reload",
    type: "switch_session",
    sessionPath: foreignFile,
  });
  const foreignData = foreignSwitch["data"] as
    | { cancelled?: boolean }
    | undefined;
  expect(
    foreignSwitch["success"] === false || foreignData?.cancelled === true,
  ).toBe(true);
  const currentSession = await _readRpcSessionFile({ rpc, id: "state-after" });
  expect(currentSession).not.toBe(foreignFile);
  expect(currentSession).toBe(originalSession);
  expect((await readdir(sessionDir)).sort()).toEqual(beforeInventory);
  await rpc.waitForStderr({ text: expectedStderrFragment });
  expect(rpc.isAlive()).toBe(true);
  assertValidJsonlOutput(rpc);
}

/** Asserts foreign switch denial and same-dir model restoration over RPC. */
export async function assertSwitchAndModelRestore(
  options: Readonly<{
    rpc: Readonly<RpcSessionDriver>;
    foreignFile: string;
    sameDirFile: string;
  }>,
): Promise<void> {
  const { rpc, foreignFile, sameDirFile } = options;
  const foreignSwitch = await rpc.sendCommand({
    id: "foreign",
    type: "switch_session",
    sessionPath: foreignFile,
  });
  const foreignData = foreignSwitch["data"] as
    | { cancelled?: boolean }
    | undefined;
  expect(
    foreignSwitch["success"] === false || foreignData?.cancelled === true,
  ).toBe(true);
  expect(
    (
      await rpc.sendCommand({
        id: "same",
        type: "switch_session",
        sessionPath: sameDirFile,
      })
    )["success"],
  ).toBe(true);
  const restored = await rpc.sendCommand({ id: "state1", type: "get_state" });
  expect(restored["data"]).toMatchObject({
    model: { provider: MAGPIE_MODEL.provider, id: MAGPIE_MODEL.id },
  });
}

/** Asserts fork, new session, and healthy reload transitions over RPC. */
export async function assertForkNewAndHealthyReload(
  rpc: Readonly<RpcSessionDriver>,
): Promise<void> {
  expect(
    (await rpc.sendCommand({ id: "fork1", type: "fork", entryId: "m1" }))[
      "success"
    ],
  ).toBe(true);
  expect(
    (await rpc.sendCommand({ id: "new1", type: "new_session" }))["success"],
  ).toBe(true);
  const reloadCursor = rpc.getStatusHistory().length;
  expect(
    (
      await rpc.sendCommand({
        id: "reload1",
        type: "prompt",
        message: "/probe-reload",
      })
    )["success"],
  ).toBe(true);
  const reloadReady = await rpc.waitForStatus({
    predicate: isReadyStatus,
    fromIndex: reloadCursor,
  });
  expect(reloadReady).toMatch(/^ready ·/);
  expect(rpc.getStatusHistory().slice(reloadCursor)).toContain(undefined);
}

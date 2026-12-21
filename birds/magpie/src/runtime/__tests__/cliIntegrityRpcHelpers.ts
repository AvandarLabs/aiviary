import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect } from "vitest";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import { BLOCKED_ASSISTANT_ERROR_MESSAGE } from "../bindSession/bindSession.ts";
import type {
  CliFixture,
  FinalVerifyBarrier,
  RpcSessionDriver,
  RunCliResult,
} from "./cliFixture/cliFixture.types.ts";
import {
  encodeSessionCwd,
  findFinalAssistantMessage,
  parseJsonLines,
} from "./cliFixture/cliFixtureSessionHelpers.ts";
import { startRpcDriver } from "./cliFixture/startRpcDriver.ts";
import { buildPaddedPrompt } from "./cliIntegritySseHelpers.ts";

/** Queues both a steer and a follow_up command on an active RPC session. */
async function _queueSteerAndFollowUp(
  rpc: Readonly<RpcSessionDriver>,
): Promise<void> {
  const steer = await rpc.sendCommand({
    id: "steer-1",
    type: "steer",
    message: "Queued steer before failure",
  });
  const followUp = await rpc.sendCommand({
    id: "followup-1",
    type: "follow_up",
    message: "Queued follow up before failure",
  });
  expect(steer["success"]).toBe(true);
  expect(followUp["success"]).toBe(true);
}

/** Sends a prompt over RPC and asserts the lock handled and blocked it. */
async function _assertBlockedPrompt(
  options: Readonly<{
    rpc: Readonly<RpcSessionDriver>;
    id: string;
    message: string;
  }>,
): Promise<void> {
  const reply = await options.rpc.sendCommand({
    id: options.id,
    type: "prompt",
    message: options.message,
  });
  expect(reply).toMatchObject({
    success: true,
    data: { disposition: "handled" },
  });
}

/** Returns true when a footer status string reports a ready runtime. */
export function isReadyStatus(text: string | undefined): boolean {
  return text !== undefined && text.startsWith("ready ·");
}

/** Returns true when a footer status string reports a blocked runtime. */
export function isBlockedStatus(text: string | undefined): boolean {
  return text !== undefined && text.startsWith("blocked ·");
}

/** Returns true for an RPC `agent_settled` event payload. */
export function isAgentSettled(
  event: Readonly<Record<string, unknown>>,
): boolean {
  return event["type"] === "agent_settled";
}

/** Asserts a blocked JSON print run wrote no marker and replaced output. */
export async function assertBlockedJsonWriteRun(
  options: Readonly<{
    result: Readonly<RunCliResult>;
    markerPath: string;
    expectedStderrFragment: string;
  }>,
): Promise<void> {
  const { result, markerPath, expectedStderrFragment } = options;
  expect(result.timedOut).toBe(false);
  await expect(stat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(result.chatRequests).toHaveLength(1);
  const events = parseJsonLines(result.stdout);
  expect(
    events.some((event) => {
      return event["type"] === "tool_execution_start";
    }),
  ).toBe(false);
  expect(findFinalAssistantMessage(events)).toMatchObject({
    role: "assistant",
    stopReason: "error",
    content: [],
    errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(expectedStderrFragment);
}

/** Runs `run` once an RPC driver reaches ready status, then closes cleanly. */
export async function withRpcDriver(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    extraArgs?: readonly string[];
    finalVerifyBarrier?: Readonly<FinalVerifyBarrier>;
    run: (rpc: RpcSessionDriver) => Promise<void>;
  }>,
): Promise<void> {
  const rpc = await startRpcDriver({
    fixture: options.fixture,
    extraArgs: options.extraArgs,
    finalVerifyBarrier: options.finalVerifyBarrier,
  });
  let closed = false;
  try {
    await rpc.waitForStatus({ predicate: isReadyStatus });
    await options.run(rpc);
    await rpc.close();
    closed = true;
  } finally {
    if (!closed) {
      await rpc.close();
    }
  }
}

/** Sends an RPC prompt and waits until `agent_settled` arrives. */
export async function sendSettledPrompt(
  options: Readonly<{
    rpc: Readonly<RpcSessionDriver>;
    id: string;
    message: string;
  }>,
): Promise<void> {
  const cursor = options.rpc.getEvents().length;
  await options.rpc.sendCommand({
    id: options.id,
    type: "prompt",
    message: options.message,
  });
  await options.rpc.waitForEvent({
    predicate: isAgentSettled,
    fromIndex: cursor,
  });
}

/** Seeds a valid same-directory session file for RPC switch/fork tests. */
export async function seedSameDirSession(
  fixture: Readonly<CliFixture>,
): Promise<string> {
  const realProject = await realpath(fixture.project).catch(() => {
    return resolve(fixture.project);
  });
  const sessionDir = join(
    fixture.birdHome,
    "agent",
    "sessions",
    encodeSessionCwd(realProject),
  );
  await mkdir(sessionDir, { recursive: true });
  const sameDirFile = join(sessionDir, "2026-12-20_same-rpc.jsonl");
  const nowIso = new Date().toISOString();
  const entries = [
    {
      type: "session",
      version: 3,
      id: "same-rpc",
      timestamp: nowIso,
      cwd: realProject,
    },
    {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: nowIso,
      message: { role: "user", content: "seed session", timestamp: 1 },
    },
  ];
  await writeFile(
    sameDirFile,
    `${entries
      .map((entry) => {
        return JSON.stringify(entry);
      })
      .join("\n")}\n`,
    "utf8",
  );
  return sameDirFile;
}

/** Returns true if persisted session records contain a blocked tool call ID. */
export function hasLeakedToolCall(
  options: Readonly<{
    records: ReadonlyArray<Readonly<Record<string, unknown>>>;
    toolCallId: string;
  }>,
): boolean {
  return options.records.some((entry) => {
    const msg = entry["message"] as Record<string, unknown> | undefined;
    const content = msg?.["content"];
    return (
      Array.isArray(content) &&
      content.some((block) => {
        const item = block as Record<string, unknown>;
        return item["type"] === "toolCall" && item["id"] === options.toolCallId;
      })
    );
  });
}

/** Drives an RPC truncation turn with queued steer and follow_up commands. */
export async function runQueuedTruncationScenario(
  options: Readonly<{
    rpc: Readonly<RpcSessionDriver>;
    truncDeltaSent: Promise<void>;
    releaseTrunc: () => void;
  }>,
): Promise<void> {
  const { rpc, truncDeltaSent, releaseTrunc } = options;
  const eventCursor = rpc.getEvents().length;
  const statusCursor = rpc.getStatusHistory().length;
  const promptPromise = rpc.sendCommand({
    id: "p-trunc",
    type: "prompt",
    message: buildPaddedPrompt({
      sentinel: "RPC_PRIVATE_TRUNC_SENTINEL",
      tokenPadding: 9_000,
    }),
  });
  await truncDeltaSent;
  await _queueSteerAndFollowUp(rpc);
  releaseTrunc();
  await promptPromise;
  await rpc.waitForEvent({
    predicate: isAgentSettled,
    fromIndex: eventCursor,
  });
  await rpc.waitForStatus({
    predicate: isBlockedStatus,
    fromIndex: statusCursor,
  });
  const truncEvents = rpc.getEvents().slice(eventCursor);
  expect(
    truncEvents.some((event) => {
      return event["type"] === "tool_execution_start";
    }),
  ).toBe(false);
  expect(findFinalAssistantMessage(truncEvents)).toMatchObject({
    role: "assistant",
    stopReason: "error",
    content: [],
    errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
  });
  expect(rpc.getStderr()).toContain("possible input truncation");
  expect(rpc.getStderr()).not.toContain("RPC_PRIVATE_TRUNC_SENTINEL");
}

/** Asserts an RPC latch persists across model, switch, fork, and reload. */
export async function assertLatchPersistsAcrossRecoveryOps(
  options: Readonly<{ rpc: Readonly<RpcSessionDriver>; sameDirFile: string }>,
): Promise<void> {
  const { rpc, sameDirFile } = options;
  await _assertBlockedPrompt({ rpc, id: "after-latch", message: "Blocked" });
  const ops = [
    {
      id: "reselect",
      type: "set_model",
      provider: MAGPIE_MODEL.provider,
      modelId: MAGPIE_MODEL.id,
    },
    { id: "switch", type: "switch_session", sessionPath: sameDirFile },
    { id: "fork", type: "fork", entryId: "m1" },
  ];
  await ops.reduce(async (chain, command) => {
    await chain;
    expect((await rpc.sendCommand(command))["success"]).toBe(true);
  }, Promise.resolve());
  const reloadCursor = rpc.getStatusHistory().length;
  await rpc.sendCommand({
    id: "reload",
    type: "prompt",
    message: "/probe-reload",
  });
  await rpc.waitForStatus({
    predicate: isBlockedStatus,
    fromIndex: reloadCursor,
  });
  await _assertBlockedPrompt({
    rpc,
    id: "after-reload",
    message: "Still blocked",
  });
  expect(rpc.isAlive()).toBe(true);
}

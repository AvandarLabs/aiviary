import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect } from "vitest";
import type {
  CliFixture,
  RpcSessionDriver,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  encodeSessionCwd,
  readLedgerRows,
} from "../../runtime/__tests__/cliFixture/cliFixtureSessionHelpers.ts";
import {
  isAgentSettled,
  isReadyStatus,
  sendSettledPrompt,
} from "../../runtime/__tests__/cliIntegrityRpcHelpers.ts";
import { ALIEN_CWD_MESSAGE, findResultRows } from "./cliEvidenceHelpers.ts";
import {
  createScriptedChatHandler,
  createTrackedFixture,
  isConfirmRequest,
  listGuardRunDirectories,
} from "./cliGuardsHelpers.ts";

type RpcPromptConfirmsOptions = {
  rpc: RpcSessionDriver;
  id: string;
  message: string;
  decisions: readonly boolean[];
};

export type RpcAlienCwdRefusalOptions = {
  rpc: RpcSessionDriver;
  switchTarget: string;
  birdHome: string;
  getChatCalls: () => number;
};

/** Seeds a session file inside `fixture` whose header `cwd` is `targetCwd`. */
export async function seedSessionWithAlternateCwd(
  options: Readonly<{ fixture: Readonly<CliFixture>; targetCwd: string }>,
): Promise<string> {
  const realProject = await realpath(options.fixture.project).catch(() => {
    return resolve(options.fixture.project);
  });
  const realTarget = await realpath(options.targetCwd).catch(() => {
    return resolve(options.targetCwd);
  });
  const sessionDir = join(
    options.fixture.birdHome,
    "agent",
    "sessions",
    encodeSessionCwd(realProject),
  );
  await mkdir(sessionDir, { recursive: true });
  const sessionFile = join(sessionDir, "2026-12-21_other-cwd.jsonl");
  const nowIso = new Date().toISOString();
  const lines = [
    {
      type: "session",
      version: 3,
      id: "other-cwd-01",
      timestamp: nowIso,
      cwd: realTarget,
    },
    {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: nowIso,
      message: { role: "user", content: "prior turn", timestamp: 1 },
    },
  ];
  await writeFile(
    sessionFile,
    `${lines
      .map((entry) => {
        return JSON.stringify(entry);
      })
      .join("\n")}\n`,
    "utf8",
  );
  return sessionFile;
}

/** Drives one RPC prompt that expects `decisions.length` confirm dialogs. */
async function _runRpcPromptWithConfirms(
  options: Readonly<RpcPromptConfirmsOptions>,
): Promise<Array<Record<string, unknown>>> {
  const { rpc, decisions } = options;
  const cursor = rpc.getEvents().length;
  const promptPromise = rpc.sendCommand({
    id: options.id,
    type: "prompt",
    message: options.message,
  });
  const dialogs: Array<Record<string, unknown>> = [];
  const nextStart = await decisions.reduce<Promise<number>>(
    async (previousIndexPromise, confirmed) => {
      const fromIndex = await previousIndexPromise;
      const dialog = await rpc.waitForEvent({
        predicate: isConfirmRequest,
        fromIndex,
      });
      dialogs.push(dialog);
      rpc.respondToConfirm(String(dialog["id"]), confirmed);
      const events = rpc.getEvents();
      const matchedIndex = events.indexOf(dialog, fromIndex);
      return matchedIndex === -1 ? events.length : matchedIndex + 1;
    },
    Promise.resolve(cursor),
  );
  expect(nextStart).toBeGreaterThanOrEqual(cursor);
  await promptPromise;
  await rpc.waitForEvent({ predicate: isAgentSettled, fromIndex: cursor });
  return dialogs;
}

/** Asserts headless check consent denies without running the command. */
export async function assertHeadlessConsentDenied(
  tracked: CliFixture[],
): Promise<void> {
  const fixture = await createTrackedFixture({ tracked });
  await writeFile(join(fixture.project, "status.txt"), "AFTER\n");
  const marker = join(fixture.root, "headless-consent.txt");
  const checks = JSON.stringify([
    {
      id: "consent",
      command: `touch '${marker}' && grep -qx AFTER status.txt`,
    },
  ]);
  const result = await fixture.runCli({
    args: [
      "--mode",
      "json",
      "--print",
      "--no-session",
      `--magpie-checks=${checks}`,
    ],
    input: "Headless consent check must deny.\n",
    handlers: { chat: createScriptedChatHandler([]) },
  });
  expect(result.code).toBe(1);
  expect(result.chatRequests).toHaveLength(0);
  await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  const dirs = await listGuardRunDirectories(fixture.birdHome);
  expect(dirs).toHaveLength(1);
  const rows = await readLedgerRows(dirs[0] ?? "");
  expect(findResultRows(rows)[0]).toMatchObject({
    phase: "baseline",
    failureKind: "denied",
  });
}

/** Drives RPC decline then double approval for a non-destructive check. */
export async function runRpcConsentDeclineThenApprove(
  options: Readonly<{
    rpc: RpcSessionDriver;
    marker: string;
    getChatCalls: () => number;
  }>,
): Promise<void> {
  const declineDialogs = await _runRpcPromptWithConfirms({
    rpc: options.rpc,
    id: "p-check-decline",
    message: "Decline check confirmation.",
    decisions: [false],
  });
  expect(String(declineDialogs[0]?.["title"])).toContain("Magpie confirm:");
  expect(options.getChatCalls()).toBe(0);
  await expect(stat(options.marker)).rejects.toMatchObject({ code: "ENOENT" });

  const approveDialogs = await _runRpcPromptWithConfirms({
    rpc: options.rpc,
    id: "p-check-approve",
    message: "Approve baseline and completion checks.",
    decisions: [true, true],
  });
  expect(approveDialogs).toHaveLength(2);
  expect(options.getChatCalls()).toBe(1);
  expect(await readFile(options.marker, "utf8")).toBe("");
  await options.rpc.waitForStderr({ text: "Verified 1 declared check" });
}

/** Switches RPC session into `switchTarget` and verifies alien cwd refusal. */
export async function runRpcAlienCwdRefusal(
  options: Readonly<RpcAlienCwdRefusalOptions>,
): Promise<void> {
  const { rpc } = options;
  const statusCursor = rpc.getStatusHistory().length;
  const switched = await rpc.sendCommand({
    id: "switch-other-cwd",
    type: "switch_session",
    sessionPath: options.switchTarget,
  });
  expect(switched["success"]).toBe(true);
  await rpc.waitForStatus({
    predicate: isReadyStatus,
    fromIndex: statusCursor,
  });
  await sendSettledPrompt({
    rpc,
    id: "p-alien-cwd",
    message: "Attempt run after switching to another cwd.",
  });
  expect(options.getChatCalls()).toBe(0);
  expect(await listGuardRunDirectories(options.birdHome)).toEqual([]);
  await rpc.waitForStderr({ text: ALIEN_CWD_MESSAGE });
  expect(rpc.isAlive()).toBe(true);
}

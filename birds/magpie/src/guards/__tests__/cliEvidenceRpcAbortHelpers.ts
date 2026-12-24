import { stat, unlink, writeFile } from "node:fs/promises";
import { expect } from "vitest";
import type { RpcSessionDriver } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { readLedgerRows } from "../../runtime/__tests__/cliFixture/cliFixtureSessionHelpers.ts";
import {
  isAgentSettled,
  sendSettledPrompt,
} from "../../runtime/__tests__/cliIntegrityRpcHelpers.ts";
import {
  extractResultExits,
  findEndRows,
  findResultRows,
  waitForFileExists,
  waitMs,
} from "./cliEvidenceHelpers.ts";
import { listGuardRunDirectories } from "./cliGuardsHelpers.ts";

type DistinctLedgerAssertionOptions = {
  birdHome: string;
  firstDir: string;
  firstRows: ReadonlyArray<Readonly<Record<string, unknown>>>;
  stderr: string;
};

export type RpcCheckAbortOptions = {
  rpc: RpcSessionDriver;
  birdHome: string;
  holdFile: string;
  startedFile: string;
  delayedFile: string;
};

export type RpcFinalVerifyAbortOptions = {
  rpc: RpcSessionDriver;
  birdHome: string;
  completionEnteredFile: string;
  completionReleaseFile: string;
};

/** Builds a check command that passes baseline and holds completion. */
export function makeFinalVerifyCancelCheckCommand(
  options: Readonly<{
    baselineDoneFile: string;
    completionEnteredFile: string;
    completionReleaseFile: string;
  }>,
): string {
  const baselineJson = JSON.stringify(options.baselineDoneFile);
  const enteredJson = JSON.stringify(options.completionEnteredFile);
  const releaseJson = JSON.stringify(options.completionReleaseFile);
  return [
    'node -e \'const fs = require("node:fs"); ',
    'const ok = () => process.exit(fs.readFileSync("status.txt", "utf8") === "AFTER\\n" ? 0 : 1); ',
    `if (!fs.existsSync(${baselineJson})) { fs.writeFileSync(${baselineJson}, "1"); ok(); } `,
    `if (fs.existsSync(${releaseJson})) { ok(); } `,
    `fs.writeFileSync(${enteredJson}, "ENTERED\\n"); `,
    "const started = Date.now(); ",
    `const poll = () => { if (fs.existsSync(${releaseJson}) || Date.now() - started > 10000) { ok(); } setTimeout(poll, 25); }; `,
    "poll();'",
  ].join("");
}

type AbortedFreshCheckOptions = {
  rpc: RpcSessionDriver;
  birdHome: string;
  freshId: string;
  freshMessage: string;
  expectAbortedCompletion?: boolean;
};

/** Asserts aborted run stays unverified and a fresh prompt verifies cleanly. */
async function _assertAbortedPassAndVerifyFreshPrompt(
  options: Readonly<AbortedFreshCheckOptions>,
): Promise<void> {
  const { rpc, birdHome, freshId, freshMessage, expectAbortedCompletion } =
    options;
  const firstDirs = await listGuardRunDirectories(birdHome);
  expect(firstDirs).toHaveLength(1);
  const firstDir = firstDirs[0] ?? "";
  const firstRows = await readLedgerRows(firstDir);
  if (expectAbortedCompletion) {
    expect(findResultRows(firstRows)).toEqual([
      expect.objectContaining({ phase: "baseline", exitCode: 0 }),
      expect.objectContaining({ phase: "completion", failureKind: "aborted" }),
    ]);
    expect(findEndRows(firstRows)).toEqual([
      expect.objectContaining({ type: "end", verdict: "unverified" }),
    ]);
  } else {
    expect(extractResultExits(firstRows)).toEqual([0, 0]);
    expect(findEndRows(firstRows)).toHaveLength(1);
  }
  await rpc.waitForStderr({ text: "Checks unverified:" });
  expect(rpc.getStderr()).not.toContain("Verified 1 declared check");

  await sendSettledPrompt({ rpc, id: freshId, message: freshMessage });
  await _assertDistinctCancelAndFreshLedgers({
    birdHome,
    firstDir,
    firstRows,
    stderr: await rpc.waitForStderr({ text: "Verified 1 declared check" }),
  });
}

/** Drives RPC abort after entering completion check in agent_before_settle. */
export async function runRpcFinalVerificationAbortAndFreshPrompt(
  options: Readonly<RpcFinalVerifyAbortOptions>,
): Promise<void> {
  const { rpc, birdHome, completionEnteredFile, completionReleaseFile } =
    options;
  const cursor = rpc.getEvents().length;
  const promptPromise = rpc.sendCommand({
    id: "p-final-verify-abort",
    type: "prompt",
    message: "Finish cleanly so final verification runs.",
  });
  await waitForFileExists({ filePath: completionEnteredFile });
  // RPC abort immediately cancels the running completion check subprocess.
  expect(
    (
      await rpc.sendCommand({
        id: "abort-during-final-verify",
        type: "abort",
      })
    )["success"],
  ).toBe(true);
  await promptPromise;
  const settledEvent = await rpc.waitForEvent({
    predicate: isAgentSettled,
    fromIndex: cursor,
  });
  expect(settledEvent["aborted"]).toBe(true);
  // Allow the subsequent fresh prompt's completion check to exit 0 promptly.
  await writeFile(completionReleaseFile, "RELEASE\n", "utf8");
  await _assertAbortedPassAndVerifyFreshPrompt({
    rpc,
    birdHome,
    freshId: "p-fresh-after-final-verify-abort",
    freshMessage: "Fresh prompt after final verification abort.",
    expectAbortedCompletion: true,
  });
}

export type RpcBarrierAbortOptions = {
  rpc: RpcSessionDriver;
  birdHome: string;
  barrierEnteredFile: string;
  barrierReleaseFile: string;
};

/** Drives RPC abort from the last acceptance wait inside agent_settled. */
export async function runRpcPostCompletionBarrierAbortAndFreshPrompt(
  options: Readonly<RpcBarrierAbortOptions>,
): Promise<void> {
  const { rpc, birdHome, barrierEnteredFile, barrierReleaseFile } = options;
  const cursor = rpc.getEvents().length;
  const promptPromise = rpc.sendCommand({
    id: "p-barrier-abort",
    type: "prompt",
    message: "Finish cleanly so final publication verification starts.",
  });
  await waitForFileExists({ filePath: barrierEnteredFile });

  // Prove completion rows and End hit ledger.jsonl before final acceptance.
  const dirsAtBarrier = await listGuardRunDirectories(birdHome);
  expect(dirsAtBarrier).toHaveLength(1);
  const rowsAtBarrier = await readLedgerRows(dirsAtBarrier[0] ?? "");
  expect(extractResultExits(rowsAtBarrier)).toEqual([0, 0]);
  expect(findEndRows(rowsAtBarrier)).toHaveLength(1);

  const abortResponse = await rpc.sendCommand({
    id: "abort-at-last-verify-wait",
    type: "abort",
  });
  expect(abortResponse["success"]).toBe(true);
  // Prove child still processes RPC commands while the final wait is held.
  const stateResponse = await rpc.sendCommand({
    id: "state-while-last-verify-held",
    type: "get_state",
  });
  expect(stateResponse["success"]).toBe(true);

  await writeFile(barrierReleaseFile, "RELEASE\n", "utf8");
  await promptPromise;
  await rpc.waitForEvent({
    predicate: isAgentSettled,
    fromIndex: cursor,
  });
  await rpc.waitForStderr({ text: "aborted" });
  await _assertAbortedPassAndVerifyFreshPrompt({
    rpc,
    birdHome,
    freshId: "p-fresh-after-barrier-abort",
    freshMessage: "Fresh prompt after final-verification barrier abort.",
  });
}

export type RpcQueuedFollowUpOptions = {
  rpc: RpcSessionDriver;
  birdHome: string;
  barrierEnteredFile: string;
  barrierReleaseFile: string;
  getChatCalls: () => number;
};

/** Asserts follow-up turn 2 recorded attempt 2 and End in the same ledger. */
async function _assertQueuedFollowUpSameLedger(
  options: Readonly<{ birdHome: string; stderr: string }>,
): Promise<void> {
  const finalDirs = await listGuardRunDirectories(options.birdHome);
  expect(finalDirs).toHaveLength(1);
  const finalRows = await readLedgerRows(finalDirs[0] ?? "");
  expect(
    findResultRows(finalRows).map((row) => {
      return [row["phase"], row["attempt"], row["exitCode"]];
    }),
  ).toEqual([
    ["baseline", 0, 0],
    ["completion", 1, 0],
    ["completion", 2, 0],
  ]);
  expect(findEndRows(finalRows)).toEqual([
    expect.objectContaining({
      type: "end",
      verdict: "verified",
      finalAttempt: 2,
      repairs: 0,
    }),
  ]);
  expect(options.stderr).toContain("Verified 1 declared check");
  expect(options.stderr).not.toContain("Checks unverified:");
}

/** Queues RPC follow_up during pre-settlement check and verifies ledger. */
export async function runRpcPreSettleQueuedFollowUp(
  options: Readonly<RpcQueuedFollowUpOptions>,
): Promise<void> {
  const { rpc, birdHome, barrierEnteredFile, barrierReleaseFile } = options;
  const cursor = rpc.getEvents().length;
  const promptPromise = rpc.sendCommand({
    id: "p-followup-turn-1",
    type: "prompt",
    message: "Complete turn 1 before a queued follow-up arrives.",
  });
  await waitForFileExists({ filePath: barrierEnteredFile });

  // Prove completion attempt 1 hit ledger.jsonl with NO End row latched yet.
  const dirsAtBarrier = await listGuardRunDirectories(birdHome);
  expect(dirsAtBarrier).toHaveLength(1);
  const rowsAtBarrier = await readLedgerRows(dirsAtBarrier[0] ?? "");
  expect(extractResultExits(rowsAtBarrier)).toEqual([0, 0]);
  expect(findEndRows(rowsAtBarrier)).toEqual([]);

  const followUpReply = await rpc.sendCommand({
    id: "follow-up-during-pre-settle",
    type: "follow_up",
    message: "Now complete turn 2 in the same run.",
  });
  expect(followUpReply).toMatchObject({
    success: true,
    data: { disposition: "queued" },
  });

  await writeFile(barrierReleaseFile, "RELEASE\n", "utf8");
  await promptPromise;
  const settledEvent = await rpc.waitForEvent({
    predicate: isAgentSettled,
    fromIndex: cursor,
  });
  expect(settledEvent["aborted"]).toBe(false);
  expect(options.getChatCalls()).toBe(2);
  await _assertQueuedFollowUpSameLedger({
    birdHome,
    stderr: await rpc.waitForStderr({ text: "Verified 1 declared check" }),
  });
}

/** Builds the outside-cwd coordinated RPC cancellation check command. */
export function makeControlledCancelCheckCommand(
  options: Readonly<{
    holdFile: string;
    startedFile: string;
    delayedFile: string;
  }>,
): string {
  const holdJson = JSON.stringify(options.holdFile);
  const grandchildScript = [
    'const gfs = require("node:fs");',
    `gfs.writeFileSync(${JSON.stringify(options.startedFile)}, "STARTED\\n");`,
    `setTimeout(() => { gfs.writeFileSync(${JSON.stringify(options.delayedFile)}, "LATE"); }, 2200);`,
  ].join(" ");
  return [
    'node -e \'const fs = require("node:fs"); ',
    'const { spawn } = require("node:child_process"); ',
    `if (fs.existsSync(${holdJson})) { `,
    `spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], { stdio: "inherit" }); `,
    "setTimeout(() => {}, 15000); ",
    "} else { ",
    'process.exit(fs.readFileSync("status.txt", "utf8") === "AFTER\\n" ? 0 : 1); ',
    "}'",
  ].join("");
}

/** Asserts the cancelled baseline ledger and distinct verified fresh ledger. */
async function _assertDistinctCancelAndFreshLedgers(
  options: Readonly<DistinctLedgerAssertionOptions>,
): Promise<void> {
  const allDirs = await listGuardRunDirectories(options.birdHome);
  expect(allDirs).toHaveLength(2);
  const secondDir = allDirs.find((dir) => {
    return dir !== options.firstDir;
  });
  const secondRows = await readLedgerRows(secondDir ?? "");
  expect(secondRows[0]?.["runId"]).not.toBe(options.firstRows[0]?.["runId"]);
  expect(extractResultExits(secondRows)).toEqual([0, 0]);
  expect(findEndRows(secondRows)).toEqual([
    expect.objectContaining({ type: "end", verdict: "verified" }),
  ]);
  expect(options.stderr).toContain("Verified 1 declared check");
}

async function _assertCancelledBaselineLedger(
  birdHome: string,
): Promise<{ firstDir: string; firstRows: Array<Record<string, unknown>> }> {
  const firstDirs = await listGuardRunDirectories(birdHome);
  expect(firstDirs).toHaveLength(1);
  const firstDir = firstDirs[0] ?? "";
  const firstRows = await readLedgerRows(firstDir);
  expect(findResultRows(firstRows)[0]).toMatchObject({
    phase: "baseline",
    failureKind: "aborted",
  });
  expect(findEndRows(firstRows)).toEqual([
    expect.objectContaining({ type: "end", verdict: "unverified" }),
  ]);
  return { firstDir, firstRows };
}

/** Drives RPC check abort, verifies killed group, then runs fresh prompt. */
export async function runRpcCheckAbortAndFreshPrompt(
  options: Readonly<RpcCheckAbortOptions>,
): Promise<void> {
  const { rpc, birdHome, holdFile, startedFile, delayedFile } = options;
  const cursor = rpc.getEvents().length;
  const promptPromise = rpc.sendCommand({
    id: "p-cancel-check",
    type: "prompt",
    message: "Run controlled check then abort.",
  });
  await waitForFileExists({ filePath: startedFile });
  expect(
    (await rpc.sendCommand({ id: "abort-check", type: "abort" }))["success"],
  ).toBe(true);
  await promptPromise;
  await rpc.waitForEvent({ predicate: isAgentSettled, fromIndex: cursor });
  await waitMs(2_500);
  await expect(stat(delayedFile)).rejects.toMatchObject({ code: "ENOENT" });
  const { firstDir, firstRows } =
    await _assertCancelledBaselineLedger(birdHome);
  await unlink(holdFile);
  await sendSettledPrompt({
    rpc,
    id: "p-fresh-after-check-cancel",
    message: "Fresh prompt after check cancellation.",
  });
  await _assertDistinctCancelAndFreshLedgers({
    birdHome,
    firstDir,
    firstRows,
    stderr: await rpc.waitForStderr({ text: "Verified 1 declared check" }),
  });
}

/** Seeds a session file inside `fixture` whose header `cwd` is `targetCwd`. */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import {
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  type CheckpointTempFixture,
} from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../../checkpoint/capture.ts";
import type { Checkpoint } from "../../../checkpoint/checkpoint.types.ts";
import type { Workspace } from "../../../safety/safety.types.ts";
import { createWorkspace } from "../../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import {
  parseChecks,
  type Check,
} from "../../declarations/declarationsHelpers.ts";
import {
  openLedger,
  type EvidenceRun,
  type Ledger,
} from "../../ledger/ledgerHelpers.ts";
import {
  decodeLedgerLines,
  type DeclaredSelection,
  type ResultRecord,
} from "../../recordsHelpers/recordsHelpers.ts";

/** Fixed run start ISO-8601 timestamp for `runChecks` unit tests. */
export const RUN_STARTED_AT = "2026-12-21T12:00:00.000Z";

/** Parses checks into a `DeclaredSelection` for tests. */
export function declareChecks(checks: readonly Check[]): DeclaredSelection {
  const parsed = parseChecks(JSON.stringify(checks));
  if (parsed.kind !== "declared") {
    throw new Error("Expected declared checks in runChecks test.");
  }
  return parsed;
}

/** Creates a deferred promise with explicit resolve/reject controls. */
export function createDeferred<TValue>(): {
  promise: Promise<TValue>;
  resolve: (value: TValue) => void;
  reject: (error: unknown) => void;
} {
  let resolvePromise: ((value: TValue) => void) | undefined;
  let rejectPromise: ((error: unknown) => void) | undefined;
  const promise = new Promise<TValue>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  if (resolvePromise === undefined || rejectPromise === undefined) {
    throw new Error("Deferred initialization failed.");
  }
  return {
    promise,
    resolve: resolvePromise,
    reject: rejectPromise,
  };
}

/** Creates a valid resolved pi bash `AgentToolResult` for a given exit code. */
export function makeBashToolResult(
  options: Readonly<{
    exitCode: number;
    text?: string;
    output?: string;
    truncated?: boolean;
  }>,
): AgentToolResult<unknown> {
  const isError = options.exitCode !== 0;
  const rawOutput = options.output ?? options.text ?? "";
  const displayText =
    options.text !== undefined
      ? isError
        ? `${options.text}\n\nCommand exited with code ${options.exitCode}`
        : options.text
      : isError
        ? `(no output)\n\nCommand exited with code ${options.exitCode}`
        : "(no output)";
  return {
    content: [{ type: "text", text: displayText }],
    details: undefined,
    structuredContent: {
      output: rawOutput,
      truncated: options.truncated ?? false,
      exit_code: options.exitCode,
      wall_time_seconds: 0.1,
    },
    ...(isError ? { isError: true } : {}),
  };
}

/** Reads decoded Result records directly from `ledger.jsonl`. */
export async function readLedgerResults(
  ledgerPath: string,
): Promise<ResultRecord[]> {
  const rawBytes = await readFile(ledgerPath);
  const records = decodeLedgerLines({ rawBytes });
  return records.filter((record): record is ResultRecord => {
    return record.type === "result";
  });
}

/** Creates a real temp workspace, capture, and open ledger for a test. */
export async function createCheckRunHarness(
  options: Readonly<{ checks: readonly Check[]; initGit?: boolean }>,
): Promise<{
  fixture: CheckpointTempFixture;
  workspace: Workspace;
  checkpoint: Checkpoint;
  selection: DeclaredSelection;
  run: EvidenceRun;
  ledger: Ledger;
}> {
  const fixture = await createCheckpointTempFixture();
  if (options.initGit === true) {
    await initCheckpointGitRepo(fixture.cwd);
  }
  await writeFile(join(fixture.cwd, "status.txt"), "BEFORE\n", "utf8");
  const workspace = await createWorkspace({
    cwd: fixture.cwd,
    packageDir: fixture.packageDir,
  });
  const checkpoint = await capture(workspace);
  const selection = declareChecks(options.checks);
  const run = {
    selection,
    workspace,
    checkpoint,
    startedAt: RUN_STARTED_AT,
  };
  const ledger = await openLedger(run);
  return { fixture, workspace, checkpoint, selection, run, ledger };
}

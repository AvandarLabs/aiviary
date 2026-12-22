import { chmod, lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { capture } from "../../../checkpoint/capture.ts";
import type { createWorkspace } from "../../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import {
  parseChecks,
  type Check,
} from "../../declarations/declarationsHelpers.ts";
import type {
  CheckResult,
  DeclaredSelection,
} from "../../recordsHelpers/recordsHelpers.ts";
import type { EvidenceRef } from "../ledgerHelpers.ts";

/** Fixed run start ISO-8601 timestamp for ledger tests. */
export const RUN_STARTED_AT = "2026-12-21T10:00:00.000Z";

/** Fixed check result ISO-8601 timestamp for ledger tests. */
export const RESULT_RECORDED_AT = "2026-12-21T10:00:01.000Z";

/** Fixed run end ISO-8601 timestamp for ledger tests. */
export const RUN_ENDED_AT = "2026-12-21T10:00:05.000Z";

/** Parses a test declaration list and asserts it is declared. */
export function declareChecks(checks: readonly Check[]): DeclaredSelection {
  const parsed = parseChecks(JSON.stringify(checks));
  if (parsed.kind !== "declared") {
    throw new Error("Expected declared check selection in ledger test.");
  }
  return parsed;
}

/** Builds one ordinary CheckResult with sensible defaults for tests. */
export function makeOrdinaryResult(
  options: Readonly<{
    phase: "baseline" | "completion";
    attempt: number;
    id: string;
    digest: string;
    exitCode: number;
    beforeDigest?: string;
    afterDigest?: string;
    tail?: string;
    truncated?: boolean;
    spill?: CheckResult["spill"];
  }>,
): CheckResult {
  return {
    phase: options.phase,
    attempt: options.attempt,
    id: options.id,
    recordedAt: RESULT_RECORDED_AT,
    durationMs: 42,
    beforeDigest: options.beforeDigest ?? options.digest,
    afterDigest: options.afterDigest ?? options.digest,
    exitCode: options.exitCode,
    tail: options.tail ?? "",
    truncated: options.truncated ?? false,
    spill: options.spill ?? { status: "none" },
  };
}

/** Writes a raw 0600 ledger file in a run directory and returns its ref. */
export async function writeCraftedLedger(
  options: Readonly<{
    selection: DeclaredSelection;
    workspace: Awaited<ReturnType<typeof createWorkspace>>;
    checkpoint: Awaited<ReturnType<typeof capture>>;
    content: Buffer | string;
    startedAt?: string;
  }>,
): Promise<EvidenceRef> {
  const ledgerPath = join(options.checkpoint.directory, "ledger.jsonl");
  await writeFile(ledgerPath, options.content, { mode: 0o600 });
  await chmod(ledgerPath, 0o600);
  const stats = await lstat(ledgerPath, { bigint: true });
  return Object.freeze({
    selection: options.selection,
    workspace: options.workspace,
    checkpoint: options.checkpoint,
    startedAt: options.startedAt ?? RUN_STARTED_AT,
    ledgerIdentity: Object.freeze({ dev: stats.dev, ino: stats.ino }),
  });
}

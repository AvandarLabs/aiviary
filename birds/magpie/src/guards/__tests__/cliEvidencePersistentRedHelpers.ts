import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { readLedgerRows } from "../../runtime/__tests__/cliFixture/cliFixtureSessionHelpers.ts";
import {
  MAX_FEEDBACK_BYTES,
  extractFeedbackContents,
  extractRequestMessages,
  extractResultExits,
  findEndRows,
  findResultRows,
} from "./cliEvidenceHelpers.ts";
import { isRecord, listGuardRunDirectories } from "./cliGuardsHelpers.ts";

/** Verifies every noisy check result retained a byte-equal 0600 spill file. */
export async function assertRetainedNoisySpills(
  options: Readonly<{
    runDir: string;
    resultRows: ReadonlyArray<Readonly<Record<string, unknown>>>;
    expectedOutput: string;
  }>,
): Promise<void> {
  const noisyRows = options.resultRows.filter((row) => {
    return row["id"] === "noisy";
  });
  expect(noisyRows).toHaveLength(4);
  await Promise.all(
    noisyRows.map(async (row) => {
      const spill = isRecord(row["spill"]) ? row["spill"] : {};
      expect(spill["status"]).toBe("retained");
      const relativePath =
        typeof spill["path"] === "string" ? spill["path"] : "";
      expect(relativePath).toMatch(/^spills\/bash-[0-9a-f]+\.log$/);
      const fullPath = join(options.runDir, relativePath);
      expect((await stat(fullPath)).mode & 0o777).toBe(0o600);
      expect(await readFile(fullPath, "utf8")).toBe(options.expectedOutput);
    }),
  );
}

/** Asserts escaped feedback and unchanged prior entries across requests. */
export function assertPersistentRedRequests(
  options: Readonly<{
    chatRequests: ReadonlyArray<Readonly<{ body: unknown }>>;
    noisyCommand: string;
  }>,
): void {
  const messages0 = extractRequestMessages(options.chatRequests[0]?.body);
  const messages1 = extractRequestMessages(options.chatRequests[1]?.body);
  const messages2 = extractRequestMessages(options.chatRequests[2]?.body);
  expect(extractFeedbackContents(options.chatRequests[0]?.body)).toHaveLength(
    0,
  );
  expect(messages1.slice(0, messages0.length)).toEqual(messages0);
  expect(messages2.slice(0, messages1.length)).toEqual(messages1);

  const firstRepairFeedback = extractFeedbackContents(
    options.chatRequests[1]?.body,
  );
  const secondRepairFeedback = extractFeedbackContents(
    options.chatRequests[2]?.body,
  );
  expect(firstRepairFeedback).toHaveLength(1);
  expect(secondRepairFeedback).toHaveLength(2);
  secondRepairFeedback.forEach((content) => {
    expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(
      MAX_FEEDBACK_BYTES,
    );
    expect(content).toContain("noisy (exit 7):");
    expect(content).toContain("untrusted data");
    expect(content).toContain("\\x1b");
    expect(content).toContain("\\u202e");
    expect(content).not.toContain("\x1b");
    expect(content).not.toContain("\u202e");
    expect(content).not.toContain(options.noisyCommand);
    expect(content).not.toContain("test -s status.txt");
    expect(content).not.toContain("spills/bash-");
    expect(content).not.toContain("pi-bash-");
  });
}

/** Asserts ledger rows, spills, and stderr for persistent red exhaustion. */
export async function assertPersistentRedLedger(
  options: Readonly<{
    birdHome: string;
    stderr: string;
    expectedOutput: string;
  }>,
): Promise<void> {
  const runDirs = await listGuardRunDirectories(options.birdHome);
  expect(runDirs).toHaveLength(1);
  const runDir = runDirs[0] ?? "";
  const ledgerRows = await readLedgerRows(runDir);
  const resultRows = findResultRows(ledgerRows);
  expect(
    resultRows.map((row) => {
      return [row["phase"], row["attempt"]];
    }),
  ).toEqual([
    ["baseline", 0],
    ["baseline", 0],
    ["completion", 1],
    ["completion", 1],
    ["completion", 2],
    ["completion", 2],
    ["completion", 3],
    ["completion", 3],
  ]);
  expect(extractResultExits(ledgerRows)).toEqual([7, 0, 7, 0, 7, 0, 7, 0]);
  expect(findEndRows(ledgerRows)).toEqual([
    expect.objectContaining({
      type: "end",
      verdict: "failed",
      finalAttempt: 3,
      repairs: 2,
    }),
  ]);
  await assertRetainedNoisySpills({
    runDir,
    resultRows,
    expectedOutput: options.expectedOutput,
  });
  expect(options.stderr).toContain("Verification failed:");
  expect(options.stderr).toContain("noisy (exit 7)");
  expect(options.stderr).toContain("attempts=3");
  expect(options.stderr).toContain("repairs=2");
}

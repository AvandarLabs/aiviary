import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
} from "../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../checkpoint/capture.ts";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { parseChecks, type Check } from "../declarations.ts";
import {
  isFresh,
  openLedger,
  readEvidence,
  type EvidenceRef,
} from "../ledger.ts";
import {
  MAX_CHECK_TAIL_BYTES,
  MAX_LEDGER_LINE_BYTES,
  decodeLedgerLines,
  encodeLedgerRecordLine,
  type CheckResult,
  type DeclaredSelection,
  type End,
} from "../records.ts";

afterEach(cleanupCheckpointTestFixtures);

const _RUN_STARTED_AT = "2026-12-21T10:00:00.000Z";
const _RESULT_RECORDED_AT = "2026-12-21T10:00:01.000Z";
const _RUN_ENDED_AT = "2026-12-21T10:00:05.000Z";

/** Parses a test declaration list and asserts it is declared. */
function _declareChecks(checks: readonly Check[]): DeclaredSelection {
  const parsed = parseChecks(JSON.stringify(checks));
  if (parsed.kind !== "declared") {
    throw new Error("Expected declared check selection in ledger test.");
  }
  return parsed;
}

/** Builds one ordinary CheckResult with sensible defaults for tests. */
function _makeOrdinaryResult(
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
    recordedAt: _RESULT_RECORDED_AT,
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
async function _writeCraftedLedger(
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
    startedAt: options.startedAt ?? _RUN_STARTED_AT,
    ledgerIdentity: Object.freeze({ dev: stats.dev, ino: stats.ino }),
  });
}

describe("evidence ledger validation and freshness", () => {
  it("only an intact final attempt can certify, and drift, retained-path edits, or changed declarations expire it", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const statusPath = join(fixture.cwd, "status.txt");
    await writeFile(statusPath, "BEFORE\n", "utf8");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const selection = _declareChecks([
      { id: "status", command: "grep -qx AFTER status.txt" },
      { id: "nonempty", command: "test -s status.txt" },
    ]);

    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: _RUN_STARTED_AT,
    });
    const expected = ledger.ref;

    expect(await isFresh(expected)).toBe(false);
    await expect(readEvidence(expected)).rejects.toThrow();

    const baselineDigest = await checkpoint.tree.scan(
      selection.declarationDigest,
    );
    await ledger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "status",
        digest: baselineDigest,
        exitCode: 1,
        tail: "mismatch\\n",
      }),
    );
    await ledger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "nonempty",
        digest: baselineDigest,
        exitCode: 0,
      }),
    );

    expect(await isFresh(expected)).toBe(false);

    // Edit status.txt and create a tool-turn file later hidden by .gitignore.
    await writeFile(statusPath, "AFTER!\n", "utf8");
    const retainedPath = join(fixture.cwd, "tool-generated.txt");
    await writeFile(retainedPath, "v1\n", "utf8");
    expect(await checkpoint.observe()).toBe("changed");
    await writeFile(
      join(fixture.cwd, ".gitignore"),
      "tool-generated.txt\n",
      "utf8",
    );

    const completionDigest = await checkpoint.tree.scan(
      selection.declarationDigest,
    );
    expect(completionDigest).not.toBe(baselineDigest);

    await ledger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "status",
        digest: completionDigest,
        exitCode: 0,
      }),
    );
    await ledger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "nonempty",
        digest: completionDigest,
        exitCode: 0,
      }),
    );

    expect(await isFresh(expected)).toBe(false);

    const verifiedEnd: End = {
      verdict: "verified",
      reason: "All 2 declared checks passed on the current working tree.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: completionDigest,
      endedAt: _RUN_ENDED_AT,
    };
    await ledger.finish(verifiedEnd);
    await ledger.close();
    expect(await isFresh(expected)).toBe(false);
    expect(ledger.acceptPublication()).toBe(true);

    const evidence = await readEvidence(expected);
    expect(evidence.verdict).toBe("verified");
    expect(
      evidence.baseline.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([1, 0]);
    expect(evidence.completions).toHaveLength(1);
    expect(
      evidence.completions[0]?.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([0, 0]);
    expect(evidence.finalDigest).toBe(completionDigest);
    expect(await isFresh(expected)).toBe(true);

    // Changed declarations immediately invalidate freshness and reading.
    const reorderedSelection = _declareChecks([
      { id: "nonempty", command: "test -s status.txt" },
      { id: "status", command: "grep -qx AFTER status.txt" },
    ]);
    const changedRef: EvidenceRef = Object.freeze({
      ...expected,
      selection: reorderedSelection,
    });
    expect(await isFresh(changedRef)).toBe(false);
    await expect(readEvidence(changedRef)).rejects.toThrow();

    // Editing a retained path hidden behind .gitignore invalidates freshness.
    await writeFile(retainedPath, "v2\n", "utf8");
    expect(await isFresh(expected)).toBe(false);
    await writeFile(retainedPath, "v1\n", "utf8");
    expect(await isFresh(expected)).toBe(true);

    // Same-size edit with restored timestamps invalidates freshness.
    const originalStats = await lstat(statusPath);
    await writeFile(statusPath, "DRIFT!\n", "utf8");
    await utimes(statusPath, originalStats.atime, originalStats.mtime);
    expect(await isFresh(expected)).toBe(false);
  });

  it("reads valid failed and unverified ledgers while never certifying them as fresh", async () => {
    const failedFixture = await createCheckpointTempFixture();
    await writeFile(join(failedFixture.cwd, "app.txt"), "v1\n", "utf8");
    const failedWorkspace = await createWorkspace({
      cwd: failedFixture.cwd,
      packageDir: failedFixture.packageDir,
    });
    const failedCheckpoint = await capture(failedWorkspace);
    const selection = _declareChecks([{ id: "unit", command: "pnpm test" }]);
    const digest = await failedCheckpoint.tree.scan(
      selection.declarationDigest,
    );

    const failedLedger = await openLedger({
      selection,
      workspace: failedWorkspace,
      checkpoint: failedCheckpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await failedLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest,
        exitCode: 1,
      }),
    );
    await failedLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest,
        exitCode: 1,
      }),
    );
    await failedLedger.finish({
      verdict: "failed",
      reason: "Completion checks failed.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: digest,
      endedAt: _RUN_ENDED_AT,
    });
    const failedEvidence = await readEvidence(failedLedger.ref);
    expect(failedEvidence.verdict).toBe("failed");
    expect(await isFresh(failedLedger.ref)).toBe(false);

    // Incomplete final attempt can explain an unverified End only.
    const unverifiedFixture = await createCheckpointTempFixture();
    await writeFile(join(unverifiedFixture.cwd, "app.txt"), "v1\n", "utf8");
    const unverifiedWorkspace = await createWorkspace({
      cwd: unverifiedFixture.cwd,
      packageDir: unverifiedFixture.packageDir,
    });
    const unverifiedCheckpoint = await capture(unverifiedWorkspace);
    const twoChecks = _declareChecks([
      { id: "first", command: "pnpm test" },
      { id: "second", command: "pnpm type-check" },
    ]);
    const unverifiedDigest = await unverifiedCheckpoint.tree.scan(
      twoChecks.declarationDigest,
    );
    const unverifiedLedger = await openLedger({
      selection: twoChecks,
      workspace: unverifiedWorkspace,
      checkpoint: unverifiedCheckpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await unverifiedLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "first",
        digest: unverifiedDigest,
        exitCode: 0,
      }),
    );
    await unverifiedLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "second",
        digest: unverifiedDigest,
        exitCode: 0,
      }),
    );
    await unverifiedLedger.append({
      phase: "completion",
      attempt: 1,
      id: "first",
      recordedAt: _RESULT_RECORDED_AT,
      durationMs: 100,
      beforeDigest: unverifiedDigest,
      afterDigest: "unknown",
      failureKind: "timeout",
      tail: "",
      truncated: false,
      spill: { status: "none" },
    });
    await unverifiedLedger.finish({
      verdict: "unverified",
      reason: "Check timed out.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: _RUN_ENDED_AT,
    });
    const unverifiedEvidence = await readEvidence(unverifiedLedger.ref);
    expect(unverifiedEvidence.verdict).toBe("unverified");
    expect(unverifiedEvidence.completions[0]?.[0]?.failureKind).toBe("timeout");
    expect(await isFresh(unverifiedLedger.ref)).toBe(false);
  });

  it("rejects mixed attempts, missing rows, duplicate or trailing End, malformed or torn lines, and another run's file", async () => {
    const selection = _declareChecks([
      { id: "first", command: "pnpm test" },
      { id: "second", command: "pnpm type-check" },
    ]);

    const makeCaseEnv = async () => {
      const fixture = await createCheckpointTempFixture();
      await writeFile(join(fixture.cwd, "a.txt"), "a\n", "utf8");
      const workspace = await createWorkspace({
        cwd: fixture.cwd,
        packageDir: fixture.packageDir,
      });
      const checkpoint = await capture(workspace);
      const digest = await checkpoint.tree.scan(selection.declarationDigest);
      const runLine = encodeLedgerRecordLine({
        version: 1,
        type: "run",
        runId: checkpoint.tree.runId,
        cwd: workspace.cwd,
        cwdIdentity: {
          dev: workspace.cwdIdentity.dev.toString(10),
          ino: workspace.cwdIdentity.ino.toString(10),
        },
        sourceMode: checkpoint.tree.sourceMode,
        omissions: { ...checkpoint.tree.omissions },
        manifest: "manifest.json",
        manifestIdentity: {
          dev: checkpoint.tree.manifestIdentity.dev.toString(10),
          ino: checkpoint.tree.manifestIdentity.ino.toString(10),
        },
        manifestSha256: checkpoint.tree.manifestSha256,
        checks: selection.checks.map((check) => {
          return { id: check.id, command: check.command };
        }),
        declarationDigest: selection.declarationDigest,
        startedAt: _RUN_STARTED_AT,
      });
      return { workspace, checkpoint, digest, runLine };
    };

    const resultLine = (result: Readonly<CheckResult>): Buffer => {
      return encodeLedgerRecordLine({
        version: 1,
        type: "result",
        ...result,
      });
    };

    const endLine = (end: Readonly<End>): Buffer => {
      return encodeLedgerRecordLine({
        version: 1,
        type: "end",
        ...end,
      });
    };

    // 1. Mixed attempts (attempt 1, attempt 2, then attempt 1).
    const mixedEnv = await makeCaseEnv();
    const mixedRef = await _writeCraftedLedger({
      selection,
      workspace: mixedEnv.workspace,
      checkpoint: mixedEnv.checkpoint,
      content: Buffer.concat([
        mixedEnv.runLine,
        resultLine(
          _makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "first",
            digest: mixedEnv.digest,
            exitCode: 0,
          }),
        ),
        resultLine(
          _makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "second",
            digest: mixedEnv.digest,
            exitCode: 0,
          }),
        ),
        resultLine(
          _makeOrdinaryResult({
            phase: "completion",
            attempt: 1,
            id: "first",
            digest: mixedEnv.digest,
            exitCode: 0,
          }),
        ),
        resultLine(
          _makeOrdinaryResult({
            phase: "completion",
            attempt: 2,
            id: "first",
            digest: mixedEnv.digest,
            exitCode: 0,
          }),
        ),
        resultLine(
          _makeOrdinaryResult({
            phase: "completion",
            attempt: 1,
            id: "second",
            digest: mixedEnv.digest,
            exitCode: 0,
          }),
        ),
        endLine({
          verdict: "verified",
          reason: "ok",
          finalAttempt: 2,
          repairs: 0,
          finalDigest: mixedEnv.digest,
          endedAt: _RUN_ENDED_AT,
        }),
      ]),
    });
    await expect(readEvidence(mixedRef)).rejects.toThrow();
    expect(await isFresh(mixedRef)).toBe(false);

    // 2. Missing row in completion paired with verified End.
    const missingEnv = await makeCaseEnv();
    const missingRef = await _writeCraftedLedger({
      selection,
      workspace: missingEnv.workspace,
      checkpoint: missingEnv.checkpoint,
      content: Buffer.concat([
        missingEnv.runLine,
        resultLine(
          _makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "first",
            digest: missingEnv.digest,
            exitCode: 0,
          }),
        ),
        resultLine(
          _makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "second",
            digest: missingEnv.digest,
            exitCode: 0,
          }),
        ),
        resultLine(
          _makeOrdinaryResult({
            phase: "completion",
            attempt: 1,
            id: "first",
            digest: missingEnv.digest,
            exitCode: 0,
          }),
        ),
        endLine({
          verdict: "verified",
          reason: "ok",
          finalAttempt: 1,
          repairs: 0,
          finalDigest: missingEnv.digest,
          endedAt: _RUN_ENDED_AT,
        }),
      ]),
    });
    await expect(readEvidence(missingRef)).rejects.toThrow();

    // 3. Duplicate End and trailing row after End.
    const dupEndEnv = await makeCaseEnv();
    const validBody = Buffer.concat([
      dupEndEnv.runLine,
      resultLine(
        _makeOrdinaryResult({
          phase: "baseline",
          attempt: 0,
          id: "first",
          digest: dupEndEnv.digest,
          exitCode: 0,
        }),
      ),
      resultLine(
        _makeOrdinaryResult({
          phase: "baseline",
          attempt: 0,
          id: "second",
          digest: dupEndEnv.digest,
          exitCode: 0,
        }),
      ),
      resultLine(
        _makeOrdinaryResult({
          phase: "completion",
          attempt: 1,
          id: "first",
          digest: dupEndEnv.digest,
          exitCode: 0,
        }),
      ),
      resultLine(
        _makeOrdinaryResult({
          phase: "completion",
          attempt: 1,
          id: "second",
          digest: dupEndEnv.digest,
          exitCode: 0,
        }),
      ),
      endLine({
        verdict: "verified",
        reason: "ok",
        finalAttempt: 1,
        repairs: 0,
        finalDigest: dupEndEnv.digest,
        endedAt: _RUN_ENDED_AT,
      }),
    ]);
    const dupEndRef = await _writeCraftedLedger({
      selection,
      workspace: dupEndEnv.workspace,
      checkpoint: dupEndEnv.checkpoint,
      content: Buffer.concat([
        validBody,
        endLine({
          verdict: "verified",
          reason: "duplicate",
          finalAttempt: 1,
          repairs: 0,
          finalDigest: dupEndEnv.digest,
          endedAt: _RUN_ENDED_AT,
        }),
      ]),
    });
    await expect(readEvidence(dupEndRef)).rejects.toThrow();

    // 4. Torn (missing trailing newline) and malformed lines.
    const tornEnv = await makeCaseEnv();
    const validEndBuffer = Buffer.concat([
      tornEnv.runLine,
      endLine({
        verdict: "unverified",
        reason: "aborted before baseline",
        finalAttempt: 0,
        repairs: 0,
        finalDigest: "unknown",
        endedAt: _RUN_ENDED_AT,
      }),
    ]);
    const tornRef = await _writeCraftedLedger({
      selection,
      workspace: tornEnv.workspace,
      checkpoint: tornEnv.checkpoint,
      content: validEndBuffer.subarray(0, validEndBuffer.length - 1),
    });
    await expect(readEvidence(tornRef)).rejects.toThrow();

    const malformedEnv = await makeCaseEnv();
    const malformedRef = await _writeCraftedLedger({
      selection,
      workspace: malformedEnv.workspace,
      checkpoint: malformedEnv.checkpoint,
      content: Buffer.concat([
        malformedEnv.runLine,
        Buffer.from('{"version":1,"type":"end","extra":true}\n', "utf8"),
      ]),
    });
    await expect(readEvidence(malformedRef)).rejects.toThrow();

    // Invalid UTF-8 and oversized line rejected by decodeLedgerLines.
    expect(() => {
      decodeLedgerLines(Buffer.from([0xff, 0xfe, 0x0a]));
    }).toThrow();
    expect(() => {
      decodeLedgerLines(
        Buffer.from(`${"a".repeat(MAX_LEDGER_LINE_BYTES)}\n`, "utf8"),
      );
    }).toThrow();
    expect(() => {
      encodeLedgerRecordLine({
        version: 1,
        type: "result",
        ..._makeOrdinaryResult({
          phase: "baseline",
          attempt: 0,
          id: "first",
          digest: malformedEnv.digest,
          exitCode: 0,
          tail: "x".repeat(MAX_CHECK_TAIL_BYTES + 1),
        }),
      });
    }).toThrow();

    // 5. Another run's ledger file fails closed.
    const runA = await makeCaseEnv();
    const runB = await makeCaseEnv();
    const ledgerA = await openLedger({
      selection,
      workspace: runA.workspace,
      checkpoint: runA.checkpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await ledgerA.finish({
      verdict: "unverified",
      reason: "stopped",
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: _RUN_ENDED_AT,
    });
    const crossRunRef: EvidenceRef = Object.freeze({
      selection,
      workspace: runB.workspace,
      checkpoint: runB.checkpoint,
      startedAt: _RUN_STARTED_AT,
      ledgerIdentity: ledgerA.ref.ledgerIdentity,
    });
    await expect(readEvidence(crossRunRef)).rejects.toThrow();
    expect(await isFresh(crossRunRef)).toBe(false);
  });

  it("same bytes at a different inode are foreign during write, finish, and post-finish reads", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const selection = _declareChecks([{ id: "unit", command: "pnpm test" }]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);

    const closeSpies: Array<ReturnType<typeof vi.fn>> = [];
    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: _RUN_STARTED_AT,
      io: {
        open: async (filePath, flags, mode) => {
          const handle = await open(filePath, flags, mode);
          const originalClose = handle.close.bind(handle);
          const closeSpy = vi.fn(() => {
            return originalClose();
          });
          closeSpies.push(closeSpy);
          return new Proxy(handle, {
            get(target, property) {
              if (property === "close") {
                return closeSpy;
              }
              const value: unknown = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      },
    });
    await ledger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest,
        exitCode: 0,
      }),
    );
    await ledger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest,
        exitCode: 0,
      }),
    );

    // Replace open ledger.jsonl with an identical byte copy (different inode).
    const clonePath = join(checkpoint.directory, "ledger-copy.jsonl");
    await copyFile(ledger.path, clonePath);
    await chmod(clonePath, 0o600);
    await rename(clonePath, ledger.path);

    const end: End = {
      verdict: "verified",
      reason: "All checks passed.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: digest,
      endedAt: _RUN_ENDED_AT,
    };
    await expect(ledger.finish(end)).rejects.toThrow(
      /identity|foreign|inode|link/i,
    );
    expect(await isFresh(ledger.ref)).toBe(false);
    await expect(readEvidence(ledger.ref)).rejects.toThrow();
    await ledger.close();
    // Every opened handle was closed cleanly.
    closeSpies.forEach((spy) => {
      expect(spy).toHaveBeenCalledTimes(1);
    });

    // Verify post-finish identical copy invalidates readEvidence and isFresh.
    const postFixture = await createCheckpointTempFixture();
    await writeFile(join(postFixture.cwd, "app.txt"), "v1\n", "utf8");
    const postWorkspace = await createWorkspace({
      cwd: postFixture.cwd,
      packageDir: postFixture.packageDir,
    });
    const postCheckpoint = await capture(postWorkspace);
    const postDigest = await postCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const postLedger = await openLedger({
      selection,
      workspace: postWorkspace,
      checkpoint: postCheckpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await postLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: postDigest,
        exitCode: 0,
      }),
    );
    await postLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: postDigest,
        exitCode: 0,
      }),
    );
    await postLedger.finish({
      verdict: "verified",
      reason: "All checks passed.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: postDigest,
      endedAt: _RUN_ENDED_AT,
    });
    expect(await isFresh(postLedger.ref)).toBe(false);
    expect(postLedger.acceptPublication()).toBe(true);
    expect(await isFresh(postLedger.ref)).toBe(true);

    const originalBytes = await readFile(postLedger.path);
    const postClone = join(postCheckpoint.directory, "post-copy.jsonl");
    await writeFile(postClone, originalBytes, { mode: 0o600 });
    await chmod(postClone, 0o600);
    await rename(postClone, postLedger.path);
    expect(await readFile(postLedger.path)).toEqual(originalBytes);
    await expect(readEvidence(postLedger.ref)).rejects.toThrow();
    expect(await isFresh(postLedger.ref)).toBe(false);
  });

  it("rejects exclusive collision, symlink/parent swaps, mode drift, hard links, and in-place tampering", async () => {
    const selection = _declareChecks([{ id: "unit", command: "pnpm test" }]);

    // 1. Exclusive collision never overwrites or truncates existing history.
    const collisionFixture = await createCheckpointTempFixture();
    await writeFile(join(collisionFixture.cwd, "a.txt"), "a\n", "utf8");
    const collisionWorkspace = await createWorkspace({
      cwd: collisionFixture.cwd,
      packageDir: collisionFixture.packageDir,
    });
    const collisionCheckpoint = await capture(collisionWorkspace);
    const firstLedger = await openLedger({
      selection,
      workspace: collisionWorkspace,
      checkpoint: collisionCheckpoint,
      startedAt: _RUN_STARTED_AT,
    });
    const existingBytes = await readFile(firstLedger.path);
    await expect(
      openLedger({
        selection,
        workspace: collisionWorkspace,
        checkpoint: collisionCheckpoint,
        startedAt: _RUN_STARTED_AT,
      }),
    ).rejects.toThrow();
    expect(await readFile(firstLedger.path)).toEqual(existingBytes);
    await firstLedger.close();

    // 2. Symlink ledger, loose modes, hard link, and parent directory swap.
    const swapFixture = await createCheckpointTempFixture();
    await writeFile(join(swapFixture.cwd, "a.txt"), "a\n", "utf8");
    const swapWorkspace = await createWorkspace({
      cwd: swapFixture.cwd,
      packageDir: swapFixture.packageDir,
    });
    const swapCheckpoint = await capture(swapWorkspace);
    const swapDigest = await swapCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const swapLedger = await openLedger({
      selection,
      workspace: swapWorkspace,
      checkpoint: swapCheckpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await swapLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: swapDigest,
        exitCode: 0,
      }),
    );
    await swapLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: swapDigest,
        exitCode: 0,
      }),
    );
    await swapLedger.finish({
      verdict: "verified",
      reason: "ok",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: swapDigest,
      endedAt: _RUN_ENDED_AT,
    });
    expect(await isFresh(swapLedger.ref)).toBe(false);
    expect(swapLedger.acceptPublication()).toBe(true);
    expect(await isFresh(swapLedger.ref)).toBe(true);

    // Hard link raises nlink to 2 -> rejected until unlinked.
    const hardLinkPath = join(swapCheckpoint.directory, "ledger-hardlink");
    await link(swapLedger.path, hardLinkPath);
    await expect(readEvidence(swapLedger.ref)).rejects.toThrow();
    await unlink(hardLinkPath);
    expect(await isFresh(swapLedger.ref)).toBe(true);

    // Loose permissions on ledger (0644) -> rejected until restored.
    await chmod(swapLedger.path, 0o644);
    await expect(readEvidence(swapLedger.ref)).rejects.toThrow();
    await chmod(swapLedger.path, 0o600);
    expect(await isFresh(swapLedger.ref)).toBe(true);

    // In-place valid-JSONL edit on same inode fails running SHA-256 check.
    const backupBytes = await readFile(swapLedger.path);
    const originalSnippet = Buffer.from('"reason":"ok"', "utf8");
    const replacementSnippet = Buffer.from('"reason":"no"', "utf8");
    const snippetOffset = backupBytes.indexOf(originalSnippet);
    expect(snippetOffset).toBeGreaterThan(-1);
    const tamperHandle = await open(swapLedger.path, "r+");
    try {
      await tamperHandle.write(
        replacementSnippet,
        0,
        replacementSnippet.byteLength,
        snippetOffset,
      );
    } finally {
      await tamperHandle.close();
    }
    const mutatedBytes = await readFile(swapLedger.path);
    expect(mutatedBytes.byteLength).toBe(backupBytes.byteLength);
    expect(decodeLedgerLines(mutatedBytes)).toHaveLength(4);
    const clonedIdentityRef: EvidenceRef = Object.freeze({
      ...swapLedger.ref,
      ledgerIdentity: Object.freeze({
        dev: swapLedger.ref.ledgerIdentity.dev,
        ino: swapLedger.ref.ledgerIdentity.ino,
      }),
    });
    await expect(readEvidence(swapLedger.ref)).rejects.toThrow(
      /original written run history/i,
    );
    expect(await isFresh(swapLedger.ref)).toBe(false);
    await expect(readEvidence(clonedIdentityRef)).rejects.toThrow(
      /original written run history/i,
    );
    expect(await isFresh(clonedIdentityRef)).toBe(false);
    // Restore exact bytes on the same inode.
    const restoreHandle = await open(swapLedger.path, "r+");
    try {
      await restoreHandle.write(backupBytes, 0, backupBytes.length, 0);
    } finally {
      await restoreHandle.close();
    }
    expect(await isFresh(swapLedger.ref)).toBe(true);
    expect(await isFresh(clonedIdentityRef)).toBe(true);

    // Symlink replacement of ledger.jsonl -> rejected.
    const movedLedger = join(swapFixture.root, "moved-ledger.jsonl");
    await rename(swapLedger.path, movedLedger);
    await symlink(movedLedger, swapLedger.path);
    await expect(readEvidence(swapLedger.ref)).rejects.toThrow();
    await unlink(swapLedger.path);
    await rename(movedLedger, swapLedger.path);
    expect(await isFresh(swapLedger.ref)).toBe(true);

    // Parent run directory swap (new inode, same contents) is rejected.
    const oldRunDir = `${swapCheckpoint.directory}-old`;
    await rename(swapCheckpoint.directory, oldRunDir);
    await mkdir(swapCheckpoint.directory, { mode: 0o700 });
    await copyFile(
      join(oldRunDir, "manifest.json"),
      join(swapCheckpoint.directory, "manifest.json"),
    );
    await chmod(join(swapCheckpoint.directory, "manifest.json"), 0o600);
    await copyFile(
      join(oldRunDir, "ledger.jsonl"),
      join(swapCheckpoint.directory, "ledger.jsonl"),
    );
    await chmod(join(swapCheckpoint.directory, "ledger.jsonl"), 0o600);
    await expect(readEvidence(swapLedger.ref)).rejects.toThrow();
  });

  it("validates retained spill integrity, rejects missing or unsafe spills, and blocks lost spills from certification", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const selection = _declareChecks([{ id: "unit", command: "pnpm test" }]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);

    const spillsDir = join(checkpoint.directory, "spills");
    await mkdir(spillsDir, { mode: 0o700 });
    const spillRelative = "spills/bash-0123456789abcdef0123456789abcdef.log";
    const spillAbsolute = join(checkpoint.directory, spillRelative);
    const spillOriginalBytes = Buffer.from("full test log\n", "utf8");
    await writeFile(spillAbsolute, spillOriginalBytes, { mode: 0o600 });
    await chmod(spillAbsolute, 0o600);
    const spillStats = await lstat(spillAbsolute, { bigint: true });
    const retainedSpill: CheckResult["spill"] = {
      status: "retained",
      path: spillRelative,
      identity: {
        dev: spillStats.dev.toString(10),
        ino: spillStats.ino.toString(10),
      },
      byteLength: spillOriginalBytes.byteLength,
      sha256: createHash("sha256").update(spillOriginalBytes).digest("hex"),
    };

    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await ledger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest,
        exitCode: 1,
        truncated: true,
        spill: retainedSpill,
      }),
    );
    await ledger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest,
        exitCode: 0,
        truncated: true,
        spill: retainedSpill,
      }),
    );
    await ledger.finish({
      verdict: "verified",
      reason: "All checks passed with retained spill.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: digest,
      endedAt: _RUN_ENDED_AT,
    });
    expect(await isFresh(ledger.ref)).toBe(false);
    expect(ledger.acceptPublication()).toBe(true);
    expect(await isFresh(ledger.ref)).toBe(true);

    // Loose permissions on spill file or spills directory reject reading.
    await chmod(spillAbsolute, 0o644);
    await expect(readEvidence(ledger.ref)).rejects.toThrow();
    await chmod(spillAbsolute, 0o600);
    expect(await isFresh(ledger.ref)).toBe(true);

    // Same-length in-place edit on same inode fails streaming SHA-256 check.
    const sameLenHandle = await open(spillAbsolute, "r+");
    try {
      const forged = Buffer.from("FAKE test log\n", "utf8");
      await sameLenHandle.write(forged, 0, forged.byteLength, 0);
    } finally {
      await sameLenHandle.close();
    }
    await expect(readEvidence(ledger.ref)).rejects.toThrow(/SHA-256|digest/i);
    expect(await isFresh(ledger.ref)).toBe(false);

    // Different-length in-place truncation fails byte-length check.
    const truncHandle = await open(spillAbsolute, "r+");
    try {
      await truncHandle.truncate(4);
    } finally {
      await truncHandle.close();
    }
    await expect(readEvidence(ledger.ref)).rejects.toThrow(/byte count/i);
    expect(await isFresh(ledger.ref)).toBe(false);

    // Restore original bytes on the original inode -> fresh again.
    const restoreSpillHandle = await open(spillAbsolute, "r+");
    try {
      await restoreSpillHandle.truncate(0);
      await restoreSpillHandle.write(
        spillOriginalBytes,
        0,
        spillOriginalBytes.byteLength,
        0,
      );
    } finally {
      await restoreSpillHandle.close();
    }
    expect(await isFresh(ledger.ref)).toBe(true);

    // Same-path replacement with byte-identical copy on a new inode fails.
    const replacementSpill = join(spillsDir, "replacement.log");
    await writeFile(replacementSpill, spillOriginalBytes, { mode: 0o600 });
    await chmod(replacementSpill, 0o600);
    await rename(replacementSpill, spillAbsolute);
    await expect(readEvidence(ledger.ref)).rejects.toThrow(/identity/i);
    expect(await isFresh(ledger.ref)).toBe(false);

    // Deleting retained spill invalidates evidence immediately.
    await unlink(spillAbsolute);
    await expect(readEvidence(ledger.ref)).rejects.toThrow();
    expect(await isFresh(ledger.ref)).toBe(false);

    // A zero exit with lost spill cannot produce a verified End.
    const lostFixture = await createCheckpointTempFixture();
    await writeFile(join(lostFixture.cwd, "app.txt"), "v1\n", "utf8");
    const lostWorkspace = await createWorkspace({
      cwd: lostFixture.cwd,
      packageDir: lostFixture.packageDir,
    });
    const lostCheckpoint = await capture(lostWorkspace);
    const lostDigest = await lostCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const lostLedger = await openLedger({
      selection,
      workspace: lostWorkspace,
      checkpoint: lostCheckpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await lostLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: lostDigest,
        exitCode: 0,
      }),
    );
    await lostLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: lostDigest,
        exitCode: 0,
        truncated: true,
        spill: { status: "lost" },
      }),
    );
    await expect(
      lostLedger.finish({
        verdict: "verified",
        reason: "cannot verify lost spill",
        finalAttempt: 1,
        repairs: 0,
        finalDigest: lostDigest,
        endedAt: _RUN_ENDED_AT,
      }),
    ).rejects.toThrow();
    expect(await isFresh(lostLedger.ref)).toBe(false);
    await lostLedger.close();
  });

  it("poisons the writer and closes handles cleanly on write/sync errors and idempotent close", async () => {
    const selection = _declareChecks([{ id: "unit", command: "pnpm test" }]);

    const wrapHandle = (
      handle: FileHandle,
      overrides: Readonly<{
        failWriteOnCall?: number;
        failSyncOnCall?: number;
        onClose: () => void;
      }>,
    ): FileHandle => {
      let writeCalls = 0;
      let syncCalls = 0;
      const originalWrite = handle.write.bind(handle);
      const originalSync = handle.sync.bind(handle);
      const originalClose = handle.close.bind(handle);
      return new Proxy(handle, {
        get(target, property) {
          if (property === "write") {
            return (...args: Parameters<FileHandle["write"]>) => {
              writeCalls += 1;
              if (writeCalls === overrides.failWriteOnCall) {
                return Promise.reject(
                  new Error("Injected disk write failure."),
                );
              }
              return originalWrite(...args);
            };
          }
          if (property === "sync") {
            return () => {
              syncCalls += 1;
              if (syncCalls === overrides.failSyncOnCall) {
                return Promise.reject(new Error("Injected fsync failure."));
              }
              return originalSync();
            };
          }
          if (property === "close") {
            return () => {
              overrides.onClose();
              return originalClose();
            };
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };

    // 1. Sync failure during openLedger closes the handle and rejects.
    const openFailFixture = await createCheckpointTempFixture();
    await writeFile(join(openFailFixture.cwd, "a.txt"), "a\n", "utf8");
    const openFailWorkspace = await createWorkspace({
      cwd: openFailFixture.cwd,
      packageDir: openFailFixture.packageDir,
    });
    const openFailCheckpoint = await capture(openFailWorkspace);
    const openFailCloseSpy = vi.fn();
    await expect(
      openLedger({
        selection,
        workspace: openFailWorkspace,
        checkpoint: openFailCheckpoint,
        startedAt: _RUN_STARTED_AT,
        io: {
          open: async (filePath, flags, mode) => {
            const handle = await open(filePath, flags, mode);
            return String(filePath).endsWith("ledger.jsonl")
              ? wrapHandle(handle, {
                  failSyncOnCall: 1,
                  onClose: openFailCloseSpy,
                })
              : handle;
          },
        },
      }),
    ).rejects.toThrow(/fsync/i);
    expect(openFailCloseSpy).toHaveBeenCalledTimes(1);

    // 2. Write failure poisons writer, closes handle, keeps prior bytes.
    const appendFailFixture = await createCheckpointTempFixture();
    await writeFile(join(appendFailFixture.cwd, "a.txt"), "a\n", "utf8");
    const appendFailWorkspace = await createWorkspace({
      cwd: appendFailFixture.cwd,
      packageDir: appendFailFixture.packageDir,
    });
    const appendFailCheckpoint = await capture(appendFailWorkspace);
    const appendDigest = await appendFailCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const appendCloseSpy = vi.fn();
    const appendLedger = await openLedger({
      selection,
      workspace: appendFailWorkspace,
      checkpoint: appendFailCheckpoint,
      startedAt: _RUN_STARTED_AT,
      io: {
        open: async (filePath, flags, mode) => {
          const handle = await open(filePath, flags, mode);
          return String(filePath).endsWith("ledger.jsonl")
            ? wrapHandle(handle, {
                failWriteOnCall: 2,
                onClose: appendCloseSpy,
              })
            : handle;
        },
      },
    });
    const runBytes = await readFile(appendLedger.path);
    await expect(
      appendLedger.append(
        _makeOrdinaryResult({
          phase: "baseline",
          attempt: 0,
          id: "unit",
          digest: appendDigest,
          exitCode: 0,
        }),
      ),
    ).rejects.toThrow(/write failure/i);
    expect(appendCloseSpy).toHaveBeenCalledTimes(1);
    expect(await readFile(appendLedger.path)).toEqual(runBytes);
    await expect(
      appendLedger.finish({
        verdict: "unverified",
        reason: "poisoned",
        finalAttempt: 0,
        repairs: 0,
        finalDigest: "unknown",
        endedAt: _RUN_ENDED_AT,
      }),
    ).rejects.toThrow();
    // Repeated close is idempotent and does not double-close the handle.
    await appendLedger.close();
    await appendLedger.close();
    expect(appendCloseSpy).toHaveBeenCalledTimes(1);
  });

  it("supports multi-attempt repairs, rejects stale earlier green attempts, guards-dir swaps, bad manifests, and missing spills at finish", async () => {
    const selection = _declareChecks([
      { id: "first", command: "pnpm test" },
      { id: "second", command: "pnpm type-check" },
    ]);

    // 1. Multi-attempt recovery (baseline -> red -> red -> green, repairs=2).
    const multiFixture = await createCheckpointTempFixture();
    await writeFile(join(multiFixture.cwd, "app.txt"), "v0\n", "utf8");
    const multiWorkspace = await createWorkspace({
      cwd: multiFixture.cwd,
      packageDir: multiFixture.packageDir,
    });
    const multiCheckpoint = await capture(multiWorkspace);
    const d0 = await multiCheckpoint.tree.scan(selection.declarationDigest);
    const multiLedger = await openLedger({
      selection,
      workspace: multiWorkspace,
      checkpoint: multiCheckpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await multiLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "first",
        digest: d0,
        exitCode: 1,
      }),
    );
    await multiLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "second",
        digest: d0,
        exitCode: 1,
      }),
    );

    await writeFile(join(multiFixture.cwd, "app.txt"), "v1\n", "utf8");
    const d1 = await multiCheckpoint.tree.scan(selection.declarationDigest);
    await multiLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "first",
        digest: d1,
        exitCode: 1,
      }),
    );
    await multiLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "second",
        digest: d1,
        exitCode: 0,
      }),
    );

    await writeFile(join(multiFixture.cwd, "app.txt"), "v2\n", "utf8");
    const d2 = await multiCheckpoint.tree.scan(selection.declarationDigest);
    await multiLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 2,
        id: "first",
        digest: d2,
        exitCode: 0,
      }),
    );
    await multiLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 2,
        id: "second",
        digest: d2,
        exitCode: 2,
      }),
    );

    await writeFile(join(multiFixture.cwd, "app.txt"), "v3\n", "utf8");
    const d3 = await multiCheckpoint.tree.scan(selection.declarationDigest);
    await multiLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 3,
        id: "first",
        digest: d3,
        exitCode: 0,
      }),
    );
    await multiLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 3,
        id: "second",
        digest: d3,
        exitCode: 0,
      }),
    );
    await multiLedger.finish({
      verdict: "verified",
      reason: "Recovered on attempt 3 after 2 repairs.",
      finalAttempt: 3,
      repairs: 2,
      finalDigest: d3,
      endedAt: _RUN_ENDED_AT,
    });
    const multiEvidence = await readEvidence(multiLedger.ref);
    expect(multiEvidence.completions).toHaveLength(3);
    expect(await isFresh(multiLedger.ref)).toBe(false);
    expect(multiLedger.acceptPublication()).toBe(true);
    expect(await isFresh(multiLedger.ref)).toBe(true);

    // Swapping <birdHome>/guards while keeping runDir/ledger inodes rejects.
    const guardsDir = join(multiFixture.birdHome, "guards");
    const movedGuards = join(multiFixture.root, "old-guards");
    const runBasename = multiCheckpoint.directory.slice(
      multiCheckpoint.directory.lastIndexOf("/") + 1,
    );
    await rename(guardsDir, movedGuards);
    await mkdir(guardsDir, { mode: 0o700 });
    await rename(join(movedGuards, runBasename), join(guardsDir, runBasename));
    const multiClonedRef: EvidenceRef = Object.freeze({
      ...multiLedger.ref,
      ledgerIdentity: Object.freeze({
        dev: multiLedger.ref.ledgerIdentity.dev,
        ino: multiLedger.ref.ledgerIdentity.ino,
      }),
    });
    await expect(readEvidence(multiLedger.ref)).rejects.toThrow();
    expect(await isFresh(multiLedger.ref)).toBe(false);
    await expect(readEvidence(multiClonedRef)).rejects.toThrow();
    expect(await isFresh(multiClonedRef)).toBe(false);

    // Restore guards directory, then deleting manifest.json fails closed.
    await rename(join(guardsDir, runBasename), join(movedGuards, runBasename));
    await rename(guardsDir, join(multiFixture.root, "spare-guards"));
    await rename(movedGuards, guardsDir);
    expect(await isFresh(multiLedger.ref)).toBe(true);
    const manifestPath = join(multiCheckpoint.directory, "manifest.json");
    await unlink(manifestPath);
    await expect(readEvidence(multiLedger.ref)).rejects.toThrow();

    // 2. Rejects unescaped control/bidi in tail and repairs > 2.
    expect(() => {
      encodeLedgerRecordLine({
        version: 1,
        type: "result",
        ..._makeOrdinaryResult({
          phase: "baseline",
          attempt: 0,
          id: "first",
          digest: d0,
          exitCode: 0,
          tail: "unsafe\x1b[31mred",
        }),
      });
    }).toThrow();
    expect(() => {
      encodeLedgerRecordLine({
        version: 1,
        type: "result",
        ..._makeOrdinaryResult({
          phase: "baseline",
          attempt: 0,
          id: "first",
          digest: d0,
          exitCode: 0,
          tail: "bidi\u202ehidden",
        }),
      });
    }).toThrow();
    expect(() => {
      encodeLedgerRecordLine({
        version: 1,
        type: "end",
        verdict: "verified",
        reason: "too many repairs",
        finalAttempt: 4,
        repairs: 3,
        finalDigest: d0,
        endedAt: _RUN_ENDED_AT,
      });
    }).toThrow();
    expect(() => {
      encodeLedgerRecordLine({
        version: 1,
        type: "end",
        verdict: "unverified",
        reason: "repairs exceed attempts",
        finalAttempt: 1,
        repairs: 2,
        finalDigest: "unknown",
        endedAt: _RUN_ENDED_AT,
      });
    }).toThrow();
    expect(() => {
      encodeLedgerRecordLine({
        version: 1,
        type: "end",
        verdict: "unverified",
        reason: "aborted during first repair",
        finalAttempt: 1,
        repairs: 1,
        finalDigest: "unknown",
        endedAt: _RUN_ENDED_AT,
      });
    }).not.toThrow();

    // 3. Earlier green attempt followed by red cannot be certified verified.
    const singleSelection = _declareChecks([
      { id: "unit", command: "pnpm test" },
    ]);
    const staleGreenFixture = await createCheckpointTempFixture();
    await writeFile(join(staleGreenFixture.cwd, "a.txt"), "a\n", "utf8");
    const staleGreenWorkspace = await createWorkspace({
      cwd: staleGreenFixture.cwd,
      packageDir: staleGreenFixture.packageDir,
    });
    const staleGreenCheckpoint = await capture(staleGreenWorkspace);
    const sgDigest = await staleGreenCheckpoint.tree.scan(
      singleSelection.declarationDigest,
    );
    const sgLedger = await openLedger({
      selection: singleSelection,
      workspace: staleGreenWorkspace,
      checkpoint: staleGreenCheckpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await sgLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: sgDigest,
        exitCode: 0,
      }),
    );
    await sgLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: sgDigest,
        exitCode: 0,
      }),
    );
    await sgLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 2,
        id: "unit",
        digest: sgDigest,
        exitCode: 1,
      }),
    );
    await expect(
      sgLedger.finish({
        verdict: "verified",
        reason: "stale attempt 1 passed",
        finalAttempt: 1,
        repairs: 0,
        finalDigest: sgDigest,
        endedAt: _RUN_ENDED_AT,
      }),
    ).rejects.toThrow();
    await sgLedger.close();

    // 4. Missing retained spill rejects finish() via read-back validation.
    const missingSpillFixture = await createCheckpointTempFixture();
    await writeFile(join(missingSpillFixture.cwd, "a.txt"), "a\n", "utf8");
    const missingSpillWorkspace = await createWorkspace({
      cwd: missingSpillFixture.cwd,
      packageDir: missingSpillFixture.packageDir,
    });
    const missingSpillCheckpoint = await capture(missingSpillWorkspace);
    const msDigest = await missingSpillCheckpoint.tree.scan(
      singleSelection.declarationDigest,
    );
    const msLedger = await openLedger({
      selection: singleSelection,
      workspace: missingSpillWorkspace,
      checkpoint: missingSpillCheckpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await msLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: msDigest,
        exitCode: 0,
      }),
    );
    await msLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: msDigest,
        exitCode: 0,
        truncated: true,
        spill: {
          status: "retained",
          path: "spills/bash-ffffffffffffffffffffffffffffffff.log",
          identity: { dev: "1", ino: "999999" },
          byteLength: 10,
          sha256: "a".repeat(64),
        },
      }),
    );
    await expect(
      msLedger.finish({
        verdict: "verified",
        reason: "spill missing on disk",
        finalAttempt: 1,
        repairs: 0,
        finalDigest: msDigest,
        endedAt: _RUN_ENDED_AT,
      }),
    ).rejects.toThrow();
    expect(await isFresh(msLedger.ref)).toBe(false);
    await msLedger.close();
  });

  it("pins checkpoint.tree trackers across cloned refs, failed opens, re-statted replacements, and concurrent writes", async () => {
    const selection = _declareChecks([{ id: "unit", command: "pnpm test" }]);

    // 1. Pre-existing ledger.jsonl on a fresh checkpoint fails O_EXCL safely.
    const preexistingFixture = await createCheckpointTempFixture();
    await writeFile(join(preexistingFixture.cwd, "a.txt"), "a\n", "utf8");
    const preexistingWorkspace = await createWorkspace({
      cwd: preexistingFixture.cwd,
      packageDir: preexistingFixture.packageDir,
    });
    const preexistingCheckpoint = await capture(preexistingWorkspace);
    const preexistingPath = join(
      preexistingCheckpoint.directory,
      "ledger.jsonl",
    );
    await writeFile(preexistingPath, "existing\n", { mode: 0o600 });
    await chmod(preexistingPath, 0o600);
    await expect(
      openLedger({
        selection,
        workspace: preexistingWorkspace,
        checkpoint: preexistingCheckpoint,
        startedAt: _RUN_STARTED_AT,
      }),
    ).rejects.toThrow();
    expect(await readFile(preexistingPath, "utf8")).toBe("existing\n");

    // 2. Re-statted replaced inode and second open on same checkpoint fail.
    const pinFixture = await createCheckpointTempFixture();
    await writeFile(join(pinFixture.cwd, "a.txt"), "a\n", "utf8");
    const pinWorkspace = await createWorkspace({
      cwd: pinFixture.cwd,
      packageDir: pinFixture.packageDir,
    });
    const pinCheckpoint = await capture(pinWorkspace);
    const pinDigest = await pinCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const pinLedger = await openLedger({
      selection,
      workspace: pinWorkspace,
      checkpoint: pinCheckpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await pinLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: pinDigest,
        exitCode: 0,
      }),
    );
    await pinLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: pinDigest,
        exitCode: 0,
      }),
    );
    await pinLedger.finish({
      verdict: "verified",
      reason: "ok",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: pinDigest,
      endedAt: _RUN_ENDED_AT,
    });

    const originalBytes = await readFile(pinLedger.path);
    const replacedPath = join(pinCheckpoint.directory, "replaced.jsonl");
    await writeFile(replacedPath, originalBytes, { mode: 0o600 });
    await chmod(replacedPath, 0o600);
    await rename(replacedPath, pinLedger.path);
    const replacedStats = await lstat(pinLedger.path, { bigint: true });
    const restattedRef: EvidenceRef = Object.freeze({
      selection,
      workspace: pinWorkspace,
      checkpoint: pinCheckpoint,
      startedAt: _RUN_STARTED_AT,
      ledgerIdentity: Object.freeze({
        dev: replacedStats.dev,
        ino: replacedStats.ino,
      }),
    });
    await expect(readEvidence(restattedRef)).rejects.toThrow(/identity/i);
    expect(await isFresh(restattedRef)).toBe(false);

    // Unlinking ledger.jsonl cannot reopen a second ledger on the same tree.
    await unlink(pinLedger.path);
    await expect(
      openLedger({
        selection,
        workspace: pinWorkspace,
        checkpoint: pinCheckpoint,
        startedAt: _RUN_STARTED_AT,
      }),
    ).rejects.toThrow(/already opened/i);

    // 3. Failed openLedger poisons checkpoint.tree for crafted or cloned reads.
    const poisonOpenFixture = await createCheckpointTempFixture();
    await writeFile(join(poisonOpenFixture.cwd, "a.txt"), "a\n", "utf8");
    const poisonOpenWorkspace = await createWorkspace({
      cwd: poisonOpenFixture.cwd,
      packageDir: poisonOpenFixture.packageDir,
    });
    const poisonOpenCheckpoint = await capture(poisonOpenWorkspace);
    const poisonDigest = await poisonOpenCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    await expect(
      openLedger({
        selection,
        workspace: poisonOpenWorkspace,
        checkpoint: poisonOpenCheckpoint,
        startedAt: _RUN_STARTED_AT,
        io: {
          open: async (filePath, flags, mode) => {
            const handle = await open(filePath, flags, mode);
            if (!String(filePath).endsWith("ledger.jsonl")) {
              return handle;
            }
            return new Proxy(handle, {
              get(target, property) {
                if (property === "sync") {
                  return () => {
                    return Promise.reject(
                      new Error("Injected open sync fail."),
                    );
                  };
                }
                const value: unknown = Reflect.get(target, property, target);
                return typeof value === "function" ? value.bind(target) : value;
              },
            });
          },
        },
      }),
    ).rejects.toThrow(/open sync fail/i);
    const craftedOnPoisoned = await _writeCraftedLedger({
      selection,
      workspace: poisonOpenWorkspace,
      checkpoint: poisonOpenCheckpoint,
      content: Buffer.concat([
        encodeLedgerRecordLine({
          version: 1,
          type: "run",
          runId: poisonOpenCheckpoint.tree.runId,
          cwd: poisonOpenWorkspace.cwd,
          cwdIdentity: {
            dev: poisonOpenWorkspace.cwdIdentity.dev.toString(10),
            ino: poisonOpenWorkspace.cwdIdentity.ino.toString(10),
          },
          sourceMode: poisonOpenCheckpoint.tree.sourceMode,
          omissions: { ...poisonOpenCheckpoint.tree.omissions },
          manifest: "manifest.json",
          manifestIdentity: {
            dev: poisonOpenCheckpoint.tree.manifestIdentity.dev.toString(10),
            ino: poisonOpenCheckpoint.tree.manifestIdentity.ino.toString(10),
          },
          manifestSha256: poisonOpenCheckpoint.tree.manifestSha256,
          checks: selection.checks.map((check) => {
            return { id: check.id, command: check.command };
          }),
          declarationDigest: selection.declarationDigest,
          startedAt: _RUN_STARTED_AT,
        }),
        encodeLedgerRecordLine({
          version: 1,
          type: "result",
          ..._makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "unit",
            digest: poisonDigest,
            exitCode: 0,
          }),
        }),
        encodeLedgerRecordLine({
          version: 1,
          type: "result",
          ..._makeOrdinaryResult({
            phase: "completion",
            attempt: 1,
            id: "unit",
            digest: poisonDigest,
            exitCode: 0,
          }),
        }),
        encodeLedgerRecordLine({
          version: 1,
          type: "end",
          verdict: "verified",
          reason: "crafted after failed open",
          finalAttempt: 1,
          repairs: 0,
          finalDigest: poisonDigest,
          endedAt: _RUN_ENDED_AT,
        }),
      ]),
    });
    await expect(readEvidence(craftedOnPoisoned)).rejects.toThrow(
      /poisoned|identity/i,
    );
    expect(await isFresh(craftedOnPoisoned)).toBe(false);

    // 4. Concurrent write awaits in-flight syscall before closing handle once.
    const raceFixture = await createCheckpointTempFixture();
    await writeFile(join(raceFixture.cwd, "a.txt"), "a\n", "utf8");
    const raceWorkspace = await createWorkspace({
      cwd: raceFixture.cwd,
      packageDir: raceFixture.packageDir,
    });
    const raceCheckpoint = await capture(raceWorkspace);
    const raceDigest = await raceCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const events: string[] = [];
    let releaseWrite: (() => void) | undefined;
    const writeBlocked = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    let writeStarted: (() => void) | undefined;
    const writeHasStarted = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    let writeCount = 0;
    const raceLedger = await openLedger({
      selection,
      workspace: raceWorkspace,
      checkpoint: raceCheckpoint,
      startedAt: _RUN_STARTED_AT,
      io: {
        open: async (filePath, flags, mode) => {
          const handle = await open(filePath, flags, mode);
          if (!String(filePath).endsWith("ledger.jsonl")) {
            return handle;
          }
          const originalWrite = handle.write.bind(handle);
          const originalClose = handle.close.bind(handle);
          return new Proxy(handle, {
            get(target, property) {
              if (property === "write") {
                return async (...args: Parameters<FileHandle["write"]>) => {
                  writeCount += 1;
                  if (writeCount === 2) {
                    writeStarted?.();
                    await writeBlocked;
                  }
                  const result = await originalWrite(...args);
                  if (writeCount === 2) {
                    events.push("write-done");
                  }
                  return result;
                };
              }
              if (property === "close") {
                return () => {
                  events.push("close");
                  return originalClose();
                };
              }
              const value: unknown = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      },
    });
    const firstAppend = raceLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: raceDigest,
        exitCode: 0,
      }),
    );
    await writeHasStarted;
    const secondAppend = raceLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: raceDigest,
        exitCode: 0,
      }),
    );
    // Give secondAppend a tick to enter _runExclusiveWrite before releasing.
    await Promise.resolve();
    expect(events).toEqual([]);
    releaseWrite?.();
    await expect(firstAppend).rejects.toThrow();
    await expect(secondAppend).rejects.toThrow();
    expect(events).toEqual(["write-done", "close"]);
  });

  it("pins captured manifest identity and SHA-256 across openLedger, finish, readEvidence, and isFresh", async () => {
    const selection = _declareChecks([{ id: "unit", command: "pnpm test" }]);

    // 1. Valid-schema edit to manifest entry inventory on the same inode fails
    // openLedger before opening.
    const preOpenEditFixture = await createCheckpointTempFixture();
    await writeFile(join(preOpenEditFixture.cwd, "app.txt"), "v1\n", "utf8");
    const preOpenEditWorkspace = await createWorkspace({
      cwd: preOpenEditFixture.cwd,
      packageDir: preOpenEditFixture.packageDir,
    });
    const preOpenEditCheckpoint = await capture(preOpenEditWorkspace);
    const preOpenManifestPath = join(
      preOpenEditCheckpoint.directory,
      "manifest.json",
    );
    const parsedPreManifest = JSON.parse(
      await readFile(preOpenManifestPath, "utf8"),
    ) as Record<string, unknown>;
    const emptiedManifestBytes = Buffer.from(
      `${JSON.stringify({ ...parsedPreManifest, entries: [] }, undefined, 2)}\n`,
      "utf8",
    );
    const preEditHandle = await open(preOpenManifestPath, "r+");
    try {
      await preEditHandle.truncate(0);
      await preEditHandle.write(
        emptiedManifestBytes,
        0,
        emptiedManifestBytes.byteLength,
        0,
      );
    } finally {
      await preEditHandle.close();
    }
    await expect(
      openLedger({
        selection,
        workspace: preOpenEditWorkspace,
        checkpoint: preOpenEditCheckpoint,
        startedAt: _RUN_STARTED_AT,
      }),
    ).rejects.toThrow(/manifest/i);

    // 2. Same-path manifest replacement with identical bytes fails openLedger.
    const preOpenSwapFixture = await createCheckpointTempFixture();
    await writeFile(join(preOpenSwapFixture.cwd, "app.txt"), "v1\n", "utf8");
    const preOpenSwapWorkspace = await createWorkspace({
      cwd: preOpenSwapFixture.cwd,
      packageDir: preOpenSwapFixture.packageDir,
    });
    const preOpenSwapCheckpoint = await capture(preOpenSwapWorkspace);
    const preSwapManifestPath = join(
      preOpenSwapCheckpoint.directory,
      "manifest.json",
    );
    const preSwapCopyPath = join(
      preOpenSwapCheckpoint.directory,
      "manifest-copy.json",
    );
    await copyFile(preSwapManifestPath, preSwapCopyPath);
    await chmod(preSwapCopyPath, 0o600);
    await rename(preSwapCopyPath, preSwapManifestPath);
    await expect(
      openLedger({
        selection,
        workspace: preOpenSwapWorkspace,
        checkpoint: preOpenSwapCheckpoint,
        startedAt: _RUN_STARTED_AT,
      }),
    ).rejects.toThrow(/manifest|identity/i);

    // 3. Post-finish valid-schema manifest inventory edit and same-path
    // replacement both invalidate readEvidence and isFresh.
    const postFixture = await createCheckpointTempFixture();
    await writeFile(join(postFixture.cwd, "app.txt"), "v1\n", "utf8");
    const postWorkspace = await createWorkspace({
      cwd: postFixture.cwd,
      packageDir: postFixture.packageDir,
    });
    const postCheckpoint = await capture(postWorkspace);
    const postDigest = await postCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const postLedger = await openLedger({
      selection,
      workspace: postWorkspace,
      checkpoint: postCheckpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await postLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: postDigest,
        exitCode: 0,
      }),
    );
    await postLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: postDigest,
        exitCode: 0,
      }),
    );
    await postLedger.finish({
      verdict: "verified",
      reason: "All checks passed.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: postDigest,
      endedAt: _RUN_ENDED_AT,
    });
    expect(await isFresh(postLedger.ref)).toBe(false);
    expect(postLedger.acceptPublication()).toBe(true);
    expect(await isFresh(postLedger.ref)).toBe(true);

    const postManifestPath = join(postCheckpoint.directory, "manifest.json");
    const originalManifestBytes = await readFile(postManifestPath);
    const parsedPostManifest = JSON.parse(
      originalManifestBytes.toString("utf8"),
    ) as { entries: Array<Record<string, unknown>> };
    const alteredPostManifest = {
      ...parsedPostManifest,
      entries: parsedPostManifest.entries.map((entry) => {
        return { ...entry, sha256: "f".repeat(64) };
      }),
    };
    const alteredBytes = Buffer.from(
      `${JSON.stringify(alteredPostManifest, undefined, 2)}\n`,
      "utf8",
    );
    const postEditHandle = await open(postManifestPath, "r+");
    try {
      await postEditHandle.truncate(0);
      await postEditHandle.write(alteredBytes, 0, alteredBytes.byteLength, 0);
    } finally {
      await postEditHandle.close();
    }
    await expect(readEvidence(postLedger.ref)).rejects.toThrow(/manifest/i);
    expect(await isFresh(postLedger.ref)).toBe(false);

    // Restore original bytes on the same inode -> fresh again.
    const restoreHandle = await open(postManifestPath, "r+");
    try {
      await restoreHandle.truncate(0);
      await restoreHandle.write(
        originalManifestBytes,
        0,
        originalManifestBytes.byteLength,
        0,
      );
    } finally {
      await restoreHandle.close();
    }
    expect(await isFresh(postLedger.ref)).toBe(true);

    // Replace manifest.json with byte-identical copy on a new inode -> fails.
    const replacedManifestPath = join(
      postCheckpoint.directory,
      "manifest-replaced.json",
    );
    await writeFile(replacedManifestPath, originalManifestBytes, {
      mode: 0o600,
    });
    await chmod(replacedManifestPath, 0o600);
    await rename(replacedManifestPath, postManifestPath);
    await expect(readEvidence(postLedger.ref)).rejects.toThrow(
      /manifest|identity/i,
    );
    expect(await isFresh(postLedger.ref)).toBe(false);
  });

  it("requires original tracked checkpoint.tree provenance for isFresh, supports invalidatePublication, and returns verified Evidence once from finish", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const selection = _declareChecks([{ id: "unit", command: "pnpm test" }]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    let inFinish = false;
    let finishLedgerReadOpens = 0;
    let finishManifestReadOpens = 0;
    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: _RUN_STARTED_AT,
      io: {
        open: async (filePath, flags, mode) => {
          if (inFinish) {
            if (String(filePath).endsWith("ledger.jsonl")) {
              finishLedgerReadOpens += 1;
            }
            if (String(filePath).endsWith("manifest.json")) {
              finishManifestReadOpens += 1;
            }
          }
          return open(filePath, flags, mode);
        },
      },
    });
    await ledger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest,
        exitCode: 0,
      }),
    );
    await ledger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest,
        exitCode: 0,
      }),
    );
    inFinish = true;
    const finishedEvidence = await ledger.finish({
      verdict: "verified",
      reason: "All checks passed.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: digest,
      endedAt: _RUN_ENDED_AT,
    });
    inFinish = false;
    expect(finishedEvidence.verdict).toBe("verified");
    expect(finishedEvidence.finalDigest).toBe(digest);
    expect(finishedEvidence.baseline).toHaveLength(1);
    expect(finishedEvidence.completions).toHaveLength(1);
    expect(finishLedgerReadOpens).toBe(1);
    expect(finishManifestReadOpens).toBe(1);

    // C1: successful finish read-back stays provisional until owner calls
    // synchronous acceptPublication().
    expect(await isFresh(ledger.ref)).toBe(false);
    expect(ledger.acceptPublication()).toBe(true);
    expect(await isFresh(ledger.ref)).toBe(true);
    await expect(ledger.verifyPublishedArtifacts()).resolves.toBeUndefined();

    // Legitimate clone of outer EvidenceRef referencing original tree passes.
    const outerClone: EvidenceRef = Object.freeze({
      selection: ledger.ref.selection,
      workspace: { ...ledger.ref.workspace },
      checkpoint: { ...ledger.ref.checkpoint },
      startedAt: ledger.ref.startedAt,
      ledgerIdentity: Object.freeze({
        dev: ledger.ref.ledgerIdentity.dev,
        ino: ledger.ref.ledgerIdentity.ino,
      }),
    });
    expect(await isFresh(outerClone)).toBe(true);

    // Detached/reconstructed tree serves historical readEvidence but fails
    // isFresh without even invoking the unrecognized scanner.
    const forgedScan = vi.fn(async () => {
      return digest;
    });
    const detachedRef: EvidenceRef = Object.freeze({
      ...ledger.ref,
      checkpoint: {
        ...ledger.ref.checkpoint,
        tree: Object.freeze({
          ...ledger.ref.checkpoint.tree,
          scan: forgedScan,
        }),
      },
    });
    const detachedEvidence = await readEvidence(detachedRef);
    expect(detachedEvidence.verdict).toBe("verified");
    expect(detachedEvidence.finalDigest).toBe(digest);
    expect(await isFresh(detachedRef)).toBe(false);
    expect(forgedScan).not.toHaveBeenCalled();

    // Structural clone of checkpoint.tree with original scan fails isFresh.
    const clonedTreeRef: EvidenceRef = Object.freeze({
      ...ledger.ref,
      checkpoint: {
        ...ledger.ref.checkpoint,
        tree: Object.freeze({ ...ledger.ref.checkpoint.tree }),
      },
    });
    expect((await readEvidence(clonedTreeRef)).verdict).toBe("verified");
    expect(await isFresh(clonedTreeRef)).toBe(false);

    // invalidatePublication marks the published ledger ineligible for isFresh
    // while keeping readEvidence usable for historical inspection, and
    // permanently prevents a later acceptPublication() call.
    ledger.invalidatePublication();
    ledger.invalidatePublication();
    expect(ledger.acceptPublication()).toBe(false);
    expect(await isFresh(ledger.ref)).toBe(false);
    expect(await isFresh(outerClone)).toBe(false);
    expect((await readEvidence(ledger.ref)).verdict).toBe("verified");

    // Pre-finish invalidatePublication prevents finish from authorizing fresh.
    const preInvFixture = await createCheckpointTempFixture();
    await writeFile(join(preInvFixture.cwd, "app.txt"), "v1\n", "utf8");
    const preInvWorkspace = await createWorkspace({
      cwd: preInvFixture.cwd,
      packageDir: preInvFixture.packageDir,
    });
    const preInvCheckpoint = await capture(preInvWorkspace);
    const preInvDigest = await preInvCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const preInvLedger = await openLedger({
      selection,
      workspace: preInvWorkspace,
      checkpoint: preInvCheckpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await preInvLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: preInvDigest,
        exitCode: 0,
      }),
    );
    await preInvLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: preInvDigest,
        exitCode: 0,
      }),
    );
    preInvLedger.invalidatePublication();
    const preInvEvidence = await preInvLedger.finish({
      verdict: "verified",
      reason: "Completed after ownership loss.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: preInvDigest,
      endedAt: _RUN_ENDED_AT,
    });
    expect(preInvEvidence.verdict).toBe("verified");
    expect(preInvLedger.acceptPublication()).toBe(false);
    expect(await isFresh(preInvLedger.ref)).toBe(false);

    // Tampering manifest or retained spill between openLedger and finish fails
    // publication and prevents freshness even via a detached reference.
    const midFixture = await createCheckpointTempFixture();
    await writeFile(join(midFixture.cwd, "app.txt"), "v1\n", "utf8");
    const midWorkspace = await createWorkspace({
      cwd: midFixture.cwd,
      packageDir: midFixture.packageDir,
    });
    const midCheckpoint = await capture(midWorkspace);
    const midDigest = await midCheckpoint.tree.scan(
      selection.declarationDigest,
    );
    const midSpillsDir = join(midCheckpoint.directory, "spills");
    await mkdir(midSpillsDir, { mode: 0o700 });
    const midSpillRel = "spills/bash-abcdef0123456789abcdef0123456789.log";
    const midSpillAbs = join(midCheckpoint.directory, midSpillRel);
    const midSpillBytes = Buffer.from("original spill\n", "utf8");
    await writeFile(midSpillAbs, midSpillBytes, { mode: 0o600 });
    await chmod(midSpillAbs, 0o600);
    const midSpillStats = await lstat(midSpillAbs, { bigint: true });
    const midLedger = await openLedger({
      selection,
      workspace: midWorkspace,
      checkpoint: midCheckpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await midLedger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: midDigest,
        exitCode: 0,
      }),
    );
    await midLedger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest: midDigest,
        exitCode: 0,
        truncated: true,
        spill: {
          status: "retained",
          path: midSpillRel,
          identity: {
            dev: midSpillStats.dev.toString(10),
            ino: midSpillStats.ino.toString(10),
          },
          byteLength: midSpillBytes.byteLength,
          sha256: createHash("sha256").update(midSpillBytes).digest("hex"),
        },
      }),
    );
    const midEditHandle = await open(midSpillAbs, "r+");
    try {
      const forged = Buffer.from("TAMPERED spill\n", "utf8");
      await midEditHandle.write(forged, 0, forged.byteLength, 0);
    } finally {
      await midEditHandle.close();
    }
    await expect(
      midLedger.finish({
        verdict: "verified",
        reason: "spill altered before finish",
        finalAttempt: 1,
        repairs: 0,
        finalDigest: midDigest,
        endedAt: _RUN_ENDED_AT,
      }),
    ).rejects.toThrow(/SHA-256|digest/i);
    expect(await isFresh(midLedger.ref)).toBe(false);
    // Even if original spill bytes are later restored, a detached clone still
    // fails isFresh because the failed run was poisoned and unpublished.
    const midRestoreHandle = await open(midSpillAbs, "r+");
    try {
      await midRestoreHandle.write(
        midSpillBytes,
        0,
        midSpillBytes.byteLength,
        0,
      );
    } finally {
      await midRestoreHandle.close();
    }
    expect(await isFresh(midLedger.ref)).toBe(false);
    expect(
      await isFresh(
        Object.freeze({
          ...midLedger.ref,
          checkpoint: {
            ...midLedger.ref.checkpoint,
            tree: Object.freeze({ ...midLedger.ref.checkpoint.tree }),
          },
        }),
      ),
    ).toBe(false);
  });

  it("verifyPending validates open dirs, manifest, and spills before finish without writing End", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const selection = _declareChecks([{ id: "unit", command: "pnpm test" }]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    const spillsDir = join(checkpoint.directory, "spills");
    await mkdir(spillsDir, { mode: 0o700 });
    const spillRel = "spills/bash-11223344556677881122334455667788.log";
    const spillAbs = join(checkpoint.directory, spillRel);
    const spillBytes = Buffer.from("pending spill ok\n", "utf8");
    await writeFile(spillAbs, spillBytes, { mode: 0o600 });
    await chmod(spillAbs, 0o600);
    const spillStats = await lstat(spillAbs, { bigint: true });

    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: _RUN_STARTED_AT,
    });
    await ledger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest,
        exitCode: 0,
        truncated: true,
        spill: {
          status: "retained",
          path: spillRel,
          identity: {
            dev: spillStats.dev.toString(10),
            ino: spillStats.ino.toString(10),
          },
          byteLength: spillBytes.byteLength,
          sha256: createHash("sha256").update(spillBytes).digest("hex"),
        },
      }),
    );

    await expect(ledger.verifyPending()).resolves.toBeUndefined();
    // Ledger remains open and unfinalized (no End row yet).
    await expect(readEvidence(ledger.ref)).rejects.toThrow();

    // Tampering retained spill fails verifyPending before End is committed.
    const tamperHandle = await open(spillAbs, "r+");
    try {
      const forged = Buffer.from("TAMPERED spill!!\n", "utf8");
      await tamperHandle.write(forged, 0, forged.byteLength, 0);
    } finally {
      await tamperHandle.close();
    }
    await expect(ledger.verifyPending()).rejects.toThrow(/SHA-256|digest/i);
    await ledger.close();
  });

  it("verifyPublishedArtifacts confirms manifest, ledger, and retained spills identity/size and rejects loss or swap", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const selection = _declareChecks([{ id: "unit", command: "pnpm test" }]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    const spillsDir = join(checkpoint.directory, "spills");
    await mkdir(spillsDir, { mode: 0o700 });
    const spillRel = "spills/bash-22334455667788992233445566778899.log";
    const spillAbs = join(checkpoint.directory, spillRel);
    const spillBytes = Buffer.from("artifact spill ok\n", "utf8");
    await writeFile(spillAbs, spillBytes, { mode: 0o600 });
    await chmod(spillAbs, 0o600);
    const spillStats = await lstat(spillAbs, { bigint: true });

    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: _RUN_STARTED_AT,
    });
    expect(ledger.acceptPublication()).toBe(false);
    await ledger.append(
      _makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest,
        exitCode: 0,
      }),
    );
    await ledger.append(
      _makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest,
        exitCode: 0,
        truncated: true,
        spill: {
          status: "retained",
          path: spillRel,
          identity: {
            dev: spillStats.dev.toString(10),
            ino: spillStats.ino.toString(10),
          },
          byteLength: spillBytes.byteLength,
          sha256: createHash("sha256").update(spillBytes).digest("hex"),
        },
      }),
    );
    await ledger.finish({
      verdict: "verified",
      reason: "All checks passed.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: digest,
      endedAt: _RUN_ENDED_AT,
    });
    expect(await isFresh(ledger.ref)).toBe(false);
    await expect(ledger.verifyPublishedArtifacts()).resolves.toBeUndefined();

    // Removing the retained spill fails verifyPublishedArtifacts immediately.
    await unlink(spillAbs);
    await expect(ledger.verifyPublishedArtifacts()).rejects.toThrow();

    // Recreating the spill with identical bytes on a new inode still fails.
    await writeFile(spillAbs, spillBytes, { mode: 0o600 });
    await chmod(spillAbs, 0o600);
    await expect(ledger.verifyPublishedArtifacts()).rejects.toThrow(
      /identity/i,
    );
  });

  it("verifyPublishedArtifacts rejects persistent same-length in-place content mutation of manifest, ledger, and retained spill", async () => {
    const selection = _declareChecks([{ id: "unit", command: "pnpm test" }]);

    const flipOneByteInPlacePreservingTimes = async (
      filePath: string,
    ): Promise<void> => {
      const beforeStats = await lstat(filePath);
      const original = await readFile(filePath);
      const handle = await open(filePath, "r+");
      try {
        const replacement = Buffer.from([original[0] === 0x7b ? 0x20 : 0x7b]);
        await handle.write(replacement, 0, 1, 0);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await utimes(filePath, beforeStats.atime, beforeStats.mtime);
    };

    const createFinishedWithSpill = async () => {
      const fixture = await createCheckpointTempFixture();
      await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
      const workspace = await createWorkspace({
        cwd: fixture.cwd,
        packageDir: fixture.packageDir,
      });
      const checkpoint = await capture(workspace);
      const digest = await checkpoint.tree.scan(selection.declarationDigest);
      const spillsDir = join(checkpoint.directory, "spills");
      await mkdir(spillsDir, { mode: 0o700 });
      const spillRel = "spills/bash-33445566778899003344556677889900.log";
      const spillAbs = join(checkpoint.directory, spillRel);
      const spillBytes = Buffer.from("same-length spill body\n", "utf8");
      await writeFile(spillAbs, spillBytes, { mode: 0o600 });
      await chmod(spillAbs, 0o600);
      const spillStats = await lstat(spillAbs, { bigint: true });
      const ledger = await openLedger({
        selection,
        workspace,
        checkpoint,
        startedAt: _RUN_STARTED_AT,
      });
      await ledger.append(
        _makeOrdinaryResult({
          phase: "baseline",
          attempt: 0,
          id: "unit",
          digest,
          exitCode: 0,
        }),
      );
      await ledger.append(
        _makeOrdinaryResult({
          phase: "completion",
          attempt: 1,
          id: "unit",
          digest,
          exitCode: 0,
          truncated: true,
          spill: {
            status: "retained",
            path: spillRel,
            identity: {
              dev: spillStats.dev.toString(10),
              ino: spillStats.ino.toString(10),
            },
            byteLength: spillBytes.byteLength,
            sha256: createHash("sha256").update(spillBytes).digest("hex"),
          },
        }),
      );
      await ledger.finish({
        verdict: "verified",
        reason: "All checks passed.",
        finalAttempt: 1,
        repairs: 0,
        finalDigest: digest,
        endedAt: _RUN_ENDED_AT,
      });
      return {
        ledger,
        manifestPath: join(checkpoint.directory, "manifest.json"),
        spillPath: spillAbs,
      };
    };

    const ledgerCase = await createFinishedWithSpill();
    await flipOneByteInPlacePreservingTimes(ledgerCase.ledger.path);
    await expect(ledgerCase.ledger.verifyPublishedArtifacts()).rejects.toThrow(
      /SHA-256|digest/i,
    );

    const manifestCase = await createFinishedWithSpill();
    await flipOneByteInPlacePreservingTimes(manifestCase.manifestPath);
    await expect(
      manifestCase.ledger.verifyPublishedArtifacts(),
    ).rejects.toThrow(/SHA-256|digest/i);

    const spillCase = await createFinishedWithSpill();
    await flipOneByteInPlacePreservingTimes(spillCase.spillPath);
    await expect(spillCase.ledger.verifyPublishedArtifacts()).rejects.toThrow(
      /SHA-256|digest/i,
    );
  });
});

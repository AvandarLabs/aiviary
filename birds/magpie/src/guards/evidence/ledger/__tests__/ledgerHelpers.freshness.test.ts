import { lstat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
} from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../../checkpoint/capture.ts";
import { createWorkspace } from "../../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import type { End } from "../../recordsHelpers/recordsHelpers.ts";
import {
  isFresh,
  openLedger,
  readEvidence,
  type EvidenceRef,
} from "../ledgerHelpers.ts";
import {
  RESULT_RECORDED_AT,
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  declareChecks,
  makeOrdinaryResult,
} from "./ledgerTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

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
    const selection = declareChecks([
      { id: "status", command: "grep -qx AFTER status.txt" },
      { id: "nonempty", command: "test -s status.txt" },
    ]);

    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    const expected = ledger.ref;

    expect(await isFresh(expected)).toBe(false);
    await expect(readEvidence(expected)).rejects.toThrow();

    const baselineDigest = await checkpoint.tree.scan(
      selection.declarationDigest,
    );
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "status",
        digest: baselineDigest,
        exitCode: 1,
        tail: "mismatch\\n",
      }),
    );
    await ledger.append(
      makeOrdinaryResult({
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
      makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "status",
        digest: completionDigest,
        exitCode: 0,
      }),
    );
    await ledger.append(
      makeOrdinaryResult({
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
      endedAt: RUN_ENDED_AT,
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
    const reorderedSelection = declareChecks([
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
    const selection = declareChecks([{ id: "unit", command: "pnpm test" }]);
    const digest = await failedCheckpoint.tree.scan(
      selection.declarationDigest,
    );

    const failedLedger = await openLedger({
      selection,
      workspace: failedWorkspace,
      checkpoint: failedCheckpoint,
      startedAt: RUN_STARTED_AT,
    });
    await failedLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest,
        exitCode: 1,
      }),
    );
    await failedLedger.append(
      makeOrdinaryResult({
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
      endedAt: RUN_ENDED_AT,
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
    const twoChecks = declareChecks([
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
      startedAt: RUN_STARTED_AT,
    });
    await unverifiedLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "first",
        digest: unverifiedDigest,
        exitCode: 0,
      }),
    );
    await unverifiedLedger.append(
      makeOrdinaryResult({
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
      recordedAt: RESULT_RECORDED_AT,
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
      endedAt: RUN_ENDED_AT,
    });
    const unverifiedEvidence = await readEvidence(unverifiedLedger.ref);
    expect(unverifiedEvidence.verdict).toBe("unverified");
    expect(unverifiedEvidence.completions[0]?.[0]?.failureKind).toBe("timeout");
    expect(await isFresh(unverifiedLedger.ref)).toBe(false);
  });
});

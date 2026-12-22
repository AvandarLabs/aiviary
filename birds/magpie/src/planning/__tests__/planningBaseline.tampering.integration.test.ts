import {
  chmod,
  link,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeTrackedFixtures } from "../../guards/__tests__/cliGuardsHelpers.ts";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  runCheckpointGit,
} from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../guards/checkpoint/capture.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  declareChecks,
  makeOrdinaryResult,
} from "../../guards/evidence/ledger/__tests__/ledgerTestHelpers.ts";
import { openLedger } from "../../guards/evidence/ledger/ledgerHelpers.ts";
import { createWorkspace } from "../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { loadBaseline } from "../baseline/loadBaseline.ts";
import { createPlanningScope } from "../workspace/workspaceHelpers.ts";
import {
  baselineCliFixtures,
  createBaselineHarness,
  replaceWithSameBytesNewInode,
  writeDatesFile,
} from "./planningBaselineTestHelpers.ts";

afterEach(async () => {
  await Promise.all([
    closeTrackedFixtures(baselineCliFixtures),
    cleanupCheckpointTestFixtures(),
  ]);
});

describe("Magpie planning historical baseline tampering and Git drift", () => {
  it("rejects same-byte replacement, in-place ledger edits, directory swaps, links, and tampered pins after pinning", async () => {
    const { workspace, checkpoint, scope } = await createBaselineHarness();
    const selection = declareChecks([
      { id: "dates", command: "pnpm test dates" },
    ]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "dates",
        digest,
        exitCode: 1,
      }),
    );
    await ledger.finish({
      verdict: "unverified",
      reason: "Baseline complete.",
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: RUN_ENDED_AT,
    });

    const sourceId = checkpoint.tree.runId;
    const pinned = await loadBaseline({ scope, selection, sourceId });
    expect(pinned).toBeDefined();
    if (pinned === undefined) {
      throw new Error("Expected pinned baseline.");
    }

    const firstRow = pinned.rows[0];
    if (firstRow === undefined) {
      throw new Error("Expected pinned baseline row.");
    }

    // Tampered expected pin fields fail even when files on disk are intact.
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId,
        expected: {
          ...pinned,
          rows: [{ ...firstRow, exitCode: 0 }],
        },
      }),
    ).rejects.toThrow(/pin|row|exit/i);
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId,
        expected: { ...pinned, treeDigest: "b".repeat(64) },
      }),
    ).rejects.toThrow(/pin|tree|digest/i);

    // Extra hard link on ledger.jsonl fails single-link check.
    const hardLinkPath = join(checkpoint.directory, "ledger-hardlink.jsonl");
    await link(ledger.path, hardLinkPath);
    await expect(
      loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).rejects.toThrow(/hard link/i);
    await unlink(hardLinkPath);

    // Same-inode in-place edit changing end reason fails pinned SHA-256.
    const originalLedgerBytes = await readFile(ledger.path);
    const mutatedLedgerBytes = Buffer.from(
      originalLedgerBytes
        .toString("utf8")
        .replace("Baseline complete.", "Baseline altered.."),
      "utf8",
    );
    const writeHandle = await open(ledger.path, "r+");
    try {
      await writeHandle.write(
        mutatedLedgerBytes,
        0,
        mutatedLedgerBytes.byteLength,
        0,
      );
    } finally {
      await writeHandle.close();
    }
    await expect(
      loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).rejects.toThrow(/SHA-256|hash|digest/i);
    const restoreHandle = await open(ledger.path, "r+");
    try {
      await restoreHandle.write(
        originalLedgerBytes,
        0,
        originalLedgerBytes.byteLength,
        0,
      );
    } finally {
      await restoreHandle.close();
    }
    expect(
      await loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).toEqual(pinned);

    // Same-byte replacement of ledger.jsonl at a new inode fails revalidation.
    await replaceWithSameBytesNewInode(ledger.path);
    await expect(
      loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).rejects.toThrow(/identity/i);

    // Fresh pin on the new ledger inode, then test run directory swap.
    const repinned = await loadBaseline({ scope, selection, sourceId });
    expect(repinned).toBeDefined();
    const backupRunDir = `${checkpoint.directory}.old`;
    await rename(checkpoint.directory, backupRunDir);
    await mkdir(checkpoint.directory, { mode: 0o700 });
    await chmod(checkpoint.directory, 0o700);
    await rename(
      join(backupRunDir, "manifest.json"),
      join(checkpoint.directory, "manifest.json"),
    );
    await rename(
      join(backupRunDir, "ledger.jsonl"),
      join(checkpoint.directory, "ledger.jsonl"),
    );
    await expect(
      loadBaseline({ scope, selection, sourceId, expected: repinned }),
    ).rejects.toThrow(/identity|directory/i);

    // Same-byte replacement of manifest.json fails both pinned and fresh loads.
    const manifestPath = join(checkpoint.directory, "manifest.json");
    await replaceWithSameBytesNewInode(manifestPath);
    await expect(
      loadBaseline({ scope, selection, sourceId }),
    ).rejects.toThrow();

    // Symlinked run directory fails private real directory validation.
    await rm(checkpoint.directory, { recursive: true, force: true });
    await symlink(backupRunDir, checkpoint.directory);
    await expect(loadBaseline({ scope, selection, sourceId })).rejects.toThrow(
      /real directory|symlink/i,
    );
  });

  it("detects same-size edit, chmod drift, and ignored-after-pin changes in a Git repo", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const datePath = await writeDatesFile(fixture.cwd);
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "src/date.ts"],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "add date file"],
    });
    const untrackedPath = join(fixture.cwd, "untracked.txt");
    await writeFile(untrackedPath, "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const selection = declareChecks([
      { id: "dates", command: "pnpm test dates" },
    ]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "dates",
        digest,
        exitCode: 0,
      }),
    );
    await ledger.finish({
      verdict: "unverified",
      reason: "Git baseline complete.",
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: RUN_ENDED_AT,
    });

    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: fixture.birdHome,
      create: false,
    });
    const sourceId = checkpoint.tree.runId;
    const pinned = await loadBaseline({ scope, selection, sourceId });
    expect(
      pinned?.rows.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([0]);

    // Same-size edit ("return null\n" -> "return zero\n").
    await writeFile(datePath, "return zero\n", "utf8");
    await expect(
      loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).rejects.toThrow(/tree|attempt 0|baseline/i);
    await writeFile(datePath, "return null\n", "utf8");

    // Mode change (chmod 0755).
    await chmod(datePath, 0o755);
    await expect(
      loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).rejects.toThrow(/tree|attempt 0|baseline/i);
    await chmod(datePath, 0o644);
    expect(
      await loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).toEqual(pinned);

    // Newly ignored baseline untracked file still fails via manifest retention.
    await writeFile(
      join(fixture.cwd, ".git", "info", "exclude"),
      "untracked.txt\n",
      "utf8",
    );
    await writeFile(untrackedPath, "v2\n", "utf8");
    await expect(
      loadBaseline({ scope, selection, sourceId, expected: pinned }),
    ).rejects.toThrow(/tree|attempt 0|baseline/i);

    // Git/plain sourceMode mismatch rejects a plain baseline under a Git scope.
    const plainHarness = await createBaselineHarness();
    const plainDigest = await plainHarness.checkpoint.tree.scan(
      selection.declarationDigest,
    );
    const plainLedger = await openLedger({
      selection,
      workspace: plainHarness.workspace,
      checkpoint: plainHarness.checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await plainLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "dates",
        digest: plainDigest,
        exitCode: 0,
      }),
    );
    await plainLedger.finish({
      verdict: "unverified",
      reason: "Plain baseline complete.",
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: RUN_ENDED_AT,
    });
    await initCheckpointGitRepo(plainHarness.fixture.cwd);
    const gitScopeForPlain = await createPlanningScope({
      cwd: plainHarness.fixture.cwd,
      home: plainHarness.fixture.birdHome,
      create: false,
    });
    await expect(
      loadBaseline({
        scope: gitScopeForPlain,
        selection,
        sourceId: plainHarness.checkpoint.tree.runId,
      }),
    ).rejects.toThrow(/scope|mode/i);
  });
});

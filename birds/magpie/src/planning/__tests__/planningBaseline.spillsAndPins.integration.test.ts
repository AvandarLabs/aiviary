import {
  chmod,
  copyFile,
  mkdir,
  open,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeTrackedFixtures } from "../../guards/__tests__/cliGuardsHelpers.ts";
import {
  cleanupCheckpointTestFixtures,
  trackChmodRestore,
} from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  declareChecks,
  makeOrdinaryResult,
} from "../../guards/evidence/ledger/__tests__/ledgerTestHelpers.ts";
import { openLedger } from "../../guards/evidence/ledger/ledgerHelpers.ts";
import { loadBaseline } from "../baseline/loadBaseline.ts";
import { createPlanningScope } from "../workspace/workspaceHelpers.ts";
import {
  baselineCliFixtures,
  createBaselineHarness,
  createRetainedSpillFile,
  replaceWithSameBytesNewInode,
  writeDatesFile,
} from "./planningBaselineTestHelpers.ts";

afterEach(async () => {
  await Promise.all([
    closeTrackedFixtures(baselineCliFixtures),
    cleanupCheckpointTestFixtures(),
  ]);
});

describe("Magpie planning historical baseline spills and declarations", () => {
  it("verifies retained spills and rejects damaged, replaced, loose-mode, or deleted spills", async () => {
    const { workspace, checkpoint, scope } = await createBaselineHarness();
    const selection = declareChecks([
      { id: "dates", command: "pnpm test dates" },
    ]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    const { spillPath, spillsDir, spill } = await createRetainedSpillFile({
      runDirectory: checkpoint.directory,
      content: "original check failure log\n",
    });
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
        tail: "original check failure log",
        truncated: true,
        spill,
      }),
    );
    await ledger.finish({
      verdict: "unverified",
      reason: "Baseline finished.",
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: RUN_ENDED_AT,
    });

    const baseline = await loadBaseline({
      scope,
      selection,
      sourceId: checkpoint.tree.runId,
    });
    expect(
      baseline?.rows.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([1]);

    // Loose permissions on spill file and spills directory.
    await chmod(spillPath, 0o644);
    trackChmodRestore({ targetPath: spillPath, mode: 0o600 });
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId: checkpoint.tree.runId,
        expected: baseline,
      }),
    ).rejects.toThrow(/0600|permissions/i);
    await chmod(spillPath, 0o600);

    await chmod(spillsDir, 0o755);
    trackChmodRestore({ targetPath: spillsDir, mode: 0o700 });
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId: checkpoint.tree.runId,
        expected: baseline,
      }),
    ).rejects.toThrow(/0700|permissions/i);
    await chmod(spillsDir, 0o700);

    // Same-length in-place mutation of spill content.
    const handle = await open(spillPath, "r+");
    try {
      const tampered = Buffer.from("TAMPERED check failure log\n", "utf8");
      await handle.write(tampered, 0, tampered.byteLength, 0);
    } finally {
      await handle.close();
    }
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId: checkpoint.tree.runId,
        expected: baseline,
      }),
    ).rejects.toThrow(/SHA-256|digest/i);

    // Restore original bytes at a new inode -> inode mismatch fails.
    await writeFile(spillPath, "original check failure log\n", { mode: 0o600 });
    await replaceWithSameBytesNewInode(spillPath);
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId: checkpoint.tree.runId,
        expected: baseline,
      }),
    ).rejects.toThrow(/identity/i);

    // Missing spill file fails.
    await unlink(spillPath);
    await expect(
      loadBaseline({
        scope,
        selection,
        sourceId: checkpoint.tree.runId,
      }),
    ).rejects.toThrow();
  });

  it("rejects reordered declarations, changed commands, omitted checks, invalid IDs, and wrong cwd", async () => {
    const { fixture, workspace, checkpoint, scope } =
      await createBaselineHarness();
    const selection = declareChecks([
      { id: "dates", command: "pnpm test dates" },
      { id: "lint", command: "pnpm lint" },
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
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "lint",
        digest,
        exitCode: 0,
      }),
    );
    await ledger.finish({
      verdict: "unverified",
      reason: "Baseline recorded.",
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: RUN_ENDED_AT,
    });

    const sourceId = checkpoint.tree.runId;
    const valid = await loadBaseline({ scope, selection, sourceId });
    expect(
      valid?.rows.map((row) => {
        return row.exitCode;
      }),
    ).toEqual([0, 0]);

    // Reordered declarations.
    const reordered = declareChecks([
      { id: "lint", command: "pnpm lint" },
      { id: "dates", command: "pnpm test dates" },
    ]);
    await expect(
      loadBaseline({ scope, selection: reordered, sourceId }),
    ).rejects.toThrow();

    // Changed command bytes (trailing space).
    const changedCommand = declareChecks([
      { id: "dates", command: "pnpm test dates " },
      { id: "lint", command: "pnpm lint" },
    ]);
    await expect(
      loadBaseline({ scope, selection: changedCommand, sourceId }),
    ).rejects.toThrow();

    // Omitted and invalid selections with explicit sourceId.
    await expect(
      loadBaseline({ scope, selection: { kind: "omitted" }, sourceId }),
    ).rejects.toThrow(/declared/i);
    await expect(
      loadBaseline({
        scope,
        selection: { kind: "invalid", reason: "bad", fix: "fix" },
        sourceId,
      }),
    ).rejects.toThrow(/declared/i);

    // Invalid sourceId syntax (short, long, uppercase, traversal, prefix,
    // empty).
    const invalidIds = [
      "",
      "0123456789abcde",
      "a".repeat(65),
      "0123456789ABCDEF",
      `../run-${sourceId}`,
      `run-${sourceId}`,
      "0".repeat(32),
    ];
    await invalidIds.reduce<Promise<void>>((previous, badId) => {
      return previous.then(async () => {
        await expect(
          loadBaseline({ scope, selection, sourceId: badId }),
        ).rejects.toThrow();
      });
    }, Promise.resolve());

    // Copying a valid run directory under another run-<id> fails runId checks.
    const forgedId = "f".repeat(32);
    const forgedRunDir = join(fixture.birdHome, "guards", `run-${forgedId}`);
    await mkdir(forgedRunDir, { mode: 0o700 });
    await chmod(forgedRunDir, 0o700);
    await copyFile(
      join(checkpoint.directory, "manifest.json"),
      join(forgedRunDir, "manifest.json"),
    );
    await chmod(join(forgedRunDir, "manifest.json"), 0o600);
    await copyFile(
      join(checkpoint.directory, "ledger.jsonl"),
      join(forgedRunDir, "ledger.jsonl"),
    );
    await chmod(join(forgedRunDir, "ledger.jsonl"), 0o600);
    await expect(
      loadBaseline({ scope, selection, sourceId: forgedId }),
    ).rejects.toThrow();

    // Wrong cwd with identical working files and same birdHome.
    const otherCwd = join(fixture.root, "other-workspace");
    await mkdir(otherCwd, { recursive: true });
    await writeDatesFile(otherCwd);
    const otherScope = await createPlanningScope({
      cwd: otherCwd,
      home: fixture.birdHome,
      create: false,
    });
    await expect(
      loadBaseline({ scope: otherScope, selection, sourceId }),
    ).rejects.toThrow(/cwd|scope/i);
  });
});

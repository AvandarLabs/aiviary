import {
  chmod,
  copyFile,
  link,
  mkdir,
  open,
  readFile,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../../checkpoint/capture.ts";
import { createWorkspace } from "../../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import {
  decodeLedgerLines,
  type End,
} from "../../recordsHelpers/recordsHelpers.ts";
import {
  isFresh,
  openLedger,
  readEvidence,
  type EvidenceRef,
} from "../ledgerHelpers.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  declareChecks,
  makeOrdinaryResult,
} from "./ledgerTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("evidence ledger inode pinning and tampering defense", () => {
  it("same bytes at a different inode are foreign during write, finish, and post-finish reads", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const selection = declareChecks([{ id: "unit", command: "pnpm test" }]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);

    const closeSpies: Array<ReturnType<typeof vi.fn>> = [];
    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: RUN_STARTED_AT,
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
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest,
        exitCode: 0,
      }),
    );
    await ledger.append(
      makeOrdinaryResult({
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
      endedAt: RUN_ENDED_AT,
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
      startedAt: RUN_STARTED_AT,
    });
    await postLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: postDigest,
        exitCode: 0,
      }),
    );
    await postLedger.append(
      makeOrdinaryResult({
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
      endedAt: RUN_ENDED_AT,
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
    const selection = declareChecks([{ id: "unit", command: "pnpm test" }]);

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
      startedAt: RUN_STARTED_AT,
    });
    const existingBytes = await readFile(firstLedger.path);
    await expect(
      openLedger({
        selection,
        workspace: collisionWorkspace,
        checkpoint: collisionCheckpoint,
        startedAt: RUN_STARTED_AT,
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
      startedAt: RUN_STARTED_AT,
    });
    await swapLedger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest: swapDigest,
        exitCode: 0,
      }),
    );
    await swapLedger.append(
      makeOrdinaryResult({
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
      endedAt: RUN_ENDED_AT,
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
    expect(decodeLedgerLines({ rawBytes: mutatedBytes })).toHaveLength(4);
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
});

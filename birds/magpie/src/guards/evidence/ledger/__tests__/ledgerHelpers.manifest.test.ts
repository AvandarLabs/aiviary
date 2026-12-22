import {
  chmod,
  copyFile,
  open,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../../checkpoint/capture.ts";
import { CHECKPOINT_MANIFEST_SCHEMA } from "../../../checkpoint/checkpoint.types.ts";
import { createWorkspace } from "../../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { isFresh, openLedger, readEvidence } from "../ledgerHelpers.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  declareChecks,
  makeOrdinaryResult,
} from "./ledgerTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("evidence ledger manifest identity and digest pinning", () => {
  it("pins captured manifest identity and SHA-256 across openLedger, finish, readEvidence, and isFresh", async () => {
    const selection = declareChecks([{ id: "unit", command: "pnpm test" }]);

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
    const parsedPreManifest = CHECKPOINT_MANIFEST_SCHEMA.parse(
      JSON.parse(await readFile(preOpenManifestPath, "utf8")),
    );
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
        startedAt: RUN_STARTED_AT,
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
        startedAt: RUN_STARTED_AT,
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

    const postManifestPath = join(postCheckpoint.directory, "manifest.json");
    const originalManifestBytes = await readFile(postManifestPath);
    const parsedPostManifest = CHECKPOINT_MANIFEST_SCHEMA.parse(
      JSON.parse(originalManifestBytes.toString("utf8")),
    );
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
});

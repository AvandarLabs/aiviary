import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  trackChmodRestore,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { decidePlan } from "../../decision/decisionHelpers.ts";
import { DRAFT_FILENAME, PROGRESS_FILENAME } from "../store.constants.ts";
import { publishDraft, readPlan, saveProgress } from "../storeHelpers.ts";
import {
  EMPTY_DECLARATIONS,
  hashFileBytes,
  makeDraftFixture,
} from "./storeFixtureHelpers.ts";
import {
  createInitialProgress,
  createPendingPlan,
  createPlanHarness,
} from "./storeTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("store modes, links, swaps, traversal, and draft integrity", () => {
  it("rejects symlinks, hard links, parent swaps, wrong modes, and path traversal", async () => {
    const harness = await createPlanHarness();
    const pending = await createPendingPlan({ scope: harness.scope });
    const plansDir = join(harness.home, "plans");
    const runDir = join(plansDir, pending.runId);
    const progressPath = join(runDir, PROGRESS_FILENAME);
    const draftPath = join(runDir, DRAFT_FILENAME);

    // Strict 32-hex lookup rejects traversal, prefixes, and wrong lengths.
    const badIds = [
      "../escape",
      "../../etc",
      `run-${pending.runId}`,
      pending.runId.toUpperCase(),
      pending.runId.slice(0, 16),
      `${pending.runId}${pending.runId}`,
      "",
      `${pending.runId.slice(0, 31)}\0`,
    ];
    for (const badId of badIds) {
      await expect(
        readPlan({ scope: harness.scope, id: badId }),
      ).rejects.toThrow(/invalid|identifier/i);
    }

    // Wrong file mode (0644 on progress.json).
    await chmod(progressPath, 0o644);
    trackChmodRestore({ targetPath: progressPath, mode: 0o600 });
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/0600|permissions/i);
    await chmod(progressPath, 0o600);

    // Wrong directory mode (0755 on run directory).
    await chmod(runDir, 0o755);
    trackChmodRestore({ targetPath: runDir, mode: 0o700 });
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/0700|permissions/i);
    await chmod(runDir, 0o700);

    // Wrong directory mode (0755 on plans directory).
    await chmod(plansDir, 0o755);
    trackChmodRestore({ targetPath: plansDir, mode: 0o700 });
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/0700|permissions/i);
    await chmod(plansDir, 0o700);

    // Hard link on draft.json (nlink === 2).
    const hardlinkPath = join(harness.root, "draft-hardlink.json");
    await link(draftPath, hardlinkPath);
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/hard link/i);
    await unlink(hardlinkPath);

    // Symlink replacing progress.json.
    const externalProgress = join(harness.root, "real-progress.json");
    await rename(progressPath, externalProgress);
    await symlink(externalProgress, progressPath);
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/regular file|symlink/i);
    await unlink(progressPath);
    await rename(externalProgress, progressPath);

    // Parent swap: replace runDir with a new directory inode with copies.
    const originalRunDir = join(harness.root, "swapped-run-dir");
    await rename(runDir, originalRunDir);
    await mkdir(runDir, { mode: 0o700 });
    await copyFile(join(originalRunDir, PROGRESS_FILENAME), progressPath);
    await copyFile(join(originalRunDir, DRAFT_FILENAME), draftPath);
    await chmod(progressPath, 0o600);
    await chmod(draftPath, 0o600);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
      }),
    ).rejects.toThrow(/identity|drifted|mismatch/i);
    await rm(runDir, { recursive: true, force: true });
    await rename(originalRunDir, runDir);

    // Symlinked run directory.
    const symlinkTarget = join(harness.root, "symlinked-run-target");
    await rename(runDir, symlinkTarget);
    await symlink(symlinkTarget, runDir);
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/real directory|symlink/i);
  });

  it("rejects unreferenced drafts, altered draft bytes, and identical-byte replacement inodes", async () => {
    const harness = await createPlanHarness();
    const initial = await createInitialProgress({
      scope: harness.scope,
      depth: "standard",
      declarations: EMPTY_DECLARATIONS,
    });
    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });
    const createdRunDir = join(harness.home, "plans", created.runId);
    const unreferencedDraftPath = join(createdRunDir, DRAFT_FILENAME);
    await writeFile(unreferencedDraftPath, '{"rogue":true}\n', { mode: 0o600 });
    await chmod(unreferencedDraftPath, 0o600);
    await expect(
      readPlan({ scope: harness.scope, id: created.runId }),
    ).rejects.toThrow(/unreferenced/i);
    await unlink(unreferencedDraftPath);

    // Publish a legitimate draft.
    const pending = await publishDraft({
      scope: harness.scope,
      expected: created,
      draft: makeDraftFixture({ useDeclaredCheck: false }),
    });
    const draftPath = join(createdRunDir, DRAFT_FILENAME);
    const originalBytes = await readFile(draftPath);

    // Identical replacement inode (same UTF-8 bytes & SHA-256, new inode).
    const clonePath = join(harness.root, "identical-draft-clone.json");
    await writeFile(clonePath, originalBytes, { mode: 0o600 });
    await chmod(clonePath, 0o600);
    await rename(clonePath, draftPath);
    expect(await hashFileBytes(draftPath)).toBe(pending.draftSha256);

    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow(/identity|mismatch/i);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
      }),
    ).rejects.toThrow(/identity|mismatch/i);

    // Rewritten progress pointing to replacement inode still fails vs expected.
    const replacedDraftStats = await lstat(draftPath, { bigint: true });
    const rewrittenProgress = {
      ...pending.progress,
      draftPin: {
        identity: {
          dev: replacedDraftStats.dev.toString(10),
          ino: replacedDraftStats.ino.toString(10),
        },
        sha256: pending.draftSha256,
      },
    };
    const progressPath = join(createdRunDir, PROGRESS_FILENAME);
    await writeFile(progressPath, `${JSON.stringify(rewrittenProgress)}\n`, {
      mode: 0o600,
    });
    await chmod(progressPath, 0o600);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: pending.draftSha256 ?? "",
        source: "flag",
      }),
    ).rejects.toThrow(/identity|stale|mismatch/i);

    // Altered draft bytes in place (same inode, different SHA-256).
    const freshPending = await createPendingPlan({ scope: harness.scope });
    const freshDraftPath = join(
      harness.home,
      "plans",
      freshPending.runId,
      DRAFT_FILENAME,
    );
    const freshText = await readFile(freshDraftPath, "utf8");
    const alteredText = freshText.replace("February 30", "February 31");
    await writeFile(freshDraftPath, alteredText, "utf8");
    await expect(
      readPlan({ scope: harness.scope, id: freshPending.runId }),
    ).rejects.toThrow(/sha-256|digest|mismatch/i);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: freshPending,
        decision: "approved",
        digest: freshPending.draftSha256 ?? "",
        source: "flag",
      }),
    ).rejects.toThrow(/sha-256|digest|mismatch/i);
  });
});

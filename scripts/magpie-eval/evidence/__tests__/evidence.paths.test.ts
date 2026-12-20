import fsPromises, {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cleanupOwnedScratch,
  createOwnedScratch,
  expandLogicalPath,
  saveEvidence,
} from "../evidence.ts";
import { makeCampaign, REPO_ROOT } from "./fixtures.ts";

describe("evidence path safety, scratch lifecycle, and logical expansion", () => {
  it("rejects Git repos, symlinks, overlaps, and destructive targets", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-ev-paths-")),
    );
    const inputs = join(sandbox, "inputs");
    const linkOut = join(sandbox, "link-out");
    await Promise.all([
      mkdir(inputs, { mode: 0o700 }),
      symlink(join(sandbox, "target"), linkOut),
    ]);
    try {
      const campaign = makeCampaign();
      const rejectedOptions = [
        { out: join(REPO_ROOT, ".tmp-evidence-denied") },
        { out: linkOut },
        { out: join(inputs, "nested"), inputs },
        { out: sandbox, inputs },
        { out: "/" },
        { out: tmpdir() },
      ];
      for (const target of rejectedOptions) {
        await expect(
          saveEvidence({ ...target, kind: "campaign", value: campaign }),
        ).rejects.toThrow();
      }
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("removes empty scratch dir on marker write failure", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-ev-marker-")),
    );
    const out = join(sandbox, "campaign");
    const scratchParent = join(sandbox, "scratch-root");
    await mkdir(scratchParent, { mode: 0o700 });
    const originalOpen = fsPromises.open;
    try {
      const campaign = makeCampaign();
      fsPromises.open = ((...args: Parameters<typeof originalOpen>) => {
        if (String(args[0]).includes(".magpie-owned-scratch")) {
          return Promise.reject(new Error("simulated marker write failure"));
        }
        return originalOpen(...args);
      }) as typeof originalOpen;
      syncBuiltinESMExports();
      await expect(
        createOwnedScratch({
          parentDir: scratchParent,
          runId: campaign.runId,
          out,
        }),
      ).rejects.toThrow("simulated marker write failure");
      expect(await readdir(scratchParent)).toEqual([]);
    } finally {
      fsPromises.open = originalOpen;
      syncBuiltinESMExports();
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("creates, guards, and cleans up owned scratch directories", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-ev-scratch-")),
    );
    const out = join(sandbox, "campaign");
    const inputs = join(sandbox, "inputs");
    const scratchParent = join(sandbox, "scratch-root");
    await Promise.all([
      mkdir(inputs, { mode: 0o700 }),
      mkdir(scratchParent, { mode: 0o700 }),
    ]);
    try {
      const campaign = makeCampaign();
      const scratchDir = await createOwnedScratch({
        parentDir: scratchParent,
        runId: campaign.runId,
        out,
      });
      expect((await lstat(scratchDir)).mode & 0o777).toBe(0o700);
      await expect(
        cleanupOwnedScratch({ scratchDir: "/", runId: campaign.runId, out }),
      ).rejects.toThrow();
      await expect(
        cleanupOwnedScratch({ scratchDir: inputs, runId: campaign.runId, out }),
      ).rejects.toThrow();
      await expect(
        cleanupOwnedScratch({ scratchDir, runId: "run-wrong999", out }),
      ).rejects.toThrow();
      await cleanupOwnedScratch({ scratchDir, runId: campaign.runId, out });
      await expect(lstat(scratchDir)).rejects.toThrow();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("expands logical paths safely and rejects traversal", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-ev-expand-")),
    );
    const out = join(sandbox, "campaign");
    const inputs = join(sandbox, "inputs");
    const scratch = join(sandbox, "scratch");
    await Promise.all([
      mkdir(inputs, { mode: 0o700 }),
      mkdir(scratch, { mode: 0o700 }),
    ]);
    try {
      const expanded = await expandLogicalPath({
        logicalPath: "$INPUTS/tasks/constraints-scheduling",
        roots: { inputs, scratch, campaign: out },
      });
      expect(expanded).toBe(join(inputs, "tasks", "constraints-scheduling"));
      await expect(
        expandLogicalPath({
          logicalPath: "$INPUTS/../../etc/passwd",
          roots: { inputs, scratch, campaign: out },
        }),
      ).rejects.toThrow();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("rejects raced non-0700 or symlinked fresh destinations", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-ev-race-")),
    );
    const racedModeOut = join(sandbox, "raced-mode-out");
    const racedLinkTarget = join(sandbox, "raced-link-target");
    const racedLinkOut = join(sandbox, "raced-link-out");
    await mkdir(racedLinkTarget, { mode: 0o700 });
    const originalMkdir = fsPromises.mkdir;
    try {
      const campaign = makeCampaign();
      fsPromises.mkdir = (async (...args: Parameters<typeof originalMkdir>) => {
        const target = String(args[0]);
        if (target === racedModeOut) {
          await originalMkdir(racedModeOut, { mode: 0o755 });
          return racedModeOut;
        }
        if (target === racedLinkOut) {
          await symlink(racedLinkTarget, racedLinkOut);
          return racedLinkOut;
        }
        return originalMkdir(...args);
      }) as typeof originalMkdir;
      syncBuiltinESMExports();
      await expect(
        saveEvidence({ out: racedModeOut, kind: "campaign", value: campaign }),
      ).rejects.toThrow();
      await expect(
        saveEvidence({ out: racedLinkOut, kind: "campaign", value: campaign }),
      ).rejects.toThrow();
      expect(await readdir(racedModeOut)).toEqual([]);
      expect(await readdir(racedLinkTarget)).toEqual([]);
    } finally {
      fsPromises.mkdir = originalMkdir;
      syncBuiltinESMExports();
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});

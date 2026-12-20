import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { indexExtractedTrees } from "../../stage/cacheTreeDigest.ts";
import { executePairs } from "../campaign.ts";
import { makeSiblingRuntimeDirFromOut } from "../recovery.ts";
import {
  buildSyntheticAttempt,
  getRepoPins,
  makeFakeOllama,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

type MkdirFn = typeof mkdir;
type MkdirInterceptor = (
  realMkdir: MkdirFn,
  ...args: Parameters<MkdirFn>
) => ReturnType<MkdirFn>;

const mkdirHook = vi.hoisted(() => {
  return { interceptor: undefined as MkdirInterceptor | undefined };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const wrappedMkdir: MkdirFn = ((...args: Parameters<MkdirFn>) => {
    if (mkdirHook.interceptor !== undefined) {
      return mkdirHook.interceptor(actual.mkdir, ...args);
    }
    return actual.mkdir(...args);
  }) as MkdirFn;
  return {
    ...actual,
    mkdir: wrappedMkdir,
  };
});

/** Reads `ownershipRecords` from `<runtimeDir>/pair-markers.json`. */
async function _readOwnershipRecords(
  out: string,
): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(
    join(makeSiblingRuntimeDirFromOut(out), "pair-markers.json"),
    "utf8",
  );
  const parsed = JSON.parse(raw) as {
    ownershipRecords?: Array<Record<string, unknown>>;
  };
  return parsed.ownershipRecords ?? [];
}

describe("concurrent scratch subdir mkdir failure and uv cache clone draining", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("drains a pending cache clone when concurrent scratch subdir mkdir fails under SIGINT, leaving zero orphan scratch (R8-2)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r8-2-")),
    );
    const out = join(sandbox, "campaign-r8-2");
    const lockPath = join(sandbox, "r8-2.lock");
    let releaseClone: (() => void) | undefined;
    try {
      const seeded = await seedCalibratedCampaign({ out });
      const runtimeDir = makeSiblingRuntimeDirFromOut(await realpath(out));
      const stagedDir = join(runtimeDir, "staged");
      const stagedCacheDir = join(stagedDir, "uv-tools", "smevals-cache");
      await mkdir(stagedCacheDir, { recursive: true, mode: 0o700 });
      await writeFile(join(stagedCacheDir, "fixture.txt"), "cached-bytes\n", {
        mode: 0o600,
      });
      const extractedTrees = await indexExtractedTrees(stagedDir);
      await writeFile(
        join(stagedDir, "cache-manifest.json"),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            runId: seeded.campaign.runId,
            entries: {},
            extractedTrees,
          },
          undefined,
          2,
        )}\n`,
        { mode: 0o600 },
      );

      let signalExitFired = false;
      let cloneMkdirRan = false;
      let capturedScratchDir = "";
      let markCloneEntered!: () => void;
      const cloneEntered = new Promise<void>((resolveEntered) => {
        markCloneEntered = resolveEntered;
      });
      const cloneGate = new Promise<void>((resolveRelease) => {
        releaseClone = resolveRelease;
      });
      let markSignalExit!: () => void;
      const signalExitDone = new Promise<void>((resolveExit) => {
        markSignalExit = resolveExit;
      });
      const scratchRoot = join(runtimeDir, "scratch");
      mkdirHook.interceptor = async (realMkdir, targetPath, opts) => {
        const pathText = String(targetPath);
        if (pathText.startsWith(`${scratchRoot}/`)) {
          if (basename(pathText) === "uv-tools") {
            capturedScratchDir = dirname(pathText);
            markCloneEntered();
            await cloneGate;
            cloneMkdirRan = true;
            return realMkdir(targetPath, opts);
          }
          if (basename(pathText) === "runs") {
            await cloneEntered;
            process.emit("SIGINT", "SIGINT");
            await new Promise((resolveWait) => {
              setTimeout(resolveWait, 15);
            });
            throw new Error("EIO: injected runs mkdir failure");
          }
        }
        return realMkdir(targetPath, opts);
      };

      const runPromise = executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: makeFakeOllama([]),
        onSignalExit: () => {
          signalExitFired = true;
          markSignalExit();
        },
        runInnerSlot: async (context) => {
          return buildSyntheticAttempt({
            campaignId: context.campaignId,
            slot: context.slot,
            configId: context.configId,
            attemptGroup: context.attemptGroup,
            actualOrder: context.actualOrder,
            mode: "pass",
          });
        },
        runInnerReport: async () => {
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
      });

      const runOutcome = runPromise.then(
        (value) => {
          return { status: "fulfilled" as const, value };
        },
        (reason: unknown) => {
          return { status: "rejected" as const, reason };
        },
      );

      await cloneEntered;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 80);
      });
      const signalExitWhileCloneHeld = signalExitFired;
      const lockHeldWhileCloneHeld = await lstat(lockPath).then(
        (stat) => {
          return stat.isFile();
        },
        () => {
          return false;
        },
      );
      const scratchExistsWhileCloneHeld = await lstat(capturedScratchDir).then(
        (stat) => {
          return stat.isDirectory();
        },
        () => {
          return false;
        },
      );

      releaseClone?.();
      await signalExitDone;
      const settledOutcome = await runOutcome;
      expect(settledOutcome.status).toBe("rejected");
      if (settledOutcome.status === "rejected") {
        expect(String(settledOutcome.reason)).toContain(
          "EIO: injected runs mkdir failure",
        );
      }
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 30);
      });

      const scratchEntries = await readdir(scratchRoot).catch(() => {
        return [];
      });
      expect(cloneMkdirRan).toBe(true);
      expect(signalExitWhileCloneHeld).toBe(false);
      expect(lockHeldWhileCloneHeld).toBe(true);
      expect(scratchExistsWhileCloneHeld).toBe(true);
      expect(signalExitFired).toBe(true);
      expect(scratchEntries).toEqual([]);
      expect(await _readOwnershipRecords(out)).toEqual([]);
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      mkdirHook.interceptor = undefined;
      releaseClone?.();
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

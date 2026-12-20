import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { readEvidence } from "../../evidence/evidence.ts";
import { executePairs } from "../campaign.ts";
import { provisionInnerContainer } from "../innerContainer.ts";
import { makeSiblingRuntimeDirFromOut, recoverCampaign } from "../recovery.ts";
import {
  buildSyntheticAttempt,
  getRepoPins,
  makeFakeOllama,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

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

describe("durable ownership records across scratch, Compose, and outer teardowns", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("retains scratch ownership on cleanup failure and clears it on recovery", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-scratch-")),
    );
    const outScratch = join(sandbox, "campaign-scratch");
    const lockScratch = join(sandbox, "scratch.lock");
    try {
      await seedCalibratedCampaign({ out: outScratch });
      let slotsDispatched = 0;
      let observedScratchDir = "";
      await expect(
        executePairs({
          out: outScratch,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockScratch,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          cleanupOwnedScratch: async (opts) => {
            observedScratchDir = opts.scratchDir;
            throw new Error("EACCES: injected scratch removal failure");
          },
          runInnerSlot: async (context) => {
            slotsDispatched += 1;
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
        }),
      ).rejects.toThrow(/process_error|scratch|cleanup/i);
      expect(slotsDispatched).toBe(1);
      expect((await lstat(observedScratchDir)).isDirectory()).toBe(true);
      expect(await _readOwnershipRecords(outScratch)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "scratch_dir",
            status: "cleanup_failed",
            faultCode: "process_error",
            teardownUncertain: false,
          }),
        ]),
      );
      await expect(lstat(lockScratch)).rejects.toThrow();

      await recoverCampaign(outScratch, {
        repoRoot: REPO_ROOT,
        lockPath: lockScratch,
        verifyRepoBaseline: verifyCachedBaseline,
      });
      await expect(lstat(observedScratchDir)).rejects.toThrow();
      expect(await _readOwnershipRecords(outScratch)).toEqual([]);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps machine lease and Compose ownership when teardown fails", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-compose-")),
    );
    const outCompose = join(sandbox, "campaign-compose");
    const lockCompose = join(sandbox, "compose.lock");
    const outUpDown = join(sandbox, "campaign-updown");
    const lockUpDown = join(sandbox, "updown.lock");
    try {
      await seedCalibratedCampaign({ out: outCompose });
      let composeSlotsDispatched = 0;
      let capturedProjectName = "";
      let capturedWorkRoot = "";
      await expect(
        executePairs({
          out: outCompose,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockCompose,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          provisionInnerContainer: (opts) => {
            capturedWorkRoot = opts.workRoot;
            return provisionInnerContainer({
              ...opts,
              execCommand: async (inv) => {
                if (inv.argv.includes("compose")) {
                  const projectIndex = inv.argv.indexOf("-p");
                  if (
                    projectIndex >= 0 &&
                    inv.argv[projectIndex + 1] !== undefined
                  ) {
                    capturedProjectName = inv.argv[projectIndex + 1]!;
                  }
                }
                if (
                  inv.argv.includes("ps") &&
                  inv.argv.includes("supervisor")
                ) {
                  return { stdout: "sup-cid-own\n", stderr: "" };
                }
                if (inv.argv.includes("ps") && inv.argv.includes("task")) {
                  return { stdout: "task-cid-own\n", stderr: "" };
                }
                if (inv.argv.includes("inspect")) {
                  return { stdout: "true\n", stderr: "" };
                }
                if (inv.argv.includes("down")) {
                  throw new Error("injected docker compose down failure");
                }
                return { stdout: "", stderr: "" };
              },
            });
          },
          invokeRunInner: async (innerOpts) => {
            composeSlotsDispatched += 1;
            return buildSyntheticAttempt({
              campaignId: innerOpts.campaignId!,
              slot: innerOpts.slot,
              configId: innerOpts.configId!,
              attemptGroup: innerOpts.attemptGroup!,
              actualOrder: innerOpts.actualOrder!,
              mode: "pass",
            });
          },
          runInnerReport: async () => {
            return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
          },
        }),
      ).rejects.toThrow(/stop_unconfirmed|compose down/i);

      expect(composeSlotsDispatched).toBe(1);
      expect((await lstat(lockCompose)).isFile()).toBe(true);
      expect(
        (await lstat(join(capturedWorkRoot, "compose-home"))).isDirectory(),
      ).toBe(true);
      expect(await _readOwnershipRecords(outCompose)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "compose_stack",
            status: "cleanup_failed",
            faultCode: "stop_unconfirmed",
            composeProject: capturedProjectName,
            containerId: "task-cid-own",
            teardownUncertain: true,
          }),
          expect.objectContaining({ kind: "scratch_dir" }),
        ]),
      );
      const afterFail = await readEvidence(outCompose);
      expect(afterFail.attempts[0]?.invalidationReasons).toContain(
        "stop_unconfirmed",
      );
      await rm(lockCompose, { force: true });
      await expect(
        recoverCampaign(outCompose, {
          repoRoot: REPO_ROOT,
          lockPath: lockCompose,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/stop_unconfirmed|compose|teardown/i);

      await seedCalibratedCampaign({ out: outUpDown });
      await expect(
        executePairs({
          out: outUpDown,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockUpDown,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          provisionInnerContainer: (opts) => {
            return provisionInnerContainer({
              ...opts,
              execCommand: async (inv) => {
                if (inv.argv.includes("up")) {
                  throw new Error("primary compose up failure");
                }
                if (inv.argv.includes("down")) {
                  throw new Error("secondary compose down failure");
                }
                return { stdout: "", stderr: "" };
              },
            });
          },
        }),
      ).rejects.toThrow("primary compose up failure");
      expect((await lstat(lockUpDown)).isFile()).toBe(true);
      expect(await _readOwnershipRecords(outUpDown)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "compose_stack",
            status: "cleanup_failed",
            faultCode: "stop_unconfirmed",
            teardownUncertain: true,
          }),
        ]),
      );
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});

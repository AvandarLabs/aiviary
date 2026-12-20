import { execFile } from "node:child_process";
import {
  lstat,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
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

const execFileAsync = promisify(execFile);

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

describe("pre-startup project ownership persistence and cross-process recovery", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("persists project ownership before startup and blocks cross-process recovery", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-prestart-")),
    );
    const outInner = join(sandbox, "campaign-inner");
    const lockInner = join(sandbox, "inner.lock");
    const outOuter = join(sandbox, "campaign-outer");
    const lockOuter = join(sandbox, "outer.lock");
    try {
      await seedCalibratedCampaign({ out: outInner });
      const runtimeInner = makeSiblingRuntimeDirFromOut(outInner);
      let preStartMarkersRaw = "";
      let capturedProject = "";
      await expect(
        executePairs({
          out: outInner,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockInner,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          provisionInnerContainer: (opts) => {
            return provisionInnerContainer({
              ...opts,
              execCommand: async (inv) => {
                if (inv.argv.includes("up")) {
                  const projectIndex = inv.argv.indexOf("-p");
                  capturedProject =
                    projectIndex >= 0 ? (inv.argv[projectIndex + 1] ?? "") : "";
                  preStartMarkersRaw = await readFile(
                    join(runtimeInner, "pair-markers.json"),
                    "utf8",
                  );
                  throw new Error("abrupt compose up interruption");
                }
                return { stdout: "", stderr: "" };
              },
            });
          },
        }),
      ).rejects.toThrow("abrupt compose up interruption");

      expect(capturedProject).toMatch(/^magpie-inner-/);
      expect(JSON.parse(preStartMarkersRaw).ownershipRecords).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "compose_stack",
            status: "active",
            composeProject: capturedProject,
            teardownUncertain: true,
          }),
        ]),
      );
      await writeFile(
        join(runtimeInner, "pair-markers.json"),
        preStartMarkersRaw,
        { mode: 0o600 },
      );
      await rm(lockInner, { force: true });
      const recoveryScript = [
        `import { recoverCampaign } from ${JSON.stringify(join(REPO_ROOT, "scripts", "magpie-eval", "campaign", "recovery.ts"))};`,
        `const result = await recoverCampaign(${JSON.stringify(outInner)}, {`,
        `  repoRoot: ${JSON.stringify(REPO_ROOT)},`,
        `  lockPath: ${JSON.stringify(lockInner)},`,
        `}).then(() => ({ ok: true, msg: "" }), (err) => ({ ok: false, msg: err instanceof Error ? err.message : String(err) }));`,
        "process.stdout.write(JSON.stringify(result));",
      ].join("\n");
      const childResult = await execFileAsync(
        process.execPath,
        ["--input-type=module", "-e", recoveryScript],
        { cwd: REPO_ROOT },
      );
      const parsedChild = JSON.parse(childResult.stdout) as {
        ok: boolean;
        msg: string;
      };
      expect(parsedChild.ok).toBe(false);
      expect(parsedChild.msg).toContain(capturedProject);
      expect(parsedChild.msg).toMatch(/teardown|stop_unconfirmed/i);

      await seedCalibratedCampaign({ out: outOuter });
      const runtimeOuter = makeSiblingRuntimeDirFromOut(outOuter);
      const outerToken = "magpie-outer-deadbeef12345678";
      let outerPreStartRaw = "";
      let innerCount = 0;
      await expect(
        executePairs({
          out: outOuter,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockOuter,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          runInnerSlot: async (context) => {
            innerCount += 1;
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
          invokeRunOuter: async (outerOpts) => {
            await outerOpts.onTeardownRegistered?.(
              async () => {
                throw new Error("stop_unconfirmed: outer sidecar stuck");
              },
              {
                outerProjectToken: outerToken,
                jobName: `${outerOpts.slot.pairId}-${outerOpts.slot.arm}`,
              },
            );
            outerPreStartRaw = await readFile(
              join(runtimeOuter, "pair-markers.json"),
              "utf8",
            );
            throw new Error("Harbor setup failed mid-compose");
          },
        }),
      ).rejects.toThrow("Harbor setup failed mid-compose");
      expect(innerCount).toBe(2);
      expect(JSON.parse(outerPreStartRaw).ownershipRecords).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "native_process",
            status: "active",
            composeProject: outerToken,
            teardownUncertain: true,
          }),
        ]),
      );
      expect((await lstat(lockOuter)).isFile()).toBe(true);
      expect(await _readOwnershipRecords(outOuter)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "native_process",
            status: "cleanup_failed",
            faultCode: "stop_unconfirmed",
            composeProject: outerToken,
            teardownUncertain: true,
          }),
        ]),
      );
      await rm(lockOuter, { force: true });
      await expect(
        recoverCampaign(outOuter, {
          repoRoot: REPO_ROOT,
          lockPath: lockOuter,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(new RegExp(outerToken));
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 45_000);
});

import {
  lstat,
  mkdir,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readEvidence } from "../../evidence/evidence.ts";
import { CAMPAIGN_SCHEMA } from "../../evidence/schemas.ts";
import { OUTER_TASK_IDS } from "../../schedule/schedule.ts";
import { classifyVerifierControl } from "../stage.ts";
import {
  createSyntheticStage,
  runStageWithFixture,
} from "./stageTestHelpers.ts";

const orderedIds = [...OUTER_TASK_IDS];

describe("stage core offline verification", () => {
  it("persists a valid L1-passed campaign and forwards toolPath and dockerHost", async () => {
    const fixture = await createSyntheticStage("magpie-stage-happy-");
    try {
      let seenContext: { toolPath?: string; dockerHost?: string } = {};
      const campaign = await runStageWithFixture(fixture, {
        toolPath: "/custom/tools:/usr/bin",
        dockerHost: "unix:///tmp/colima-stage.sock",
        suiteControls: {
          ...fixture.suiteControls,
          runForcedTimeoutControl: async (context) => {
            seenContext = context;
            return { ok: true };
          },
        },
      });
      expect(seenContext).toEqual({
        toolPath: "/custom/tools:/usr/bin",
        dockerHost: "unix:///tmp/colima-stage.sock",
      });
      expect(CAMPAIGN_SCHEMA.safeParse(campaign).success).toBe(true);
      expect(campaign.gates.L1).toBe("passed");
      expect(campaign.versions.ollamaServer).toBe("0.41.2");
      expect(campaign.versions.ollamaClient).toBe("0.41.5");
      expect(Object.keys(campaign.digests.outerImages)).toEqual(orderedIds);
      const persisted = await readEvidence(fixture.outDir);
      expect(persisted.campaign.runId).toBe(campaign.runId);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }, 30_000);

  it("blocks L1 pass when any required L1 suite control fails", async () => {
    const fixture = await createSyntheticStage("magpie-stage-l1fail-");
    try {
      const failingControls = [
        "runInnerControls",
        "runHarborAdapterTests",
        "runIsolationAndEnvControls",
        "runForcedTimeoutControl",
      ] as const;
      for (const failingControl of failingControls) {
        const failedOut = join(fixture.root, `out-fail-${failingControl}`);
        await expect(
          runStageWithFixture(fixture, {
            out: failedOut,
            prepareStagedCache: undefined,
            suiteControls: {
              ...fixture.suiteControls,
              [failingControl]: async () => {
                return { ok: false, reason: "staging_failed" };
              },
            },
          }),
        ).rejects.toThrow();
        await expect(lstat(join(failedOut, "campaign.json"))).rejects.toThrow();
      }
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects extra task directories, bad digests, and tampered instruction files", async () => {
    const fixture = await createSyntheticStage("magpie-stage-tasks-");
    try {
      const extraTaskDir = join(
        fixture.inputsDir,
        "tasks",
        "unexpected-fourth",
      );
      await mkdir(extraTaskDir, { mode: 0o755 });
      await expect(
        runStageWithFixture(fixture, { out: join(fixture.root, "out-fourth") }),
      ).rejects.toThrow();
      await rm(extraTaskDir, { recursive: true, force: true });

      await expect(
        runStageWithFixture(fixture, {
          out: join(fixture.root, "out-digest"),
          taskVerifier: async (dir, id) => {
            const base = await fixture.taskVerifier(dir, id);
            return { ...base, harborDigest: "sha256:1234" };
          },
        }),
      ).rejects.toThrow();

      const instructionPath = join(
        fixture.inputsDir,
        "tasks",
        "constraints-scheduling",
        "instruction.md",
      );
      const original = await readFile(instructionPath, "utf8");
      await writeFile(instructionPath, `${original}tampered\n`, {
        mode: 0o644,
      });
      await expect(
        runStageWithFixture(fixture, { out: join(fixture.root, "out-instr") }),
      ).rejects.toThrow();
      await writeFile(instructionPath, original, { mode: 0o644 });
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects stale image digests, mismatched host platform, and missing wheels", async () => {
    const fixture = await createSyntheticStage("magpie-stage-pins-");
    try {
      await expect(
        runStageWithFixture(fixture, {
          out: join(fixture.root, "out-stale"),
          dockerInspector: {
            ...fixture.dockerInspector,
            inspectImage: async (ref) => {
              const info = await fixture.dockerInspector.inspectImage(ref);
              return { ...info, digest: `sha256:${"f".repeat(64)}` };
            },
          },
        }),
      ).rejects.toThrow();

      await expect(
        runStageWithFixture(fixture, {
          out: join(fixture.root, "out-platform"),
          dockerInspector: {
            ...fixture.dockerInspector,
            getHostInfo: async () => {
              return {
                platform: "linux/amd64",
                dockerVersion: "29.5.2",
                composeAvailable: true,
                context: "colima",
              };
            },
          },
        }),
      ).rejects.toThrow();

      const pyarrowPath = join(
        fixture.inputsDir,
        fixture.manifest.verifierDeps.wheels.pyarrow.file,
      );
      const pyarrowBytes = await readFile(pyarrowPath);
      await unlink(pyarrowPath);
      await expect(
        runStageWithFixture(fixture, { out: join(fixture.root, "out-wheel") }),
      ).rejects.toThrow();
      await writeFile(pyarrowPath, pyarrowBytes, { mode: 0o644 });
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects zero collected tests as an infrastructure failure even with reward 0", async () => {
    expect(
      classifyVerifierControl({
        mode: "negative",
        bootstrapOk: true,
        collected: 0,
        passed: 0,
        failed: 0,
        reward: 0,
        expectedTestShSha256: "a".repeat(64),
        testShBeforeSha256: "a".repeat(64),
        testShAfterSha256: "a".repeat(64),
      }),
    ).toEqual({ ok: false, reason: "no_tests_collected" });

    const fixture = await createSyntheticStage("magpie-stage-zero-");
    try {
      await expect(
        runStageWithFixture(fixture, {
          out: join(fixture.root, "out-zero-collect"),
          prepareStagedCache: undefined,
          controlRunner: async (options) => {
            const base = await fixture.controlRunner(options);
            return options.mode === "negative"
              ? { ...base, collected: 0, passed: 0, failed: 0, reward: 0 }
              : base;
          },
        }),
      ).rejects.toThrow();
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }, 30_000);
});

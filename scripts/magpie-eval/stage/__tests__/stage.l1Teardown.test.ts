import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getDockerMountTempRootFromEnv } from "../../supervisor/docker.ts";
import {
  type L1IsolationControlResult,
  runLiveIsolationAndEnvControls,
} from "../l1Controls.ts";
import { formatL1RecoveryRecordLocation } from "../stage.ts";
import {
  createMinimalWorkspaceArchive,
  createSyntheticStage,
  REPO_ROOT,
  runStageWithFixture,
} from "./stageTestHelpers.ts";

const TEST_L1_IMAGES = {
  innerImageId: `sha256:${"1".repeat(64)}`,
  outerTaskImages: {
    "constraints-scheduling": `sha256:${"2".repeat(64)}`,
    "log-summary-date-ranges": `sha256:${"3".repeat(64)}`,
    "multi-source-data-merger": `sha256:${"4".repeat(64)}`,
  } as const,
  supervisorImageId: `sha256:${"5".repeat(64)}`,
};

describe("stage L1 teardown recovery and logical path reporting", () => {
  it("N6: fails closed on L1 Compose teardown failure and retains override scratch and project identity", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-l1-n6-")),
    );
    try {
      const { inputsDir, archivePath } =
        await createMinimalWorkspaceArchive(tempRoot);
      const workBase = join(tempRoot, "work-base");
      await mkdir(workBase, { recursive: true, mode: 0o700 });

      const startedProfiles: string[] = [];
      const startedProjects: string[] = [];
      const overrideContents: string[] = [];
      const failDownResult = await runLiveIsolationAndEnvControls({
        inputsDir,
        workspaceArchivePath: archivePath,
        ...TEST_L1_IMAGES,
        repoRoot: REPO_ROOT,
        workRootBaseDir: workBase,
        dockerHost: "unix:///tmp/fake-n6.sock",
        execDocker: async (argv) => {
          if (argv[0] === "compose" && argv.includes("up")) {
            const projectIndex = argv.indexOf("-p");
            startedProjects.push(
              projectIndex >= 0 ? (argv[projectIndex + 1] ?? "") : "",
            );
            const fileIndices = argv
              .map((arg, index) => {
                return arg === "-f" ? index : -1;
              })
              .filter((index) => {
                return index >= 0;
              });
            const overrideFile =
              fileIndices.length > 0
                ? argv[fileIndices[fileIndices.length - 1]! + 1]
                : undefined;
            if (overrideFile !== undefined) {
              overrideContents.push(await readFile(overrideFile, "utf8"));
            }
            return { stdout: "", stderr: "" };
          }
          if (argv[0] === "compose" && argv.includes("ps")) {
            return { stdout: `ctr-${startedProjects.length}\n`, stderr: "" };
          }
          if (argv[0] === "compose" && argv.includes("down")) {
            if (startedProjects.length === 2) {
              throw new Error("simulated compose down failure on outer task");
            }
          }
          return { stdout: "", stderr: "" };
        },
        verifyStartedContainer: async ({ profile }) => {
          startedProfiles.push(profile.profileId);
        },
      });

      expect(failDownResult.ok).toBe(false);
      if (failDownResult.ok) {
        throw new Error("Expected teardown failure verdict.");
      }
      expect(failDownResult.reason).toBe("stop_unconfirmed");
      expect(startedProfiles).toEqual([
        "inner",
        "outer:constraints-scheduling",
      ]);
      const cleanup = failDownResult.unconfirmedCleanup!;
      expect(cleanup.profileId).toBe("outer:constraints-scheduling");
      expect(cleanup.projectName).toBe(startedProjects[1]);
      expect(cleanup.containerId).toBe("ctr-2");
      expect(overrideContents[1]).toContain("sleep 180");
      expect(overrideContents[1]).not.toContain("/logs/agent");
      expect(overrideContents[1]).not.toContain("/logs/verifier");
      expect(overrideContents[1]).not.toContain("/logs/artifacts");
      expect((await lstat(cleanup.overridePath)).isFile()).toBe(true);
      const recoveryMeta = JSON.parse(
        await readFile(
          join(cleanup.recoveryDir, "cleanup-recovery.json"),
          "utf8",
        ),
      ) as Record<string, unknown>;
      expect(recoveryMeta).toMatchObject({
        profileId: "outer:constraints-scheduling",
        projectName: startedProjects[1],
        containerId: "ctr-2",
        status: "cleanup_failed",
        faultCode: "stop_unconfirmed",
      });

      const okWorkBase = join(tempRoot, "work-base-ok");
      await mkdir(okWorkBase, { recursive: true, mode: 0o700 });
      const okProfiles: string[] = [];
      const okResult = await runLiveIsolationAndEnvControls({
        inputsDir,
        workspaceArchivePath: archivePath,
        ...TEST_L1_IMAGES,
        repoRoot: REPO_ROOT,
        workRootBaseDir: okWorkBase,
        dockerHost: "unix:///tmp/fake-n6-ok.sock",
        execDocker: async (argv) => {
          return argv[0] === "compose" && argv.includes("ps")
            ? { stdout: "ctr-ok\n", stderr: "" }
            : { stdout: "", stderr: "" };
        },
        verifyStartedContainer: async ({ profile }) => {
          okProfiles.push(profile.profileId);
        },
      });
      expect(okResult).toEqual({ ok: true });
      expect(okProfiles).toEqual([
        "inner",
        "outer:constraints-scheduling",
        "outer:log-summary-date-ranges",
        "outer:multi-source-data-merger",
      ]);
      expect(await readdir(okWorkBase)).toEqual([]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("N10: includes retained Compose project name and logical recovery path in stageInputs error", async () => {
    const fixture = await createSyntheticStage("magpie-stage-n10-");
    try {
      const outPath = join(fixture.root, "campaign-n10");
      const dockerTmpRoot = getDockerMountTempRootFromEnv();
      const recoveryDir = join(
        dockerTmpRoot,
        "magpie-l1-iso-n10",
        "outer-constraints-scheduling",
      );
      const projectName = "magpie-l1-outer-constraints-deadbeef";
      const expectedLogicalRecord =
        "$DOCKER_TMP/magpie-l1-iso-n10/outer-constraints-scheduling/cleanup-recovery.json";
      const failingIsolation = async (): Promise<L1IsolationControlResult> => {
        return {
          ok: false,
          reason: "stop_unconfirmed",
          unconfirmedCleanup: {
            profileId: "outer:constraints-scheduling",
            projectName,
            containerId: "ctr-n10-stuck",
            recoveryDir,
            overridePath: join(recoveryDir, "override.yaml"),
            baseComposePath: join(
              REPO_ROOT,
              "evals",
              "magpie",
              "outer",
              "compose.yaml",
            ),
          },
        };
      };

      let thrownMessage = "";
      try {
        await runStageWithFixture(fixture, {
          out: outPath,
          suiteControls: {
            ...fixture.suiteControls,
            runIsolationAndEnvControls: failingIsolation,
          },
        });
      } catch (error: unknown) {
        thrownMessage = error instanceof Error ? error.message : String(error);
      }
      expect(thrownMessage).toContain("stop_unconfirmed");
      expect(thrownMessage).toContain(projectName);
      expect(thrownMessage).toContain(expectedLogicalRecord);
      expect(thrownMessage).not.toContain(dockerTmpRoot);
      expect(thrownMessage).not.toMatch(/\/(?:Users|home)\//);
      await expect(lstat(join(outPath, "campaign.json"))).rejects.toThrow();

      expect(
        formatL1RecoveryRecordLocation(
          "/Users/example/.cache/avandar-magpie-docker-tmp/magpie-l1-iso-mac/outer-constraints",
          {
            dockerTmpRoot: "/Users/example/.cache/avandar-magpie-docker-tmp",
            osTmpDir: "/var/folders/xx/yy/T",
            homeDir: "/Users/example",
          },
        ),
      ).toBe(
        "$DOCKER_TMP/magpie-l1-iso-mac/outer-constraints/cleanup-recovery.json",
      );
      expect(
        formatL1RecoveryRecordLocation(
          "/tmp/magpie-l1-iso-lin/outer-constraints",
          {
            dockerTmpRoot: "/tmp",
            osTmpDir: "/tmp",
            homeDir: "/home/example",
          },
        ),
      ).toBe(
        "$DOCKER_TMP/magpie-l1-iso-lin/outer-constraints/cleanup-recovery.json",
      );
      expect(
        formatL1RecoveryRecordLocation(
          "/private/var/folders/xx/yy/T/magpie-stage-n10/outer-constraints",
          {
            dockerTmpRoot: "/Users/example/.cache/avandar-magpie-docker-tmp",
            osTmpDir: "/var/folders/xx/yy/T",
            homeDir: "/Users/example",
          },
        ),
      ).toBe(
        "$TMPDIR/magpie-stage-n10/outer-constraints/cleanup-recovery.json",
      );
      expect(
        formatL1RecoveryRecordLocation(
          "/Users/example/custom-recovery/outer-constraints",
          {
            dockerTmpRoot: "/Users/example/.cache/avandar-magpie-docker-tmp",
            osTmpDir: "/var/folders/xx/yy/T",
            homeDir: "/Users/example",
          },
        ),
      ).toBe("~/custom-recovery/outer-constraints/cleanup-recovery.json");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
});

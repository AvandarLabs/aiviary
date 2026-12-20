import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { loadFixture } from "../../fixtures/fixtures.ts";
import {
  INNER_VERIFIER_SECONDS,
  SCHEDULE_MODEL,
} from "../../schedule/schedule.ts";
import { buildSmevalsToolEnv, runInner, runInnerRunner } from "../inner.ts";
import {
  CONFIG_ID,
  createSmevalsRunDir,
  firstInnerSlot,
  makeFakeSlotResult,
  REPO_ROOT,
  RUN_ID,
  writeNativeRecords,
} from "./testHelpers.ts";

describe("inner configs, sterile tool env, and timeout/symlink guards", () => {
  it("validates configs, executable runners, and sterile tooling env", async () => {
    for (const arm of ["bare-pi", "magpie-legacy"] as const) {
      const configPath = join(
        REPO_ROOT,
        "evals",
        "magpie",
        "inner",
        "configs",
        `${arm}.yaml`,
      );
      const runnerPath = join(
        REPO_ROOT,
        "evals",
        "magpie",
        "inner",
        "runners",
        `${arm}.mjs`,
      );
      const config = parseYaml(await readFile(configPath, "utf8")) as Record<
        string,
        unknown
      >;
      expect(config).toEqual({
        name: arm,
        model: SCHEDULE_MODEL,
        runner: `../runners/${arm}.mjs`,
      });
      const runnerStat = await lstat(runnerPath);
      expect(runnerStat.isFile()).toBe(true);
      expect((runnerStat.mode & 0o111) !== 0).toBe(true);
    }

    const defaultToolEnv = buildSmevalsToolEnv({
      emptyHome: "/tmp/empty-home",
      uvCacheDir: "/tmp/uv-cache",
    });
    expect(defaultToolEnv.HOME).toBe("/tmp/empty-home");
    expect(defaultToolEnv.DOCKER_HOST).toBeUndefined();
    expect(defaultToolEnv.DOCKER_CONFIG).toBeUndefined();
    const defaultPathDirs = (defaultToolEnv.PATH ?? "").split(":");
    expect(defaultPathDirs).toContain(dirname(process.execPath));
    expect(defaultPathDirs).toContain("/opt/homebrew/bin");
    expect(defaultPathDirs).not.toContain("/opt/m2/bin");

    const toolEnv = buildSmevalsToolEnv({
      emptyHome: "/tmp/empty-home",
      uvCacheDir: "/tmp/uv-cache",
      uvPythonInstallDir: "/Users/example/.local/share/uv/python",
      path: "/opt/m2/bin:/usr/bin:/bin",
      stagedNode: "/tmp/inputs/runtime/bin",
      dockerHost: "unix:///Users/example/.colima/default/docker.sock",
    });
    expect(toolEnv.UV_OFFLINE).toBe("1");
    expect(toolEnv.HOME).toBe("/tmp/empty-home");
    expect(toolEnv.UV_CACHE_DIR).toBe("/tmp/uv-cache");
    expect(toolEnv.UV_PYTHON_INSTALL_DIR).toBe(
      "/Users/example/.local/share/uv/python",
    );
    expect(toolEnv.MAGPIE_STAGED_NODE).toBe("/tmp/inputs/runtime/bin");
    expect(toolEnv.DOCKER_HOST).toBe(
      "unix:///Users/example/.colima/default/docker.sock",
    );
    expect(toolEnv.DOCKER_CONFIG).toBeUndefined();
    expect(toolEnv.OPENAI_API_KEY).toBeUndefined();
    expect(toolEnv.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("records timeout-with-pass and rejects symlinked runs directories", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-timeout-")),
    );
    const slot = firstInnerSlot();
    const fixture = await loadFixture(slot.task, REPO_ROOT);
    try {
      const runsDir = join(tempRoot, "runs");
      await mkdir(runsDir, { mode: 0o700 });
      const timedRow = await runInner({
        slot,
        runs: runsDir,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        executeSlot: async () => {
          return makeFakeSlotResult({
            exitCode: null,
            supervisorTimeout: true,
          });
        },
        runProcess: async (invocation) => {
          const runDir = await createSmevalsRunDir(runsDir, slot);
          let output = "";
          const exitCode = await runInnerRunner(slot.arm, {
            argv: [],
            env: {
              ...invocation.env,
              SMEVALS_MODEL: slot.model,
              SMEVALS_TASK: slot.task,
              SMEVALS_TASK_FIXTURE: slot.task,
              SMEVALS_PROMPT: fixture.prompt,
              SMEVALS_RUN_DIR: runDir,
            },
            repoRoot: REPO_ROOT,
            writeStdout: (chunk) => {
              output += chunk;
            },
          });
          expect(output).toBe("timed_out\n");
          expect(exitCode).toBe(124);
          await writeNativeRecords({
            runDir,
            slot,
            prompt: fixture.prompt,
            runnerExitCode: exitCode,
            outputText: output,
            gradeRecord: {
              outcome: "pass",
              score: 1.0,
              tags: ["ok"],
              checks: [
                {
                  checker: "./check.mjs",
                  ok: true,
                  score: 1.0,
                  metrics: {
                    complete: true,
                    scope_valid: true,
                    tests_collected: 5,
                    tests_passed: 5,
                    tests_failed: 0,
                    timed_out: false,
                  },
                  tags: ["ok"],
                },
              ],
            },
          });
          return { exitCode: 1, stdout: "", stderr: "1 run(s) failed" };
        },
      });
      expect(timedRow.grade.complete).toBe(true);
      expect(timedRow.grade.timedPass).toBe(false);
      expect(timedRow.grade.successAfterTimeout).toBe(true);
      expect(timedRow.grade.reward).toBe(1);
      expect(timedRow.slot.verifierSeconds).toBe(INNER_VERIFIER_SECONDS);

      const linkedRuns = join(tempRoot, "linked-runs");
      await symlink(runsDir, linkedRuns);
      await expect(
        runInner({
          slot,
          runs: linkedRuns,
          campaignId: RUN_ID,
          configId: CONFIG_ID,
          repoRoot: REPO_ROOT,
        }),
      ).rejects.toThrow();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

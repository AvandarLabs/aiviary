import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadFixture } from "../../fixtures/fixtures.ts";
import { runInner, runInnerRunner } from "../inner.ts";
import { GRADER_CONTAINERS_FILE_ENV } from "../innerTypes.ts";
import { runTrackedNativeProcess, spawnNativeProcess } from "../smevalsCli.ts";
import {
  CONFIG_ID,
  createSmevalsRunDir,
  firstInnerSlot,
  makeFakeSlotResult,
  REPO_ROOT,
  RUN_ID,
  writeNativeRecords,
} from "./testHelpers.ts";

describe("inner resilience against partial stops, corrupt YAML, and races", () => {
  it("retains telemetry on unconfirmed stop and corrupt YAML files", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-resilience-")),
    );
    const slot = firstInnerSlot();
    const fixture = await loadFixture(slot.task, REPO_ROOT);
    try {
      const unconfirmedRuns = join(tempRoot, "runs-unconfirmed");
      await mkdir(unconfirmedRuns, { mode: 0o700 });
      let unconfirmedExit = 0;
      let unconfirmedOut = "";
      const unconfirmedRow = await runInner({
        slot,
        runs: unconfirmedRuns,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        autoRecoverMissingGrade: false,
        executeSlot: async () => {
          return makeFakeSlotResult({
            exitCode: 0,
            stopConfirmed: false,
            coverage: "partial",
          });
        },
        runProcess: async (invocation) => {
          const runDir = await createSmevalsRunDir(unconfirmedRuns, slot);
          unconfirmedExit = await runInnerRunner(slot.arm, {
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
              unconfirmedOut += chunk;
            },
          });
          await writeNativeRecords({
            runDir,
            slot,
            prompt: fixture.prompt,
            runnerExitCode: unconfirmedExit,
            outputText: unconfirmedOut,
          });
          return { exitCode: 1, stdout: "", stderr: "unconfirmed stop" };
        },
      });
      expect(unconfirmedOut).toBe("failed\n");
      expect(unconfirmedExit).toBe(1);
      expect(unconfirmedRow.valid).toBe(false);
      expect(unconfirmedRow.invalidationReasons).toContain("stop_unconfirmed");
      expect(unconfirmedRow.invalidationReasons).toContain(
        "accounting_incomplete",
      );
      expect(unconfirmedRow.execution.firstPromptTokens).toEqual({
        status: "observed",
        value: 120,
      });

      const corruptRuns = join(tempRoot, "runs-corrupt-yaml");
      await mkdir(corruptRuns, { mode: 0o700 });
      const corruptRow = await runInner({
        slot,
        runs: corruptRuns,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        autoRecoverMissingGrade: false,
        executeSlot: async () => {
          return makeFakeSlotResult({ stopConfirmed: true });
        },
        runProcess: async (invocation) => {
          const runDir = await createSmevalsRunDir(corruptRuns, slot);
          const runnerExit = await runInnerRunner(slot.arm, {
            argv: [],
            env: {
              ...invocation.env,
              SMEVALS_RUN_DIR: runDir,
              SMEVALS_TASK: slot.task,
              SMEVALS_TASK_FIXTURE: slot.task,
              SMEVALS_MODEL: slot.model,
              SMEVALS_PROMPT: fixture.prompt,
            },
            repoRoot: REPO_ROOT,
            writeStdout: () => {},
          });
          expect(runnerExit).toBe(0);
          await mkdir(join(runDir, "grades", "default"), {
            recursive: true,
            mode: 0o700,
          });
          await writeFile(join(runDir, "run.yaml"), "id: [unterminated\n", {
            mode: 0o600,
          });
          await writeFile(
            join(runDir, "grades", "default", "grade.yaml"),
            "results: [corrupt: yaml:\n",
            { mode: 0o600 },
          );
          return { exitCode: 1, stdout: "", stderr: "crash" };
        },
      });
      expect(corruptRow.valid).toBe(false);
      expect(corruptRow.grade.complete).toBe(false);
      expect(corruptRow.grade.reasonCodes).toContain("missing_grade");
      expect(corruptRow.execution.firstPromptTokens).toEqual({
        status: "observed",
        value: 120,
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("dispatches executeSlot strictly once on concurrent control connections", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-race-")),
    );
    const slot = firstInnerSlot();
    const fixture = await loadFixture(slot.task, REPO_ROOT);
    try {
      const raceRuns = join(tempRoot, "runs-race");
      await mkdir(raceRuns, { mode: 0o700 });
      let raceDispatches = 0;
      await runInner({
        slot,
        runs: raceRuns,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        dockerHost: "unix:///tmp/colima-inner.sock",
        toolPath: "/custom/inner:/usr/bin",
        uvPythonInstallDir: "/Users/example/.local/share/uv/python",
        autoRecoverMissingGrade: false,
        executeSlot: async () => {
          raceDispatches += 1;
          await new Promise((resolveDelay) => {
            setTimeout(resolveDelay, 20);
          });
          return makeFakeSlotResult({ stopConfirmed: true });
        },
        runProcess: async (invocation) => {
          expect(invocation.env.DOCKER_HOST).toBe(
            "unix:///tmp/colima-inner.sock",
          );
          expect(invocation.env.PATH).toBe("/custom/inner:/usr/bin");
          expect(invocation.env.UV_PYTHON_INSTALL_DIR).toBe(
            "/Users/example/.local/share/uv/python",
          );
          const runDir = await createSmevalsRunDir(raceRuns, slot);
          const runnerEnv = {
            ...invocation.env,
            SMEVALS_RUN_DIR: runDir,
            SMEVALS_TASK: slot.task,
            SMEVALS_TASK_FIXTURE: slot.task,
            SMEVALS_MODEL: slot.model,
            SMEVALS_PROMPT: fixture.prompt,
          };
          const exits = await Promise.all([
            runInnerRunner(slot.arm, {
              argv: [],
              env: runnerEnv,
              repoRoot: REPO_ROOT,
              writeStdout: () => {},
            }),
            runInnerRunner(slot.arm, {
              argv: [],
              env: runnerEnv,
              repoRoot: REPO_ROOT,
              writeStdout: () => {},
            }),
          ]);
          expect(exits.sort()).toEqual([0, 2]);
          await writeNativeRecords({
            runDir,
            slot,
            prompt: fixture.prompt,
            runnerExitCode: 0,
            outputText: "completed\n",
          });
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      expect(raceDispatches).toBe(1);

      await expect(
        runInner({
          slot,
          runs: raceRuns,
          campaignId: RUN_ID,
          configId: CONFIG_ID,
          repoRoot: REPO_ROOT,
          uvPythonInstallDir: "relative/invalid/python",
          runProcess: async () => {
            throw new Error("must not run process");
          },
        }),
      ).rejects.toThrow(/UV_PYTHON_INSTALL_DIR/);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("propagates container-removal failure to registered native teardown (R2)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-teardown-r2-")),
    );
    const fakeBinDir = join(tempRoot, "bin");
    const fakeDocker = join(fakeBinDir, "docker");
    const containersFile = join(tempRoot, "grader-containers.txt");
    await mkdir(fakeBinDir, { mode: 0o700 });
    await writeFile(
      fakeDocker,
      [
        `#!${process.execPath}`,
        'process.stderr.write("Error response from daemon: busy\\n");',
        "process.exit(1);",
      ].join("\n"),
      { mode: 0o755 },
    );
    await chmod(fakeDocker, 0o755);
    await writeFile(containersFile, "magpie-grade-deadbeef01234567\n", {
      mode: 0o600,
    });
    let registeredTeardown: (() => Promise<void>) | undefined;
    try {
      await expect(
        runTrackedNativeProcess({
          runner: spawnNativeProcess,
          abortLabel: "Inner smevals run",
          onTeardownRegistered: (teardown) => {
            registeredTeardown = teardown;
          },
          invocation: {
            command: process.execPath,
            argv: ["-e", "process.exit(0);"],
            cwd: tempRoot,
            env: {
              PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
              [GRADER_CONTAINERS_FILE_ENV]: containersFile,
            },
          },
        }),
      ).rejects.toThrow(/container removal/i);
      expect(registeredTeardown).toBeTypeOf("function");
      await expect(registeredTeardown!()).rejects.toThrow(/container removal/i);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("resolves registered teardown cleanly on ENOENT spawn error while keeping cleanup rejections fatal (F2)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-teardown-f2-")),
    );
    const missingBin = join(tempRoot, "definitely-missing-uvx");
    let absentTeardown: (() => Promise<void>) | undefined;
    try {
      await expect(
        runTrackedNativeProcess({
          runner: spawnNativeProcess,
          abortLabel: "Inner smevals run",
          onTeardownRegistered: (teardown) => {
            absentTeardown = teardown;
          },
          invocation: {
            command: missingBin,
            argv: ["--version"],
            cwd: tempRoot,
            env: { PATH: process.env.PATH ?? "" },
          },
        }),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(absentTeardown).toBeTypeOf("function");
      await expect(absentTeardown!()).resolves.toBeUndefined();

      // Absent command paired with real cleanup failure must STILL reject teardown.
      const fakeBinDir = join(tempRoot, "bin");
      const fakeDocker = join(fakeBinDir, "docker");
      const containersFile = join(tempRoot, "grader-containers.txt");
      await mkdir(fakeBinDir, { mode: 0o700 });
      await writeFile(
        fakeDocker,
        [
          `#!${process.execPath}`,
          'process.stderr.write("Error response from daemon: busy\\n");',
          "process.exit(1);",
        ].join("\n"),
        { mode: 0o755 },
      );
      await chmod(fakeDocker, 0o755);
      await writeFile(containersFile, "magpie-grade-abcdef0123456789\n", {
        mode: 0o600,
      });
      let cleanupFailTeardown: (() => Promise<void>) | undefined;
      await expect(
        runTrackedNativeProcess({
          runner: spawnNativeProcess,
          abortLabel: "Inner smevals run",
          onTeardownRegistered: (teardown) => {
            cleanupFailTeardown = teardown;
          },
          invocation: {
            command: missingBin,
            argv: ["--version"],
            cwd: tempRoot,
            env: {
              PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
              [GRADER_CONTAINERS_FILE_ENV]: containersFile,
            },
          },
        }),
      ).rejects.toThrow(/container removal/i);
      expect(cleanupFailTeardown).toBeTypeOf("function");
      await expect(cleanupFailTeardown!()).rejects.toThrow(
        /container removal/i,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("resolves registered teardown cleanly on synchronous E2BIG spawn error while failing closed on unconfirmed resources (I2)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-teardown-i2-")),
    );
    const oversizedValue = "x".repeat(3 * 1024 * 1024);
    let e2bigTeardown: (() => Promise<void>) | undefined;
    try {
      await expect(
        runTrackedNativeProcess({
          runner: spawnNativeProcess,
          abortLabel: "Inner smevals run",
          onTeardownRegistered: (teardown) => {
            e2bigTeardown = teardown;
          },
          invocation: {
            command: process.execPath,
            argv: ["-e", "process.exit(0);"],
            cwd: tempRoot,
            env: {
              PATH: process.env.PATH ?? "",
              OVERSIZED_E2BIG_TEST: oversizedValue,
            },
          },
        }),
      ).rejects.toMatchObject({ code: "E2BIG" });
      expect(e2bigTeardown).toBeTypeOf("function");
      await expect(e2bigTeardown!()).resolves.toBeUndefined();

      // Synchronous E2BIG paired with an unconfirmed recorded container must STILL fail closed.
      const fakeBinDir = join(tempRoot, "bin");
      const fakeDocker = join(fakeBinDir, "docker");
      const containersFile = join(tempRoot, "grader-containers.txt");
      await mkdir(fakeBinDir, { mode: 0o700 });
      await writeFile(
        fakeDocker,
        [
          `#!${process.execPath}`,
          'process.stderr.write("Error response from daemon: busy\\n");',
          "process.exit(1);",
        ].join("\n"),
        { mode: 0o755 },
      );
      await chmod(fakeDocker, 0o755);
      await writeFile(containersFile, "magpie-grade-deadbeef01234567\n", {
        mode: 0o600,
      });
      let cleanupFailTeardown: (() => Promise<void>) | undefined;
      await expect(
        runTrackedNativeProcess({
          runner: spawnNativeProcess,
          abortLabel: "Inner smevals run",
          onTeardownRegistered: (teardown) => {
            cleanupFailTeardown = teardown;
          },
          invocation: {
            command: process.execPath,
            argv: ["-e", "process.exit(0);"],
            cwd: tempRoot,
            env: {
              PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
              [GRADER_CONTAINERS_FILE_ENV]: containersFile,
              OVERSIZED_E2BIG_TEST: oversizedValue,
            },
          },
        }),
      ).rejects.toThrow(/container removal/i);
      expect(cleanupFailTeardown).toBeTypeOf("function");
      await expect(cleanupFailTeardown!()).rejects.toThrow(
        /container removal/i,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

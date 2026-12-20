import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ATTEMPT_SCHEMA } from "../../evidence/schemas.ts";
import type { SupervisorDockerDriver } from "../../supervisor/docker.ts";
import type { OllamaResidencyClient } from "../../supervisor/supervisor.ts";
import { getExpectedImageDigestFromManifest, runOuter } from "../outer.ts";
import {
  CONFIG_ID,
  createFakeTaskDir,
  createOuterTempRoot,
  firstOuterSlot,
  makeFakeOuterSlotResult,
  REPO_ROOT,
  RUN_ID,
  sendControl,
  writeHarborTrialOutputs,
} from "./outerTestHelpers.ts";

const PINNED_MODEL_DIGEST =
  "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0";

const FAKE_OLLAMA: OllamaResidencyClient = {
  listTags: async () => {
    return [
      { name: "inkling-2-mini-128k:latest", digest: PINNED_MODEL_DIGEST },
    ];
  },
  listRunning: async () => {
    return [
      {
        name: "inkling-2-mini-128k:latest",
        digest: PINNED_MODEL_DIGEST,
        contextLength: 131072,
      },
    ];
  },
  warmModel: async () => {},
};

function makeFakeDriver(
  observedImageDigest: string,
  onExec: () => void,
): SupervisorDockerDriver {
  return {
    inspectContainer: async (containerId) => {
      return {
        id: containerId,
        imageDigest: observedImageDigest,
        networkMode: "none",
        user: "",
        privileged: false,
        capDrop: [],
        capAdd: [],
        securityOpt: ["no-new-privileges:true"],
        mounts: [
          {
            source: "/staged/workspace",
            destination: "/opt/m2/workspace",
            readOnly: true,
          },
          {
            source: "/staged/bin",
            destination: "/opt/m2/bin",
            readOnly: true,
          },
        ],
      };
    },
    verifyWorkerCgroup: async () => {},
    execInWorkerCgroup: (execOptions) => {
      onExec();
      execOptions.onStdoutLine('{"type":"session","id":"outer-pin-test"}');
      return {
        exitPromise: Promise.resolve({ exitCode: 0, signal: null }),
      };
    },
    freezeWorkerCgroup: async () => {},
    killWorkerCgroup: async () => {
      return { confirmed: true };
    },
    unfreezeWorkerCgroup: async () => {},
  };
}

describe("outer image digest pinning and docker-compose plugin isolation", () => {
  it("forwards pinned taskImage digest to runSlot and rejects drifted containers", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir, instructionSha256 } = await createFakeTaskDir(
      tempRoot,
      slot.task,
    );
    const pinnedDigest = `sha256:${"a".repeat(64)}`;
    const driftedDigest = `sha256:${"f".repeat(64)}`;
    expect(getExpectedImageDigestFromManifest(undefined)).toBeUndefined();
    expect(getExpectedImageDigestFromManifest(pinnedDigest)).toBe(pinnedDigest);
    expect(
      getExpectedImageDigestFromManifest(
        `magpie-m2-outer-constraints-scheduling@${pinnedDigest}`,
      ),
    ).toBe(pinnedDigest);
    expect(() => {
      return getExpectedImageDigestFromManifest("magpie-m2-outer:latest");
    }).toThrow(/sha256 digest/i);

    try {
      const driftedJobs = join(tempRoot, "jobs-drifted");
      await mkdir(driftedJobs, { mode: 0o700 });
      let driftedExecCalls = 0;
      await expect(
        runOuter({
          slot,
          taskDir,
          jobs: driftedJobs,
          campaignId: RUN_ID,
          configId: CONFIG_ID,
          repoRoot: REPO_ROOT,
          taskImage: pinnedDigest,
          slotOptions: {
            driver: makeFakeDriver(driftedDigest, () => {
              driftedExecCalls += 1;
            }),
            ollamaClient: FAKE_OLLAMA,
            relayListenHost: "127.0.0.1",
            lockPath: join(tempRoot, "drifted.lock"),
            skipBaselineVerify: true,
          },
          runProcess: async (invocation) => {
            const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
            const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
            const base = {
              token,
              arm: slot.arm,
              model: slot.model,
              containerId: "ctr-drifted",
            };
            await sendControl(socketPath, { op: "setup", ...base });
            const runReply = await sendControl(socketPath, {
              op: "run",
              ...base,
              instructionSha256,
              startNs: String(process.hrtime.bigint()),
            });
            expect(runReply.accepted).toBe(false);
            return { exitCode: 1, stdout: "", stderr: "image drift" };
          },
        }),
      ).rejects.toThrow(/did not complete a validated supervisor dispatch/i);
      expect(driftedExecCalls).toBe(0);

      for (const [label, taskImage] of [
        ["bare", pinnedDigest],
        ["ref", `magpie-m2-outer-constraints-scheduling@${pinnedDigest}`],
      ] as const) {
        const matchJobs = join(tempRoot, `jobs-match-${label}`);
        await mkdir(matchJobs, { mode: 0o700 });
        let execCalls = 0;
        const row = await runOuter({
          slot,
          taskDir,
          jobs: matchJobs,
          campaignId: RUN_ID,
          configId: CONFIG_ID,
          repoRoot: REPO_ROOT,
          taskImage,
          slotOptions: {
            driver: makeFakeDriver(pinnedDigest, () => {
              execCalls += 1;
            }),
            ollamaClient: FAKE_OLLAMA,
            relayListenHost: "127.0.0.1",
            lockPath: join(tempRoot, `match-${label}.lock`),
            skipBaselineVerify: true,
          },
          runProcess: async (invocation) => {
            const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
            const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
            const base = {
              token,
              arm: slot.arm,
              model: slot.model,
              containerId: `ctr-match-${label}`,
            };
            await sendControl(socketPath, { op: "setup", ...base });
            const runReply = await sendControl(socketPath, {
              op: "run",
              ...base,
              instructionSha256,
              startNs: String(process.hrtime.bigint()),
            });
            expect(runReply.accepted).toBe(true);
            const jobName =
              invocation.argv[invocation.argv.indexOf("--job-name") + 1] ?? "";
            await writeHarborTrialOutputs({
              jobsDir: matchJobs,
              jobName,
              taskName: slot.task,
              reward: "1",
              pytestSummary: "=== 2 passed in 0.10s ===\n",
            });
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        });
        expect(execCalls).toBe(1);
        expect(ATTEMPT_SCHEMA.safeParse(row).success).toBe(true);
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("links only docker-compose plugin into isolated HOME and forwards UV_PYTHON_INSTALL_DIR", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    try {
      const { taskDir, instructionSha256 } = await createFakeTaskDir(
        tempRoot,
        slot.task,
      );
      const realComposeBin = join(tempRoot, "real-docker-compose");
      await writeFile(realComposeBin, "#!/bin/sh\necho compose\n", {
        mode: 0o755,
      });
      await chmod(realComposeBin, 0o755);
      const symlinkedCompose = join(tempRoot, "docker-compose-symlink");
      await symlink(realComposeBin, symlinkedCompose);

      const jobsWithPlugin = join(tempRoot, "jobs-with-plugin");
      await mkdir(jobsWithPlugin, { mode: 0o700 });
      let observedTarget = "";
      let observedDockerEntries: string[] = [];
      let observedPluginEntries: string[] = [];
      let observedDockerDirMode = 0;
      let observedPluginsDirMode = 0;
      let observedDockerConfig: string | undefined = "unexpected";
      let observedUvPythonDir: string | undefined;
      let hasConfigJson = true;
      await runOuter({
        slot,
        taskDir,
        jobs: jobsWithPlugin,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        dockerComposePluginPath: symlinkedCompose,
        uvPythonInstallDir: "/Users/example/.local/share/uv/python",
        executeSlot: async () => {
          return makeFakeOuterSlotResult();
        },
        runProcess: async (invocation) => {
          const home = invocation.env.HOME ?? "";
          const dockerDir = join(home, ".docker");
          const pluginsDir = join(dockerDir, "cli-plugins");
          observedDockerDirMode = (await lstat(dockerDir)).mode & 0o777;
          observedPluginsDirMode = (await lstat(pluginsDir)).mode & 0o777;
          observedDockerEntries = await readdir(dockerDir);
          observedPluginEntries = await readdir(pluginsDir);
          observedTarget = await readlink(join(pluginsDir, "docker-compose"));
          hasConfigJson = await lstat(join(dockerDir, "config.json"))
            .then(() => {
              return true;
            })
            .catch(() => {
              return false;
            });
          observedDockerConfig = invocation.env.DOCKER_CONFIG;
          observedUvPythonDir = invocation.env.UV_PYTHON_INSTALL_DIR;
          const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
          const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
          const base = {
            token,
            arm: slot.arm,
            model: slot.model,
            containerId: "ctr-plugin",
          };
          await sendControl(socketPath, { op: "setup", ...base });
          await sendControl(socketPath, {
            op: "run",
            ...base,
            instructionSha256,
            startNs: String(process.hrtime.bigint()),
          });
          const jobName =
            invocation.argv[invocation.argv.indexOf("--job-name") + 1] ?? "";
          await writeHarborTrialOutputs({
            jobsDir: jobsWithPlugin,
            jobName,
            taskName: slot.task,
            reward: "1",
            pytestSummary: "=== 2 passed in 0.10s ===\n",
          });
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      expect(observedDockerDirMode).toBe(0o700);
      expect(observedPluginsDirMode).toBe(0o700);
      expect(observedDockerEntries).toEqual(["cli-plugins"]);
      expect(observedPluginEntries).toEqual(["docker-compose"]);
      expect(observedTarget).toBe(realComposeBin);
      expect(hasConfigJson).toBe(false);
      expect(observedDockerConfig).toBeUndefined();
      expect(observedUvPythonDir).toBe("/Users/example/.local/share/uv/python");

      const jobsWithoutPlugin = join(tempRoot, "jobs-without-plugin");
      await mkdir(jobsWithoutPlugin, { mode: 0o700 });
      let hasDockerDirWhenOmitted = true;
      let uvPythonWhenOmitted: string | undefined = "unexpected";
      await runOuter({
        slot,
        taskDir,
        jobs: jobsWithoutPlugin,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        executeSlot: async () => {
          return makeFakeOuterSlotResult();
        },
        runProcess: async (invocation) => {
          const home = invocation.env.HOME ?? "";
          hasDockerDirWhenOmitted = await lstat(join(home, ".docker"))
            .then(() => {
              return true;
            })
            .catch(() => {
              return false;
            });
          uvPythonWhenOmitted = invocation.env.UV_PYTHON_INSTALL_DIR;
          const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
          const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
          const base = {
            token,
            arm: slot.arm,
            model: slot.model,
            containerId: "ctr-no-plugin",
          };
          await sendControl(socketPath, { op: "setup", ...base });
          await sendControl(socketPath, {
            op: "run",
            ...base,
            instructionSha256,
            startNs: String(process.hrtime.bigint()),
          });
          const jobName =
            invocation.argv[invocation.argv.indexOf("--job-name") + 1] ?? "";
          await writeHarborTrialOutputs({
            jobsDir: jobsWithoutPlugin,
            jobName,
            taskName: slot.task,
            reward: "1",
            pytestSummary: "=== 2 passed in 0.10s ===\n",
          });
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      expect(hasDockerDirWhenOmitted).toBe(false);
      expect(uvPythonWhenOmitted).toBeUndefined();

      const jobsInvalid = join(tempRoot, "jobs-invalid-opts");
      await mkdir(jobsInvalid, { mode: 0o700 });
      await expect(
        runOuter({
          slot,
          taskDir,
          jobs: jobsInvalid,
          repoRoot: REPO_ROOT,
          dockerComposePluginPath: join(tempRoot, "missing-compose"),
          runProcess: async () => {
            throw new Error("must not run process");
          },
        }),
      ).rejects.toThrow(/dockerComposePluginPath/);
      await expect(
        runOuter({
          slot,
          taskDir,
          jobs: jobsInvalid,
          repoRoot: REPO_ROOT,
          uvPythonInstallDir: "relative/uv/python",
          runProcess: async () => {
            throw new Error("must not run process");
          },
        }),
      ).rejects.toThrow(/UV_PYTHON_INSTALL_DIR/);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

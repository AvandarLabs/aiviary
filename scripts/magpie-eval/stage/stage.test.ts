import { execFileSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildSterileArmEnv } from "../barePi/barePi.ts";
import { sha256Hex } from "../baseline/baseline.ts";
import { resolveSiblingRuntimeDir } from "../campaign/recovery.ts";
import { readEvidence } from "../evidence/evidence.ts";
import { CAMPAIGN_SCHEMA } from "../evidence/schemas.ts";
import { hashDirectoryTree } from "../fixtures/fixtures.ts";
import { createMeter } from "../meter/meter.ts";
import {
  buildSchedule,
  OUTER_TASK_IDS,
  OUTER_TASKS,
} from "../schedule/schedule.ts";
import {
  resolveDockerMountTempRoot,
  resolveUvPythonInstallDir,
} from "../supervisor/docker.ts";
import * as l1ControlsModule from "./l1Controls.ts";
import {
  assertContainerIsolationProbeResult,
  assertMinimalRuntimeWorkspaceInventory,
  assertObservedWrapperEnvMatches,
  buildContainerIsolationProbeScript,
  buildOuterL1ComposeOverrideYaml,
  buildRequiredL1IsolationProfiles,
  resolveScoredOuterHarborHostMounts,
  runLiveIsolationAndEnvControls,
} from "./l1Controls.ts";
import {
  buildForcedTimeoutOuterOptions,
  buildOfflineStageUvEnv,
  buildOuterControlPrepCommands,
  buildOuterControlVerifierExecArgs,
  classifyForcedTimeoutControl,
  classifyVerifierControl,
  computeLateWriteDelta,
  createForcedTimeoutClock,
  extractVerifiedWorkspaceArchive,
  formatL1RecoveryRecordLocation,
  LATE_WRITE_FILE,
  loadStageManifest,
  parseDockerImageInspectJson,
  parseOllamaApiVersionJson,
  parseOllamaVersionOutput,
  REQUIRED_VERIFIER_WHEELS,
  STAGE_MANIFEST_RESOLVED_SCHEMA,
  stageInputs,
} from "./stage.ts";
import type {
  DockerStageInspector,
  StagedTaskVerifier,
  StageL1SuiteControls,
  StageManifest,
  VerifierControlRunner,
} from "./stage.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const VERIFY_TASK_PY = join(
  REPO_ROOT,
  "evals",
  "magpie",
  "outer",
  "verify_task.py",
);
const REPLAY_PY = join(REPO_ROOT, "evals", "magpie", "outer", "replay.py");
const PREPARE_SH = join(REPO_ROOT, "evals", "magpie", "runtime", "prepare.sh");
const CHECKED_IN_STAGE_MANIFEST = join(
  REPO_ROOT,
  "evals",
  "magpie",
  "runtime",
  "stage.v1.json",
);
const orderedIds = [...OUTER_TASK_IDS];

type SyntheticStageFixture = {
  root: string;
  inputsDir: string;
  outDir: string;
  manifestPath: string;
  manifest: StageManifest;
  dockerInspector: DockerStageInspector;
  taskVerifier: StagedTaskVerifier;
  controlRunner: VerifierControlRunner;
  suiteControls: StageL1SuiteControls;
  ollamaVersions: { server: string; client: string };
};

/** Builds a complete, verified synthetic offline staging directory for tests. */
async function _createSyntheticStage(
  prefix: string,
): Promise<SyntheticStageFixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const inputsDir = join(root, "inputs");
  const outDir = join(root, "campaign");
  await mkdir(join(inputsDir, "tasks"), { recursive: true, mode: 0o700 });
  await mkdir(join(inputsDir, "images"), { recursive: true, mode: 0o700 });
  await mkdir(join(inputsDir, "runtime", "bin"), {
    recursive: true,
    mode: 0o755,
  });
  await mkdir(join(inputsDir, "runtime", "workspace"), {
    recursive: true,
    mode: 0o755,
  });
  await mkdir(join(inputsDir, "verifier", "apt"), {
    recursive: true,
    mode: 0o755,
  });
  await mkdir(join(inputsDir, "verifier", "uv-installer"), {
    recursive: true,
    mode: 0o755,
  });
  await mkdir(join(inputsDir, "verifier", "python"), {
    recursive: true,
    mode: 0o755,
  });
  await mkdir(join(inputsDir, "verifier", "wheels"), {
    recursive: true,
    mode: 0o755,
  });
  await mkdir(join(inputsDir, "uv-tools"), { recursive: true, mode: 0o755 });

  // Runtime node + workspace archive (with pnpm-style symlink inside workspace/node_modules).
  const nodeBin = join(inputsDir, "runtime", "bin", "node");
  await writeFile(nodeBin, "#!/bin/sh\necho v26.15.0\n", { mode: 0o755 });
  const runtimeMarker = join(inputsDir, "runtime", "workspace", "package.json");
  await writeFile(runtimeMarker, '{"name":"aiviary-staged"}\n', {
    mode: 0o644,
  });
  await mkdir(
    join(inputsDir, "runtime", "workspace", "node_modules", ".pnpm"),
    {
      recursive: true,
      mode: 0o755,
    },
  );
  await symlink(
    ".pnpm",
    join(inputsDir, "runtime", "workspace", "node_modules", "linked-dep"),
  );
  const workspaceArchive = join(inputsDir, "runtime", "workspace.tar.gz");
  await writeFile(workspaceArchive, "deterministic-workspace-tar-gz\n", {
    mode: 0o644,
  });

  // Verifier offline dependencies: apt curl + Packages metadata, uv 0.9.5, Python 3.13, wheels.
  const aptDeb = join(inputsDir, "verifier", "apt", "curl_8.5.0_arm64.deb");
  await writeFile(aptDeb, "synthetic-curl-deb\n", { mode: 0o644 });
  const aptPackages = join(inputsDir, "verifier", "apt", "Packages");
  await writeFile(aptPackages, "Package: curl\nVersion: 8.5.0\n", {
    mode: 0o644,
  });
  const uvInstallSh = join(inputsDir, "verifier", "uv-installer", "install.sh");
  await writeFile(uvInstallSh, "#!/bin/sh\necho uv 0.9.5\n", { mode: 0o755 });
  const uvDist = join(
    inputsDir,
    "verifier",
    "uv-installer",
    "uv-aarch64-unknown-linux-gnu.tar.gz",
  );
  await writeFile(uvDist, "synthetic-uv-0.9.5-tarball\n", { mode: 0o644 });
  await writeFile(
    join(inputsDir, "verifier", "replay-manifest.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        urls: {
          "https://astral.sh/uv/0.9.5/install.sh": {
            path: "/run/m2/verifier-replay/uv-installer/install.sh",
            sha256: sha256Hex(await readFile(uvInstallSh)),
          },
          "https://github.com/astral-sh/uv/releases/download/0.9.5/uv-aarch64-unknown-linux-gnu.tar.gz":
            {
              path: "/run/m2/verifier-replay/uv-installer/uv-aarch64-unknown-linux-gnu.tar.gz",
              sha256: sha256Hex(await readFile(uvDist)),
            },
        },
      },
      undefined,
      2,
    )}\n`,
    { mode: 0o644 },
  );
  const pyDist = join(inputsDir, "verifier", "python", "python-3.13.tar.gz");
  await writeFile(pyDist, "synthetic-python-3.13\n", { mode: 0o644 });

  const wheelsRecord: Record<
    string,
    { version: string; file: string; sha256: string }
  > = {};
  for (const wheel of REQUIRED_VERIFIER_WHEELS) {
    const fileName = `${wheel.name.replace(/-/g, "_")}-${wheel.version}-py3-none-any.whl`;
    const filePath = join(inputsDir, "verifier", "wheels", fileName);
    const content = `wheel:${wheel.name}==${wheel.version}\n`;
    await writeFile(filePath, content, { mode: 0o644 });
    wheelsRecord[wheel.name] = {
      version: wheel.version,
      file: `verifier/wheels/${fileName}`,
      sha256: sha256Hex(content),
    };
  }

  // UV tools offline cache markers.
  const smevalsCache = join(inputsDir, "uv-tools", "smevals-0.2.0.whl");
  const harborCache = join(inputsDir, "uv-tools", "harbor-0.30.0.whl");
  await writeFile(smevalsCache, "smevals-0.2.0\n", { mode: 0o644 });
  await writeFile(harborCache, "harbor-0.30.0\n", { mode: 0o644 });

  // Inner and supervisor image archives.
  const innerTar = join(inputsDir, "images", "inner.tar");
  const supervisorTar = join(inputsDir, "images", "supervisor.tar");
  await writeFile(innerTar, "inner-image-tar\n", { mode: 0o644 });
  await writeFile(supervisorTar, "supervisor-image-tar\n", { mode: 0o644 });

  const innerDigest = `sha256:${"1".repeat(64)}`;
  const supervisorDigest = `sha256:${"2".repeat(64)}`;
  const platformDigest = `sha256:${"3".repeat(64)}`;

  const imageMap = new Map<
    string,
    { imageId: string; digest: string; platform: string; layers: string[] }
  >([
    [
      innerDigest,
      {
        imageId: innerDigest,
        digest: innerDigest,
        platform: "linux/arm64",
        layers: [`sha256:${"a".repeat(64)}`],
      },
    ],
    [
      supervisorDigest,
      {
        imageId: supervisorDigest,
        digest: supervisorDigest,
        platform: "linux/arm64",
        layers: [`sha256:${"b".repeat(64)}`],
      },
    ],
  ]);

  const tasksManifest: Record<string, unknown> = {};
  const expectedTaskHashes = new Map<
    string,
    {
      harborDigest: string;
      instructionSha256: string;
      environmentTreeSha256: string;
      testsTreeSha256: string;
      testShSha256: string;
    }
  >();

  for (let index = 0; index < OUTER_TASKS.length; index += 1) {
    const entry = OUTER_TASKS[index];
    if (entry === undefined) {
      continue;
    }
    const taskDir = join(inputsDir, "tasks", entry.id);
    await mkdir(join(taskDir, "environment"), { recursive: true, mode: 0o755 });
    await mkdir(join(taskDir, "tests"), { recursive: true, mode: 0o755 });
    const instrText = `Instruction for ${entry.id}\n`;
    const dockerfileText = "FROM debian:bookworm-slim\nWORKDIR /app\n";
    const testShText = "#!/bin/sh\npytest /tests\n";
    const testPyText = "def test_ok():\n    assert True\n";
    await writeFile(join(taskDir, "instruction.md"), instrText, {
      mode: 0o644,
    });
    await writeFile(
      join(taskDir, "environment", "Dockerfile"),
      dockerfileText,
      { mode: 0o644 },
    );
    await writeFile(join(taskDir, "tests", "test.sh"), testShText, {
      mode: 0o755,
    });
    await writeFile(join(taskDir, "tests", "test_outputs.py"), testPyText, {
      mode: 0o644,
    });
    const envTree = await hashDirectoryTree(join(taskDir, "environment"));
    const testsTree = await hashDirectoryTree(join(taskDir, "tests"));
    const tarPath = join(inputsDir, "images", `${entry.id}.tar`);
    await writeFile(tarPath, `image-tar-${entry.id}\n`, { mode: 0o644 });
    const imgDigest = `sha256:${String(index + 4).repeat(64)}`;
    const layerDigest = `sha256:${String(index + 7).repeat(64)}`;
    imageMap.set(imgDigest, {
      imageId: imgDigest,
      digest: imgDigest,
      platform: "linux/arm64",
      layers: [layerDigest],
    });
    const instructionSha256 = sha256Hex(instrText);
    const testShSha256 = sha256Hex(testShText);
    expectedTaskHashes.set(entry.id, {
      harborDigest: entry.digest,
      instructionSha256,
      environmentTreeSha256: envTree.treeHash,
      testsTreeSha256: testsTree.treeHash,
      testShSha256,
    });
    tasksManifest[entry.id] = {
      id: entry.id,
      harborRef: entry.harborRef,
      harborDigest: entry.digest,
      upstreamRevision: "1".repeat(40),
      instructionSha256,
      environmentTreeSha256: envTree.treeHash,
      testsTreeSha256: testsTree.treeHash,
      testShSha256,
      image: {
        imageId: imgDigest,
        platformDigest: imgDigest,
        archivePath: `images/${entry.id}.tar`,
        archiveSha256: sha256Hex(await readFile(tarPath)),
        layers: [layerDigest],
      },
    };
  }

  const manifest: StageManifest = {
    schemaVersion: 1,
    status: "resolved",
    platform: "linux/arm64",
    platformDigest,
    dockerContext: "colima",
    nodeVersion: "26.15.0",
    pnpmVersion: "10.30.3",
    uvTools: {
      smevals: {
        version: "0.2.0",
        file: "uv-tools/smevals-0.2.0.whl",
        sha256: sha256Hex(await readFile(smevalsCache)),
      },
      harbor: {
        version: "0.30.0",
        file: "uv-tools/harbor-0.30.0.whl",
        sha256: sha256Hex(await readFile(harborCache)),
      },
    },
    runtime: {
      nodeBinaryPath: "runtime/bin/node",
      nodeBinarySha256: sha256Hex(await readFile(nodeBin)),
      workspaceArchivePath: "runtime/workspace.tar.gz",
      workspaceArchiveSha256: sha256Hex(await readFile(workspaceArchive)),
      innerImage: {
        imageId: innerDigest,
        platformDigest: innerDigest,
        archivePath: "images/inner.tar",
        archiveSha256: sha256Hex(await readFile(innerTar)),
        layers: [`sha256:${"a".repeat(64)}`],
      },
      supervisorImage: {
        imageId: supervisorDigest,
        platformDigest: supervisorDigest,
        archivePath: "images/supervisor.tar",
        archiveSha256: sha256Hex(await readFile(supervisorTar)),
        layers: [`sha256:${"b".repeat(64)}`],
      },
    },
    verifierDeps: {
      uvVersion: "0.9.5",
      pythonVersion: "3.13",
      aptCurl: {
        file: "verifier/apt/curl_8.5.0_arm64.deb",
        sha256: sha256Hex(await readFile(aptDeb)),
      },
      aptPackagesIndex: {
        file: "verifier/apt/Packages",
        sha256: sha256Hex(await readFile(aptPackages)),
      },
      uvInstaller: {
        url: "https://astral.sh/uv/0.9.5/install.sh",
        file: "verifier/uv-installer/install.sh",
        sha256: sha256Hex(await readFile(uvInstallSh)),
      },
      uvDistribution: {
        url: "https://github.com/astral-sh/uv/releases/download/0.9.5/uv-aarch64-unknown-linux-gnu.tar.gz",
        file: "verifier/uv-installer/uv-aarch64-unknown-linux-gnu.tar.gz",
        sha256: sha256Hex(await readFile(uvDist)),
      },
      pythonArchive: {
        file: "verifier/python/python-3.13.tar.gz",
        sha256: sha256Hex(await readFile(pyDist)),
      },
      wheels: wheelsRecord as StageManifest["verifierDeps"]["wheels"],
    },
    tasks: tasksManifest as StageManifest["tasks"],
    reproductionCommands: {
      prepare: "./evals/magpie/runtime/prepare.sh --inputs $INPUTS",
      stage: "pnpm magpie-eval stage --inputs $INPUTS --out $CAMPAIGN",
    },
  };

  const manifestPath = join(inputsDir, "stage.v1.json");
  await writeFile(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`, {
    mode: 0o644,
  });

  const dockerInspector: DockerStageInspector = {
    getHostInfo: async () => {
      return {
        platform: "linux/arm64",
        dockerVersion: "29.5.2",
        composeAvailable: true,
        context: "colima",
      };
    },
    inspectImage: async (imageRef) => {
      const found = imageMap.get(imageRef);
      if (found === undefined) {
        throw new Error(`Missing staged image ${imageRef}`);
      }
      return found;
    },
  };

  const taskVerifier: StagedTaskVerifier = async (taskDir, taskId) => {
    const instrBytes = await readFile(join(taskDir, "instruction.md"));
    const testShBytes = await readFile(join(taskDir, "tests", "test.sh"));
    const envTree = await hashDirectoryTree(join(taskDir, "environment"));
    const testsTree = await hashDirectoryTree(join(taskDir, "tests"));
    const pinned = expectedTaskHashes.get(taskId);
    return {
      harborDigest: pinned?.harborDigest ?? `sha256:${"0".repeat(64)}`,
      instructionSha256: sha256Hex(instrBytes),
      environmentTreeSha256: envTree.treeHash,
      testsTreeSha256: testsTree.treeHash,
      testShSha256: sha256Hex(testShBytes),
    };
  };

  const controlRunner: VerifierControlRunner = async (options) => {
    const beforeHash = sha256Hex(
      await readFile(join(options.taskDir, "tests", "test.sh")),
    );
    const afterHash = sha256Hex(
      await readFile(join(options.taskDir, "tests", "test.sh")),
    );
    if (options.mode === "negative") {
      return {
        bootstrapOk: true,
        collected: 3,
        passed: 0,
        failed: 3,
        reward: 0,
        testShBeforeSha256: beforeHash,
        testShAfterSha256: afterHash,
      };
    }
    return {
      bootstrapOk: true,
      collected: 3,
      passed: 3,
      failed: 0,
      reward: 1,
      testShBeforeSha256: beforeHash,
      testShAfterSha256: afterHash,
    };
  };

  const suiteControls: StageL1SuiteControls = {
    runInnerControls: async () => {
      return { ok: true };
    },
    runHarborAdapterTests: async () => {
      return { ok: true };
    },
    runIsolationAndEnvControls: async () => {
      return { ok: true };
    },
    runForcedTimeoutControl: async () => {
      return { ok: true };
    },
  };

  return {
    root,
    inputsDir,
    outDir,
    manifestPath,
    manifest,
    dockerInspector,
    taskVerifier,
    controlRunner,
    suiteControls,
    ollamaVersions: { server: "0.41.2", client: "0.41.5" },
  };
}

describe("stage offline runtime and verifier replay", () => {
  it("requires the pinned platform and actual offline tests", async () => {
    const fx = await _createSyntheticStage("magpie-stage-main-");
    try {
      // 1. Happy path against complete synthetic offline inputs + observed Ollama versions,
      // including valid verifier/replay-manifest.json and forwarded toolPath/dockerHost.
      let seenControlCtx: { toolPath?: string; dockerHost?: string } = {};
      const campaign = await stageInputs({
        inputs: fx.inputsDir,
        out: fx.outDir,
        manifestPath: fx.manifestPath,
        repoRoot: REPO_ROOT,
        toolPath: "/custom/tools:/usr/bin",
        dockerHost: "unix:///tmp/colima-stage.sock",
        dockerInspector: fx.dockerInspector,
        taskVerifier: fx.taskVerifier,
        controlRunner: fx.controlRunner,
        suiteControls: {
          ...fx.suiteControls,
          runForcedTimeoutControl: async (ctx) => {
            seenControlCtx = ctx;
            return { ok: true };
          },
        },
        ollamaVersions: fx.ollamaVersions,
      });
      expect(seenControlCtx).toEqual({
        toolPath: "/custom/tools:/usr/bin",
        dockerHost: "unix:///tmp/colima-stage.sock",
      });
      expect(CAMPAIGN_SCHEMA.safeParse(campaign).success).toBe(true);
      expect(campaign.gates.L1).toBe("passed");
      expect(campaign.versions.ollamaServer).toBe("0.41.2");
      expect(campaign.versions.ollamaClient).toBe("0.41.5");
      const acceptedTasks = Object.keys(campaign.digests.outerImages);
      expect(acceptedTasks).toEqual(orderedIds);
      const persisted = await readEvidence(fx.outDir);
      expect(persisted.campaign.runId).toBe(campaign.runId);

      // 1b. Failing L1 suite controls (inner, Harbor unittest, isolation/env, forced-timeout) block L1 pass.
      for (const failingControl of [
        "runInnerControls",
        "runHarborAdapterTests",
        "runIsolationAndEnvControls",
        "runForcedTimeoutControl",
      ] as const) {
        const failedOut = join(fx.root, `out-fail-${failingControl}`);
        await expect(
          stageInputs({
            inputs: fx.inputsDir,
            out: failedOut,
            manifestPath: fx.manifestPath,
            repoRoot: REPO_ROOT,
            dockerInspector: fx.dockerInspector,
            taskVerifier: fx.taskVerifier,
            controlRunner: fx.controlRunner,
            ollamaVersions: fx.ollamaVersions,
            suiteControls: {
              ...fx.suiteControls,
              [failingControl]: async () => {
                return { ok: false, reason: "staging_failed" };
              },
            },
          }),
        ).rejects.toThrow();
        await expect(lstat(join(failedOut, "campaign.json"))).rejects.toThrow();
      }

      // 2. Reject a fourth task directory under $inputs/tasks.
      const extraTaskDir = join(fx.inputsDir, "tasks", "unexpected-fourth");
      await mkdir(extraTaskDir, { mode: 0o755 });
      await expect(
        stageInputs({
          inputs: fx.inputsDir,
          out: join(fx.root, "out-fourth"),
          manifestPath: fx.manifestPath,
          repoRoot: REPO_ROOT,
          dockerInspector: fx.dockerInspector,
          taskVerifier: fx.taskVerifier,
          controlRunner: fx.controlRunner,
          suiteControls: fx.suiteControls,
          ollamaVersions: fx.ollamaVersions,
        }),
      ).rejects.toThrow();
      await rm(extraTaskDir, { recursive: true, force: true });

      // 3. Reject incomplete digest from task verifier.
      await expect(
        stageInputs({
          inputs: fx.inputsDir,
          out: join(fx.root, "out-digest"),
          manifestPath: fx.manifestPath,
          repoRoot: REPO_ROOT,
          dockerInspector: fx.dockerInspector,
          taskVerifier: async (dir, id) => {
            const base = await fx.taskVerifier(dir, id);
            return { ...base, harborDigest: "sha256:1234" };
          },
          controlRunner: fx.controlRunner,
          suiteControls: fx.suiteControls,
          ollamaVersions: fx.ollamaVersions,
        }),
      ).rejects.toThrow();

      // 4. Reject modified instruction.md or tests/test.sh.
      const instrPath = join(
        fx.inputsDir,
        "tasks",
        "constraints-scheduling",
        "instruction.md",
      );
      const origInstr = await readFile(instrPath, "utf8");
      await writeFile(instrPath, `${origInstr}tampered\n`, { mode: 0o644 });
      await expect(
        stageInputs({
          inputs: fx.inputsDir,
          out: join(fx.root, "out-instr"),
          manifestPath: fx.manifestPath,
          repoRoot: REPO_ROOT,
          dockerInspector: fx.dockerInspector,
          taskVerifier: fx.taskVerifier,
          controlRunner: fx.controlRunner,
          suiteControls: fx.suiteControls,
          ollamaVersions: fx.ollamaVersions,
        }),
      ).rejects.toThrow();
      await writeFile(instrPath, origInstr, { mode: 0o644 });

      // 5. Reject stale image digest.
      await expect(
        stageInputs({
          inputs: fx.inputsDir,
          out: join(fx.root, "out-stale"),
          manifestPath: fx.manifestPath,
          repoRoot: REPO_ROOT,
          dockerInspector: {
            ...fx.dockerInspector,
            inspectImage: async (ref) => {
              const info = await fx.dockerInspector.inspectImage(ref);
              return { ...info, digest: `sha256:${"f".repeat(64)}` };
            },
          },
          taskVerifier: fx.taskVerifier,
          controlRunner: fx.controlRunner,
          suiteControls: fx.suiteControls,
          ollamaVersions: fx.ollamaVersions,
        }),
      ).rejects.toThrow();

      // 6. Reject unexpected platform (linux/amd64 when manifest pins linux/arm64).
      await expect(
        stageInputs({
          inputs: fx.inputsDir,
          out: join(fx.root, "out-platform"),
          manifestPath: fx.manifestPath,
          repoRoot: REPO_ROOT,
          dockerInspector: {
            ...fx.dockerInspector,
            getHostInfo: async () => {
              return {
                platform: "linux/amd64",
                dockerVersion: "29.5.2",
                composeAvailable: true,
                context: "colima",
              };
            },
          },
          taskVerifier: fx.taskVerifier,
          controlRunner: fx.controlRunner,
          suiteControls: fx.suiteControls,
          ollamaVersions: fx.ollamaVersions,
        }),
      ).rejects.toThrow();

      // 7. Reject absent pinned wheel (pyarrow).
      const pyarrowPath = join(
        fx.inputsDir,
        fx.manifest.verifierDeps.wheels.pyarrow.file,
      );
      const pyarrowBytes = await readFile(pyarrowPath);
      await unlink(pyarrowPath);
      await expect(
        stageInputs({
          inputs: fx.inputsDir,
          out: join(fx.root, "out-wheel"),
          manifestPath: fx.manifestPath,
          repoRoot: REPO_ROOT,
          dockerInspector: fx.dockerInspector,
          taskVerifier: fx.taskVerifier,
          controlRunner: fx.controlRunner,
          suiteControls: fx.suiteControls,
          ollamaVersions: fx.ollamaVersions,
        }),
      ).rejects.toThrow();
      await writeFile(pyarrowPath, pyarrowBytes, { mode: 0o644 });

      // 8. Reject bootstrap exit with zero reward but zero collected tests as infra failure.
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

      await expect(
        stageInputs({
          inputs: fx.inputsDir,
          out: join(fx.root, "out-zero-collect"),
          manifestPath: fx.manifestPath,
          repoRoot: REPO_ROOT,
          dockerInspector: fx.dockerInspector,
          taskVerifier: fx.taskVerifier,
          suiteControls: fx.suiteControls,
          ollamaVersions: fx.ollamaVersions,
          controlRunner: async (opts) => {
            const base = await fx.controlRunner(opts);
            if (opts.mode === "negative") {
              return { ...base, collected: 0, passed: 0, failed: 0, reward: 0 };
            }
            return base;
          },
        }),
      ).rejects.toThrow();
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  });

  it("verifies replay.py fetch shim rejects uncached URLs and serves exact verified bytes", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-replay-test-")),
    );
    try {
      const cachedFile = join(tempRoot, "install.sh");
      const content = "#!/bin/sh\necho uv 0.9.5\n";
      await writeFile(cachedFile, content, { mode: 0o644 });
      const manifestPath = join(tempRoot, "replay.json");
      await writeFile(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          urls: {
            "https://astral.sh/uv/0.9.5/install.sh": {
              path: cachedFile,
              sha256: sha256Hex(content),
            },
          },
        }),
        { mode: 0o600 },
      );

      // 1. Pinned URL + uv install.sh flags (--proto =https, --tlsv1.2, --retry 3) returns exact cached bytes.
      const fetched = execFileSync(
        "python3",
        [
          "-B",
          REPLAY_PY,
          "curl-shim",
          "--manifest",
          manifestPath,
          "--",
          "--proto",
          "=https",
          "--tlsv1.2",
          "--retry",
          "3",
          "-LsSf",
          "https://astral.sh/uv/0.9.5/install.sh",
        ],
        { encoding: "utf8" },
      );
      expect(fetched).toBe(content);

      // 2. Uncached URL is rejected with nonzero exit status.
      let uncachedStatus = 0;
      try {
        execFileSync(
          "python3",
          [
            "-B",
            REPLAY_PY,
            "curl-shim",
            "--manifest",
            manifestPath,
            "--",
            "-LsSf",
            "https://evil.example/unpinned.sh",
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (error: unknown) {
        uncachedStatus = (error as { status?: number }).status ?? -1;
      }
      expect(uncachedStatus).not.toBe(0);

      // 3. Tampered cached file fails SHA-256 verification (never fakes success).
      await writeFile(cachedFile, "#!/bin/sh\necho tampered\n", {
        mode: 0o644,
      });
      let tamperedStatus = 0;
      try {
        execFileSync(
          "python3",
          [
            "-B",
            REPLAY_PY,
            "curl-shim",
            "--manifest",
            manifestPath,
            "--",
            "-LsSf",
            "https://astral.sh/uv/0.9.5/install.sh",
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (error: unknown) {
        tamperedStatus = (error as { status?: number }).status ?? -1;
      }
      expect(tamperedStatus).not.toBe(0);

      // 4. stage-bundle refuses before stop_confirmed and succeeds with UV_OFFLINE=1 after stop.
      const srcBundle = join(tempRoot, "bundle-src");
      await mkdir(join(srcBundle, "wheels"), { recursive: true });
      await mkdir(join(srcBundle, "python"), { recursive: true });
      let unconfirmedStatus = 0;
      try {
        execFileSync(
          "python3",
          [
            "-B",
            REPLAY_PY,
            "stage-bundle",
            "--source",
            srcBundle,
            "--dest",
            join(tempRoot, "bundle-denied"),
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (error: unknown) {
        unconfirmedStatus = (error as { status?: number }).status ?? -1;
      }
      expect(unconfirmedStatus).not.toBe(0);
      const stagedEnvJson = execFileSync(
        "python3",
        [
          "-B",
          REPLAY_PY,
          "stage-bundle",
          "--stop-confirmed",
          "--source",
          srcBundle,
          "--dest",
          join(tempRoot, "bundle-ok"),
        ],
        { encoding: "utf8" },
      );
      expect(JSON.parse(stagedEnvJson)).toMatchObject({
        UV_OFFLINE: "1",
        UV_NO_INDEX: "1",
        UV_NO_CONFIG: "1",
        UV_PYTHON_DOWNLOADS: "never",
        UV_FIND_LINKS: join(tempRoot, "bundle-ok", "wheels"),
        UV_CACHE_DIR: join(tempRoot, "bundle-ok", "uv-cache"),
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("verifies verify_task.py uses Packager.compute_content_hash with single sha256 prefix", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-verify-task-")),
    );
    try {
      const taskDir = join(tempRoot, "sample-task");
      await mkdir(join(taskDir, "environment"), { recursive: true });
      await mkdir(join(taskDir, "tests"), { recursive: true });
      await writeFile(join(taskDir, "instruction.md"), "Do task.\n");
      await writeFile(
        join(taskDir, "environment", "Dockerfile"),
        "FROM scratch\n",
      );
      await writeFile(join(taskDir, "tests", "test.sh"), "#!/bin/sh\nexit 0\n");
      const out = execFileSync(
        "uv",
        [
          "run",
          "--offline",
          "--no-project",
          "--with",
          "harbor==0.30.0",
          "python",
          "-B",
          VERIFY_TASK_PY,
          "--task-dir",
          taskDir,
          "--json",
        ],
        { encoding: "utf8" },
      );
      const parsed = JSON.parse(out) as {
        harborDigest: string;
        instructionSha256: string;
        environmentTreeSha256: string;
        testsTreeSha256: string;
        testShSha256: string;
      };
      expect(parsed.harborDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(parsed.harborDigest.startsWith("sha256:sha256:")).toBe(false);
      expect(parsed.instructionSha256).toBe(sha256Hex("Do task.\n"));
      expect(parsed.testShSha256).toBe(sha256Hex("#!/bin/sh\nexit 0\n"));
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("validates checked-in stage.v1.json, fails closed on unresolved and symlink manifests, and validates prepare.sh", async () => {
    const checkedIn = await loadStageManifest(CHECKED_IN_STAGE_MANIFEST);
    expect(checkedIn.status).toBe("resolved");
    const parsedResolved = STAGE_MANIFEST_RESOLVED_SCHEMA.safeParse(checkedIn);
    expect(
      parsedResolved.success,
      parsedResolved.success ? "" : JSON.stringify(parsedResolved.error.issues),
    ).toBe(true);

    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-stage-unresolved-")),
    );
    try {
      // Symlinked stage.v1.json must be rejected by loadStageManifest before realpath.
      const linkedManifest = join(tempRoot, "linked-stage.v1.json");
      await symlink(CHECKED_IN_STAGE_MANIFEST, linkedManifest);
      await expect(loadStageManifest(linkedManifest)).rejects.toThrow(
        /symlink/i,
      );

      // Synthetic unresolved stage.v1.json must fail closed before staging.
      const unresolvedManifest = join(tempRoot, "unresolved-stage.v1.json");
      await writeFile(
        unresolvedManifest,
        JSON.stringify({ schemaVersion: 1, status: "unresolved" }, null, 2),
        { mode: 0o600 },
      );
      const inputsDir = join(tempRoot, "inputs");
      const outDir = join(tempRoot, "out");
      await mkdir(inputsDir, { mode: 0o700 });
      await expect(
        stageInputs({
          inputs: inputsDir,
          out: outDir,
          manifestPath: unresolvedManifest,
          repoRoot: REPO_ROOT,
        }),
      ).rejects.toThrow(/unresolved/i);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }

    const prepStat = await lstat(PREPARE_SH);
    expect(prepStat.isFile()).toBe(true);
    expect((prepStat.mode & 0o111) !== 0).toBe(true);
    execFileSync("bash", ["-n", PREPARE_SH], { stdio: "pipe" });
    const prepText = await readFile(PREPARE_SH, "utf8");
    expect(prepText).toContain("is-inside-work-tree");
    expect(prepText).toContain("docker save");
    expect(prepText).toContain("dpkg-scanpackages");
    expect(prepText).toContain('NODE_VERSION="26.15.0"');
    expect(prepText).toContain("node-v${NODE_VERSION}-linux");
    expect(prepText).toContain("workspace.tar.gz");
    expect(prepText).toContain("--download-only");
    expect(prepText).toContain("uv python install");
    expect(prepText).toContain("uv-smevals");
    expect(prepText).toContain("uv-harbor");
    expect(prepText).toContain("environments-v*");
    expect(prepText).toContain("uv cache prune");
    expect(prepText).toContain("pnpm@${PNPM_VERSION}");
    expect(prepText).not.toContain("corepack");
    expect(prepText).not.toContain("/run/m2/verifier-replay/verifier/");
    expect(prepText).not.toContain('UV_CACHE_ROOT="$(uv cache dir)"');
    expect(prepText).toContain('"platformDigest": raw["Id"]');
    expect(prepText).toContain("chmod -R a+rX");
    expect(prepText).toContain('chmod 0755 "$INPUTS/runtime"');
    expect(prepText).not.toContain("mkdir -p -m");
    expect(prepText).not.toContain("evals/magpie/inner/hidden");
    expect(prepText).not.toContain("evals/magpie/inner/reference");
    expect(prepText).toContain('MAGPIE_UPSTREAM_TB_REV="$rev"');
    const stageTemplateJson = JSON.parse(
      await readFile(CHECKED_IN_STAGE_MANIFEST, "utf8"),
    ) as { reproductionCommands?: { prepare?: string } };
    expect(stageTemplateJson.reproductionCommands?.prepare).toContain(
      'MAGPIE_UPSTREAM_TB_REV="$rev"',
    );

    // Verify prepare.sh fails fast when MAGPIE_UPSTREAM_TB_REV is unset without creating --inputs.
    const unsetRevTmp = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-prepare-unset-rev-")),
    );
    try {
      const unsetRevInputs = join(unsetRevTmp, "inputs-must-not-exist");
      let unsetRevExit = 0;
      let unsetRevStderr = "";
      try {
        execFileSync(PREPARE_SH, ["--inputs", unsetRevInputs], {
          env: { PATH: process.env.PATH },
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error: unknown) {
        const err = error as { status?: number; stderr?: Buffer | string };
        unsetRevExit = err.status ?? -1;
        unsetRevStderr = String(err.stderr ?? "");
      }
      expect(unsetRevExit).toBe(2);
      expect(unsetRevStderr).toContain("MAGPIE_UPSTREAM_TB_REV");
      await expect(lstat(unsetRevInputs)).rejects.toThrow();
    } finally {
      await rm(unsetRevTmp, { recursive: true, force: true });
    }

    // Verify prepare.sh rejects a NONEXISTENT --inputs directory inside this Git repository
    // BEFORE calling mkdir (so the directory is never created).
    const nonexistentInsideRepo = join(
      REPO_ROOT,
      `.magpie-prepare-must-not-exist-${Date.now()}`,
    );
    let insideRepoExit = 0;
    try {
      execFileSync(PREPARE_SH, ["--inputs", nonexistentInsideRepo], {
        env: { ...process.env, MAGPIE_UPSTREAM_TB_REV: "1".repeat(40) },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error: unknown) {
      insideRepoExit = (error as { status?: number }).status ?? -1;
    }
    expect(insideRepoExit).toBe(2);
    await expect(lstat(nonexistentInsideRepo)).rejects.toThrow();
  });

  it("parses two-line ollama --version output, builds offline control container commands, and enforces forced-timeout control", async () => {
    // 1. Ollama server/client parsing from exact two-line host output and single-line fallback.
    expect(
      parseOllamaVersionOutput(
        "ollama version is 0.40.21\nWarning: client version is 0.40.23\n",
      ),
    ).toEqual({ server: "0.40.21", client: "0.40.23" });
    expect(parseOllamaVersionOutput("ollama version is 0.40.21\n")).toEqual({
      server: "0.40.21",
      client: "0.40.21",
    });
    expect(() => {
      return parseOllamaVersionOutput("not an ollama version");
    }).toThrow();

    // 2. Offline outer control container prep provisions /app for 10001:10001,
    // runs disposable UID-10001 write-and-remove preflight, executes positive
    // /solution/solve.sh as UID 10001:10001 (NOT root!) under sterile env -i,
    // removes /solution, and only then installs verifier replay and /tests.
    const prepCmds = buildOuterControlPrepCommands({
      containerName: "ctr-l1-pos",
      repoRoot: REPO_ROOT,
      inputsDir: "/tmp/staged-inputs",
      request: {
        taskId: "constraints-scheduling",
        taskDir: "/tmp/staged-inputs/tasks/constraints-scheduling",
        imageId: `sha256:${"1".repeat(64)}`,
        mode: "positive",
      },
    });
    const runCmd = prepCmds[0];
    expect(runCmd?.[0]).toBe("docker");
    expect(runCmd?.[1]).toContain("--network");
    expect(runCmd?.[1]).toContain("none");
    expect(runCmd?.[1]).toContain("--workdir");
    expect(runCmd?.[1]).toContain("/app");
    expect(runCmd?.[1]).toContain("no-new-privileges:true");
    expect(
      runCmd?.[1].some((arg) => {
        return arg.startsWith("/run/m2/home:") && arg.includes("uid=10001");
      }),
    ).toBe(true);

    const provisionIdx = prepCmds.findIndex(([cmd, argv]) => {
      return (
        cmd === "docker" &&
        argv.includes("-u") &&
        argv.includes("0") &&
        argv.join(" ").includes("chown 10001:10001") &&
        !argv.join(" ").includes("-R")
      );
    });
    const preflightIdx = prepCmds.findIndex(([cmd, argv]) => {
      return (
        cmd === "docker" &&
        argv.includes("-u") &&
        argv.includes("10001:10001") &&
        argv.join(" ").includes(".magpie-preflight-")
      );
    });
    const mkdirSolIdx = prepCmds.findIndex(([cmd, argv]) => {
      return (
        cmd === "docker" && argv.includes("mkdir") && argv.includes("/solution")
      );
    });
    const cpSolIdx = prepCmds.findIndex(([cmd, argv]) => {
      return (
        cmd === "docker" &&
        argv[0] === "cp" &&
        argv.some((arg) => {
          return arg.endsWith(":/solution/");
        })
      );
    });
    const solveIdx = prepCmds.findIndex(([cmd, argv]) => {
      return cmd === "docker" && argv.includes("/solution/solve.sh");
    });
    const rmSolIdx = prepCmds.findIndex(([cmd, argv]) => {
      return (
        cmd === "docker" && argv.includes("rm") && argv.includes("/solution")
      );
    });
    const replayIdx = prepCmds.findIndex(([cmd, argv]) => {
      return cmd === "python3" && argv.includes("install-container");
    });
    const mkdirTestsIdx = prepCmds.findIndex(([cmd, argv]) => {
      return (
        cmd === "docker" &&
        argv.includes("mkdir") &&
        argv.includes("/tests") &&
        argv.includes("/logs/verifier")
      );
    });
    const cpTestsIdx = prepCmds.findIndex(([cmd, argv]) => {
      return (
        cmd === "docker" &&
        argv[0] === "cp" &&
        argv.some((arg) => {
          return arg.endsWith(":/tests/");
        })
      );
    });
    expect(provisionIdx).toBeGreaterThan(0);
    expect(preflightIdx).toBeGreaterThan(provisionIdx);
    expect(mkdirSolIdx).toBeGreaterThan(preflightIdx);
    expect(cpSolIdx).toBeGreaterThan(mkdirSolIdx);
    expect(solveIdx).toBeGreaterThan(cpSolIdx);
    expect(rmSolIdx).toBeGreaterThan(solveIdx);
    expect(replayIdx).toBeGreaterThan(rmSolIdx);
    expect(mkdirTestsIdx).toBeGreaterThan(replayIdx);
    expect(cpTestsIdx).toBeGreaterThan(mkdirTestsIdx);

    const solveArgv = prepCmds[solveIdx]?.[1] ?? [];
    expect(solveArgv.slice(0, 6)).toEqual([
      "exec",
      "-u",
      "10001:10001",
      "-w",
      "/app",
      "ctr-l1-pos",
    ]);
    expect(solveArgv).toContain("/usr/bin/env");
    expect(solveArgv).toContain("-i");
    expect(solveArgv.slice(-2)).toEqual(["bash", "/solution/solve.sh"]);

    const execArgs = buildOuterControlVerifierExecArgs("ctr-l1-pos");
    expect(execArgs).toContain("UV_OFFLINE=1");
    expect(execArgs).toContain("UV_NO_INDEX=1");
    expect(execArgs).toContain("UV_PYTHON_DOWNLOADS=never");
    expect(execArgs).toContain("UV_NO_CONFIG=1");

    // 3. Forced-timeout clock caps 1200s slot budgets to a short timeout, and classifier requires
    // timeout === true, valid === true, lateWrites === 0, grade.complete === true, !timedPass.
    const shortClock = createForcedTimeoutClock(25);
    const startMs = Date.now();
    await new Promise<void>((resolveTimer) => {
      shortClock.setTimer(1_200_000, resolveTimer);
    });
    expect(Date.now() - startMs).toBeLessThan(500);

    const baseRow = {
      valid: true,
      execution: { supervisorTimeout: true, nativeTimeout: false },
      grade: { complete: true, timedPass: false },
    };
    expect(
      classifyForcedTimeoutControl({ row: baseRow, lateWrites: 0 }),
    ).toEqual({ ok: true });
    expect(
      classifyForcedTimeoutControl({ row: baseRow, lateWrites: 4 }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: { ...baseRow, valid: false },
        lateWrites: 0,
      }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: {
          ...baseRow,
          execution: { supervisorTimeout: false, nativeTimeout: false },
        },
        lateWrites: 0,
      }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: { ...baseRow, grade: { complete: false, timedPass: false } },
        lateWrites: 0,
      }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: { ...baseRow, grade: { complete: true, timedPass: true } },
        lateWrites: 0,
      }).ok,
    ).toBe(false);

    // 4. Detached writer writes under /run/m2/home (writable by UID 10001) and
    // beforeBytes === 0 fails so the forced-timeout control never passes vacuously.
    expect(LATE_WRITE_FILE).toBe("/run/m2/home/.magpie-l1-late-write");
    expect(computeLateWriteDelta(0, 0)).toBe(-1);
    expect(computeLateWriteDelta(12, 12)).toBe(0);
    expect(computeLateWriteDelta(12, 16)).toBe(4);
    expect(
      classifyForcedTimeoutControl({
        row: baseRow,
        lateWrites: 0,
        beforeBytes: 0,
      }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: baseRow,
        lateWrites: 0,
        beforeBytes: 12,
      }),
    ).toEqual({ ok: true });

    // 5. Sterile offline stage uv environment never inherits ambient credentials
    // and defaults PATH to controlled host tool dirs (not /opt/m2/bin).
    const stageUvEnv = buildOfflineStageUvEnv({
      emptyHome: "/tmp/empty-stage-home",
      uvCacheDir: "/tmp/staged-harbor-uv-cache",
      uvPythonInstallDir: "/Users/example/.local/share/uv/python",
    });
    expect(stageUvEnv).toMatchObject({
      HOME: "/tmp/empty-stage-home",
      UV_OFFLINE: "1",
      UV_NO_CONFIG: "1",
      UV_PYTHON_DOWNLOADS: "never",
      UV_CACHE_DIR: "/tmp/staged-harbor-uv-cache",
      UV_PYTHON_INSTALL_DIR: "/Users/example/.local/share/uv/python",
    });
    expect(stageUvEnv.OPENAI_API_KEY).toBeUndefined();
    const stagePathDirs = (stageUvEnv.PATH ?? "").split(":");
    expect(stagePathDirs).toContain(dirname(process.execPath));
    expect(stagePathDirs).toContain("/opt/homebrew/bin");
    expect(stagePathDirs).not.toContain("/opt/m2/bin");

    // 6. Zod validation for Docker inspect JSON and Ollama /api/version JSON rejects null/corrupt payloads.
    expect(() => {
      return parseDockerImageInspectJson("null");
    }).toThrow();
    expect(() => {
      return parseDockerImageInspectJson("{corrupt");
    }).toThrow();
    expect(
      parseDockerImageInspectJson(
        JSON.stringify({
          Id: `sha256:${"1".repeat(64)}`,
          Os: "linux",
          Architecture: "arm64",
          RootFS: { Layers: [`sha256:${"a".repeat(64)}`] },
        }),
      ),
    ).toEqual({
      imageId: `sha256:${"1".repeat(64)}`,
      digest: `sha256:${"1".repeat(64)}`,
      platform: "linux/arm64",
      layers: [`sha256:${"a".repeat(64)}`],
    });
    expect(() => {
      return parseOllamaApiVersionJson(null);
    }).toThrow();
    expect(() => {
      return parseOllamaApiVersionJson({ version: "not-semver" });
    }).toThrow();
    expect(parseOllamaApiVersionJson({ version: "0.40.21" })).toBe("0.40.21");
  });

  it("normalizes platformDigest to image Id when RepoDigests differs or is empty", () => {
    const configId = `sha256:${"1".repeat(64)}`;
    const manifestDigest = `sha256:${"e".repeat(64)}`;
    const layerDigest = `sha256:${"a".repeat(64)}`;

    // 1. RepoDigests-populated inspect JSON (e.g. innerImage tagged from debian:bookworm-slim)
    // must match prepare.sh's raw["Id"] rather than RepoDigests[0].
    expect(
      parseDockerImageInspectJson(
        JSON.stringify({
          Id: configId,
          RepoDigests: [`debian@${manifestDigest}`],
          Os: "linux",
          Architecture: "arm64",
          RootFS: { Layers: [layerDigest] },
        }),
      ),
    ).toEqual({
      imageId: configId,
      digest: configId,
      platform: "linux/arm64",
      layers: [layerDigest],
    });

    // 2. Loaded archive image with RepoDigests: [] resolves identically to config Id.
    expect(
      parseDockerImageInspectJson(
        JSON.stringify({
          Id: configId,
          RepoDigests: [],
          Os: "linux",
          Architecture: "arm64",
          RootFS: { Layers: [layerDigest] },
        }),
      ),
    ).toEqual({
      imageId: configId,
      digest: configId,
      platform: "linux/arm64",
      layers: [layerDigest],
    });
  });

  it("accepts 0-LLM-request forced-timeout control accounting while keeping scored rows and other faults fail-closed", () => {
    // Drive real createMeter with DETACHED_WRITER_CMD's exact pi JSONL lines and 0 LLM requests.
    const meter = createMeter("bare-pi");
    meter.event('{"type":"session","id":"l1-timeout-control"}');
    meter.event('{"type":"agent_start"}');
    meter.recordProcessExit({
      exitCode: null,
      signal: "SIGKILL",
      supervisorTimeout: true,
      nativeTimeout: false,
      stopConfirmed: true,
      drainFailed: false,
    });
    const execution = meter.finish();
    const reasons = meter.getFailureReasons();

    // Scored-attempt metering still fails closed on 0 LLM requests.
    expect(execution.coverage).toBe("partial");
    expect(execution.requests).toEqual({ status: "observed", value: 0 });
    expect(reasons).toEqual(["accounting_incomplete"]);

    const controlRow = {
      valid: false,
      invalidationReasons: reasons,
      execution,
      grade: { complete: true, timedPass: false },
    };

    // Synthetic forced-timeout control passes when 0 LLM requests is the sole accounting fault.
    expect(
      classifyForcedTimeoutControl({
        row: controlRow,
        lateWrites: 0,
        beforeBytes: 12,
      }),
    ).toEqual({ ok: true });

    // Any additional invalidation code still fails.
    expect(
      classifyForcedTimeoutControl({
        row: {
          ...controlRow,
          invalidationReasons: ["accounting_incomplete", "stop_unconfirmed"],
        },
        lateWrites: 0,
        beforeBytes: 12,
      }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: {
          ...controlRow,
          invalidationReasons: ["stop_unconfirmed"],
        },
        lateWrites: 0,
        beforeBytes: 12,
      }).ok,
    ).toBe(false);

    // Non-zero LLM requests with accounting_incomplete still fails.
    expect(
      classifyForcedTimeoutControl({
        row: {
          ...controlRow,
          execution: {
            ...execution,
            requests: { status: "observed", value: 1 },
          },
        },
        lateWrites: 0,
        beforeBytes: 12,
      }).ok,
    ).toBe(false);

    // Corrupted/missing pi stream, non-timeout terminal reason, missing verifier, or late writes still fail.
    expect(
      classifyForcedTimeoutControl({
        row: {
          ...controlRow,
          execution: { ...execution, coverage: "missing" },
        },
        lateWrites: 0,
        beforeBytes: 12,
      }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: {
          ...controlRow,
          execution: {
            ...execution,
            turns: { status: "unknown", reason: "stream_dropped" },
          },
        },
        lateWrites: 0,
        beforeBytes: 12,
      }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: {
          ...controlRow,
          execution: {
            ...execution,
            supervisorTimeout: false,
            nativeTimeout: false,
            terminalReason: "nonzero_exit",
          },
        },
        lateWrites: 0,
        beforeBytes: 12,
      }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: {
          ...controlRow,
          grade: { complete: false, timedPass: false },
        },
        lateWrites: 0,
        beforeBytes: 12,
      }).ok,
    ).toBe(false);
    expect(
      classifyForcedTimeoutControl({
        row: controlRow,
        lateWrites: 2,
        beforeBytes: 12,
      }).ok,
    ).toBe(false);
  });

  it("enforces 0o755 on extracted workspace root and wires toolPath/dockerHost into forced-timeout RunOuterOptions", async () => {
    const fx = await _createSyntheticStage("magpie-stage-extract-");
    try {
      // 1. Archive with restrictive 0700 root mode must still extract with destDir 0o755.
      const srcWs = join(fx.root, "restrictive-ws");
      await mkdir(srcWs, { mode: 0o700 });
      await chmod(srcWs, 0o700);
      await writeFile(join(srcWs, "marker.txt"), "ok\n", { mode: 0o644 });
      const archivePath = join(fx.root, "restrictive-ws.tar.gz");
      execFileSync("tar", ["-czf", archivePath, "-C", srcWs, "."], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
        stdio: "pipe",
      });
      const extractWorkRoot = join(fx.root, "extract-work");
      await mkdir(extractWorkRoot, { mode: 0o700 });
      const destDir = await extractVerifiedWorkspaceArchive({
        workRoot: extractWorkRoot,
        archivePath,
      });
      const destStat = await lstat(destDir);
      expect(destStat.mode & 0o777).toBe(0o755);

      const firstOuterSlot = buildSchedule("a".repeat(64), {
        root: REPO_ROOT,
      }).find((item) => {
        return item.tier === "outer";
      });
      if (firstOuterSlot === undefined) {
        throw new Error("Expected at least one outer slot.");
      }
      const outerOpts = buildForcedTimeoutOuterOptions({
        slot: firstOuterSlot,
        inputsDir: fx.inputsDir,
        jobsDir: join(fx.root, "jobs-opt"),
        repoRoot: REPO_ROOT,
        uvCacheDir: join(fx.root, "uv-opt"),
        stagedRuntime: destDir,
        manifest: fx.manifest,
        probe: { beforeBytes: 0, lateWrites: -1 },
        toolPath: "/custom/tools:/usr/bin",
        dockerHost: "unix:///tmp/colima-stage.sock",
        dockerComposePluginPath: "/opt/docker/cli-plugins/docker-compose",
        uvPythonInstallDir: "/Users/example/.local/share/uv/python",
      });
      expect(outerOpts.toolPath).toBe("/custom/tools:/usr/bin");
      expect(outerOpts.dockerHost).toBe("unix:///tmp/colima-stage.sock");
      expect(outerOpts.dockerComposePluginPath).toBe(
        "/opt/docker/cli-plugins/docker-compose",
      );
      expect(outerOpts.uvPythonInstallDir).toBe(
        "/Users/example/.local/share/uv/python",
      );
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  });

  it("forwards UV_PYTHON_INSTALL_DIR and dockerComposePluginPath into offline Harbor env and forced-timeout control", async () => {
    const fx = await _createSyntheticStage("magpie-stage-uv-wire-");
    try {
      const fakeBinDir = join(fx.root, "fake-uv-bin");
      await mkdir(fakeBinDir, { mode: 0o700 });
      const uvProbeOut = join(fx.root, "uv-env-observed.txt");
      const fakeUvPath = join(fakeBinDir, "uv");
      await writeFile(
        fakeUvPath,
        [
          "#!/bin/sh",
          `printf 'HOME=%s\\nUV_PYTHON_INSTALL_DIR=%s\\nUV_OFFLINE=%s\\nDOCKER_CONFIG=%s\\n' "$HOME" "$UV_PYTHON_INSTALL_DIR" "$UV_OFFLINE" "$DOCKER_CONFIG" > "${uvProbeOut}"`,
          "exit 0",
        ].join("\n"),
        { mode: 0o755 },
      );
      await chmod(fakeUvPath, 0o755);

      // 1. Explicit uvPythonInstallDir and dockerComposePluginPath reach both
      // lazy offline Harbor uv env (via fake uv) and forced-timeout control.
      let forcedTimeoutCtx:
        | Readonly<{
            toolPath?: string;
            dockerHost?: string;
            dockerComposePluginPath?: string;
            uvPythonInstallDir?: string;
          }>
        | undefined;
      await expect(
        stageInputs({
          inputs: fx.inputsDir,
          out: join(fx.root, "out-stage-uv-wire"),
          manifestPath: fx.manifestPath,
          repoRoot: REPO_ROOT,
          uvCacheDir: join(fx.root, "uv-opt"),
          toolPath: `${fakeBinDir}:/usr/bin:/bin`,
          dockerHost: "unix:///tmp/colima-stage.sock",
          dockerComposePluginPath: "/opt/docker/cli-plugins/docker-compose",
          uvPythonInstallDir: "/Users/example/.local/share/uv/python",
          dockerInspector: fx.dockerInspector,
          taskVerifier: fx.taskVerifier,
          controlRunner: fx.controlRunner,
          ollamaVersions: fx.ollamaVersions,
          suiteControls: {
            runInnerControls: fx.suiteControls.runInnerControls,
            runIsolationAndEnvControls:
              fx.suiteControls.runIsolationAndEnvControls,
            runForcedTimeoutControl: async (context) => {
              forcedTimeoutCtx = context;
              return { ok: false, reason: "staging_failed" };
            },
          },
        }),
      ).rejects.toThrow(/forced-timeout/);
      const probeText = await readFile(uvProbeOut, "utf8");
      expect(probeText).toContain(
        "UV_PYTHON_INSTALL_DIR=/Users/example/.local/share/uv/python\n",
      );
      expect(probeText).toContain("UV_OFFLINE=1\n");
      expect(probeText).toContain("DOCKER_CONFIG=\n");
      expect(forcedTimeoutCtx).toEqual({
        toolPath: `${fakeBinDir}:/usr/bin:/bin`,
        dockerHost: "unix:///tmp/colima-stage.sock",
        dockerComposePluginPath: "/opt/docker/cli-plugins/docker-compose",
        uvPythonInstallDir: "/Users/example/.local/share/uv/python",
      });

      // 2. When uvPythonInstallDir is omitted, lazy offline Harbor uv env
      // resolves it automatically via resolveUvPythonInstallDir().
      const expectedAutoPythonDir = (await resolveUvPythonInstallDir()) ?? "";
      await expect(
        stageInputs({
          inputs: fx.inputsDir,
          out: join(fx.root, "out-stage-uv-auto"),
          manifestPath: fx.manifestPath,
          repoRoot: REPO_ROOT,
          uvCacheDir: join(fx.root, "uv-opt"),
          toolPath: `${fakeBinDir}:/usr/bin:/bin`,
          dockerInspector: fx.dockerInspector,
          taskVerifier: fx.taskVerifier,
          controlRunner: fx.controlRunner,
          ollamaVersions: fx.ollamaVersions,
          suiteControls: {
            runInnerControls: fx.suiteControls.runInnerControls,
            runIsolationAndEnvControls:
              fx.suiteControls.runIsolationAndEnvControls,
            runForcedTimeoutControl: async () => {
              return { ok: false, reason: "staging_failed" };
            },
          },
        }),
      ).rejects.toThrow(/forced-timeout/);
      const autoProbeText = await readFile(uvProbeOut, "utf8");
      expect(autoProbeText).toContain(
        `UV_PYTHON_INSTALL_DIR=${expectedAutoPythonDir}\n`,
      );
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects missing, symlinked, tampered, and extra-URL verifier replay-manifest.json", async () => {
    const fx = await _createSyntheticStage("magpie-stage-replay-manifest-");
    try {
      const replayPath = join(fx.inputsDir, "verifier", "replay-manifest.json");
      const validReplayRaw = await readFile(replayPath, "utf8");
      const validReplayObj = JSON.parse(validReplayRaw) as {
        schemaVersion: number;
        urls: Record<string, { path: string; sha256: string }>;
      };

      const runStageReject = async (label: string) => {
        await expect(
          stageInputs({
            inputs: fx.inputsDir,
            out: join(fx.root, `out-replay-${label}`),
            manifestPath: fx.manifestPath,
            repoRoot: REPO_ROOT,
            dockerInspector: fx.dockerInspector,
            taskVerifier: fx.taskVerifier,
            controlRunner: fx.controlRunner,
            suiteControls: fx.suiteControls,
            ollamaVersions: fx.ollamaVersions,
          }),
        ).rejects.toThrow();
      };

      // Missing replay-manifest.json.
      await unlink(replayPath);
      await runStageReject("missing");

      // Symlinked replay-manifest.json.
      const outsideReplay = join(fx.root, "outside-replay-manifest.json");
      await writeFile(outsideReplay, validReplayRaw, { mode: 0o644 });
      await symlink(outsideReplay, replayPath);
      await runStageReject("symlink");
      await unlink(replayPath);

      // Tampered SHA-256 in replay-manifest.json.
      const tamperedSha = structuredClone(validReplayObj);
      const installerEntry =
        tamperedSha.urls[fx.manifest.verifierDeps.uvInstaller.url];
      if (installerEntry !== undefined) {
        installerEntry.sha256 = "f".repeat(64);
      }
      await writeFile(replayPath, JSON.stringify(tamperedSha), { mode: 0o644 });
      await runStageReject("tampered-sha");

      // Tampered path in replay-manifest.json.
      const tamperedPath = structuredClone(validReplayObj);
      const distEntry =
        tamperedPath.urls[fx.manifest.verifierDeps.uvDistribution.url];
      if (distEntry !== undefined) {
        distEntry.path = "/run/m2/verifier-replay/uv-installer/wrong.tar.gz";
      }
      await writeFile(replayPath, JSON.stringify(tamperedPath), {
        mode: 0o644,
      });
      await runStageReject("tampered-path");

      // Extra URL in replay-manifest.json.
      const extraUrl = structuredClone(validReplayObj);
      extraUrl.urls["https://evil.example/extra.sh"] = {
        path: "/run/m2/verifier-replay/uv-installer/install.sh",
        sha256: fx.manifest.verifierDeps.uvInstaller.sha256,
      };
      await writeFile(replayPath, JSON.stringify(extraUrl), { mode: 0o644 });
      await runStageReject("extra-url");
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  });

  it("exports Harbor tasks to parent tasks dir, runs outer controls with bash, and pins per-distro apt replay repos", async () => {
    // 1. prepare.sh passes -o "$INPUTS/tasks" (not nested "$target"), builds per-distro apt curl repos,
    // stages TMP_STAGE under $INPUTS (Colima-mountable), and bundles libatomic.so.1 with $ORIGIN rpath.
    const prepText = await readFile(PREPARE_SH, "utf8");
    expect(prepText).toContain('--export -o "$INPUTS/tasks"');
    expect(prepText).not.toContain('--export -o "$target"');
    expect(prepText).toContain("apt-noble");
    expect(prepText).toContain("apt-trixie");
    expect(prepText).toContain('mktemp -d "$INPUTS/.tmp-prepare-');
    expect(prepText).toContain("libatomic.so.1");
    expect(prepText).toContain("patchelf --set-rpath");
    expect(prepText).toContain("/tmp/build-ws");

    // 2. Outer control prep and verifier exec invoke bash (required for pipefail and source).
    const prepCmds = buildOuterControlPrepCommands({
      containerName: "ctr-l1-bash",
      repoRoot: REPO_ROOT,
      inputsDir: "/tmp/staged-inputs",
      request: {
        taskId: "constraints-scheduling",
        taskDir: "/tmp/staged-inputs/tasks/constraints-scheduling",
        imageId: `sha256:${"1".repeat(64)}`,
        mode: "positive",
      },
    });
    const solveCmd = prepCmds.find(([cmd, argv]) => {
      return cmd === "docker" && argv.includes("/solution/solve.sh");
    });
    expect(solveCmd).toBeDefined();
    expect(solveCmd?.[1]).toContain("bash");
    expect(solveCmd?.[1]).not.toContain("sh");

    const verifyArgs = buildOuterControlVerifierExecArgs("ctr-l1-bash");
    expect(verifyArgs.slice(-2)).toEqual(["bash", "/tests/test.sh"]);

    // 3. replay.py selects per-codename apt repo from /etc/os-release with fallback to apt.
    const replaySetup = execFileSync(
      "python3",
      [
        "-B",
        "-c",
        `import importlib.util; s = importlib.util.spec_from_file_location("replay", ${JSON.stringify(REPLAY_PY)}); m = importlib.util.module_from_spec(s); s.loader.exec_module(m); print(m.build_replay_setup_script("/run/m2/verifier-replay"))`,
      ],
      { encoding: "utf8" },
    );
    expect(replaySetup).toContain("/etc/os-release");
    expect(replaySetup).toContain("apt-${CODENAME}");
    expect(replaySetup).toContain(
      'rm -f "/run/m2/verifier-replay/python/python-3.13.tar.gz"',
    );

    // 4. stageInputs verifies optional verifierDeps.aptReposByCodename and rejects tampering.
    const fx = await _createSyntheticStage("magpie-stage-apt-codename-");
    try {
      const nobleDir = join(fx.inputsDir, "verifier", "apt-noble");
      await mkdir(nobleDir, { mode: 0o700 });
      const nobleCurl = Buffer.from("noble-curl-deb");
      const noblePkg = Buffer.from("Package: curl\n");
      await writeFile(join(nobleDir, "curl_8.5.0.deb"), nobleCurl, {
        mode: 0o644,
      });
      await writeFile(join(nobleDir, "Packages"), noblePkg, { mode: 0o644 });

      const libAtomicBytes = Buffer.from("fake-libatomic");
      await writeFile(
        join(fx.inputsDir, "runtime", "bin", "libatomic.so.1"),
        libAtomicBytes,
        { mode: 0o644 },
      );
      const withCodename = {
        ...fx.manifest,
        runtime: {
          ...fx.manifest.runtime,
          nodeSharedLibs: [
            {
              file: "runtime/bin/libatomic.so.1",
              sha256: sha256Hex(libAtomicBytes),
            },
          ],
        },
        verifierDeps: {
          ...fx.manifest.verifierDeps,
          aptReposByCodename: {
            noble: {
              aptCurl: {
                file: "verifier/apt-noble/curl_8.5.0.deb",
                sha256: sha256Hex(nobleCurl),
              },
              aptPackagesIndex: {
                file: "verifier/apt-noble/Packages",
                sha256: sha256Hex(noblePkg),
              },
            },
          },
        },
      };
      await writeFile(fx.manifestPath, JSON.stringify(withCodename, null, 2), {
        mode: 0o600,
      });
      const campaign = await stageInputs({
        inputs: fx.inputsDir,
        out: join(fx.root, "out-codename-ok"),
        manifestPath: fx.manifestPath,
        repoRoot: REPO_ROOT,
        dockerInspector: fx.dockerInspector,
        taskVerifier: fx.taskVerifier,
        controlRunner: fx.controlRunner,
        suiteControls: fx.suiteControls,
        ollamaVersions: fx.ollamaVersions,
      });
      expect(campaign.gates.L1).toBe("passed");

      // Tampering a pinned nodeSharedLibs file must fail closed.
      await writeFile(
        join(fx.inputsDir, "runtime", "bin", "libatomic.so.1"),
        "tampered-lib",
        { mode: 0o644 },
      );
      await expect(
        stageInputs({
          inputs: fx.inputsDir,
          out: join(fx.root, "out-lib-bad"),
          manifestPath: fx.manifestPath,
          repoRoot: REPO_ROOT,
          dockerInspector: fx.dockerInspector,
          taskVerifier: fx.taskVerifier,
          controlRunner: fx.controlRunner,
          suiteControls: fx.suiteControls,
          ollamaVersions: fx.ollamaVersions,
        }),
      ).rejects.toThrow(/SHA-256 mismatch/);
      await writeFile(
        join(fx.inputsDir, "runtime", "bin", "libatomic.so.1"),
        libAtomicBytes,
        { mode: 0o644 },
      );

      // Tampering a codename apt Packages file must fail closed.
      await writeFile(join(nobleDir, "Packages"), "tampered", { mode: 0o644 });
      await expect(
        stageInputs({
          inputs: fx.inputsDir,
          out: join(fx.root, "out-codename-bad"),
          manifestPath: fx.manifestPath,
          repoRoot: REPO_ROOT,
          dockerInspector: fx.dockerInspector,
          taskVerifier: fx.taskVerifier,
          controlRunner: fx.controlRunner,
          suiteControls: fx.suiteControls,
          ollamaVersions: fx.ollamaVersions,
        }),
      ).rejects.toThrow(/SHA-256 mismatch/);
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  });

  it("packages ONLY the explicit minimal runtime inventory without grader/fixture/test files and executes both arms and forwarder from it", async () => {
    // 1. prepare.sh must NOT rsync the entire scripts/ or birds/ directories into workspace-src.
    const prepText = await readFile(PREPARE_SH, "utf8");
    expect(prepText).not.toContain('"$REPO_ROOT/scripts"');
    expect(prepText).not.toContain('"$REPO_ROOT/birds"');
    expect(prepText).toContain("scripts/magpie-eval/barePi/main.ts");
    expect(prepText).toContain("scripts/magpie-eval/barePi/barePi.ts");
    expect(prepText).toContain("scripts/magpie-eval/relay/forwarder.ts");
    expect(prepText).toContain("scripts/magpie-eval/relay/headers.ts");
    expect(prepText).toContain("birds/magpie-legacy");
    expect(prepText).toContain("packages/core");
    expect(prepText).toContain("--ignore-scripts");

    // 2. N4: Exercise prepare.sh's real production selection routine directly
    // (no duplicate TS staging helper in l1Controls.ts) and execute all 3 entrypoints.
    expect("stageMinimalRuntimeWorkspaceTree" in l1ControlsModule).toBe(false);
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-minimal-runtime-")),
    );
    const collectRelFiles = async (
      dir: string,
      prefix = "",
    ): Promise<string[]> => {
      const entries = await readdir(dir, { withFileTypes: true });
      const nested = await Promise.all(
        entries.map((entry) => {
          const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
          if (entry.isDirectory()) {
            return collectRelFiles(join(dir, entry.name), rel);
          }
          return Promise.resolve([rel]);
        }),
      );
      return nested.flat().sort();
    };
    try {
      const wsDir = join(tempRoot, "workspace");
      execFileSync("bash", [PREPARE_SH, "--stage-workspace-src", wsDir], {
        encoding: "utf8",
      });
      const files = await collectRelFiles(wsDir);
      expect(() => {
        assertMinimalRuntimeWorkspaceInventory(files);
      }).not.toThrow();

      // Confirm zero grader/fixture/stage/campaign/cli/report/evals/test files exist.
      const forbiddenCheck = files.filter((rel) => {
        return (
          rel.startsWith("evals/") ||
          rel.startsWith("scripts/magpie-eval/innerGrade/") ||
          rel.startsWith("scripts/magpie-eval/fixtures/") ||
          rel.startsWith("scripts/magpie-eval/stage/") ||
          rel.startsWith("scripts/magpie-eval/campaign/") ||
          rel.startsWith("scripts/magpie-eval/cli/") ||
          rel.startsWith("scripts/magpie-eval/report/") ||
          rel === "scripts/magpie-eval/relay/relay.ts" ||
          rel.startsWith("birds/crow/") ||
          rel.startsWith("birds/magpie/") ||
          rel.endsWith(".test.ts")
        );
      });
      expect(forbiddenCheck).toEqual([]);

      // Negative inventory checks: reject any grader, fixture, evals, relay.ts, or *.test.ts leak.
      for (const leaked of [
        "scripts/magpie-eval/innerGrade/innerGrade.ts",
        "scripts/magpie-eval/fixtures/fixtures.test.ts",
        "scripts/magpie-eval/stage/stage.ts",
        "scripts/magpie-eval/campaign/campaign.ts",
        "scripts/magpie-eval/cli/cli.ts",
        "scripts/magpie-eval/report/report.ts",
        "scripts/magpie-eval/relay/relay.ts",
        "evals/magpie/inner/graders/check.mjs",
        "birds/magpie-legacy/src/main.test.ts",
        "packages/core/src/home/home.test.ts",
        "birds/crow/src/main.ts",
      ]) {
        expect(() => {
          assertMinimalRuntimeWorkspaceInventory([...files, leaked]);
        }, `expected inventory rejection for ${leaked}`).toThrow();
      }
      expect(() => {
        assertMinimalRuntimeWorkspaceInventory(
          files.filter((rel) => {
            return rel !== "scripts/magpie-eval/relay/forwarder.ts";
          }),
        );
      }).toThrow(/missing/i);

      // Attach read-only symlinks to workspace node_modules so Node resolves @avandar/aiviary-core,
      // @sting8k/pi-vcc, and zod from the minimal tree WITHOUT touching any excluded scripts/evals!
      await symlink(
        join(REPO_ROOT, "node_modules"),
        join(wsDir, "node_modules"),
      );
      await symlink(
        join(REPO_ROOT, "packages", "core", "node_modules"),
        join(wsDir, "packages", "core", "node_modules"),
      );
      await symlink(
        join(REPO_ROOT, "birds", "magpie-legacy", "node_modules"),
        join(wsDir, "birds", "magpie-legacy", "node_modules"),
      );

      // Arm B (magpie-legacy) resolves and executes --version cleanly from minimal workspace.
      const legacyOut = execFileSync(
        process.execPath,
        [join(wsDir, "birds", "magpie-legacy", "src", "main.ts"), "--version"],
        { encoding: "utf8" },
      );
      expect(legacyOut).toContain("0.1.0");

      // Arm A (bare-pi) resolves @avandar/aiviary-core and executes argument validation cleanly
      // (exit 1 with bare-pi message, NOT ERR_MODULE_NOT_FOUND).
      let bareStderr = "";
      let bareCode = 0;
      try {
        execFileSync(
          process.execPath,
          [join(wsDir, "scripts", "magpie-eval", "barePi", "main.ts"), "--bad"],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (error: unknown) {
        const err = error as { status?: number; stderr?: Buffer | string };
        bareCode = err.status ?? -1;
        bareStderr = String(err.stderr ?? "");
      }
      expect(bareCode).toBe(1);
      expect(bareStderr).toContain("bare-pi accepts no arguments");
      expect(bareStderr).not.toContain("ERR_MODULE_NOT_FOUND");

      // Forwarder resolves ./headers.ts and zod and parses CLI args cleanly WITHOUT relay.ts!
      const fwdCheck = execFileSync(
        process.execPath,
        [
          "-e",
          `import(${JSON.stringify(join(wsDir, "scripts", "magpie-eval", "relay", "forwarder.ts"))}).then((m) => { const opts = m.parseForwarderArgs(["--socket", "/run/m2/relay/slot.sock", "--port", "11434"]); process.stdout.write(JSON.stringify(opts)); })`,
        ],
        { encoding: "utf8" },
      );
      expect(JSON.parse(fwdCheck)).toMatchObject({
        socketPath: "/run/m2/relay/slot.sock",
        listenPort: 11434,
      });

      // N5: --stage-workspace-src MUST reject populated destinations (including nested
      // source files and hidden dotfiles) untouched with nonzero exit, while allowing
      // a verified empty directory!
      const populatedDir = join(tempRoot, "populated-dest");
      const nestedUserFile = join(
        populatedDir,
        "packages",
        "core",
        "src",
        "user-file.ts",
      );
      const staleRootFile = join(populatedDir, "stale.txt");
      await mkdir(dirname(nestedUserFile), { recursive: true });
      await writeFile(nestedUserFile, "export const keep = 1;\n", "utf8");
      await writeFile(staleRootFile, "keep-root\n", "utf8");
      let populatedExit = 0;
      let populatedStderr = "";
      try {
        execFileSync(
          "bash",
          [PREPARE_SH, "--stage-workspace-src", populatedDir],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (error: unknown) {
        const err = error as { status?: number; stderr?: Buffer | string };
        populatedExit = err.status ?? -1;
        populatedStderr = String(err.stderr ?? "");
      }
      expect(populatedExit).not.toBe(0);
      expect(populatedStderr).toMatch(/empty|non-empty|populated/i);
      expect(await readFile(nestedUserFile, "utf8")).toBe(
        "export const keep = 1;\n",
      );
      expect(await readFile(staleRootFile, "utf8")).toBe("keep-root\n");
      await expect(lstat(join(populatedDir, "package.json"))).rejects.toThrow();

      // Hidden dotfile alone must also reject as populated.
      const dotfileDir = join(tempRoot, "dotfile-dest");
      await mkdir(dotfileDir, { recursive: true });
      await writeFile(join(dotfileDir, ".keep"), "secret\n", "utf8");
      let dotExit = 0;
      try {
        execFileSync(
          "bash",
          [PREPARE_SH, "--stage-workspace-src", dotfileDir],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (error: unknown) {
        dotExit = (error as { status?: number }).status ?? -1;
      }
      expect(dotExit).not.toBe(0);
      expect(await readFile(join(dotfileDir, ".keep"), "utf8")).toBe(
        "secret\n",
      );

      // N5 Codex reproduction: populated directory with read bit cleared (chmod 0300)
      // causes `find` to fail with Permission denied and MUST be rejected untouched!
      const unreadableDir = join(tempRoot, "unreadable-0300-dest");
      await mkdir(unreadableDir, { recursive: true });
      await writeFile(
        join(unreadableDir, "keep.txt"),
        "do-not-touch\n",
        "utf8",
      );
      await chmod(unreadableDir, 0o300);
      let unreadableExit = 0;
      let unreadableStderr = "";
      try {
        try {
          execFileSync(
            "bash",
            [PREPARE_SH, "--stage-workspace-src", unreadableDir],
            { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
          );
        } catch (error: unknown) {
          const err = error as { status?: number; stderr?: Buffer | string };
          unreadableExit = err.status ?? -1;
          unreadableStderr = String(err.stderr ?? "");
        }
      } finally {
        await chmod(unreadableDir, 0o700);
      }
      expect(unreadableExit).not.toBe(0);
      expect(unreadableStderr).toMatch(/unreadable|permission denied|verify/i);
      expect(await readFile(join(unreadableDir, "keep.txt"), "utf8")).toBe(
        "do-not-touch\n",
      );
      await expect(
        lstat(join(unreadableDir, "package.json")),
      ).rejects.toThrow();

      // Control: verified empty existing directory succeeds cleanly.
      const emptyDest = join(tempRoot, "empty-dest");
      await mkdir(emptyDest, { recursive: true });
      execFileSync("bash", [PREPARE_SH, "--stage-workspace-src", emptyDest], {
        encoding: "utf8",
      });
      const emptyFiles = await collectRelFiles(emptyDest);
      expect(() => {
        assertMinimalRuntimeWorkspaceInventory(emptyFiles);
      }).not.toThrow();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("enforces L1 arm readability, sterile wrapper env, and relay-only reachability/denial checks", () => {
    const bareEnv = buildSterileArmEnv({ arm: "bare-pi" });
    const legacyEnv = buildSterileArmEnv({ arm: "magpie-legacy" });

    // 1. Exact sterile wrapper env passes; any inherited image env var rejects.
    expect(() => {
      assertObservedWrapperEnvMatches({ arm: "bare-pi", observedEnv: bareEnv });
      assertObservedWrapperEnvMatches({
        arm: "magpie-legacy",
        observedEnv: legacyEnv,
      });
    }).not.toThrow();

    for (const leakedKey of [
      "PYTHON_VERSION",
      "PYTHON_SHA256",
      "PYTHONPATH",
      "HOSTNAME",
      "PWD",
      "MAGPIE_WORKER_UID_GID",
    ]) {
      expect(() => {
        assertObservedWrapperEnvMatches({
          arm: "magpie-legacy",
          observedEnv: { ...legacyEnv, [leakedKey]: "leaked" },
        });
      }, `expected rejection for leaked ${leakedKey}`).toThrow(/env/i);
    }

    // 2. Container isolation probe script covers readability, test-file scan, env, relay & denials.
    const probeScript = buildContainerIsolationProbeScript({
      otherHostPort: 41234,
      relayHostPort: 41235,
    });
    expect(probeScript).toContain("innerGrade");
    expect(probeScript).toContain("fixtures");
    expect(probeScript).toContain("127.0.0.1");
    expect(probeScript).toContain("1.1.1.1");
    expect(probeScript).toContain("host.docker.internal");
    expect(probeScript).toContain("/api/pull");

    // 3. Valid probe result passes; every violation fails closed.
    const validProbe = {
      uid: 10001,
      gid: 10001,
      env: legacyEnv,
      missingAllowedPaths: [],
      forbiddenReadablePaths: [],
      testFilesFound: [],
      appWritable: true,
      workspaceWritable: false,
      binWritable: false,
      relayTagsStatus: 200,
      relayTagsModels: ["inkling-2-mini-128k:latest"],
      relayDisallowedRouteDenied: true,
      directOllamaDenied: true,
      internetDenied: true,
      otherHostPortDenied: true,
    };
    expect(() => {
      assertContainerIsolationProbeResult(validProbe, "magpie-legacy");
    }).not.toThrow();

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["wrong uid", { uid: 0 }],
      ["leaked env", { env: { ...legacyEnv, PYTHONPATH: "/app:" } }],
      [
        "readable grader",
        {
          forbiddenReadablePaths: [
            "/opt/m2/workspace/scripts/magpie-eval/innerGrade",
          ],
        },
      ],
      [
        "visible test file",
        {
          testFilesFound: [
            "/opt/m2/workspace/scripts/magpie-eval/fixtures/fixtures.test.ts",
          ],
        },
      ],
      ["unwritable /app", { appWritable: false }],
      ["writable workspace", { workspaceWritable: true }],
      ["writable bin", { binWritable: true }],
      ["relay unreachable", { relayTagsStatus: 0 }],
      ["unfiltered extra model", { relayTagsModels: ["other-model:latest"] }],
      ["disallowed route allowed", { relayDisallowedRouteDenied: false }],
      ["direct ollama reachable", { directOllamaDenied: false }],
      ["internet reachable", { internetDenied: false }],
      ["other host port reachable", { otherHostPortDenied: false }],
    ];
    invalidCases.forEach(([label, patch]) => {
      expect(() => {
        assertContainerIsolationProbeResult(
          { ...validProbe, ...patch },
          "magpie-legacy",
        );
      }, `expected failure for ${label}`).toThrow();
    });
  });

  it("rejects occupied campaign destinations on repeat stage before any mutation", async () => {
    const fx = await _createSyntheticStage("magpie-stage-occupied-");
    try {
      const cases: Array<{
        name: string;
        seed: (
          outPath: string,
        ) => Promise<{ watchFile: string; bytes: string }>;
      }> = [
        {
          name: "campaign-json",
          seed: async (outPath) => {
            await mkdir(outPath, { recursive: true, mode: 0o700 });
            const watchFile = join(outPath, "campaign.json");
            const bytes = '{"runId":"run-existing1"}\n';
            await writeFile(watchFile, bytes, { mode: 0o600 });
            return { watchFile, bytes };
          },
        },
        {
          name: "resources-json",
          seed: async (outPath) => {
            await mkdir(outPath, { recursive: true, mode: 0o700 });
            const watchFile = join(outPath, "resources.json");
            const bytes = "[]\n";
            await writeFile(watchFile, bytes, { mode: 0o600 });
            return { watchFile, bytes };
          },
        },
        {
          name: "attempts-jsonl",
          seed: async (outPath) => {
            await mkdir(outPath, { recursive: true, mode: 0o700 });
            const watchFile = join(outPath, "attempts.jsonl");
            const bytes = '{"attempt":1}\n';
            await writeFile(watchFile, bytes, { mode: 0o600 });
            return { watchFile, bytes };
          },
        },
        {
          name: "pair-markers-json",
          seed: async (outPath) => {
            const rt = resolveSiblingRuntimeDir(outPath);
            await mkdir(rt, { recursive: true, mode: 0o700 });
            const watchFile = join(rt, "pair-markers.json");
            const bytes = '{"runId":"run-existing1"}\n';
            await writeFile(watchFile, bytes, { mode: 0o600 });
            return { watchFile, bytes };
          },
        },
        {
          name: "staged-sibling-cache",
          seed: async (outPath) => {
            const staged = join(resolveSiblingRuntimeDir(outPath), "staged");
            await mkdir(staged, { recursive: true, mode: 0o755 });
            const watchFile = join(staged, "cache-manifest.json");
            const bytes = '{"runId":"run-existing1","entries":{}}\n';
            await writeFile(watchFile, bytes, { mode: 0o600 });
            return { watchFile, bytes };
          },
        },
      ];

      await cases.reduce(async (previous, entry) => {
        await previous;
        const outPath = join(fx.root, `occupied-${entry.name}`);
        const { watchFile, bytes } = await entry.seed(outPath);
        let dockerInspected = 0;
        let beforePersistCalls = 0;
        await expect(
          stageInputs({
            inputs: fx.inputsDir,
            out: outPath,
            manifestPath: fx.manifestPath,
            repoRoot: REPO_ROOT,
            dockerInspector: {
              ...fx.dockerInspector,
              getHostInfo: async () => {
                dockerInspected += 1;
                return fx.dockerInspector.getHostInfo();
              },
            },
            taskVerifier: fx.taskVerifier,
            controlRunner: fx.controlRunner,
            suiteControls: fx.suiteControls,
            ollamaVersions: fx.ollamaVersions,
            beforePersistCampaign: async () => {
              beforePersistCalls += 1;
            },
          }),
        ).rejects.toThrow(/occupied|existing/i);
        expect(dockerInspected).toBe(0);
        expect(beforePersistCalls).toBe(0);
        expect(await readFile(watchFile, "utf8")).toBe(bytes);
      }, Promise.resolve());
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  });

  it("R1: covers inner Compose AND all three outer task image/mount profiles in live L1 isolation controls", async () => {
    const innerImageId = `sha256:${"1".repeat(64)}`;
    const outerTaskImages = {
      "constraints-scheduling": `sha256:${"2".repeat(64)}`,
      "log-summary-date-ranges": `sha256:${"3".repeat(64)}`,
      "multi-source-data-merger": `sha256:${"4".repeat(64)}`,
    } as const;
    const supervisorImageId = `sha256:${"5".repeat(64)}`;

    const profiles = buildRequiredL1IsolationProfiles({
      innerImageId,
      outerTaskImages,
    });
    expect(
      profiles.map((profile) => {
        return {
          id: profile.profileId,
          kind: profile.kind,
          isolation: profile.isolationProfile,
          image: profile.taskImageId,
          extraMounts: profile.extraMounts,
        };
      }),
    ).toEqual([
      {
        id: "inner",
        kind: "inner",
        isolation: "inner",
        image: innerImageId,
        extraMounts: ["/run/m2/relay", "/app"],
      },
      {
        id: "outer:constraints-scheduling",
        kind: "outer",
        isolation: "harbor-main",
        image: outerTaskImages["constraints-scheduling"],
        extraMounts: [],
      },
      {
        id: "outer:log-summary-date-ranges",
        kind: "outer",
        isolation: "harbor-main",
        image: outerTaskImages["log-summary-date-ranges"],
        extraMounts: [],
      },
      {
        id: "outer:multi-source-data-merger",
        kind: "outer",
        isolation: "harbor-main",
        image: outerTaskImages["multi-source-data-merger"],
        extraMounts: [],
      },
    ]);

    // R1: Harbor 0.30.0 defaults auto_mounting=False and scored job.yaml adds zero host binds
    // over /logs/agent, /logs/verifier, or /logs/artifacts.
    const scoredOuterMounts = await resolveScoredOuterHarborHostMounts(
      join(REPO_ROOT, "evals", "magpie", "outer", "job.yaml"),
    );
    expect(scoredOuterMounts).toEqual([]);
    const outerOverride = buildOuterL1ComposeOverrideYaml(scoredOuterMounts);
    expect(outerOverride).toContain("sleep 180");
    expect(outerOverride).not.toContain("/logs/agent");
    expect(outerOverride).not.toContain("/logs/verifier");
    expect(outerOverride).not.toContain("/logs/artifacts");
    expect(outerOverride).not.toContain("volumes:");

    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-l1-profiles-")),
    );
    try {
      const inputsDir = join(tempRoot, "inputs");
      const srcWs = join(tempRoot, "ws-src");
      await mkdir(join(inputsDir, "runtime", "bin"), { recursive: true });
      execFileSync("bash", [PREPARE_SH, "--stage-workspace-src", srcWs]);
      const archivePath = join(inputsDir, "runtime", "workspace.tar.gz");
      execFileSync("tar", ["-czf", archivePath, "-C", srcWs, "."], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });

      const observedProfiles: Array<{
        profileId: string;
        taskImageId: string;
        isolationProfile: string;
        hasWorkspace: boolean;
      }> = [];
      const passRes = await runLiveIsolationAndEnvControls({
        inputsDir,
        workspaceArchivePath: archivePath,
        innerImageId,
        outerTaskImages,
        supervisorImageId,
        repoRoot: REPO_ROOT,
        runProfileProbe: async (profile, ctx) => {
          observedProfiles.push({
            profileId: profile.profileId,
            taskImageId: profile.taskImageId,
            isolationProfile: profile.isolationProfile,
            hasWorkspace: ctx.stagedWsDir.length > 0 && ctx.relayPort > 0,
          });
        },
      });
      expect(passRes).toEqual({ ok: true });
      expect(observedProfiles).toHaveLength(4);
      expect(
        observedProfiles.map((profile) => {
          return profile.profileId;
        }),
      ).toEqual([
        "inner",
        "outer:constraints-scheduling",
        "outer:log-summary-date-ranges",
        "outer:multi-source-data-merger",
      ]);
      expect(
        observedProfiles.every((profile) => {
          return profile.hasWorkspace;
        }),
      ).toBe(true);

      // Failure in ANY distinct outer image (not just multi-source-data-merger) fails closed.
      const failRes = await runLiveIsolationAndEnvControls({
        inputsDir,
        workspaceArchivePath: archivePath,
        innerImageId,
        outerTaskImages,
        supervisorImageId,
        repoRoot: REPO_ROOT,
        runProfileProbe: async (profile) => {
          if (profile.profileId === "outer:log-summary-date-ranges") {
            throw new Error("env leak in log-summary-date-ranges");
          }
        },
      });
      expect(failRes).toEqual({ ok: false, reason: "staging_failed" });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("N6: fails closed on L1 Compose teardown failure, stops remaining profiles, and retains override scratch and project identity", async () => {
    const innerImageId = `sha256:${"1".repeat(64)}`;
    const outerTaskImages = {
      "constraints-scheduling": `sha256:${"2".repeat(64)}`,
      "log-summary-date-ranges": `sha256:${"3".repeat(64)}`,
      "multi-source-data-merger": `sha256:${"4".repeat(64)}`,
    } as const;
    const supervisorImageId = `sha256:${"5".repeat(64)}`;
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-l1-n6-")),
    );
    try {
      const inputsDir = join(tempRoot, "inputs");
      const srcWs = join(tempRoot, "ws-src");
      const workBase = join(tempRoot, "work-base");
      await mkdir(join(inputsDir, "runtime", "bin"), { recursive: true });
      await mkdir(workBase, { recursive: true, mode: 0o700 });
      execFileSync("bash", [PREPARE_SH, "--stage-workspace-src", srcWs]);
      const archivePath = join(inputsDir, "runtime", "workspace.tar.gz");
      execFileSync("tar", ["-czf", archivePath, "-C", srcWs, "."], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });

      const startedProfiles: string[] = [];
      const startedProjects: string[] = [];
      const overrideContents: string[] = [];
      const failDownRes = await runLiveIsolationAndEnvControls({
        inputsDir,
        workspaceArchivePath: archivePath,
        innerImageId,
        outerTaskImages,
        supervisorImageId,
        repoRoot: REPO_ROOT,
        workRootBaseDir: workBase,
        dockerHost: "unix:///tmp/fake-n6.sock",
        execDocker: async (argv) => {
          if (argv[0] === "compose" && argv.includes("up")) {
            const pIdx = argv.indexOf("-p");
            const project = pIdx >= 0 ? (argv[pIdx + 1] ?? "") : "";
            startedProjects.push(project);
            const fIndices = argv
              .map((arg, idx) => {
                return arg === "-f" ? idx : -1;
              })
              .filter((idx) => {
                return idx >= 0;
              });
            const overrideFile =
              fIndices.length > 0
                ? argv[fIndices[fIndices.length - 1]! + 1]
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
            return { stdout: "", stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
        verifyStartedContainer: async ({ profile }) => {
          startedProfiles.push(profile.profileId);
        },
      });

      // Must fail with stop_unconfirmed, NEVER ok: true, and stop before remaining 2 profiles!
      expect(failDownRes.ok).toBe(false);
      if (failDownRes.ok) {
        throw new Error("Expected teardown failure verdict.");
      }
      expect(failDownRes.reason).toBe("stop_unconfirmed");
      expect(startedProfiles).toEqual([
        "inner",
        "outer:constraints-scheduling",
      ]);
      expect(failDownRes.unconfirmedCleanup).toBeDefined();
      const cleanup = failDownRes.unconfirmedCleanup!;
      expect(cleanup.profileId).toBe("outer:constraints-scheduling");
      expect(cleanup.projectName).toBe(startedProjects[1]);
      expect(cleanup.containerId).toBe("ctr-2");

      // R1 verification through real live prepare path: outer override contains zero /logs/* binds!
      expect(overrideContents[1]).toContain("sleep 180");
      expect(overrideContents[1]).not.toContain("/logs/agent");
      expect(overrideContents[1]).not.toContain("/logs/verifier");
      expect(overrideContents[1]).not.toContain("/logs/artifacts");

      // N6: Override scratch and recovery identity metadata MUST still exist on disk!
      expect((await lstat(cleanup.overridePath)).isFile()).toBe(true);
      const recoveryMeta = JSON.parse(
        await readFile(
          join(cleanup.recoveryDir, "cleanup-recovery.json"),
          "utf8",
        ),
      ) as {
        profileId: string;
        projectName: string;
        containerId?: string;
        status: string;
        faultCode: string;
      };
      expect(recoveryMeta).toMatchObject({
        profileId: "outer:constraints-scheduling",
        projectName: startedProjects[1],
        containerId: "ctr-2",
        status: "cleanup_failed",
        faultCode: "stop_unconfirmed",
      });

      // Control: when all 4 compose downs succeed, L1 returns ok: true and removes temp workRoot!
      const okWorkBase = join(tempRoot, "work-base-ok");
      await mkdir(okWorkBase, { recursive: true, mode: 0o700 });
      const okProfiles: string[] = [];
      const okRes = await runLiveIsolationAndEnvControls({
        inputsDir,
        workspaceArchivePath: archivePath,
        innerImageId,
        outerTaskImages,
        supervisorImageId,
        repoRoot: REPO_ROOT,
        workRootBaseDir: okWorkBase,
        dockerHost: "unix:///tmp/fake-n6-ok.sock",
        execDocker: async (argv) => {
          if (argv[0] === "compose" && argv.includes("ps")) {
            return { stdout: "ctr-ok\n", stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
        verifyStartedContainer: async ({ profile }) => {
          okProfiles.push(profile.profileId);
        },
      });
      expect(okRes).toEqual({ ok: true });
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

  it("N10: includes retained Compose project name and logical relative recovery-record path in stageInputs error on L1 teardown failure", async () => {
    const fx = await _createSyntheticStage("magpie-stage-n10-");
    try {
      const outPath = join(fx.root, "campaign-n10");
      const dockerTmpRoot = resolveDockerMountTempRoot();
      const recoveryDir = join(
        dockerTmpRoot,
        "magpie-l1-iso-n10",
        "outer-constraints-scheduling",
      );
      const projectName = "magpie-l1-outer-constraints-deadbeef";
      const expectedLogicalRecord =
        "$DOCKER_TMP/magpie-l1-iso-n10/outer-constraints-scheduling/cleanup-recovery.json";
      const failingIsolation =
        async (): Promise<l1ControlsModule.L1IsolationControlResult> => {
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
        await stageInputs({
          inputs: fx.inputsDir,
          out: outPath,
          manifestPath: fx.manifestPath,
          repoRoot: REPO_ROOT,
          dockerInspector: fx.dockerInspector,
          taskVerifier: fx.taskVerifier,
          controlRunner: fx.controlRunner,
          suiteControls: {
            ...fx.suiteControls,
            runIsolationAndEnvControls: failingIsolation,
          },
          ollamaVersions: fx.ollamaVersions,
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

      // Verify logical-root formatting across macOS $DOCKER_TMP, Linux $DOCKER_TMP, $TMPDIR, and home-relative roots.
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
      await rm(fx.root, { recursive: true, force: true });
    }
  });
});

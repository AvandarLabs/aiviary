import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "../../baseline/baseline.ts";
import type { Campaign } from "../../evidence/schemas.ts";
import { hashDirectoryTree } from "../../fixtures/fixtures.ts";
import { stageInputs } from "../stage.ts";
import type {
  DockerImageInfo,
  DockerStageInspector,
  StagedTaskVerifier,
  StageInputsOptions,
  StageL1SuiteControls,
  StageManifest,
  VerifiedTaskHashes,
  VerifierControlRunner,
} from "../stage.ts";
import {
  mkdirSyntheticInputs,
  seedOuterTasks,
  seedRuntimeAndImages,
  seedVerifierFiles,
} from "./stageTestFixtureSeed.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

/** Absolute path to the repository root. */
export const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..", "..");

/** Absolute path to `evals/magpie/outer/verify_task.py`. */
export const VERIFY_TASK_PY = join(
  REPO_ROOT,
  "evals",
  "magpie",
  "outer",
  "verify_task.py",
);

/** Absolute path to `evals/magpie/outer/replay.py`. */
export const REPLAY_PY = join(
  REPO_ROOT,
  "evals",
  "magpie",
  "outer",
  "replay.py",
);

/** Absolute path to `evals/magpie/runtime/prepare.sh`. */
export const PREPARE_SH = join(
  REPO_ROOT,
  "evals",
  "magpie",
  "runtime",
  "prepare.sh",
);

/** Absolute path to checked-in `evals/magpie/runtime/stage.v1.json`. */
export const CHECKED_IN_STAGE_MANIFEST = join(
  REPO_ROOT,
  "evals",
  "magpie",
  "runtime",
  "stage.v1.json",
);

/** Complete synthetic offline staging fixture for stage tests. */
export type SyntheticStageFixture = {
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

/** Builds default mock verifier and control runner for synthetic stages. */
function _createSyntheticVerifiers(
  expectedTaskHashes: ReadonlyMap<string, VerifiedTaskHashes>,
): Pick<SyntheticStageFixture, "taskVerifier" | "controlRunner"> {
  return {
    taskVerifier: async (taskDir, taskId) => {
      const [instrBytes, testShBytes, envTree, testsTree] = await Promise.all([
        readFile(join(taskDir, "instruction.md")),
        readFile(join(taskDir, "tests", "test.sh")),
        hashDirectoryTree(join(taskDir, "environment")),
        hashDirectoryTree(join(taskDir, "tests")),
      ]);
      const pinned = expectedTaskHashes.get(taskId);
      return {
        harborDigest: pinned?.harborDigest ?? `sha256:${"0".repeat(64)}`,
        instructionSha256: sha256Hex(instrBytes),
        environmentTreeSha256: envTree.treeHash,
        testsTreeSha256: testsTree.treeHash,
        testShSha256: sha256Hex(testShBytes),
      };
    },
    controlRunner: async (options) => {
      const hash = sha256Hex(
        await readFile(join(options.taskDir, "tests", "test.sh")),
      );
      const isNegative = options.mode === "negative";
      return {
        bootstrapOk: true,
        collected: 3,
        passed: isNegative ? 0 : 3,
        failed: isNegative ? 3 : 0,
        reward: isNegative ? 0 : 1,
        testShBeforeSha256: hash,
        testShAfterSha256: hash,
      };
    },
  };
}

/** Builds default mock inspector, verifier, control runner, and L1 suite. */
function _createSyntheticRunners(
  imageMap: ReadonlyMap<string, DockerImageInfo>,
  expectedTaskHashes: ReadonlyMap<string, VerifiedTaskHashes>,
): Pick<
  SyntheticStageFixture,
  "dockerInspector" | "taskVerifier" | "controlRunner" | "suiteControls"
> {
  return {
    dockerInspector: {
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
    },
    ..._createSyntheticVerifiers(expectedTaskHashes),
    suiteControls: {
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
    },
  };
}

/** Builds the synthetic runtime section of a resolved `StageManifest`. */
function _buildSyntheticRuntimeSection(options: {
  innerDigest: string;
  supervisorDigest: string;
  runtimeHashes: Awaited<ReturnType<typeof seedRuntimeAndImages>>;
}): StageManifest["runtime"] {
  return {
    nodeBinaryPath: "runtime/bin/node",
    nodeBinarySha256: options.runtimeHashes.nodeBinSha,
    workspaceArchivePath: "runtime/workspace.tar.gz",
    workspaceArchiveSha256: options.runtimeHashes.workspaceArchiveSha,
    innerImage: {
      imageId: options.innerDigest,
      platformDigest: options.innerDigest,
      archivePath: "images/inner.tar",
      archiveSha256: options.runtimeHashes.innerTarSha,
      layers: [`sha256:${"a".repeat(64)}`],
    },
    supervisorImage: {
      imageId: options.supervisorDigest,
      platformDigest: options.supervisorDigest,
      archivePath: "images/supervisor.tar",
      archiveSha256: options.runtimeHashes.supervisorTarSha,
      layers: [`sha256:${"b".repeat(64)}`],
    },
  };
}

/** Assembles a resolved `StageManifest` from seeded runtime and task hashes. */
function _buildSyntheticManifest(options: {
  innerDigest: string;
  supervisorDigest: string;
  runtimeHashes: Awaited<ReturnType<typeof seedRuntimeAndImages>>;
  verifierDeps: StageManifest["verifierDeps"];
  tasks: StageManifest["tasks"];
}): StageManifest {
  return {
    schemaVersion: 1,
    status: "resolved",
    platform: "linux/arm64",
    platformDigest: `sha256:${"3".repeat(64)}`,
    dockerContext: "colima",
    nodeVersion: "26.15.0",
    pnpmVersion: "10.30.3",
    uvTools: {
      smevals: {
        version: "0.2.0",
        file: "uv-tools/smevals-0.2.0.whl",
        sha256: options.runtimeHashes.smevalsSha,
      },
      harbor: {
        version: "0.30.0",
        file: "uv-tools/harbor-0.30.0.whl",
        sha256: options.runtimeHashes.harborSha,
      },
    },
    runtime: _buildSyntheticRuntimeSection(options),
    verifierDeps: options.verifierDeps,
    tasks: options.tasks,
    reproductionCommands: {
      prepare: "./evals/magpie/runtime/prepare.sh --inputs $INPUTS",
      stage: "pnpm magpie-eval stage --inputs $INPUTS --out $CAMPAIGN",
    },
  };
}

/** Creates the initial synthetic Docker image map for inner + supervisor. */
function _createBaseImageMap(
  innerDigest: string,
  supervisorDigest: string,
): Map<string, DockerImageInfo> {
  return new Map<string, DockerImageInfo>([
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
}

/** Builds a complete, verified synthetic offline staging directory. */
export async function createSyntheticStage(
  prefix: string,
): Promise<SyntheticStageFixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const inputsDir = join(root, "inputs");
  const outDir = join(root, "campaign");
  await mkdirSyntheticInputs(inputsDir);
  const innerDigest = `sha256:${"1".repeat(64)}`;
  const supervisorDigest = `sha256:${"2".repeat(64)}`;
  const imageMap = _createBaseImageMap(innerDigest, supervisorDigest);
  const [runtimeHashes, verifierDeps, seededTasks] = await Promise.all([
    seedRuntimeAndImages(inputsDir),
    seedVerifierFiles(inputsDir),
    seedOuterTasks(inputsDir, imageMap),
  ]);
  const manifest = _buildSyntheticManifest({
    innerDigest,
    supervisorDigest,
    runtimeHashes,
    verifierDeps,
    tasks: seededTasks.tasksManifest,
  });
  const manifestPath = join(inputsDir, "stage.v1.json");
  await writeFile(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`, {
    mode: 0o644,
  });
  return {
    root,
    inputsDir,
    outDir,
    manifestPath,
    manifest,
    ..._createSyntheticRunners(imageMap, seededTasks.expectedTaskHashes),
    ollamaVersions: { server: "0.41.2", client: "0.41.5" },
  };
}

/** Runs `stageInputs` against a synthetic fixture with optional overrides. */
export function runStageWithFixture(
  fixture: Readonly<SyntheticStageFixture>,
  overrides: Partial<StageInputsOptions> = {},
): Promise<Campaign> {
  return stageInputs({
    inputs: fixture.inputsDir,
    out: fixture.outDir,
    manifestPath: fixture.manifestPath,
    repoRoot: REPO_ROOT,
    dockerInspector: fixture.dockerInspector,
    taskVerifier: fixture.taskVerifier,
    controlRunner: fixture.controlRunner,
    suiteControls: fixture.suiteControls,
    ollamaVersions: fixture.ollamaVersions,
    prepareStagedCache: async () => {},
    ...overrides,
  });
}

/** Creates a real staged minimal workspace tarball for live L1 tests. */
export async function createMinimalWorkspaceArchive(
  tempRoot: string,
): Promise<{ inputsDir: string; archivePath: string }> {
  const inputsDir = join(tempRoot, "inputs");
  const sourceWorkspace = join(tempRoot, "ws-src");
  await mkdir(join(inputsDir, "runtime", "bin"), { recursive: true });
  execFileSync("bash", [PREPARE_SH, "--stage-workspace-src", sourceWorkspace]);
  const archivePath = join(inputsDir, "runtime", "workspace.tar.gz");
  execFileSync("tar", ["-czf", archivePath, "-C", sourceWorkspace, "."], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  return { inputsDir, archivePath };
}

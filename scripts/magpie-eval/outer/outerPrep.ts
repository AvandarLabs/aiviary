import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../baseline/baseline.ts";
import { hashDirectoryTree } from "../fixtures/fixtures.ts";
import { loadOuterTasks, SLOT_SCHEMA } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import { pathExistsNoFollow } from "../shared/fsNoFollow.ts";
import {
  linkDockerComposePlugin,
  getDockerComposePluginPathFromEnv,
  getDockerHostFromEnv,
  getUvPythonInstallDirFromEnv,
} from "../supervisor/docker.ts";
import type { OuterControlHandle } from "./controlPlane.ts";
import { stripHarborCanary, verifyOuterJobConfig } from "./outerManifest.ts";
import { createSlotOuterControl } from "./outerSlot.ts";
import {
  assertCanonicalOuterDir,
  DEFAULT_REPO_ROOT,
  readCanonicalRegularFile,
} from "./outerTypes.ts";
import type { RunOuterOptions } from "./outerTypes.ts";

/** Prepared outer run context ready for native Harbor process execution. */
export type PreparedOuterRun = {
  slot: Slot;
  expectedHarborRef: string;
  jobName: string;
  repoRoot: string;
  outerDir: string;
  jobConfigPath: string;
  canonicalTaskDir: string;
  canonicalJobs: string;
  instructionBytes: Buffer;
  instructionSha256: string;
  expectedStrippedSha256: string;
  verifierHash: string;
  control: OuterControlHandle;
  emptyHome: string;
  relayPort: number;
  relayToken: string;
  outerProjectToken: string;
  dockerHost: string | undefined;
  uvPythonInstallDir: string | undefined;
};

/** Validates slot, local job/compose pins, fresh job dir, and roots. */
async function _validateOuterPaths(options: Readonly<RunOuterOptions>) {
  const slot = SLOT_SCHEMA.parse(options.slot);
  if (slot.tier !== "outer") {
    throw new Error(
      `runOuter requires an outer slot, got tier '${slot.tier}'.`,
    );
  }
  const repoRoot = await realpath(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const outerTask = loadOuterTasks(repoRoot).tasks.find((task) => {
    return task.id === slot.task;
  });
  if (outerTask === undefined) {
    throw new Error(`Outer slot references unknown outer task '${slot.task}'.`);
  }
  const outerDir = join(repoRoot, "evals", "magpie", "outer");
  const jobConfigPath = options.jobConfigPath ?? join(outerDir, "job.yaml");
  const composePath = options.composePath ?? join(outerDir, "compose.yaml");
  await verifyOuterJobConfig({ jobConfigPath, composePath });
  const [canonicalTaskDir, canonicalJobs] = await Promise.all([
    assertCanonicalOuterDir(options.taskDir, "taskDir"),
    assertCanonicalOuterDir(options.jobs, "jobs dir"),
  ]);
  const jobName = `${slot.pairId}-${slot.arm}`;
  if (await pathExistsNoFollow(join(canonicalJobs, jobName))) {
    throw new Error(
      `Outer Harbor job directory already exists for slot ${jobName}.`,
    );
  }
  return {
    slot,
    expectedHarborRef: outerTask.harborRef,
    jobName,
    repoRoot,
    outerDir,
    jobConfigPath,
    canonicalTaskDir,
    canonicalJobs,
  };
}

/** Allocates a free host TCP port for the per-slot authenticated relay. */
async function _reserveEphemeralRelayPort(): Promise<number> {
  const probe = createServer();
  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      probe.once("error", rejectPromise);
      probe.listen(0, "0.0.0.0", () => {
        probe.off("error", rejectPromise);
        resolvePromise();
      });
    });
    const address = probe.address();
    if (address === null || typeof address === "string") {
      throw new Error("Failed to allocate host TCP relay port.");
    }
    return address.port;
  } finally {
    await new Promise<void>((resolvePromise) => {
      probe.close(() => {
        resolvePromise();
      });
    });
  }
}

/** Loads optional host Docker/uv settings for outer Harbor invocations. */
async function _loadOuterHostTools(options: Readonly<RunOuterOptions>) {
  const isLive = options.runProcess === undefined;
  const [dockerHost, uvPythonInstallDir, dockerComposePluginPath] =
    await Promise.all([
      options.dockerHost !== undefined
        ? getDockerHostFromEnv({ explicit: options.dockerHost })
        : isLive
          ? getDockerHostFromEnv()
          : Promise.resolve(undefined),
      options.uvPythonInstallDir !== undefined
        ? getUvPythonInstallDirFromEnv({ explicit: options.uvPythonInstallDir })
        : isLive
          ? getUvPythonInstallDirFromEnv()
          : Promise.resolve(undefined),
      options.dockerComposePluginPath !== undefined
        ? getDockerComposePluginPathFromEnv({
            explicit: options.dockerComposePluginPath,
          })
        : isLive
          ? getDockerComposePluginPathFromEnv()
          : Promise.resolve(undefined),
    ]);
  return { dockerHost, uvPythonInstallDir, dockerComposePluginPath };
}

/** Creates private `emptyHome` and links `docker-compose` when resolved. */
async function _createOuterEmptyHome(
  dockerComposePluginPath?: string,
): Promise<string> {
  const emptyHome = await realpath(
    await mkdtemp(join(tmpdir(), "magpie-harbor-home-")),
  );
  await chmod(emptyHome, 0o700);
  if (dockerComposePluginPath === undefined) {
    return emptyHome;
  }
  try {
    await linkDockerComposePlugin(emptyHome, dockerComposePluginPath);
    return emptyHome;
  } catch (error: unknown) {
    await rm(emptyHome, { recursive: true, force: true });
    throw error;
  }
}

/** Loads instruction bytes, verifier hash, relay port, and host tool paths. */
async function _loadOuterPrepInputs(
  options: Readonly<RunOuterOptions>,
  canonicalTaskDir: string,
) {
  const [instructionBytes, hostTools, testsTree, relayPort] = await Promise.all(
    [
      readCanonicalRegularFile(
        join(canonicalTaskDir, "instruction.md"),
        "instruction.md",
      ),
      _loadOuterHostTools(options),
      hashDirectoryTree(join(canonicalTaskDir, "tests")),
      options.slotOptions?.relayListenPort !== undefined
        ? Promise.resolve(options.slotOptions.relayListenPort)
        : _reserveEphemeralRelayPort(),
    ],
  );
  return { instructionBytes, hostTools, testsTree, relayPort };
}

/** Prepares validated outer slot, hashes, empty HOME, and control server. */
export async function prepareOuterRun(
  options: Readonly<RunOuterOptions>,
): Promise<PreparedOuterRun> {
  const paths = await _validateOuterPaths(options);
  const { instructionBytes, hostTools, testsTree, relayPort } =
    await _loadOuterPrepInputs(options, paths.canonicalTaskDir);
  const expectedStrippedSha256 = sha256Hex(
    stripHarborCanary(instructionBytes.toString("utf8")),
  );
  const relayToken =
    options.slotOptions?.relayAuthToken ?? randomBytes(24).toString("hex");
  const outerProjectToken = `magpie-outer-${randomBytes(8).toString("hex")}`;
  const emptyHome = await _createOuterEmptyHome(
    hostTools.dockerComposePluginPath,
  );
  try {
    const control = await createSlotOuterControl({
      runOptions: options,
      slot: paths.slot,
      repoRoot: paths.repoRoot,
      outerDir: paths.outerDir,
      relayPort,
      relayToken,
      instructionBytes,
      expectedStrippedSha256,
    });
    return {
      ...paths,
      instructionBytes,
      instructionSha256: sha256Hex(instructionBytes),
      expectedStrippedSha256,
      verifierHash: testsTree.treeHash,
      control,
      emptyHome,
      relayPort,
      relayToken,
      outerProjectToken,
      dockerHost: hostTools.dockerHost,
      uvPythonInstallDir: hostTools.uvPythonInstallDir,
    };
  } catch (error: unknown) {
    await rm(emptyHome, { recursive: true, force: true });
    throw error;
  }
}

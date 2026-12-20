import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Arm } from "../barePi/barePi.ts";
import type { Slot } from "../schedule/schedule.ts";
import {
  assertCanonicalDirectory,
  getErrorCode,
  readRegularNoFollow,
} from "../shared/fsNoFollow.ts";
import type {
  RunSlotOptions,
  RunSlotResult,
} from "../supervisor/supervisor.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
export const HARBOR_PIN = "harbor@0.30.0" as const;
export const AGENT_IMPORT = "magpie_harbor:MagpieAgent" as const;
export const DEFAULT_CAMPAIGN_ID = "run-outer00" as const;
export const DEFAULT_CONFIG_ID = "0".repeat(64);
export const CONTROL_SOCKET_ENV = "MAGPIE_OUTER_CONTROL_SOCKET" as const;
export const CONTROL_TOKEN_ENV = "MAGPIE_OUTER_CONTROL_TOKEN" as const;
export const INSTRUCTION_SHA_ENV = "MAGPIE_OUTER_INSTRUCTION_SHA256" as const;
export const OUTER_SLOT_ID_ENV = "MAGPIE_OUTER_SLOT_ID" as const;
export const OUTER_SLOT_LABEL_KEY = "dev.avandar.magpie.outer_slot" as const;
export const CONTAINER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const IMAGE_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
export const DEFAULT_HARBOR_TIMEOUT_MS = 3_600_000;

/** Process invocation contract passed to native `uvx harbor` runners. */
export type OuterProcessInvocation = {
  command: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  signal?: AbortSignal;
};

/** Result of executing one native `uvx harbor` invocation. */
export type OuterProcessResult = {
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  creatorsStopped?: boolean;
};

/** Optional bounded timing/probe overrides for `spawnHarborProcess`. */
export type SpawnHarborProcessOptions = {
  abortKillGraceMs?: number;
  groupExitTimeoutMs?: number;
  checkGroupAlive?: (pgid: number) => boolean;
};

/** Injectable native Harbor CLI runner (defaults to spawning `uvx`). */
export type OuterProcessRunner = (
  invocation: Readonly<OuterProcessInvocation>,
) => Promise<OuterProcessResult>;

/** Control message exchanged between `MagpieAgent` and the host supervisor. */
export type OuterControlClientRequest =
  | {
      op: "setup";
      token: string;
      arm: string;
      model: string;
      containerId: string;
    }
  | {
      op: "run";
      token: string;
      arm: string;
      model: string;
      containerId: string;
      instructionSha256: string;
      startNs: string;
    }
  | {
      op: "cancel";
      token: string;
      arm: string;
      model: string;
      containerId: string;
    };

/** Options for building validated `uvx --offline harbor@0.30.0 run` argv. */
export type BuildHarborRunArgvOptions = {
  taskDir: string;
  arm: Arm;
  jobConfig: string;
  jobName: string;
  jobsDir: string;
};

/** Options for building sterile Harbor tooling environment. */
export type BuildHarborToolEnvOptions = {
  emptyHome: string;
  uvCacheDir: string;
  uvPythonInstallDir?: string;
  uvToolDir?: string;
  moduleRoot: string;
  controlSocket: string;
  controlToken: string;
  instructionSha256: string;
  taskImage?: string;
  supervisorImage?: string;
  stagedRuntime?: string;
  stagedNode?: string;
  relayPort?: number;
  relayToken?: string;
  outerSlotId?: string;
  path?: string;
  dockerHost?: string;
};

/** Context passed when confirming deletion of a Harbor Compose project. */
export type ConfirmOuterProjectDeletedContext = {
  slotToken: string;
  jobName: string;
  jobsDir: string;
  containerId?: string;
  dockerHost?: string;
  toolPath?: string;
  execDocker?: (argv: readonly string[]) => Promise<string>;
};

/** Metadata reported when registering outer Harbor teardown before spawn. */
export type OuterTeardownMetadata = {
  outerProjectToken: string;
  jobName: string;
};

/** Options for validating local `job.yaml` and `compose.yaml` before run. */
export type VerifyOuterJobConfigOptions = {
  jobConfigPath: string;
  composePath: string;
};

/** Parsed verifier pytest / CTRF test collection counts. */
export type VerifierTestCounts = {
  collected: number;
  passed: number;
  failed: number;
  skipped?: number;
  other?: number;
};

/** Options accepted by `runOuter`. */
export type RunOuterOptions = {
  slot: Readonly<Slot>;
  taskDir: string;
  jobs: string;
  campaignId?: string;
  configId?: string;
  attemptGroup?: number;
  actualOrder?: number;
  repoRoot?: string;
  jobConfigPath?: string;
  composePath?: string;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  uvToolDir?: string;
  toolPath?: string;
  dockerHost?: string;
  dockerComposePluginPath?: string;
  taskImage?: string;
  supervisorImage?: string;
  stagedRuntime?: string;
  stagedNode?: string;
  verifierReplayBundleDir?: string;
  slotOptions?: Partial<RunSlotOptions>;
  executeSlot?: (
    context: Readonly<{
      containerId: string;
      input: Buffer;
      startNs: bigint;
      deadlineNs?: bigint;
      signal?: AbortSignal;
    }>,
  ) => Promise<RunSlotResult>;
  cancelSlot?: (containerId: string) => Promise<void>;
  revokeRelay?: () => void;
  verifyWorkerAppWritable?: (containerId: string) => Promise<void>;
  installVerifierReplay?: (
    containerId: string,
    bundleDir: string,
  ) => Promise<void>;
  signal?: AbortSignal;
  onTeardownRegistered?: (
    teardown: () => Promise<void>,
    metadata?: Readonly<OuterTeardownMetadata>,
  ) => void | Promise<void>;
  confirmOuterProjectDeleted?: (
    context: Readonly<ConfirmOuterProjectDeletedContext>,
  ) => Promise<void>;
  runProcess?: OuterProcessRunner;
};

/** Asserts `dirPath` is an absolute canonical non-symlink directory. */
export async function assertCanonicalOuterDir(
  dirPath: string,
  label: string,
): Promise<string> {
  if (dirPath === "" || dirPath.includes("\0") || !isAbsolute(dirPath)) {
    throw new Error(`${label} must be a non-empty absolute path.`);
  }
  if (dirPath.split(/[/\\]/).includes("..")) {
    throw new Error(`${label} must not contain traversal segments.`);
  }
  return assertCanonicalDirectory(dirPath, label);
}

/** Reads an existing canonical non-symlink regular file without reopening. */
export async function readCanonicalRegularFile(
  filePath: string,
  label: string,
): Promise<Buffer> {
  const bytes = await readRegularNoFollow(filePath, label);
  const canonical = await realpath(filePath);
  if (canonical !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  return bytes;
}

/** Reads an optional canonical regular file, or `undefined` on ENOENT. */
export async function readOptionalCanonicalUtf8(
  filePath: string,
  label: string,
): Promise<string | undefined> {
  try {
    return (await readCanonicalRegularFile(filePath, label)).toString("utf8");
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

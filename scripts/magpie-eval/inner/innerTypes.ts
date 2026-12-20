import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Arm } from "../barePi/barePi.ts";
import { INNER_FIXTURE_IDS } from "../fixtures/fixtures.ts";
import type { Fixture, InnerFixtureId } from "../fixtures/fixtures.ts";
import { ARM_SCHEMA, SCHEDULE_MODEL } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import type { ResolveDockerMountTempRootOptions } from "../supervisor/docker.ts";
import type {
  RunSlotOptions,
  RunSlotResult,
} from "../supervisor/supervisor.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

/** Default repository root derived from `scripts/magpie-eval/inner`. */
export const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");

/** Pinned `smevals` package specifier executed via `uvx --offline`. */
export const SMEVALS_PIN = "smevals@0.2.0" as const;

/** Default smevals grader name. */
export const DEFAULT_GRADER_NAME = "default" as const;

/** Default campaign ID when callers omit `campaignId`. */
export const DEFAULT_CAMPAIGN_ID = "run-inner00" as const;

/** Default config ID when callers omit `configId`. */
export const DEFAULT_CONFIG_ID = "0".repeat(64);

/** Environment variable holding the private per-slot Unix control socket. */
export const CONTROL_SOCKET_ENV = "MAGPIE_INNER_CONTROL_SOCKET" as const;

/** Environment variable holding the per-slot control authentication token. */
export const CONTROL_TOKEN_ENV = "MAGPIE_INNER_CONTROL_TOKEN" as const;

/** Environment variable holding the canonical smevals runs directory. */
export const CONTROL_RUNS_ENV = "MAGPIE_INNER_RUNS_DIR" as const;

/** Environment variable holding the digest-pinned inner grader image. */
export const GRADER_IMAGE_ENV = "MAGPIE_INNER_GRADER_IMAGE" as const;

/** Environment variable holding the outer-owned grader containers file. */
export const GRADER_CONTAINERS_FILE_ENV =
  "MAGPIE_INNER_GRADER_CONTAINERS_FILE" as const;

/** Environment variable holding the outer-owned grader staging dirs file. */
export const GRADER_STAGING_DIRS_FILE_ENV =
  "MAGPIE_INNER_GRADER_STAGING_DIRS_FILE" as const;

/** Environment variable holding the canonical grader staging mount root. */
export const GRADER_STAGING_ROOT_ENV =
  "MAGPIE_INNER_GRADER_STAGING_ROOT" as const;

/** Environment variable holding the staged Node binary directory. */
export const STAGED_NODE_ENV = "MAGPIE_STAGED_NODE" as const;

/** Maximum byte size accepted on the private per-slot control socket. */
export const MAX_CONTROL_MSG_BYTES = 2 * 1024 * 1024;

/** Default CLI timeout for native `uvx smevals` invocations (15 minutes). */
export const DEFAULT_CLI_TIMEOUT_MS = 900_000;

/** Process invocation contract passed to native `uvx smevals` runners. */
export type NativeProcessInvocation = {
  command: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  signal?: AbortSignal;
  cleanupGraceMs?: number;
  cleanupKillConfirmMs?: number;
};

/** Result of executing one native `uvx smevals` command. */
export type NativeProcessResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
};

/** Injectable native CLI runner (defaults to spawning `uvx`). */
export type NativeProcessRunner = (
  invocation: Readonly<NativeProcessInvocation>,
) => Promise<NativeProcessResult>;

/** Allowlisted numeric counts extracted from `smevals report`. */
export type SmevalsReportCounts = {
  graded: number;
  failed: number;
  ungraded: number;
  stale: number;
};

/** Options for building `uvx --offline smevals@0.2.0 run` argv. */
export type BuildSmevalsRunArgvOptions = {
  evalDir: string;
  arm: Arm;
  task: InnerFixtureId;
  runsDir: string;
};

/** Options for building sterile tooling environment for native `smevals`. */
export type BuildSmevalsToolEnvOptions = {
  emptyHome: string;
  uvCacheDir: string;
  uvPythonInstallDir?: string;
  uvToolDir?: string;
  path?: string;
  dockerHost?: string;
  controlSocket?: string;
  controlToken?: string;
  runsDir?: string;
  graderImageDigest?: string;
  graderContainersFile?: string;
  graderStagingDirsFile?: string;
  graderStagingRoot?: string;
  dockerMountTempRootOptions?: Readonly<ResolveDockerMountTempRootOptions>;
  stagedNode?: string;
};

/** Options accepted by `runInnerRunner`. */
export type RunInnerRunnerOptions = {
  argv?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
  repoRoot?: string;
  writeStdout?: (text: string) => void;
};

/** Options accepted by `runInner`. */
export type RunInnerOptions = {
  slot: Readonly<Slot>;
  runs: string;
  campaignId?: string;
  configId?: string;
  attemptGroup?: number;
  actualOrder?: number;
  repoRoot?: string;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  uvToolDir?: string;
  toolPath?: string;
  dockerHost?: string;
  graderImageDigest?: string;
  stagedNode?: string;
  containerId?: string;
  containerWorkDir?: string;
  syncFixtureToContainer?: (
    context: Readonly<{
      fixture: Readonly<Fixture>;
      stagedHostDir: string;
      containerId: string;
    }>,
  ) => Promise<void>;
  slotOptions?: Partial<RunSlotOptions>;
  executeSlot?: (
    context: Readonly<{ runDir: string }>,
  ) => Promise<RunSlotResult>;
  runProcess?: NativeProcessRunner;
  signal?: AbortSignal;
  onTeardownRegistered?: (
    teardown: () => Promise<void>,
  ) => void | Promise<void>;
  autoRecoverMissingGrade?: boolean;
};

/** Options accepted by `recoverMissingInnerGrade`. */
export type RecoverMissingGradeOptions = {
  evalDir: string;
  runsDir: string;
  runDir: string;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  uvToolDir?: string;
  toolPath?: string;
  dockerHost?: string;
  graderImageDigest?: string;
  stagedNode?: string;
  signal?: AbortSignal;
  onTeardownRegistered?: (
    teardown: () => Promise<void>,
  ) => void | Promise<void>;
  runProcess?: NativeProcessRunner;
};

/** Options accepted by `runNativeSmevalsReport`. */
export type RunNativeSmevalsReportOptions = {
  evalDir: string;
  runsDir: string;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  uvToolDir?: string;
  toolPath?: string;
  dockerHost?: string;
  signal?: AbortSignal;
  onTeardownRegistered?: (
    teardown: () => Promise<void>,
  ) => void | Promise<void>;
  runProcess?: NativeProcessRunner;
};

/** Schema for inbound per-slot runner control requests. */
export const CONTROL_REQUEST_SCHEMA = z.strictObject({
  token: z.string().regex(/^[0-9a-f]{48}$/),
  arm: ARM_SCHEMA,
  model: z.literal(SCHEDULE_MODEL),
  task: z.enum(INNER_FIXTURE_IDS),
  fixture: z.enum(INNER_FIXTURE_IDS),
  prompt: z.string().min(1),
  runDir: z.string().min(1),
});

/** Schema for outbound per-slot control responses. */
export const CONTROL_RESPONSE_SCHEMA = z.strictObject({
  accepted: z.boolean(),
  status: z.enum(["completed", "timed_out", "failed"]),
  exitCode: z.number().int().min(0).max(255),
});

/** Schema for required `SMEVALS_*` and control environment variables. */
export const RUNNER_ENV_SCHEMA = z.strictObject({
  SMEVALS_MODEL: z.literal(SCHEDULE_MODEL),
  SMEVALS_TASK: z.enum(INNER_FIXTURE_IDS),
  SMEVALS_TASK_FIXTURE: z.enum(INNER_FIXTURE_IDS),
  SMEVALS_PROMPT: z.string().min(1),
  SMEVALS_RUN_DIR: z.string().min(1),
  MAGPIE_INNER_CONTROL_SOCKET: z.string().min(1),
  MAGPIE_INNER_CONTROL_TOKEN: z.string().regex(/^[0-9a-f]{48}$/),
  MAGPIE_INNER_RUNS_DIR: z.string().min(1),
});

/** Schema for native smevals `run.yaml` records. */
export const SMEVALS_RUN_YAML_SCHEMA = z.looseObject({
  task: z.union([
    z.enum(INNER_FIXTURE_IDS),
    z.looseObject({ name: z.enum(INNER_FIXTURE_IDS) }),
  ]),
  config: z.looseObject({
    name: ARM_SCHEMA,
    model: z.literal(SCHEDULE_MODEL),
  }),
  exit_code: z.number().int(),
});

/** Schema for individual check entries inside `grade.yaml`. */
export const SMEVALS_CHECK_ENTRY_SCHEMA = z.looseObject({
  checker: z.string().min(1),
  ok: z.boolean().optional(),
  score: z.number().min(0).max(1).nullable().optional(),
  metrics: z.record(z.string(), z.union([z.number(), z.boolean()])).optional(),
  tags: z.array(z.string()).optional(),
});

/** Schema for native smevals `grades/default/grade.yaml` records. */
export const SMEVALS_GRADE_YAML_SCHEMA = z.looseObject({
  outcome: z.enum(["pass", "fail"]),
  score: z.number().min(0).max(1).nullable().optional(),
  tags: z.array(z.string()).optional(),
  checks: z.array(SMEVALS_CHECK_ENTRY_SCHEMA).optional(),
});

/** Validated `run.yaml` record type. */
export type SmevalsRunRecord = z.infer<typeof SMEVALS_RUN_YAML_SCHEMA>;

/** Validated `grade.yaml` record type. */
export type SmevalsGradeRecord = z.infer<typeof SMEVALS_GRADE_YAML_SCHEMA>;

/** Validated runner control request payload. */
export type ControlRequest = z.infer<typeof CONTROL_REQUEST_SCHEMA>;

/** Validated parent control response payload. */
export type ControlResponse = z.infer<typeof CONTROL_RESPONSE_SCHEMA>;

/** Mutable single-slot dispatch state tracked by the control server. */
export type ControlServerState = {
  dispatched: boolean;
  runDir?: string;
  slotResult?: RunSlotResult;
};

/** Handle for an active private per-slot Unix control server. */
export type ControlServerHandle = {
  socketPath: string;
  token: string;
  getState: () => ControlServerState;
  close: () => Promise<void>;
};

/** Options for starting a private per-slot Unix control server. */
export type ControlServerOptions = {
  slot: Readonly<Slot>;
  fixture: Readonly<Fixture>;
  canonicalRuns: string;
  executeSlot: (
    context: Readonly<{ runDir: string }>,
  ) => Promise<RunSlotResult>;
};

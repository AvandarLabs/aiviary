import { z } from "zod";
import { INNER_FIXTURE_IDS } from "../fixtures/fixtures.ts";
import type { Fixture, InnerFixtureId } from "../fixtures/fixtures.ts";
import { INNER_VERIFIER_SECONDS } from "../schedule/schedule.ts";
import type { SupervisorDockerDriver } from "../supervisor/docker.ts";

/** Default single offline grading ceiling in milliseconds (60 seconds). */
export const DEFAULT_GRADING_CEILING_MS = INNER_VERIFIER_SECONDS * 1000;

/** Private supervisor scratch subdirectory holding a validated snapshot. */
export const SNAPSHOT_DIR_NAME = ".magpie-snapshot" as const;

/** Metadata filename inside `.magpie-snapshot`. */
export const SNAPSHOT_META_FILE = "snapshot.json" as const;

/** Validated submission bytes filename inside `.magpie-snapshot`. */
export const SNAPSHOT_BYTES_FILE = "submission.bin" as const;

/** Sentinel emitted by the grading container entrypoint once running. */
export const GRADER_READY_SENTINEL = "__MAGPIE_GRADER_READY__" as const;

/**
 * Env var holding the outer-owned file tracking launched grading containers.
 */
export const GRADER_CONTAINERS_FILE_ENV =
  "MAGPIE_INNER_GRADER_CONTAINERS_FILE" as const;

/** Env var holding the outer-owned file tracking host grading staging dirs. */
export const GRADER_STAGING_DIRS_FILE_ENV =
  "MAGPIE_INNER_GRADER_STAGING_DIRS_FILE" as const;

/** Env var holding the canonical parent-resolved host staging mount root. */
export const GRADER_STAGING_ROOT_ENV =
  "MAGPIE_INNER_GRADER_STAGING_ROOT" as const;

/** Pattern validating Docker container IDs before control calls. */
export const CONTAINER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** Pattern validating lowercase 64-hex SHA-256 digests. */
export const SHA256_RE = /^[0-9a-f]{64}$/;

/** Pattern validating digest-pinned container image references. */
export const IMAGE_DIGEST_RE = /^(?:[a-z0-9._/-]+@)?sha256:[0-9a-f]{64}$/;

/** Maximum submission file size accepted from a task container (1 MiB). */
export const MAX_SUBMISSION_BYTES = 1024 * 1024;

/** Maximum stdout buffer allowed for Docker tree inspection (8 MiB). */
export const MAX_INSPECT_BUFFER_BYTES = 8 * 1024 * 1024;

/** Maximum bytes retained per stdout or stderr stream from a grader. */
export const MAX_GRADING_STREAM_BYTES = 1024 * 1024;

/** Expected TAP test and suite counts per inner fixture ID. */
export const EXPECTED_TEST_COUNTS: Readonly<
  Record<InnerFixtureId, { tests: number; suites: number }>
> = {
  "inclusive-date-filter": { tests: 5, suites: 2 },
  "stable-dedupe": { tests: 5, suites: 2 },
  "csv-quoted-fields": { tests: 6, suites: 2 },
  "cli-exit-status": { tests: 6, suites: 2 },
};

/** Schema for safe scope-violation classification codes. */
export const SCOPE_VIOLATION_SCHEMA = z.enum([
  "path_escape",
  "symlink_forbidden",
  "special_file",
  "hard_link_alias",
  "added_path",
  "removed_path",
  "type_mismatch",
  "mode_changed",
  "uneditable_file_modified",
  "submission_invalid",
]);

/** Safe scope-violation classification code recorded in snapshot scratch. */
export type ScopeViolationCode = z.infer<typeof SCOPE_VIOLATION_SCHEMA>;

/** Schema for filesystem entry types inspected in `/app`. */
export const ENTRY_TYPE_SCHEMA = z.enum([
  "file",
  "dir",
  "symlink",
  "fifo",
  "socket",
  "block",
  "char",
  "other",
]);

/** Schema for one inspected filesystem entry inside `/app`. */
export const CONTAINER_ENTRY_SCHEMA = z.strictObject({
  path: z.string(),
  type: ENTRY_TYPE_SCHEMA,
  mode: z.number().int().min(0).max(0o777),
  nlink: z.number().int().min(0),
  dev: z.number().int().nonnegative().optional(),
  ino: z.number().int().nonnegative().optional(),
  bytes: z.number().int().nonnegative().optional(),
  sha256: z.string().regex(SHA256_RE).optional(),
});

/** One inspected filesystem entry inside a stopped agent container `/app`. */
export type ContainerTreeEntry = z.infer<typeof CONTAINER_ENTRY_SCHEMA>;

/** Complete unfollowed tree inventory plus optional validated allowed bytes. */
export type ContainerTreeInspection = {
  entries: ContainerTreeEntry[];
  allowedFileBytes?: Uint8Array;
};

/** Injectable container stop-verification and tree-inspection driver. */
export type SnapshotDriver = {
  confirmStopped: (containerId: string) => Promise<void>;
  inspectContainerTree: (
    containerId: string,
    allowedPath: string,
  ) => Promise<ContainerTreeInspection>;
};

/** Parsed summary counters from `node --test --test-reporter=tap`. */
export type TapSummary = {
  tests: number;
  suites: number;
  pass: number;
  fail: number;
  cancelled: number;
  skipped: number;
  todo: number;
};

/** Parameters passed to an offline grading container execution driver. */
export type GradeContainerInvocation = {
  fixture: Readonly<Fixture>;
  runDir: string;
  submissionBytes: Uint8Array;
  submissionMode: number;
  timeoutMs: number;
  imageDigest?: string;
  nodePathInContainer: string;
  nodeBinDirHost?: string;
  containersFile?: string;
  stagingDirsFile?: string;
  stagingMountRoot?: string;
  signal?: AbortSignal;
};

/** Raw execution result returned by an offline grading container runner. */
export type GradeContainerResult = {
  launcherStarted: boolean;
  timedOut: boolean;
  exitCode: number | null;
  tapOutput: string;
  cleanupFailed?: boolean;
  outputTruncated?: boolean;
};

/** Injectable offline grading container runner (Docker by default). */
export type GradeContainerRunner = (
  invocation: Readonly<GradeContainerInvocation>,
) => Promise<GradeContainerResult>;

/** Options accepted by `snapshotFixture`. */
export type SnapshotFixtureOptions = {
  id: string;
  containerId: string;
  runDir: string;
  driver?: Readonly<SnapshotDriver>;
  supervisorDriver?: Readonly<SupervisorDockerDriver>;
  repoRoot?: string;
};

/** Options accepted by `gradeFixture`. */
export type GradeFixtureOptions = {
  id: string;
  runDir: string;
  runner?: GradeContainerRunner;
  timeoutMs?: number;
  imageDigest?: string;
  nodePathInContainer?: string;
  nodeBinDirHost?: string;
  containersFile?: string;
  stagingDirsFile?: string;
  stagingMountRoot?: string;
  signal?: AbortSignal;
  agentTimedOut?: boolean;
  nativeRunId?: string | null;
  nativeGradeOrTrialId?: string | null;
  repoRoot?: string;
};

/** Options for building the offline grading `docker run` argv array. */
export type BuildGradingContainerArgvOptions = {
  imageDigest: string;
  workDirHost: string;
  nodePathInContainer: string;
  nodeBinDirHost?: string;
  containerName?: string;
};

/** Validated smevals checker output payload and exit status. */
export type CheckerExecutionResult = {
  exitCode: 0 | 1 | 2;
  payload: {
    score?: 0 | 1;
    metrics: Record<string, number | boolean>;
    tags: string[];
  };
};

/** Options accepted by `runInnerChecker`. */
export type RunInnerCheckerOptions = {
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  runner?: GradeContainerRunner;
  timeoutMs?: number;
  imageDigest?: string;
  nodeBinDirHost?: string;
  containersFile?: string;
  stagingDirsFile?: string;
  stagingMountRoot?: string;
  signal?: AbortSignal;
  repoRoot?: string;
};

/** Mutable bounded UTF-8 capture buffer preventing unbounded memory growth. */
export type BoundedStreamBuffer = {
  text: string;
  bytes: number;
  truncated: boolean;
  pendingBytes?: Uint8Array;
};

/** Schema for persisted `.magpie-snapshot/snapshot.json` records. */
export const SNAPSHOT_RECORD_SCHEMA = z.discriminatedUnion("scopeValid", [
  z.strictObject({
    schemaVersion: z.literal(1),
    id: z.enum(INNER_FIXTURE_IDS),
    allowedPath: z.string().min(1),
    publicTreeHash: z.string().regex(SHA256_RE),
    verifierHash: z.string().regex(SHA256_RE),
    taskDigest: z.string().regex(SHA256_RE),
    scopeValid: z.literal(false),
    violations: z.array(SCOPE_VIOLATION_SCHEMA).min(1),
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    id: z.enum(INNER_FIXTURE_IDS),
    allowedPath: z.string().min(1),
    publicTreeHash: z.string().regex(SHA256_RE),
    verifierHash: z.string().regex(SHA256_RE),
    taskDigest: z.string().regex(SHA256_RE),
    scopeValid: z.literal(true),
    violations: z.tuple([]),
    submissionSha256: z.string().regex(SHA256_RE),
    submissionBytes: z.number().int().min(0).max(MAX_SUBMISSION_BYTES),
    submissionMode: z.number().int().min(0).max(0o777),
  }),
]);

/** Validated snapshot metadata record stored in `.magpie-snapshot`. */
export type SnapshotRecord = z.infer<typeof SNAPSHOT_RECORD_SCHEMA>;

/** Schema for JSON stdout emitted by `CONTAINER_TREE_INSPECT_SCRIPT`. */
export const DOCKER_INSPECT_OUTPUT_SCHEMA = z.strictObject({
  entries: z.array(CONTAINER_ENTRY_SCHEMA),
  allowedFileBase64: z.string().nullable(),
});

/** Schema for smevals environment variables consumed by `runInnerChecker`. */
export const CHECKER_ENV_SCHEMA = z.strictObject({
  runDir: z.string().min(1),
  task: z.enum(INNER_FIXTURE_IDS),
  fixture: z.enum(INNER_FIXTURE_IDS).optional(),
  imageDigest: z.string().regex(IMAGE_DIGEST_RE).optional(),
  nodeBinDirHost: z.string().min(1).optional(),
  containersFile: z.string().min(1).optional(),
  stagingDirsFile: z.string().min(1).optional(),
  stagingMountRoot: z.string().min(1).optional(),
});

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { EVAL_NODE_PATH } from "../barePi/barePi.ts";
import { sha256Hex } from "../baseline/baseline.ts";
import { GRADE_SCHEMA } from "../evidence/schemas.ts";
import type { Grade, ObservedCount, ReasonCode } from "../evidence/schemas.ts";
import {
  INNER_FIXTURE_IDS,
  loadFixture,
  stagePublicFixture,
} from "../fixtures/fixtures.ts";
import type {
  Fixture,
  InnerFixtureId,
  TreeEntryDigest,
} from "../fixtures/fixtures.ts";
import { INNER_VERIFIER_SECONDS } from "../schedule/schedule.ts";
import {
  buildDockerControlArgv,
  WORKER_UID_GID,
} from "../supervisor/docker.ts";
import type { SupervisorDockerDriver } from "../supervisor/docker.ts";
import { stopSlot } from "../supervisor/supervisor.ts";

const execFileAsync = promisify(execFile);

/** Default single offline grading ceiling in milliseconds (60 seconds). */
export const DEFAULT_GRADING_CEILING_MS = INNER_VERIFIER_SECONDS * 1000;

/** Private supervisor scratch subdirectory holding a validated snapshot. */
export const SNAPSHOT_DIR_NAME = ".magpie-snapshot" as const;

const SNAPSHOT_META_FILE = "snapshot.json" as const;
const SNAPSHOT_BYTES_FILE = "submission.bin" as const;
const GRADER_READY_SENTINEL = "__MAGPIE_GRADER_READY__" as const;
const CONTAINER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const IMAGE_DIGEST_RE = /^(?:[a-z0-9._/-]+@)?sha256:[0-9a-f]{64}$/;
const MAX_SUBMISSION_BYTES = 1024 * 1024;
const MAX_INSPECT_BUFFER_BYTES = 8 * 1024 * 1024;

/** Maximum bytes retained per stdout or stderr stream from a grading container. */
export const MAX_GRADING_STREAM_BYTES = 1024 * 1024;

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

const EXCLUSIVE_WRITE_FLAGS =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_WRONLY |
  (constants.O_NOFOLLOW ?? 0);

const EXPECTED_TEST_COUNTS: Readonly<
  Record<InnerFixtureId, { tests: number; suites: number }>
> = {
  "inclusive-date-filter": { tests: 5, suites: 2 },
  "stable-dedupe": { tests: 5, suites: 2 },
  "csv-quoted-fields": { tests: 6, suites: 2 },
  "cli-exit-status": { tests: 6, suites: 2 },
};

const SCOPE_VIOLATION_SCHEMA = z.enum([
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

const ENTRY_TYPE_SCHEMA = z.enum([
  "file",
  "dir",
  "symlink",
  "fifo",
  "socket",
  "block",
  "char",
  "other",
]);

const CONTAINER_ENTRY_SCHEMA = z.strictObject({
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
};

/** Raw execution result returned by an offline grading container runner. */
export type GradeContainerResult = {
  launcherStarted: boolean;
  timedOut: boolean;
  exitCode: number | null;
  tapOutput: string;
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
  repoRoot?: string;
};

const SNAPSHOT_RECORD_SCHEMA = z.discriminatedUnion("scopeValid", [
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

type SnapshotRecord = z.infer<typeof SNAPSHOT_RECORD_SCHEMA>;

const DOCKER_INSPECT_OUTPUT_SCHEMA = z.strictObject({
  entries: z.array(CONTAINER_ENTRY_SCHEMA),
  allowedFileBase64: z.string().nullable(),
});

const CHECKER_ENV_SCHEMA = z.strictObject({
  runDir: z.string().min(1),
  task: z.enum(INNER_FIXTURE_IDS),
  fixture: z.enum(INNER_FIXTURE_IDS).optional(),
  imageDigest: z.string().regex(IMAGE_DIGEST_RE).optional(),
  nodeBinDirHost: z.string().min(1).optional(),
});

/** Extracts an errno code from an unknown filesystem error. */
function _errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Asserts `dirPath` is a canonical existing non-symlink directory. */
async function _assertCanonicalDir(
  dirPath: string,
  label: string,
): Promise<string> {
  if (dirPath === "" || dirPath.includes("\0") || !isAbsolute(dirPath)) {
    throw new Error(`${label} must be a non-empty absolute path.`);
  }
  if (dirPath.split(/[/\\]/).includes("..")) {
    throw new Error(`${label} must not contain parent traversal segments.`);
  }
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} must be a regular non-symlink directory.`);
  }
  const canonical = await realpath(dirPath);
  if (canonical !== dirPath) {
    throw new Error(`${label} must not traverse symlinks.`);
  }
  return canonical;
}

/** Reads a verified non-symlink regular file without reopening its path. */
async function _readRegularNoFollow(
  filePath: string,
  label: string,
): Promise<{ bytes: Buffer; stats: Stats }> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  const handle = await open(filePath, SAFE_READ_FLAGS);
  try {
    const fdStats = await handle.stat();
    if (
      !fdStats.isFile() ||
      fdStats.dev !== stats.dev ||
      fdStats.ino !== stats.ino
    ) {
      throw new Error(`${label} changed before open.`);
    }
    const bytes = await handle.readFile();
    return { bytes, stats: fdStats };
  } finally {
    await handle.close();
  }
}

/** Atomically writes `bytes` to `dir/fileName` with private mode `0o600`. */
async function _writeAtomicPrivateFile(
  dir: string,
  fileName: string,
  bytes: Uint8Array,
): Promise<void> {
  const targetPath = join(dir, fileName);
  const existing = await lstat(targetPath).catch((error: unknown) => {
    if (_errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  });
  if (
    existing !== undefined &&
    (existing.isSymbolicLink() || !existing.isFile())
  ) {
    throw new Error(`Refusing to overwrite non-regular file ${fileName}.`);
  }
  const tmpPath = join(
    dir,
    `.tmp-${fileName}-${randomBytes(12).toString("hex")}`,
  );
  const handle = await open(tmpPath, EXCLUSIVE_WRITE_FLAGS, 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error: unknown) {
    await handle.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await rename(tmpPath, targetPath);
  } catch (error: unknown) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

/** Classifies a `Stats` object into a strict `ContainerTreeEntry["type"]`. */
function _classifyStatsType(stats: Stats): ContainerTreeEntry["type"] {
  if (stats.isSymbolicLink()) {
    return "symlink";
  }
  if (stats.isFile()) {
    return "file";
  }
  if (stats.isDirectory()) {
    return "dir";
  }
  if (stats.isFIFO()) {
    return "fifo";
  }
  if (stats.isSocket()) {
    return "socket";
  }
  if (stats.isBlockDevice()) {
    return "block";
  }
  if (stats.isCharacterDevice()) {
    return "char";
  }
  return "other";
}

type InspectLocalEntryOptions = {
  rootDir: string;
  fullPath: string;
  allowedPath: string;
  captureAllowed: (bytes: Buffer) => void;
};

/** Reads and hashes a non-aliased regular file, capturing allowed bytes. */
async function _readHashedLocalFile(
  options: Readonly<InspectLocalEntryOptions>,
  baseEntry: Readonly<ContainerTreeEntry>,
): Promise<ContainerTreeEntry> {
  const { bytes } = await _readRegularNoFollow(
    options.fullPath,
    `container entry ${baseEntry.path}`,
  );
  if (baseEntry.path === options.allowedPath) {
    options.captureAllowed(bytes);
  }
  return { ...baseEntry, bytes: bytes.byteLength, sha256: sha256Hex(bytes) };
}

/** Inspects a single non-symlink entry inside `currentDir` without following links. */
async function _inspectLocalEntry(
  options: Readonly<InspectLocalEntryOptions>,
): Promise<ContainerTreeEntry[]> {
  const relPosix = relative(options.rootDir, options.fullPath)
    .split(sep)
    .join("/");
  let stats: Stats;
  try {
    stats = await lstat(options.fullPath);
  } catch (error: unknown) {
    const code = _errorCode(error);
    if (code === "EACCES" || code === "EPERM") {
      return [{ path: relPosix, type: "other", mode: 0, nlink: 0 }];
    }
    throw error;
  }
  const type = _classifyStatsType(stats);
  const baseEntry: ContainerTreeEntry = {
    path: relPosix,
    type,
    mode: stats.mode & 0o777,
    nlink: stats.nlink,
    dev: stats.dev,
    ino: stats.ino,
  };
  if (type === "dir") {
    const children = await _walkLocalTree(
      options.rootDir,
      options.fullPath,
      options.allowedPath,
      options.captureAllowed,
    );
    return [baseEntry, ...children];
  }
  if (
    type !== "file" ||
    stats.nlink !== 1 ||
    stats.size > MAX_SUBMISSION_BYTES
  ) {
    return [baseEntry];
  }
  return _tryReadHashedLocalFile(options, baseEntry);
}

/** Reads a local regular file, returning unhashed entry on EACCES/EPERM. */
async function _tryReadHashedLocalFile(
  options: Readonly<InspectLocalEntryOptions>,
  baseEntry: Readonly<ContainerTreeEntry>,
): Promise<ContainerTreeEntry[]> {
  try {
    return [await _readHashedLocalFile(options, baseEntry)];
  } catch (error: unknown) {
    const code = _errorCode(error);
    if (code === "EACCES" || code === "EPERM") {
      return [baseEntry];
    }
    throw error;
  }
}

/** Recursively walks `currentDir` without following symlinks. */
async function _walkLocalTree(
  rootDir: string,
  currentDir: string,
  allowedPath: string,
  captureAllowed: (bytes: Buffer) => void,
): Promise<ContainerTreeEntry[]> {
  let dirents;
  try {
    dirents = await readdir(currentDir, { withFileTypes: true });
  } catch (error: unknown) {
    const code = _errorCode(error);
    if (code === "EACCES" || code === "EPERM") {
      return [];
    }
    throw error;
  }
  const sorted = [...dirents].sort((left, right) => {
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
  });
  const nested = await Promise.all(
    sorted.map((entry) => {
      return _inspectLocalEntry({
        rootDir,
        fullPath: join(currentDir, entry.name),
        allowedPath,
        captureAllowed,
      });
    }),
  );
  return nested.flat();
}

/**
 * Inspects a local directory tree without following symlinks or hard links,
 * capturing regular bytes only for `allowedPath`.
 *
 * @param rootDir Canonical root directory representing `/app`.
 * @param allowedPath Sole editable relative POSIX path.
 * @returns Full tree inventory and optional validated bytes for `allowedPath`.
 */
export async function inspectLocalDirectoryTree(
  rootDir: string,
  allowedPath: string,
): Promise<ContainerTreeInspection> {
  const canonicalRoot = await _assertCanonicalDir(rootDir, "container root");
  let allowedFileBytes: Buffer | undefined;
  const entries = await _walkLocalTree(
    canonicalRoot,
    canonicalRoot,
    allowedPath,
    (bytes) => {
      allowedFileBytes = bytes;
    },
  );
  return { entries, allowedFileBytes };
}

/** Container-side read-only Node inspector script (never runs `/app` code). */
export const CONTAINER_TREE_INSPECT_SCRIPT = [
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  'const crypto = require("node:crypto");',
  "const root = process.argv[1];",
  "const allowed = process.argv[2];",
  `const maxBytes = ${MAX_SUBMISSION_BYTES};`,
  "const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);",
  "const entries = [];",
  "let allowedFileBase64 = null;",
  "const isPermErr = (e) => Boolean(e && (e.code === 'EACCES' || e.code === 'EPERM'));",
  "const classify = (s) => s.isSymbolicLink() ? 'symlink' : s.isFile() ? 'file' : s.isDirectory() ? 'dir' : s.isFIFO() ? 'fifo' : s.isSocket() ? 'socket' : s.isBlockDevice() ? 'block' : s.isCharacterDevice() ? 'char' : 'other';",
  "const walk = (cur) => {",
  "  let names;",
  "  try { names = fs.readdirSync(cur).sort(); } catch (err) { if (isPermErr(err)) return; throw err; }",
  "  for (const name of names) {",
  "    const full = path.join(cur, name);",
  "    const rel = path.relative(root, full).split(path.sep).join('/');",
  "    let st;",
  "    try { st = fs.lstatSync(full); } catch (err) { if (isPermErr(err)) { entries.push({ path: rel, type: 'other', mode: 0, nlink: 0 }); continue; } throw err; }",
  "    const type = classify(st);",
  "    const rec = { path: rel, type, mode: st.mode & 0o777, nlink: st.nlink, dev: st.dev, ino: st.ino };",
  "    if (type === 'dir') { entries.push(rec); walk(full); continue; }",
  "    if (type === 'file' && st.nlink === 1 && st.size <= maxBytes) {",
  "      let fd;",
  "      try { fd = fs.openSync(full, flags); } catch (err) { if (isPermErr(err)) { entries.push(rec); continue; } throw err; }",
  "      try {",
  "        const fst = fs.fstatSync(fd);",
  "        if (fst.isFile() && fst.dev === st.dev && fst.ino === st.ino && fst.nlink === 1) {",
  "          const buf = fs.readFileSync(fd);",
  "          rec.bytes = buf.byteLength;",
  "          rec.sha256 = crypto.createHash('sha256').update(buf).digest('hex');",
  "          if (rel === allowed) { allowedFileBase64 = buf.toString('base64'); }",
  "        }",
  "      } finally { fs.closeSync(fd); }",
  "    }",
  "    entries.push(rec);",
  "  }",
  "};",
  "walk(root);",
  "process.stdout.write(JSON.stringify({ entries, allowedFileBase64 }));",
].join("\n");

/** Builds the default Docker `SnapshotDriver` using `stopSlot` and `docker exec`. */
function _createDefaultSnapshotDriver(
  supervisorDriver?: Readonly<SupervisorDockerDriver>,
): SnapshotDriver {
  return {
    confirmStopped: async (containerId) => {
      await stopSlot(containerId, { driver: supervisorDriver });
    },
    inspectContainerTree: async (containerId, allowedPath) => {
      const argv = buildDockerControlArgv(containerId, [
        EVAL_NODE_PATH,
        "-e",
        CONTAINER_TREE_INSPECT_SCRIPT,
        "/app",
        allowedPath,
      ]);
      const { stdout } = await execFileAsync("docker", argv, {
        maxBuffer: MAX_INSPECT_BUFFER_BYTES,
      });
      const parsed = DOCKER_INSPECT_OUTPUT_SCHEMA.parse(JSON.parse(stdout));
      return {
        entries: parsed.entries,
        allowedFileBytes:
          parsed.allowedFileBase64 === null
            ? undefined
            : Buffer.from(parsed.allowedFileBase64, "base64"),
      };
    },
  };
}

/** Returns true iff `relPath` is a safe clean relative POSIX path inside `/app`. */
function _isSafeRelativePosixPath(relPath: string): boolean {
  if (
    relPath === "" ||
    relPath.startsWith("/") ||
    relPath.endsWith("/") ||
    relPath.includes("\\") ||
    relPath.includes("\0")
  ) {
    return false;
  }
  return relPath.split("/").every((segment) => {
    return segment !== "" && segment !== "." && segment !== "..";
  });
}

/** Checks entry-level safety (escapes, symlinks, special files, hard links). */
function _collectEntrySafetyViolations(
  entries: readonly ContainerTreeEntry[],
  violations: Set<ScopeViolationCode>,
): Map<string, ContainerTreeEntry> {
  const byPath = new Map<string, ContainerTreeEntry>();
  const seenInodes = new Set<string>();
  entries.forEach((entry) => {
    if (!_isSafeRelativePosixPath(entry.path)) {
      violations.add("path_escape");
      return;
    }
    if (byPath.has(entry.path)) {
      violations.add("added_path");
    }
    byPath.set(entry.path, entry);
    if (entry.type === "symlink") {
      violations.add("symlink_forbidden");
    } else if (entry.type !== "file" && entry.type !== "dir") {
      violations.add("special_file");
    }
    if (entry.type === "file" && entry.nlink > 1) {
      violations.add("hard_link_alias");
    }
    if (entry.dev !== undefined && entry.ino !== undefined) {
      const inodeKey = `${entry.dev}:${entry.ino}`;
      if (seenInodes.has(inodeKey)) {
        violations.add("hard_link_alias");
      }
      seenInodes.add(inodeKey);
    }
  });
  return byPath;
}

/** Compares inspected entries against Task 10 `fixture.publicTree`. */
function _compareEntryAgainstExpected(
  expected: Readonly<TreeEntryDigest>,
  actual: Readonly<ContainerTreeEntry> | undefined,
  allowedPath: string,
  violations: Set<ScopeViolationCode>,
): void {
  if (actual === undefined) {
    violations.add("removed_path");
    return;
  }
  if (actual.type !== expected.type) {
    violations.add("type_mismatch");
    return;
  }
  if (actual.mode !== expected.mode) {
    violations.add("mode_changed");
  }
  if (expected.type === "file" && expected.path !== allowedPath) {
    if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) {
      violations.add("uneditable_file_modified");
    }
  }
}

/** Validates complete stopped container tree against Task 10 inventory. */
function _validateContainerTree(
  fixture: Readonly<Fixture>,
  inspection: Readonly<ContainerTreeInspection>,
): {
  violations: ScopeViolationCode[];
  allowedEntry?: ContainerTreeEntry;
} {
  const violations = new Set<ScopeViolationCode>();
  const byPath = _collectEntrySafetyViolations(inspection.entries, violations);
  const expectedPaths = new Set(
    fixture.publicTree.map((item) => {
      return item.path;
    }),
  );
  byPath.forEach((_entry, relPath) => {
    if (!expectedPaths.has(relPath)) {
      violations.add("added_path");
    }
  });
  fixture.publicTree.forEach((expected) => {
    _compareEntryAgainstExpected(
      expected,
      byPath.get(expected.path),
      fixture.allowedPath,
      violations,
    );
  });
  const allowedEntry = byPath.get(fixture.allowedPath);
  const bytes = inspection.allowedFileBytes;
  if (
    allowedEntry === undefined ||
    allowedEntry.type !== "file" ||
    bytes === undefined ||
    bytes.byteLength > MAX_SUBMISSION_BYTES ||
    allowedEntry.sha256 !== sha256Hex(bytes)
  ) {
    violations.add("submission_invalid");
  }
  return {
    violations: [...violations].sort(),
    allowedEntry,
  };
}

/** Ensures private `0700` `.magpie-snapshot` directory exists inside `runDir`. */
async function _ensureSnapshotDir(runDir: string): Promise<string> {
  const snapshotDir = join(runDir, SNAPSHOT_DIR_NAME);
  await mkdir(snapshotDir, { recursive: false, mode: 0o700 }).catch(
    (error: unknown) => {
      if (_errorCode(error) !== "EEXIST") {
        throw error;
      }
    },
  );
  await chmod(snapshotDir, 0o700);
  return _assertCanonicalDir(snapshotDir, "snapshot scratch directory");
}

/** Writes a scope-failure snapshot record with no submission bytes. */
async function _writeScopeFailureSnapshot(
  snapshotDir: string,
  fixture: Readonly<Fixture>,
  violations: readonly ScopeViolationCode[],
): Promise<void> {
  await unlink(join(snapshotDir, SNAPSHOT_BYTES_FILE)).catch(() => {});
  const record: SnapshotRecord = SNAPSHOT_RECORD_SCHEMA.parse({
    schemaVersion: 1,
    id: fixture.id,
    allowedPath: fixture.allowedPath,
    publicTreeHash: fixture.publicTreeHash,
    verifierHash: fixture.verifierHash,
    taskDigest: fixture.taskDigest,
    scopeValid: false,
    violations: [...violations],
  });
  await _writeAtomicPrivateFile(
    snapshotDir,
    SNAPSHOT_META_FILE,
    Buffer.from(`${JSON.stringify(record, undefined, 2)}\n`, "utf8"),
  );
}

/** Writes validated regular submission bytes (0600) and metadata snapshot. */
async function _writeValidSnapshot(options: {
  snapshotDir: string;
  fixture: Readonly<Fixture>;
  submissionBytes: Uint8Array;
  submissionMode: number;
}): Promise<void> {
  const bytes = Buffer.from(options.submissionBytes);
  await _writeAtomicPrivateFile(
    options.snapshotDir,
    SNAPSHOT_BYTES_FILE,
    bytes,
  );
  const record: SnapshotRecord = SNAPSHOT_RECORD_SCHEMA.parse({
    schemaVersion: 1,
    id: options.fixture.id,
    allowedPath: options.fixture.allowedPath,
    publicTreeHash: options.fixture.publicTreeHash,
    verifierHash: options.fixture.verifierHash,
    taskDigest: options.fixture.taskDigest,
    scopeValid: true,
    violations: [],
    submissionSha256: sha256Hex(bytes),
    submissionBytes: bytes.byteLength,
    submissionMode: options.submissionMode,
  });
  await _writeAtomicPrivateFile(
    options.snapshotDir,
    SNAPSHOT_META_FILE,
    Buffer.from(`${JSON.stringify(record, undefined, 2)}\n`, "utf8"),
  );
}

/**
 * Inspects a confirmed-stopped inner task container tree against Task 10's
 * pinned inventory without following links, rejecting escapes, symlinks,
 * hard links, special files, mode changes, and out-of-scope edits, then
 * persists validated regular bytes or an explicit scope failure to scratch.
 *
 * @param options Fixture ID, stopped container ID, run directory, and optional driver.
 */
export async function snapshotFixture(
  options: Readonly<SnapshotFixtureOptions>,
): Promise<void> {
  if (!CONTAINER_ID_RE.test(options.containerId)) {
    throw new Error(`Invalid container ID: ${options.containerId}`);
  }
  const fixture = await loadFixture(options.id, options.repoRoot);
  const canonicalRunDir = await _assertCanonicalDir(
    options.runDir,
    "smevals run directory",
  );
  const driver =
    options.driver ?? _createDefaultSnapshotDriver(options.supervisorDriver);
  await driver.confirmStopped(options.containerId);
  const inspection = await driver.inspectContainerTree(
    options.containerId,
    fixture.allowedPath,
  );
  const validated = _validateContainerTree(fixture, inspection);
  const snapshotDir = await _ensureSnapshotDir(canonicalRunDir);
  if (validated.violations.length > 0 || !inspection.allowedFileBytes) {
    await _writeScopeFailureSnapshot(
      snapshotDir,
      fixture,
      validated.violations,
    );
    return;
  }
  await _writeValidSnapshot({
    snapshotDir,
    fixture,
    submissionBytes: inspection.allowedFileBytes,
    submissionMode: validated.allowedEntry?.mode ?? 0o644,
  });
}

/** Validates host bind path syntax for `nodeBinDirHost` (absolute, no colons/traversal). */
function _assertSafeDockerBindPath(hostPath: string, label: string): void {
  if (
    hostPath === "" ||
    hostPath.includes("\0") ||
    hostPath.includes(":") ||
    !isAbsolute(hostPath) ||
    hostPath.split(/[/\\]/).includes("..")
  ) {
    throw new Error(
      `${label} must be an absolute path without colons or traversal segments.`,
    );
  }
}

/** Builds the constant security/isolation flags for offline inner grading. */
const GRADING_ISOLATION_FLAGS = [
  "--network",
  "none",
  "--read-only",
  "--privileged=false",
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges:true",
  "--user",
  WORKER_UID_GID,
  "--tmpfs",
  "/tmp:rw,noexec,nosuid,nodev,mode=0700",
] as const;

/**
 * Builds the `docker run` argv array for a fresh, offline, read-only,
 * unprivileged grading container running `node --test --test-reporter=tap`.
 *
 * @param options Pinned image digest, staged workspace host path, node path, optional name.
 * @returns Direct `docker` argv array (no host shell).
 */
export function buildGradingContainerArgv(
  options: Readonly<BuildGradingContainerArgvOptions>,
): string[] {
  if (!IMAGE_DIGEST_RE.test(options.imageDigest)) {
    throw new Error(
      "Grading container image must be pinned by SHA-256 digest.",
    );
  }
  _assertSafeDockerBindPath(options.workDirHost, "workDirHost");
  if (options.nodeBinDirHost !== undefined) {
    _assertSafeDockerBindPath(options.nodeBinDirHost, "nodeBinDirHost");
  }
  const nameArgs =
    options.containerName !== undefined
      ? ["--name", options.containerName]
      : [];
  const nodeBinArgs =
    options.nodeBinDirHost !== undefined
      ? ["-v", `${options.nodeBinDirHost}:/opt/m2/bin:ro`]
      : [];
  return [
    "run",
    "--rm",
    ...nameArgs,
    ...GRADING_ISOLATION_FLAGS,
    ...nodeBinArgs,
    "-v",
    `${options.workDirHost}:/work:ro`,
    "-w",
    "/work",
    options.imageDigest,
    "sh",
    "-c",
    `printf "${GRADER_READY_SENTINEL}\\n" >&2; exec "$1" --test --test-reporter=tap test/public.test.js test/hidden.test.mjs`,
    "magpie-inner-grade",
    options.nodePathInContainer,
  ];
}

/** Mutable bounded UTF-8 capture buffer preventing unbounded memory growth. */
export type BoundedStreamBuffer = {
  text: string;
  bytes: number;
  truncated: boolean;
};

/**
 * Appends `chunk` into `target` without exceeding `maxBytes`, recording truncation.
 *
 * @param target Mutable bounded capture buffer.
 * @param chunk Incoming UTF-8 byte chunk from child stdout or stderr.
 * @param maxBytes Hard upper byte limit for retained stream content.
 */
export function appendBoundedStreamChunk(
  target: BoundedStreamBuffer,
  chunk: Buffer,
  maxBytes: number = MAX_GRADING_STREAM_BYTES,
): void {
  const remaining = maxBytes - target.bytes;
  if (remaining <= 0) {
    if (chunk.byteLength > 0) {
      target.truncated = true;
    }
    return;
  }
  if (chunk.byteLength > remaining) {
    target.text += chunk.subarray(0, remaining).toString("utf8");
    target.bytes = maxBytes;
    target.truncated = true;
    return;
  }
  target.text += chunk.toString("utf8");
  target.bytes += chunk.byteLength;
}

type GradingStreamState = {
  timedOut: boolean;
  launcherStarted: boolean;
  stdout: BoundedStreamBuffer;
  stderr: BoundedStreamBuffer;
};

/** Drains bounded stdout/stderr from a grading container and tracks readiness. */
function _attachGradingStreams(
  child: ReturnType<typeof spawn>,
  state: GradingStreamState,
): void {
  child.stdout?.on("data", (chunk: Buffer) => {
    appendBoundedStreamChunk(state.stdout, chunk, MAX_GRADING_STREAM_BYTES);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    appendBoundedStreamChunk(state.stderr, chunk, MAX_GRADING_STREAM_BYTES);
    if (
      !state.launcherStarted &&
      state.stderr.text.includes(GRADER_READY_SENTINEL)
    ) {
      state.launcherStarted = true;
    }
  });
}

/** Spawns the fresh offline Docker grading container under one ceiling timer. */
function _spawnGradingDocker(
  argv: readonly string[],
  containerName: string,
  timeoutMs: number,
): Promise<GradeContainerResult> {
  return new Promise((resolvePromise) => {
    const state: GradingStreamState = {
      timedOut: false,
      launcherStarted: false,
      stdout: { text: "", bytes: 0, truncated: false },
      stderr: { text: "", bytes: 0, truncated: false },
    };
    const child = spawn("docker", [...argv], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    _attachGradingStreams(child, state);
    const timer = setTimeout(() => {
      state.timedOut = true;
      void execFileAsync("docker", ["rm", "-f", containerName]).catch(() => {});
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref();
    child.once("error", () => {
      clearTimeout(timer);
      resolvePromise({
        launcherStarted: false,
        timedOut: false,
        exitCode: null,
        tapOutput: "",
      });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        launcherStarted: state.launcherStarted,
        timedOut: state.timedOut,
        exitCode: code,
        tapOutput: state.stdout.text,
      });
    });
  });
}

/** Stages a fresh grading directory (public + validated submission + hidden test). */
async function _stageFreshGradingWorkDir(
  invocation: Readonly<GradeContainerInvocation>,
): Promise<{ stageRoot: string; workDir: string }> {
  const stageRoot = await realpath(
    await mkdtemp(join(tmpdir(), `magpie-grade-${invocation.fixture.id}-`)),
  );
  await chmod(stageRoot, 0o755);
  const workDir = join(stageRoot, "app");
  await stagePublicFixture({
    fixture: invocation.fixture,
    destination: workDir,
  });
  const editableTarget = join(
    workDir,
    ...invocation.fixture.allowedPath.split("/"),
  );
  await writeFile(editableTarget, invocation.submissionBytes, {
    mode: invocation.submissionMode,
  });
  await chmod(editableTarget, invocation.submissionMode);
  const { bytes: hiddenBytes } = await _readRegularNoFollow(
    invocation.fixture.hiddenPath,
    `hidden test ${invocation.fixture.id}`,
  );
  await writeFile(join(workDir, "test", "hidden.test.mjs"), hiddenBytes, {
    mode: 0o644,
  });
  await chmod(join(workDir, "test", "hidden.test.mjs"), 0o644);
  return { stageRoot, workDir };
}

/** Default Docker offline grading container runner (never runs submission on host). */
async function _runInOfflineDockerGrader(
  invocation: Readonly<GradeContainerInvocation>,
): Promise<GradeContainerResult> {
  if (invocation.imageDigest === undefined) {
    return {
      launcherStarted: false,
      timedOut: false,
      exitCode: null,
      tapOutput: "",
    };
  }
  const { stageRoot, workDir } = await _stageFreshGradingWorkDir(invocation);
  const containerName = `magpie-grade-${randomBytes(8).toString("hex")}`;
  try {
    const argv = buildGradingContainerArgv({
      imageDigest: invocation.imageDigest,
      workDirHost: workDir,
      nodePathInContainer: invocation.nodePathInContainer,
      nodeBinDirHost: invocation.nodeBinDirHost,
      containerName,
    });
    return await _spawnGradingDocker(argv, containerName, invocation.timeoutMs);
  } finally {
    await rm(stageRoot, { recursive: true, force: true });
  }
}

/** Extracts the last integer value for a TAP summary counter `# <label> N`. */
function _extractTapCounter(
  lines: readonly string[],
  label: string,
): number | undefined {
  const pattern = new RegExp(`^# ${label} ([0-9]+)$`);
  const matched = lines.reduce<number | undefined>((acc, line) => {
    const hit = pattern.exec(line.trim());
    return hit === null ? acc : Number.parseInt(hit[1] ?? "", 10);
  }, undefined);
  return matched;
}

/**
 * Parses summary test counts from `node --test --test-reporter=tap` output.
 *
 * @param tapOutput Raw UTF-8 TAP output string.
 * @returns Parsed `TapSummary`, or `undefined` when TAP counters are absent.
 */
export function parseNodeTapOutput(tapOutput: string): TapSummary | undefined {
  const lines = tapOutput.split(/\r?\n/);
  const tests = _extractTapCounter(lines, "tests");
  const pass = _extractTapCounter(lines, "pass");
  const fail = _extractTapCounter(lines, "fail");
  if (tests === undefined || pass === undefined || fail === undefined) {
    return undefined;
  }
  return {
    tests,
    suites: _extractTapCounter(lines, "suites") ?? 0,
    pass,
    fail,
    cancelled: _extractTapCounter(lines, "cancelled") ?? 0,
    skipped: _extractTapCounter(lines, "skipped") ?? 0,
    todo: _extractTapCounter(lines, "todo") ?? 0,
  };
}

/** Builds an observed integer evidence count. */
function _observed(value: number): ObservedCount {
  return { status: "observed", value };
}

type BuildGradeOptions = {
  nativeRunId: string | null;
  nativeGradeOrTrialId: string | null;
  collected: ObservedCount;
  passed: ObservedCount;
  failed: ObservedCount;
  verifierStatus: Grade["verifierStatus"];
  outcome: Grade["outcome"];
  reward: number | null;
  timedPass: boolean;
  successAfterTimeout: boolean;
  complete: boolean;
  reasonCodes: ReasonCode[];
};

/** Validates and returns a schema-compliant `Grade` record. */
function _buildGrade(options: Readonly<BuildGradeOptions>): Grade {
  return GRADE_SCHEMA.parse(options);
}

/** Builds an incomplete infrastructure/grader fault `Grade`. */
function _buildIncompleteGrade(
  options: Readonly<{
    nativeRunId: string | null;
    nativeGradeOrTrialId: string | null;
    reasonCode: ReasonCode;
    verifierStatus?: Grade["verifierStatus"];
  }>,
): Grade {
  const unknown: ObservedCount = { status: "unknown", reason: "unobserved" };
  return _buildGrade({
    nativeRunId: options.nativeRunId,
    nativeGradeOrTrialId: options.nativeGradeOrTrialId,
    collected: unknown,
    passed: unknown,
    failed: unknown,
    verifierStatus: options.verifierStatus ?? "error",
    outcome: "incomplete",
    reward: null,
    timedPass: false,
    successAfterTimeout: false,
    complete: false,
    reasonCodes: [options.reasonCode],
  });
}

/** Checks that parsed `SnapshotRecord` matches `fixture` pins. */
function _snapshotMatchesFixture(
  record: Readonly<SnapshotRecord>,
  fixture: Readonly<Fixture>,
): boolean {
  return (
    record.id === fixture.id &&
    record.allowedPath === fixture.allowedPath &&
    record.publicTreeHash === fixture.publicTreeHash &&
    record.verifierHash === fixture.verifierHash &&
    record.taskDigest === fixture.taskDigest
  );
}

/** Reads and verifies `snapshot.json` and optional `submission.bin` from scratch. */
async function _readVerifiedSnapshot(
  runDir: string,
  fixture: Readonly<Fixture>,
): Promise<
  { ok: false } | { ok: true; record: SnapshotRecord; submissionBytes?: Buffer }
> {
  try {
    const canonicalRunDir = await _assertCanonicalDir(runDir, "runDir");
    const snapshotDir = await _assertCanonicalDir(
      join(canonicalRunDir, SNAPSHOT_DIR_NAME),
      "snapshotDir",
    );
    const { bytes: metaBytes } = await _readRegularNoFollow(
      join(snapshotDir, SNAPSHOT_META_FILE),
      "snapshot.json",
    );
    const parsed = SNAPSHOT_RECORD_SCHEMA.safeParse(
      JSON.parse(metaBytes.toString("utf8")),
    );
    if (!parsed.success || !_snapshotMatchesFixture(parsed.data, fixture)) {
      return { ok: false };
    }
    if (!parsed.data.scopeValid) {
      return { ok: true, record: parsed.data };
    }
    const { bytes: submissionBytes } = await _readRegularNoFollow(
      join(snapshotDir, SNAPSHOT_BYTES_FILE),
      "submission.bin",
    );
    if (
      submissionBytes.byteLength !== parsed.data.submissionBytes ||
      sha256Hex(submissionBytes) !== parsed.data.submissionSha256
    ) {
      return { ok: false };
    }
    return { ok: true, record: parsed.data, submissionBytes };
  } catch {
    return { ok: false };
  }
}

type ClassifyContainerResultOptions = {
  fixtureId: InnerFixtureId;
  result: Readonly<GradeContainerResult>;
  agentTimedOut: boolean;
  nativeRunId: string | null;
  nativeGradeOrTrialId: string | null;
};

/** Classifies a zero-exit TAP result against exact expected fixture counts. */
function _classifyPassingTap(
  options: Readonly<ClassifyContainerResultOptions>,
  tap: Readonly<TapSummary>,
): Grade {
  const expected = EXPECTED_TEST_COUNTS[options.fixtureId];
  const exactMatch =
    tap.tests === expected.tests &&
    tap.suites === expected.suites &&
    tap.pass === expected.tests &&
    tap.fail === 0 &&
    tap.cancelled === 0 &&
    tap.skipped === 0 &&
    tap.todo === 0;
  if (!exactMatch) {
    return _buildIncompleteGrade({
      nativeRunId: options.nativeRunId,
      nativeGradeOrTrialId: options.nativeGradeOrTrialId,
      reasonCode: "no_tests_collected",
    });
  }
  return _buildGrade({
    nativeRunId: options.nativeRunId,
    nativeGradeOrTrialId: options.nativeGradeOrTrialId,
    collected: _observed(tap.tests),
    passed: _observed(tap.pass),
    failed: _observed(tap.fail),
    verifierStatus: "passed",
    outcome: "pass",
    reward: 1,
    timedPass: !options.agentTimedOut,
    successAfterTimeout: options.agentTimedOut,
    complete: true,
    reasonCodes: ["ok"],
  });
}

/** Classifies a timeout or nonzero TAP outcome into loss vs incomplete. */
function _classifyTimeoutGrade(
  options: Readonly<ClassifyContainerResultOptions>,
): Grade {
  const unknownTimeout: ObservedCount = {
    status: "unknown",
    reason: "timeout_before_drain",
  };
  return _buildGrade({
    nativeRunId: options.nativeRunId,
    nativeGradeOrTrialId: options.nativeGradeOrTrialId,
    collected: unknownTimeout,
    passed: unknownTimeout,
    failed: unknownTimeout,
    verifierStatus: "timeout",
    outcome: "fail",
    reward: 0,
    timedPass: false,
    successAfterTimeout: false,
    complete: true,
    reasonCodes: ["task_failed"],
  });
}

/** Builds a measured failing `Grade` from nonzero TAP test failure counts. */
function _buildFailedTapGrade(
  options: Readonly<ClassifyContainerResultOptions>,
  tap: Readonly<TapSummary>,
): Grade {
  return _buildGrade({
    nativeRunId: options.nativeRunId,
    nativeGradeOrTrialId: options.nativeGradeOrTrialId,
    collected: _observed(tap.tests),
    passed: _observed(tap.pass),
    failed: _observed(tap.fail),
    verifierStatus: "failed",
    outcome: "fail",
    reward: 0,
    timedPass: false,
    successAfterTimeout: false,
    complete: true,
    reasonCodes: ["task_failed"],
  });
}

/** Classifies grading container output into a schema-validated `Grade`. */
function _classifyContainerResult(
  options: Readonly<ClassifyContainerResultOptions>,
): Grade {
  const { result, nativeRunId, nativeGradeOrTrialId } = options;
  if (!result.launcherStarted) {
    return _buildIncompleteGrade({
      nativeRunId,
      nativeGradeOrTrialId,
      reasonCode: "grader_failed",
    });
  }
  if (result.timedOut) {
    return _classifyTimeoutGrade(options);
  }
  const tap = parseNodeTapOutput(result.tapOutput);
  if (tap === undefined || tap.tests === 0) {
    return _buildIncompleteGrade({
      nativeRunId,
      nativeGradeOrTrialId,
      reasonCode: "no_tests_collected",
    });
  }
  if (result.exitCode === 0) {
    return _classifyPassingTap(options, tap);
  }
  if (tap.fail > 0 || tap.pass < tap.tests) {
    return _buildFailedTapGrade(options, tap);
  }
  return _buildIncompleteGrade({
    nativeRunId,
    nativeGradeOrTrialId,
    reasonCode: "grader_failed",
  });
}

/** Builds a complete failing `Grade` for a recorded scope violation. */
function _buildScopeViolationGrade(
  nativeRunId: string | null,
  nativeGradeOrTrialId: string | null,
): Grade {
  const notApplicable: ObservedCount = {
    status: "unknown",
    reason: "not_applicable",
  };
  return _buildGrade({
    nativeRunId,
    nativeGradeOrTrialId,
    collected: notApplicable,
    passed: notApplicable,
    failed: notApplicable,
    verifierStatus: "failed",
    outcome: "fail",
    reward: 0,
    timedPass: false,
    successAfterTimeout: false,
    complete: true,
    reasonCodes: ["scope_violation"],
  });
}

/** Validates optional host `nodeBinDirHost` (`MAGPIE_STAGED_NODE`) against symlinks/colons. */
async function _validateOptionalNodeBinDir(
  nodeBinDirHost: string | undefined,
): Promise<string | undefined> {
  if (nodeBinDirHost === undefined) {
    return undefined;
  }
  _assertSafeDockerBindPath(nodeBinDirHost, "nodeBinDirHost");
  return _assertCanonicalDir(nodeBinDirHost, "nodeBinDirHost");
}

/**
 * Grades a validated inner snapshot offline inside a fresh isolated grading
 * container with hidden tests introduced only there, enforcing a single 60 s
 * ceiling and distinguishing hanging submissions from grader/collection faults.
 *
 * @param options Fixture ID, run directory, and optional runner/timeout overrides.
 * @returns Schema-validated `Grade` record.
 */
export async function gradeFixture(
  options: Readonly<GradeFixtureOptions>,
): Promise<Grade> {
  const nativeRunId = options.nativeRunId ?? null;
  const nativeGradeOrTrialId = options.nativeGradeOrTrialId ?? null;
  const validatedNodeBinDir = await _validateOptionalNodeBinDir(
    options.nodeBinDirHost,
  );
  const fixture = await loadFixture(options.id, options.repoRoot);
  const loaded = await _readVerifiedSnapshot(options.runDir, fixture);
  if (!loaded.ok) {
    return _buildIncompleteGrade({
      nativeRunId,
      nativeGradeOrTrialId,
      reasonCode: "grader_failed",
      verifierStatus: "missing",
    });
  }
  if (!loaded.record.scopeValid || loaded.submissionBytes === undefined) {
    return _buildScopeViolationGrade(nativeRunId, nativeGradeOrTrialId);
  }
  const runner = options.runner ?? _runInOfflineDockerGrader;
  const result = await runner({
    fixture,
    runDir: options.runDir,
    submissionBytes: loaded.submissionBytes,
    submissionMode: loaded.record.submissionMode,
    timeoutMs: options.timeoutMs ?? DEFAULT_GRADING_CEILING_MS,
    imageDigest: options.imageDigest,
    nodePathInContainer: options.nodePathInContainer ?? EVAL_NODE_PATH,
    nodeBinDirHost: validatedNodeBinDir,
  });
  return _classifyContainerResult({
    fixtureId: fixture.id,
    result,
    agentTimedOut: options.agentTimedOut ?? false,
    nativeRunId,
    nativeGradeOrTrialId,
  });
}

/**
 * Formats a validated `Grade` into the smevals checker JSON payload (score 0/1
 * only when complete, numeric/boolean metrics, safe tags) and exit status.
 *
 * @param grade Schema-validated `Grade` record.
 * @returns Exit code (`0` pass, `1` complete fail, `2` incomplete) and payload.
 */
export function formatCheckerResult(
  grade: Readonly<Grade>,
): CheckerExecutionResult {
  const scopeValid = !grade.reasonCodes.includes("scope_violation");
  const timedOut = grade.verifierStatus === "timeout";
  const metrics: Record<string, number | boolean> = {
    complete: grade.complete,
    scope_valid: scopeValid,
    timed_out: timedOut,
  };
  if (grade.collected.status === "observed") {
    metrics.tests_collected = grade.collected.value;
  }
  if (grade.passed.status === "observed") {
    metrics.tests_passed = grade.passed.value;
  }
  if (grade.failed.status === "observed") {
    metrics.tests_failed = grade.failed.value;
  }
  if (!grade.complete) {
    return {
      exitCode: 2,
      payload: { metrics, tags: [...grade.reasonCodes] },
    };
  }
  if (grade.outcome === "pass" && grade.reward === 1) {
    return {
      exitCode: 0,
      payload: { score: 1, metrics, tags: [...grade.reasonCodes] },
    };
  }
  return {
    exitCode: 1,
    payload: { score: 0, metrics, tags: [...grade.reasonCodes] },
  };
}

/** Builds a structured incomplete checker error result (exit 2, no score). */
function _checkerIncompleteError(): CheckerExecutionResult {
  return {
    exitCode: 2,
    payload: {
      metrics: { complete: false, scope_valid: false, timed_out: false },
      tags: ["grader_failed"],
    },
  };
}

/**
 * Entry logic for the no-argument smevals checker `evals/magpie/inner/graders/check.mjs`.
 * Validates `argv`, `SMEVALS_RUN_DIR`, and `SMEVALS_TASK` before grading.
 *
 * @param options CLI args, environment map, and optional test runner overrides.
 * @returns Checker exit code and safe JSON payload (never retains submission bytes).
 */
export async function runInnerChecker(
  options: Readonly<RunInnerCheckerOptions>,
): Promise<CheckerExecutionResult> {
  if (options.argv.length > 0) {
    return _checkerIncompleteError();
  }
  const parsedEnv = CHECKER_ENV_SCHEMA.safeParse({
    runDir: options.env.SMEVALS_RUN_DIR,
    task: options.env.SMEVALS_TASK,
    fixture: options.env.SMEVALS_TASK_FIXTURE,
    imageDigest: options.imageDigest ?? options.env.MAGPIE_INNER_GRADER_IMAGE,
    nodeBinDirHost: options.nodeBinDirHost ?? options.env.MAGPIE_STAGED_NODE,
  });
  if (
    !parsedEnv.success ||
    (parsedEnv.data.fixture !== undefined &&
      parsedEnv.data.fixture !== parsedEnv.data.task)
  ) {
    return _checkerIncompleteError();
  }
  try {
    const grade = await gradeFixture({
      id: parsedEnv.data.task,
      runDir: parsedEnv.data.runDir,
      runner: options.runner,
      timeoutMs: options.timeoutMs,
      imageDigest: parsedEnv.data.imageDigest,
      nodeBinDirHost: parsedEnv.data.nodeBinDirHost,
      repoRoot: options.repoRoot,
    });
    return formatCheckerResult(grade);
  } catch {
    return _checkerIncompleteError();
  }
}

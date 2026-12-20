import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, open, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { INNER_FIXTURE_IDS, stagePublicFixture } from "../fixtures/fixtures.ts";
import { getErrorCode, readRegularNoFollow } from "../shared/fsNoFollow.ts";
import {
  createDockerMountTempDir,
  getDockerMountTempRootFromEnv,
  resolveCanonicalDockerMountTempRoot,
  WORKER_UID_GID,
} from "../supervisor/docker.ts";
import type { ResolveDockerMountTempRootOptions } from "../supervisor/docker.ts";
import {
  CONTAINER_ID_RE,
  GRADER_READY_SENTINEL,
  IMAGE_DIGEST_RE,
  MAX_GRADING_STREAM_BYTES,
} from "./innerGradeTypes.ts";
import type {
  BoundedStreamBuffer,
  BuildGradingContainerArgvOptions,
  GradeContainerInvocation,
  GradeContainerResult,
} from "./innerGradeTypes.ts";

const execFileAsync = promisify(execFile);
const DOCKER_RM_TIMEOUT_MS = 10_000 as const;
const DOCKER_INSPECT_TIMEOUT_MS = 5_000 as const;
const DOCKER_NO_SUCH_CONTAINER_RE = /no such (?:object|container)/i;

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

/** Validates host bind path syntax (absolute, no colons or traversal). */
export function assertSafeDockerBindPath(
  hostPath: string,
  label: string,
): void {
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

/**
 * Builds the `docker run` argv array for a fresh, offline, read-only,
 * unprivileged grading container running `node --test --test-reporter=tap`.
 *
 * @param options Pinned image digest, staged workspace host path, node path.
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
  assertSafeDockerBindPath(options.workDirHost, "workDirHost");
  if (options.nodeBinDirHost !== undefined) {
    assertSafeDockerBindPath(options.nodeBinDirHost, "nodeBinDirHost");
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

const STAGING_DIR_LEAF_RE = /^magpie-grade-[a-z0-9-]+-[A-Za-z0-9._-]+$/;

/** Returns the expected UTF-8 byte length for a valid leading byte, or 1. */
function _expectedUtf8SequenceLength(leadByte: number): number {
  if (leadByte >= 0xc2 && leadByte <= 0xdf) {
    return 2;
  }
  if (leadByte >= 0xe0 && leadByte <= 0xef) {
    return 3;
  }
  if (leadByte >= 0xf0 && leadByte <= 0xf4) {
    return 4;
  }
  return 1;
}

/** Checks whether `slice` (1-3 bytes) is a valid incomplete UTF-8 prefix. */
function _isValidIncompleteUtf8Prefix(slice: Uint8Array): boolean {
  const len = slice.byteLength;
  if (len === 0 || len > 3) {
    return false;
  }
  const b0 = slice[0]!;
  if (_expectedUtf8SequenceLength(b0) <= len) {
    return false;
  }
  if (len === 1) {
    return true;
  }
  const b1 = slice[1]!;
  const validSecond =
    b0 === 0xe0
      ? b1 >= 0xa0 && b1 <= 0xbf
      : b0 === 0xed
        ? b1 >= 0x80 && b1 <= 0x9f
        : b0 === 0xf0
          ? b1 >= 0x90 && b1 <= 0xbf
          : b0 === 0xf4
            ? b1 >= 0x80 && b1 <= 0x8f
            : b1 >= 0x80 && b1 <= 0xbf;
  if (!validSecond) {
    return false;
  }
  if (len === 2) {
    return true;
  }
  const b2 = slice[2]!;
  return b2 >= 0x80 && b2 <= 0xbf;
}

/** Splits any trailing incomplete UTF-8 sequence (0-3 bytes) off `bytes`. */
function _splitTrailingIncompleteUtf8(bytes: Uint8Array): {
  complete: Uint8Array;
  trailing: Uint8Array;
} {
  const maxSuffix = Math.min(3, bytes.byteLength);
  for (let suffixLen = 1; suffixLen <= maxSuffix; suffixLen += 1) {
    const start = bytes.byteLength - suffixLen;
    const suffix = bytes.subarray(start);
    if (_isValidIncompleteUtf8Prefix(suffix)) {
      return { complete: bytes.subarray(0, start), trailing: suffix };
    }
  }
  return { complete: bytes, trailing: new Uint8Array(0) };
}

/** Trims `text` on Unicode code-point boundaries so UTF-8 bytes <= `limit`. */
function _trimTextToUtf8ByteLimit(text: string, limit: number): string {
  if (Buffer.byteLength(text, "utf8") <= limit) {
    return text;
  }
  let result = "";
  let usedBytes = 0;
  for (const codePoint of text) {
    const charBytes = Buffer.byteLength(codePoint, "utf8");
    if (usedBytes + charBytes > limit) {
      break;
    }
    result += codePoint;
    usedBytes += charBytes;
  }
  return result;
}

/**
 * Appends `chunk` into `target` on clean UTF-8 character boundaries so the
 * decoded UTF-8 byte length never exceeds `maxBytes`, recording truncation.
 *
 * @param target Mutable bounded capture buffer.
 * @param chunk Incoming UTF-8 byte chunk from child stdout or stderr.
 * @param maxBytes Hard upper byte limit for retained UTF-8 text.
 */
export function appendBoundedStreamChunk(
  target: BoundedStreamBuffer,
  chunk: Buffer,
  maxBytes: number = MAX_GRADING_STREAM_BYTES,
): void {
  if (target.truncated) {
    return;
  }
  const remaining = maxBytes - target.bytes;
  const pending = target.pendingBytes;
  const pendingLen = pending?.byteLength ?? 0;
  if (remaining <= 0) {
    if (chunk.byteLength > 0 || pendingLen > 0) {
      target.truncated = true;
      target.pendingBytes = undefined;
    }
    return;
  }
  const totalBytes = pendingLen + chunk.byteLength;
  const cappedChunk =
    totalBytes > remaining
      ? chunk.subarray(0, Math.max(0, remaining - pendingLen))
      : chunk;
  const combined =
    pending !== undefined && pendingLen > 0
      ? Buffer.concat([pending, cappedChunk])
      : cappedChunk;
  const { complete, trailing } = _splitTrailingIncompleteUtf8(combined);
  const decoded = Buffer.from(
    complete.buffer,
    complete.byteOffset,
    complete.byteLength,
  ).toString("utf8");
  const fitted = _trimTextToUtf8ByteLimit(decoded, remaining);
  target.text += fitted;
  target.bytes += Buffer.byteLength(fitted, "utf8");
  if (totalBytes > remaining || fitted.length < decoded.length) {
    target.truncated = true;
    target.pendingBytes = undefined;
    return;
  }
  target.pendingBytes =
    trailing.byteLength > 0 ? Uint8Array.from(trailing) : undefined;
}

/**
 * Finalizes any pending incomplete trailing UTF-8 byte sequence at stream EOF,
 * emitting U+FFFD replacement bytes when they fit within `maxBytes` or marking
 * `truncated: true` when discarded so trailing bytes never vanish silently.
 *
 * @param target Mutable bounded capture buffer.
 * @param maxBytes Hard upper byte limit for retained UTF-8 text.
 */
export function finalizeBoundedStream(
  target: BoundedStreamBuffer,
  maxBytes: number = MAX_GRADING_STREAM_BYTES,
): void {
  const pending = target.pendingBytes;
  if (pending === undefined || pending.byteLength === 0) {
    target.pendingBytes = undefined;
    return;
  }
  target.pendingBytes = undefined;
  if (target.truncated) {
    return;
  }
  const remaining = Math.max(0, maxBytes - target.bytes);
  const decoded = Buffer.from(
    pending.buffer,
    pending.byteOffset,
    pending.byteLength,
  ).toString("utf8");
  const fitted = _trimTextToUtf8ByteLimit(decoded, remaining);
  target.text += fitted;
  target.bytes += Buffer.byteLength(fitted, "utf8");
  if (fitted.length < decoded.length) {
    target.truncated = true;
  }
}

type GradingStreamState = {
  timedOut: boolean;
  launcherStarted: boolean;
  stdout: BoundedStreamBuffer;
  stderr: BoundedStreamBuffer;
};

/** Drains bounded stdout/stderr from a grading container and tracks ready. */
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

/** Extracts combined stderr/message text from a failed `execFile` error. */
function _readExecErrorOutput(error: unknown): string {
  if (typeof error !== "object" || error === null) {
    return "";
  }
  const record = error as { stderr?: unknown; message?: unknown };
  const stderr = typeof record.stderr === "string" ? record.stderr : "";
  const message = typeof record.message === "string" ? record.message : "";
  return `${stderr}\n${message}`;
}

/** Confirms via `docker inspect` that `containerName` no longer exists. */
async function _isDockerContainerAbsent(
  containerName: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  if (!CONTAINER_ID_RE.test(containerName)) {
    return false;
  }
  try {
    await execFileAsync(
      "docker",
      ["inspect", "--format", "{{.State.Running}}", containerName],
      { env: env ?? process.env, timeout: DOCKER_INSPECT_TIMEOUT_MS },
    );
    return false;
  } catch (error: unknown) {
    return DOCKER_NO_SUCH_CONTAINER_RE.test(_readExecErrorOutput(error));
  }
}

/**
 * Forces removal of `containerName` via `docker rm -f` and confirms absence
 * via `docker inspect`.
 *
 * @param containerName Validated Docker container name.
 * @param env Optional environment override carrying `PATH` / `DOCKER_HOST`.
 * @returns `true` only when removal succeeds and absence is confirmed.
 */
export async function removeAndConfirmDockerContainer(
  containerName: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  if (!CONTAINER_ID_RE.test(containerName)) {
    return false;
  }
  let rmAccepted = false;
  try {
    await execFileAsync("docker", ["rm", "-f", containerName], {
      env: env ?? process.env,
      timeout: DOCKER_RM_TIMEOUT_MS,
    });
    rmAccepted = true;
  } catch (error: unknown) {
    rmAccepted = DOCKER_NO_SUCH_CONTAINER_RE.test(_readExecErrorOutput(error));
  }
  const absent = await _isDockerContainerAbsent(containerName, env);
  return rmAccepted && absent;
}

/** Validates an outer-owned tracking file path without traversal. */
function _assertSafeTrackingFilePath(filePath: string, label: string): void {
  if (
    filePath === "" ||
    filePath.includes("\0") ||
    !isAbsolute(filePath) ||
    filePath.split(/[/\\]/).includes("..")
  ) {
    throw new Error(
      `${label} path must be an absolute path without traversal.`,
    );
  }
}

/** Checks whether `leaf` matches an inner grading staging directory name. */
function _isValidGradingStagingDirLeaf(leaf: string): boolean {
  return (
    STAGING_DIR_LEAF_RE.test(leaf) &&
    INNER_FIXTURE_IDS.some((id) => {
      return leaf.startsWith(`magpie-grade-${id}-`);
    })
  );
}

/** Appends one validated line to a private outer-owned tracking file. */
async function _appendTrackingLine(
  filePath: string,
  line: string,
  label: string,
): Promise<void> {
  _assertSafeTrackingFilePath(filePath, label);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_APPEND |
    fsConstants.O_CREAT |
    fsConstants.O_NOFOLLOW;
  const handle = await open(filePath, flags, 0o600);
  try {
    await handle.write(`${line}\n`, undefined, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Appends `containerName` to `containersFile` before spawning `docker`. */
async function _recordGradingContainerName(
  containersFile: string,
  containerName: string,
): Promise<void> {
  if (!CONTAINER_ID_RE.test(containerName)) {
    throw new Error(`Invalid grading container name: ${containerName}`);
  }
  await _appendTrackingLine(
    containersFile,
    containerName,
    "Grader containers file",
  );
}

/** Appends host `stageRoot` to `stagingDirsFile` right after creation. */
async function _recordGradingStagingDir(
  stagingDirsFile: string,
  stageRoot: string,
): Promise<void> {
  if (
    stageRoot === "" ||
    stageRoot.includes("\0") ||
    stageRoot.includes("\n") ||
    !isAbsolute(stageRoot) ||
    stageRoot.split(/[/\\]/).includes("..") ||
    !_isValidGradingStagingDirLeaf(basename(stageRoot))
  ) {
    throw new Error("Invalid grading staging directory path.");
  }
  await _appendTrackingLine(
    stagingDirsFile,
    stageRoot,
    "Grader staging dirs file",
  );
}

/** Parses unique non-empty lines from a recorded tracking-file buffer. */
function _parseRecordedLines(rawBytes: Buffer): string[] {
  return [
    ...new Set(
      rawBytes
        .toString("utf8")
        .split("\n")
        .map((line) => {
          return line.trim();
        })
        .filter((line) => {
          return line !== "";
        }),
    ),
  ];
}

/**
 * Confirms every grading container recorded in `containersFile` has been
 * removed, issuing `docker rm -f` and `docker inspect` for any still present.
 *
 * @param containersFile Private outer-owned file containing container names.
 * @param env Optional environment override carrying `PATH` / `DOCKER_HOST`.
 * @returns `true` when the file is absent/empty or all containers are gone.
 */
export async function ensureRecordedGradingContainersRemoved(
  containersFile: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  _assertSafeTrackingFilePath(containersFile, "Grader containers file");
  let rawBytes: Buffer;
  try {
    rawBytes = await readRegularNoFollow(
      containersFile,
      "grader containers file",
    );
  } catch (error: unknown) {
    return getErrorCode(error) === "ENOENT";
  }
  const names = _parseRecordedLines(rawBytes);
  if (names.length === 0) {
    return true;
  }
  if (
    names.some((name) => {
      return !CONTAINER_ID_RE.test(name);
    })
  ) {
    return false;
  }
  const results = await Promise.all(
    names.map(async (name) => {
      if (await _isDockerContainerAbsent(name, env)) {
        return true;
      }
      return removeAndConfirmDockerContainer(name, env);
    }),
  );
  return results.every(Boolean);
}

/** Resolves one canonical non-symlink staging mount root for verification. */
async function _resolveExpectedStagingParent(
  explicitRoot?: string,
): Promise<string | undefined> {
  if (explicitRoot !== undefined) {
    try {
      assertSafeDockerBindPath(explicitRoot, "stagingMountRoot");
    } catch {
      return undefined;
    }
    try {
      const stats = await lstat(explicitRoot);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        return undefined;
      }
      const canonical = await realpath(explicitRoot);
      return canonical === explicitRoot ? canonical : undefined;
    } catch (error: unknown) {
      if (getErrorCode(error) !== "ENOENT" || process.platform !== "darwin") {
        return undefined;
      }
      try {
        const defaultDarwinRoot = resolveCanonicalDockerMountTempRoot();
        return explicitRoot === defaultDarwinRoot ? explicitRoot : undefined;
      } catch {
        return undefined;
      }
    }
  }
  const lexicalBase = getDockerMountTempRootFromEnv();
  const canonicalBase = await realpath(lexicalBase).catch((error: unknown) => {
    return getErrorCode(error) === "ENOENT" ? undefined : Promise.reject(error);
  });
  return canonicalBase ?? lexicalBase;
}

/** Validates, removes, and confirms absence of one host grading staging dir. */
async function _removeAndConfirmStagingDir(
  stageRoot: string,
  expectedParent: string,
): Promise<boolean> {
  if (
    stageRoot === "" ||
    stageRoot.includes("\0") ||
    !isAbsolute(stageRoot) ||
    stageRoot.split(/[/\\]/).includes("..") ||
    !_isValidGradingStagingDirLeaf(basename(stageRoot))
  ) {
    return false;
  }
  if (dirname(stageRoot) !== expectedParent) {
    return false;
  }
  let stats;
  try {
    stats = await lstat(stageRoot);
  } catch (error: unknown) {
    return getErrorCode(error) === "ENOENT";
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    return false;
  }
  try {
    await rm(stageRoot, { recursive: true, force: true });
  } catch {
    return false;
  }
  try {
    await lstat(stageRoot);
    return false;
  } catch (error: unknown) {
    return getErrorCode(error) === "ENOENT";
  }
}

/**
 * Removes and verifies removal of every host grading staging directory
 * recorded in `stagingDirsFile`, rejecting paths outside the trusted canonical
 * staging mount root or any directory whose removal cannot be confirmed.
 *
 * @param stagingDirsFile Private outer-owned file containing staging dir paths.
 * @param options Optional canonical `stagingMountRoot` shared with the child.
 * @returns `true` when the file is absent/empty or all staging dirs are gone.
 */
export async function ensureRecordedGradingStagingDirsRemoved(
  stagingDirsFile: string,
  options?: Readonly<{ stagingMountRoot?: string }>,
): Promise<boolean> {
  _assertSafeTrackingFilePath(stagingDirsFile, "Grader staging dirs file");
  let rawBytes: Buffer;
  try {
    rawBytes = await readRegularNoFollow(
      stagingDirsFile,
      "grader staging dirs file",
    );
  } catch (error: unknown) {
    return getErrorCode(error) === "ENOENT";
  }
  const dirs = _parseRecordedLines(rawBytes);
  if (dirs.length === 0) {
    return true;
  }
  const expectedParent = await _resolveExpectedStagingParent(
    options?.stagingMountRoot,
  );
  if (expectedParent === undefined) {
    return false;
  }
  const results = await Promise.all(
    dirs.map((stageRoot) => {
      return _removeAndConfirmStagingDir(stageRoot, expectedParent);
    }),
  );
  return results.every(Boolean);
}

/** Creates initial empty stream and timeout state for a grading child. */
function _createGradingStreamState(): GradingStreamState {
  return {
    timedOut: false,
    launcherStarted: false,
    stdout: { text: "", bytes: 0, truncated: false },
    stderr: { text: "", bytes: 0, truncated: false },
  };
}

type SpawnGradingDockerOptions = {
  argv: readonly string[];
  containerName: string;
  timeoutMs: number;
  signal?: AbortSignal;
};

/** Awaits confirmed container removal before resolving a grading result. */
function _finalizeGradingChild(options: {
  timer: NodeJS.Timeout;
  detachAbort: () => void;
  removalPromise: Promise<boolean> | undefined;
  result: Readonly<GradeContainerResult>;
  cancelled: boolean;
  resolvePromise: (value: GradeContainerResult) => void;
}): void {
  clearTimeout(options.timer);
  options.detachAbort();
  const pendingRemoval = options.removalPromise ?? Promise.resolve(true);
  void pendingRemoval.then((removed) => {
    const cleanupFailed =
      options.result.cleanupFailed === true || !removed || options.cancelled;
    options.resolvePromise({ ...options.result, cleanupFailed });
  });
}

/** Wires timeout and abort triggers for a non-detached `docker run` child. */
function _bindGradingTermination(
  child: ReturnType<typeof spawn>,
  state: GradingStreamState,
  options: Readonly<SpawnGradingDockerOptions>,
): {
  timer: NodeJS.Timeout;
  detachAbort: () => void;
  triggerCleanup: () => void;
  isCancelled: () => boolean;
  getRemovalPromise: () => Promise<boolean> | undefined;
} {
  let cancelled = options.signal?.aborted === true;
  let removalPromise: Promise<boolean> | undefined;
  const triggerCleanup = (): void => {
    removalPromise ??= removeAndConfirmDockerContainer(options.containerName);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  };
  const onAbort = (): void => {
    cancelled = true;
    triggerCleanup();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    state.timedOut = true;
    triggerCleanup();
  }, options.timeoutMs);
  if (cancelled) {
    triggerCleanup();
  }
  return {
    timer,
    detachAbort: () => {
      options.signal?.removeEventListener("abort", onAbort);
    },
    triggerCleanup,
    isCancelled: () => {
      return cancelled;
    },
    getRemovalPromise: () => {
      return removalPromise;
    },
  };
}

/** Finalizes grading stdout and stderr bounded buffers at child EOF. */
function _finalizeGradingStreams(state: GradingStreamState): boolean {
  finalizeBoundedStream(state.stdout, MAX_GRADING_STREAM_BYTES);
  finalizeBoundedStream(state.stderr, MAX_GRADING_STREAM_BYTES);
  return state.stdout.truncated || state.stderr.truncated;
}

/** Spawns the fresh offline Docker grading container inside the caller group. */
function _spawnGradingDocker(
  options: Readonly<SpawnGradingDockerOptions>,
): Promise<GradeContainerResult> {
  return new Promise((resolvePromise) => {
    const state = _createGradingStreamState();
    const child = spawn("docker", [...options.argv], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: false,
    });
    _attachGradingStreams(child, state);
    const termination = _bindGradingTermination(child, state, options);
    const settle = (result: Readonly<GradeContainerResult>): void => {
      _finalizeGradingChild({
        timer: termination.timer,
        detachAbort: termination.detachAbort,
        removalPromise: termination.getRemovalPromise(),
        cancelled: termination.isCancelled(),
        resolvePromise,
        result,
      });
    };
    child.once("error", () => {
      const outputTruncated = _finalizeGradingStreams(state);
      termination.triggerCleanup();
      settle({
        launcherStarted: false,
        timedOut: false,
        exitCode: null,
        tapOutput: "",
        cleanupFailed: true,
        outputTruncated,
      });
    });
    child.once("close", (code) => {
      const outputTruncated = _finalizeGradingStreams(state);
      settle({
        launcherStarted: state.launcherStarted,
        timedOut: state.timedOut,
        exitCode: code,
        tapOutput: state.stdout.text,
        outputTruncated,
      });
    });
  });
}

/** Rejects if a symlink or non-dir macOS cache leaf selects `stagingMountRoot`. */
async function _rejectIfSymlinkedDarwinRootSelected(
  stagingMountRoot: string,
  lexicalDarwinRoot: string,
  isSymlink: boolean,
): Promise<void> {
  const resolvedLexical = isSymlink
    ? await realpath(lexicalDarwinRoot).catch(() => {
        return undefined;
      })
    : undefined;
  if (
    stagingMountRoot === lexicalDarwinRoot ||
    (resolvedLexical !== undefined && stagingMountRoot === resolvedLexical)
  ) {
    throw new Error(
      `Dedicated macOS grading staging root must be a regular non-symlink directory: ${lexicalDarwinRoot}`,
    );
  }
}

/** Checks whether `stagingMountRoot` selects the dedicated macOS cache root. */
async function _isDedicatedDarwinStagingRoot(
  stagingMountRoot: string,
  platform: NodeJS.Platform,
  rootOptions?: Readonly<ResolveDockerMountTempRootOptions>,
): Promise<boolean> {
  if (platform !== "darwin") {
    return false;
  }
  const lexicalDarwinRoot = getDockerMountTempRootFromEnv({
    ...rootOptions,
    platform,
  });
  const lexicalStats = await lstat(lexicalDarwinRoot).catch(
    (error: unknown) => {
      return getErrorCode(error) === "ENOENT"
        ? undefined
        : Promise.reject(error);
    },
  );
  if (
    lexicalStats !== undefined &&
    (lexicalStats.isSymbolicLink() || !lexicalStats.isDirectory())
  ) {
    await _rejectIfSymlinkedDarwinRootSelected(
      stagingMountRoot,
      lexicalDarwinRoot,
      lexicalStats.isSymbolicLink(),
    );
    return false;
  }
  return (
    stagingMountRoot ===
    resolveCanonicalDockerMountTempRoot({ ...rootOptions, platform })
  );
}

/**
 * Creates a fresh per-attempt grading staging directory under the trusted
 * canonical mount root, enforcing private `0o700` permissions whenever the
 * dedicated macOS cache root is selected (even via explicit env override)
 * while preserving existing permissions on general-purpose Linux temp parents.
 *
 * @param fixtureId Inner fixture ID used for the leaf prefix.
 * @param stagingMountRoot Optional explicit canonical mount root.
 * @param rootOptions Optional platform/home/tmpdir overrides for testing.
 * @returns Canonical path to the newly created staging directory.
 */
export async function createGradingStageRoot(
  fixtureId: string,
  stagingMountRoot?: string,
  rootOptions?: Readonly<ResolveDockerMountTempRootOptions>,
): Promise<string> {
  const prefix = `magpie-grade-${fixtureId}-`;
  const platform = rootOptions?.platform ?? process.platform;
  if (stagingMountRoot === undefined) {
    if (rootOptions === undefined) {
      return createDockerMountTempDir(prefix);
    }
    return createDockerMountTempDir(prefix, {
      baseDir: getDockerMountTempRootFromEnv(rootOptions),
      ensurePrivateBase: platform === "darwin",
    });
  }
  assertSafeDockerBindPath(stagingMountRoot, "stagingMountRoot");
  if (
    await _isDedicatedDarwinStagingRoot(stagingMountRoot, platform, rootOptions)
  ) {
    return createDockerMountTempDir(prefix, {
      baseDir: stagingMountRoot,
      ensurePrivateBase: true,
    });
  }
  const exists = await lstat(stagingMountRoot)
    .then(() => {
      return true;
    })
    .catch((error: unknown) => {
      return getErrorCode(error) === "ENOENT" ? false : Promise.reject(error);
    });
  if (exists) {
    return createDockerMountTempDir(prefix, {
      baseDir: stagingMountRoot,
      ensurePrivateBase: false,
    });
  }
  throw new Error(
    `Configured grading staging mount root does not exist: ${stagingMountRoot}`,
  );
}

/** Stages a fresh grading directory (public + submission + hidden test). */
async function _stageFreshGradingWorkDir(
  invocation: Readonly<GradeContainerInvocation>,
): Promise<{ stageRoot: string; workDir: string }> {
  const stageRoot = await createGradingStageRoot(
    invocation.fixture.id,
    invocation.stagingMountRoot,
  );
  try {
    if (invocation.stagingDirsFile !== undefined) {
      await _recordGradingStagingDir(invocation.stagingDirsFile, stageRoot);
    }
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
    const hiddenBytes = await readRegularNoFollow(
      invocation.fixture.hiddenPath,
      `hidden test ${invocation.fixture.id}`,
    );
    await writeFile(join(workDir, "test", "hidden.test.mjs"), hiddenBytes, {
      mode: 0o644,
    });
    await chmod(join(workDir, "test", "hidden.test.mjs"), 0o644);
    return { stageRoot, workDir };
  } catch (error: unknown) {
    await rm(stageRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** Default Docker offline grading container runner (never runs on host). */
export async function runInOfflineDockerGrader(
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
    if (invocation.containersFile !== undefined) {
      await _recordGradingContainerName(
        invocation.containersFile,
        containerName,
      );
    }
    return await _spawnGradingDocker({
      argv,
      containerName,
      timeoutMs: invocation.timeoutMs,
      signal: invocation.signal,
    });
  } finally {
    await rm(stageRoot, { recursive: true, force: true });
  }
}

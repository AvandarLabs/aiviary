import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, open, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { stagePublicFixture } from "../fixtures/fixtures.ts";
import { getErrorCode, readRegularNoFollow } from "../shared/fsNoFollow.ts";
import {
  createDockerMountTempDir,
  WORKER_UID_GID,
} from "../supervisor/docker.ts";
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

/**
 * Appends `chunk` into `target` without exceeding `maxBytes`, recording
 * truncation.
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

/** Validates an outer-owned container-tracking file path without symlinks. */
function _assertSafeContainersFilePath(filePath: string): void {
  if (
    filePath === "" ||
    filePath.includes("\0") ||
    !isAbsolute(filePath) ||
    filePath.split(/[/\\]/).includes("..")
  ) {
    throw new Error(
      "Grader containers file path must be an absolute path without traversal.",
    );
  }
}

/** Appends `containerName` to `containersFile` before spawning `docker`. */
async function _recordGradingContainerName(
  containersFile: string,
  containerName: string,
): Promise<void> {
  _assertSafeContainersFilePath(containersFile);
  if (!CONTAINER_ID_RE.test(containerName)) {
    throw new Error(`Invalid grading container name: ${containerName}`);
  }
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_APPEND |
    fsConstants.O_CREAT |
    fsConstants.O_NOFOLLOW;
  const handle = await open(containersFile, flags, 0o600);
  try {
    await handle.write(`${containerName}\n`, undefined, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Parses unique non-empty lines from a recorded container-names buffer. */
function _parseRecordedContainerNames(rawBytes: Buffer): string[] {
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
  _assertSafeContainersFilePath(containersFile);
  let rawBytes: Buffer;
  try {
    rawBytes = await readRegularNoFollow(
      containersFile,
      "grader containers file",
    );
  } catch (error: unknown) {
    return getErrorCode(error) === "ENOENT";
  }
  const names = _parseRecordedContainerNames(rawBytes);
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
      termination.triggerCleanup();
      settle({
        launcherStarted: false,
        timedOut: false,
        exitCode: null,
        tapOutput: "",
        cleanupFailed: true,
        outputTruncated: state.stdout.truncated || state.stderr.truncated,
      });
    });
    child.once("close", (code) => {
      settle({
        launcherStarted: state.launcherStarted,
        timedOut: state.timedOut,
        exitCode: code,
        tapOutput: state.stdout.text,
        outputTruncated: state.stdout.truncated || state.stderr.truncated,
      });
    });
  });
}

/** Stages a fresh grading directory (public + submission + hidden test). */
async function _stageFreshGradingWorkDir(
  invocation: Readonly<GradeContainerInvocation>,
): Promise<{ stageRoot: string; workDir: string }> {
  const stageRoot = await createDockerMountTempDir(
    `magpie-grade-${invocation.fixture.id}-`,
  );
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

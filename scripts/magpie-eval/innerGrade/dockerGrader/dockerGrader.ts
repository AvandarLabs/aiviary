import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stagePublicFixture } from "../../fixtures/fixtures.ts";
import { readRegularNoFollow } from "../../shared/fsNoFollow.ts";
import { WORKER_UID_GID } from "../../supervisor/docker.ts";
import {
  GRADER_READY_SENTINEL,
  IMAGE_DIGEST_RE,
  MAX_GRADING_STREAM_BYTES,
} from "../innerGradeTypes.ts";
import type {
  BoundedStreamBuffer,
  BuildGradingContainerArgvOptions,
  GradeContainerInvocation,
  GradeContainerResult,
} from "../innerGradeTypes.ts";
import {
  appendBoundedStreamChunk,
  finalizeBoundedStream,
} from "./boundedUtf8StreamHelpers.ts";
import { createGradingStageRoot } from "./createGradingStageRoot.ts";
import {
  assertSafeDockerBindPath,
  recordGradingContainerName,
  recordGradingStagingDir,
  removeAndConfirmDockerContainer,
} from "./gradingResourceTrackingHelpers.ts";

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

type GradingStreamState = {
  timedOut: boolean;
  launcherStarted: boolean;
  stdout: BoundedStreamBuffer;
  stderr: BoundedStreamBuffer;
};

type SpawnGradingDockerOptions = {
  argv: readonly string[];
  containerName: string;
  timeoutMs: number;
  signal?: AbortSignal;
};

type FinalizeGradingChildOptions = {
  timer: NodeJS.Timeout;
  detachAbort: () => void;
  removalPromise: Promise<boolean> | undefined;
  result: Readonly<GradeContainerResult>;
  cancelled: boolean;
  resolvePromise: (value: GradeContainerResult) => void;
};

type GradingTerminationControls = {
  timer: NodeJS.Timeout;
  detachAbort: () => void;
  triggerCleanup: () => void;
  isCancelled: () => boolean;
  getRemovalPromise: () => Promise<boolean> | undefined;
};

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

/** Creates initial empty stream and timeout state for a grading child. */
function _createGradingStreamState(): GradingStreamState {
  return {
    timedOut: false,
    launcherStarted: false,
    stdout: { text: "", bytes: 0, truncated: false },
    stderr: { text: "", bytes: 0, truncated: false },
  };
}

/** Awaits confirmed container removal before resolving a grading result. */
function _finalizeGradingChild(
  options: Readonly<FinalizeGradingChildOptions>,
): void {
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
): GradingTerminationControls {
  let cancelled = options.signal?.aborted === true;
  let removalPromise: Promise<boolean> | undefined;
  const triggerCleanup = (): void => {
    removalPromise ??= removeAndConfirmDockerContainer({
      containerName: options.containerName,
    });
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
  finalizeBoundedStream({
    target: state.stdout,
    maxBytes: MAX_GRADING_STREAM_BYTES,
  });
  finalizeBoundedStream({
    target: state.stderr,
    maxBytes: MAX_GRADING_STREAM_BYTES,
  });
  return state.stdout.truncated || state.stderr.truncated;
}

/**
 * Spawns the fresh offline Docker grading container inside the caller group.
 */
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

/** Stages a fresh grading directory (public + submission + hidden test). */
async function _stageFreshGradingWorkDir(
  invocation: Readonly<GradeContainerInvocation>,
): Promise<{ stageRoot: string; workDir: string }> {
  const stageRoot = await createGradingStageRoot({
    fixtureId: invocation.fixture.id,
    stagingMountRoot: invocation.stagingMountRoot,
  });
  try {
    if (invocation.stagingDirsFile !== undefined) {
      await recordGradingStagingDir({
        stagingDirsFile: invocation.stagingDirsFile,
        stageRoot,
      });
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
      await recordGradingContainerName({
        containersFile: invocation.containersFile,
        containerName,
      });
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

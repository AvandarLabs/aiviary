import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { stagePublicFixture } from "../fixtures/fixtures.ts";
import { readRegularNoFollow } from "../shared/fsNoFollow.ts";
import {
  ensureProcessGroupExited,
  signalProcessGroup,
} from "../shared/processGroup.ts";
import {
  createDockerMountTempDir,
  WORKER_UID_GID,
} from "../supervisor/docker.ts";
import {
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

/** Reaps the grading process group before resolving a container result. */
function _settleGradingChild(
  child: ReturnType<typeof spawn>,
  timer: NodeJS.Timeout,
  forceImmediateKill: boolean,
  result: Readonly<GradeContainerResult>,
  resolvePromise: (value: GradeContainerResult) => void,
): void {
  clearTimeout(timer);
  void ensureProcessGroupExited(child, { forceImmediateKill }).then(() => {
    resolvePromise({ ...result });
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

/** Spawns the fresh offline Docker grading container under one timer. */
function _spawnGradingDocker(
  argv: readonly string[],
  containerName: string,
  timeoutMs: number,
): Promise<GradeContainerResult> {
  return new Promise((resolvePromise) => {
    const state = _createGradingStreamState();
    const child = spawn("docker", [...argv], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    _attachGradingStreams(child, state);
    const timer = setTimeout(() => {
      state.timedOut = true;
      void execFileAsync("docker", ["rm", "-f", containerName]).catch(() => {});
      signalProcessGroup(child, "SIGKILL");
    }, timeoutMs);
    timer.unref();
    const failedResult: GradeContainerResult = {
      launcherStarted: false,
      timedOut: false,
      exitCode: null,
      tapOutput: "",
    };
    child.once("error", () => {
      _settleGradingChild(child, timer, true, failedResult, resolvePromise);
    });
    child.once("close", (code) => {
      const result: GradeContainerResult = {
        launcherStarted: state.launcherStarted,
        timedOut: state.timedOut,
        exitCode: code,
        tapOutput: state.stdout.text,
      };
      _settleGradingChild(child, timer, state.timedOut, result, resolvePromise);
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
    return await _spawnGradingDocker(argv, containerName, invocation.timeoutMs);
  } finally {
    await rm(stageRoot, { recursive: true, force: true });
  }
}

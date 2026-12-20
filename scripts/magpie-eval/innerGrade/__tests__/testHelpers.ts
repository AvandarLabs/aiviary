import { spawn } from "node:child_process";
import {
  chmod,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  INNER_FIXTURE_IDS,
  loadFixture,
  stagePublicFixture,
} from "../../fixtures/fixtures.ts";
import {
  ensureProcessGroupExited,
  signalProcessGroup,
} from "../../shared/processGroupUtils/processGroupUtils.ts";
import {
  appendBoundedStreamChunk,
  finalizeBoundedStream,
  inspectLocalDirectoryTree,
  MAX_GRADING_STREAM_BYTES,
} from "../innerGrade.ts";
import type {
  BoundedStreamBuffer,
  GradeContainerInvocation,
  GradeContainerResult,
  GradeContainerRunner,
  SnapshotDriver,
} from "../innerGrade.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

/** Absolute repository root path for loading inner eval fixtures. */
export const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..", "..");

/** Path to the executable smevals inner checker script. */
export const CHECKER_PATH = join(
  REPO_ROOT,
  "evals",
  "magpie",
  "inner",
  "graders",
  "check.mjs",
);

/** Path to the default smevals inner grader YAML manifest. */
export const GRADER_YAML_PATH = join(
  REPO_ROOT,
  "evals",
  "magpie",
  "inner",
  "graders",
  "default.yaml",
);

const TAP_TEST_ARGS = [
  "--test",
  "--test-reporter=tap",
  "test/public.test.js",
  "test/hidden.test.mjs",
] as const;

type SettleTapSandboxOptions = {
  child: ReturnType<typeof spawn>;
  timer: NodeJS.Timeout;
  forceImmediateKill: boolean;
  cleanupTimeoutMs?: number;
  result: Readonly<GradeContainerResult>;
  resolvePromise: (value: GradeContainerResult) => void;
};

/** Reaps the sandbox child process group before resolving a TAP result. */
function _settleTapSandboxResult(
  options: Readonly<SettleTapSandboxOptions>,
): void {
  clearTimeout(options.timer);
  void ensureProcessGroupExited({
    child: options.child,
    forceImmediateKill: options.forceImmediateKill,
    timeoutMs: options.cleanupTimeoutMs,
  }).then((groupExited) => {
    options.resolvePromise({
      ...options.result,
      cleanupFailed: options.result.cleanupFailed === true || !groupExited,
    });
  });
}

type ExecuteTapInSandboxOptions = {
  workRoot: string;
  timeoutMs: number;
  maxOutputBytes: number;
  cleanupTimeoutMs?: number;
};

/** Creates empty bounded stdout/stderr buffers for TAP sandbox runs. */
function _createBoundedBuffers(): {
  stdout: BoundedStreamBuffer;
  stderr: BoundedStreamBuffer;
} {
  return {
    stdout: { text: "", bytes: 0, truncated: false },
    stderr: { text: "", bytes: 0, truncated: false },
  };
}

/** Attaches bounded stdout/stderr collectors to a spawned TAP child. */
function _attachBoundedTapStreams(
  child: ReturnType<typeof spawn>,
  maxOutputBytes: number,
): { stdout: BoundedStreamBuffer; stderr: BoundedStreamBuffer } {
  const buffers = _createBoundedBuffers();
  child.stdout?.on("data", (chunk: Buffer) => {
    appendBoundedStreamChunk(buffers.stdout, chunk, maxOutputBytes);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    appendBoundedStreamChunk(buffers.stderr, chunk, maxOutputBytes);
  });
  return buffers;
}

/** Finalizes sandbox stdout/stderr buffers and returns truncation flag. */
function _finalizeTapBuffers(
  buffers: Readonly<{
    stdout: BoundedStreamBuffer;
    stderr: BoundedStreamBuffer;
  }>,
  maxOutputBytes: number,
): boolean {
  finalizeBoundedStream({ target: buffers.stdout, maxBytes: maxOutputBytes });
  finalizeBoundedStream({ target: buffers.stderr, maxBytes: maxOutputBytes });
  return buffers.stdout.truncated || buffers.stderr.truncated;
}

/** Runs `node --test --test-reporter=tap` in its own POSIX process group. */
function _executeTapInSandbox(
  options: Readonly<ExecuteTapInSandboxOptions>,
): Promise<GradeContainerResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [...TAP_TEST_ARGS], {
      cwd: options.workRoot,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let timedOut = false;
    const buffers = _attachBoundedTapStreams(child, options.maxOutputBytes);
    const timer = setTimeout(() => {
      timedOut = true;
      signalProcessGroup({ child, signalName: "SIGKILL" });
    }, options.timeoutMs);
    timer.unref();
    const settle = (
      launcherStarted: boolean,
      exitCode: number | null,
    ): void => {
      _settleTapSandboxResult({
        child,
        timer,
        forceImmediateKill: !launcherStarted || timedOut,
        cleanupTimeoutMs: options.cleanupTimeoutMs,
        result: {
          launcherStarted,
          timedOut: launcherStarted && timedOut,
          exitCode,
          tapOutput: buffers.stdout.text,
          outputTruncated: _finalizeTapBuffers(buffers, options.maxOutputBytes),
        },
        resolvePromise,
      });
    };
    child.once("error", () => {
      settle(false, null);
    });
    child.once("close", (code) => {
      settle(true, code);
    });
  });
}

/** Creates a fake grading container runner backed by local `node --test`. */
export function createTestContainerRunner(options?: {
  onInvoke?: (invocation: Readonly<GradeContainerInvocation>) => void;
  maxOutputBytes?: number;
  cleanupTimeoutMs?: number;
}): GradeContainerRunner {
  return async (invocation): Promise<GradeContainerResult> => {
    options?.onInvoke?.(invocation);
    const stageRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-fake-grader-")),
    );
    const workRoot = join(stageRoot, "app");
    try {
      await stagePublicFixture({
        fixture: invocation.fixture,
        destination: workRoot,
      });
      const targetPath = join(
        workRoot,
        ...invocation.fixture.allowedPath.split("/"),
      );
      await writeFile(targetPath, invocation.submissionBytes, {
        mode: invocation.submissionMode,
      });
      await chmod(targetPath, invocation.submissionMode);
      const hiddenBytes = await readFile(invocation.fixture.hiddenPath);
      await writeFile(join(workRoot, "test", "hidden.test.mjs"), hiddenBytes, {
        mode: 0o644,
      });
      return await _executeTapInSandbox({
        workRoot,
        timeoutMs: invocation.timeoutMs,
        maxOutputBytes: options?.maxOutputBytes ?? MAX_GRADING_STREAM_BYTES,
        cleanupTimeoutMs: options?.cleanupTimeoutMs,
      });
    } finally {
      await rm(stageRoot, { recursive: true, force: true });
    }
  };
}

/** Creates a `SnapshotDriver` backed by a real local directory per ID. */
export function createDirSnapshotDriver(
  containers: ReadonlyMap<string, string>,
  options?: { confirmStoppedError?: Error },
): SnapshotDriver {
  return {
    confirmStopped: async () => {
      if (options?.confirmStoppedError !== undefined) {
        throw options.confirmStoppedError;
      }
    },
    inspectContainerTree: async (containerId, allowedPath) => {
      const directory = containers.get(containerId);
      if (directory === undefined) {
        throw new Error(`Unknown fake container ${containerId}`);
      }
      return inspectLocalDirectoryTree(directory, allowedPath);
    },
  };
}

/** Stages a fresh copy of an inner fixture into `destination`. */
export async function stageMutableTree(
  id: (typeof INNER_FIXTURE_IDS)[number],
  destination: string,
): Promise<void> {
  const fixture = await loadFixture(id, REPO_ROOT);
  await stagePublicFixture({ fixture, destination });
}

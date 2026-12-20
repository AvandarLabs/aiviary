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
} from "../../shared/processGroup.ts";
import { inspectLocalDirectoryTree } from "../innerGrade.ts";
import type {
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

/** Reaps the sandbox child process group before resolving a TAP result. */
function _settleTapSandboxResult(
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

/** Runs `node --test --test-reporter=tap` in its own POSIX process group. */
function _executeTapInSandbox(
  workRoot: string,
  timeoutMs: number,
): Promise<GradeContainerResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [...TAP_TEST_ARGS], {
      cwd: workRoot,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let timedOut = false;
    let tapOutput = "";
    child.stdout.on("data", (chunk: Buffer) => {
      tapOutput += chunk.toString("utf8");
    });
    child.stderr.resume();
    const timer = setTimeout(() => {
      timedOut = true;
      signalProcessGroup(child, "SIGKILL");
    }, timeoutMs);
    timer.unref();
    child.once("error", () => {
      const result = {
        launcherStarted: false,
        timedOut: false,
        exitCode: null,
        tapOutput,
      };
      _settleTapSandboxResult(child, timer, true, result, resolvePromise);
    });
    child.once("close", (code) => {
      const result = {
        launcherStarted: true,
        timedOut,
        exitCode: code,
        tapOutput,
      };
      _settleTapSandboxResult(child, timer, timedOut, result, resolvePromise);
    });
  });
}

/** Creates a fake grading container runner backed by local `node --test`. */
export function createTestContainerRunner(options?: {
  onInvoke?: (invocation: Readonly<GradeContainerInvocation>) => void;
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
      return await _executeTapInSandbox(workRoot, invocation.timeoutMs);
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

import { execFileSync } from "node:child_process";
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

/** Converts a thrown `execFileSync` error into a `GradeContainerResult`. */
function _errorToTapResult(error: unknown): GradeContainerResult {
  const execError = error as {
    status?: number | null;
    stdout?: string | Buffer;
    code?: string;
    killed?: boolean;
  };
  const isTimeout = execError.code === "ETIMEDOUT" || execError.killed === true;
  const tapOutput =
    typeof execError.stdout === "string"
      ? execError.stdout
      : Buffer.isBuffer(execError.stdout)
        ? execError.stdout.toString("utf8")
        : "";
  return {
    launcherStarted: true,
    timedOut: isTimeout,
    exitCode: execError.status ?? null,
    tapOutput,
  };
}

/** Runs `node --test --test-reporter=tap` inside a staged temporary sandbox. */
function _executeTapInSandbox(
  workRoot: string,
  timeoutMs: number,
): GradeContainerResult {
  try {
    const stdout = execFileSync(
      process.execPath,
      [
        "--test",
        "--test-reporter=tap",
        "test/public.test.js",
        "test/hidden.test.mjs",
      ],
      {
        cwd: workRoot,
        encoding: "utf8",
        timeout: timeoutMs,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return {
      launcherStarted: true,
      timedOut: false,
      exitCode: 0,
      tapOutput: stdout,
    };
  } catch (error: unknown) {
    return _errorToTapResult(error);
  }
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
      return _executeTapInSandbox(workRoot, invocation.timeoutMs);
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

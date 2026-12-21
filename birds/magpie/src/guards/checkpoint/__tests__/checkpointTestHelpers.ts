import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const _execFileAsync = promisify(execFile);

const _TEST_GIT_ENV = {
  PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  HOME: tmpdir(),
  LC_ALL: "C",
  LANG: "C",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Magpie Checkpoint Test",
  GIT_AUTHOR_EMAIL: "magpie-checkpoint-test@example.com",
  GIT_COMMITTER_NAME: "Magpie Checkpoint Test",
  GIT_COMMITTER_EMAIL: "magpie-checkpoint-test@example.com",
} as const satisfies Record<string, string>;

/** Temporary workspace and bird-home paths created for checkpoint tests. */
export type CheckpointTempFixture = {
  root: string;
  cwd: string;
  birdHome: string;
  launchRoot: string;
  packageDir: string;
  cleanup: () => Promise<void>;
};

const _fixtures: CheckpointTempFixture[] = [];
const _chmodTargets: Array<{ targetPath: string; mode: number }> = [];

/** Registers a path whose permissions must be restored during `afterEach`. */
export function trackChmodRestore(
  options: Readonly<{ targetPath: string; mode: number }>,
): void {
  _chmodTargets.push({ targetPath: options.targetPath, mode: options.mode });
}

/** Restores tracked modes and deletes tracked checkpoint temp fixtures. */
export async function cleanupCheckpointTestFixtures(): Promise<void> {
  await Promise.all(
    _chmodTargets.splice(0).map(async ({ targetPath, mode }) => {
      try {
        await chmod(targetPath, mode);
      } catch {
        // Ignore already-deleted paths during cleanup.
      }
    }),
  );
  await Promise.all(
    _fixtures.splice(0).map((fixture) => {
      return fixture.cleanup();
    }),
  );
}

/** Computes a lowercase hexadecimal SHA-256 digest for fixture assertions. */
export function makeSha256HexFromContent(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Creates a disposable workspace and validated launch package directory. */
export async function createCheckpointTempFixture(
  cwdName = "workspace",
): Promise<CheckpointTempFixture> {
  const rawRoot = await mkdtemp(join(tmpdir(), "magpie-checkpoint-"));
  const root = await realpath(rawRoot);
  const cwd = join(root, cwdName);
  const birdHome = join(root, "bird-home");
  const launchRoot = join(birdHome, "launch-0123456789abcdef");
  const packageDir = join(launchRoot, "package");
  const childHome = join(launchRoot, "home");
  const tempDirectory = join(launchRoot, "tmp");

  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(packageDir, { recursive: true }),
    mkdir(childHome, { recursive: true }),
    mkdir(tempDirectory, { recursive: true }),
  ]);

  const fixture: CheckpointTempFixture = {
    root,
    cwd,
    birdHome,
    launchRoot,
    packageDir,
    cleanup: () => {
      return rm(root, { recursive: true, force: true });
    },
  };
  _fixtures.push(fixture);
  return fixture;
}

/** Runs an isolated Git command inside `repositoryDirectory` for tests. */
export async function runCheckpointGit(
  options: Readonly<{ repositoryDirectory: string; args: readonly string[] }>,
): Promise<string> {
  const result = await _execFileAsync("git", [...options.args], {
    cwd: options.repositoryDirectory,
    env: _TEST_GIT_ENV,
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return result.stdout.trim();
}

/** Runs an isolated Git command with binary stdin bytes for fixture tests. */
export function runCheckpointGitWithBytes(
  options: Readonly<{
    repositoryDirectory: string;
    args: readonly string[];
    stdinBytes: Readonly<Uint8Array>;
  }>,
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", [...options.args], {
      cwd: options.repositoryDirectory,
      env: _TEST_GIT_ENV,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stderrChunks: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.on("error", rejectPromise);
    child.on("close", (exitCode) => {
      if (exitCode === 0) {
        resolvePromise();
      } else {
        rejectPromise(
          new Error(
            `git ${options.args.join(" ")} failed (${String(exitCode)}): ${Buffer.concat(stderrChunks).toString("utf8")}`,
          ),
        );
      }
    });
    child.stdin.end(Buffer.from(options.stdinBytes));
  });
}

/** Initializes a Git repository with one initial commit in `repoDirectory`. */
export async function initCheckpointGitRepo(
  repoDirectory: string,
): Promise<void> {
  await mkdir(repoDirectory, { recursive: true });
  await runCheckpointGit({
    repositoryDirectory: repoDirectory,
    args: ["init", "--initial-branch=main"],
  });
  await writeFile(join(repoDirectory, "README.md"), "initial\n", "utf8");
  await runCheckpointGit({
    repositoryDirectory: repoDirectory,
    args: ["add", "README.md"],
  });
  await runCheckpointGit({
    repositoryDirectory: repoDirectory,
    args: ["commit", "-m", "initial commit"],
  });
}

/** Initializes a bare repo whose empty `objects` dir lacks search permission. */
export async function initLockedEmptyObjectsBare(
  bareDir: string,
): Promise<void> {
  await mkdir(bareDir, { recursive: true });
  await runCheckpointGit({
    repositoryDirectory: bareDir,
    args: ["init", "--bare"],
  });
  await Promise.all([
    rm(join(bareDir, "objects", "info"), { recursive: true, force: true }),
    rm(join(bareDir, "objects", "pack"), { recursive: true, force: true }),
  ]);
  const objectsDir = join(bareDir, "objects");
  await chmod(objectsDir, 0o600);
  trackChmodRestore({ targetPath: objectsDir, mode: 0o755 });
}

/** Creates a named FIFO special file at `fifoPath` using `mkfifo`. */
export async function createNamedFifo(fifoPath: string): Promise<void> {
  await _execFileAsync("mkfifo", [fifoPath], { timeout: 5_000 });
}

/** Creates `fileCount` empty regular files across bucket subdirectories. */
export async function populateManyEmptyFiles(
  options: Readonly<{
    baseDirectory: string;
    fileCount: number;
    bucketSize?: number;
  }>,
): Promise<void> {
  const { baseDirectory, fileCount, bucketSize = 250 } = options;
  const bucketCount = Math.ceil(fileCount / bucketSize);
  await Promise.all(
    Array.from({ length: bucketCount }, (_unused, bucketIndex) => {
      return mkdir(join(baseDirectory, `bucket-${bucketIndex}`), {
        recursive: true,
      });
    }),
  );

  const batchSize = 100;
  const batchStarts = Array.from(
    { length: Math.ceil(fileCount / batchSize) },
    (_unused, batchIndex) => {
      return batchIndex * batchSize;
    },
  );
  for (const batchStart of batchStarts) {
    const countInBatch = Math.min(batchSize, fileCount - batchStart);
    await Promise.all(
      Array.from({ length: countInBatch }, (_unused, offset) => {
        const fileIndex = batchStart + offset;
        const bucketIndex = Math.floor(fileIndex / bucketSize);
        const filePath = join(
          baseDirectory,
          `bucket-${bucketIndex}`,
          `file-${fileIndex}.txt`,
        );
        return writeFile(filePath, "", "utf8");
      }),
    );
  }
}

import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const _execFileAsync = promisify(execFile);

const _TEST_GIT_ENV: Record<string, string> = {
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
};

/** Temporary workspace and bird-home paths created for checkpoint tests. */
export type CheckpointTempFixture = {
  root: string;
  cwd: string;
  birdHome: string;
  launchRoot: string;
  packageDir: string;
  cleanup: () => Promise<void>;
};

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

  return {
    root,
    cwd,
    birdHome,
    launchRoot,
    packageDir,
    cleanup: () => {
      return rm(root, { recursive: true, force: true });
    },
  };
}

/** Runs an isolated Git command inside `repositoryDirectory` for tests. */
export async function runCheckpointGit(
  repositoryDirectory: string,
  args: readonly string[],
): Promise<string> {
  const result = await _execFileAsync("git", [...args], {
    cwd: repositoryDirectory,
    env: _TEST_GIT_ENV,
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return result.stdout.trim();
}

/** Runs an isolated Git command with binary stdin bytes for fixture tests. */
export function runCheckpointGitWithBytes(
  repositoryDirectory: string,
  args: readonly string[],
  stdinBytes: Readonly<Uint8Array>,
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", [...args], {
      cwd: repositoryDirectory,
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
            `git ${args.join(" ")} failed (${String(exitCode)}): ${Buffer.concat(stderrChunks).toString("utf8")}`,
          ),
        );
      }
    });
    child.stdin.end(Buffer.from(stdinBytes));
  });
}

/** Initializes a Git repository with one initial commit in `repoDirectory`. */
export async function initCheckpointGitRepo(
  repoDirectory: string,
): Promise<void> {
  await mkdir(repoDirectory, { recursive: true });
  await runCheckpointGit(repoDirectory, ["init", "--initial-branch=main"]);
  await writeFile(join(repoDirectory, "README.md"), "initial\n", "utf8");
  await runCheckpointGit(repoDirectory, ["add", "README.md"]);
  await runCheckpointGit(repoDirectory, ["commit", "-m", "initial commit"]);
}

/** Creates a named FIFO special file at `fifoPath` using `mkfifo`. */
export async function createNamedFifo(fifoPath: string): Promise<void> {
  await _execFileAsync("mkfifo", [fifoPath], { timeout: 5_000 });
}

/** Creates `fileCount` empty regular files across bucket subdirectories. */
export async function populateManyEmptyFiles(
  baseDirectory: string,
  fileCount: number,
  bucketSize = 250,
): Promise<void> {
  const bucketCount = Math.ceil(fileCount / bucketSize);
  const bucketIndexes = Array.from(
    { length: bucketCount },
    (_unused, index) => {
      return index;
    },
  );
  await Promise.all(
    bucketIndexes.map((bucketIndex) => {
      return mkdir(join(baseDirectory, `bucket-${bucketIndex}`), {
        recursive: true,
      });
    }),
  );

  const batchSize = 100;
  let created = 0;
  while (created < fileCount) {
    const end = Math.min(created + batchSize, fileCount);
    const batch: Array<Promise<void>> = [];
    for (let index = created; index < end; index += 1) {
      const bucketIndex = Math.floor(index / bucketSize);
      const filePath = join(
        baseDirectory,
        `bucket-${bucketIndex}`,
        `file-${index}.txt`,
      );
      batch.push(writeFile(filePath, "", "utf8"));
    }
    await Promise.all(batch);
    created = end;
  }
}

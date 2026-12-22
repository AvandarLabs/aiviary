import { execFile } from "node:child_process";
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
import type {
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import { authorize } from "../authorize.ts";
import type { DescendantScanIo } from "../pathsWalkHelpers/descendantScanHelpers.ts";
import { createWorkspace } from "../workspacePathHelpers/launchLayoutHelpers.ts";

const _execFileAsync = promisify(execFile);

const _CLEAN_GIT_ENV = {
  PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  HOME: tmpdir(),
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Magpie Test",
  GIT_AUTHOR_EMAIL: "magpie-test@example.com",
  GIT_COMMITTER_NAME: "Magpie Test",
  GIT_COMMITTER_EMAIL: "magpie-test@example.com",
} as const satisfies Record<string, string>;

/** Temporary workspace harness paths created for one safety test. */
export type SafetyTempFixture = {
  root: string;
  cwd: string;
  outsideDir: string;
  birdHome: string;
  launchRoot: string;
  packageDir: string;
  childHome: string;
  tmpDir: string;
  cleanup: () => Promise<void>;
};

/** Options for constructing a temporary safety workspace fixture. */
export type CreateTempFixtureOptions = {
  launchName?: string;
  cwdName?: string;
};

/** Creates a disposable workspace, outside dir, and isolated package view. */
export async function createSafetyTempFixture(
  options: Readonly<CreateTempFixtureOptions> = {},
): Promise<SafetyTempFixture> {
  const { launchName = "launch", cwdName = "workspace" } = options;
  const rawRoot = await mkdtemp(join(tmpdir(), "magpie-safety-"));
  const root = await realpath(rawRoot);
  const cwd = join(root, cwdName);
  const outsideDir = join(root, "outside");
  const birdHome = join(root, "bird-home");
  const launchRoot = join(birdHome, launchName);
  const packageDir = join(launchRoot, "package");
  const childHome = join(launchRoot, "home");
  const tmpDir = join(launchRoot, "tmp");

  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(outsideDir, { recursive: true }),
    mkdir(packageDir, { recursive: true }),
    mkdir(childHome, { recursive: true }),
    mkdir(tmpDir, { recursive: true }),
  ]);

  return {
    root,
    cwd,
    outsideDir,
    birdHome,
    launchRoot,
    packageDir,
    childHome,
    tmpDir,
    cleanup: () => {
      return rm(root, { recursive: true, force: true });
    },
  };
}

/** Runs a git command inside `cwd` with sanitized environment variables. */
export async function runTestGit(
  cwd: string,
  args: readonly string[],
): Promise<string> {
  const result = await _execFileAsync("git", [...args], {
    cwd,
    env: _CLEAN_GIT_ENV,
    timeout: 10_000,
  });
  return result.stdout.trim();
}

/** Initializes a git repository with one initial commit in `repoDir`. */
export async function initTestGitRepo(repoDir: string): Promise<void> {
  await mkdir(repoDir, { recursive: true });
  await runTestGit(repoDir, ["init", "--initial-branch=main"]);
  await writeFile(join(repoDir, "README.md"), "hello\n", "utf8");
  await runTestGit(repoDir, ["add", "README.md"]);
  await runTestGit(repoDir, ["commit", "-m", "initial"]);
}

/** Options for building a fake ExtensionContext for safety tests. */
export type FakeSafetyContextOptions = {
  cwd: string;
  mode?: ExtensionContext["mode"];
  hasUI?: boolean;
  signal?: AbortSignal;
  confirm?: (
    title: string,
    message: string,
    opts?: { signal?: AbortSignal; timeout?: number },
  ) => Promise<unknown>;
  omitConfirm?: boolean;
};

/** Builds a minimal ExtensionContext stub and confirm spy for safety tests. */
export function createFakeSafetyContext(
  options: Readonly<FakeSafetyContextOptions>,
): {
  ctx: ExtensionContext;
  setCwd: (nextCwd: string) => void;
  confirm: ReturnType<
    typeof vi.fn<
      (
        title: string,
        message: string,
        opts?: { signal?: AbortSignal; timeout?: number },
      ) => Promise<unknown>
    >
  >;
} {
  const {
    cwd,
    mode = "tui",
    hasUI = true,
    signal,
    omitConfirm = false,
  } = options;
  const confirm = vi.fn(
    options.confirm ??
      (async () => {
        return false;
      }),
  );
  const ui = omitConfirm ? {} : { confirm };
  // Stub provides only the ExtensionContext fields consumed by `authorize`.
  const rawCtx = {
    cwd,
    mode,
    hasUI,
    signal,
    ui,
  };
  const ctx = rawCtx as unknown as ExtensionContext;
  return {
    ctx,
    setCwd: (nextCwd: string) => {
      rawCtx.cwd = nextCwd;
    },
    confirm,
  };
}

/** Builds a write ToolCallEvent fixture. */
export function makeWriteEventFromPath(
  path: string,
  content = "data\n",
): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: "tc-write-1",
    toolName: "write",
    input: { path, content },
  };
}

/** Builds an edit ToolCallEvent fixture. */
export function makeEditEventFromPath(path: string): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: "tc-edit-1",
    toolName: "edit",
    input: { path, edits: [{ oldText: "a", newText: "b" }] },
  };
}

/** Builds a bash ToolCallEvent fixture. */
export function makeBashEventFromCommand(command: string): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: "tc-bash-1",
    toolName: "bash",
    input: { command },
  };
}

/** Constant 60-second remaining budget callback for safety tests. */
export function getSixtySecondsMs(): number {
  return 60_000;
}

/** Constant live-session predicate for safety tests. */
export function isAlwaysCurrent(): boolean {
  return true;
}

/** Tracks disposable safety fixtures and chmod restorations across a suite. */
export function createSafetySuiteCleanup(): {
  makeFixture: (
    options?: Readonly<CreateTempFixtureOptions>,
  ) => Promise<SafetyTempFixture>;
  registerChmodRestore: (
    options: Readonly<{ targetPath: string; mode: number }>,
  ) => void;
  initLockedBareRepo: (
    options: Readonly<{
      bareDir: string;
      subDirName: "objects" | "refs";
      mode: number;
      emptyStore?: boolean;
    }>,
  ) => Promise<void>;
  cleanupAll: () => Promise<void>;
} {
  const fixtures: SafetyTempFixture[] = [];
  const chmodTargets: Array<{ targetPath: string; mode: number }> = [];
  const registerChmodRestore = (
    options: Readonly<{ targetPath: string; mode: number }>,
  ): void => {
    chmodTargets.push({ targetPath: options.targetPath, mode: options.mode });
  };
  return {
    makeFixture: async (options) => {
      const fixture = await createSafetyTempFixture(options);
      fixtures.push(fixture);
      return fixture;
    },
    registerChmodRestore,
    initLockedBareRepo: async (options) => {
      const { bareDir, subDirName, mode, emptyStore = false } = options;
      await mkdir(bareDir, { recursive: true });
      await runTestGit(bareDir, ["init", "--bare"]);
      if (emptyStore && subDirName === "objects") {
        await Promise.all([
          rm(join(bareDir, "objects", "info"), {
            recursive: true,
            force: true,
          }),
          rm(join(bareDir, "objects", "pack"), {
            recursive: true,
            force: true,
          }),
        ]);
      }
      const lockedPath = join(bareDir, subDirName);
      await chmod(lockedPath, mode);
      registerChmodRestore({ targetPath: lockedPath, mode: 0o755 });
    },
    cleanupAll: async () => {
      await Promise.all(
        chmodTargets.splice(0).map(async ({ targetPath, mode }) => {
          try {
            await chmod(targetPath, mode);
          } catch {
            // Ignore already-deleted paths during cleanup.
          }
        }),
      );
      await Promise.all(
        fixtures.splice(0).map((fixture) => {
          return fixture.cleanup();
        }),
      );
    },
  };
}

/** Builds a mock `DescendantScanIo` returning fixed raw directory entries. */
export function createFakeDescendantIo(
  options: Readonly<{
    entries: ReadonlyArray<{ name: Buffer; isDir: boolean }>;
    onBufferOption: () => void;
  }>,
): DescendantScanIo {
  let readIndex = 0;
  return {
    opendir: async (_directoryPath, openOptions) => {
      if (openOptions?.encoding === "buffer") {
        options.onBufferOption();
      }
      return {
        read: async () => {
          const nextEntry = options.entries[readIndex];
          readIndex += 1;
          if (nextEntry === undefined) {
            return undefined;
          }
          return {
            name: nextEntry.name,
            isDirectory: () => {
              return nextEntry.isDir;
            },
            isSymbolicLink: () => {
              return false;
            },
          };
        },
        close: async () => {},
      };
    },
  };
}

/** Creates many empty files in bucketed subdirectories for budget tests. */
export async function populateEmptyFiles(
  options: Readonly<{
    baseDir: string;
    fileCount: number;
    bucketSize?: number;
  }>,
): Promise<void> {
  const { baseDir, fileCount, bucketSize = 250 } = options;
  const bucketCount = Math.ceil(fileCount / bucketSize);
  await Promise.all(
    Array.from({ length: bucketCount }, (_unused, bucketIndex) => {
      return mkdir(join(baseDir, `bucket-${bucketIndex}`), {
        recursive: true,
      });
    }),
  );
  for (let start = 0; start < fileCount; start += 200) {
    const end = Math.min(start + 200, fileCount);
    const batch = Array.from({ length: end - start }, (_unused, offset) => {
      const fileIndex = start + offset;
      const bucketIndex = Math.floor(fileIndex / bucketSize);
      return writeFile(
        join(baseDir, `bucket-${bucketIndex}`, `f-${fileIndex}.txt`),
        "",
        "utf8",
      );
    });
    await Promise.all(batch);
  }
}

/** Authorizes `git reset --hard` inside `cwd` with an approving dialog stub. */
export async function authorizeResetInDir(
  options: Readonly<{ cwd: string; packageDir: string }>,
): Promise<{
  decision: Awaited<ReturnType<typeof authorize>>;
  confirm: ReturnType<typeof createFakeSafetyContext>["confirm"];
}> {
  const workspace = await createWorkspace(options);
  const { ctx, confirm } = createFakeSafetyContext({
    cwd: options.cwd,
    confirm: async () => {
      return true;
    },
  });
  const decision = await authorize({
    workspace,
    event: makeBashEventFromCommand("git reset --hard"),
    ctx,
    remainingMs: getSixtySecondsMs,
    isCurrent: isAlwaysCurrent,
  });
  return { decision, confirm };
}

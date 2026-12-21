import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";

const _execFileAsync = promisify(execFile);

/** Clean environment for spawning isolated git commands inside tests. */
const _CLEAN_GIT_ENV: Record<string, string> = {
  PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  HOME: tmpdir(),
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Magpie Test",
  GIT_AUTHOR_EMAIL: "magpie-test@example.com",
  GIT_COMMITTER_NAME: "Magpie Test",
  GIT_COMMITTER_EMAIL: "magpie-test@example.com",
};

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
  const rawRoot = await mkdtemp(join(tmpdir(), "magpie-safety-"));
  const root = await realpath(rawRoot);
  const cwd = join(root, options.cwdName ?? "workspace");
  const outsideDir = join(root, "outside");
  const birdHome = join(root, "bird-home");
  const launchRoot = join(birdHome, options.launchName ?? "launch");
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
  const confirm = vi.fn(
    options.confirm ??
      (async () => {
        return false;
      }),
  );
  const ui = options.omitConfirm ? {} : { confirm };
  const ctx = {
    cwd: options.cwd,
    mode: options.mode ?? "tui",
    hasUI: options.hasUI ?? true,
    signal: options.signal,
    ui,
  } as unknown as ExtensionContext;
  return { ctx, confirm };
}

/** Builds a write ToolCallEvent fixture. */
export function createWriteEvent(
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
export function createEditEvent(path: string): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: "tc-edit-1",
    toolName: "edit",
    input: { path, edits: [{ oldText: "a", newText: "b" }] },
  };
}

/** Builds a bash ToolCallEvent fixture. */
export function createBashEvent(command: string): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: "tc-bash-1",
    toolName: "bash",
    input: { command },
  };
}

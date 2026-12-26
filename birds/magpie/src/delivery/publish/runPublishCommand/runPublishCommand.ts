import { spawn } from "node:child_process";
import { dropGitOverrides } from "../../gitState/createPersonGitEnvironment/createPersonGitEnvironment.ts";
import type { PublishContext } from "../publish.types.ts";

/** How a command ended, with its output if that was asked for. */
export type PublishCommandResult = {
  /** Missing if a signal ended the command. */
  exitCode: number | undefined;
  signal: NodeJS.Signals | undefined;
  stdout: string;
};

const _STDERR_FD = 2;

/**
 * Variables that would change what the arguments mean.
 *
 * `GH_REPO` and `GH_HOST` name another repository. The others make every path
 * a pattern, or make `gh` write for a terminal.
 */
const _DROPPED_VARIABLES: ReadonlySet<string> = new Set([
  "GH_FORCE_TTY",
  "GH_HOST",
  "GH_REPO",
  "GIT_GLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
  "GIT_LITERAL_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
]);

/**
 * Creates the environment of a command that changes something.
 *
 * It is the person's own, so their hooks, signing, and credentials work. What
 * points Git or `gh` at another repository, or changes their output or what the
 * arguments mean, is dropped, and `GH_HOST` is set to github.com. Without a
 * terminal, neither may wait for an answer.
 */
export function createPublishEnvironment(
  options: Readonly<Pick<PublishContext, "env" | "isInteractive">>,
): Record<string, string> {
  const { env, isInteractive } = options;
  const keptEntries = Object.entries(dropGitOverrides(env)).filter(([name]) => {
    return !_DROPPED_VARIABLES.has(name);
  });
  return {
    ...Object.fromEntries(keptEntries),
    // Without it, `gh` picks the only host that the person is logged in to.
    GH_HOST: "github.com",
    ...(isInteractive
      ? {}
      : { GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" }),
  };
}

/**
 * Runs `git` or `gh` in the workspace, without a shell and without a time
 * limit.
 *
 * Hooks and signing can take long. An interruption does not end the command
 * either, because half an action is harder to continue than a whole one. On a
 * terminal, Ctrl-C reaches the command itself. All output goes to stderr, and
 * `isCapturing` returns its stdout instead.
 */
export function runPublishCommand(
  options: Readonly<{
    context: PublishContext;
    tool: keyof PublishContext["tools"];
    args: readonly string[];
    isCapturing?: boolean;
  }>,
): Promise<PublishCommandResult> {
  const { context, tool, args, isCapturing = false } = options;
  const { scope, tools, isInteractive } = context;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(tools[tool], [...args], {
      cwd: scope.cwd,
      env: createPublishEnvironment(context),
      stdio: [
        isInteractive ? "inherit" : "ignore",
        isCapturing ? "pipe" : _STDERR_FD,
        _STDERR_FD,
      ],
    });
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.once("error", rejectPromise);
    child.once("close", (exitCode, signal) => {
      resolvePromise({
        exitCode: exitCode ?? undefined,
        signal: signal ?? undefined,
        stdout: Buffer.concat(chunks).toString("utf8"),
      });
    });
  });
}

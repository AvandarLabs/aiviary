import { Output } from "@avandar/aiviary-core";
import { escapeForDisplay } from "../../guards/safety/safetyConfirmHelpers.ts";
import { createPlanningScope } from "../../planning/workspace/workspaceHelpers.ts";
import type { DeliveryRequest } from "../args/args.types.ts";
import { buildDeliveryHelp, parseDeliveryArgs } from "../args/argsHelpers.ts";
import {
  formatReportForTerminal,
  formatStopForTerminal,
} from "../report/reportFormatHelpers.ts";
import {
  buildResumeCommand,
  createDeliveryResult,
  formatResultAsJson,
} from "../report/reportHelpers.ts";
import type { FinishedBuild, RunDeliveryOptions } from "./runDelivery.types.ts";
import { closeBuild, readBuildToShow } from "./savedBuildHelpers.ts";
import { startBuild } from "./startBuild.ts";

type WorkRequest = Exclude<DeliveryRequest, { kind: "help" | "version" }>;

const _COMMAND = "magpie --magpie-build";

/** Reports an error that happened outside a saved build's own stages. */
function _printError(error: unknown): void {
  const fix =
    error instanceof Error && "fix" in error && typeof error.fix === "string"
      ? error.fix
      : "Run `magpie --magpie-build --help` to see how builds work.";
  const message = error instanceof Error ? error.message : String(error);
  Output.error({
    command: _COMMAND,
    message: escapeForDisplay(message),
    fix: escapeForDisplay(fix),
  });
}

/** Refuses the requests that this version cannot carry out yet. */
function _createUnsupportedError(
  request: Readonly<Extract<WorkRequest, { kind: "resume" | "open-pr" }>>,
): Error {
  const { kind, buildId } = request;
  const problem =
    kind === "resume"
      ? `Build ${buildId} cannot be resumed by this version of Magpie.`
      : `Build ${buildId} cannot be published by this version of Magpie.`;
  return Object.assign(new Error(problem), {
    fix: `Show it with \`${buildResumeCommand(buildId)} --status\`, or end it with --close.`,
  });
}

/** Carries out one valid request. */
async function _runRequest(
  options: Readonly<{
    request: Readonly<WorkRequest>;
    runOptions: Readonly<RunDeliveryOptions>;
  }>,
): Promise<FinishedBuild> {
  const { request, runOptions } = options;
  if (request.kind === "resume" || request.kind === "open-pr") {
    throw _createUnsupportedError(request);
  }
  const { cwd, home, env } = runOptions;
  const scope = await createPlanningScope({ cwd, home, env, create: false });
  switch (request.kind) {
    case "status":
      return readBuildToShow({ scope, buildId: request.buildId });
    case "close":
      return closeBuild({ scope, buildId: request.buildId });
    case "new":
      return startBuild({
        request,
        runOptions,
        scope,
        isInteractive:
          !request.isNonInteractive &&
          process.stdin.isTTY === true &&
          process.stderr.isTTY === true,
      });
  }
}

/**
 * Prints how a build ended and returns the exit code.
 *
 * A stop goes only to stderr, so stdout holds JSON exactly when the command
 * succeeded.
 */
function _printFinishedBuild(finishedBuild: Readonly<FinishedBuild>): number {
  const { scope, draft, record, savedStop } = finishedBuild;
  const { birdHome } = scope;
  if (savedStop !== undefined) {
    const { stop, stopGuardRunId: guardRunId } = savedStop;
    Output.error({
      command: _COMMAND,
      message: formatStopForTerminal({ birdHome, record, stop, guardRunId }),
      fix: `${stop.fix} See the report with \`${buildResumeCommand(record.buildId)} --status\`.`,
    });
    return 1;
  }
  const result = createDeliveryResult({ birdHome, record, draft });
  process.stderr.write(formatReportForTerminal(result));
  process.stdout.write(`${formatResultAsJson(result)}\n`);
  return 0;
}

/** Ignores a failed write to a terminal or pipe that is gone. */
function _ignoreLostOutput(): void {
  return undefined;
}

/**
 * Runs one `magpie --magpie-build ...` command and returns its exit code.
 *
 * A command that succeeds prints exactly one JSON object on stdout. Everything
 * else goes to stderr, and a stop, a refusal, or an interruption returns 1.
 */
export async function runDelivery(
  options: Readonly<RunDeliveryOptions>,
): Promise<number> {
  // Closing the terminal ends a build, which must still save why it stopped.
  // Without a listener, the next line on stderr would end the process first.
  // It stays, because a failed write is reported only after this returns.
  process.stderr.on("error", _ignoreLostOutput);
  try {
    const request = parseDeliveryArgs(options.argv);
    if (request.kind === "help") {
      process.stdout.write(buildDeliveryHelp());
      return 0;
    }
    if (request.kind === "version") {
      process.stdout.write(`magpie ${options.version}\n`);
      return 0;
    }
    return _printFinishedBuild(
      await _runRequest({ request, runOptions: options }),
    );
  } catch (error: unknown) {
    _printError(error);
    return 1;
  }
}

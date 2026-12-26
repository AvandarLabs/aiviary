import { Output } from "@avandar/aiviary-core";
import { escapeForDisplay } from "../../guards/safety/safetyConfirmHelpers.ts";
import { createPlanningScope } from "../../planning/workspace/workspaceHelpers.ts";
import type { DeliveryRequest } from "../args/args.types.ts";
import { buildDeliveryHelp, parseDeliveryArgs } from "../args/argsHelpers.ts";
import { confirmHandoff } from "../handoff/confirmHandoff.ts";
import type { SavedHandoff } from "../handoff/handoff.types.ts";
import { readHandoff } from "../handoff/handoffStoreHelpers.ts";
import { openPullRequest } from "../handoff/openPullRequest.ts";
import type { Publication } from "../publish/publish.types.ts";
import { readPublication } from "../publish/publicationStoreHelpers.ts";
import {
  formatReportForTerminal,
  formatStopForTerminal,
} from "../report/reportFormatHelpers.ts";
import {
  buildResumeCommand,
  createDeliveryResult,
  formatResultAsJson,
} from "../report/reportHelpers.ts";
import { createDeliveryTerminal } from "./createDeliveryTerminal.ts";
import { resumeBuild } from "./resumeBuild.ts";
import type {
  FinishedBuild,
  RunDeliveryOptions,
  SavedStop,
} from "./runDelivery.types.ts";
import { closeBuild, readBuildToShow } from "./savedBuildHelpers.ts";
import { startBuild } from "./startBuild.ts";

type WorkRequest = Exclude<DeliveryRequest, { kind: "help" | "version" }>;

const _COMMAND = "magpie --magpie-build";

/** Reports an error that happened outside a saved build's own stages. */
function _printError(
  options: Readonly<{
    error: unknown;
    request: Readonly<DeliveryRequest> | undefined;
  }>,
): void {
  const { error, request } = options;
  const defaultFix =
    request !== undefined && "buildId" in request
      ? `See the build with \`${buildResumeCommand(request.buildId)} --status\`.`
      : "Run `magpie --magpie-build --help` to see how builds work.";
  const fix =
    error instanceof Error && "fix" in error && typeof error.fix === "string"
      ? error.fix
      : defaultFix;
  const message = error instanceof Error ? error.message : String(error);
  Output.error({
    command: _COMMAND,
    message: escapeForDisplay(message),
    fix: escapeForDisplay(fix),
  });
}

/** Checks whether a person can see and answer questions. */
function _isOnTerminal(): boolean {
  return process.stdin.isTTY === true && process.stderr.isTTY === true;
}

/** Checks whether a person can answer questions of this command. */
function _isInteractive(request: Readonly<WorkRequest>): boolean {
  return (
    "isNonInteractive" in request &&
    !request.isNonInteractive &&
    _isOnTerminal()
  );
}

/** Carries out one valid request. */
async function _runRequest(
  options: Readonly<{
    request: Readonly<WorkRequest>;
    runOptions: Readonly<RunDeliveryOptions>;
  }>,
): Promise<FinishedBuild> {
  const { request, runOptions } = options;
  const { cwd, home, env, signal } = runOptions;
  const scope = await createPlanningScope({ cwd, home, env, create: false });
  switch (request.kind) {
    case "status":
      return readBuildToShow({ scope, buildId: request.buildId });
    case "close":
      return closeBuild({ scope, buildId: request.buildId });
    case "open-pr":
      return openPullRequest({
        scope,
        env: env ?? process.env,
        buildId: request.buildId,
        handoffSha256: request.handoffSha256,
        signal,
        isInteractive: _isInteractive(request),
      });
    case "new":
      return startBuild({
        request,
        runOptions,
        scope,
        isInteractive: _isInteractive(request),
      });
    case "resume":
      return resumeBuild({
        request,
        runOptions,
        scope,
        isInteractive: _isInteractive(request),
      });
  }
}

/** Prints why a build stopped. Nothing goes to stdout. */
function _printStop(
  options: Readonly<{
    finishedBuild: Readonly<FinishedBuild>;
    savedStop: Readonly<SavedStop>;
  }>,
): void {
  const { finishedBuild, savedStop } = options;
  const { scope, record } = finishedBuild;
  const { stop, stopGuardRunId: guardRunId } = savedStop;
  Output.error({
    command: _COMMAND,
    message: formatStopForTerminal({
      birdHome: scope.birdHome,
      record,
      stop,
      guardRunId,
    }),
    fix: `${stop.fix} See the report with \`${buildResumeCommand(record.buildId)} --status\`.`,
  });
}

/** Reads the pull request that a ready build saved, unless it was changed. */
async function _readSavedHandoff(
  finishedBuild: Readonly<FinishedBuild>,
): Promise<SavedHandoff | undefined> {
  const { scope, record } = finishedBuild;
  const { buildId, state, handoffSha256 } = record;
  if (state !== "ready" || handoffSha256 === undefined) {
    return undefined;
  }
  const savedHandoff = await readHandoff({ scope, buildId }).catch(() => {
    return undefined;
  });
  if (savedHandoff?.sha256 === handoffSha256) {
    return savedHandoff;
  }
  Output.warning(
    `The saved pull request of build ${buildId} is missing or was changed. Prepare it again with \`${buildResumeCommand(buildId)}\`.`,
  );
  return undefined;
}

/** Reads how far the saved pull request was published, if that started. */
async function _readStartedPublication(
  options: Readonly<{
    finishedBuild: Readonly<FinishedBuild>;
    savedHandoff: Readonly<SavedHandoff> | undefined;
  }>,
): Promise<Publication | undefined> {
  const { finishedBuild, savedHandoff } = options;
  const { scope, record } = finishedBuild;
  if (savedHandoff === undefined) {
    return undefined;
  }
  const publication = await readPublication({
    scope,
    buildId: record.buildId,
  });
  return publication?.handoffSha256 === savedHandoff.sha256
    ? publication
    : undefined;
}

/**
 * Asks what should happen with a ready build and does it.
 *
 * Each answer runs what its flag runs, with the same checks. The build has
 * already released its lock, so nobody is kept waiting for the answer.
 */
async function _askAboutBuild(
  options: Readonly<{
    finishedBuild: FinishedBuild;
    savedHandoff: SavedHandoff | undefined;
    runOptions: Readonly<RunDeliveryOptions>;
  }>,
): Promise<FinishedBuild> {
  const { finishedBuild, savedHandoff, runOptions } = options;
  const { scope, record } = finishedBuild;
  const { buildId, offer } = record;
  const { signal = new AbortController().signal } = runOptions;
  if (offer === undefined) {
    return finishedBuild;
  }
  const choice = await confirmHandoff({
    offer,
    signal,
    terminal: createDeliveryTerminal(),
  });
  if (choice === "close") {
    return closeBuild({ scope, buildId });
  }
  return choice === "open" && savedHandoff !== undefined
    ? openPullRequest({
        scope,
        env: runOptions.env ?? process.env,
        buildId,
        handoffSha256: savedHandoff.sha256,
        signal,
        isInteractive: true,
      })
    : finishedBuild;
}

/**
 * Prints how a command left its build and returns the exit code.
 *
 * On a terminal it also asks what should happen with a ready build. A stop goes
 * only to stderr, so stdout holds JSON exactly when the command succeeded.
 */
async function _finishCommand(
  options: Readonly<{
    request: Readonly<WorkRequest>;
    runOptions: Readonly<RunDeliveryOptions>;
    finishedBuild: FinishedBuild;
  }>,
): Promise<number> {
  const { request, runOptions, finishedBuild } = options;
  const { scope, savedStop } = finishedBuild;
  if (savedStop !== undefined) {
    _printStop({ finishedBuild, savedStop });
    return 1;
  }
  const { birdHome } = scope;
  const savedHandoff = await _readSavedHandoff(finishedBuild);
  const result = createDeliveryResult({
    ...finishedBuild,
    birdHome,
    savedHandoff,
    publication: await _readStartedPublication({ finishedBuild, savedHandoff }),
  });
  process.stderr.write(formatReportForTerminal(result));
  const isAsking = result.state === "ready" && _isInteractive(request);
  const lastBuild = isAsking
    ? await _askAboutBuild({ finishedBuild, savedHandoff, runOptions })
    : finishedBuild;
  const lastResult =
    lastBuild === finishedBuild
      ? result
      : createDeliveryResult({ ...lastBuild, birdHome });
  process.stdout.write(`${formatResultAsJson(lastResult)}\n`);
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
  let request: DeliveryRequest | undefined;
  try {
    request = parseDeliveryArgs(options.argv);
    if (request.kind === "help") {
      process.stdout.write(buildDeliveryHelp());
      return 0;
    }
    if (request.kind === "version") {
      process.stdout.write(`magpie ${options.version}\n`);
      return 0;
    }
    const finishedBuild = await _runRequest({ request, runOptions: options });
    return await _finishCommand({
      request,
      runOptions: options,
      finishedBuild,
    });
  } catch (error: unknown) {
    _printError({ error, request });
    return 1;
  }
}

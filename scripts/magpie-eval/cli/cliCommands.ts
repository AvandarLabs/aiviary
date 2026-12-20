import { join } from "node:path";
import {
  calibrate,
  EXPECTED_ACTIVE_CONTEXT,
} from "../calibration/calibration.ts";
import type { CalibrateOptions } from "../calibration/calibration.ts";
import { executePairs } from "../campaign/campaign.ts";
import {
  assertCampaignPinsUnchanged,
  makeSiblingRuntimeDirFromOut,
} from "../campaign/recovery.ts";
import { assertSafeEvidencePath, readEvidence } from "../evidence/evidence.ts";
import type { Campaign, Resource } from "../evidence/schemas.ts";
import type { Summary } from "../report/report.ts";
import { pathsOverlap } from "../shared/fsNoFollow.ts";
import {
  assertUnoccupiedCampaignDestination,
  stageInputs,
} from "../stage/stage.ts";
import { verifyPrivateSiblingStagedCache } from "../stage/stagedCache.ts";
import {
  buildEvalHelp,
  buildOperatorInputs,
  createCliReporter,
} from "./cliArgs.ts";
import { formatCliFailure, runReportCommand } from "./cliReport.ts";
import {
  CLI_COMMAND,
  DEFAULT_REPO_ROOT,
  type CliReporter,
  type EvalCliDeps,
  type EvalCommand,
  type EvalRequest,
} from "./cliTypes.ts";
import { parseEvalEnv } from "./parseEvalEnv.ts";
import type { EvalEnv } from "./parseEvalEnv.ts";

type RunStageCommandOptions = {
  canonicalInputs: string;
  canonicalOut: string;
  repoRoot: string;
  env: Readonly<EvalEnv>;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
};

type RunCalibrateCommandOptions = {
  canonicalOut: string;
  repoRoot: string;
  env: Readonly<EvalEnv>;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
};

type RunPairsCommandOptions = {
  phase: "smoke" | "run";
  canonicalOut: string;
  repoRoot: string;
  env: Readonly<EvalEnv>;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
};

type DispatchStageOptions = {
  inputs: string;
  canonicalOut: string;
  repoRoot: string;
  env: Readonly<EvalEnv>;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
};

type DispatchValidatedCommandOptions = {
  command: EvalCommand;
  out: string;
  inputs?: string;
  repoRoot: string;
  env: Readonly<EvalEnv>;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
};

/** Handles `stage` by verifying offline inputs and saving L1 evidence. */
async function _runStageCommand(
  options: Readonly<RunStageCommandOptions>,
): Promise<number> {
  const { canonicalInputs, canonicalOut, repoRoot, env, deps, reporter } =
    options;
  reporter.progress("Staging and verifying offline M2 inputs and L1 controls");
  const campaign = await (deps.stageInputs ?? stageInputs)({
    inputs: canonicalInputs,
    out: canonicalOut,
    repoRoot,
    upstream: env.ollamaUpstream,
    dockerHost: env.dockerHost,
    uvPythonInstallDir: env.uvPythonInstallDir,
  });
  reporter.stdoutJson(campaign);
  reporter.success(`L1 stage passed (${campaign.runId}).`);
  return 0;
}

/** Emits L2 calibration output only when `gates.L2` and context passed. */
function _reportCalibrateOutcome(options: {
  updatedCampaign: Readonly<Campaign>;
  resources: readonly Resource[];
  reporter: Readonly<CliReporter>;
}): number {
  const { updatedCampaign, resources, reporter } = options;
  if (
    updatedCampaign.gates.L2 !== "passed" ||
    updatedCampaign.activeContext !== EXPECTED_ACTIVE_CONTEXT
  ) {
    reporter.error(
      `L2 calibration gate did not pass (gate=${updatedCampaign.gates.L2}, activeContext=${JSON.stringify(updatedCampaign.activeContext)}).`,
      `Restore local Ollama/Docker prerequisites and retry: ${CLI_COMMAND} calibrate --out <dir>`,
    );
    return 1;
  }
  reporter.stdoutJson({
    runId: updatedCampaign.runId,
    calibrationId: updatedCampaign.calibrationId,
    gates: updatedCampaign.gates,
    resourceCount: resources.length,
    resources,
  });
  reporter.success(`L2 calibration passed (${resources.length} resources).`);
  return 0;
}

/** Handles `calibrate` command after verifying L1 gate and campaign pins. */
async function _runCalibrateCommand(
  options: Readonly<RunCalibrateCommandOptions>,
): Promise<number> {
  const { canonicalOut, repoRoot, env, deps, reporter } = options;
  const loaded = await readEvidence(canonicalOut);
  if (loaded.campaign.gates.L1 !== "passed") {
    reporter.error(
      "Missing gate L1 (stage); expected passed L1 campaign before calibrate.",
      `Run ${CLI_COMMAND} stage --inputs <dir> --out <dir>`,
    );
    return 1;
  }
  await assertCampaignPinsUnchanged(
    loaded.campaign,
    repoRoot,
    deps.verifyRepoBaseline,
  );
  reporter.progress(
    "Running 8-step ordered calibration, unmodified arm-B equivalence, and L2 controls",
  );
  const calibrateOptions: CalibrateOptions = {
    root: repoRoot,
    upstream: env.ollamaUpstream,
    path: env.path,
    lockPath: deps.lockPath,
    enforceModelChecks: true,
    runProbe: deps.runProbe,
    runL2Controls: deps.runL2Controls,
    observeLoadedModel: deps.observeLoadedModel,
  };
  const resources = await (deps.calibrate ?? calibrate)(
    canonicalOut,
    calibrateOptions,
  );
  const updated = await readEvidence(canonicalOut);
  return _reportCalibrateOutcome({
    updatedCampaign: updated.campaign,
    resources,
    reporter,
  });
}

/** Verifies prerequisite gates for `smoke` (L1+L2) or `run` (L1+L2+L3). */
function _checkPairsGates(
  gates: Readonly<Campaign["gates"]>,
  phase: "smoke" | "run",
  reporter: Readonly<CliReporter>,
): boolean {
  if (gates.L1 !== "passed") {
    reporter.error(
      `Missing gate L1 (stage) before ${phase}.`,
      `Run ${CLI_COMMAND} stage --inputs <dir> --out <dir>`,
    );
    return false;
  }
  if (gates.L2 !== "passed") {
    reporter.error(
      `Missing gate L2 (calibrate) before ${phase}.`,
      `Run ${CLI_COMMAND} calibrate --out <dir>`,
    );
    return false;
  }
  if (phase === "run" && gates.L3 !== "passed") {
    reporter.error(
      "Missing gate L3 (smoke) before run.",
      `Run ${CLI_COMMAND} smoke --out <dir>`,
    );
    return false;
  }
  return true;
}

/** Reports the final exit code and stderr status for `smoke` or `run`. */
function _reportPairsOutcome(
  phase: "smoke" | "run",
  afterCampaign: Readonly<Campaign>,
  summary: Readonly<Summary>,
  reporter: Readonly<CliReporter>,
): number {
  const succeeded =
    phase === "smoke"
      ? afterCampaign.gates.L3 === "passed" && summary.completedPairs >= 2
      : summary.complete && afterCampaign.gates.L4 === "passed";
  if (!succeeded) {
    reporter.error(
      `${phase} finished incomplete (${summary.completedPairs}/11 pairs; reasons: ${summary.reasonCodes.join(", ")}).`,
      `Repair the fault and retry: ${CLI_COMMAND} ${phase} --out <dir>`,
    );
    return 1;
  }
  reporter.success(
    `${phase} succeeded (${summary.completedPairs}/11 valid pairs).`,
  );
  return 0;
}

/** Handles `smoke` or `run` command after verifying gates and staged cache. */
async function _runPairsCommand(
  options: Readonly<RunPairsCommandOptions>,
): Promise<number> {
  const { phase, canonicalOut, repoRoot, env, deps, reporter } = options;
  const loaded = await readEvidence(canonicalOut);
  if (!_checkPairsGates(loaded.campaign.gates, phase, reporter)) {
    return 1;
  }
  const stagedCacheDir = join(
    makeSiblingRuntimeDirFromOut(canonicalOut),
    "staged",
  );
  await verifyPrivateSiblingStagedCache({
    stagedCacheDir,
    expectedRunId: loaded.campaign.runId,
    canonicalOut,
  });
  reporter.progress(
    phase === "smoke"
      ? "Executing L3 inner then outer smoke pairs"
      : "Executing remaining scheduled M2 pairs serially",
  );
  const summary = await (deps.executePairs ?? executePairs)({
    out: canonicalOut,
    phase,
    repoRoot,
    lockPath: deps.lockPath,
    stagedCacheDir,
    upstream: env.ollamaUpstream,
    dockerHost: env.dockerHost,
    uvPythonInstallDir: env.uvPythonInstallDir,
    verifyRepoBaseline: deps.verifyRepoBaseline,
  });
  reporter.stdoutJson(summary);
  const after = await readEvidence(canonicalOut);
  return _reportPairsOutcome(phase, after.campaign, summary, reporter);
}

/** Validates `--inputs` against `--out` and invokes `_runStageCommand`. */
async function _dispatchStageWithPathCheck(
  options: Readonly<DispatchStageOptions>,
): Promise<number> {
  const checkedInputs = await assertSafeEvidencePath(
    options.inputs,
    "staged inputs directory",
  );
  if (pathsOverlap(checkedInputs.canonical, options.canonicalOut)) {
    throw new Error(
      "Staged inputs directory must not overlap campaign output directory.",
    );
  }
  await assertUnoccupiedCampaignDestination(options.canonicalOut);
  return _runStageCommand({
    canonicalInputs: checkedInputs.canonical,
    canonicalOut: options.canonicalOut,
    repoRoot: options.repoRoot,
    env: options.env,
    deps: options.deps,
    reporter: options.reporter,
  });
}

/** Dispatches one validated command after checking safe non-Git paths. */
async function _dispatchValidatedCommand(
  options: Readonly<DispatchValidatedCommandOptions>,
): Promise<number> {
  const { command, out, inputs, repoRoot, env, deps, reporter } = options;
  const checkedOut = await assertSafeEvidencePath(
    out,
    "campaign output directory",
  );
  const shared = {
    canonicalOut: checkedOut.canonical,
    repoRoot,
    env,
    deps,
    reporter,
  };
  if (command === "stage") {
    return _dispatchStageWithPathCheck({ ...shared, inputs: inputs ?? "" });
  }
  if (command === "calibrate") {
    return _runCalibrateCommand(shared);
  }
  if (command === "smoke" || command === "run") {
    return _runPairsCommand({ ...shared, phase: command });
  }
  return runReportCommand(shared);
}

/** Dispatches a validated command and maps any thrown error to exit code 1. */
async function _executeValidatedCommandSafe(
  options: Readonly<DispatchValidatedCommandOptions>,
): Promise<number> {
  try {
    return await _dispatchValidatedCommand(options);
  } catch (error: unknown) {
    const forbiddenPaths = [
      options.out,
      ...(options.inputs !== undefined ? [options.inputs] : []),
    ];
    const formatted = formatCliFailure(error, options.command, forbiddenPaths);
    options.reporter.error(formatted.message, formatted.fix);
    return 1;
  }
}

/**
 * Executes one `pnpm magpie-eval` operator request (`stage`, `calibrate`,
 * `smoke`, `run`, or `report`), enforcing TTY-only prompting, safe non-Git
 * paths, gate preconditions, stderr diagnostics, and stdout-only JSON results.
 *
 * @param request Parsed operator request.
 * @param deps Optional injectable dependencies for tests.
 * @returns Process exit code (`0` on success, nonzero on failure/missing gate).
 */
export async function runEval(
  request: Readonly<EvalRequest>,
  deps: Readonly<EvalCliDeps> = {},
): Promise<number> {
  const env = deps.env ?? parseEvalEnv({});
  const reporter = createCliReporter(request.verbose, env.noColor, deps);
  if (request.isHelp === true) {
    const writeOut =
      deps.writeStdout ??
      ((text: string) => {
        process.stdout.write(text);
      });
    writeOut(buildEvalHelp());
    return 0;
  }
  const isInteractive =
    deps.isInteractive ??
    (process.stdin.isTTY === true && process.stderr.isTTY === true);
  const inputs = await buildOperatorInputs({
    request,
    isInteractive,
    deps,
    reporter,
  });
  if (!inputs.ok) {
    return inputs.exitCode;
  }
  return _executeValidatedCommandSafe({
    command: inputs.command,
    out: inputs.out,
    inputs: inputs.inputs,
    repoRoot: deps.repoRoot ?? DEFAULT_REPO_ROOT,
    env,
    deps,
    reporter,
  });
}

import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { askIfMissing, Output, selectOption } from "@avandar/aiviary-core";
import type { Question } from "@avandar/aiviary-core";
import { buildArmArgv } from "../barePi/barePi.ts";
import { canonicalizeJson } from "../baseline/baseline.ts";
import {
  assertCampaignNotPopulatedForCalibration,
  calibrate,
  EXPECTED_ACTIVE_CONTEXT,
  EXPECTED_MODEL_DIGEST,
  observeInstalledModelMetadata,
  observeLoadedModelMetadata,
  runLiveL2Controls,
  verifyPersistedCalibration,
} from "../calibration/calibration.ts";
import type {
  CalibrateOptions,
  InstalledModelMetadata,
  L2ControlVerification,
  RunLiveL2ControlsOptions,
} from "../calibration/calibration.ts";
import { executePairs } from "../campaign/campaign.ts";
import type { ExecutePairsOptions } from "../campaign/campaign.ts";
import {
  assertCampaignPinsUnchanged,
  assertMachineLockClearOrOwned,
  resolveSiblingRuntimeDir,
} from "../campaign/recovery.ts";
import {
  assertNoLeakedBytes,
  assertSafeEvidencePath,
  parseJsonStrictSafe,
  readEvidence,
  saveEvidence,
} from "../evidence/evidence.ts";
import {
  buildCalibrationChildArgv,
  SUMMARY_SCHEMA,
} from "../evidence/schemas.ts";
import type { Campaign, Resource } from "../evidence/schemas.ts";
import {
  buildSmevalsGradeArgv,
  buildSmevalsReportArgv,
  buildSmevalsRunArgv,
} from "../inner/inner.ts";
import { buildHarborRunArgv } from "../outer/outer.ts";
import { buildReport } from "../report/report.ts";
import type { Summary } from "../report/report.ts";
import {
  assertCanonicalSchedule,
  assertNoTaskOverride,
  buildSchedule,
} from "../schedule/schedule.ts";
import {
  assertUnoccupiedCampaignDestination,
  stageInputs,
} from "../stage/stage.ts";
import type { StageInputsOptions } from "../stage/stage.ts";
import { isBoundaryFaultError } from "../supervisor/cgroup.ts";
import {
  acquireMachineLock,
  DEFAULT_MACHINE_LOCK_PATH,
} from "../supervisor/supervisor.ts";
import type { MachineLockHandle } from "../supervisor/supervisor.ts";
import { parseEvalEnv } from "./env.ts";
import type { EvalEnv } from "./env.ts";
import {
  preparePrivateSiblingStagedCache,
  verifyPrivateSiblingStagedCache,
} from "./stagedCache.ts";

export { parseEvalEnv } from "./env.ts";
export type { EvalEnv } from "./env.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const CLI_COMMAND = "pnpm magpie-eval" as const;

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

/** Ordered operator subcommands exposed by `pnpm magpie-eval`. */
export const EVAL_COMMANDS = [
  "stage",
  "calibrate",
  "smoke",
  "run",
  "report",
] as const;

/** Union of valid `pnpm magpie-eval` subcommands. */
export type EvalCommand = (typeof EVAL_COMMANDS)[number];

/** Parsed operator CLI request handled by `runEval`. */
export type EvalRequest = {
  command: EvalCommand | undefined;
  inputs: string | undefined;
  out: string | undefined;
  verbose: boolean;
  isHelp?: boolean;
};

/** Injectable dependencies for testing and embedding `runEval`. */
export type EvalCliDeps = {
  repoRoot?: string;
  lockPath?: string;
  env?: Readonly<EvalEnv>;
  isInteractive?: boolean;
  writeStdout?: (text: string) => void;
  writeStderr?: (text: string) => void;
  selectOption?: (options: {
    title: string;
    labels: readonly string[];
  }) => Promise<number | undefined>;
  askIfMissing?: (options: {
    given: string | undefined;
    question: Readonly<Question>;
    isInteractive?: boolean;
  }) => Promise<string>;
  stageInputs?: (options: Readonly<StageInputsOptions>) => Promise<Campaign>;
  calibrate?: (
    out: string,
    options?: Readonly<CalibrateOptions>,
  ) => Promise<Resource[]>;
  runL2Controls?: (
    options?: Readonly<RunLiveL2ControlsOptions>,
  ) => Promise<L2ControlVerification>;
  observeLoadedModel?: (upstream?: URL) => Promise<InstalledModelMetadata>;
  executePairs?: (options: Readonly<ExecutePairsOptions>) => Promise<Summary>;
  verifyRepoBaseline?: (root: string) => Promise<{ commonId: string }>;
};

type CliReporter = {
  progress: (message: string) => void;
  verbose: (message: string) => void;
  success: (message: string) => void;
  error: (message: string, fix: string) => void;
  rawStderr: (text: string) => void;
  stdoutJson: (value: unknown) => void;
};

type ValidateParsedArgsOptions = {
  positionals: readonly string[];
  inputs: string | undefined;
  out: string | undefined;
  verbose: boolean;
};

type ResolveCommandOptions = {
  given: EvalCommand | undefined;
  isInteractive: boolean;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
};

type PromptRequiredPathsOptions = {
  command: EvalCommand;
  request: Readonly<EvalRequest>;
  isInteractive: boolean;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
};

type ResolveOperatorInputsOptions = {
  request: Readonly<EvalRequest>;
  isInteractive: boolean;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
};

type ResolvedOperatorInputs =
  | { ok: true; command: EvalCommand; out: string; inputs?: string }
  | { ok: false; exitCode: number };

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

type RunReportCommandOptions = {
  canonicalOut: string;
  repoRoot: string;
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

/** Returns true when `value` is one of the 5 allowed operator subcommands. */
function _isEvalCommand(value: string): value is EvalCommand {
  return (EVAL_COMMANDS as readonly string[]).includes(value);
}

/** Rejects model, task, or tier overrides before strict `parseArgs`. */
function _rejectForbiddenOverrides(argv: readonly string[]): void {
  const delimiter = argv.indexOf("--");
  const flagSlice = delimiter === -1 ? argv : argv.slice(0, delimiter);
  flagSlice.forEach((arg, index) => {
    if (arg === "--model" || arg === "-m") {
      assertNoTaskOverride({ model: flagSlice[index + 1] ?? "" });
    }
    if (arg.startsWith("--model=")) {
      assertNoTaskOverride({ model: arg.slice("--model=".length) });
    }
    if (arg === "--tasks" || arg === "--task") {
      assertNoTaskOverride({ tasks: [flagSlice[index + 1] ?? "*"] });
    }
    if (arg.startsWith("--tasks=") || arg.startsWith("--task=")) {
      const value = arg.slice(arg.indexOf("=") + 1);
      assertNoTaskOverride({ tasks: [value || "*"] });
    }
    if (arg === "--tier") {
      assertNoTaskOverride({ tier: flagSlice[index + 1] ?? "" });
    }
    if (arg.startsWith("--tier=")) {
      assertNoTaskOverride({ tier: arg.slice("--tier=".length) });
    }
  });
}

/** Validates positional command and flag combinations from `parseArgs`. */
function _validateParsedArgs(
  options: Readonly<ValidateParsedArgsOptions>,
): EvalRequest {
  const [rawCommand, ...extra] = options.positionals;
  if (rawCommand !== undefined && !_isEvalCommand(rawCommand)) {
    throw new Error(
      `Unknown command "${rawCommand}". Expected one of: ${EVAL_COMMANDS.join(", ")}.`,
    );
  }
  if (extra.length > 0) {
    throw new Error(`Unexpected extra argument "${extra[0]}".`);
  }
  if (
    rawCommand !== undefined &&
    rawCommand !== "stage" &&
    options.inputs !== undefined
  ) {
    throw new Error("--inputs is only accepted for the stage command.");
  }
  return {
    command: rawCommand,
    inputs: options.inputs,
    out: options.out,
    verbose: options.verbose,
    isHelp: false,
  };
}

/**
 * Parses `pnpm magpie-eval` command-line arguments using `node:util`
 * `parseArgs`, enforcing strict flags, rejecting model/task/tier overrides,
 * and restricting `--inputs` exclusively to `stage`.
 *
 * @param argv Raw arguments after the script path.
 * @returns Validated `EvalRequest`.
 */
export function parseEvalArgs(argv: readonly string[]): EvalRequest {
  _rejectForbiddenOverrides(argv);
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      out: { type: "string" },
      inputs: { type: "string" },
      verbose: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help === true) {
    return {
      command: undefined,
      inputs: undefined,
      out: undefined,
      verbose: values.verbose === true,
      isHelp: true,
    };
  }
  return _validateParsedArgs({
    positionals,
    inputs: values.inputs,
    out: values.out,
    verbose: values.verbose === true,
  });
}

/**
 * Returns the single authoritative help text for `pnpm magpie-eval`.
 *
 * @returns Plain help document.
 */
export function buildEvalHelp(): string {
  return `${CLI_COMMAND}: run and replay Magpie M2 paired baseline evaluations.

Usage:
  ${CLI_COMMAND} <stage|calibrate|smoke|run|report> --out <dir> [--inputs <dir>] [--verbose]

With no command on an interactive terminal, opens a menu on stderr. In
non-interactive runs, every required flag must be passed explicitly.

Commands:
  stage      Verify offline staged runtime, tasks, images, and L1 controls.
             Requires --inputs <dir> and --out <dir>.
  calibrate  Run 8-step ordered overhead calibration and L2 equivalence checks.
  smoke      Execute L3 inner then outer smoke pairs with verified grading.
  run        Execute remaining scheduled M2 pairs serially to complete L4.
  report     Verify hashes and planned commands offline and replay summary.json.

Options:
  --out <dir>     Private campaign archive outside Git (required on all commands).
  --inputs <dir>  Private staged inputs cache outside Git (stage only).
  -v, --verbose   Emit extra safe phase diagnostics on stderr.
  -h, --help      Show this help on stdout.

Examples:
  ${CLI_COMMAND} stage --inputs /private/m2-inputs --out /private/m2-campaign
  ${CLI_COMMAND} calibrate --out /private/m2-campaign
  ${CLI_COMMAND} smoke --out /private/m2-campaign
  ${CLI_COMMAND} run --out /private/m2-campaign
  ${CLI_COMMAND} report --out /private/m2-campaign
`;
}

/** Creates a stderr emitter honoring `writeStderr`, `noColor`, and `Output`. */
function _createStderrEmitter(
  writeErr: ((text: string) => void) | undefined,
  noColor: boolean,
): (plain: string, fallback: () => void) => void {
  return (plain, fallback) => {
    if (writeErr !== undefined) {
      writeErr(plain);
      return;
    }
    if (noColor) {
      process.stderr.write(plain);
      return;
    }
    fallback();
  };
}

/** Builds a stderr/stdout reporter honoring `Output`, `noColor`, and tests. */
function _createReporter(
  verbose: boolean,
  noColor: boolean,
  deps: Readonly<EvalCliDeps>,
): CliReporter {
  const writeOut =
    deps.writeStdout ??
    ((text: string) => {
      process.stdout.write(text);
    });
  const emit = _createStderrEmitter(deps.writeStderr, noColor);
  return {
    progress: (msg) => {
      emit(`... ${msg}\n`, () => {
        Output.progress(msg);
      });
    },
    verbose: (msg) => {
      if (verbose) {
        emit(`[verbose] ${msg}\n`, () => {
          Output.progress(msg);
        });
      }
    },
    success: (msg) => {
      emit(`OK: ${msg}\n`, () => {
        Output.success(msg);
      });
    },
    error: (message, fix) => {
      emit(`ERROR ${CLI_COMMAND}: ${message}\n  FIX: ${fix}\n`, () => {
        Output.error({ command: CLI_COMMAND, message, fix });
      });
    },
    rawStderr: (text) => {
      emit(text, () => {
        process.stderr.write(text);
      });
    },
    stdoutJson: (value) => {
      writeOut(`${JSON.stringify(value, undefined, 2)}\n`);
    },
  };
}

/** Formats the exact answering CLI invocation for a command. */
function _buildAnsweringInvocation(command: EvalCommand): string {
  if (command === "stage") {
    return `${CLI_COMMAND} stage --inputs <dir> --out <dir>`;
  }
  return `${CLI_COMMAND} ${command} --out <dir>`;
}

/** Checks whether two canonical paths overlap or nest inside each other. */
function _pathsOverlap(left: string, right: string): boolean {
  return (
    left === right ||
    left.startsWith(`${right}${sep}`) ||
    right.startsWith(`${left}${sep}`)
  );
}

/** Extracts an errno code from an unknown filesystem error. */
function _errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Reads a non-symlink regular file safely without reopening its path. */
async function _readRegularNoFollow(
  filePath: string,
  label: string,
): Promise<{ bytes: Buffer; mode: number }> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  if ((await realpath(filePath)) !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  const handle = await open(filePath, SAFE_READ_FLAGS);
  try {
    const fdStats = await handle.stat();
    if (
      !fdStats.isFile() ||
      fdStats.dev !== stats.dev ||
      fdStats.ino !== stats.ino
    ) {
      throw new Error(`${label} changed before open.`);
    }
    return { bytes: await handle.readFile(), mode: fdStats.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

/** Verifies arm wrapper/child argv templates inside `resources`. */
function _verifyPlannedResourceTemplates(resources: readonly Resource[]): void {
  resources.forEach((resource) => {
    const expectedWrapper = buildArmArgv(resource.arm);
    const effectiveLabel =
      resource.calibrationLabel === "arm-final"
        ? resource.arm === "bare-pi"
          ? "bare"
          : "addendum"
        : resource.calibrationLabel;
    const expectedChild = buildCalibrationChildArgv(effectiveLabel);
    if (
      canonicalizeJson(resource.childArgv) !== canonicalizeJson(expectedChild)
    ) {
      throw new Error(`Planned childArgv drift for ${resource.arm}.`);
    }
    if (
      resource.calibrationLabel === "arm-final" &&
      canonicalizeJson(resource.wrapperArgv) !==
        canonicalizeJson(expectedWrapper)
    ) {
      throw new Error(`Planned wrapperArgv drift for ${resource.arm}.`);
    }
  });
}

/** Reconstructs planned commands and schedule offline without running slots. */
function _verifyPlannedCommandsOffline(options: {
  campaign: Readonly<Campaign>;
  resources: readonly Resource[];
  repoRoot: string;
}): void {
  const slots = buildSchedule(options.campaign.contractId, {
    root: options.repoRoot,
  });
  assertCanonicalSchedule(slots, options.campaign.contractId, {
    root: options.repoRoot,
  });
  const freshSlots = buildSchedule(options.campaign.contractId, {
    root: options.repoRoot,
  });
  if (canonicalizeJson(freshSlots) !== canonicalizeJson(slots)) {
    throw new Error("Fresh schedule reconstruction drifted from pinned plan.");
  }
  slots.forEach((slot) => {
    if (slot.tier === "inner") {
      buildSmevalsRunArgv({
        evalDir: "evals/magpie/inner",
        arm: slot.arm,
        task: slot.task as Parameters<typeof buildSmevalsRunArgv>[0]["task"],
        runsDir: "$SCRATCH/runs",
      });
      buildSmevalsGradeArgv({
        evalDir: "evals/magpie/inner",
        runsDir: "$SCRATCH/runs",
      });
      buildSmevalsReportArgv({
        evalDir: "evals/magpie/inner",
        runsDir: "$SCRATCH/runs",
      });
      return;
    }
    buildHarborRunArgv({
      taskDir: `$INPUTS/tasks/${slot.task}`,
      arm: slot.arm,
      jobConfig: "evals/magpie/outer/job.yaml",
      jobName: `${slot.pairId}-${slot.arm}`,
      jobsDir: "$SCRATCH/jobs",
    });
  });
  _verifyPlannedResourceTemplates(options.resources);
}

/** Verifies existing `summary.json` bytes or saves it when absent. */
async function _verifyOrSaveSummaryBytes(
  canonicalOut: string,
  summary: Readonly<Summary>,
): Promise<void> {
  const summaryPath = join(canonicalOut, "summary.json");
  const expectedText = `${JSON.stringify(summary, undefined, 2)}\n`;
  let existing: { bytes: Buffer; mode: number } | undefined;
  try {
    existing = await _readRegularNoFollow(summaryPath, "summary.json");
  } catch (error: unknown) {
    if (_errorCode(error) !== "ENOENT") {
      throw error;
    }
  }
  if (existing === undefined) {
    await saveEvidence({ out: canonicalOut, kind: "summary", value: summary });
    return;
  }
  const actualText = existing.bytes.toString("utf8");
  const parsed = parseJsonStrictSafe(
    actualText,
    SUMMARY_SCHEMA,
    "summary.json",
  );
  assertNoLeakedBytes(parsed, existing.bytes, {
    label: "summary",
    forbiddenPaths: [canonicalOut],
  });
  if (
    actualText !== expectedText ||
    parsed.summarySha256 !== summary.summarySha256
  ) {
    throw new Error(
      "Regenerated summary bytes differ from retained summary.json; drift detected.",
    );
  }
}

/** Resolves the operator command via TTY menu or fails noninteractively. */
async function _resolveCommand(
  options: Readonly<ResolveCommandOptions>,
): Promise<
  { ok: true; command: EvalCommand } | { ok: false; exitCode: number }
> {
  if (options.given !== undefined) {
    return { ok: true, command: options.given };
  }
  if (!options.isInteractive) {
    options.reporter.rawStderr(buildEvalHelp());
    options.reporter.error(
      "no command was given",
      `Pass one: ${CLI_COMMAND} <stage|calibrate|smoke|run|report> --out <dir>.`,
    );
    return { ok: false, exitCode: 2 };
  }
  try {
    const picked = await (options.deps.selectOption ?? selectOption)({
      title: "Select a magpie-eval command:",
      labels: [
        "stage: verify offline runtime, tasks, images, and L1 controls",
        "calibrate: measure 8-step overhead and verify L2 controls",
        "smoke: run L3 inner then outer smoke pairs",
        "run: execute remaining scheduled pairs serially (L4)",
        "report: verify pins and replay summary offline (L5)",
      ],
    });
    if (picked === undefined) {
      options.reporter.error(
        "cancelled",
        `Run ${CLI_COMMAND} --help for CLI flags.`,
      );
      return { ok: false, exitCode: 1 };
    }
    return { ok: true, command: EVAL_COMMANDS[picked]! };
  } catch (error: unknown) {
    options.reporter.error(
      error instanceof Error ? error.message : String(error),
      `Retry non-interactively: ${CLI_COMMAND} <command> --out <dir>`,
    );
    return { ok: false, exitCode: 1 };
  }
}

/** Prompts for or validates required `--out` and (for `stage`) `--inputs`. */
async function _promptRequiredPaths(
  options: Readonly<PromptRequiredPathsOptions>,
): Promise<ResolvedOperatorInputs> {
  const { command, request, isInteractive, deps, reporter } = options;
  const ask = deps.askIfMissing ?? askIfMissing;
  try {
    const out = await ask({
      given: request.out,
      question: {
        subject: "campaign output directory",
        label: "Campaign output directory (--out):",
        flag: "--out <dir>",
      },
      isInteractive,
    });
    const inputs =
      command === "stage"
        ? await ask({
            given: request.inputs,
            question: {
              subject: "staged inputs directory",
              label: "Staged inputs directory (--inputs):",
              flag: "--inputs <dir>",
            },
            isInteractive,
          })
        : undefined;
    return { ok: true, command, out, inputs };
  } catch (error: unknown) {
    if (!isInteractive) {
      reporter.rawStderr(buildEvalHelp());
    }
    reporter.error(
      error instanceof Error ? error.message : String(error),
      `Retry with: ${_buildAnsweringInvocation(command)}`,
    );
    return { ok: false, exitCode: 2 };
  }
}

/** Resolves `command`, `--out`, and (for `stage`) `--inputs` cleanly. */
async function _resolveOperatorInputs(
  options: Readonly<ResolveOperatorInputsOptions>,
): Promise<ResolvedOperatorInputs> {
  const { request, isInteractive, deps, reporter } = options;
  const cmdResult = await _resolveCommand({
    given: request.command,
    isInteractive,
    deps,
    reporter,
  });
  if (!cmdResult.ok) {
    return cmdResult;
  }
  const { command } = cmdResult;
  if (command !== "stage" && request.inputs !== undefined) {
    if (!isInteractive) {
      reporter.rawStderr(buildEvalHelp());
    }
    reporter.error(
      "--inputs is only accepted for stage",
      `Retry without --inputs: ${_buildAnsweringInvocation(command)}`,
    );
    return { ok: false, exitCode: 2 };
  }
  return _promptRequiredPaths({
    command,
    request,
    isInteractive,
    deps,
    reporter,
  });
}

/** Rolls back `gates.L1` to `"failed"` if post-stage cache prep fails. */
async function _rollbackPersistedL1Gate(
  canonicalOut: string,
  campaign: Readonly<Campaign>,
): Promise<void> {
  await saveEvidence({
    out: canonicalOut,
    kind: "campaign",
    value: {
      ...campaign,
      gates: { ...campaign.gates, L1: "failed" },
    },
  }).catch(() => {});
}

/** Handles `stage` command (Task 19 + sibling staged cache before L1 save). */
async function _runStageCommand(
  options: Readonly<RunStageCommandOptions>,
): Promise<number> {
  const { canonicalInputs, canonicalOut, repoRoot, env, deps, reporter } =
    options;
  reporter.progress("Staging and verifying offline M2 inputs and L1 controls");
  let cachePrepared = false;
  const prepareCache = async (
    runId: string,
    expectedArchiveSha256?: Readonly<Record<string, string>>,
  ): Promise<void> => {
    reporter.verbose("Preparing private sibling staged cache by logical ID");
    await preparePrivateSiblingStagedCache({
      canonicalInputs,
      canonicalOut,
      runId,
      expectedArchiveSha256,
    });
    cachePrepared = true;
  };
  const campaign = await (deps.stageInputs ?? stageInputs)({
    inputs: canonicalInputs,
    out: canonicalOut,
    repoRoot,
    upstream: env.ollamaUpstream,
    dockerHost: env.dockerHost,
    uvPythonInstallDir: env.uvPythonInstallDir,
    beforePersistCampaign: async (staged, context) => {
      await prepareCache(staged.runId, context?.expectedArchiveSha256);
    },
  });
  if (!cachePrepared) {
    await prepareCache(campaign.runId).catch(async (error: unknown) => {
      await _rollbackPersistedL1Gate(canonicalOut, campaign);
      throw error;
    });
  }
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

/** Pre-checks installed digest and rejects wrong context only if loaded. */
async function _assertPrecheckModelReady(
  upstream: URL,
  observeModel: (upstream?: URL) => Promise<InstalledModelMetadata>,
): Promise<void> {
  const observed = await observeModel(upstream);
  if (observed.modelDigest !== EXPECTED_MODEL_DIGEST) {
    throw new Error(
      `L2 model digest mismatch: expected ${EXPECTED_MODEL_DIGEST}, got ${observed.modelDigest}.`,
    );
  }
  if (
    observed.activeContext !== undefined &&
    observed.activeContext !== EXPECTED_ACTIVE_CONTEXT
  ) {
    throw new Error(
      `L2 active context mismatch: expected ${EXPECTED_ACTIVE_CONTEXT}, got ${observed.activeContext}.`,
    );
  }
}

/** Verifies loaded Ollama digest and `131072` active context after probes. */
async function _assertLoadedModelReady(
  upstream: URL,
  observeModel: (upstream?: URL) => Promise<InstalledModelMetadata>,
): Promise<void> {
  const observed = await observeModel(upstream);
  if (observed.modelDigest !== EXPECTED_MODEL_DIGEST) {
    throw new Error(
      `L2 model digest mismatch: expected ${EXPECTED_MODEL_DIGEST}, got ${observed.modelDigest}.`,
    );
  }
  if (observed.activeContext !== EXPECTED_ACTIVE_CONTEXT) {
    throw new Error(
      `L2 active context mismatch: expected ${EXPECTED_ACTIVE_CONTEXT}, got ${String(observed.activeContext)}.`,
    );
  }
}

/** Builds a single-run post-calibration model verification hook. */
function _createPostCalibrationVerifier(
  options: Readonly<RunCalibrateCommandOptions>,
): {
  verifyBeforePersist: () => Promise<void>;
  didRun: () => boolean;
} {
  let postCheckRan = false;
  return {
    verifyBeforePersist: async () => {
      postCheckRan = true;
      await _assertLoadedModelReady(
        options.env.ollamaUpstream,
        options.deps.observeLoadedModel ?? observeLoadedModelMetadata,
      );
    },
    didRun: () => {
      return postCheckRan;
    },
  };
}

/** Dispatches default or injected `calibrate()` with L2 controls and hook. */
async function _invokeCalibrateRunner(
  options: Readonly<RunCalibrateCommandOptions>,
  sharedCalOpts: Readonly<CalibrateOptions>,
): Promise<Resource[]> {
  const { canonicalOut, repoRoot, env, deps } = options;
  const controlOpts = {
    root: repoRoot,
    upstream: env.ollamaUpstream,
    path: env.path,
  };
  if (deps.calibrate === undefined) {
    return calibrate(canonicalOut, {
      ...sharedCalOpts,
      collectL2Controls: () => {
        return (deps.runL2Controls ?? runLiveL2Controls)(controlOpts);
      },
    });
  }
  const l2Controls =
    deps.runL2Controls !== undefined
      ? await deps.runL2Controls(controlOpts)
      : undefined;
  return deps.calibrate(canonicalOut, { ...sharedCalOpts, l2Controls });
}

/** Executes calibration with cold-safe pre-check and pre-persist post-check. */
async function _executeCalibrationWithChecks(
  options: Readonly<RunCalibrateCommandOptions>,
  campaignLock: MachineLockHandle,
  lockPath: string,
): Promise<Resource[]> {
  const { repoRoot, env, deps } = options;
  const shouldObserve =
    deps.observeLoadedModel !== undefined ||
    (deps.calibrate === undefined && deps.runL2Controls === undefined);
  if (shouldObserve) {
    await _assertPrecheckModelReady(
      env.ollamaUpstream,
      deps.observeLoadedModel ?? observeInstalledModelMetadata,
    );
  }
  const postVerifier = shouldObserve
    ? _createPostCalibrationVerifier(options)
    : undefined;
  const resources = await _invokeCalibrateRunner(options, {
    root: repoRoot,
    upstream: env.ollamaUpstream,
    lockPath,
    campaignLock,
    verifyBeforePersist: postVerifier?.verifyBeforePersist,
  });
  if (postVerifier !== undefined && !postVerifier.didRun()) {
    await postVerifier.verifyBeforePersist();
  }
  return resources;
}

/** Releases a CLI-held machine lock only if ownership is still verified. */
async function _releaseOwnedCliLock(
  lockPath: string,
  lock: MachineLockHandle,
): Promise<void> {
  try {
    await assertMachineLockClearOrOwned(lockPath, lock);
    await lock.release();
  } catch {
    // Do not unlink a lock file whose ownership was lost.
  }
}

/** Handles `calibrate` command after enforcing L1 gate, pins, machine lock, and L2. */
async function _runCalibrateCommand(
  options: Readonly<RunCalibrateCommandOptions>,
): Promise<number> {
  const { canonicalOut, repoRoot, deps, reporter } = options;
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
  const lockPath = deps.lockPath ?? DEFAULT_MACHINE_LOCK_PATH;
  await assertMachineLockClearOrOwned(lockPath);
  const lock = await acquireMachineLock({
    lockPath,
    runId: loaded.campaign.runId,
  });
  try {
    await assertCampaignNotPopulatedForCalibration(canonicalOut);
    reporter.progress(
      "Running 8-step ordered calibration, unmodified arm-B equivalence, and L2 controls",
    );
    const resources = await _executeCalibrationWithChecks(
      options,
      lock,
      lockPath,
    );
    const updated = await readEvidence(canonicalOut);
    return _reportCalibrateOutcome({
      updatedCampaign: updated.campaign,
      resources,
      reporter,
    });
  } finally {
    await _releaseOwnedCliLock(lockPath, lock);
  }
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
  const stagedCacheDir = join(resolveSiblingRuntimeDir(canonicalOut), "staged");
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

/** Promotes L5 gate when offline replay verifies a completed L4 campaign. */
async function _promoteL5IfComplete(
  canonicalOut: string,
  campaign: Readonly<Campaign>,
  summary: Readonly<Summary>,
): Promise<void> {
  if (
    summary.complete &&
    campaign.gates.L4 === "passed" &&
    campaign.gates.L5 !== "passed"
  ) {
    await saveEvidence({
      out: canonicalOut,
      kind: "campaign",
      value: { ...campaign, gates: { ...campaign.gates, L5: "passed" } },
    });
  }
}

/** Handles `report` command offline with zero model or grader calls. */
async function _runReportCommand(
  options: Readonly<RunReportCommandOptions>,
): Promise<number> {
  const { canonicalOut, repoRoot, deps, reporter } = options;
  reporter.progress(
    "Verifying versioned source hashes, planned commands, and replaying summary offline",
  );
  const { campaign, resources, attempts } = await readEvidence(canonicalOut);
  const manifest = await assertCampaignPinsUnchanged(
    campaign,
    repoRoot,
    deps.verifyRepoBaseline,
  );
  if (attempts.length > 0 && campaign.gates.L2 !== "passed") {
    throw new Error(
      "Persisted attempts require passed gate L2 (calibrate) before replay.",
    );
  }
  verifyPersistedCalibration({ campaign, resources, manifest });
  reporter.verbose("Checking planned commands and fresh schedule offline");
  _verifyPlannedCommandsOffline({ campaign, resources, repoRoot });
  const summary = buildReport({
    campaign,
    resources,
    attempts,
    root: repoRoot,
  });
  await _verifyOrSaveSummaryBytes(canonicalOut, summary);
  await _promoteL5IfComplete(canonicalOut, campaign, summary);
  reporter.stdoutJson(summary);
  if (!summary.complete) {
    reporter.error(
      `Report is incomplete (${summary.completedPairs}/11 pairs; reasons: ${summary.reasonCodes.join(", ")}).`,
      `Complete remaining gates, then retry: ${CLI_COMMAND} report --out <dir>`,
    );
    return 1;
  }
  reporter.success(
    `L5 offline replay verified (${summary.summarySha256.slice(0, 12)}).`,
  );
  return 0;
}

/** Validates `--inputs` against `--out` and invokes `_runStageCommand`. */
async function _dispatchStageWithPathCheck(
  options: Readonly<DispatchStageOptions>,
): Promise<number> {
  const checkedInputs = await assertSafeEvidencePath(
    options.inputs,
    "staged inputs directory",
  );
  if (_pathsOverlap(checkedInputs.canonical, options.canonicalOut)) {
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
  return _runReportCommand(shared);
}

const RAW_SUBPROCESS_MESSAGE_RE =
  /^(?:Command failed:|Colima cgroup command exited |\S+ exited with status )/i;
const DOCKER_TMP_HOST_PREFIX_RE =
  /\/(?:Users|home)\/[^/\s"'`]+\/\.cache\/avandar-magpie-docker-tmp(?=\/)/g;
const HOST_PATH_REDACT_RE =
  /(?:\/(?:Users|home)\/[^\s"'`]+|\/private\/(?:var|tmp)\/[^\s"'`]+)/g;
const MAX_CLI_DIAGNOSTIC_LENGTH = 360;

/** Detects Node `execFile`/`spawn` errors that embed raw command lines or stderr. */
function _isRawSubprocessError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    if ("stderr" in error || "cmd" in error || "killed" in error) {
      return true;
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return RAW_SUBPROCESS_MESSAGE_RE.test(message.trim());
}

/** Replaces ASCII control characters with spaces without control-char regexes. */
function _stripControlChars(text: string): string {
  return [...text]
    .map((ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0x1f || code === 0x7f ? " " : ch;
    })
    .join("");
}

/** Strips host paths, newlines, control chars, and long tails from CLI errors. */
function _sanitizeCliDiagnosticText(
  rawMessage: string,
  forbiddenPaths: readonly string[],
): string {
  const firstLine = rawMessage.split(/\r?\n/)[0] ?? "";
  let cleaned = _stripControlChars(firstLine);
  forbiddenPaths.forEach((hostPath) => {
    if (hostPath !== "") {
      cleaned = cleaned.split(hostPath).join("<redacted-path>");
    }
  });
  cleaned = cleaned
    .replace(DOCKER_TMP_HOST_PREFIX_RE, "$DOCKER_TMP")
    .replace(HOST_PATH_REDACT_RE, "<redacted-path>")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned === "") {
    return "Operation failed (details redacted).";
  }
  return cleaned.length > MAX_CLI_DIAGNOSTIC_LENGTH
    ? `${cleaned.slice(0, MAX_CLI_DIAGNOSTIC_LENGTH - 3)}...`
    : cleaned;
}

/** Formats an operational CLI failure without leaking raw subprocess stderr or host paths. */
function _formatCliFailure(
  error: unknown,
  command: EvalCommand,
  forbiddenPaths: readonly string[],
): { message: string; fix: string } {
  const invocation = _buildAnsweringInvocation(command);
  if (isBoundaryFaultError(error)) {
    return {
      message: error.message,
      fix: `${error.boundaryFault.retryHint} (${invocation})`,
    };
  }
  if (_isRawSubprocessError(error)) {
    return {
      message:
        "Subprocess fault [process_error] on native:command (raw stderr redacted).",
      fix: `Check host runtime prerequisites and retry: ${invocation}`,
    };
  }
  return {
    message: _sanitizeCliDiagnosticText(
      error instanceof Error ? error.message : String(error),
      forbiddenPaths,
    ),
    fix: `Check prerequisites and retry: ${invocation}`,
  };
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
  const reporter = _createReporter(request.verbose, env.noColor, deps);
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
  const resolved = await _resolveOperatorInputs({
    request,
    isInteractive,
    deps,
    reporter,
  });
  if (!resolved.ok) {
    return resolved.exitCode;
  }
  try {
    return await _dispatchValidatedCommand({
      command: resolved.command,
      out: resolved.out,
      inputs: resolved.inputs,
      repoRoot: deps.repoRoot ?? DEFAULT_REPO_ROOT,
      env,
      deps,
      reporter,
    });
  } catch (error: unknown) {
    const forbiddenPaths = [
      resolved.out,
      ...(resolved.inputs !== undefined ? [resolved.inputs] : []),
    ];
    const formatted = _formatCliFailure(
      error,
      resolved.command,
      forbiddenPaths,
    );
    reporter.error(formatted.message, formatted.fix);
    return 1;
  }
}

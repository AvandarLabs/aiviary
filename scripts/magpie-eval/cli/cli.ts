import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { askIfMissing, Output, selectOption } from "@avandar/aiviary-core";
import type { Question } from "@avandar/aiviary-core";
import { z } from "zod";
import { buildArmArgv } from "../barePi/barePi.ts";
import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";
import { calibrate } from "../calibration/calibration.ts";
import { executePairs } from "../campaign/campaign.ts";
import {
  assertCampaignPinsUnchanged,
  resolveSiblingRuntimeDir,
} from "../campaign/recovery.ts";
import {
  assertNoLeakedBytes,
  assertSafeEvidencePath,
  readEvidence,
  saveEvidence,
} from "../evidence/evidence.ts";
import {
  buildCalibrationChildArgv,
  RUN_ID_SCHEMA,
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
import { stageInputs } from "../stage/stage.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const CLI_COMMAND = "pnpm magpie-eval" as const;
const STAGED_CACHE_SUBDIRS = [
  "tasks",
  "verifier",
  "runtime",
  "uv-tools",
] as const;

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

const EXCLUSIVE_WRITE_FLAGS =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_WRONLY |
  (constants.O_NOFOLLOW ?? 0);

const STAGED_CACHE_MANIFEST_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  runId: RUN_ID_SCHEMA,
  entries: z.record(
    z.string().min(1),
    z.strictObject({
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      bytes: z.number().int().min(0),
    }),
  ),
});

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
  stageInputs?: (options: {
    inputs: string;
    out: string;
    repoRoot?: string;
  }) => Promise<Campaign>;
  calibrate?: (
    out: string,
    options?: Readonly<{ root?: string }>,
  ) => Promise<Resource[]>;
  executePairs?: (options: {
    out: string;
    phase: "smoke" | "run";
    repoRoot?: string;
    stagedCacheDir?: string;
    verifyRepoBaseline?: (root: string) => Promise<{ commonId: string }>;
  }) => Promise<Summary>;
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

/** Returns true when `value` is one of the 5 allowed operator subcommands. */
function _isEvalCommand(value: string): value is EvalCommand {
  return (EVAL_COMMANDS as readonly string[]).includes(value);
}

/** Rejects model, task, or tier overrides explicitly before strict `parseArgs`. */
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
function _validateParsedArgs(options: {
  positionals: readonly string[];
  inputs: string | undefined;
  out: string | undefined;
  verbose: boolean;
}): EvalRequest {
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

/** Creates a stderr emission helper honoring `deps.writeStderr` or core `Output`. */
function _createStderrEmitter(
  writeErr?: (text: string) => void,
): (plain: string, fallback: () => void) => void {
  return (plain, fallback) => {
    if (writeErr !== undefined) {
      writeErr(plain);
      return;
    }
    fallback();
  };
}

/** Builds a stderr/stdout reporter honoring core `Output` and test stream capture. */
function _createReporter(
  verbose: boolean,
  deps: Readonly<EvalCliDeps>,
): CliReporter {
  const writeOut =
    deps.writeStdout ??
    ((text: string) => {
      process.stdout.write(text);
    });
  const emit = _createStderrEmitter(deps.writeStderr);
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

/** Formats the exact answering CLI invocation for a command and missing flag. */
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

/** Reads a verified non-symlink regular file safely without reopening its path. */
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

/** Writes `bytes` atomically (`0600` or executable) via exclusive temp + rename. */
async function _writeAtomicFile(
  dir: string,
  name: string,
  bytes: Uint8Array,
  mode: number,
): Promise<void> {
  const target = join(dir, name);
  const tmp = join(dir, `.tmp-${name}-${randomBytes(8).toString("hex")}`);
  const handle = await open(tmp, EXCLUSIVE_WRITE_FLAGS, mode);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error: unknown) {
    await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw error;
  }
  await handle.close();
  await rename(tmp, target);
  await chmod(target, mode);
}

/** Copies one regular file into `dstDir` and records its logical hash entry. */
async function _copyOneStagedFile(options: {
  srcPath: string;
  dstDir: string;
  entryName: string;
  logicalId: string;
  entries: Record<string, { sha256: string; bytes: number }>;
}): Promise<void> {
  const { bytes, mode } = await _readRegularNoFollow(
    options.srcPath,
    options.logicalId,
  );
  const safeMode = (mode & 0o111) !== 0 ? 0o700 : 0o600;
  await _writeAtomicFile(options.dstDir, options.entryName, bytes, safeMode);
  options.entries[options.logicalId] = {
    sha256: sha256Hex(bytes),
    bytes: bytes.byteLength,
  };
}

/** Copies one directory entry inside `_copySubtreeNoFollow`, rejecting symlinks. */
async function _copyStagedDirEntry(options: {
  srcDir: string;
  dstDir: string;
  logicalPrefix: string;
  entryName: string;
  isSymlink: boolean;
  isDirectory: boolean;
  isFile: boolean;
  entries: Record<string, { sha256: string; bytes: number }>;
}): Promise<void> {
  const srcPath = join(options.srcDir, options.entryName);
  const dstPath = join(options.dstDir, options.entryName);
  const logicalId = `${options.logicalPrefix}/${options.entryName}`;
  if (options.isSymlink) {
    throw new Error(`Refusing symlink in staged input: ${logicalId}.`);
  }
  if (options.isDirectory) {
    await _copySubtreeNoFollow({
      srcDir: srcPath,
      dstDir: dstPath,
      logicalPrefix: logicalId,
      entries: options.entries,
    });
    return;
  }
  if (!options.isFile) {
    throw new Error(`Refusing non-regular staged input: ${logicalId}.`);
  }
  await _copyOneStagedFile({
    srcPath,
    dstDir: options.dstDir,
    entryName: options.entryName,
    logicalId,
    entries: options.entries,
  });
}

/** Recursively copies regular files under `srcDir` into `dstDir`, returning logical entries. */
async function _copySubtreeNoFollow(options: {
  srcDir: string;
  dstDir: string;
  logicalPrefix: string;
  entries: Record<string, { sha256: string; bytes: number }>;
}): Promise<void> {
  const srcStats = await lstat(options.srcDir).catch((error: unknown) => {
    return _errorCode(error) === "ENOENT" ? undefined : Promise.reject(error);
  });
  if (srcStats === undefined) {
    return;
  }
  if (srcStats.isSymbolicLink() || !srcStats.isDirectory()) {
    throw new Error(
      `Staged input ${options.logicalPrefix} must be a regular directory.`,
    );
  }
  await mkdir(options.dstDir, { recursive: true, mode: 0o700 });
  const dirEntries = await readdir(options.srcDir, { withFileTypes: true });
  const sorted = [...dirEntries].sort((left, right) => {
    return left.name.localeCompare(right.name);
  });
  await sorted.reduce(async (previous, entry) => {
    await previous;
    await _copyStagedDirEntry({
      srcDir: options.srcDir,
      dstDir: options.dstDir,
      logicalPrefix: options.logicalPrefix,
      entryName: entry.name,
      isSymlink: entry.isSymbolicLink(),
      isDirectory: entry.isDirectory(),
      isFile: entry.isFile(),
      entries: options.entries,
    });
  }, Promise.resolve());
}

/**
 * Prepares the private sibling staged cache indexed strictly by campaign-relative
 * logical IDs, ensuring zero host `$INPUTS` path mapping is persisted anywhere.
 */
async function _preparePrivateSiblingStagedCache(options: {
  canonicalInputs: string;
  canonicalOut: string;
  runId: string;
}): Promise<void> {
  const runtimeDir = resolveSiblingRuntimeDir(options.canonicalOut);
  const checkedRuntime = await assertSafeEvidencePath(
    runtimeDir,
    "sibling runtime cache",
  );
  if (!checkedRuntime.exists) {
    await mkdir(checkedRuntime.canonical, { recursive: true, mode: 0o700 });
  }
  const stagedDir = join(checkedRuntime.canonical, "staged");
  await mkdir(stagedDir, { recursive: true, mode: 0o700 });
  const entries: Record<string, { sha256: string; bytes: number }> = {};
  await STAGED_CACHE_SUBDIRS.reduce(async (previous, subdir) => {
    await previous;
    await _copySubtreeNoFollow({
      srcDir: join(options.canonicalInputs, subdir),
      dstDir: join(stagedDir, subdir),
      logicalPrefix: subdir,
      entries,
    });
  }, Promise.resolve());
  const manifest = STAGED_CACHE_MANIFEST_SCHEMA.parse({
    schemaVersion: 1,
    runId: options.runId,
    entries,
  });
  const serialized = `${JSON.stringify(manifest, undefined, 2)}\n`;
  assertNoLeakedBytes(manifest, serialized, {
    label: "staged-cache-manifest",
    forbiddenPaths: [options.canonicalInputs, options.canonicalOut],
  });
  await _writeAtomicFile(
    stagedDir,
    "cache-manifest.json",
    Buffer.from(serialized, "utf8"),
    0o600,
  );
}

/** Verifies arm wrapper/child argv templates inside `resources` match pinned contracts. */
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

/** Reconstructs planned commands and fresh schedule offline without launching slots. */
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

/** Verifies existing `summary.json` matches regenerated bytes or persists it if absent. */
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
  const parsed = SUMMARY_SCHEMA.parse(JSON.parse(actualText));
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

/** Resolves the operator command via interactive TTY menu or fails noninteractively. */
async function _resolveCommand(options: {
  given: EvalCommand | undefined;
  isInteractive: boolean;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
}): Promise<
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
}

/** Prompts or fails cleanly to resolve `command`, `out`, and (for stage) `inputs`. */
async function _resolveOperatorInputs(options: {
  request: Readonly<EvalRequest>;
  isInteractive: boolean;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
}): Promise<
  | { ok: true; command: EvalCommand; out: string; inputs?: string }
  | { ok: false; exitCode: number }
> {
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
    reporter.error(
      "--inputs is only accepted for stage",
      `Retry without --inputs: ${_buildAnsweringInvocation(command)}`,
    );
    return { ok: false, exitCode: 2 };
  }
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
    reporter.error(
      error instanceof Error ? error.message : String(error),
      `Retry with: ${_buildAnsweringInvocation(command)}`,
    );
    return { ok: false, exitCode: 2 };
  }
}

/** Handles `stage` command (Task 19 + private sibling staged cache). */
async function _runStageCommand(options: {
  canonicalInputs: string;
  canonicalOut: string;
  repoRoot: string;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
}): Promise<number> {
  const { canonicalInputs, canonicalOut, repoRoot, deps, reporter } = options;
  reporter.progress("Staging and verifying offline M2 inputs and L1 controls");
  const campaign = await (deps.stageInputs ?? stageInputs)({
    inputs: canonicalInputs,
    out: canonicalOut,
    repoRoot,
  });
  reporter.verbose("Preparing private sibling staged cache by logical ID");
  await _preparePrivateSiblingStagedCache({
    canonicalInputs,
    canonicalOut,
    runId: campaign.runId,
  });
  reporter.stdoutJson(campaign);
  reporter.success(`L1 stage passed (${campaign.runId}).`);
  return 0;
}

/** Handles `calibrate` command (Task 16) after enforcing L1 gate and pins. */
async function _runCalibrateCommand(options: {
  canonicalOut: string;
  repoRoot: string;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
}): Promise<number> {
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
  reporter.progress(
    "Running 8-step ordered calibration and unmodified arm-B equivalence",
  );
  const resources = await (deps.calibrate ?? calibrate)(canonicalOut, {
    root: repoRoot,
  });
  const updated = await readEvidence(canonicalOut);
  reporter.stdoutJson({
    runId: updated.campaign.runId,
    calibrationId: updated.campaign.calibrationId,
    gates: updated.campaign.gates,
    resourceCount: resources.length,
    resources,
  });
  reporter.success(`L2 calibration recorded (${resources.length} resources).`);
  return 0;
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

/** Handles `smoke` or `run` command (Task 22) after verifying prerequisite gates. */
async function _runPairsCommand(options: {
  phase: "smoke" | "run";
  canonicalOut: string;
  repoRoot: string;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
}): Promise<number> {
  const { phase, canonicalOut, repoRoot, deps, reporter } = options;
  const loaded = await readEvidence(canonicalOut);
  if (!_checkPairsGates(loaded.campaign.gates, phase, reporter)) {
    return 1;
  }
  reporter.progress(
    phase === "smoke"
      ? "Executing L3 inner then outer smoke pairs"
      : "Executing remaining scheduled M2 pairs serially",
  );
  const stagedCacheDir = join(resolveSiblingRuntimeDir(canonicalOut), "staged");
  const summary = await (deps.executePairs ?? executePairs)({
    out: canonicalOut,
    phase,
    repoRoot,
    stagedCacheDir,
    verifyRepoBaseline: deps.verifyRepoBaseline,
  });
  reporter.stdoutJson(summary);
  const after = await readEvidence(canonicalOut);
  const succeeded =
    phase === "smoke"
      ? after.campaign.gates.L3 === "passed" && summary.completedPairs >= 2
      : summary.complete && after.campaign.gates.L4 === "passed";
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

/** Handles `report` command (Task 21) offline with zero model or grader calls. */
async function _runReportCommand(options: {
  canonicalOut: string;
  repoRoot: string;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
}): Promise<number> {
  const { canonicalOut, repoRoot, deps, reporter } = options;
  reporter.progress(
    "Verifying versioned source hashes, planned commands, and replaying summary offline",
  );
  const { campaign, resources, attempts } = await readEvidence(canonicalOut);
  await assertCampaignPinsUnchanged(
    campaign,
    repoRoot,
    deps.verifyRepoBaseline,
  );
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
async function _dispatchStageWithPathCheck(options: {
  inputs: string;
  canonicalOut: string;
  repoRoot: string;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
}): Promise<number> {
  const checkedInputs = await assertSafeEvidencePath(
    options.inputs,
    "staged inputs directory",
  );
  if (_pathsOverlap(checkedInputs.canonical, options.canonicalOut)) {
    throw new Error(
      "Staged inputs directory must not overlap campaign output directory.",
    );
  }
  return _runStageCommand({
    canonicalInputs: checkedInputs.canonical,
    canonicalOut: options.canonicalOut,
    repoRoot: options.repoRoot,
    deps: options.deps,
    reporter: options.reporter,
  });
}

/** Dispatches one validated command after checking safe non-Git paths. */
async function _dispatchValidatedCommand(options: {
  command: EvalCommand;
  out: string;
  inputs?: string;
  repoRoot: string;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
}): Promise<number> {
  const { command, out, inputs, repoRoot, deps, reporter } = options;
  const checkedOut = await assertSafeEvidencePath(
    out,
    "campaign output directory",
  );
  const shared = {
    canonicalOut: checkedOut.canonical,
    repoRoot,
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
  const reporter = _createReporter(request.verbose, deps);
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
      deps,
      reporter,
    });
  } catch (error: unknown) {
    reporter.error(
      error instanceof Error ? error.message : String(error),
      `Check prerequisites and retry: ${_buildAnsweringInvocation(resolved.command)}`,
    );
    return 1;
  }
}

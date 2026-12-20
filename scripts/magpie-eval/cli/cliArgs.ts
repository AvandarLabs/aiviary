import { parseArgs } from "node:util";
import { askIfMissing, Output, selectOption } from "@avandar/aiviary-core";
import { assertNoTaskOverride } from "../schedule/schedule.ts";
import {
  CLI_COMMAND,
  EVAL_COMMANDS,
  type CliReporter,
  type EvalCliDeps,
  type EvalCommand,
  type EvalRequest,
  type OperatorInputsResult,
} from "./cliTypes.ts";

type ValidateParsedArgsOptions = {
  positionals: readonly string[];
  inputs: string | undefined;
  out: string | undefined;
  verbose: boolean;
};

type SelectCommandOptions = {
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

type BuildOperatorInputsOptions = {
  request: Readonly<EvalRequest>;
  isInteractive: boolean;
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

/** Formats the exact answering CLI invocation for a command. */
export function buildAnsweringInvocation(command: EvalCommand): string {
  if (command === "stage") {
    return `${CLI_COMMAND} stage --inputs <dir> --out <dir>`;
  }
  return `${CLI_COMMAND} ${command} --out <dir>`;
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
export function createCliReporter(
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
    progress: (message) => {
      emit(`... ${message}\n`, () => {
        Output.progress(message);
      });
    },
    verbose: (message) => {
      if (verbose) {
        emit(`[verbose] ${message}\n`, () => {
          Output.progress(message);
        });
      }
    },
    success: (message) => {
      emit(`OK: ${message}\n`, () => {
        Output.success(message);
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

/** Selects the operator command via TTY menu or fails noninteractively. */
async function _selectCommand(
  options: Readonly<SelectCommandOptions>,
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
): Promise<OperatorInputsResult> {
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
      `Retry with: ${buildAnsweringInvocation(command)}`,
    );
    return { ok: false, exitCode: 2 };
  }
}

/** Builds validated `command`, `--out`, and (for `stage`) `--inputs`. */
export async function buildOperatorInputs(
  options: Readonly<BuildOperatorInputsOptions>,
): Promise<OperatorInputsResult> {
  const { request, isInteractive, deps, reporter } = options;
  const cmdResult = await _selectCommand({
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
      `Retry without --inputs: ${buildAnsweringInvocation(command)}`,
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

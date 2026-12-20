import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Question } from "@avandar/aiviary-core";
import type {
  CalibrateOptions,
  CalibrationProbeRunner,
  InstalledModelMetadata,
  L2ControlVerification,
  RunLiveL2ControlsOptions,
} from "../calibration/calibration.ts";
import type { ExecutePairsOptions } from "../campaign/campaign.ts";
import type { Campaign, Resource } from "../evidence/schemas.ts";
import type { Summary } from "../report/report.ts";
import type { StageInputsOptions } from "../stage/stage.ts";
import type { EvalEnv } from "./parseEvalEnv.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

/** Default repository root derived from this module's location. */
export const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");

/** Operator CLI invocation prefix used in help and error messages. */
export const CLI_COMMAND = "pnpm magpie-eval" as const;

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
  runProbe?: CalibrationProbeRunner;
  runL2Controls?: (
    options?: Readonly<RunLiveL2ControlsOptions>,
  ) => Promise<L2ControlVerification>;
  observeLoadedModel?: (upstream?: URL) => Promise<InstalledModelMetadata>;
  executePairs?: (options: Readonly<ExecutePairsOptions>) => Promise<Summary>;
  verifyRepoBaseline?: (root: string) => Promise<{ commonId: string }>;
};

/** Stderr/stdout reporter interface used across CLI subcommands. */
export type CliReporter = {
  progress: (message: string) => void;
  verbose: (message: string) => void;
  success: (message: string) => void;
  error: (message: string, fix: string) => void;
  rawStderr: (text: string) => void;
  stdoutJson: (value: unknown) => void;
};

/** Validated operator command and required directory paths. */
export type OperatorInputsResult =
  | { ok: true; command: EvalCommand; out: string; inputs?: string }
  | { ok: false; exitCode: number };

/** Options for running the offline `report` subcommand. */
export type RunReportCommandOptions = {
  canonicalOut: string;
  repoRoot: string;
  deps: Readonly<EvalCliDeps>;
  reporter: Readonly<CliReporter>;
};

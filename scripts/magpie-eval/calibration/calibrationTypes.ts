import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  EVAL_CWD,
  EVAL_HOME_DIR,
  EVAL_WORKSPACE_ROOT,
} from "../barePi/barePi.ts";
import {
  CALIBRATION_LABELS,
  CALIBRATION_PROBE_LABELS,
  PINNED_PI_BIN_PATH,
  PINNED_VCC_ENTRY_PATH,
} from "../evidence/schemas.ts";
import type {
  ArgvToken,
  CalibrationProbeLabel,
  Campaign,
  ObservedCount,
  Resource,
} from "../evidence/schemas.ts";
import { SCHEDULE_MODEL } from "../schedule/schedule.ts";
import {
  PINNED_OLLAMA_ACTIVE_CONTEXT,
  PINNED_OLLAMA_MODEL_DIGEST,
} from "../shared/ollamaClient.ts";
import type { InstalledModelMetadata } from "../shared/ollamaClient.ts";
import type { MachineLockHandle } from "../supervisor/supervisor.ts";
import type { RunLiveL2ControlsOptions } from "./l2ControlTypes.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
export const DEFAULT_CALIBRATION_UPSTREAM = new URL("http://127.0.0.1:11434");

const SHA256_RE = /^[0-9a-f]{64}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

export const LAUNCH_ROOT = `${EVAL_HOME_DIR}/launch` as const;
export const CANONICAL_PACKAGE_DIR = `${LAUNCH_ROOT}/package` as const;
export const CANONICAL_SESSION_DIR =
  `${EVAL_HOME_DIR}/agent/sessions/--app--` as const;
export const LEGACY_THEME_PATH =
  `${LAUNCH_ROOT}/agent/themes/magpie-legacy.json` as const;
export const LEGACY_SYSTEM_MD_PATH =
  `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/SYSTEM.md` as const;

/** Fixed neutral prompt passed verbatim on stdin during calibration. */
export const CALIBRATION_NEUTRAL_INPUT = "Reply with OK." as const;

/** Exact UTF-8 byte count of `CALIBRATION_NEUTRAL_INPUT`. */
export const CALIBRATION_NEUTRAL_BYTES = 14 as const;

/** Pinned local Ollama model digest verified at L2 calibration. */
export const EXPECTED_MODEL_DIGEST = PINNED_OLLAMA_MODEL_DIGEST;

/** Required loaded active context size verified at L2 calibration. */
export const EXPECTED_ACTIVE_CONTEXT = PINNED_OLLAMA_ACTIVE_CONTEXT;

export const SHA256_SCHEMA = z.string().regex(SHA256_RE);
export const DIGEST_SCHEMA = z.string().regex(DIGEST_RE);

export const ORDERED_RESOURCE_SPEC_SCHEMA = z.strictObject({
  order: z.number().int().min(1).max(7),
  kind: z.enum(["extension", "system-prompt", "theme"]),
  path: z.string().min(1),
  sha256: SHA256_SCHEMA,
});

export const CALIBRATION_STEP_SPEC_SCHEMA = z.strictObject({
  step: z.number().int().min(0).max(7),
  label: z.enum(CALIBRATION_PROBE_LABELS),
  arm: z.enum(["bare-pi", "magpie-legacy"]),
  wrapperArgv: z.array(z.string().min(1)).min(2).max(35),
  childArgv: z.array(z.string().min(1)).min(19).max(35),
  orderedResources: z.array(ORDERED_RESOURCE_SPEC_SCHEMA).max(7),
});

export const CALIBRATION_MANIFEST_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  calibrationSpecId: SHA256_SCHEMA,
  bareId: SHA256_SCHEMA,
  legacyId: SHA256_SCHEMA,
  commonId: SHA256_SCHEMA,
  brandEnvSha256: SHA256_SCHEMA,
  legacyVersion: z.string().min(1),
  piBinPath: z.literal(PINNED_PI_BIN_PATH),
  vccEntryPath: z.literal(PINNED_VCC_ENTRY_PATH),
  neutralInput: z.literal(CALIBRATION_NEUTRAL_INPUT),
  neutralInputBytes: z.literal(CALIBRATION_NEUTRAL_BYTES),
  neutralInputSha256: SHA256_SCHEMA,
  cwd: z.literal(EVAL_CWD),
  packageDir: z.literal(CANONICAL_PACKAGE_DIR),
  sessionDir: z.literal(CANONICAL_SESSION_DIR),
  model: z.literal(SCHEDULE_MODEL),
  expectedModelDigest: DIGEST_SCHEMA,
  expectedActiveContext: z.literal(EXPECTED_ACTIVE_CONTEXT),
  allowedLabels: z.array(z.enum(CALIBRATION_LABELS)).length(9),
  steps: z.array(CALIBRATION_STEP_SPEC_SCHEMA).length(8),
});

export const LEGACY_MANIFEST_SLICE_SCHEMA = z.looseObject({
  brandEnvSha256: SHA256_SCHEMA,
  birdPackage: z.looseObject({ version: z.string().min(1) }),
  controlledEnv: z.record(z.string(), z.string()),
  common: z.looseObject({
    sharedCoreClosure: z.record(z.string(), SHA256_SCHEMA),
  }),
  ownedInputs: z.record(z.string(), SHA256_SCHEMA),
  vcc: z.looseObject({
    files: z.record(z.string(), SHA256_SCHEMA),
  }),
});

export const BRAND_THEME_INPUT_SCHEMA = z.looseObject({
  name: z.string().min(1),
  displayName: z.string().min(1),
  tagline: z.string(),
  art: z.array(z.string()),
  artHighlight: z.array(z.string()).optional(),
  banner: z.array(z.string()),
  palette: z.looseObject({
    accent: z.string().min(1),
    secondary: z.string().min(1),
  }),
  workingMessage: z.string(),
});

export const CHAT_TEXT_PART_SCHEMA = z.looseObject({
  type: z.literal("text"),
  text: z.string(),
});

export const CHAT_PROMPT_REQUEST_SCHEMA = z.looseObject({
  messages: z
    .array(
      z.looseObject({
        role: z.string().optional(),
        content: z.union([z.string(), z.array(z.unknown())]).optional(),
      }),
    )
    .optional(),
});

export const PI_PACKAGE_JSON_SCHEMA = z.looseObject({
  piConfig: z.record(z.string(), z.unknown()).optional(),
});

export const MARKERS_POPULATED_CHECK_SCHEMA = z.looseObject({
  completedPairs: z.record(z.string(), z.unknown()).optional(),
  invalidGroups: z.record(z.string(), z.unknown()).optional(),
  slotReservations: z.array(z.unknown()).optional(),
});

/** Validated `evals/magpie/calibration.v1.json` manifest type. */
export type CalibrationManifest = z.infer<typeof CALIBRATION_MANIFEST_SCHEMA>;

/** Single incremental calibration probe specification. */
export type CalibrationStepSpec = z.infer<typeof CALIBRATION_STEP_SPEC_SCHEMA>;

/** Separate unmodified arm-B equivalence probe specification. */
export type UnmodifiedLegacyProbeSpec = {
  label: "unmodified-legacy";
  arm: "magpie-legacy";
  wrapperArgv: ArgvToken[];
  childArgv: ArgvToken[];
};

/** Captured wire body and first-request server tokens for one probe. */
export type CalibrationProbeObservation = {
  label: CalibrationProbeLabel | "unmodified-legacy";
  body: Uint8Array;
  firstPromptTokens: ObservedCount;
  packageDir?: string;
  cwd?: string;
};

/** Runner callback executing one calibration probe against local Ollama. */
export type CalibrationProbeRunner = (
  probe: Readonly<CalibrationStepSpec | UnmodifiedLegacyProbeSpec>,
) => Promise<CalibrationProbeObservation>;

/** Order-dependent interaction detected between consecutive steps. */
export type CalibrationInteraction = {
  step: number;
  label: CalibrationProbeLabel;
  kind:
    | "negative_token_delta"
    | "zero_byte_token_shift"
    | "section_interaction";
  byteDelta: number;
  tokenDelta: number;
};

/** L2 live-gate control verification evidence (excluded from scores). */
export type L2ControlVerification = {
  modelDigest: string;
  activeContext: number;
  localRoutesOnly: boolean;
  bareEditToolCall: { editEvents: number; callStarts: number };
  legacyEditToolCall: { editEvents: number; callStarts: number };
  legacyRecallVerified: boolean;
  legacySessionOnDisk: boolean;
};

/** Options accepted by `reconcileCalibrationSeries`. */
export type ReconcileCalibrationOptions = {
  manifest: Readonly<CalibrationManifest>;
  steps: readonly CalibrationProbeObservation[];
  unmodifiedLegacy: Readonly<CalibrationProbeObservation>;
  root?: string;
};

/** Reconciled output of the 8-step incremental calibration series. */
export type ReconciledCalibration = {
  resources: Resource[];
  tokenDeltas: number[];
  byteDeltas: number[];
  tokenDeltaSum: number;
  byteDeltaSum: number;
  interactions: CalibrationInteraction[];
  calibrationId: string;
};

/** Inputs handed to the default probe executor wired to the relay. */
export type DefaultProbeExecOptions = {
  probe: Readonly<CalibrationStepSpec | UnmodifiedLegacyProbeSpec>;
  relayUrl: URL;
  neutralInput: string;
  root: string;
};

/** Output of one default probe process execution against the relay. */
export type DefaultProbeExecResult = {
  exitCode: number | null;
  stdoutLines: string[];
  packageDir?: string;
  cwd?: string;
};

/** Executor callback for the default probe runner (injectable in tests). */
export type DefaultCalibrationProbeExecutor = (
  options: Readonly<DefaultProbeExecOptions>,
) => Promise<DefaultProbeExecResult>;

/** Options accepted by `verifyPersistedCalibration`. */
export type VerifyPersistedCalibrationOptions = {
  campaign: Readonly<Campaign>;
  resources: readonly Resource[];
  manifest: Readonly<CalibrationManifest>;
  requireCompleted?: boolean;
};

/** Options accepted by `calibrate`. */
export type CalibrateOptions = {
  root?: string;
  upstream?: URL;
  path?: string;
  runProbe?: CalibrationProbeRunner;
  execProbe?: DefaultCalibrationProbeExecutor;
  l2Controls?: Readonly<L2ControlVerification>;
  runL2Controls?: (
    options: Readonly<RunLiveL2ControlsOptions>,
  ) => Promise<L2ControlVerification>;
  observeLoadedModel?: (upstream?: URL) => Promise<InstalledModelMetadata>;
  enforceModelChecks?: boolean;
  lockPath?: string;
  campaignLock?: MachineLockHandle;
  persist?: boolean;
};

/** Reads a non-symlink JSON file and validates it against `schema`. */
export async function readJsonNoFollow<T>(
  filePath: string,
  schema: z.ZodType<T>,
  label: string,
): Promise<T> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  const canonical = await realpath(filePath);
  if (canonical !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  const parsed = schema.safeParse(JSON.parse(await readFile(filePath, "utf8")));
  if (!parsed.success) {
    throw new Error(`${label} failed schema validation.`);
  }
  return parsed.data;
}

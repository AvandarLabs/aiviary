import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildPiTheme } from "@avandar/aiviary-core";
import { z } from "zod";
import {
  buildArmArgv,
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_HOME_DIR,
  EVAL_PATH,
  EVAL_WORKSPACE_ROOT,
} from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import {
  assertWire,
  canonicalizeJson,
  OMITTED_REQUEST_FIELDS,
  sha256Hex,
  verifyBaseline,
} from "../baseline/baseline.ts";
import { readEvidence, saveEvidence } from "../evidence/evidence.ts";
import {
  buildAllowedWrapperArgv,
  buildCalibrationChildArgv,
  CALIBRATION_LABELS,
  CALIBRATION_PROBE_LABELS,
  getExpectedOrderedResources,
  PINNED_PI_BIN_PATH,
  PINNED_VCC_ENTRY_PATH,
  RESOURCE_SCHEMA,
} from "../evidence/schemas.ts";
import type {
  ArgvToken,
  Attempt,
  CalibrationProbeLabel,
  Campaign,
  ObservedCount,
  Resource,
} from "../evidence/schemas.ts";
import { createMeter, measureInitial } from "../meter/meter.ts";
import type { InitialInput } from "../meter/meter.ts";
import { parseStrictUniqueJson, startRelay } from "../relay/relay.ts";
import { SCHEDULE_MODEL } from "../schedule/schedule.ts";
import {
  acquireMachineLock,
  DEFAULT_MACHINE_LOCK_PATH,
} from "../supervisor/supervisor.ts";
import type { MachineLockHandle } from "../supervisor/supervisor.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const SHA256_RE = /^[0-9a-f]{64}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const LAUNCH_ROOT = `${EVAL_HOME_DIR}/launch` as const;
const CANONICAL_PACKAGE_DIR = `${LAUNCH_ROOT}/package` as const;
const CANONICAL_SESSION_DIR =
  `${EVAL_HOME_DIR}/agent/sessions/--app--` as const;
const LEGACY_THEME_PATH =
  `${LAUNCH_ROOT}/agent/themes/magpie-legacy.json` as const;
const LEGACY_SYSTEM_MD_PATH =
  `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/SYSTEM.md` as const;

/** Fixed neutral prompt passed verbatim on stdin during calibration. */
export const CALIBRATION_NEUTRAL_INPUT = "Reply with OK." as const;

/** Exact UTF-8 byte count of `CALIBRATION_NEUTRAL_INPUT`. */
export const CALIBRATION_NEUTRAL_BYTES = 14 as const;

/** Pinned local Ollama model digest verified at L2 calibration. */
export const EXPECTED_MODEL_DIGEST =
  "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0" as const;

/** Required loaded active context size verified at L2 calibration. */
export const EXPECTED_ACTIVE_CONTEXT = 131072 as const;

const SHA256_SCHEMA = z.string().regex(SHA256_RE);
const DIGEST_SCHEMA = z.string().regex(DIGEST_RE);

const ORDERED_RESOURCE_SPEC_SCHEMA = z.strictObject({
  order: z.number().int().min(1).max(7),
  kind: z.enum(["extension", "system-prompt", "theme"]),
  path: z.string().min(1),
  sha256: SHA256_SCHEMA,
});

const CALIBRATION_STEP_SPEC_SCHEMA = z.strictObject({
  step: z.number().int().min(0).max(7),
  label: z.enum(CALIBRATION_PROBE_LABELS),
  arm: z.enum(["bare-pi", "magpie-legacy"]),
  wrapperArgv: z.array(z.string().min(1)).min(2).max(35),
  childArgv: z.array(z.string().min(1)).min(19).max(35),
  orderedResources: z.array(ORDERED_RESOURCE_SPEC_SCHEMA).max(7),
});

const CALIBRATION_MANIFEST_SCHEMA = z.strictObject({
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

/** Validated `evals/magpie/calibration.v1.json` manifest type. */
export type CalibrationManifest = z.infer<typeof CALIBRATION_MANIFEST_SCHEMA>;

/** Single incremental calibration probe specification. */
export type CalibrationStepSpec = z.infer<typeof CALIBRATION_STEP_SPEC_SCHEMA>;

/** Separate unmodified arm-B equivalence probe specification. */
export type UnmodifiedLegacyProbeSpec = {
  readonly label: "unmodified-legacy";
  readonly arm: "magpie-legacy";
  readonly wrapperArgv: ArgvToken[];
  readonly childArgv: ArgvToken[];
};

/** Captured wire body and authoritative first-request server tokens for one probe. */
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

/** Order-dependent interaction detected between consecutive calibration steps. */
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

/** L2 live-gate control verification evidence (strictly excluded from scores). */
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

/** Inputs handed to the default probe executor wired to the calibration relay. */
export type DefaultProbeExecOptions = {
  probe: Readonly<CalibrationStepSpec | UnmodifiedLegacyProbeSpec>;
  relayUrl: URL;
  neutralInput: string;
  root: string;
};

/** Output of one default probe process execution against the local relay. */
export type DefaultProbeExecResult = {
  exitCode: number | null;
  stdoutLines: string[];
  packageDir?: string;
  cwd?: string;
};

/** Executor callback used by the default calibration probe runner (injectable in tests). */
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
  runProbe?: CalibrationProbeRunner;
  execProbe?: DefaultCalibrationProbeExecutor;
  l2Controls?: Readonly<L2ControlVerification>;
  collectL2Controls?: () => Promise<L2ControlVerification>;
  verifyBeforePersist?: () => Promise<void>;
  lockPath?: string;
  campaignLock?: MachineLockHandle;
  persist?: boolean;
};

const LEGACY_MANIFEST_SLICE_SCHEMA = z.looseObject({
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

/** Reads a non-symlink JSON file from `filePath` and validates with `schema`. */
async function _readJsonNoFollow<T>(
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

/** Resolves exact pinned SHA-256 hashes for every ordered calibration resource. */
function _buildResourceHashLookup(
  legacyManifest: Readonly<z.infer<typeof LEGACY_MANIFEST_SLICE_SCHEMA>>,
): Record<string, string> {
  const rawBrand = legacyManifest.controlledEnv["AIVIARY_BRAND"];
  if (rawBrand === undefined) {
    throw new Error("magpie-legacy baseline is missing AIVIARY_BRAND.");
  }
  const brand = JSON.parse(rawBrand) as Parameters<typeof buildPiTheme>[0];
  const themeJson = `${JSON.stringify(buildPiTheme(brand), undefined, 2)}\n`;
  const themeSha = sha256Hex(themeJson);
  return {
    [`${EVAL_WORKSPACE_ROOT}/packages/core/extensions/branding.ts`]:
      legacyManifest.common.sharedCoreClosure[
        "packages/core/extensions/branding.ts"
      ]!,
    [`${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/extensions/magpieModelLock.ts`]:
      legacyManifest.ownedInputs[
        "birds/magpie-legacy/extensions/magpieModelLock.ts"
      ]!,
    [`${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/vendor/read-dir-redirect.ts`]:
      legacyManifest.ownedInputs[
        "birds/magpie-legacy/vendor/read-dir-redirect.ts"
      ]!,
    [`${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/vendor/repetition-loop-abort.ts`]:
      legacyManifest.ownedInputs[
        "birds/magpie-legacy/vendor/repetition-loop-abort.ts"
      ]!,
    [PINNED_VCC_ENTRY_PATH]: legacyManifest.vcc.files["index.ts"]!,
    [LEGACY_SYSTEM_MD_PATH]:
      legacyManifest.ownedInputs["birds/magpie-legacy/SYSTEM.md"]!,
    [LEGACY_THEME_PATH]: themeSha,
  };
}

/** Builds the 8 ordered `CalibrationStepSpec` entries from sealed templates. */
function _buildStepSpecs(
  hashByPath: Readonly<Record<string, string>>,
): CalibrationStepSpec[] {
  return CALIBRATION_PROBE_LABELS.map((label, step) => {
    const arm: Arm = label === "bare" ? "bare-pi" : "magpie-legacy";
    const childArgv = buildCalibrationChildArgv(label);
    const allowedWrappers = buildAllowedWrapperArgv({
      arm,
      calibrationLabel: label,
    });
    const wrapperArgv = label === "bare" ? buildArmArgv("bare-pi") : childArgv;
    if (
      !allowedWrappers.some((candidate) => {
        return canonicalizeJson(candidate) === canonicalizeJson(wrapperArgv);
      })
    ) {
      throw new Error(`Calibration wrapperArgv not allowlisted for ${label}.`);
    }
    const orderedResources = getExpectedOrderedResources(label).map(
      (entry, index) => {
        const sha256 = hashByPath[entry.path];
        if (sha256 === undefined) {
          throw new Error(
            `Missing pinned hash for calibration resource ${entry.path}.`,
          );
        }
        return {
          order: index + 1,
          kind: entry.kind,
          path: entry.path,
          sha256,
        };
      },
    );
    return CALIBRATION_STEP_SPEC_SCHEMA.parse({
      step,
      label,
      arm,
      wrapperArgv,
      childArgv,
      orderedResources,
    });
  });
}

/**
 * Builds the canonical `evals/magpie/calibration.v1.json` manifest from sealed
 * baseline artifacts under `root` without writing to disk.
 *
 * @param root Optional repository root.
 * @returns Deterministically populated `CalibrationManifest`.
 */
export async function buildCalibrationManifest(
  root = DEFAULT_REPO_ROOT,
): Promise<CalibrationManifest> {
  const realRoot = await realpath(root);
  const verified = await verifyBaseline(realRoot);
  const legacySlice = await _readJsonNoFollow(
    join(realRoot, "birds", "magpie-legacy", "baseline.v1.json"),
    LEGACY_MANIFEST_SLICE_SCHEMA,
    "birds/magpie-legacy/baseline.v1.json",
  );
  const hashByPath = _buildResourceHashLookup(legacySlice);
  const steps = _buildStepSpecs(hashByPath);
  const body = {
    schemaVersion: 1 as const,
    bareId: verified.bareId,
    legacyId: verified.legacyId,
    commonId: verified.commonId,
    brandEnvSha256: legacySlice.brandEnvSha256,
    legacyVersion: legacySlice.birdPackage.version,
    piBinPath: PINNED_PI_BIN_PATH,
    vccEntryPath: PINNED_VCC_ENTRY_PATH,
    neutralInput: CALIBRATION_NEUTRAL_INPUT,
    neutralInputBytes: CALIBRATION_NEUTRAL_BYTES,
    neutralInputSha256: sha256Hex(CALIBRATION_NEUTRAL_INPUT),
    cwd: EVAL_CWD,
    packageDir: CANONICAL_PACKAGE_DIR,
    sessionDir: CANONICAL_SESSION_DIR,
    model: SCHEDULE_MODEL,
    expectedModelDigest: EXPECTED_MODEL_DIGEST,
    expectedActiveContext: EXPECTED_ACTIVE_CONTEXT,
    allowedLabels: [...CALIBRATION_LABELS],
    steps,
  };
  return CALIBRATION_MANIFEST_SCHEMA.parse({
    ...body,
    calibrationSpecId: sha256Hex(canonicalizeJson(body)),
  });
}

/**
 * Loads `evals/magpie/calibration.v1.json`, verifies its `calibrationSpecId`
 * self-digest, and confirms `commonId` matches `expectedCommonId`.
 *
 * @param root Repository root path.
 * @param expectedCommonId Verified baseline `commonId`.
 * @returns Verified `CalibrationManifest`.
 */
export async function loadStoredCalibrationManifestForBaseline(
  root: string,
  expectedCommonId: string,
): Promise<CalibrationManifest> {
  const realRoot = await realpath(root);
  const stored = await _readJsonNoFollow(
    join(realRoot, "evals", "magpie", "calibration.v1.json"),
    CALIBRATION_MANIFEST_SCHEMA,
    "evals/magpie/calibration.v1.json",
  );
  const { calibrationSpecId, ...body } = stored;
  if (sha256Hex(canonicalizeJson(body)) !== calibrationSpecId) {
    throw new Error(
      "evals/magpie/calibration.v1.json failed calibrationSpecId verification.",
    );
  }
  if (stored.commonId !== expectedCommonId) {
    throw new Error(
      "evals/magpie/calibration.v1.json commonId drifted from verified baseline.",
    );
  }
  return stored;
}

/**
 * Loads and verifies `evals/magpie/calibration.v1.json` against the sealed
 * baseline manifests and templates, failing closed on any drift.
 *
 * @param root Optional repository root.
 * @returns Verified `CalibrationManifest`.
 */
export async function loadCalibrationManifest(
  root = DEFAULT_REPO_ROOT,
): Promise<CalibrationManifest> {
  const realRoot = await realpath(root);
  const stored = await _readJsonNoFollow(
    join(realRoot, "evals", "magpie", "calibration.v1.json"),
    CALIBRATION_MANIFEST_SCHEMA,
    "evals/magpie/calibration.v1.json",
  );
  const expected = await buildCalibrationManifest(realRoot);
  if (canonicalizeJson(stored) !== canonicalizeJson(expected)) {
    throw new Error(
      "evals/magpie/calibration.v1.json drifted from canonical calibration contract.",
    );
  }
  return stored;
}

/** Builds the deterministic `controlledEnv` object for a calibration step. */
function _buildControlledEnv(
  step: Readonly<CalibrationStepSpec>,
  manifest: Readonly<CalibrationManifest>,
): Resource["controlledEnv"] {
  const base: Resource["controlledEnv"] = {
    HOME: `${LAUNCH_ROOT}/home`,
    USERPROFILE: `${LAUNCH_ROOT}/home`,
    XDG_CONFIG_HOME: `${LAUNCH_ROOT}/xdg/config`,
    XDG_CACHE_HOME: `${LAUNCH_ROOT}/xdg/cache`,
    XDG_DATA_HOME: `${LAUNCH_ROOT}/xdg/data`,
    XDG_STATE_HOME: `${LAUNCH_ROOT}/xdg/state`,
    TMPDIR: `${LAUNCH_ROOT}/tmp`,
    TMP: `${LAUNCH_ROOT}/tmp`,
    TEMP: `${LAUNCH_ROOT}/tmp`,
    PI_CODING_AGENT_DIR: `${LAUNCH_ROOT}/agent`,
    PI_PACKAGE_DIR: CANONICAL_PACKAGE_DIR,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PATH: EVAL_PATH,
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
  };
  if (step.label === "bare") {
    return base;
  }
  return {
    ...base,
    AIVIARY_BIRD_VERSION: manifest.legacyVersion,
    AIVIARY_BRAND_SHA256: manifest.brandEnvSha256,
  };
}

const STOCK_TOOL_NAMES = ["read", "bash", "edit", "write"] as const;
const LEGACY_TOOL_NAMES = [
  "read",
  "bash",
  "edit",
  "write",
  "vcc_recall",
] as const;
const STEPS_WITHOUT_VCC = new Set<CalibrationProbeLabel>([
  "bare",
  "branding",
  "theme",
  "model-lock",
  "dir-guard",
  "loop-guard",
]);
const DEFAULT_CALIBRATION_UPSTREAM = new URL("http://127.0.0.1:11434");

/** Verifies the first user prompt bytes match `expectedSha256` without retaining text. */
function _assertNeutralPromptSha256(
  body: Uint8Array,
  expectedSha256: string,
  label: string,
): void {
  const parsed = parseStrictUniqueJson(body) as {
    messages?: Array<{ role?: unknown; content?: unknown }>;
  };
  const content = parsed.messages?.[1]?.content;
  let text: string;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => {
        return typeof part === "object" &&
          part !== null &&
          (part as { type?: unknown }).type === "text" &&
          typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "";
      })
      .join("");
  } else {
    throw new Error(`Probe ${label} has unreadable neutral user prompt.`);
  }
  if (sha256Hex(text) !== expectedSha256) {
    throw new Error(`Probe ${label} neutral prompt SHA-256 drifted.`);
  }
}

/** Enforces probe-specific tool list and addendum presence for intermediate steps 1-6. */
function _assertIntermediateProbeShape(
  label: CalibrationProbeLabel | "unmodified-legacy",
  initial: Readonly<InitialInput>,
): void {
  if (
    label === "bare" ||
    label === "addendum" ||
    label === "unmodified-legacy"
  ) {
    return;
  }
  const actualTools = initial.toolFingerprints.map((t) => {
    return t.name;
  });
  const hasAddendum =
    initial.resourceByteCounts.addendumBytes > 0 ||
    initial.sectionFingerprints.some((s) => {
      return s.name === "addendum";
    });
  if (hasAddendum) {
    throw new Error(
      `Intermediate probe ${label} unexpectedly included <addendum>.`,
    );
  }
  const expectedTools = STEPS_WITHOUT_VCC.has(label)
    ? [...STOCK_TOOL_NAMES]
    : [...LEGACY_TOOL_NAMES];
  if (canonicalizeJson(actualTools) !== canonicalizeJson(expectedTools)) {
    throw new Error(
      `Intermediate probe ${label} tool list mismatch (expected ${expectedTools.join(",")}, got ${actualTools.join(",")}).`,
    );
  }
}

type ValidateProbeParams = {
  observation: Readonly<CalibrationProbeObservation>;
  expectedLabel: CalibrationProbeLabel | "unmodified-legacy";
  expectedPromptSha256: string;
  arm: Arm;
  assertGoldenArm?: Arm;
  root: string;
};

/** Checks neutral task bytes, omitted request fields, and golden/probe shape. */
function _assertProbeWireContract(
  options: Readonly<ValidateProbeParams>,
  initial: Readonly<InitialInput>,
): void {
  const { observation, expectedLabel, assertGoldenArm, root } = options;
  if (initial.taskBytes !== CALIBRATION_NEUTRAL_BYTES) {
    throw new Error(
      `Probe ${expectedLabel} taskBytes drifted (${initial.taskBytes}).`,
    );
  }
  if (
    canonicalizeJson(initial.omittedRequestFields) !==
    canonicalizeJson([...OMITTED_REQUEST_FIELDS])
  ) {
    throw new Error(`Probe ${expectedLabel} omittedRequestFields drifted.`);
  }
  _assertIntermediateProbeShape(expectedLabel, initial);
  if (assertGoldenArm !== undefined) {
    assertWire({
      arm: assertGoldenArm,
      request: parseStrictUniqueJson(observation.body),
      packageDir: observation.packageDir,
      cwd: observation.cwd,
      root,
    });
  }
}

/** Validates one probe observation's wire request, parameters, prompt hash, and tokens. */
function _measureAndValidateProbe(options: Readonly<ValidateProbeParams>): {
  initial: InitialInput;
  tokens: number;
} {
  const { observation, expectedLabel, expectedPromptSha256, arm } = options;
  if (observation.label !== expectedLabel) {
    throw new Error(
      `Probe mismatch: expected ${expectedLabel}, got ${observation.label}.`,
    );
  }
  if (observation.firstPromptTokens.status !== "observed") {
    throw new Error(`Probe ${expectedLabel} missing firstPromptTokens.`);
  }
  _assertNeutralPromptSha256(
    observation.body,
    expectedPromptSha256,
    expectedLabel,
  );
  const initial = measureInitial(observation.body, {
    arm,
    packageDir: observation.packageDir,
    cwd: observation.cwd,
  });
  _assertProbeWireContract(options, initial);
  return { initial, tokens: observation.firstPromptTokens.value };
}

type DetectInteractionParams = {
  step: number;
  label: CalibrationProbeLabel;
  prevInitial: Readonly<InitialInput>;
  currInitial: Readonly<InitialInput>;
  byteDelta: number;
  tokenDelta: number;
};

/** Detects order-dependent tokenizer or section interactions between steps. */
function _detectStepInteractions(
  options: Readonly<DetectInteractionParams>,
): CalibrationInteraction[] {
  const { step, label, prevInitial, currInitial, byteDelta, tokenDelta } =
    options;
  const found: CalibrationInteraction[] = [];
  if (tokenDelta < 0) {
    found.push({
      step,
      label,
      kind: "negative_token_delta",
      byteDelta,
      tokenDelta,
    });
  } else if (byteDelta === 0 && tokenDelta !== 0) {
    found.push({
      step,
      label,
      kind: "zero_byte_token_shift",
      byteDelta,
      tokenDelta,
    });
  }
  const prevTools = prevInitial.sectionFingerprints.find((s) => {
    return s.name === "tools";
  });
  const currTools = currInitial.sectionFingerprints.find((s) => {
    return s.name === "tools";
  });
  const toolsSectionChanged =
    prevTools !== undefined &&
    currTools !== undefined &&
    prevTools.sha256 !== currTools.sha256 &&
    prevInitial.toolFingerprints.length !== currInitial.toolFingerprints.length;
  if (toolsSectionChanged) {
    found.push({
      step,
      label,
      kind: "section_interaction",
      byteDelta,
      tokenDelta,
    });
  }
  return found;
}

const CALIBRATION_EMPTY_SETS: Resource["emptySets"] = {
  skills: [],
  promptTemplates: [],
  mcp: [],
  extraPlugins: [],
  projectInstructions: [],
  personalInstructions: [],
};

const CALIBRATION_EFFECTIVE_PROVIDER: Resource["effectiveProvider"] = {
  provider: "ollama",
  api: "openai-completions",
  baseUrl: "http://localhost:11434/v1",
  model: "inkling-2-mini-128k",
  maxTokensField: "max_tokens",
  contextWindow: 131072,
  maxTokens: 32768,
};

/**
 * Computes the deterministic `configId` for one ordered calibration step.
 *
 * @param stepSpec Ordered step specification from `CalibrationManifest`.
 * @param manifest Verified `CalibrationManifest`.
 * @returns 64-character lowercase hex `configId`.
 */
export function resolveCalibrationStepConfigId(
  stepSpec: Readonly<CalibrationStepSpec>,
  manifest: Readonly<CalibrationManifest>,
): string {
  if (stepSpec.label === "bare") {
    return manifest.bareId;
  }
  if (stepSpec.label === "addendum") {
    return manifest.legacyId;
  }
  return sha256Hex(
    canonicalizeJson({
      commonId: manifest.commonId,
      label: stepSpec.label,
      childArgv: stepSpec.childArgv,
      orderedResources: stepSpec.orderedResources,
    }),
  );
}

/**
 * Computes the canonical SHA-256 calibration identity over ordered resources.
 *
 * @param resources Ordered calibration `Resource[]` array.
 * @returns 64-character lowercase hex SHA-256 digest.
 */
export function computeCalibrationId(resources: readonly Resource[]): string {
  return sha256Hex(canonicalizeJson(resources));
}

type BuildStepResourceParams = {
  stepSpec: Readonly<CalibrationStepSpec>;
  manifest: Readonly<CalibrationManifest>;
  initial: Readonly<InitialInput>;
  tokens: number;
  byteDelta: number;
  tokenDelta: number;
};

/** Assembles one strict `RESOURCE_SCHEMA`-validated record for a measured step. */
function _buildStepResourceRecord(
  options: Readonly<BuildStepResourceParams>,
): Resource {
  const { stepSpec, manifest, initial, tokens, byteDelta, tokenDelta } =
    options;
  return RESOURCE_SCHEMA.parse({
    schemaVersion: 1,
    arm: stepSpec.arm,
    configId: resolveCalibrationStepConfigId(stepSpec, manifest),
    wrapperArgv: stepSpec.wrapperArgv,
    childArgv: stepSpec.childArgv,
    controlledEnv: _buildControlledEnv(stepSpec, manifest),
    orderedResources: stepSpec.orderedResources,
    emptySets: structuredClone(CALIBRATION_EMPTY_SETS),
    effectiveProvider: structuredClone(CALIBRATION_EFFECTIVE_PROVIDER),
    effectiveRequestDefaults: initial.effectiveRequestDefaults,
    omittedRequestFields: initial.omittedRequestFields,
    toolFingerprints: initial.toolFingerprints,
    sectionFingerprints: initial.sectionFingerprints,
    resourceByteCounts: initial.resourceByteCounts,
    initialServerTokens: { status: "observed", value: tokens },
    calibrationStep: stepSpec.step,
    calibrationLabel: stepSpec.label,
    signedCalibrationDeltas: {
      bytes: { status: "observed", value: byteDelta },
      serverTokens: { status: "observed", value: tokenDelta },
    },
  });
}

type MeasuredProbeStep = {
  stepSpec: CalibrationStepSpec;
  initial: InitialInput;
  tokens: number;
};

/** Asserts final calibration step (addendum) matches unmodified arm-B run. */
function _assertUnmodifiedLegacyEquivalence(
  finalStep: Readonly<MeasuredProbeStep>,
  unmodified: Readonly<{ initial: InitialInput; tokens: number }>,
): void {
  if (
    canonicalizeJson(finalStep.initial) !== canonicalizeJson(unmodified.initial)
  ) {
    throw new Error(
      "Final calibration step drifted from unmodified magpie-legacy wire fingerprint.",
    );
  }
  if (finalStep.tokens !== unmodified.tokens) {
    throw new Error(
      `Final calibration tokens (${finalStep.tokens}) disagree with unmodified B (${unmodified.tokens}).`,
    );
  }
}

/** Returns the sealed wire-golden arm for step 0 (`bare`) and step 7 (`addendum`). */
function _goldenArmForStep(label: CalibrationProbeLabel): Arm | undefined {
  if (label === "bare") {
    return "bare-pi";
  }
  if (label === "addendum") {
    return "magpie-legacy";
  }
  return undefined;
}

/** Validates all 8 ordered step probes plus separate unmodified legacy equivalence. */
function _measureAllCalibrationSteps(
  options: Readonly<ReconcileCalibrationOptions>,
): MeasuredProbeStep[] {
  const {
    manifest,
    steps,
    unmodifiedLegacy,
    root = DEFAULT_REPO_ROOT,
  } = options;
  if (steps.length !== CALIBRATION_PROBE_LABELS.length) {
    throw new Error(
      `Expected ${CALIBRATION_PROBE_LABELS.length} calibration steps, got ${steps.length}.`,
    );
  }
  const measured = manifest.steps.map((stepSpec, index) => {
    return {
      stepSpec,
      ..._measureAndValidateProbe({
        observation: steps[index]!,
        expectedLabel: stepSpec.label,
        expectedPromptSha256: manifest.neutralInputSha256,
        arm: stepSpec.arm,
        assertGoldenArm: _goldenArmForStep(stepSpec.label),
        root,
      }),
    };
  });
  const unmodified = _measureAndValidateProbe({
    observation: unmodifiedLegacy,
    expectedLabel: "unmodified-legacy",
    expectedPromptSha256: manifest.neutralInputSha256,
    arm: "magpie-legacy",
    assertGoldenArm: "magpie-legacy",
    root,
  });
  _assertUnmodifiedLegacyEquivalence(
    measured[measured.length - 1]!,
    unmodified,
  );
  return measured;
}

/** Computes signed deltas, interactions, and validated `Resource[]` from measured steps. */
function _collectSignedStepSeries(
  measured: readonly MeasuredProbeStep[],
  manifest: Readonly<CalibrationManifest>,
): {
  resources: Resource[];
  tokenDeltas: number[];
  byteDeltas: number[];
  interactions: CalibrationInteraction[];
} {
  const tokenDeltas: number[] = [];
  const byteDeltas: number[] = [];
  const interactions: CalibrationInteraction[] = [];
  const resources = measured.map((entry, index) => {
    const prev = index === 0 ? entry : measured[index - 1]!;
    const byteDelta =
      index === 0
        ? 0
        : entry.initial.resourceByteCounts.totalBytes -
          prev.initial.resourceByteCounts.totalBytes;
    const tokenDelta = index === 0 ? 0 : entry.tokens - prev.tokens;
    if (index > 0) {
      byteDeltas.push(byteDelta);
      tokenDeltas.push(tokenDelta);
      interactions.push(
        ..._detectStepInteractions({
          step: entry.stepSpec.step,
          label: entry.stepSpec.label,
          prevInitial: prev.initial,
          currInitial: entry.initial,
          byteDelta,
          tokenDelta,
        }),
      );
    }
    return _buildStepResourceRecord({
      stepSpec: entry.stepSpec,
      manifest,
      initial: entry.initial,
      tokens: entry.tokens,
      byteDelta,
      tokenDelta,
    });
  });
  return { resources, tokenDeltas, byteDeltas, interactions };
}

/**
 * Reconciles all 8 incremental calibration steps against `manifest`, sealed
 * wire goldens, and a separate unmodified `magpie-legacy` probe, returning
 * strict `Resource` records, signed marginals, and detected interactions.
 *
 * @param options Manifest, 8 ordered step observations, unmodified B observation, and root.
 * @returns Reconciled `Resource[]`, signed deltas, sums, interactions, and `calibrationId`.
 */
export function reconcileCalibrationSeries(
  options: Readonly<ReconcileCalibrationOptions>,
): ReconciledCalibration {
  const measured = _measureAllCalibrationSteps(options);
  const { resources, tokenDeltas, byteDeltas, interactions } =
    _collectSignedStepSeries(measured, options.manifest);
  const tokenDeltaSum = tokenDeltas.reduce((acc, value) => {
    return acc + value;
  }, 0);
  const byteDeltaSum = byteDeltas.reduce((acc, value) => {
    return acc + value;
  }, 0);
  const firstStep = measured[0]!;
  const finalStep = measured[measured.length - 1]!;
  const expectedByteSpan =
    finalStep.initial.resourceByteCounts.totalBytes -
    firstStep.initial.resourceByteCounts.totalBytes;
  if (
    tokenDeltaSum !== finalStep.tokens - firstStep.tokens ||
    byteDeltaSum !== expectedByteSpan
  ) {
    throw new Error(
      "Calibration signed deltas failed to reconcile to final minus bare.",
    );
  }
  return {
    resources,
    tokenDeltas,
    byteDeltas,
    tokenDeltaSum,
    byteDeltaSum,
    interactions,
    calibrationId: computeCalibrationId(resources),
  };
}

/** Rejects conflicting calibrated arm `configId` pins before step checks. */
function _assertNoConflictingArmConfigIds(
  resources: readonly Resource[],
): void {
  const seen: Record<Arm, Set<string>> = {
    "bare-pi": new Set(),
    "magpie-legacy": new Set(),
  };
  resources.forEach((resource) => {
    const isBare =
      resource.arm === "bare-pi" &&
      (resource.calibrationLabel === "bare" ||
        resource.calibrationLabel === "arm-final");
    const isLegacy =
      resource.arm === "magpie-legacy" &&
      (resource.calibrationLabel === "addendum" ||
        resource.calibrationLabel === "arm-final");
    if (isBare || isLegacy) {
      seen[resource.arm].add(resource.configId);
    }
  });
  if (seen["bare-pi"].size > 1 || seen["magpie-legacy"].size > 1) {
    throw new Error("Conflicting calibrated arm configId pins in resources.");
  }
}

/** Verifies observed token count and signed byte/token deltas for one step. */
function _assertCalibrationDeltasMatch(
  resource: Readonly<Resource>,
  previous: Readonly<Resource> | undefined,
  label: string,
): void {
  if (
    resource.initialServerTokens.status !== "observed" ||
    resource.signedCalibrationDeltas.bytes.status !== "observed" ||
    resource.signedCalibrationDeltas.serverTokens.status !== "observed"
  ) {
    throw new Error(
      `Calibration step ${label} must record observed tokens and signed deltas.`,
    );
  }
  const expectedByteDelta =
    previous === undefined
      ? 0
      : resource.resourceByteCounts.totalBytes -
        previous.resourceByteCounts.totalBytes;
  const expectedTokenDelta =
    previous === undefined || previous.initialServerTokens.status !== "observed"
      ? 0
      : resource.initialServerTokens.value - previous.initialServerTokens.value;
  if (
    resource.signedCalibrationDeltas.bytes.value !== expectedByteDelta ||
    resource.signedCalibrationDeltas.serverTokens.value !== expectedTokenDelta
  ) {
    throw new Error(
      `Calibration step ${label} signed deltas fail reconciliation.`,
    );
  }
}

/** Verifies one persisted calibration step against `manifest.steps[i]`. */
function _assertCalibrationStepMatchesManifest(options: {
  resource: Readonly<Resource>;
  previous: Readonly<Resource> | undefined;
  stepSpec: Readonly<CalibrationStepSpec>;
  manifest: Readonly<CalibrationManifest>;
}): void {
  const { stepSpec, manifest } = options;
  const resource = RESOURCE_SCHEMA.parse(options.resource);
  if (
    resource.calibrationStep !== stepSpec.step ||
    resource.calibrationLabel !== stepSpec.label ||
    resource.arm !== stepSpec.arm
  ) {
    throw new Error(
      `Calibration step ${stepSpec.step} (${stepSpec.label}) identity or order mismatch.`,
    );
  }
  const expectedConfigId = resolveCalibrationStepConfigId(stepSpec, manifest);
  if (resource.configId !== expectedConfigId) {
    throw new Error(
      `Calibration step ${stepSpec.label} configId pin mismatch.`,
    );
  }
  const expectedEnv = _buildControlledEnv(stepSpec, manifest);
  if (
    canonicalizeJson(resource.wrapperArgv) !==
      canonicalizeJson(stepSpec.wrapperArgv) ||
    canonicalizeJson(resource.childArgv) !==
      canonicalizeJson(stepSpec.childArgv) ||
    canonicalizeJson(resource.orderedResources) !==
      canonicalizeJson(stepSpec.orderedResources) ||
    canonicalizeJson(resource.controlledEnv) !== canonicalizeJson(expectedEnv)
  ) {
    throw new Error(
      `Calibration step ${stepSpec.label} orderedResources, argv, or controlledEnv pin mismatch.`,
    );
  }
  _assertCalibrationDeltasMatch(resource, options.previous, stepSpec.label);
}

/**
 * Recomputes the canonical calibration hash from persisted `resources` and
 * verifies every ordered calibration step, `configId`, `orderedResources`,
 * argv, controlled environment, and signed delta against the sealed baseline
 * `manifest` before resume or L5 replay.
 *
 * @param options Persisted campaign, resources, verified manifest, and mode.
 */
export function verifyPersistedCalibration(
  options: Readonly<VerifyPersistedCalibrationOptions>,
): void {
  const { campaign, resources, manifest } = options;
  if (campaign.contractId !== manifest.commonId) {
    throw new Error(
      "Campaign contractId pin mismatch against calibration manifest.",
    );
  }
  const hasCalibrationData =
    campaign.gates.L2 === "passed" ||
    typeof campaign.calibrationId === "string" ||
    resources.length > 0;
  if (!hasCalibrationData && options.requireCompleted !== true) {
    return;
  }
  if (typeof campaign.calibrationId !== "string") {
    throw new Error(
      "Calibration identity is missing or pending for calibrated campaign.",
    );
  }
  _assertNoConflictingArmConfigIds(resources);
  if (resources.length !== manifest.steps.length) {
    throw new Error(
      `Calibration resources count mismatch: expected ${manifest.steps.length} ordered steps, got ${resources.length}.`,
    );
  }
  manifest.steps.forEach((stepSpec, index) => {
    _assertCalibrationStepMatchesManifest({
      resource: resources[index]!,
      previous: index === 0 ? undefined : resources[index - 1],
      stepSpec,
      manifest,
    });
  });
  const recomputed = computeCalibrationId(resources);
  if (recomputed !== campaign.calibrationId) {
    throw new Error(
      "Calibration ID mismatch: recomputed canonical resources hash does not match campaign.calibrationId.",
    );
  }
}

/**
 * Verifies the L2 live-gate control checks (pinned model digest, loaded
 * 131072 active context, local-only routes, disposable edit + tool call on
 * both arms, and legacy `vcc_recall` from an on-disk session).
 *
 * @param controls Measured L2 control outcomes (excluded from scored rows).
 * @param manifest Verified `CalibrationManifest`.
 */
export function verifyL2Controls(
  controls: Readonly<L2ControlVerification>,
  manifest: Readonly<CalibrationManifest>,
): void {
  if (controls.modelDigest !== manifest.expectedModelDigest) {
    throw new Error(
      `L2 model digest mismatch: expected ${manifest.expectedModelDigest}, got ${controls.modelDigest}.`,
    );
  }
  if (controls.activeContext !== manifest.expectedActiveContext) {
    throw new Error(
      `L2 active context mismatch: expected ${manifest.expectedActiveContext}, got ${controls.activeContext}.`,
    );
  }
  if (!controls.localRoutesOnly) {
    throw new Error("L2 local-only route check failed.");
  }
  if (
    controls.bareEditToolCall.editEvents < 1 ||
    controls.bareEditToolCall.callStarts < 1
  ) {
    throw new Error("L2 bare-pi disposable edit/tool call control failed.");
  }
  if (
    controls.legacyEditToolCall.editEvents < 1 ||
    controls.legacyEditToolCall.callStarts < 1
  ) {
    throw new Error(
      "L2 magpie-legacy disposable edit/tool call control failed.",
    );
  }
  if (!controls.legacyRecallVerified || !controls.legacySessionOnDisk) {
    throw new Error(
      "L2 magpie-legacy vcc_recall control requires a verified on-disk session.",
    );
  }
}

/**
 * Builds `Attempt.pairedOverheadInputs` for a scored run using the same
 * first-request measurement while keeping task bytes separate from calibration.
 *
 * @param options Scored attempt initial input, first prompt tokens, calibration resources, and arm.
 * @returns Validated `Attempt["pairedOverheadInputs"]`.
 */
export function buildPairedOverheadInputs(options: {
  initial: Readonly<InitialInput>;
  firstPromptTokens: ObservedCount;
  calibrationResources: readonly Resource[];
  arm: Arm;
}): Attempt["pairedOverheadInputs"] {
  const targetLabel = options.arm === "bare-pi" ? "bare" : "addendum";
  const matched = options.calibrationResources.find((resource) => {
    return resource.calibrationLabel === targetLabel;
  });
  return {
    calibrationStepBytes:
      matched !== undefined
        ? { status: "observed", value: matched.resourceByteCounts.totalBytes }
        : { status: "unknown", reason: "unobserved" },
    firstPromptTokens: options.firstPromptTokens,
    taskBytes: options.initial.taskBytes,
  };
}

const MARKERS_POPULATED_CHECK_SCHEMA = z.looseObject({
  completedPairs: z.record(z.string(), z.unknown()).optional(),
  invalidGroups: z.record(z.string(), z.unknown()).optional(),
  slotReservations: z.array(z.unknown()).optional(),
});

/** Reads optional sibling `pair-markers.json` to detect scored reservations. */
async function _hasPopulatedPairMarkers(
  canonicalOut: string,
): Promise<boolean> {
  const markersPath = join(
    dirname(canonicalOut),
    `.${basename(canonicalOut)}.magpie-runtime`,
    "pair-markers.json",
  );
  let rawText: string;
  try {
    const stats = await lstat(markersPath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      return true;
    }
    rawText = await readFile(markersPath, "utf8");
  } catch (error: unknown) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT") {
      return false;
    }
    return true;
  }
  try {
    const parsed = MARKERS_POPULATED_CHECK_SCHEMA.safeParse(
      JSON.parse(rawText),
    );
    if (!parsed.success) {
      return true;
    }
    return (
      (parsed.data.slotReservations?.length ?? 0) > 0 ||
      Object.keys(parsed.data.completedPairs ?? {}).length > 0 ||
      Object.keys(parsed.data.invalidGroups ?? {}).length > 0
    );
  } catch {
    return true;
  }
}

/**
 * Rejects recalibration under the machine lease once scored reservations,
 * persisted attempts, or non-pending L3-L5 gates exist so prior campaign
 * provenance and passed gates can never be overwritten or decoupled from a
 * changed calibration ID.
 *
 * @param out Private campaign evidence destination directory.
 */
export async function assertCampaignNotPopulatedForCalibration(
  out: string,
): Promise<void> {
  let existing: Awaited<ReturnType<typeof readEvidence>>;
  let canonicalOut: string;
  try {
    canonicalOut = await realpath(out);
    existing = await readEvidence(canonicalOut);
  } catch {
    return;
  }
  const hasPostL2Gate =
    existing.campaign.gates.L3 !== "pending" ||
    existing.campaign.gates.L4 !== "pending" ||
    existing.campaign.gates.L5 !== "pending";
  const hasMarkers = await _hasPopulatedPairMarkers(canonicalOut);
  if (existing.attempts.length > 0 || hasPostL2Gate || hasMarkers) {
    throw new Error(
      "Refusing to recalibrate populated campaign: scored reservations, attempts, or post-L2 gates already exist. Start a new campaign destination.",
    );
  }
}

/** Persists calibrated `resources.json` and updates `campaign.json` in `out`. */
async function _persistCalibrationEvidence(options: {
  out: string;
  manifest: Readonly<CalibrationManifest>;
  reconciled: Readonly<ReconciledCalibration>;
  l2Controls?: Readonly<L2ControlVerification>;
}): Promise<void> {
  const { out, manifest, reconciled, l2Controls } = options;
  await assertCampaignNotPopulatedForCalibration(out);
  const existing = await readEvidence(out);
  if (existing.campaign.contractId !== manifest.commonId) {
    throw new Error(
      "Campaign contractId does not match verified baseline commonId.",
    );
  }
  await saveEvidence({
    out,
    kind: "resources",
    value: reconciled.resources,
  });
  await saveEvidence({
    out,
    kind: "campaign",
    value: {
      ...existing.campaign,
      calibrationId: reconciled.calibrationId,
      activeContext:
        l2Controls !== undefined
          ? l2Controls.activeContext
          : existing.campaign.activeContext,
      gates: {
        ...existing.campaign.gates,
        L2:
          l2Controls !== undefined
            ? ("passed" as const)
            : existing.campaign.gates.L2,
      },
    },
  });
}

const PACKAGE_VIEW_LINK_ENTRIES = [
  "README.md",
  "CHANGELOG.md",
  "docs",
  "examples",
  "schemas",
  "dist",
] as const;

const PRIVATE_LAUNCH_SUBDIRS = [
  "home",
  join("xdg", "config"),
  join("xdg", "cache"),
  join("xdg", "data"),
  join("xdg", "state"),
  "tmp",
  "agent",
  join("agent", "themes"),
  "package",
] as const;

/** Maps container workspace paths in `childArgv` to host checkout paths for live probes. */
function _resolveHostProbeArgv(
  probe: Readonly<CalibrationStepSpec | UnmodifiedLegacyProbeSpec>,
  root: string,
  homeDir: string,
): string[] {
  const sessionDir = join(homeDir, "agent", "sessions", "--app--");
  const themePath = join(
    homeDir,
    "launch",
    "agent",
    "themes",
    "magpie-legacy.json",
  );
  return probe.childArgv.slice(1).map((token) => {
    if (token === CANONICAL_SESSION_DIR) {
      return sessionDir;
    }
    if (token === LEGACY_THEME_PATH) {
      return themePath;
    }
    if (token.startsWith(`${EVAL_WORKSPACE_ROOT}/`)) {
      return join(root, token.slice(EVAL_WORKSPACE_ROOT.length + 1));
    }
    return token;
  });
}

/** Creates an isolated `PI_PACKAGE_DIR` view shielding project `.pi/` migrations. */
async function _preparePrivateProbePackageView(
  root: string,
  packageDir: string,
): Promise<void> {
  const piBinHost = join(
    root,
    PINNED_PI_BIN_PATH.slice(EVAL_WORKSPACE_ROOT.length + 1),
  );
  const piRoot = dirname(dirname(dirname(piBinHost)));
  const pkgRaw = JSON.parse(
    await readFile(join(piRoot, "package.json"), "utf8"),
  ) as Record<string, unknown>;
  const prevPiConfig =
    typeof pkgRaw["piConfig"] === "object" && pkgRaw["piConfig"] !== null
      ? (pkgRaw["piConfig"] as Record<string, unknown>)
      : {};
  const isolatedPkg = {
    ...pkgRaw,
    piConfig: {
      ...prevPiConfig,
      configDir: `.pi-isolated-${randomBytes(16).toString("hex")}`,
    },
  };
  await writeFile(
    join(packageDir, "package.json"),
    `${JSON.stringify(isolatedPkg, undefined, 2)}\n`,
    { flag: "wx", mode: 0o600 },
  );
  await Promise.all(
    PACKAGE_VIEW_LINK_ENTRIES.map((entry) => {
      return symlink(join(piRoot, entry), join(packageDir, entry));
    }),
  );
}

/** Builds the fixed Ollama-only `models.json` payload pointing at `relayOrigin`. */
function _buildProbeModelsPayload(relayOrigin: string): string {
  return `${JSON.stringify(
    {
      providers: {
        ollama: {
          baseUrl: `${relayOrigin}/v1`,
          api: "openai-completions",
          apiKey: "ollama",
          models: [
            {
              id: "inkling-2-mini-128k",
              name: "inkling-2-mini-128k",
              input: ["text"],
              contextWindow: 131072,
              maxTokens: 32768,
              compat: { maxTokensField: "max_tokens" },
            },
          ],
        },
      },
    },
    undefined,
    2,
  )}\n`;
}

/** Writes fresh `settings.json`, `models.json`, and optional bird theme for a probe. */
async function _writeProbeAgentFiles(options: {
  agentDir: string;
  relayOrigin: string;
  legacyBrandJson: string | undefined;
  needsTheme: boolean;
}): Promise<void> {
  const { agentDir, relayOrigin, legacyBrandJson, needsTheme } = options;
  await Promise.all([
    writeFile(
      join(agentDir, "settings.json"),
      `${JSON.stringify({ enableAnalytics: false }, undefined, 2)}\n`,
      { flag: "wx", mode: 0o600 },
    ),
    writeFile(
      join(agentDir, "models.json"),
      _buildProbeModelsPayload(relayOrigin),
      { flag: "wx", mode: 0o600 },
    ),
  ]);
  if (needsTheme && legacyBrandJson !== undefined) {
    const brand = JSON.parse(legacyBrandJson) as Parameters<
      typeof buildPiTheme
    >[0];
    await writeFile(
      join(agentDir, "themes", "magpie-legacy.json"),
      `${JSON.stringify(buildPiTheme(brand), undefined, 2)}\n`,
      { flag: "wx", mode: 0o600 },
    );
  }
}

/** Builds the sterile environment for a direct incremental calibration probe. */
function _buildDirectProbeEnv(options: {
  launchRoot: string;
  agentDir: string;
  packageDir: string;
  includeBrand: boolean;
  legacyBrandJson: string | undefined;
  legacyVersion: string;
}): Record<string, string> {
  const { launchRoot, agentDir, packageDir } = options;
  const baseEnv: Record<string, string> = {
    HOME: join(launchRoot, "home"),
    USERPROFILE: join(launchRoot, "home"),
    XDG_CONFIG_HOME: join(launchRoot, "xdg", "config"),
    XDG_CACHE_HOME: join(launchRoot, "xdg", "cache"),
    XDG_DATA_HOME: join(launchRoot, "xdg", "data"),
    XDG_STATE_HOME: join(launchRoot, "xdg", "state"),
    TMPDIR: join(launchRoot, "tmp"),
    TMP: join(launchRoot, "tmp"),
    TEMP: join(launchRoot, "tmp"),
    PI_CODING_AGENT_DIR: agentDir,
    PI_PACKAGE_DIR: packageDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PATH: process.env["PATH"] ?? EVAL_PATH,
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
  };
  if (options.includeBrand && options.legacyBrandJson !== undefined) {
    return {
      ...baseEnv,
      AIVIARY_BRAND: options.legacyBrandJson,
      AIVIARY_BIRD_VERSION: options.legacyVersion,
    };
  }
  return baseEnv;
}

/** Builds `--import` URL for `observe.mjs` to route `localhost:11434` to `relayUrl`. */
function _buildLocalRelayRedirectImport(
  root: string,
  probeDir: string,
  relayPort: number,
): string {
  const observePath = join(
    root,
    "scripts",
    "magpie-eval",
    "launchProbe",
    "observe.mjs",
  );
  const observeHref = pathToFileURL(observePath).href;
  const cfg = {
    logPath: join(probeDir, "observe.jsonl"),
    watchPrefixes: [],
    fakePort: relayPort,
    observeHref,
    role: "wrapper",
  };
  const url = new URL(observeHref);
  url.searchParams.set(
    "cfg",
    Buffer.from(JSON.stringify(cfg), "utf8").toString("base64url"),
  );
  return url.href;
}

/** Spawns a Node probe child with exact env/argv and collects stdout lines. */
function _runLocalProbeChild(options: {
  argv: readonly string[];
  cwd: string;
  packageDir: string;
  env: Readonly<Record<string, string>>;
  neutralInput: string;
}): Promise<DefaultProbeExecResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [...options.argv], {
      cwd: options.cwd,
      env: { ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.stderr.resume();
    child.once("error", reject);
    child.stdin.on("error", () => {});
    child.stdin.end(Buffer.from(options.neutralInput, "utf8"));
    child.once("close", (code) => {
      const text = Buffer.concat(chunks).toString("utf8");
      resolvePromise({
        exitCode: code,
        stdoutLines: text.split("\n"),
        cwd: options.cwd,
        packageDir: options.packageDir,
      });
    });
  });
}

type LocalProbeWorkspace = {
  probeDir: string;
  homeDir: string;
  cwd: string;
  packageDir: string;
};

/** Executes unmodified `birds/magpie-legacy/src/main.ts` against `relayUrl`. */
function _spawnUnmodifiedLegacyProbe(options: {
  workspace: Readonly<LocalProbeWorkspace>;
  relayUrl: URL;
  neutralInput: string;
  root: string;
}): Promise<DefaultProbeExecResult> {
  const { workspace, relayUrl, neutralInput, root } = options;
  const legacyEntry = join(root, "birds", "magpie-legacy", "src", "main.ts");
  const relayPort = Number(relayUrl.port || "11434");
  const importArgs =
    relayPort === 11434
      ? []
      : [
          "--import",
          _buildLocalRelayRedirectImport(root, workspace.probeDir, relayPort),
        ];
  const env = buildSterileArmEnv({
    arm: "magpie-legacy",
    home: workspace.homeDir,
    path: process.env["PATH"] ?? EVAL_PATH,
  });
  return _runLocalProbeChild({
    argv: [...importArgs, legacyEntry, "--mode", "json", "--print"],
    cwd: workspace.cwd,
    packageDir: workspace.packageDir,
    env,
    neutralInput,
  });
}

type SpawnDefaultProbeOptions = {
  probe: Readonly<CalibrationStepSpec | UnmodifiedLegacyProbeSpec>;
  workspace: Readonly<LocalProbeWorkspace>;
  relayUrl: URL;
  neutralInput: string;
  root: string;
  legacyBrandJson: string;
  legacyVersion: string;
};

/** Creates sterile private launch directories under `workspace.homeDir`. */
async function _createProbeLaunchDirs(
  homeDir: string,
): Promise<{ launchRoot: string; agentDir: string }> {
  const launchRoot = join(homeDir, "launch");
  await Promise.all([
    mkdir(join(homeDir, "agent", "sessions", "--app--"), {
      recursive: true,
      mode: 0o700,
    }),
    ...PRIVATE_LAUNCH_SUBDIRS.map((sub) => {
      return mkdir(join(launchRoot, sub), { recursive: true, mode: 0o700 });
    }),
  ]);
  return { launchRoot, agentDir: join(launchRoot, "agent") };
}

/** Spawns one real isolated calibration probe (direct steps 0-7 or unmodified B). */
async function _spawnDefaultCalibrationProbe(
  options: Readonly<SpawnDefaultProbeOptions>,
): Promise<DefaultProbeExecResult> {
  const { probe, workspace, relayUrl, neutralInput, root } = options;
  if (probe.label === "unmodified-legacy") {
    return _spawnUnmodifiedLegacyProbe({
      workspace,
      relayUrl,
      neutralInput,
      root,
    });
  }
  const { launchRoot, agentDir } = await _createProbeLaunchDirs(
    workspace.homeDir,
  );
  await _preparePrivateProbePackageView(root, workspace.packageDir);
  await _writeProbeAgentFiles({
    agentDir,
    relayOrigin: relayUrl.origin,
    legacyBrandJson: options.legacyBrandJson,
    needsTheme: probe.childArgv.includes("--theme"),
  });
  const env = _buildDirectProbeEnv({
    launchRoot,
    agentDir,
    packageDir: workspace.packageDir,
    includeBrand: probe.label !== "bare",
    legacyBrandJson: options.legacyBrandJson,
    legacyVersion: options.legacyVersion,
  });
  return _runLocalProbeChild({
    argv: _resolveHostProbeArgv(probe, root, workspace.homeDir),
    cwd: workspace.cwd,
    packageDir: workspace.packageDir,
    env,
    neutralInput,
  });
}

/** Returns a probe-specific initial wire validator for intermediate steps 1-6. */
function _buildProbeRelayValidator(options: {
  probe: Readonly<CalibrationStepSpec | UnmodifiedLegacyProbeSpec>;
  manifest: Readonly<CalibrationManifest>;
  packageDir?: string;
  cwd?: string;
}): ((request: unknown) => void) | undefined {
  const { probe, manifest, packageDir, cwd } = options;
  if (
    probe.label === "bare" ||
    probe.label === "addendum" ||
    probe.label === "unmodified-legacy"
  ) {
    return undefined;
  }
  return (request) => {
    const raw = Buffer.from(JSON.stringify(request), "utf8");
    _assertNeutralPromptSha256(raw, manifest.neutralInputSha256, probe.label);
    _assertIntermediateProbeShape(
      probe.label,
      measureInitial(raw, { arm: probe.arm, packageDir, cwd }),
    );
  };
}

/** Starts a calibration probe relay wired to `meter` and body capture. */
function _startCalibrationRelay(options: {
  probe: Readonly<CalibrationStepSpec | UnmodifiedLegacyProbeSpec>;
  manifest: Readonly<CalibrationManifest>;
  root: string;
  upstream: URL;
  packageDir?: string;
  cwd?: string;
  meter: ReturnType<typeof createMeter>;
  onCapturedBody: (body: Uint8Array) => void;
}): ReturnType<typeof startRelay> {
  const { probe, manifest, root, upstream, packageDir, cwd, meter } = options;
  return startRelay({
    upstream,
    arm: probe.arm,
    root,
    packageDir,
    cwd,
    validateInitialRequest: _buildProbeRelayValidator({
      probe,
      manifest,
      packageDir,
      cwd,
    }),
    begin: (body) => {
      options.onCapturedBody(Buffer.from(body));
    },
    observe: () => {},
    onRequestStart: (event) => {
      meter.onRequestStart(event);
    },
    onRequestBytes: (event) => {
      meter.onRequestBytes(event);
    },
    onRequestEnd: (event) => {
      meter.onRequestEnd(event);
    },
  });
}

type RunOneDefaultProbeOptions = {
  probe: Readonly<CalibrationStepSpec | UnmodifiedLegacyProbeSpec>;
  manifest: Readonly<CalibrationManifest>;
  root: string;
  upstream: URL;
  legacyBrandJson: string;
  seriesRoot?: string;
  execProbe?: DefaultCalibrationProbeExecutor;
};

/** Finalizes meter state for one default probe and returns its observation. */
function _buildDefaultProbeObservation(options: {
  label: CalibrationProbeLabel | "unmodified-legacy";
  meter: ReturnType<typeof createMeter>;
  execResult: Readonly<DefaultProbeExecResult>;
  capturedBody: Uint8Array | undefined;
}): CalibrationProbeObservation {
  const { label, meter, execResult, capturedBody } = options;
  execResult.stdoutLines.forEach((line) => {
    meter.event(line);
  });
  meter.recordProcessExit({
    exitCode: execResult.exitCode,
    signal: null,
    supervisorTimeout: false,
    nativeTimeout: false,
    stopConfirmed: true,
  });
  const execution = meter.finish();
  if (capturedBody === undefined) {
    throw new Error(`Calibration probe ${label} sent no chat request.`);
  }
  return {
    label,
    body: capturedBody,
    firstPromptTokens: execution.firstPromptTokens,
    packageDir: execResult.packageDir,
    cwd: execResult.cwd,
  };
}

/** Wipes and recreates fresh `home`/`app` subdirs inside shared `seriesRoot`. */
async function _prepareFreshProbeWorkspace(
  seriesRoot: string,
): Promise<LocalProbeWorkspace> {
  const homeDir = join(seriesRoot, "home");
  const cwd = join(seriesRoot, "app");
  await Promise.all([
    rm(homeDir, { recursive: true, force: true }),
    rm(cwd, { recursive: true, force: true }),
    rm(join(seriesRoot, "observe.jsonl"), { force: true }),
  ]);
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  return {
    probeDir: seriesRoot,
    homeDir,
    cwd,
    packageDir: join(homeDir, "launch", "package"),
  };
}

/** Dispatches either a custom test executor or the real isolated probe spawner. */
function _executeProbeAgainstRelay(
  options: Readonly<RunOneDefaultProbeOptions>,
  workspace: Readonly<LocalProbeWorkspace> | undefined,
  relayUrl: URL,
): Promise<DefaultProbeExecResult> {
  if (options.execProbe !== undefined) {
    return options.execProbe({
      probe: options.probe,
      relayUrl,
      neutralInput: options.manifest.neutralInput,
      root: options.root,
    });
  }
  return _spawnDefaultCalibrationProbe({
    probe: options.probe,
    workspace: workspace!,
    relayUrl,
    neutralInput: options.manifest.neutralInput,
    root: options.root,
    legacyBrandJson: options.legacyBrandJson,
    legacyVersion: options.manifest.legacyVersion,
  });
}

/** Tears down relay and clears per-probe state inside the shared series root. */
async function _closeDefaultProbeResources(
  relay: Awaited<ReturnType<typeof startRelay>> | undefined,
  workspace: Readonly<LocalProbeWorkspace> | undefined,
): Promise<void> {
  if (relay !== undefined) {
    await relay.close();
  }
  if (workspace !== undefined) {
    await Promise.all([
      rm(workspace.homeDir, { recursive: true, force: true }),
      rm(workspace.cwd, { recursive: true, force: true }),
      rm(join(workspace.probeDir, "observe.jsonl"), { force: true }),
    ]);
  }
}

/** Runs one probe inside a fresh workspace/relay and returns its observation. */
async function _runOneDefaultProbe(
  options: Readonly<RunOneDefaultProbeOptions>,
): Promise<CalibrationProbeObservation> {
  const { probe, manifest, root, upstream, execProbe, seriesRoot } = options;
  let workspace: LocalProbeWorkspace | undefined;
  let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
  try {
    workspace =
      execProbe === undefined && seriesRoot !== undefined
        ? await _prepareFreshProbeWorkspace(seriesRoot)
        : undefined;
    const meter = createMeter(probe.arm, {
      packageDir: workspace?.packageDir,
      cwd: workspace?.cwd,
    });
    let capturedBody: Uint8Array | undefined;
    relay = await _startCalibrationRelay({
      probe,
      manifest,
      root,
      upstream,
      packageDir: workspace?.packageDir,
      cwd: workspace?.cwd,
      meter,
      onCapturedBody: (body) => {
        capturedBody ??= body;
      },
    });
    const execResult = await _executeProbeAgainstRelay(
      options,
      workspace,
      relay.url!,
    );
    await relay.drain();
    return _buildDefaultProbeObservation({
      label: probe.label,
      meter,
      execResult,
      capturedBody,
    });
  } finally {
    await _closeDefaultProbeResources(relay, workspace);
  }
}

type DefaultProbeRunnerHandle = {
  runProbe: CalibrationProbeRunner;
  dispose: () => Promise<void>;
};

/** Creates the default probe runner wired directly through `startRelay` and `createMeter`. */
async function _createDefaultProbeRunner(options: {
  manifest: Readonly<CalibrationManifest>;
  root: string;
  upstream: URL;
  execProbe?: DefaultCalibrationProbeExecutor;
}): Promise<DefaultProbeRunnerHandle> {
  const realRoot = await realpath(options.root);
  const legacySlice = await _readJsonNoFollow(
    join(realRoot, "birds", "magpie-legacy", "baseline.v1.json"),
    LEGACY_MANIFEST_SLICE_SCHEMA,
    "birds/magpie-legacy/baseline.v1.json",
  );
  const legacyBrandJson = legacySlice.controlledEnv["AIVIARY_BRAND"] ?? "";
  const seriesRoot =
    options.execProbe === undefined
      ? await realpath(await mkdtemp(join(tmpdir(), "magpie-cal-probe-")))
      : undefined;
  return {
    runProbe: (probe) => {
      return _runOneDefaultProbe({
        probe,
        manifest: options.manifest,
        root: realRoot,
        upstream: options.upstream,
        legacyBrandJson,
        seriesRoot,
        execProbe: options.execProbe,
      });
    },
    dispose: async () => {
      if (seriesRoot !== undefined) {
        await rm(seriesRoot, { recursive: true, force: true });
      }
    },
  };
}

/** Runs the 8 cumulative calibration steps plus separate unmodified B probe. */
async function _collectCalibrationObservations(
  manifest: Readonly<CalibrationManifest>,
  runProbe: CalibrationProbeRunner,
): Promise<{
  stepObservations: CalibrationProbeObservation[];
  unmodifiedLegacy: CalibrationProbeObservation;
}> {
  const stepObservations = await manifest.steps.reduce<
    Promise<CalibrationProbeObservation[]>
  >(async (previousPromise, stepSpec) => {
    const collected = await previousPromise;
    return [...collected, await runProbe(stepSpec)];
  }, Promise.resolve([]));
  const unmodifiedLegacy = await runProbe({
    label: "unmodified-legacy",
    arm: "magpie-legacy",
    wrapperArgv: buildArmArgv("magpie-legacy") as ArgvToken[],
    childArgv: buildCalibrationChildArgv("addendum"),
  });
  return { stepObservations, unmodifiedLegacy };
}

/** Resolves the campaign `runId` for lock metadata, falling back when unpersisted. */
async function _resolveCalibrationRunId(out: string): Promise<string> {
  try {
    const existing = await readEvidence(out);
    return existing.campaign.runId;
  } catch {
    return "run-cal0000";
  }
}

/** Collects and verifies L2 controls plus pre-persist hook before writing. */
async function _verifyCalibrationBeforePersist(
  options: Readonly<CalibrateOptions>,
  manifest: Readonly<CalibrationManifest>,
): Promise<L2ControlVerification | undefined> {
  const resolvedL2Controls =
    options.collectL2Controls !== undefined
      ? await options.collectL2Controls()
      : options.l2Controls;
  if (resolvedL2Controls !== undefined) {
    verifyL2Controls(resolvedL2Controls, manifest);
  }
  await options.verifyBeforePersist?.();
  return resolvedL2Controls;
}

/** Executes probes, L2 controls, final verification, and atomic persistence under lock. */
async function _runCalibrateUnderLock(
  out: string,
  options: Readonly<CalibrateOptions>,
): Promise<Resource[]> {
  if (options.persist !== false) {
    await assertCampaignNotPopulatedForCalibration(out);
  }
  const root = options.root ?? DEFAULT_REPO_ROOT;
  const manifest = await loadCalibrationManifest(root);
  const defaultHandle =
    options.runProbe === undefined
      ? await _createDefaultProbeRunner({
          manifest,
          root,
          upstream: options.upstream ?? DEFAULT_CALIBRATION_UPSTREAM,
          execProbe: options.execProbe,
        })
      : undefined;
  try {
    const runProbe = options.runProbe ?? defaultHandle!.runProbe;
    const { stepObservations, unmodifiedLegacy } =
      await _collectCalibrationObservations(manifest, runProbe);
    const reconciled = reconcileCalibrationSeries({
      manifest,
      steps: stepObservations,
      unmodifiedLegacy,
      root,
    });
    const l2Controls = await _verifyCalibrationBeforePersist(options, manifest);
    if (options.persist !== false) {
      await _persistCalibrationEvidence({
        out,
        manifest,
        reconciled,
        l2Controls,
      });
    }
    return reconciled.resources;
  } finally {
    await defaultHandle?.dispose();
  }
}

/**
 * Runs the fixed 8-step calibration probe chain plus the separate unmodified
 * `magpie-legacy` equivalence check under the machine-wide evaluation lock,
 * validates L2 controls and any final post-calibration verification hook
 * before persisting sanitized `resources.json` and `campaign.json` to `out`.
 *
 * @param out Private campaign evidence destination directory.
 * @param options Probe runner, L2 control record, lock, and verification hooks.
 * @returns Validated 8-element `Resource[]` array.
 */
export async function calibrate(
  out: string,
  options: Readonly<CalibrateOptions> = {},
): Promise<Resource[]> {
  if (options.campaignLock !== undefined) {
    return _runCalibrateUnderLock(out, options);
  }
  const lockPath = options.lockPath ?? DEFAULT_MACHINE_LOCK_PATH;
  const runId = await _resolveCalibrationRunId(out);
  const ownedLock = await acquireMachineLock({ lockPath, runId });
  try {
    return await _runCalibrateUnderLock(out, options);
  } finally {
    await ownedLock.release();
  }
}

export {
  assertExpectedLoadedModel,
  assertExpectedModelPrecheck,
  observeInstalledModelMetadata,
  observeLoadedModelMetadata,
  runLiveL2Controls,
  verifyObserveLogLocalRoutes,
} from "./l2Controls.ts";
export type {
  AssertExpectedLoadedModelOptions,
  InstalledModelMetadata,
  LoadedModelMetadata,
  RunLiveL2ControlsOptions,
} from "./l2Controls.ts";

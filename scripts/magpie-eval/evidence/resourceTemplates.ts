import { z } from "zod";
import { buildArmArgv, EVAL_NODE_PATH } from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import { COMMON_EVAL_FLAGS } from "../baseline/baseline.ts";
import { SCHEDULE_MODEL } from "../schedule/schedule.ts";
import {
  ALLOWED_EXTENSION_PATHS,
  BRANDING_EXT_PATH,
  CALIBRATION_LABELS,
  CALIBRATION_PROBE_LABELS,
  CONTAINER_PATH_SCHEMA,
  LEGACY_SYSTEM_MD_PATH,
  LEGACY_THEME_PATH,
  LOOP_ABORT_EXT_PATH,
  MODEL_LOCK_EXT_PATH,
  PINNED_PI_BIN_PATH,
  READ_DIR_EXT_PATH,
  SESSION_DIR_PATH,
} from "./baseSchemas.ts";

const ARGV_FLAG_SCHEMA = z.enum([
  "--extension",
  "--append-system-prompt",
  "--theme",
  "--use-theme",
  "--offline",
  "--no-approve",
  "--no-skills",
  "--no-extensions",
  "--no-mcp",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
  "--model",
  "--models",
  "--session-dir",
  "--mode",
  "--print",
  "json",
  "magpie-legacy",
  "bare-pi",
  SCHEDULE_MODEL,
]);

/** Allowlisted argv token schema for `wrapperArgv` and `childArgv`. */
export const ARGV_TOKEN_SCHEMA = z.union([
  ARGV_FLAG_SCHEMA,
  CONTAINER_PATH_SCHEMA,
]);

/** Schema for valid `Resource.calibrationLabel` values. */
export const CALIBRATION_LABEL_SCHEMA = z.enum(CALIBRATION_LABELS);

/** Valid incremental calibration probe label (`bare` through `addendum`). */
export type CalibrationProbeLabel = (typeof CALIBRATION_PROBE_LABELS)[number];

/** Valid `Resource.calibrationLabel` union. */
export type CalibrationLabel = z.infer<typeof CALIBRATION_LABEL_SCHEMA>;

/** Allowlisted argv token string type for `wrapperArgv` and `childArgv`. */
export type ArgvToken = z.infer<typeof ARGV_TOKEN_SCHEMA>;

type ExtensionPath = (typeof ALLOWED_EXTENSION_PATHS)[number];

/** Expected `(kind, path)` entry for one ordered calibration resource. */
export type OrderedResourceTemplate =
  | { kind: "extension"; path: ExtensionPath }
  | { kind: "system-prompt"; path: typeof LEGACY_SYSTEM_MD_PATH }
  | { kind: "theme"; path: typeof LEGACY_THEME_PATH };

type ProbeMembership = {
  extensions: readonly ExtensionPath[];
  hasAddendum: boolean;
  hasTheme: boolean;
};

const PROBE_MEMBERSHIP: Readonly<
  Record<CalibrationProbeLabel, ProbeMembership>
> = {
  bare: { extensions: [], hasAddendum: false, hasTheme: false },
  branding: {
    extensions: [BRANDING_EXT_PATH],
    hasAddendum: false,
    hasTheme: false,
  },
  theme: {
    extensions: [BRANDING_EXT_PATH],
    hasAddendum: false,
    hasTheme: true,
  },
  "model-lock": {
    extensions: [BRANDING_EXT_PATH, MODEL_LOCK_EXT_PATH],
    hasAddendum: false,
    hasTheme: true,
  },
  "dir-guard": {
    extensions: [BRANDING_EXT_PATH, MODEL_LOCK_EXT_PATH, READ_DIR_EXT_PATH],
    hasAddendum: false,
    hasTheme: true,
  },
  "loop-guard": {
    extensions: [
      BRANDING_EXT_PATH,
      MODEL_LOCK_EXT_PATH,
      READ_DIR_EXT_PATH,
      LOOP_ABORT_EXT_PATH,
    ],
    hasAddendum: false,
    hasTheme: true,
  },
  vcc: {
    extensions: ALLOWED_EXTENSION_PATHS,
    hasAddendum: false,
    hasTheme: true,
  },
  addendum: {
    extensions: ALLOWED_EXTENSION_PATHS,
    hasAddendum: true,
    hasTheme: true,
  },
};

/**
 * Returns the exact canonical ordered child argv for a calibration probe label
 * (or final arm launch), keeping `--theme`/`--use-theme` after the addendum.
 *
 * @param label Incremental calibration probe label.
 * @returns Exact ordered array of allowlisted argv tokens.
 */
export function buildCalibrationChildArgv(
  label: CalibrationProbeLabel,
): ArgvToken[] {
  const member = PROBE_MEMBERSHIP[label];
  const extFlags: ArgvToken[] = member.extensions.flatMap((extPath) => {
    return ["--extension", extPath] as const;
  });
  const addendumFlags: ArgvToken[] = member.hasAddendum
    ? ["--append-system-prompt", LEGACY_SYSTEM_MD_PATH]
    : [];
  const themeFlags: ArgvToken[] = member.hasTheme
    ? ["--theme", LEGACY_THEME_PATH, "--use-theme", "magpie-legacy"]
    : [];
  return [
    EVAL_NODE_PATH,
    PINNED_PI_BIN_PATH,
    ...extFlags,
    ...addendumFlags,
    ...themeFlags,
    ...COMMON_EVAL_FLAGS,
    "--model",
    SCHEDULE_MODEL,
    "--models",
    SCHEDULE_MODEL,
    "--session-dir",
    SESSION_DIR_PATH,
    "--mode",
    "json",
    "--print",
  ];
}

/**
 * Returns the exact expected ordered `(kind, path)` resources for `label`.
 *
 * @param label Incremental calibration probe label.
 * @returns Ordered template entries matching `childArgv` order.
 */
export function getExpectedOrderedResources(
  label: CalibrationProbeLabel,
): OrderedResourceTemplate[] {
  const member = PROBE_MEMBERSHIP[label];
  return [
    ...member.extensions.map((path) => {
      return { kind: "extension" as const, path };
    }),
    member.hasAddendum
      ? { kind: "system-prompt" as const, path: LEGACY_SYSTEM_MD_PATH }
      : undefined,
    member.hasTheme
      ? { kind: "theme" as const, path: LEGACY_THEME_PATH }
      : undefined,
  ].filter((item): item is OrderedResourceTemplate => {
    return item !== undefined;
  });
}

/**
 * Maps `calibrationLabel` and `arm` to the effective probe template label.
 *
 * @param arm Target evaluation arm.
 * @param calibrationLabel Recorded calibration label.
 * @returns Effective probe template label.
 */
export function getEffectiveProbeLabel(
  arm: Arm,
  calibrationLabel: CalibrationLabel,
): CalibrationProbeLabel {
  if (calibrationLabel !== "arm-final") {
    return calibrationLabel;
  }
  return arm === "bare-pi" ? "bare" : "addendum";
}

/**
 * Returns the exact allowlisted `wrapperArgv` templates for an arm and
 * calibration label (wrapper launch and/or direct calibration probe argv).
 *
 * @param options Target arm and calibration label.
 * @returns List of permitted exact `wrapperArgv` arrays.
 */
export function buildAllowedWrapperArgv(
  options: Readonly<{ arm: Arm; calibrationLabel: CalibrationLabel }>,
): ArgvToken[][] {
  const { arm, calibrationLabel } = options;
  if (calibrationLabel === "arm-final") {
    return [buildArmArgv(arm) as ArgvToken[]];
  }
  const direct = buildCalibrationChildArgv(calibrationLabel);
  if (arm === "bare-pi" && calibrationLabel === "bare") {
    return [buildArmArgv("bare-pi") as ArgvToken[], direct];
  }
  if (arm === "magpie-legacy" && calibrationLabel === "addendum") {
    return [buildArmArgv("magpie-legacy") as ArgvToken[], direct];
  }
  return [direct];
}

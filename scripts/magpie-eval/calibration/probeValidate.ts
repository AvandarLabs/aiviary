import type { Arm } from "../barePi/barePi.ts";
import {
  assertWire,
  canonicalizeJson,
  OMITTED_REQUEST_FIELDS,
  sha256Hex,
} from "../baseline/baseline.ts";
import { CALIBRATION_PROBE_LABELS } from "../evidence/schemas.ts";
import type { CalibrationProbeLabel } from "../evidence/schemas.ts";
import { measureInitial } from "../meter/meter.ts";
import type { InitialInput } from "../meter/meter.ts";
import { parseStrictUniqueJson } from "../relay/relay.ts";
import {
  CALIBRATION_NEUTRAL_BYTES,
  CHAT_PROMPT_REQUEST_SCHEMA,
  CHAT_TEXT_PART_SCHEMA,
  DEFAULT_REPO_ROOT,
} from "./calibrationTypes.ts";
import type {
  CalibrationProbeObservation,
  CalibrationStepSpec,
  ReconcileCalibrationOptions,
} from "./calibrationTypes.ts";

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

type ValidateProbeParams = {
  observation: Readonly<CalibrationProbeObservation>;
  expectedLabel: CalibrationProbeLabel | "unmodified-legacy";
  expectedPromptSha256: string;
  arm: Arm;
  assertGoldenArm?: Arm;
  root: string;
};

/** Measured wire initial input and token count for one calibration step. */
export type MeasuredProbeStep = {
  stepSpec: CalibrationStepSpec;
  initial: InitialInput;
  tokens: number;
};

/** Verifies the first user prompt bytes match `expectedSha256`. */
export function assertNeutralPromptSha256(
  body: Uint8Array,
  expectedSha256: string,
  label: string,
): void {
  const parsed = CHAT_PROMPT_REQUEST_SCHEMA.parse(parseStrictUniqueJson(body));
  const content = parsed.messages?.[1]?.content;
  let text: string;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => {
        const checked = CHAT_TEXT_PART_SCHEMA.safeParse(part);
        return checked.success ? checked.data.text : "";
      })
      .join("");
  } else {
    throw new Error(`Probe ${label} has unreadable neutral user prompt.`);
  }
  if (sha256Hex(text) !== expectedSha256) {
    throw new Error(`Probe ${label} neutral prompt SHA-256 drifted.`);
  }
}

/** Enforces probe-specific tool list and addendum presence for steps 1-6. */
export function assertIntermediateProbeShape(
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
  const actualTools = initial.toolFingerprints.map((tool) => {
    return tool.name;
  });
  const hasAddendum =
    initial.resourceByteCounts.addendumBytes > 0 ||
    initial.sectionFingerprints.some((section) => {
      return section.name === "addendum";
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

/** Checks neutral task bytes, omitted request fields, and golden shape. */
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
  assertIntermediateProbeShape(expectedLabel, initial);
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

/** Validates one probe observation's wire request, prompt hash, and tokens. */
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
  assertNeutralPromptSha256(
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

/** Returns the sealed wire-golden arm for step 0 and step 7. */
function _goldenArmForStep(label: CalibrationProbeLabel): Arm | undefined {
  if (label === "bare") {
    return "bare-pi";
  }
  if (label === "addendum") {
    return "magpie-legacy";
  }
  return undefined;
}

/** Validates all 8 ordered step probes plus unmodified legacy equivalence. */
export function measureAllCalibrationSteps(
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

import { RESOURCE_SCHEMA } from "../evidence/schemas.ts";
import type { CalibrationProbeLabel, Resource } from "../evidence/schemas.ts";
import type { InitialInput } from "../meter/meter.ts";
import type {
  CalibrationInteraction,
  CalibrationManifest,
  CalibrationStepSpec,
  ReconcileCalibrationOptions,
  ReconciledCalibration,
} from "./calibrationTypes.ts";
import {
  buildControlledEnv,
  getCalibrationIdFromResources,
  getConfigIdFromCalibrationStep,
} from "./manifestLoad.ts";
import { measureAllCalibrationSteps } from "./probeValidate.ts";
import type { MeasuredProbeStep } from "./probeValidate.ts";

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

type DetectInteractionParams = {
  step: number;
  label: CalibrationProbeLabel;
  previousInitial: Readonly<InitialInput>;
  currentInitial: Readonly<InitialInput>;
  byteDelta: number;
  tokenDelta: number;
};

type BuildStepResourceParams = {
  stepSpec: Readonly<CalibrationStepSpec>;
  manifest: Readonly<CalibrationManifest>;
  initial: Readonly<InitialInput>;
  tokens: number;
  byteDelta: number;
  tokenDelta: number;
};

/** Detects order-dependent tokenizer or section interactions between steps. */
function _detectStepInteractions(
  options: Readonly<DetectInteractionParams>,
): CalibrationInteraction[] {
  const {
    step,
    label,
    previousInitial,
    currentInitial,
    byteDelta,
    tokenDelta,
  } = options;
  const tokenInteraction: CalibrationInteraction | undefined =
    tokenDelta < 0
      ? { step, label, kind: "negative_token_delta", byteDelta, tokenDelta }
      : byteDelta === 0 && tokenDelta !== 0
        ? { step, label, kind: "zero_byte_token_shift", byteDelta, tokenDelta }
        : undefined;
  const previousTools = previousInitial.sectionFingerprints.find((section) => {
    return section.name === "tools";
  });
  const currentTools = currentInitial.sectionFingerprints.find((section) => {
    return section.name === "tools";
  });
  const hasToolsSectionChange =
    previousTools !== undefined &&
    currentTools !== undefined &&
    previousTools.sha256 !== currentTools.sha256 &&
    previousInitial.toolFingerprints.length !==
      currentInitial.toolFingerprints.length;
  const sectionInteraction: CalibrationInteraction | undefined =
    hasToolsSectionChange
      ? { step, label, kind: "section_interaction", byteDelta, tokenDelta }
      : undefined;
  return [tokenInteraction, sectionInteraction].filter(
    (interaction): interaction is CalibrationInteraction => {
      return interaction !== undefined;
    },
  );
}

/** Assembles one strict `RESOURCE_SCHEMA`-validated record for a step. */
function _buildStepResourceRecord(
  options: Readonly<BuildStepResourceParams>,
): Resource {
  const { stepSpec, manifest, initial, tokens, byteDelta, tokenDelta } =
    options;
  return RESOURCE_SCHEMA.parse({
    schemaVersion: 1,
    arm: stepSpec.arm,
    configId: getConfigIdFromCalibrationStep(stepSpec, manifest),
    wrapperArgv: stepSpec.wrapperArgv,
    childArgv: stepSpec.childArgv,
    controlledEnv: buildControlledEnv(stepSpec, manifest),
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

/** Builds signed deltas, interactions, and resource for one measured step. */
function _buildSignedStepEntry(
  entry: Readonly<MeasuredProbeStep>,
  previousEntry: Readonly<MeasuredProbeStep>,
  index: number,
  manifest: Readonly<CalibrationManifest>,
): {
  byteDelta: number;
  tokenDelta: number;
  stepInteractions: CalibrationInteraction[];
  resource: Resource;
} {
  const byteDelta =
    index === 0
      ? 0
      : entry.initial.resourceByteCounts.totalBytes -
        previousEntry.initial.resourceByteCounts.totalBytes;
  const tokenDelta = index === 0 ? 0 : entry.tokens - previousEntry.tokens;
  const stepInteractions =
    index === 0
      ? []
      : _detectStepInteractions({
          step: entry.stepSpec.step,
          label: entry.stepSpec.label,
          previousInitial: previousEntry.initial,
          currentInitial: entry.initial,
          byteDelta,
          tokenDelta,
        });
  const resource = _buildStepResourceRecord({
    stepSpec: entry.stepSpec,
    manifest,
    initial: entry.initial,
    tokens: entry.tokens,
    byteDelta,
    tokenDelta,
  });
  return { byteDelta, tokenDelta, stepInteractions, resource };
}

/** Computes signed deltas, interactions, and validated `Resource[]`. */
function _collectSignedStepSeries(
  measured: readonly MeasuredProbeStep[],
  manifest: Readonly<CalibrationManifest>,
): {
  resources: Resource[];
  tokenDeltas: number[];
  byteDeltas: number[];
  interactions: CalibrationInteraction[];
} {
  const stepEntries = measured.map((entry, index) => {
    const previousEntry = index === 0 ? entry : measured[index - 1]!;
    return _buildSignedStepEntry(entry, previousEntry, index, manifest);
  });
  return {
    resources: stepEntries.map((item) => {
      return item.resource;
    }),
    tokenDeltas: stepEntries.slice(1).map((item) => {
      return item.tokenDelta;
    }),
    byteDeltas: stepEntries.slice(1).map((item) => {
      return item.byteDelta;
    }),
    interactions: stepEntries.flatMap((item) => {
      return item.stepInteractions;
    }),
  };
}

/**
 * Reconciles all 8 incremental calibration steps against `manifest`, sealed
 * wire goldens, and a separate unmodified `magpie-legacy` probe, returning
 * strict `Resource` records, signed marginals, and detected interactions.
 *
 * @param options Manifest, 8 step observations, unmodified B, and root.
 * @returns Reconciled `Resource[]`, signed deltas, sums, and `calibrationId`.
 */
export function reconcileCalibrationSeries(
  options: Readonly<ReconcileCalibrationOptions>,
): ReconciledCalibration {
  const measured = measureAllCalibrationSteps(options);
  const { resources, tokenDeltas, byteDeltas, interactions } =
    _collectSignedStepSeries(measured, options.manifest);
  const tokenDeltaSum = tokenDeltas.reduce((accumulator, value) => {
    return accumulator + value;
  }, 0);
  const byteDeltaSum = byteDeltas.reduce((accumulator, value) => {
    return accumulator + value;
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
    calibrationId: getCalibrationIdFromResources(resources),
  };
}

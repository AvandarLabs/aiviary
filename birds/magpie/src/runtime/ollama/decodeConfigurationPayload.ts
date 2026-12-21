import { z } from "zod";
import {
  hasRemoteIndicator,
  MAGPIE_MODEL,
  MAGPIE_PRESCRIBED_BUILD,
} from "../../model/prescription/prescription.ts";
import {
  buildMetadataFailure,
  parseEnvelopeRecord,
  POSITIVE_SAFE_INT_SCHEMA,
  RECORD_SCHEMA,
  validateOptionalIdentity,
  validateReportedRunner,
} from "./metadataValidationHelpers.ts";
import type {
  ConfigurationObservation,
  OllamaFailureResult,
  OllamaResult,
} from "./ollamaMetadata.types.ts";

const NUM_CTX_LINE_PATTERN = new RegExp(
  `^\\s*num_ctx\\s+${MAGPIE_MODEL.contextWindow}\\s*$`,
);
const SHOW_DETAILS_SCHEMA = z.looseObject({
  family: z.literal(MAGPIE_PRESCRIBED_BUILD.architecture),
  quantization_level: z.literal(MAGPIE_PRESCRIBED_BUILD.quantizationLevel),
  runner: z.literal(MAGPIE_PRESCRIBED_BUILD.runner),
});
const SHOW_THINKING_SCHEMA = z.looseObject({
  default: z.literal(MAGPIE_MODEL.thinking),
});
const SHOW_PAYLOAD_SCHEMA = z.looseObject({
  model_info: RECORD_SCHEMA,
  details: SHOW_DETAILS_SCHEMA,
  capabilities: z.array(z.string()),
  thinking: SHOW_THINKING_SCHEMA,
  parameters: z.string(),
});

/** Checks that `parameters` has exactly one valid `num_ctx 131072` line. */
function _hasExactNumCtxParameter(parameters: string): boolean {
  const numCtxLines = parameters.split(/\r?\n/).filter((line) => {
    const firstToken = line.trim().split(/\s+/)[0];
    return firstToken?.toLowerCase() === "num_ctx";
  });
  if (numCtxLines.length !== 1) {
    return false;
  }
  const onlyLine = numCtxLines[0];
  return onlyLine !== undefined && NUM_CTX_LINE_PATTERN.test(onlyLine);
}

/** Validates `model_info` fields inside a `POST /api/show` payload. */
function _validateShowModelInfo(
  modelInfo: Readonly<Record<string, unknown>>,
): OllamaFailureResult | undefined {
  const operation = "POST /api/show";
  if (
    modelInfo["general.architecture"] !== MAGPIE_PRESCRIBED_BUILD.architecture
  ) {
    return buildMetadataFailure({
      operation,
      field: 'model_info["general.architecture"]',
      detail: `expected ${MAGPIE_PRESCRIBED_BUILD.architecture}.`,
    });
  }
  const ceiling = modelInfo["inkling2_loop.context_length"];
  if (
    ceiling !== undefined &&
    !POSITIVE_SAFE_INT_SCHEMA.safeParse(ceiling).success
  ) {
    return buildMetadataFailure({
      operation,
      field: 'model_info["inkling2_loop.context_length"]',
      detail: "expected a positive safe integer.",
    });
  }
  return undefined;
}

/** Validates capabilities, architecture, and `num_ctx` on show metadata. */
function _validateShowSemantics(
  parsedData: Readonly<z.infer<typeof SHOW_PAYLOAD_SCHEMA>>,
): OllamaResult<ConfigurationObservation> {
  const operation = "POST /api/show";
  const modelInfoError = _validateShowModelInfo(parsedData.model_info);
  if (modelInfoError !== undefined) {
    return modelInfoError;
  }
  const hasCapabilities = MAGPIE_PRESCRIBED_BUILD.requiredCapabilities.every(
    (capability) => {
      return parsedData.capabilities.includes(capability);
    },
  );
  if (!hasCapabilities) {
    return buildMetadataFailure({
      operation,
      field: "capabilities",
      detail: "expected completion, tools, and thinking capabilities.",
    });
  }
  if (!_hasExactNumCtxParameter(parsedData.parameters)) {
    return buildMetadataFailure({
      operation,
      field: "parameters",
      detail: `expected a single \`num_ctx ${MAGPIE_MODEL.contextWindow}\` directive.`,
    });
  }
  return {
    ok: true,
    value: {
      architecture: MAGPIE_PRESCRIBED_BUILD.architecture,
      family: parsedData.details.family,
      quantizationLevel: parsedData.details.quantization_level,
      runner: parsedData.details.runner,
      capabilities: [...parsedData.capabilities],
      thinkingDefault: parsedData.thinking.default,
      configuredContextLength: MAGPIE_MODEL.contextWindow,
    },
  };
}

/** Validates a `POST /api/show` payload against Magpie's prescribed build. */
export function decodeConfigurationPayload(
  payload: unknown,
): OllamaResult<ConfigurationObservation> {
  const operation = "POST /api/show";
  const envelope = parseEnvelopeRecord({ payload, operation });
  if (!envelope.ok) {
    return envelope;
  }
  if (hasRemoteIndicator(envelope.value)) {
    return buildMetadataFailure({
      operation,
      field: "remote",
      detail: "prescribed model must not expose remote indicators.",
    });
  }
  const identityError = validateOptionalIdentity({
    record: envelope.value,
    operation,
  });
  if (identityError !== undefined) {
    return identityError;
  }
  const runnerResult = validateReportedRunner({
    record: envelope.value,
    operation,
  });
  if (!runnerResult.ok) {
    return runnerResult;
  }
  const parsed = SHOW_PAYLOAD_SCHEMA.safeParse(envelope.value);
  if (!parsed.success) {
    return buildMetadataFailure({
      operation,
      field: "show metadata",
      detail:
        "missing or incompatible details, capabilities, thinking, or parameters.",
      cause: parsed.error,
    });
  }
  return _validateShowSemantics(parsed.data);
}

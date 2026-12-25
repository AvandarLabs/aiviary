import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";

/** Global symbol storing the child process's single Magpie session owner. */
export const MAGPIE_RUNTIME_OWNER_SYMBOL = Symbol.for(
  "avandar.magpie.runtime.v1",
);

/** Global symbol storing the per-owner planning or build mode pin map. */
export const MAGPIE_PLAN_PIN_SYMBOL = Symbol.for(
  "avandar.magpie.planningLaunchPin.v1",
);

/** Symbol tagging a `SessionManager` constructor with Magpie's gate record. */
export const SESSION_MANAGER_GATE_SYMBOL = Symbol.for(
  "avandar.magpie.sessionManagerGate.v1",
);

/** Static `SessionManager` methods gated while detached. */
export const SESSION_MANAGER_STATIC_METHODS = [
  "open",
  "create",
  "continueRecent",
  "forkFrom",
  "inMemory",
  "list",
  "listAll",
] as const;

/** Prototype `SessionManager` methods gated while detached. */
export const SESSION_MANAGER_PROTO_METHODS = [
  "setSessionFile",
  "getSessionDir",
  "getCustomSessionDir",
  "newSession",
  "createBranchedSession",
] as const;

/** Non-retryable replacement error message for blocked assistant responses. */
export const BLOCKED_ASSISTANT_ERROR_MESSAGE =
  "Magpie blocked this unreliable response. Relaunch after correction." as const;

/** Diagnostic message when Magpie cannot restore its locked local model. */
export const UNAVAILABLE_MODEL_MESSAGE =
  `Magpie could not restore ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}.` as const;

/** Remediation copy for model-lock failures. */
export const MODEL_LOCK_FIX =
  `Verify ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} at ${MAGPIE_MODEL.baseUrl} with \`ollama ps\`, then relaunch Magpie.` as const;

/** Notification copy when switching to an unconfined session is blocked. */
export const UNCONFINED_SWITCH_MESSAGE =
  "Magpie blocked switching to an unconfined session." as const;

/** Diagnostic message when extension rebind fails after session replacement. */
export const REPLACEMENT_FAILED_MESSAGE =
  `Magpie blocked provider chat for ${MAGPIE_MODEL.id} because runtime enforcement failed to rebind after session replacement.` as const;

/** Remediation copy after a failed session replacement rebind. */
export const REPLACEMENT_FAILED_FIX =
  "Relaunch Magpie to restore verified local model enforcement." as const;

/** Diagnostic message for contradictory server-reported wire model names. */
export const WIRE_MODEL_MISMATCH_MESSAGE =
  `Magpie blocked a provider response whose reported wire model did not match ${MAGPIE_MODEL.id}. Any already streamed text is unreliable.` as const;

/** Remediation copy for wire-model mismatch blocks. */
export const WIRE_MODEL_MISMATCH_FIX =
  `Verify local Ollama tags and active resident with \`ollama list\` and \`ollama ps\`, discard any streamed output, and relaunch Magpie.` as const;

/** Remediation copy for ambiguous turn-correlation blocks. */
export const CORRELATION_AMBIGUOUS_FIX =
  `Check local Ollama status with \`ollama ps\` and \`ollama show ${MAGPIE_MODEL.id}\`, discard any streamed output, and relaunch Magpie.` as const;

/** Diagnostic message when a one-shot run stops at the output token limit. */
export const OUTPUT_TRUNCATION_MESSAGE =
  "Magpie stopped with an incomplete response because the model reached its output token limit." as const;

/** Remediation copy when a one-shot run stops at the output token limit. */
export const OUTPUT_TRUNCATION_FIX =
  "Ask Magpie to continue or narrow the request so the response fits within the output token limit." as const;

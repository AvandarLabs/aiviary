import type { BirdModelReadiness } from "@avandar/aiviary-core";
import type {
  MAGPIE_MODEL,
  MAGPIE_PRESCRIBED_BUILD,
  SelectedTarget,
} from "../../model/prescription/prescription.ts";

/** Actionable Ollama failure compatible with `BirdModelReadiness`. */
export type OllamaFailure = Extract<BirdModelReadiness, { available: false }>;

/** Discriminated result of a validated Ollama observation or operation. */
export type OllamaResult<TValue> =
  | { ok: true; value: TValue }
  | { ok: false; failure: OllamaFailure; cause?: unknown };

/** Narrow failed `OllamaResult` returned by metadata and HTTP validators. */
export type OllamaFailureResult = {
  ok: false;
  failure: OllamaFailure;
  cause?: unknown;
};

/** Options for building a sanitized metadata validation failure. */
export type MetadataFailureOptions = {
  operation: string;
  field: string;
  detail: string;
  cause?: unknown;
};

/** Result of selecting Magpie's prescribed model from a `{ models }` list. */
export type ModelListSelection =
  | { status: "matched"; target: SelectedTarget<unknown>; others: unknown[] }
  | { status: "absent"; others: unknown[] };

/** Validated `GET /api/tags` observation for Magpie's prescribed model. */
export type InstalledObservation = {
  name: string;
  digest: string;
  installedBytes: number;
};

/** Validated `POST /api/show` configuration observation. */
export type ConfigurationObservation = {
  architecture: typeof MAGPIE_PRESCRIBED_BUILD.architecture;
  family: typeof MAGPIE_PRESCRIBED_BUILD.architecture;
  quantizationLevel: typeof MAGPIE_PRESCRIBED_BUILD.quantizationLevel;
  runner: typeof MAGPIE_PRESCRIBED_BUILD.runner;
  capabilities: string[];
  thinkingDefault: typeof MAGPIE_MODEL.thinking;
  configuredContextLength: typeof MAGPIE_MODEL.contextWindow;
};

/** Stable identity of a non-target resident model in `GET /api/ps`. */
export type ForeignResidentIdentity = {
  name: string;
  digest: string | undefined;
};

/** Validated resident target row from `GET /api/ps`. */
export type ResidentTargetObservation = {
  name: string;
  digest: string;
  size: number;
  sizeVram: number;
  contextLength: number;
  expiresAtMs: number;
  isIndefiniteLease: boolean;
  runner?: string;
};

/** Validated `GET /api/ps` observation. */
export type ResidentsObservation = {
  target: ResidentTargetObservation | undefined;
  foreignCount: number;
  foreignIdentities: ForeignResidentIdentity[];
};

/** Validated `POST /api/generate` completed load observation. */
export type AcquireObservation = {
  model: string;
  done: true;
  doneReason: "load";
};

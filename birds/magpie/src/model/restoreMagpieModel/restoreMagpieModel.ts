import { MAGPIE_MODEL } from "../prescription/prescription.ts";

/** Subset of pi's model shape checked against Magpie's prescribed contract. */
export type LockedModelCandidate = {
  provider: string;
  id: string;
  api?: string;
  baseUrl?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: readonly string[];
  compat?: unknown;
};

/** Inputs for restoring and verifying Magpie's prescribed locked model. */
export type RestoreMagpieModelOptions<TModel extends LockedModelCandidate> = {
  currentModel: Readonly<LockedModelCandidate> | undefined;
  availableModels: ReadonlyArray<Readonly<{ model: TModel }>>;
  setModel: (model: TModel) => Promise<boolean>;
  getCurrentModel: () => Readonly<LockedModelCandidate> | undefined;
};

/** Returns true when `input` matches Magpie's text-only input contract. */
function _hasPrescribedInput(input: readonly string[] | undefined): boolean {
  return (
    Array.isArray(input) &&
    input.length === 1 &&
    input[0] === MAGPIE_MODEL.input
  );
}

/** Returns true when `compat` matches Magpie's pinned `max_tokens` contract. */
function _hasPrescribedCompat(compat: unknown): boolean {
  if (typeof compat !== "object" || compat === null || Array.isArray(compat)) {
    return false;
  }
  const record = compat as Record<string, unknown>;
  if (record["maxTokensField"] !== MAGPIE_MODEL.maxTokensField) {
    return false;
  }
  return Object.entries(record).every(([key, value]) => {
    return value === undefined || key === "maxTokensField";
  });
}

/**
 * Returns true when `model` matches Magpie's exact prescribed provider, ID,
 * API, local loopback endpoint, context/output limits, text input, and compat
 * contract.
 */
export function isLockedModel(
  model: Readonly<LockedModelCandidate> | undefined,
): boolean {
  if (model === undefined) {
    return false;
  }
  return (
    model.provider === MAGPIE_MODEL.provider &&
    model.id === MAGPIE_MODEL.id &&
    model.api === MAGPIE_MODEL.api &&
    model.baseUrl === MAGPIE_MODEL.baseUrl &&
    model.contextWindow === MAGPIE_MODEL.contextWindow &&
    model.maxTokens === MAGPIE_MODEL.maxTokens &&
    _hasPrescribedInput(model.input) &&
    _hasPrescribedCompat(model.compat)
  );
}

/** Reads the active model safely, failing closed if the getter throws. */
function _tryReadCurrentModel(
  getCurrentModel: () => Readonly<LockedModelCandidate> | undefined,
): Readonly<LockedModelCandidate> | undefined {
  try {
    return getCurrentModel();
  } catch {
    return undefined;
  }
}

/** Invokes `setModel`, translating rejected promises into `false`. */
async function _trySetModel<TModel extends LockedModelCandidate>(
  options: Readonly<{
    setModel: (model: TModel) => Promise<boolean>;
    candidate: TModel;
  }>,
): Promise<boolean> {
  try {
    return (await options.setModel(options.candidate)) === true;
  } catch {
    return false;
  }
}

/**
 * Restores Magpie's fixed model when `magpieModelLock` observes a drift or
 * startup mismatch, re-reading the active model after `setModel` completes.
 *
 * @param options The observed model, scoped models, setter, and active getter.
 * @returns Whether the model was already locked, restored, or unavailable.
 */
export async function restoreMagpieModel<TModel extends LockedModelCandidate>(
  options: Readonly<RestoreMagpieModelOptions<TModel>>,
): Promise<"locked" | "restored" | "unavailable"> {
  const { currentModel, availableModels, setModel, getCurrentModel } = options;
  if (
    isLockedModel(currentModel) &&
    isLockedModel(_tryReadCurrentModel(getCurrentModel))
  ) {
    return "locked";
  }

  const lockedModel = availableModels.find(({ model }) => {
    return isLockedModel(model);
  })?.model;
  if (lockedModel === undefined) {
    return "unavailable";
  }

  const accepted = await _trySetModel({ setModel, candidate: lockedModel });
  if (!accepted) {
    return "unavailable";
  }

  return isLockedModel(_tryReadCurrentModel(getCurrentModel))
    ? "restored"
    : "unavailable";
}

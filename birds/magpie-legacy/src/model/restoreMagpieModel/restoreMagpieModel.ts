import { MAGPIE_MODEL } from "../MagpieModelHelpers/MagpieModelHelpers.ts";

type ModelIdentity = { provider: string; id: string };

/**
 * Restores Magpie's fixed model when `magpieModelLock` receives a selection
 * change, returning whether it was locked, restored, or unavailable.
 *
 * @param options The selected model, selectable models, and pi's setter.
 * @returns Whether the model was already locked, restored, or unavailable.
 */
export async function restoreMagpieModel<TModel extends ModelIdentity>(
  options: Readonly<{
    currentModel: Readonly<ModelIdentity>;
    availableModels: ReadonlyArray<Readonly<{ model: TModel }>>;
    setModel: (model: TModel) => Promise<boolean>;
  }>,
): Promise<"locked" | "restored" | "unavailable"> {
  const { currentModel, availableModels, setModel } = options;
  if (
    currentModel.provider === MAGPIE_MODEL.provider &&
    currentModel.id === MAGPIE_MODEL.id
  ) {
    return "locked";
  }

  const lockedModel = availableModels.find(({ model }) => {
    return (
      model.provider === MAGPIE_MODEL.provider && model.id === MAGPIE_MODEL.id
    );
  })?.model;
  if (lockedModel === undefined) {
    return "unavailable";
  }
  return (await setModel(lockedModel)) ? "restored" : "unavailable";
}

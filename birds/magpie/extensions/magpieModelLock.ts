import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MAGPIE_MODEL } from "../src/model/MagpieModelHelpers/MagpieModelHelpers.ts";
import { restoreMagpieModel } from "../src/model/restoreMagpieModel/restoreMagpieModel.ts";

/** Called by pi to keep Magpie on its fixed local model. */
export default function magpieModelLock(pi: ExtensionAPI): void {
  let isRestoringModel = false;
  pi.on("model_select", async (event, ctx) => {
    if (isRestoringModel) {
      return;
    }

    isRestoringModel = true;
    try {
      const result = await restoreMagpieModel({
        currentModel: event.model,
        availableModels: ctx.scopedModels,
        setModel: (model) => {
          return pi.setModel(model);
        },
      });
      if (result === "unavailable") {
        ctx.ui.notify(
          `Magpie could not restore ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}.`,
          "error",
        );
      }
    } finally {
      isRestoringModel = false;
    }
  });
}

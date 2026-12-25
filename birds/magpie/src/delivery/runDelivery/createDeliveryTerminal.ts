import { selectOptionWithAbort } from "../../planning/runPlanning/runPlanningTerminalHelpers.ts";
import type { DeliveryTerminal } from "./runDelivery.types.ts";

/** Creates the menus of a build on the real terminal. */
export function createDeliveryTerminal(): DeliveryTerminal {
  return {
    select: async ({ question, options, signal }) => {
      try {
        return await selectOptionWithAbort({
          title: question,
          labels: options,
          signal,
        });
      } catch (error: unknown) {
        if (signal.aborted) {
          return undefined;
        }
        throw error;
      }
    },
  };
}

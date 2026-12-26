import { Output } from "@avandar/aiviary-core";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { DeliveryContext } from "../runStep/runStep.types.ts";
import type { ApprovedPlan } from "../store/planPinHelpers/planPinHelpers.ts";
import {
  updateBuild,
  type SavedBuild,
} from "../store/storeHelpers/storeHelpers.ts";
import { createAskConsent } from "./createAskConsent/createAskConsent.ts";
import type { RunDeliveryOptions } from "./runDelivery.types.ts";

type CreateDeliveryContextOptions = {
  runOptions: Readonly<RunDeliveryOptions>;
  scope: WorkspaceScope;
  plan: ApprovedPlan;
  build: SavedBuild;
  isInteractive: boolean;
};

/** Prints one line of progress. A lost terminal must not break a step. */
function _report(line: string): void {
  try {
    Output.progress(line);
  } catch {
    // Every fact in this line is also in the build's record.
  }
}

/** Creates what every stage of one build works with. */
export function createDeliveryContext(
  options: Readonly<CreateDeliveryContextOptions>,
): DeliveryContext {
  const { runOptions, scope, plan, isInteractive } = options;
  let { build } = options;
  return {
    scope,
    entry: runOptions.entry,
    env: runOptions.env ?? process.env,
    signal: runOptions.signal ?? new AbortController().signal,
    plan,
    getBuild: () => {
      return build;
    },
    save: async (update) => {
      build = await updateBuild({
        scope,
        expectedBuild: build,
        nextRecord: {
          ...update(build.record),
          updatedAt: new Date().toISOString(),
        },
      });
    },
    askConsent: createAskConsent(isInteractive),
    report: _report,
  };
}

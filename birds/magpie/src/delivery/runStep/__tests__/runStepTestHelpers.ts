import type { Check } from "../../../guards/evidence/declarations/declarationsHelpers.ts";
import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import {
  createWorkspaceBuild,
  seedApprovedPlan,
} from "../../__tests__/deliveryTestHelpers.ts";
import type { AskConsent } from "../../conversation/buildConversation.types.ts";
import { readGitPins } from "../../gitState/gitStateHelpers.ts";
import { openApprovedPlan } from "../../store/planPinHelpers.ts";
import { createBuild, updateBuild } from "../../store/storeHelpers.ts";
import type { DeliveryContext } from "../runStep.types.ts";

/** Check that fails until `src/date.ts` holds the fix. */
export const DATES_CHECK: Check = {
  id: "dates",
  command: `node -e 'process.exit(require("node:fs").readFileSync("src/date.ts", "utf8").includes("fixed") ? 0 : 1)'`,
};

/** Creates a saved build in `scope` and the context that its stages share. */
export async function createDeliveryContext(
  options: Readonly<{
    scope: WorkspaceScope;
    entry: string;
    signal?: AbortSignal;
    env?: DeliveryContext["env"];
    askConsent?: AskConsent;
  }>,
): Promise<DeliveryContext> {
  const { scope, entry, signal, env = {}, askConsent } = options;
  const plan = await seedApprovedPlan({ fixture: { scope } });
  const startGit = await readGitPins({ scope });
  let build = await createBuild({
    scope,
    build: createWorkspaceBuild({
      scope,
      overrides: {
        planId: plan.runId,
        ...(startGit === undefined ? {} : { startGit }),
      },
    }),
  });
  return {
    scope,
    entry,
    env,
    signal: signal ?? new AbortController().signal,
    plan: await openApprovedPlan({ scope, planId: plan.runId }),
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
    askConsent:
      askConsent ??
      (async () => {
        return false;
      }),
    report: () => {
      return undefined;
    },
  };
}

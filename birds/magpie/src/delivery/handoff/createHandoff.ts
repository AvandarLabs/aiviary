import type { DeliveryContext } from "../runStep/runStep.types.ts";
import type { SavedHandoff } from "./handoff.types.ts";
import { writeHandoff } from "./handoffStoreHelpers.ts";
import { prepareHandoff } from "./prepareHandoff.ts";

/**
 * Prepares the pull request of a finished build and saves it with its digest.
 *
 * Returns `undefined` if there is nothing to offer. The record then holds the
 * reasons and no digest, so an older pull request cannot be confirmed any more.
 */
export async function createHandoff(
  context: DeliveryContext,
): Promise<SavedHandoff | undefined> {
  const { scope, env, plan } = context;
  const { offer, handoff } = await prepareHandoff({
    scope,
    env,
    draft: plan.draft,
    build: context.getBuild().record,
  });
  const savedHandoff =
    handoff === undefined ? undefined : await writeHandoff({ scope, handoff });
  await context.save((record) => {
    return { ...record, offer, handoffSha256: savedHandoff?.sha256 };
  });
  return savedHandoff;
}

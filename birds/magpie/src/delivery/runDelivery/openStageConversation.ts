import type {
  BuildConversation,
  BuildProgress,
} from "../conversation/buildConversation.types.ts";
import { openBuildConversation } from "../conversation/openBuildConversation.ts";
import type { DeliveryContext } from "../runStep/runStep.types.ts";

/** Prints what the child does as one line. Its text is already escaped. */
function _reportProgress(
  options: Readonly<{
    context: DeliveryContext;
    progress: Readonly<BuildProgress>;
  }>,
): void {
  const { context, progress } = options;
  if (progress.kind === "compaction") {
    context.report("  Shortening the conversation...");
    return;
  }
  const { name, target } = progress;
  context.report(`  ${target === undefined ? name : `${name} ${target}`}`);
}

/** Opens a guarded build child that prints its progress. */
export async function openStageConversation(
  context: DeliveryContext,
): Promise<BuildConversation> {
  const { entry, scope, signal, env, askConsent, getBuild } = context;
  return openBuildConversation({
    entry,
    scope,
    buildId: getBuild().record.buildId,
    askConsent,
    onProgress: (progress) => {
      _reportProgress({ context, progress });
    },
    signal,
    env,
  });
}

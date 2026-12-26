import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { readHandoff } from "../handoff/handoffStoreHelpers.ts";
import { readPublication } from "./publicationStoreHelpers.ts";
import { readBranchState } from "./publishGitReadHelpers.ts";
import {
  buildOpenCommand,
  createPublishStop,
  describePublication,
} from "./publishStopHelpers.ts";

/**
 * Refuses to go on with a build whose work is already committed on its branch.
 *
 * Going back to the old branch would take the committed files out of the
 * working folder, and a new pull request could not use the branch again. A
 * publication that only failed to commit is no obstacle.
 */
export async function assertNotPartlyPublished(
  options: Readonly<{ scope: WorkspaceScope; buildId: string }>,
): Promise<void> {
  const { scope, buildId } = options;
  const publication = await readPublication(options);
  if (publication?.commit === undefined || scope.git.status !== "repo") {
    return;
  }
  const { handoff } = await readHandoff(options);
  const { topLevel } = scope.git;
  const { branchHead } = await readBranchState({ topLevel, handoff });
  if (branchHead === undefined || branchHead === handoff.head) {
    return;
  }
  const { handoffSha256 } = publication;
  throw createPublishStop({
    problem: `Build ${buildId} is already partly published. ${describePublication({ publication, handoff, branchHead })}`,
    fix: `Continue with \`${buildOpenCommand({ handoff, handoffSha256 })}\`, or finish it yourself and end the build with --close.`,
  });
}

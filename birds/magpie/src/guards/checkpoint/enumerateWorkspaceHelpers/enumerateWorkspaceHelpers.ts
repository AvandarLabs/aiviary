import { lstat } from "node:fs/promises";
import { discoverGitRoots } from "../../safety/pathsGitHelpers/pathsGitHelpers.ts";
import type { WorkspaceScope } from "../../safety/safety.types.ts";
import type {
  EnumerationResult,
  PlainWalkIo,
  WorkspaceEnumerationDetail,
} from "../checkpoint.types.ts";
import { assertWorkspaceCwdIntact } from "./enumeratePathHelpers.ts";
import { enumerateGitWorkspace } from "./gitEnumerateHelpers.ts";
import {
  enumeratePlainWorkspace,
  openPlainDirectory,
} from "./plainEnumerateHelpers.ts";

/** Options for detailed workspace enumeration with optional test hooks. */
export type EnumerateDetailedOptions = {
  workspace: WorkspaceScope;
  plainWalkIo?: Partial<PlainWalkIo>;
  gitEnv?: Record<string, string>;
  discoverGitRootsFunction?: typeof discoverGitRoots;
};

/**
 * Enumerates workspace files alongside Git cached and tracked-absent sets
 * without falling back to plain-folder walking on any Git error.
 *
 * Called by `capture` and `rescanWorkspace` (and directly in race tests).
 */
export async function enumerateDetailed(
  options: Readonly<EnumerateDetailedOptions>,
): Promise<WorkspaceEnumerationDetail> {
  const {
    workspace,
    plainWalkIo,
    gitEnv,
    discoverGitRootsFunction = discoverGitRoots,
  } = options;
  await assertWorkspaceCwdIntact(workspace);
  if (workspace.git.status === "error") {
    throw new Error(
      "Cannot enumerate workspace because Git inspection failed.",
    );
  }
  if (workspace.git.status === "repo") {
    return enumerateGitWorkspace({ workspace, gitEnv });
  }
  const freshGit = await discoverGitRootsFunction(workspace.cwd, gitEnv);
  if (freshGit.status !== "none") {
    throw new Error(
      "Cannot use plain-directory enumeration when Git state is not confirmed none.",
    );
  }
  return enumeratePlainWorkspace({
    workspace,
    gitEnv,
    plainWalkIo: {
      lstat: plainWalkIo?.lstat ?? lstat,
      opendir: plainWalkIo?.opendir ?? openPlainDirectory,
    },
  });
}

/**
 * Enumerates recoverable workspace file paths under `workspace.cwd` together
 * with omission counts by exclusion category.
 *
 * Used by checkpoint callers and tests needing the public path listing.
 */
export async function enumerate(
  workspace: Readonly<WorkspaceScope>,
): Promise<EnumerationResult> {
  const detailed = await enumerateDetailed({ workspace });
  return {
    paths: detailed.paths,
    omissions: detailed.omissions,
  };
}

import {
  areIdentitiesEqual,
  isPathWithin,
} from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { Workspace } from "../../safety/safety.types.ts";

/** Checks whether `birdHome` overlaps any protected root path or identity. */
function _hasHomeBoundaryOverlap(
  options: Readonly<{
    workspace: Workspace;
    protectedRoots: readonly string[];
  }>,
): boolean {
  const { workspace, protectedRoots } = options;
  const isCaseInsensitive = workspace.isCaseInsensitive;
  const hasPathOverlap = protectedRoots.some((rootPath) => {
    return (
      isPathWithin({
        parent: rootPath,
        child: workspace.birdHome,
        isCaseInsensitive,
      }) ||
      isPathWithin({
        parent: workspace.birdHome,
        child: rootPath,
        isCaseInsensitive,
      })
    );
  });
  const hasIdentityCollision =
    areIdentitiesEqual({
      left: workspace.birdHomeIdentity,
      right: workspace.cwdIdentity,
    }) ||
    workspace.gitIdentities.some((gitIdentity) => {
      return areIdentitiesEqual({
        left: workspace.birdHomeIdentity,
        right: gitIdentity,
      });
    });
  return hasPathOverlap || hasIdentityCollision;
}

/**
 * Finds why a `createWorkspace()` snapshot is unsafe for a guarded RPC child
 * (failed Git discovery, cwd inside a Git admin dir, or an overlapping home).
 */
export function findWorkspaceBoundaryProblem(
  options: Readonly<{ workspace: Workspace; title: string }>,
): string | undefined {
  const { workspace, title } = options;
  const { cwd, isCaseInsensitive } = workspace;
  if (workspace.git.status === "error") {
    return workspace.git.reason;
  }
  if (workspace.git.status === "repo") {
    const { topLevel, gitDir, gitCommonDir } = workspace.git;
    if (
      isPathWithin({ parent: gitDir, child: cwd, isCaseInsensitive }) ||
      isPathWithin({ parent: gitCommonDir, child: cwd, isCaseInsensitive })
    ) {
      return `${title} workspace cwd must not reside inside a Git admin directory.`;
    }
    if (!isPathWithin({ parent: topLevel, child: cwd, isCaseInsensitive })) {
      return `${title} workspace cwd lies outside its Git top-level.`;
    }
  }
  const protectedRoots = [
    workspace.cwd,
    workspace.lexicalCwd,
    ...(workspace.git.status === "repo"
      ? [
          workspace.git.topLevel,
          workspace.git.gitDir,
          workspace.git.gitCommonDir,
        ]
      : []),
  ];
  return _hasHomeBoundaryOverlap({ workspace, protectedRoots })
    ? "Bird home must not overlap workspace cwd, repository, or Git admin roots."
    : undefined;
}

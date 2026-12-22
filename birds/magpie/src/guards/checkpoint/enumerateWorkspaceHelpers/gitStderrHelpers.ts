import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { isPathWithin } from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../safety/safety.types.ts";
import {
  findLexicalExclusion,
  isBirdHomePathOrIdentity,
  makePathComparisonKeyFromRelativePath,
  validateRelativePathSegments,
  type OmissionTracker,
} from "./enumeratePathHelpers.ts";

const _GIT_ACCESS_WARNING_PATTERN =
  /^warning: (?:could not open directory|unable to access) '(.+)': [^\r\n]+$/;

/** Maps Git top-level-relative segments into segments strictly inside cwd. */
function _toWorkspaceRelativeSegments(
  options: Readonly<{
    workspace: WorkspaceScope;
    topLevelSegments: readonly string[];
  }>,
): string[] | undefined {
  const { workspace, topLevelSegments } = options;
  if (workspace.git.status !== "repo") {
    return undefined;
  }
  const relativeCwd = relative(workspace.git.topLevel, workspace.cwd);
  if (
    relativeCwd === ".." ||
    relativeCwd.startsWith(`..${sep}`) ||
    isAbsolute(relativeCwd)
  ) {
    return undefined;
  }
  const cwdPrefixSegments = relativeCwd === "" ? [] : relativeCwd.split(sep);
  if (topLevelSegments.length <= cwdPrefixSegments.length) {
    return undefined;
  }
  const matchesPrefix = cwdPrefixSegments.every((prefixSegment, index) => {
    const candidate = topLevelSegments[index];
    if (candidate === undefined) {
      return false;
    }
    return (
      makePathComparisonKeyFromRelativePath({
        relativePath: candidate,
        isCaseInsensitive: workspace.isCaseInsensitive,
      }) ===
      makePathComparisonKeyFromRelativePath({
        relativePath: prefixSegment,
        isCaseInsensitive: workspace.isCaseInsensitive,
      })
    );
  });
  return matchesPrefix
    ? topLevelSegments.slice(cwdPrefixSegments.length)
    : undefined;
}

/** Extracts validated top-level path segments from one Git warning line. */
function _parseGitAccessWarningSegments(warningLine: string): string[] {
  const match = _GIT_ACCESS_WARNING_PATTERN.exec(warningLine);
  const rawWarningPath = match?.[1];
  if (rawWarningPath === undefined) {
    throw new Error("Git enumeration emitted an unexpected stderr warning.");
  }
  const trimmedPath = rawWarningPath.endsWith("/")
    ? rawWarningPath.slice(0, -1)
    : rawWarningPath;
  return validateRelativePathSegments(trimmedPath);
}

/** Checks whether a warned Git top-level path targets active Git metadata. */
function _isActiveGitMetadataWarningPath(
  options: Readonly<{
    workspace: WorkspaceScope;
    topLevelSegments: readonly string[];
  }>,
): boolean {
  const { workspace, topLevelSegments } = options;
  if (workspace.git.status !== "repo") {
    return false;
  }
  const firstSegment = topLevelSegments[0];
  if (
    firstSegment !== undefined &&
    makePathComparisonKeyFromRelativePath({
      relativePath: firstSegment,
      isCaseInsensitive: workspace.isCaseInsensitive,
    }) === ".git"
  ) {
    return true;
  }
  const topLevelAbsolutePath = join(
    workspace.git.topLevel,
    ...topLevelSegments,
  );
  const isCaseInsensitive = workspace.isCaseInsensitive;
  return [workspace.git.gitDir, workspace.git.gitCommonDir].some((gitRoot) => {
    return (
      isPathWithin({
        parent: gitRoot,
        child: topLevelAbsolutePath,
        isCaseInsensitive,
      }) ||
      isPathWithin({
        parent: topLevelAbsolutePath,
        child: gitRoot,
        isCaseInsensitive,
      })
    );
  });
}

/** Checks whether an unreadable warned path resolves inside bird home. */
async function _isBirdHomeUnreadableWarningPath(
  options: Readonly<{
    workspace: WorkspaceScope;
    workspaceRelativeSegments: readonly string[];
  }>,
): Promise<boolean> {
  let currentPath = options.workspace.cwd;
  for (
    let index = 0;
    index < options.workspaceRelativeSegments.length - 1;
    index += 1
  ) {
    const segment = options.workspaceRelativeSegments[index];
    if (segment === undefined) {
      break;
    }
    currentPath = join(currentPath, segment);
    const parentStats = await lstat(currentPath, { bigint: true });
    if (parentStats.isSymbolicLink() || !parentStats.isDirectory()) {
      return false;
    }
  }
  const absolutePath = join(
    options.workspace.cwd,
    ...options.workspaceRelativeSegments,
  );
  const targetStats = await lstat(absolutePath, { bigint: true });
  if (targetStats.isSymbolicLink()) {
    return false;
  }
  const identity: FileIdentity = {
    dev: targetStats.dev,
    ino: targetStats.ino,
  };
  return isBirdHomePathOrIdentity({
    workspace: options.workspace,
    absolutePath,
    identity,
  });
}

/** Validates one Git stderr warning line, failing closed unless excluded. */
async function _validateSingleGitWarningLine(
  options: Readonly<{
    workspace: WorkspaceScope;
    warningLine: string;
    omissionTracker: OmissionTracker;
  }>,
): Promise<void> {
  const { workspace, warningLine, omissionTracker } = options;
  const topLevelSegments = _parseGitAccessWarningSegments(warningLine);
  if (_isActiveGitMetadataWarningPath({ workspace, topLevelSegments })) {
    throw new Error(
      "Git enumeration encountered unreadable active Git metadata.",
    );
  }
  const workspaceRelativeSegments = _toWorkspaceRelativeSegments({
    workspace,
    topLevelSegments,
  });
  if (workspaceRelativeSegments === undefined) {
    throw new Error("Git enumeration skipped an unreadable path.");
  }
  const lexicalExclusion = findLexicalExclusion({
    segments: workspaceRelativeSegments,
    isCaseInsensitive: workspace.isCaseInsensitive,
  });
  if (lexicalExclusion !== undefined) {
    omissionTracker.record(lexicalExclusion.kind, lexicalExclusion.key);
    return;
  }
  if (
    await _isBirdHomeUnreadableWarningPath({
      workspace,
      workspaceRelativeSegments,
    })
  ) {
    omissionTracker.record("protected", workspaceRelativeSegments.join("/"));
    return;
  }
  throw new Error(
    "Git enumeration skipped an unreadable workspace directory or file.",
  );
}

/**
 * Validates bounded stderr from a zero-exit `git ls-files` call, failing
 * closed on active Git metadata or any non-excluded workspace path.
 *
 * Called by `enumerateGitWorkspace` before trusting a Git file listing.
 */
export async function validateGitListingStderr(
  options: Readonly<{
    workspace: WorkspaceScope;
    stderrText: string;
    omissionTracker: OmissionTracker;
  }>,
): Promise<void> {
  const warningLines = options.stderrText
    .split(/\r?\n/)
    .map((line) => {
      return line.trim();
    })
    .filter((line) => {
      return line.length > 0;
    });
  for (const warningLine of warningLines) {
    await _validateSingleGitWarningLine({
      workspace: options.workspace,
      warningLine,
      omissionTracker: options.omissionTracker,
    });
  }
}

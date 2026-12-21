import { lstat } from "node:fs/promises";
import { isAbsolute, parse, resolve } from "node:path";
import {
  detectCaseInsensitive,
  getErrnoCodeFromError,
  normalizeDarwinAliasPrefix,
} from "../pathsGitHelpers/fsProbeHelpers.ts";
import type {
  FileIdentity,
  PathInputMode,
  ResolvePathResult,
  Workspace,
} from "../safety.types.ts";
import { walkSegmentsSequentially } from "./componentWalkHelpers.ts";
import {
  findProtectedSegment,
  isPathWithin,
  splitPathSegments,
} from "./pathLexicalHelpers.ts";
import {
  buildExistingResult,
  type WalkContext,
  type WalkState,
} from "./symlinkWalkHelpers.ts";

type WalkStartResult =
  | {
      ok: true;
      startDir: string;
      startIdentity: FileIdentity;
      isDirectory: boolean;
      isFile: boolean;
      segments: string[];
    }
  | { ok: false; reason: string };

/** Determines whether a lexical path lies within canonical or lexical cwd. */
async function _isLexicalPathInWorkspace(
  options: Readonly<{ lexicalPath: string; workspace: Workspace }>,
): Promise<boolean> {
  const { lexicalPath, workspace } = options;
  const normalizedDarwin = await normalizeDarwinAliasPrefix(lexicalPath);
  const caseInsensitive = workspace.isCaseInsensitive;
  return (
    isPathWithin({
      parent: workspace.cwd,
      child: normalizedDarwin,
      isCaseInsensitive: caseInsensitive,
    }) ||
    isPathWithin({
      parent: workspace.lexicalCwd,
      child: lexicalPath,
      isCaseInsensitive: caseInsensitive,
    })
  );
}

/** Builds start dir and segments for relative `shell-literal` inputs. */
async function _buildRelativeShellStart(
  options: Readonly<{ baseDir: string; normalizedInput: string }>,
): Promise<WalkStartResult> {
  const { baseDir, normalizedInput } = options;
  try {
    const baseStats = await lstat(baseDir, { bigint: true });
    if (!baseStats.isDirectory()) {
      return {
        ok: false,
        reason: "Working directory target is not a directory.",
      };
    }
    return {
      ok: true,
      startDir: baseDir,
      startIdentity: { dev: baseStats.dev, ino: baseStats.ino },
      isDirectory: true,
      isFile: false,
      segments: splitPathSegments(normalizedInput),
    };
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) !== "ENOENT") {
      return {
        ok: false,
        reason: "Refused unreadable or invalid base directory.",
      };
    }
    const baseRoot = parse(baseDir).root;
    const rootStats = await lstat(baseRoot, { bigint: true });
    return {
      ok: true,
      startDir: baseRoot,
      startIdentity: { dev: rootStats.dev, ino: rootStats.ino },
      isDirectory: rootStats.isDirectory(),
      isFile: rootStats.isFile(),
      segments: [
        ...splitPathSegments(baseDir.slice(baseRoot.length)),
        ...splitPathSegments(normalizedInput),
      ],
    };
  }
}

type BuildWalkStartOptions = {
  normalizedInput: string;
  baseDir: string;
  lexicalPath: string;
  mode: PathInputMode;
};

/** Selects an existing start directory and component list for walking. */
async function _buildWalkStart(
  options: Readonly<BuildWalkStartOptions>,
): Promise<WalkStartResult> {
  const { normalizedInput, baseDir, lexicalPath, mode } = options;
  const useCollapsedWalk = mode !== "shell-literal";
  if (!useCollapsedWalk && !isAbsolute(normalizedInput)) {
    return _buildRelativeShellStart({ baseDir, normalizedInput });
  }
  const startDir = useCollapsedWalk
    ? parse(lexicalPath).root
    : parse(normalizedInput).root;
  const stats = await lstat(startDir, { bigint: true });
  const segments = useCollapsedWalk
    ? splitPathSegments(lexicalPath.slice(startDir.length))
    : splitPathSegments(normalizedInput.slice(startDir.length));
  return {
    ok: true,
    startDir,
    startIdentity: { dev: stats.dev, ino: stats.ino },
    isDirectory: stats.isDirectory(),
    isFile: stats.isFile(),
    segments,
  };
}

/** Builds the initial `WalkContext` and lexical protected reason. */
async function _buildWalkContext(
  options: Readonly<{
    workspace: Workspace;
    normalizedInput: string;
    baseDir: string;
  }>,
): Promise<{ ctx: WalkContext; protectedReason: string | undefined }> {
  const { workspace, normalizedInput, baseDir } = options;
  const lexicalPath = isAbsolute(normalizedInput)
    ? resolve(normalizedInput)
    : resolve(baseDir, normalizedInput);
  const initialProtected =
    findProtectedSegment({
      pathText: normalizedInput,
      isCaseInsensitive: workspace.isCaseInsensitive,
    }) ??
    findProtectedSegment({
      pathText: lexicalPath,
      isCaseInsensitive: workspace.isCaseInsensitive,
    });
  return {
    protectedReason:
      initialProtected !== undefined
        ? `Target touches protected component ${initialProtected}.`
        : undefined,
    ctx: {
      lexicalPath,
      isLexicallyWithinWorkspace: await _isLexicalPathInWorkspace({
        lexicalPath,
        workspace,
      }),
      workspace,
    },
  };
}

/** Builds the initial `WalkState` from a walk start directory. */
function _createWalkStartState(
  options: Readonly<{
    start: { startDir: string; startIdentity: FileIdentity };
    isCaseInsensitive: boolean;
    protectedReason: string | undefined;
  }>,
): WalkState {
  return {
    currentCanonical: options.start.startDir,
    currentIdentity: options.start.startIdentity,
    currentCaseInsensitive: options.isCaseInsensitive,
    protectedReason: options.protectedReason,
    sawSymlink: false,
    symlinkHops: 0,
    missingTail: [],
  };
}

/** Options for walking a normalized path component by component. */
export type WalkPathComponentsOptions = {
  workspace: Workspace;
  normalizedInput: string;
  baseDir: string;
  mode: PathInputMode;
};

/**
 * Walks `normalizedInput` component by component on the live filesystem.
 *
 * Called by `makeWorkspacePathFromInput` to inspect every segment and symlink.
 */
export async function walkPathComponents(
  options: Readonly<WalkPathComponentsOptions>,
): Promise<ResolvePathResult> {
  const { workspace, normalizedInput, baseDir, mode } = options;
  const { ctx, protectedReason } = await _buildWalkContext(options);
  const start = await _buildWalkStart({
    normalizedInput,
    baseDir,
    lexicalPath: ctx.lexicalPath,
    mode,
  });
  if (!start.ok) {
    return start;
  }
  const isCaseInsensitive =
    start.startDir === workspace.cwd
      ? workspace.isCaseInsensitive
      : await detectCaseInsensitive(start.startDir);
  if (start.segments.length === 0) {
    return buildExistingResult({
      canonicalPath: start.startDir,
      isDirectory: start.isDirectory,
      isFile: start.isFile,
      isSymlink: false,
      isCaseInsensitive,
      identity: start.startIdentity,
      protectedReason,
      ctx,
    });
  }
  const state = _createWalkStartState({
    start,
    isCaseInsensitive,
    protectedReason,
  });
  return walkSegmentsSequentially({ state, segments: start.segments, ctx });
}

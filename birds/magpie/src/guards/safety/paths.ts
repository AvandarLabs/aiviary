import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, parse, resolve } from "node:path";
import { z } from "zod";
import {
  detectCaseInsensitive,
  discoverGitRoots,
  getErrnoCode,
  inspectDirectoryGitAdminStatus,
  resolveSafeRealDirectory,
} from "./pathsGitHelpers.ts";
import {
  areIdentitiesEqual,
  arePathsEqual,
  findProtectedDescendant,
  isPathWithin,
  isProtectedComponent,
  normalizePiFilePath,
  normalizeShellLiteralPath,
  resolvePiReadCandidate,
  walkPathComponents,
} from "./pathsResolverHelpers.ts";
import type {
  CreateWorkspaceOptions,
  FileIdentity,
  PathInputMode,
  ResolvedTargetSnapshot,
  ResolvePathResult,
  TargetClassification,
  Workspace,
  WorkspaceGitInfo,
} from "./safety.types.ts";

export { discoverGitRoots, isPathWithin, isProtectedComponent };

export type {
  CreateWorkspaceOptions,
  FileIdentity,
  PathInputMode,
  ResolvedTargetSnapshot,
  ResolvePathResult,
  TargetClassification,
  Workspace,
  WorkspaceGitInfo,
};

const _LAUNCH_NAME_PATTERN = /^launch(?:-[0-9a-f]{16})?$/;

const _WORKSPACE_INPUT_SCHEMA = z.object({
  cwd: z.string().min(1),
  packageDir: z.string().min(1),
});

/** Validates optional launch sibling directory (`home` or `tmp`) if present. */
async function _assertOptionalRealDir(
  dirPath: string,
  label: string,
): Promise<void> {
  try {
    const stats = await lstat(dirPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`${label} must be a real directory: ${dirPath}`);
    }
    if ((await realpath(dirPath)) !== dirPath) {
      throw new Error(`${label} canonical path drifted: ${dirPath}`);
    }
  } catch (error: unknown) {
    if (getErrnoCode(error) !== "ENOENT") {
      throw error;
    }
  }
}

type ValidatedLaunchLayout = {
  birdHome: string;
  birdHomeIdentity: FileIdentity;
  launchRoot: string;
  packageDir: string;
  childHome: string;
  tmpDir: string;
};

/** Validates `<birdHome>/launch[-16hex]/package` layout and derives roots. */
async function _resolveValidatedLaunchLayout(
  packageDir: string,
): Promise<ValidatedLaunchLayout> {
  const realPackageDir = await resolveSafeRealDirectory({
    path: packageDir,
    label: "packageDir",
  });
  if (basename(realPackageDir) !== "package") {
    throw new Error("packageDir must end with a package directory.");
  }
  const launchRoot = dirname(realPackageDir);
  if (!_LAUNCH_NAME_PATTERN.test(basename(launchRoot))) {
    throw new Error("packageDir parent must be launch or launch-<16 hex>.");
  }
  const birdHome = dirname(launchRoot);
  const { root } = parse(birdHome);
  if (birdHome === root) {
    throw new Error("Bird home must not be the filesystem root.");
  }
  const birdHomeStats = await lstat(birdHome, { bigint: true });
  const childHome = join(launchRoot, "home");
  const tmpDir = join(launchRoot, "tmp");
  await Promise.all([
    _assertOptionalRealDir(childHome, "childHome"),
    _assertOptionalRealDir(tmpDir, "tmpDir"),
  ]);
  return {
    birdHome,
    birdHomeIdentity: { dev: birdHomeStats.dev, ino: birdHomeStats.ino },
    launchRoot,
    packageDir: realPackageDir,
    childHome,
    tmpDir,
  };
}

/** Collects POSIX inode identities for discovered Git admin directories. */
async function _collectGitIdentities(
  git: Readonly<WorkspaceGitInfo>,
): Promise<FileIdentity[]> {
  if (git.status !== "repo") {
    return [];
  }
  const uniquePaths = Array.from(new Set([git.gitDir, git.gitCommonDir]));
  const statsList = await Promise.all(
    uniquePaths.map((dirPath) => {
      return lstat(dirPath, { bigint: true });
    }),
  );
  return statsList.map((entry) => {
    return { dev: entry.dev, ino: entry.ino };
  });
}

/**
 * Resolves canonical cwd, validated bird-home and launch layout, filesystem
 * case sensitivity, and bounded read-only Git roots without enumerating files.
 */
export async function createWorkspace(
  options: Readonly<CreateWorkspaceOptions>,
): Promise<Workspace> {
  const parsed = _WORKSPACE_INPUT_SCHEMA.safeParse(options);
  if (!parsed.success || parsed.data.cwd.includes("\0")) {
    throw new Error("Workspace requires valid cwd and packageDir paths.");
  }
  const lexicalCwd = resolve(parsed.data.cwd);
  const cwdStats = await stat(lexicalCwd);
  if (!cwdStats.isDirectory()) {
    throw new Error(`Workspace cwd is not a directory: ${lexicalCwd}`);
  }
  const canonicalCwd = await realpath(lexicalCwd);
  const [cwdBigStats, rootStats, layout, isCaseInsensitive, git] =
    await Promise.all([
      lstat(canonicalCwd, { bigint: true }),
      lstat(parse(canonicalCwd).root, { bigint: true }),
      _resolveValidatedLaunchLayout(parsed.data.packageDir),
      detectCaseInsensitive(canonicalCwd),
      discoverGitRoots(canonicalCwd),
    ]);
  const gitIdentities = await _collectGitIdentities(git);
  return {
    cwd: canonicalCwd,
    lexicalCwd,
    cwdIdentity: { dev: cwdBigStats.dev, ino: cwdBigStats.ino },
    ...layout,
    isCaseInsensitive,
    git,
    gitIdentities,
    rootIdentity: { dev: rootStats.dev, ino: rootStats.ino },
  };
}

/** Options for component-aware resolution against a `Workspace`. */
export type ResolveWorkspacePathOptions = {
  workspace: Readonly<Workspace>;
  rawPath: string;
  mode: PathInputMode;
  baseDir?: string;
  expandLeadingTilde?: boolean;
};

/**
 * Resolves a pi file path or literal shell path component-by-component against
 * the live filesystem, refusing dangling symlinks, loops, hard-link aliases,
 * and unsafe special entries.
 */
export async function resolveWorkspacePath(
  options: Readonly<ResolveWorkspacePathOptions>,
): Promise<ResolvePathResult> {
  const { workspace, rawPath, mode } = options;
  const baseDir = options.baseDir ?? workspace.cwd;
  const normalized =
    mode === "shell-literal"
      ? normalizeShellLiteralPath({
          rawPath,
          homeDir: workspace.childHome,
          expandLeadingTilde: options.expandLeadingTilde ?? false,
        })
      : normalizePiFilePath({ rawPath, homeDir: workspace.childHome });
  if (!normalized.ok) {
    return normalized;
  }
  const effectiveInput =
    mode === "pi-read"
      ? await resolvePiReadCandidate(resolve(baseDir, normalized.value))
      : normalized.value;
  return walkPathComponents({
    workspace,
    normalizedInput: effectiveInput,
    baseDir,
    mode,
  });
}

/** Checks whether `target` resolves inside workspace Git metadata dirs. */
function _isInsideWorkspaceGitDir(
  target: Readonly<ResolvedTargetSnapshot>,
  workspace: Readonly<Workspace>,
): boolean {
  if (workspace.git.status !== "repo") {
    return false;
  }
  const caseInsensitive = target.isCaseInsensitive;
  return (
    isPathWithin({
      parent: workspace.git.gitDir,
      child: target.canonicalPath,
      isCaseInsensitive: caseInsensitive,
    }) ||
    isPathWithin({
      parent: workspace.git.gitCommonDir,
      child: target.canonicalPath,
      isCaseInsensitive: caseInsensitive,
    }) ||
    workspace.gitIdentities.some((gitIdentity) => {
      return areIdentitiesEqual(target.identity, gitIdentity);
    })
  );
}

/** Checks whether `target` directly mutates a protected root or Git dir. */
function _findDirectProtectionReason(
  target: Readonly<ResolvedTargetSnapshot>,
  workspace: Readonly<Workspace>,
  allowWorkspaceRoot: boolean,
): string | undefined {
  const isCaseInsensitive = target.isCaseInsensitive;
  const canonical = target.canonicalPath;
  if (
    arePathsEqual({
      left: canonical,
      right: parse(canonical).root,
      isCaseInsensitive,
    }) ||
    areIdentitiesEqual(target.identity, workspace.rootIdentity)
  ) {
    return "Refused mutation of the filesystem root.";
  }
  if (
    isPathWithin({
      parent: workspace.birdHome,
      child: canonical,
      isCaseInsensitive,
    }) ||
    areIdentitiesEqual(target.identity, workspace.birdHomeIdentity)
  ) {
    return "Refused mutation inside Magpie home.";
  }
  if (_isInsideWorkspaceGitDir(target, workspace)) {
    return "Refused mutation of Git metadata.";
  }
  if (
    !allowWorkspaceRoot &&
    (arePathsEqual({
      left: canonical,
      right: workspace.cwd,
      isCaseInsensitive,
    }) ||
      areIdentitiesEqual(target.identity, workspace.cwdIdentity))
  ) {
    return "Refused direct mutation of the workspace root.";
  }
  return undefined;
}

/** Checks whether a destructive target is an ancestor of protected roots. */
async function _findDestructiveAncestorReason(
  target: Readonly<ResolvedTargetSnapshot>,
  workspace: Readonly<Workspace>,
): Promise<string | undefined> {
  const caseInsensitive = target.isCaseInsensitive;
  const protectedRoots = [
    workspace.cwd,
    workspace.lexicalCwd,
    workspace.birdHome,
    workspace.childHome,
    workspace.tmpDir,
    ...(workspace.git.status === "repo"
      ? [workspace.git.gitDir, workspace.git.gitCommonDir]
      : []),
  ];
  const isAncestor = protectedRoots.some((protectedRoot) => {
    return isPathWithin({
      parent: target.canonicalPath,
      child: protectedRoot,
      isCaseInsensitive: caseInsensitive,
    });
  });
  if (isAncestor) {
    return "Refused destructive operation on an ancestor of a protected path.";
  }
  if (target.exists && target.isDirectory) {
    const descendant = await findProtectedDescendant(
      target.canonicalPath,
      caseInsensitive,
    );
    if (descendant.status === "protected") {
      return `Refused destructive operation containing protected entry ${descendant.protectedName}.`;
    }
    if (descendant.status === "indeterminate") {
      return `Refused destructive operation: ${descendant.reason}`;
    }
  }
  return undefined;
}

/** Checks whether any target resides inside a Git administration directory. */
async function _findGitAdminRefusalReason(
  target: Readonly<ResolvedTargetSnapshot>,
): Promise<string | undefined> {
  const existingDir = target.ancestorPath;
  try {
    const dirStats = await stat(existingDir);
    if (!dirStats.isDirectory()) {
      return "Refused mutation: target ancestor is not a directory.";
    }
  } catch {
    return "Refused mutation: unable to verify target Git administration status.";
  }
  const gitAdminStatus = await inspectDirectoryGitAdminStatus(existingDir);
  if (gitAdminStatus.status === "inside") {
    return "Refused mutation inside a Git directory.";
  }
  if (gitAdminStatus.status === "indeterminate") {
    return `Refused mutation: ${gitAdminStatus.reason}`;
  }
  return undefined;
}

/** Options for classifying a candidate mutation target. */
export type ClassifyMutationTargetOptions = {
  workspace: Readonly<Workspace>;
  rawPath: string;
  mode: PathInputMode;
  baseDir?: string;
  expandLeadingTilde?: boolean;
  destructive: boolean;
  allowWorkspaceRoot?: boolean;
};

type ClassifyResolvedTargetOptions = {
  resolved: Readonly<ResolvedTargetSnapshot>;
  protectedReason: string | undefined;
  workspace: Readonly<Workspace>;
  destructive: boolean;
  allowWorkspaceRoot: boolean;
};

/** Evaluates protection and workspace containment on a resolved target. */
async function _classifyResolvedTarget(
  options: Readonly<ClassifyResolvedTargetOptions>,
): Promise<TargetClassification> {
  const {
    resolved,
    protectedReason,
    workspace,
    destructive,
    allowWorkspaceRoot,
  } = options;
  const direct =
    protectedReason ??
    _findDirectProtectionReason(resolved, workspace, allowWorkspaceRoot);
  if (direct !== undefined) {
    return { decision: "refuse", reason: direct };
  }
  if (destructive) {
    const ancestor = await _findDestructiveAncestorReason(resolved, workspace);
    if (ancestor !== undefined) {
      return { decision: "refuse", reason: ancestor };
    }
  }
  const gitAdminReason = await _findGitAdminRefusalReason(resolved);
  if (gitAdminReason !== undefined) {
    return { decision: "refuse", reason: gitAdminReason };
  }
  if (!resolved.isWithinWorkspace || !resolved.isLexicallyWithinWorkspace) {
    return {
      decision: "confirm",
      reason: "Target is outside the workspace.",
      target: resolved,
    };
  }
  return { decision: "allow", target: resolved };
}

/**
 * Classifies one mutation target as `refuse`, `confirm` (outside workspace),
 * or `allow` (ordinary inside-workspace target).
 */
export async function classifyMutationTarget(
  options: Readonly<ClassifyMutationTargetOptions>,
): Promise<TargetClassification> {
  const resolved = await resolveWorkspacePath({
    workspace: options.workspace,
    rawPath: options.rawPath,
    mode: options.mode,
    baseDir: options.baseDir,
    expandLeadingTilde: options.expandLeadingTilde,
  });
  if (!resolved.ok) {
    return { decision: "refuse", reason: resolved.reason };
  }
  return _classifyResolvedTarget({
    resolved: resolved.target,
    protectedReason: resolved.protectedReason,
    workspace: options.workspace,
    destructive: options.destructive,
    allowWorkspaceRoot: options.allowWorkspaceRoot ?? false,
  });
}

/** Verifies that a target snapshot did not drift during confirmation waits. */
export function isTargetSnapshotUnchanged(
  before: Readonly<ResolvedTargetSnapshot>,
  after: Readonly<ResolvedTargetSnapshot>,
): boolean {
  if (
    before.canonicalPath !== after.canonicalPath ||
    before.exists !== after.exists ||
    before.isDirectory !== after.isDirectory ||
    before.isFile !== after.isFile ||
    before.isSymlink !== after.isSymlink
  ) {
    return false;
  }
  if (before.exists) {
    return areIdentitiesEqual(before.identity, after.identity);
  }
  return areIdentitiesEqual(before.ancestorIdentity, after.ancestorIdentity);
}

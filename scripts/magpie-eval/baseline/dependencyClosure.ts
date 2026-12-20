import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getErrorCode, toPosixRelative } from "../shared/fsNoFollow.ts";
import { compareCodeUnits } from "../shared/primitives.ts";
import {
  isStrictlyWithin,
  isWithinOrEqual,
  mapInBatches,
  sortRecord,
} from "./canonicalJson.ts";
import {
  hashBareOwnedInputs,
  hashInstalledPackageDir,
  hashLegacyOwnedInputs,
  hashSharedCoreClosure,
} from "./hashTree.ts";
import type { InstalledDirDigest } from "./hashTree.ts";
import { loadLockfile, parseSnapshotKey, snapshotEdges } from "./lockfile.ts";
import type { ParsedLockfile } from "./lockfile.ts";
import {
  PI_BIN_REL,
  PI_PACKAGE_NAME,
  VCC_ENTRY_REL,
  VCC_PACKAGE_NAME,
} from "./manifestConstants.ts";
import type { DependencyClosureRecord } from "./manifestSchemas.ts";

const execFileAsync = promisify(execFile);
const PKG_HASH_BATCH_SIZE = 8;

/** Canonical workspace-relative runtime paths for pi CLI and VCC entry. */
export type ResolvedRuntimePaths = {
  realRoot: string;
  nodeModulesRoot: string;
  piDir: string;
  piBinRel: string;
  vccDir: string;
  vccEntryRel: string;
};

type FindInstalledPackageOptions = {
  realRoot: string;
  nodeModulesRoot: string;
  fromDir: string;
  packageName: string;
};

type WalkSnapshotOptions = {
  lockfile: Readonly<ParsedLockfile>;
  realRoot: string;
  nodeModulesRoot: string;
  snapshotKey: string;
  installedDir: string;
  visited: Map<string, string>;
};

type ClosureWalkRootOptions = {
  lockfile: Readonly<ParsedLockfile>;
  realRoot: string;
  nodeModulesRoot: string;
  importers: readonly string[];
};

type BuildClosureRecordOptions = {
  lockfile: Readonly<ParsedLockfile>;
  snapshotKey: string;
  installedDir: string;
  dirCache: Map<string, Promise<InstalledDirDigest>>;
};

type BuildDependencyClosureOptions = ClosureWalkRootOptions & {
  dirCache: Map<string, Promise<InstalledDirDigest>>;
};

/** Walks up from `fromDir` (bounded by `realRoot`) to find a package dir. */
async function _findInstalledPackageDir(
  options: Readonly<FindInstalledPackageOptions>,
): Promise<string> {
  const { realRoot, nodeModulesRoot, fromDir, packageName } = options;
  if (!isWithinOrEqual(realRoot, fromDir)) {
    throw new Error(
      `Missing installed package ${packageName} inside workspace.`,
    );
  }
  const candidate = join(fromDir, "node_modules", ...packageName.split("/"));
  try {
    const resolvedDir = await realpath(candidate);
    if (!isStrictlyWithin(nodeModulesRoot, resolvedDir)) {
      throw new Error(
        `Installed package ${packageName} resolves outside node_modules.`,
      );
    }
    return resolvedDir;
  } catch (error: unknown) {
    const code = getErrorCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw error;
    }
    const parent = dirname(fromDir);
    if (parent === fromDir || !isWithinOrEqual(realRoot, parent)) {
      throw new Error(
        `Missing installed package ${packageName} inside workspace.`,
      );
    }
    return _findInstalledPackageDir({
      realRoot,
      nodeModulesRoot,
      fromDir: parent,
      packageName,
    });
  }
}

/** Recursively maps every transitive snapshot key to its installed dir. */
async function _walkSnapshotClosure(
  options: Readonly<WalkSnapshotOptions>,
): Promise<void> {
  const { lockfile, realRoot, nodeModulesRoot, snapshotKey, installedDir } =
    options;
  const prior = options.visited.get(snapshotKey);
  if (prior !== undefined) {
    if (prior !== installedDir) {
      throw new Error(
        `Inconsistent installed paths for snapshot ${snapshotKey}.`,
      );
    }
    return;
  }
  options.visited.set(snapshotKey, installedDir);
  const snapshot = lockfile.snapshots[snapshotKey];
  if (snapshot === undefined) {
    throw new Error(`Lockfile snapshot missing for ${snapshotKey}.`);
  }
  for (const [depName, depVer] of snapshotEdges(snapshot)) {
    const depDir = await _findInstalledPackageDir({
      realRoot,
      nodeModulesRoot,
      fromDir: installedDir,
      packageName: depName,
    });
    await _walkSnapshotClosure({
      ...options,
      snapshotKey: `${depName}@${depVer}`,
      installedDir: depDir,
    });
  }
}

/** Walks direct and transitive dependencies for one or more importers. */
async function _collectImporterSnapshots(
  options: Readonly<ClosureWalkRootOptions>,
): Promise<Map<string, string>> {
  const { lockfile, realRoot, nodeModulesRoot, importers } = options;
  const visited = new Map<string, string>();
  const roots = importers.flatMap((importer) => {
    const entry = lockfile.importers[importer];
    if (entry === undefined) {
      throw new Error(`Missing lockfile importer: ${importer}`);
    }
    const deps = [
      ...Object.entries(entry.dependencies ?? {}),
      ...Object.entries(entry.optionalDependencies ?? {}),
    ].filter(([, info]) => {
      return !info.version.startsWith("link:");
    });
    return deps.map(([depName, info]) => {
      return { importer, depName, version: info.version };
    });
  });
  for (const rootEdge of roots) {
    const depDir = await _findInstalledPackageDir({
      realRoot,
      nodeModulesRoot,
      fromDir: join(realRoot, ...rootEdge.importer.split("/")),
      packageName: rootEdge.depName,
    });
    await _walkSnapshotClosure({
      lockfile,
      realRoot,
      nodeModulesRoot,
      snapshotKey: `${rootEdge.depName}@${rootEdge.version}`,
      installedDir: depDir,
      visited,
    });
  }
  return visited;
}

/** Builds a single lockfile + installed-tree dependency record. */
async function _buildClosureRecord(
  options: Readonly<BuildClosureRecordOptions>,
): Promise<[string, DependencyClosureRecord]> {
  const { lockfile, snapshotKey, installedDir, dirCache } = options;
  const meta = parseSnapshotKey(snapshotKey);
  const pkgEntry = lockfile.packages[meta.packageKey];
  const integrity = pkgEntry?.resolution.integrity;
  if (pkgEntry === undefined || integrity === undefined) {
    throw new Error(`Missing lockfile SRI for ${meta.packageKey}.`);
  }
  const snap = lockfile.snapshots[snapshotKey] ?? {};
  const digest = await hashInstalledPackageDir(installedDir, dirCache);
  return [
    snapshotKey,
    {
      packageKey: meta.packageKey,
      name: meta.name,
      version: meta.version,
      peerSuffix: meta.peerSuffix,
      integrity,
      peerDependencies: sortRecord(pkgEntry.peerDependencies ?? {}),
      peerDependenciesMeta: sortRecord(pkgEntry.peerDependenciesMeta ?? {}),
      dependencies: sortRecord(snap.dependencies ?? {}),
      optionalDependencies: sortRecord(snap.optionalDependencies ?? {}),
      transitivePeerDependencies: [
        ...(snap.transitivePeerDependencies ?? []),
      ].sort(compareCodeUnits),
      installedTreeSha256: digest.treeSha256,
      installedFileCount: digest.fileCount,
      installedBytes: digest.totalBytes,
    },
  ];
}

/** Builds the sorted lockfile + installed-tree closure for `importers`. */
async function _buildDependencyClosure(
  options: Readonly<BuildDependencyClosureOptions>,
): Promise<Record<string, DependencyClosureRecord>> {
  const visited = await _collectImporterSnapshots(options);
  const keys = [...visited.keys()].sort(compareCodeUnits);
  const records = await mapInBatches(
    keys,
    PKG_HASH_BATCH_SIZE,
    async (snapshotKey) => {
      const installedDir = visited.get(snapshotKey);
      if (installedDir === undefined) {
        throw new Error(`Missing resolved directory for ${snapshotKey}.`);
      }
      return _buildClosureRecord({
        lockfile: options.lockfile,
        snapshotKey,
        installedDir,
        dirCache: options.dirCache,
      });
    },
  );
  return Object.fromEntries(records);
}

/** Verifies `import.meta.resolve("@sting8k/pi-vcc")` matches pinned entry. */
async function _verifyVccImportMetaResolve(
  realRoot: string,
  expectedEntryRealPath: string,
): Promise<void> {
  const legacyDir = join(realRoot, "birds", "magpie-legacy");
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `process.stdout.write(import.meta.resolve(${JSON.stringify(VCC_PACKAGE_NAME)}))`,
    ],
    { cwd: legacyDir, env: { PATH: "" }, timeout: 15_000 },
  );
  if (!stdout.startsWith("file://")) {
    throw new Error(
      "import.meta.resolve for @sting8k/pi-vcc did not return file URL.",
    );
  }
  const resolvedPath = await realpath(fileURLToPath(stdout));
  if (resolvedPath !== expectedEntryRealPath) {
    throw new Error(
      "@sting8k/pi-vcc import.meta.resolve does not resolve to pinned index.ts.",
    );
  }
}

/** Builds canonical workspace-relative paths for pi CLI and VCC entry. */
async function _buildRuntimePaths(
  realRoot: string,
): Promise<ResolvedRuntimePaths> {
  const nodeModulesRoot = await realpath(join(realRoot, "node_modules"));
  if (!isStrictlyWithin(realRoot, nodeModulesRoot)) {
    throw new Error("Workspace node_modules resolves outside root.");
  }
  const piDir = await _findInstalledPackageDir({
    realRoot,
    nodeModulesRoot,
    fromDir: join(realRoot, "packages", "core"),
    packageName: PI_PACKAGE_NAME,
  });
  const vccDir = await _findInstalledPackageDir({
    realRoot,
    nodeModulesRoot,
    fromDir: join(realRoot, "birds", "magpie-legacy"),
    packageName: VCC_PACKAGE_NAME,
  });
  const piBinReal = await realpath(join(piDir, ...PI_BIN_REL.split("/")));
  const vccEntryReal = await realpath(join(vccDir, VCC_ENTRY_REL));
  await _verifyVccImportMetaResolve(realRoot, vccEntryReal);
  return {
    realRoot,
    nodeModulesRoot,
    piDir,
    piBinRel: toPosixRelative(realRoot, piBinReal),
    vccDir,
    vccEntryRel: toPosixRelative(realRoot, vccEntryReal),
  };
}

/**
 * Loads workspace source inputs and resolved dependency closures for both
 * evaluation arms under `realRoot`.
 *
 * @param realRoot Canonical workspace root directory.
 * @returns Runtime paths, owned source hashes, closures, and VCC tree digest.
 */
export async function collectWorkspaceBaselineData(realRoot: string): Promise<{
  runtime: ResolvedRuntimePaths;
  sharedCore: Record<string, string>;
  bareOwned: Record<string, string>;
  legacyOwned: Record<string, string>;
  bareClosure: Record<string, DependencyClosureRecord>;
  legacyClosure: Record<string, DependencyClosureRecord>;
  vccDigest: InstalledDirDigest;
}> {
  const [lockfile, runtime, sharedCore, bareOwned, legacyOwned] =
    await Promise.all([
      loadLockfile(realRoot),
      _buildRuntimePaths(realRoot),
      hashSharedCoreClosure(realRoot),
      hashBareOwnedInputs(realRoot),
      hashLegacyOwnedInputs(realRoot),
    ]);
  const dirCache = new Map<string, Promise<InstalledDirDigest>>();
  const [bareClosure, legacyClosure, vccDigest] = await Promise.all([
    _buildDependencyClosure({
      lockfile,
      realRoot,
      nodeModulesRoot: runtime.nodeModulesRoot,
      importers: ["packages/core"],
      dirCache,
    }),
    _buildDependencyClosure({
      lockfile,
      realRoot,
      nodeModulesRoot: runtime.nodeModulesRoot,
      importers: ["birds/magpie-legacy", "packages/core"],
      dirCache,
    }),
    hashInstalledPackageDir(runtime.vccDir, dirCache),
  ]);
  return {
    runtime,
    sharedCore,
    bareOwned,
    legacyOwned,
    bareClosure,
    legacyClosure,
    vccDigest,
  };
}

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import { join, posix } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { sha256Hex } from "../baseline/baseline.ts";
import { resolveSiblingRuntimeDir } from "../campaign/recovery.ts";
import {
  assertNoLeakedBytes,
  assertSafeEvidencePath,
  formatSafeZodError,
  parseJsonStrictSafe,
} from "../evidence/evidence.ts";
import { RUN_ID_SCHEMA } from "../evidence/schemas.ts";

const execFileAsync = promisify(execFile);

const CONTAINER_READABLE_SUBDIRS = new Set(["tasks", "verifier", "runtime"]);
const STAGED_CACHE_SUBDIRS = [
  "tasks",
  "verifier",
  "runtime",
  "uv-tools",
] as const;
const ALLOWED_STAGED_SUBDIR_SET = new Set<string>(STAGED_CACHE_SUBDIRS);
const SHA256_RE = /^[0-9a-f]{64}$/;
const FILE_BATCH_CONCURRENCY = 16;
const DIR_BATCH_CONCURRENCY = 4;
const TAR_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const ALLOWED_TAR_ENTRY_TYPES = new Set(["-", "d", "l", "h"]);
const UV_ARCHIVE_PYTHON_MEMBER_RE =
  /^archive-v\d+\/[^/]+\/bin\/python(?:\d+(?:\.\d+)*t?)?$/;
const PYTHON_BIN_NAME_RE = /^python(?:\d+(?:\.\d+)*t?)?$/;

const UV_TOOL_EXTRACTIONS: ReadonlyArray<readonly [string, string]> = [
  ["smevals-0.2.0.tar", "smevals-cache"],
  ["harbor-0.30.0.tar", "harbor-cache"],
];

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

const EXCLUSIVE_WRITE_FLAGS =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_WRONLY |
  (constants.O_NOFOLLOW ?? 0);

const STAGED_CACHE_MANIFEST_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  runId: RUN_ID_SCHEMA,
  entries: z.record(
    z.string().min(1),
    z.strictObject({
      sha256: z.string().regex(SHA256_RE),
      bytes: z.number().int().min(0),
    }),
  ),
});

/** Validated schema of `<runtimeDir>/staged/cache-manifest.json`. */
export type StagedCacheManifest = z.infer<typeof STAGED_CACHE_MANIFEST_SCHEMA>;

/** Options accepted by `preparePrivateSiblingStagedCache`. */
export type PreparePrivateSiblingStagedCacheOptions = {
  canonicalInputs: string;
  canonicalOut: string;
  runId: string;
  expectedArchiveSha256?: Readonly<Record<string, string>>;
};

/** Options accepted by `verifyPrivateSiblingStagedCache`. */
export type VerifyPrivateSiblingStagedCacheOptions = {
  stagedCacheDir: string;
  expectedRunId: string;
  canonicalOut?: string;
};

type CacheEntryMap = Record<string, { sha256: string; bytes: number }>;

type WriteAtomicFileOptions = {
  dir: string;
  name: string;
  bytes: Uint8Array;
  mode: number;
};

type CopyOneStagedFileOptions = {
  srcPath: string;
  dstDir: string;
  entryName: string;
  logicalId: string;
  containerReadable: boolean;
  entries: CacheEntryMap;
};

type CopyStagedDirEntryOptions = {
  srcDir: string;
  dstDir: string;
  logicalPrefix: string;
  entryName: string;
  isSymlink: boolean;
  isDirectory: boolean;
  isFile: boolean;
  containerReadable: boolean;
  skipTopLevelNames?: ReadonlySet<string>;
  entries: CacheEntryMap;
};

type CopySubtreeOptions = {
  srcDir: string;
  dstDir: string;
  logicalPrefix: string;
  containerReadable: boolean;
  skipTopLevelNames?: ReadonlySet<string>;
  entries: CacheEntryMap;
};

type PopulateTempStagedCacheOptions = {
  canonicalInputs: string;
  tmpStaged: string;
  entries: CacheEntryMap;
  expectedArchiveSha256?: Readonly<Record<string, string>>;
};

type WriteValidatedCacheManifestOptions = {
  tmpStaged: string;
  runId: string;
  entries: CacheEntryMap;
  canonicalInputs: string;
  canonicalOut: string;
};

type VerifiedArchiveExtractOptions = {
  archivePath: string;
  destDir: string;
  logicalId: string;
  gzip: boolean;
  entries: Readonly<CacheEntryMap>;
  expectedArchiveSha256?: Readonly<Record<string, string>>;
};

type SafeSymlinkOptions = {
  memberNormalized: string;
  linkTarget: string;
  label: string;
  allowHostUvPythonSymlinks: boolean;
};

type ValidateVerboseTarEntryOptions = {
  rawMember: string;
  verboseLine: string;
  symlinkPaths: Set<string>;
  label: string;
  allowHostUvPythonSymlinks: boolean;
};

type ExtractTarLinkTargetOptions = {
  verboseLine: string;
  marker: string;
  kind: "symlink" | "hardlink";
  label: string;
};

type InspectTarArchiveOptions = {
  archivePath: string;
  gzip: boolean;
  label: string;
  allowHostUvPythonSymlinks: boolean;
};

type HardenExtractedTreeOptions = {
  dirPath: string;
  relPosix: string;
  maskContainerReadable: boolean;
  allowHostUvPythonSymlinks: boolean;
  label: string;
};

type ArchiveExtractPolicy = {
  destMode: number;
  maskContainerReadable: boolean;
  allowHostUvPythonSymlinks: boolean;
};

/** Extracts an errno code from an unknown filesystem error. */
function _errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Runs `worker` over `items` in bounded-concurrency batches. */
async function _runInBatches<T>(
  items: readonly T[],
  batchSize: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const chunkCount = Math.ceil(items.length / batchSize);
  await Array.from({ length: chunkCount }).reduce<Promise<void>>(
    async (previous, _unused, chunkIndex) => {
      await previous;
      const start = chunkIndex * batchSize;
      await Promise.all(items.slice(start, start + batchSize).map(worker));
    },
    Promise.resolve(),
  );
}

/** Reads a non-symlink regular file safely without reopening its path. */
async function _readRegularNoFollow(
  filePath: string,
  label: string,
): Promise<{ bytes: Buffer; mode: number }> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  if ((await realpath(filePath)) !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  const handle = await open(filePath, SAFE_READ_FLAGS);
  try {
    const fdStats = await handle.stat();
    if (
      !fdStats.isFile() ||
      fdStats.dev !== stats.dev ||
      fdStats.ino !== stats.ino
    ) {
      throw new Error(`${label} changed before open.`);
    }
    return { bytes: await handle.readFile(), mode: fdStats.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

/** Writes `bytes` atomically via exclusive temp + sync + rename + chmod. */
async function _writeAtomicFile(
  options: Readonly<WriteAtomicFileOptions>,
): Promise<void> {
  const target = join(options.dir, options.name);
  const tmp = join(
    options.dir,
    `.tmp-${options.name}-${randomBytes(8).toString("hex")}`,
  );
  const handle = await open(tmp, EXCLUSIVE_WRITE_FLAGS, options.mode);
  try {
    await handle.writeFile(options.bytes);
    await handle.sync();
  } catch (error: unknown) {
    await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw error;
  }
  await handle.close();
  await rename(tmp, target);
  await chmod(target, options.mode);
}

/** Checks whether `filePath` exists as a regular non-symlink file. */
async function _isRegularFileNoFollow(filePath: string): Promise<boolean> {
  try {
    const stats = await lstat(filePath);
    return !stats.isSymbolicLink() && stats.isFile();
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Copies one regular file into `dstDir` and records its logical hash entry. */
async function _copyOneStagedFile(
  options: Readonly<CopyOneStagedFileOptions>,
): Promise<void> {
  const { bytes, mode } = await _readRegularNoFollow(
    options.srcPath,
    options.logicalId,
  );
  const isExec = (mode & 0o111) !== 0;
  const safeMode = options.containerReadable
    ? isExec
      ? 0o755
      : 0o644
    : isExec
      ? 0o700
      : 0o600;
  await _writeAtomicFile({
    dir: options.dstDir,
    name: options.entryName,
    bytes,
    mode: safeMode,
  });
  options.entries[options.logicalId] = {
    sha256: sha256Hex(bytes),
    bytes: bytes.byteLength,
  };
}

/** Copies one directory entry inside `_copySubtreeNoFollow`. */
async function _copyStagedDirEntry(
  options: Readonly<CopyStagedDirEntryOptions>,
): Promise<void> {
  if (options.skipTopLevelNames?.has(options.entryName) === true) {
    return;
  }
  const srcPath = join(options.srcDir, options.entryName);
  const dstPath = join(options.dstDir, options.entryName);
  const logicalId = `${options.logicalPrefix}/${options.entryName}`;
  if (options.isSymlink) {
    throw new Error(`Refusing symlink in staged input: ${logicalId}.`);
  }
  if (options.isDirectory) {
    await _copySubtreeNoFollow({
      srcDir: srcPath,
      dstDir: dstPath,
      logicalPrefix: logicalId,
      containerReadable: options.containerReadable,
      entries: options.entries,
    });
    return;
  }
  if (!options.isFile) {
    throw new Error(`Refusing non-regular staged input: ${logicalId}.`);
  }
  await _copyOneStagedFile({
    srcPath,
    dstDir: options.dstDir,
    entryName: options.entryName,
    logicalId,
    containerReadable: options.containerReadable,
    entries: options.entries,
  });
}

/** Recursively copies regular files under `srcDir` into `dstDir`. */
async function _copySubtreeNoFollow(
  options: Readonly<CopySubtreeOptions>,
): Promise<void> {
  const srcStats = await lstat(options.srcDir).catch((error: unknown) => {
    return _errorCode(error) === "ENOENT" ? undefined : Promise.reject(error);
  });
  if (srcStats === undefined) {
    return;
  }
  if (srcStats.isSymbolicLink() || !srcStats.isDirectory()) {
    throw new Error(
      `Staged input ${options.logicalPrefix} must be a regular directory.`,
    );
  }
  const dirMode = options.containerReadable ? 0o755 : 0o700;
  await mkdir(options.dstDir, { recursive: true, mode: dirMode });
  await chmod(options.dstDir, dirMode);
  const dirEntries = await readdir(options.srcDir, { withFileTypes: true });
  const sorted = [...dirEntries].sort((left, right) => {
    return left.name.localeCompare(right.name);
  });
  await sorted.reduce(async (previous, entry) => {
    await previous;
    await _copyStagedDirEntry({
      srcDir: options.srcDir,
      dstDir: options.dstDir,
      logicalPrefix: options.logicalPrefix,
      entryName: entry.name,
      isSymlink: entry.isSymbolicLink(),
      isDirectory: entry.isDirectory(),
      isFile: entry.isFile(),
      containerReadable: options.containerReadable,
      skipTopLevelNames: options.skipTopLevelNames,
      entries: options.entries,
    });
  }, Promise.resolve());
}

/** Normalizes and validates one relative archive member path. */
function _normalizeSafeArchiveMember(rawPath: string, label: string): string {
  if (
    rawPath === "" ||
    rawPath.includes("\0") ||
    rawPath.includes("\r") ||
    rawPath.includes("\\")
  ) {
    throw new Error(`Unsafe archive member path in ${label}.`);
  }
  if (rawPath.startsWith("/")) {
    throw new Error(`Refusing absolute archive member path in ${label}.`);
  }
  const segments = rawPath.split("/").filter((segment) => {
    return segment !== "";
  });
  if (segments.includes("..")) {
    throw new Error(`Refusing archive path traversal in ${label}.`);
  }
  const cleaned = segments.filter((segment) => {
    return segment !== ".";
  });
  return cleaned.join("/");
}

/** Returns true iff a uv-tools symlink targets a normalized Python binary. */
function _isAllowedHostUvPythonSymlink(
  memberNormalized: string,
  linkTarget: string,
): boolean {
  if (!UV_ARCHIVE_PYTHON_MEMBER_RE.test(memberNormalized)) {
    return false;
  }
  if (!linkTarget.startsWith("/") || linkTarget.endsWith("/")) {
    return false;
  }
  if (posix.normalize(linkTarget) !== linkTarget) {
    return false;
  }
  return PYTHON_BIN_NAME_RE.test(posix.basename(linkTarget));
}

/** Rejects unsafe symlink targets; allows scoped uv host Python links only. */
function _assertSafeSymlinkTarget(options: Readonly<SafeSymlinkOptions>): void {
  const { memberNormalized, linkTarget, label, allowHostUvPythonSymlinks } =
    options;
  if (
    linkTarget === "" ||
    linkTarget.includes("\0") ||
    linkTarget.includes("\r") ||
    linkTarget.includes("\\")
  ) {
    throw new Error(`Refusing unsafe symlink escape in ${label}.`);
  }
  if (linkTarget.startsWith("/")) {
    if (
      allowHostUvPythonSymlinks &&
      _isAllowedHostUvPythonSymlink(memberNormalized, linkTarget)
    ) {
      return;
    }
    throw new Error(`Refusing unsafe symlink escape in ${label}.`);
  }
  const parentDir =
    memberNormalized === "" ? "." : posix.dirname(memberNormalized);
  const resolvedTarget = posix.normalize(posix.join(parentDir, linkTarget));
  if (
    resolvedTarget === ".." ||
    resolvedTarget.startsWith("../") ||
    resolvedTarget.startsWith("/")
  ) {
    throw new Error(`Refusing symlink traversal escape in ${label}.`);
  }
}

/** Checks that `normalized` neither overwrites nor traverses a prior symlink. */
function _assertNoSymlinkAncestor(
  normalized: string,
  symlinkPaths: ReadonlySet<string>,
  label: string,
): void {
  if (symlinkPaths.has(normalized)) {
    throw new Error(`Refusing archive member overwriting symlink in ${label}.`);
  }
  const parts = normalized.split("/");
  parts.slice(0, -1).forEach((_segment, index) => {
    const prefix = parts.slice(0, index + 1).join("/");
    if (symlinkPaths.has(prefix)) {
      throw new Error(
        `Refusing archive member traversing symlink in ${label}.`,
      );
    }
  });
}

/** Extracts a symlink or hardlink target from one `tar -tvf` entry line. */
function _extractTarLinkTarget(
  options: Readonly<ExtractTarLinkTargetOptions>,
): string {
  const markerIndex = options.verboseLine.indexOf(options.marker);
  if (markerIndex === -1) {
    throw new Error(
      `Unable to verify ${options.kind} target in ${options.label}.`,
    );
  }
  return options.verboseLine.slice(markerIndex + options.marker.length);
}

/** Validates one `tar -tvf` entry line against its corresponding `-tf` path. */
function _validateVerboseTarEntry(
  options: Readonly<ValidateVerboseTarEntryOptions>,
): void {
  const { rawMember, verboseLine, symlinkPaths, label } = options;
  const normalized = _normalizeSafeArchiveMember(rawMember, label);
  const entryType = verboseLine.charAt(0);
  if (!ALLOWED_TAR_ENTRY_TYPES.has(entryType)) {
    throw new Error(`Refusing unsupported tar entry type in ${label}.`);
  }
  if (normalized !== "") {
    _assertNoSymlinkAncestor(normalized, symlinkPaths, label);
  }
  if (entryType === "l") {
    const linkTarget = _extractTarLinkTarget({
      verboseLine,
      marker: `${rawMember} -> `,
      kind: "symlink",
      label,
    });
    _assertSafeSymlinkTarget({
      memberNormalized: normalized,
      linkTarget,
      label,
      allowHostUvPythonSymlinks: options.allowHostUvPythonSymlinks,
    });
    if (normalized !== "") {
      symlinkPaths.add(normalized);
    }
    return;
  }
  if (entryType === "h") {
    const target = _extractTarLinkTarget({
      verboseLine,
      marker: `${rawMember} link to `,
      kind: "hardlink",
      label,
    });
    const normalizedTarget = _normalizeSafeArchiveMember(target, label);
    if (normalizedTarget !== "") {
      _assertNoSymlinkAncestor(normalizedTarget, symlinkPaths, label);
    }
  }
}

/** Inspects tar entries via `tar -tf` and `tar -tvf` before extraction. */
async function _inspectTarArchiveSafety(
  options: Readonly<InspectTarArchiveOptions>,
): Promise<void> {
  const listFlag = options.gzip ? "-tzf" : "-tf";
  const verboseFlag = options.gzip ? "-tzvf" : "-tvf";
  const [listOut, verboseOut] = await Promise.all([
    execFileAsync("tar", [listFlag, options.archivePath], {
      maxBuffer: TAR_MAX_BUFFER_BYTES,
    }),
    execFileAsync("tar", [verboseFlag, options.archivePath], {
      maxBuffer: TAR_MAX_BUFFER_BYTES,
    }),
  ]);
  const memberLines = listOut.stdout.split("\n").filter((line) => {
    return line !== "";
  });
  const verboseLines = verboseOut.stdout.split("\n").filter((line) => {
    return line !== "";
  });
  if (memberLines.length !== verboseLines.length) {
    throw new Error(
      `Tar entry count mismatch while inspecting ${options.label}.`,
    );
  }
  const symlinkPaths = new Set<string>();
  memberLines.forEach((rawMember, index) => {
    _validateVerboseTarEntry({
      rawMember,
      verboseLine: verboseLines[index]!,
      symlinkPaths,
      label: options.label,
      allowHostUvPythonSymlinks: options.allowHostUvPythonSymlinks,
    });
  });
}

/** Verifies copied archive bytes against expected `stage.v1.json` SHA-256. */
async function _verifyCopiedArchiveSha256(
  options: Readonly<VerifiedArchiveExtractOptions>,
): Promise<void> {
  const expectedDigest = options.expectedArchiveSha256?.[options.logicalId];
  if (expectedDigest === undefined || !SHA256_RE.test(expectedDigest)) {
    throw new Error(
      `Missing expected SHA-256 digest for staged archive ${options.logicalId}.`,
    );
  }
  const { bytes } = await _readRegularNoFollow(
    options.archivePath,
    options.logicalId,
  );
  const actualDigest = sha256Hex(bytes);
  const recordedDigest = options.entries[options.logicalId]?.sha256;
  if (actualDigest !== expectedDigest || recordedDigest !== expectedDigest) {
    throw new Error(
      `Staged archive SHA-256 mismatch for ${options.logicalId}.`,
    );
  }
}

/** Recursively hardens child entries of an extracted directory in batches. */
async function _hardenDirectoryChildren(
  options: Readonly<HardenExtractedTreeOptions>,
): Promise<void> {
  const children = await readdir(options.dirPath, { withFileTypes: true });
  const childDirs = children.filter((child) => {
    return child.isDirectory();
  });
  const childNonDirs = children.filter((child) => {
    return !child.isDirectory();
  });
  const nextRel = (name: string): string => {
    return options.relPosix === "" ? name : `${options.relPosix}/${name}`;
  };
  await _runInBatches(childNonDirs, FILE_BATCH_CONCURRENCY, (child) => {
    return _hardenExtractedTree({
      ...options,
      dirPath: join(options.dirPath, child.name),
      relPosix: nextRel(child.name),
    });
  });
  await _runInBatches(childDirs, DIR_BATCH_CONCURRENCY, (child) => {
    return _hardenExtractedTree({
      ...options,
      dirPath: join(options.dirPath, child.name),
      relPosix: nextRel(child.name),
    });
  });
}

/** Checks symlink safety and optionally masks permissions with concurrency. */
async function _hardenExtractedTree(
  options: Readonly<HardenExtractedTreeOptions>,
): Promise<void> {
  const stats = await lstat(options.dirPath);
  if (stats.isSymbolicLink()) {
    const linkTarget = await readlink(options.dirPath);
    _assertSafeSymlinkTarget({
      memberNormalized: options.relPosix,
      linkTarget,
      label: options.label,
      allowHostUvPythonSymlinks: options.allowHostUvPythonSymlinks,
    });
    return;
  }
  if (stats.isFile()) {
    if (options.maskContainerReadable) {
      const mode = stats.mode & 0o777;
      await chmod(options.dirPath, (mode & 0o111) !== 0 ? 0o755 : 0o644);
    }
    return;
  }
  if (!stats.isDirectory()) {
    throw new Error(
      `Refusing non-regular extracted entry in ${options.label}.`,
    );
  }
  if (options.maskContainerReadable) {
    await chmod(options.dirPath, 0o755);
  }
  await _hardenDirectoryChildren(options);
}

/** Verifies archive digest and tar entries, then extracts safely. */
async function _extractVerifiedArchive(
  options: Readonly<VerifiedArchiveExtractOptions>,
  policy: Readonly<ArchiveExtractPolicy>,
): Promise<void> {
  await _verifyCopiedArchiveSha256(options);
  await _inspectTarArchiveSafety({
    archivePath: options.archivePath,
    gzip: options.gzip,
    label: options.logicalId,
    allowHostUvPythonSymlinks: policy.allowHostUvPythonSymlinks,
  });
  await rm(options.destDir, { recursive: true, force: true });
  await mkdir(options.destDir, { recursive: true, mode: policy.destMode });
  await chmod(options.destDir, policy.destMode);
  const extractFlag = options.gzip ? "-xzf" : "-xf";
  await execFileAsync("tar", [
    "--no-same-owner",
    extractFlag,
    options.archivePath,
    "-C",
    options.destDir,
  ]);
  await _hardenExtractedTree({
    dirPath: options.destDir,
    relPosix: "",
    maskContainerReadable: policy.maskContainerReadable,
    allowHostUvPythonSymlinks: policy.allowHostUvPythonSymlinks,
    label: options.logicalId,
  });
  await chmod(options.destDir, policy.destMode);
}

/** Extracts verified `runtime/workspace.tar.gz` with masked `0o755`/`0o644`. */
async function _extractVerifiedRuntimeWorkspace(
  stagedDir: string,
  entries: Readonly<CacheEntryMap>,
  expectedArchiveSha256?: Readonly<Record<string, string>>,
): Promise<void> {
  const archivePath = join(stagedDir, "runtime", "workspace.tar.gz");
  if (!(await _isRegularFileNoFollow(archivePath))) {
    return;
  }
  await _extractVerifiedArchive(
    {
      archivePath,
      destDir: join(stagedDir, "runtime", "workspace"),
      logicalId: "runtime/workspace.tar.gz",
      gzip: true,
      entries,
      expectedArchiveSha256,
    },
    {
      destMode: 0o755,
      maskContainerReadable: true,
      allowHostUvPythonSymlinks: false,
    },
  );
}

/** Extracts verified `uv-tools/*.tar` archives into private cache dirs. */
async function _extractVerifiedUvToolCaches(
  stagedDir: string,
  entries: Readonly<CacheEntryMap>,
  expectedArchiveSha256?: Readonly<Record<string, string>>,
): Promise<void> {
  await UV_TOOL_EXTRACTIONS.reduce(async (previous, [tarName, cacheName]) => {
    await previous;
    const archivePath = join(stagedDir, "uv-tools", tarName);
    if (!(await _isRegularFileNoFollow(archivePath))) {
      return;
    }
    await _extractVerifiedArchive(
      {
        archivePath,
        destDir: join(stagedDir, "uv-tools", cacheName),
        logicalId: `uv-tools/${tarName}`,
        gzip: false,
        entries,
        expectedArchiveSha256,
      },
      {
        destMode: 0o700,
        maskContainerReadable: false,
        allowHostUvPythonSymlinks: true,
      },
    );
  }, Promise.resolve());
}

/** Asserts every expected archive digest corresponds to a copied archive. */
function _assertExpectedArchivesPresent(
  entries: Readonly<CacheEntryMap>,
  expectedArchiveSha256?: Readonly<Record<string, string>>,
): void {
  if (expectedArchiveSha256 === undefined) {
    return;
  }
  Object.keys(expectedArchiveSha256).forEach((logicalId) => {
    if (entries[logicalId] === undefined) {
      throw new Error(`Expected staged archive missing: ${logicalId}.`);
    }
  });
}

/** Populates staged subdirs into `tmpStaged` and extracts verified archives. */
async function _populateTempStagedCache(
  options: Readonly<PopulateTempStagedCacheOptions>,
): Promise<void> {
  const hasWorkspaceArchive = await _isRegularFileNoFollow(
    join(options.canonicalInputs, "runtime", "workspace.tar.gz"),
  );
  await STAGED_CACHE_SUBDIRS.reduce(async (previous, subdir) => {
    await previous;
    const skipTopLevelNames =
      subdir === "runtime" && hasWorkspaceArchive
        ? new Set(["workspace"])
        : undefined;
    await _copySubtreeNoFollow({
      srcDir: join(options.canonicalInputs, subdir),
      dstDir: join(options.tmpStaged, subdir),
      logicalPrefix: subdir,
      containerReadable: CONTAINER_READABLE_SUBDIRS.has(subdir),
      skipTopLevelNames,
      entries: options.entries,
    });
  }, Promise.resolve());
  _assertExpectedArchivesPresent(
    options.entries,
    options.expectedArchiveSha256,
  );
  await _extractVerifiedRuntimeWorkspace(
    options.tmpStaged,
    options.entries,
    options.expectedArchiveSha256,
  );
  await _extractVerifiedUvToolCaches(
    options.tmpStaged,
    options.entries,
    options.expectedArchiveSha256,
  );
}

/** Atomically replaces `<runtimeDir>/staged` with validated `tmpStaged`. */
async function _swapStagedDirAtomic(
  runtimeDir: string,
  tmpStaged: string,
): Promise<void> {
  const stagedDir = join(runtimeDir, "staged");
  const backupDir = join(
    runtimeDir,
    `.staged-prev-${randomBytes(6).toString("hex")}`,
  );
  const hadExisting = await lstat(stagedDir)
    .then(() => {
      return true;
    })
    .catch((error: unknown) => {
      return _errorCode(error) === "ENOENT" ? false : Promise.reject(error);
    });
  if (hadExisting) {
    await rename(stagedDir, backupDir);
  }
  try {
    await rename(tmpStaged, stagedDir);
  } catch (error: unknown) {
    if (hadExisting) {
      await rename(backupDir, stagedDir).catch(() => {});
    }
    throw error;
  }
  if (hadExisting) {
    await rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Validates and writes `cache-manifest.json` (`0o600`) with leak check. */
async function _writeValidatedCacheManifest(
  options: Readonly<WriteValidatedCacheManifestOptions>,
): Promise<void> {
  const checked = STAGED_CACHE_MANIFEST_SCHEMA.safeParse({
    schemaVersion: 1,
    runId: options.runId,
    entries: options.entries,
  });
  if (!checked.success) {
    throw new Error(formatSafeZodError("cache-manifest.json", checked.error));
  }
  const manifest = checked.data;
  const serialized = `${JSON.stringify(manifest, undefined, 2)}\n`;
  assertNoLeakedBytes(manifest, serialized, {
    label: "staged-cache-manifest",
    forbiddenPaths: [options.canonicalInputs, options.canonicalOut],
  });
  await _writeAtomicFile({
    dir: options.tmpStaged,
    name: "cache-manifest.json",
    bytes: Buffer.from(serialized, "utf8"),
    mode: 0o600,
  });
}

/** Validates that a manifest entry key stays inside an allowed subdir. */
function _parseSafeManifestLogicalId(logicalId: string): string[] {
  if (
    logicalId === "" ||
    logicalId.startsWith("/") ||
    logicalId.includes("\\") ||
    logicalId.includes("\0")
  ) {
    throw new Error("Invalid staged cache manifest entry path.");
  }
  const segments = logicalId.split("/");
  if (
    segments.length < 2 ||
    segments.some((segment) => {
      return segment === "" || segment === "." || segment === "..";
    })
  ) {
    throw new Error("Invalid staged cache manifest entry segments.");
  }
  if (!ALLOWED_STAGED_SUBDIR_SET.has(segments[0]!)) {
    throw new Error("Disallowed staged cache manifest subdirectory.");
  }
  return segments;
}

/**
 * Prepares the private sibling staged cache indexed strictly by
 * campaign-relative logical IDs, verifying archive SHA-256 digests and tar
 * member safety before extracting `runtime/workspace.tar.gz` and
 * `uv-tools/*.tar` with `--no-same-owner`, masking container-readable
 * permissions (`0o755`/`0o644`), and persisting zero host `$INPUTS` mappings.
 *
 * @param options Canonical inputs/out dirs, `runId`, and archive digests.
 */
export async function preparePrivateSiblingStagedCache(
  options: Readonly<PreparePrivateSiblingStagedCacheOptions>,
): Promise<void> {
  const runtimeDir = resolveSiblingRuntimeDir(options.canonicalOut);
  const checkedRuntime = await assertSafeEvidencePath(
    runtimeDir,
    "sibling runtime cache",
  );
  if (!checkedRuntime.exists) {
    await mkdir(checkedRuntime.canonical, { recursive: true, mode: 0o700 });
  }
  await chmod(checkedRuntime.canonical, 0o700);
  const tmpStaged = join(
    checkedRuntime.canonical,
    `.staged-tmp-${randomBytes(8).toString("hex")}`,
  );
  await mkdir(tmpStaged, { recursive: true, mode: 0o755 });
  await chmod(tmpStaged, 0o755);
  try {
    const entries: CacheEntryMap = {};
    await _populateTempStagedCache({
      canonicalInputs: options.canonicalInputs,
      tmpStaged,
      entries,
      expectedArchiveSha256: options.expectedArchiveSha256,
    });
    await _writeValidatedCacheManifest({
      tmpStaged,
      runId: options.runId,
      entries,
      canonicalInputs: options.canonicalInputs,
      canonicalOut: options.canonicalOut,
    });
    await _swapStagedDirAtomic(checkedRuntime.canonical, tmpStaged);
  } catch (error: unknown) {
    await rm(tmpStaged, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** Verifies every entry recorded in `manifest` matches its file on disk. */
async function _verifyStagedCacheEntries(
  canonicalStaged: string,
  entries: Readonly<CacheEntryMap>,
): Promise<void> {
  const entryList = Object.entries(entries);
  await _runInBatches(entryList, FILE_BATCH_CONCURRENCY, async ([id, meta]) => {
    const segments = _parseSafeManifestLogicalId(id);
    const { bytes } = await _readRegularNoFollow(
      join(canonicalStaged, ...segments),
      `staged cache entry ${id}`,
    );
    if (bytes.byteLength !== meta.bytes || sha256Hex(bytes) !== meta.sha256) {
      throw new Error(`Staged cache entry hash mismatch: ${id}.`);
    }
  });
}

/**
 * Verifies `<stagedCacheDir>/cache-manifest.json` (`schemaVersion`, `runId`,
 * leak scan, and every entry's regular-file byte length and SHA-256 digest)
 * before `smoke` or `run` dispatches any slot.
 *
 * @param options Staged cache dir, expected `runId`, and optional `out`.
 * @returns Validated `StagedCacheManifest`.
 */
export async function verifyPrivateSiblingStagedCache(
  options: Readonly<VerifyPrivateSiblingStagedCacheOptions>,
): Promise<StagedCacheManifest> {
  const checked = await assertSafeEvidencePath(
    options.stagedCacheDir,
    "staged cache directory",
  );
  if (!checked.exists) {
    throw new Error(
      "Missing private sibling staged cache; run `pnpm magpie-eval stage` first.",
    );
  }
  const { bytes: manifestBytes } = await _readRegularNoFollow(
    join(checked.canonical, "cache-manifest.json"),
    "cache-manifest.json",
  );
  const manifest = parseJsonStrictSafe(
    manifestBytes.toString("utf8"),
    STAGED_CACHE_MANIFEST_SCHEMA,
    "cache-manifest.json",
  );
  if (options.canonicalOut !== undefined) {
    assertNoLeakedBytes(manifest, manifestBytes, {
      label: "staged-cache-manifest",
      forbiddenPaths: [options.canonicalOut],
    });
  }
  if (manifest.runId !== options.expectedRunId) {
    throw new Error(
      "Staged cache cache-manifest.json runId does not match campaign.json.",
    );
  }
  await _verifyStagedCacheEntries(checked.canonical, manifest.entries);
  return manifest;
}

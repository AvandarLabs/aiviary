import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  resolve,
  sep,
} from "node:path";
import { z } from "zod";
import { PI_PACKAGE_NAME } from "../launch/launch.ts";
import {
  loadPinnedPiInventory,
  PINNED_PI_BIN_PATH,
  PINNED_PI_VERSION,
  readVerifiedRegularFile,
  SAFE_OPEN_FLAGS,
} from "../pinnedPi/pinnedPi.ts";
import type { PinnedPi } from "../pinnedPi/pinnedPi.ts";

/** Private per-launch isolation directory and `PI_PACKAGE_DIR` view. */
export type PrivateLaunch = {
  root: string;
  agentDir: string;
  packageDir: string;
  dispose: () => Promise<void>;
};

/** Options for creating a fresh private launch tree for a verified pi install. */
export type PrivateLaunchOptions = {
  home: string;
  cwd: string;
  pi: Readonly<PinnedPi>;
};

/** Read-only entries linked from the verified pi root into the package view. */
const PACKAGE_VIEW_ENTRIES: ReadonlyArray<{
  name: string;
  kind: "file" | "dir";
}> = [
  { name: "README.md", kind: "file" },
  { name: "CHANGELOG.md", kind: "file" },
  { name: "docs", kind: "dir" },
  { name: "examples", kind: "dir" },
  { name: "schemas", kind: "dir" },
  { name: "dist", kind: "dir" },
];

const CONFIG_DIR_PREFIX = ".pi-isolated-";
const CONFIG_DIR_PATTERN = /^\.pi-isolated-[0-9a-f]{32}$/;
const MAX_ALLOCATION_ATTEMPTS = 16;

const DARWIN_SYSTEM_LINKS: Readonly<Record<string, string>> = {
  "/var": "private/var",
  "/tmp": "private/tmp",
  "/etc": "private/etc",
};

const PACKAGE_VIEW_MANIFEST_SCHEMA = z.looseObject({
  name: z.literal(PI_PACKAGE_NAME),
  version: z.literal(PINNED_PI_VERSION),
  bin: z.looseObject({ pi: z.literal(PINNED_PI_BIN_PATH) }),
  piConfig: z.looseObject({
    configDir: z.string().regex(CONFIG_DIR_PATTERN),
  }),
});

/** Extracts an errno code from an unknown filesystem error. */
function _errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Rejects non-absolute, NUL-containing, or `..`-escaping paths. */
function _assertCleanAbsolutePath(inputPath: string, label: string): string {
  if (inputPath === "" || inputPath.includes("\0") || !isAbsolute(inputPath)) {
    throw new Error(`${label} must be a clean absolute path.`);
  }
  const segments = inputPath.split(/[/\\]/);
  if (segments.includes("..")) {
    throw new Error(`${label} must not contain escaping parent segments (..).`);
  }
  const normalized = normalize(inputPath);
  const { root } = parse(normalized);
  if (normalized === root) {
    return normalized;
  }
  return normalized.endsWith(sep)
    ? normalized.slice(0, -sep.length)
    : normalized;
}

/** Returns ancestor prefixes from root down to `normalizedPath`, inclusive. */
function _prefixesFromRoot(normalizedPath: string): string[] {
  const { root } = parse(normalizedPath);
  const remainder = normalizedPath.slice(root.length);
  const parts = remainder.split(sep).filter((part) => {
    return part.length > 0;
  });
  return parts.reduce<string[]>(
    (acc, part) => {
      const previous = acc[acc.length - 1] ?? root;
      return [...acc, join(previous, part)];
    },
    [root],
  );
}

/** Allows macOS's root-owned `/var`, `/tmp`, and `/etc` OS aliases only. */
async function _isAllowedDarwinSystemLink(prefix: string): Promise<boolean> {
  if (process.platform !== "darwin") {
    return false;
  }
  const expectedTarget = DARWIN_SYSTEM_LINKS[prefix];
  if (expectedTarget === undefined) {
    return false;
  }
  const [stats, target] = await Promise.all([lstat(prefix), readlink(prefix)]);
  return stats.isSymbolicLink() && stats.uid === 0 && target === expectedTarget;
}

/** Maps a verified root-owned Darwin `/var`, `/tmp`, or `/etc` alias prefix. */
export async function normalizeDarwinSystemAlias(
  cleanPath: string,
): Promise<string> {
  if (process.platform !== "darwin") {
    return cleanPath;
  }
  const match = Object.keys(DARWIN_SYSTEM_LINKS).find((prefix) => {
    return cleanPath === prefix || cleanPath.startsWith(`${prefix}/`);
  });
  if (match === undefined || !(await _isAllowedDarwinSystemLink(match))) {
    return cleanPath;
  }
  const target = DARWIN_SYSTEM_LINKS[match];
  return target === undefined
    ? cleanPath
    : join("/", target, cleanPath.slice(match.length));
}

/**
 * Validates that every existing component in `inputPath` is free of symlinks
 * (excluding macOS root-owned `/var`, `/tmp`, and `/etc` aliases) and creates
 * missing trailing directories with mode `0700` when `createMissing` is true.
 *
 * @param options Target directory path, display label, and creation mode.
 * @returns The canonical real path of the validated directory.
 */
export async function resolveSafeDirectory(
  options: Readonly<{ path: string; label: string; createMissing: boolean }>,
): Promise<string> {
  const normalized = _assertCleanAbsolutePath(options.path, options.label);
  const { root } = parse(normalized);
  if (normalized === root) {
    throw new Error(`${options.label} must not be the filesystem root.`);
  }
  const prefixes = _prefixesFromRoot(normalized);
  const expectedCanonical = await prefixes
    .slice(1)
    .reduce<Promise<string>>(async (previous, prefix) => {
      const parentCanonical = await previous;
      return _checkOrCreateSafeSegment({
        prefix,
        parentCanonical,
        label: options.label,
        createMissing: options.createMissing,
      });
    }, Promise.resolve(root));
  const actualCanonical = await realpath(normalized);
  if (actualCanonical !== expectedCanonical) {
    throw new Error(
      `${options.label} canonical path drifted during validation: ${normalized}`,
    );
  }
  return actualCanonical;
}

type CheckSafeSegmentOptions = {
  prefix: string;
  parentCanonical: string;
  label: string;
  createMissing: boolean;
};

/** Validates one existing directory prefix or creates it when missing. */
async function _checkOrCreateSafeSegment(
  options: Readonly<CheckSafeSegmentOptions>,
): Promise<string> {
  const { prefix, parentCanonical, label, createMissing } = options;
  try {
    const stats = await lstat(prefix);
    if (stats.isSymbolicLink()) {
      const darwinTarget = DARWIN_SYSTEM_LINKS[prefix];
      if (
        darwinTarget !== undefined &&
        (await _isAllowedDarwinSystemLink(prefix))
      ) {
        return join("/", darwinTarget);
      }
      throw new Error(`${label} must not traverse a symlink: ${prefix}`);
    }
    if (!stats.isDirectory()) {
      throw new Error(`${label} contains a non-directory segment: ${prefix}`);
    }
  } catch (error: unknown) {
    if (_errorCode(error) !== "ENOENT") {
      throw error;
    }
    if (!createMissing) {
      throw new Error(`${label} does not exist: ${prefix}`, { cause: error });
    }
    await _mkdirVerifiedDirectory(prefix, label);
  }
  return join(parentCanonical, basename(prefix));
}

/** Creates a `0700` directory and verifies a concurrent creator did not plant a link. */
async function _mkdirVerifiedDirectory(
  dirPath: string,
  label: string,
): Promise<void> {
  try {
    await mkdir(dirPath, { mode: 0o700 });
  } catch (error: unknown) {
    if (_errorCode(error) !== "EEXIST") {
      throw error;
    }
  }
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} collided with an unsafe entry: ${dirPath}`);
  }
}

/** Generates a fresh single-component random config directory name. */
function _generateConfigDir(): string {
  return `${CONFIG_DIR_PREFIX}${randomBytes(16).toString("hex")}`;
}

/** Collects deduplicated ancestor directories of a clean existing `cwd`. */
async function _collectCwdAncestors(cwd: string): Promise<string[]> {
  const cleanCwd = _assertCleanAbsolutePath(cwd, "cwd");
  const cwdStats = await stat(cleanCwd);
  if (!cwdStats.isDirectory()) {
    throw new Error(`cwd is not a directory: ${cleanCwd}`);
  }
  const realCwd = await realpath(cleanCwd);
  const ancestorSet = new Set<string>([
    ..._prefixesFromRoot(resolve(cleanCwd)),
    ..._prefixesFromRoot(realCwd),
  ]);
  return Array.from(ancestorSet);
}

/** Returns the first existing path matching `configDir` in `cwd` or its ancestors. */
async function _findCollidingConfigDir(
  options: Readonly<{ cwd: string; configDir: string }>,
): Promise<string | undefined> {
  if (!CONFIG_DIR_PATTERN.test(options.configDir)) {
    throw new Error(
      `Invalid private configDir component: ${options.configDir}`,
    );
  }
  const ancestors = await _collectCwdAncestors(options.cwd);
  return ancestors.reduce<Promise<string | undefined>>(
    async (previous, ancestor) => {
      const found = await previous;
      if (found !== undefined) {
        return found;
      }
      const candidatePath = join(ancestor, options.configDir);
      try {
        await lstat(candidatePath);
        return candidatePath;
      } catch (error: unknown) {
        if (_errorCode(error) === "ENOENT") {
          return undefined;
        }
        throw error;
      }
    },
    Promise.resolve(undefined),
  );
}

/**
 * Verifies a generated `configDir` component does not exist (including as a
 * dangling symlink) in `cwd` or any of its ancestors.
 *
 * @param options Working directory and generated single-component name.
 */
export async function assertConfigDirAbsentInTree(
  options: Readonly<{ cwd: string; configDir: string }>,
): Promise<void> {
  const collidingPath = await _findCollidingConfigDir(options);
  if (collidingPath !== undefined) {
    throw new Error(`Private configDir collision at ${collidingPath}.`);
  }
}

/**
 * Picks a generated config directory name absent in `cwd` and all ancestors.
 *
 * @internal Exposed for deterministic collision testing.
 * @param cwd Working directory to inspect.
 * @param generateCandidate Optional generator for tests.
 * @param remainingAttempts Maximum retries on collision.
 * @returns An absent single-component config directory name.
 */
export async function chooseAbsentConfigDir(
  cwd: string,
  generateCandidate: () => string = _generateConfigDir,
  remainingAttempts = MAX_ALLOCATION_ATTEMPTS,
): Promise<string> {
  if (remainingAttempts <= 0) {
    throw new Error("Could not allocate a non-colliding private configDir.");
  }
  const candidate = generateCandidate();
  if (!CONFIG_DIR_PATTERN.test(candidate)) {
    throw new Error(`Generated configDir has invalid format: ${candidate}`);
  }
  const collidingPath = await _findCollidingConfigDir({
    cwd,
    configDir: candidate,
  });
  if (collidingPath === undefined) {
    return candidate;
  }
  return chooseAbsentConfigDir(cwd, generateCandidate, remainingAttempts - 1);
}

/** Allocates `home/launch` exclusively, falling back to `launch-<hex>` on collision. */
async function _allocateLaunchRoot(
  realHome: string,
  attempt = 0,
): Promise<string> {
  if (attempt >= MAX_ALLOCATION_ATTEMPTS) {
    throw new Error("Could not allocate an exclusive launch directory.");
  }
  const name =
    attempt === 0 ? "launch" : `launch-${randomBytes(8).toString("hex")}`;
  const candidate = join(realHome, name);
  try {
    await mkdir(candidate, { mode: 0o700 });
    const stats = await lstat(candidate);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`Allocated launch path is unsafe: ${candidate}`);
    }
    if ((await realpath(candidate)) !== candidate) {
      throw new Error(
        `Allocated launch path resolved unexpectedly: ${candidate}`,
      );
    }
    return candidate;
  } catch (error: unknown) {
    if (_errorCode(error) !== "EEXIST") {
      throw error;
    }
    const existing = await lstat(candidate);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(
        `Launch path collided with an unsafe symlink or file: ${candidate}`,
      );
    }
    return _allocateLaunchRoot(realHome, attempt + 1);
  }
}

/** Checks `pi` paths are canonical before linking into a private view. */
async function _assertCanonicalPinnedPi(
  pi: Readonly<PinnedPi>,
): Promise<string> {
  if (
    pi.version !== PINNED_PI_VERSION ||
    !isAbsolute(pi.root) ||
    !isAbsolute(pi.cliPath)
  ) {
    throw new Error(
      "Private launch requires a verified pinned pi distribution.",
    );
  }
  const [realRoot, realCliPath] = await Promise.all([
    realpath(pi.root),
    realpath(pi.cliPath),
  ]);
  const expectedCliPath = join(realRoot, ...PINNED_PI_BIN_PATH.split("/"));
  if (
    realRoot !== pi.root ||
    realCliPath !== pi.cliPath ||
    realCliPath !== expectedCliPath
  ) {
    throw new Error(
      "Pinned pi paths must be canonical before creating a private view.",
    );
  }
  return realRoot;
}

/** Checks `pi` matches its verified inventory manifest and has clean real view entries. */
async function _readVerifiedPiManifest(
  pi: Readonly<PinnedPi>,
): Promise<Record<string, unknown>> {
  const realRoot = await _assertCanonicalPinnedPi(pi);
  const manifestPath = join(realRoot, "package.json");
  const manifestStats = await lstat(manifestPath);
  if (manifestStats.isSymbolicLink() || !manifestStats.isFile()) {
    throw new Error("Pinned pi package.json is not a regular file.");
  }
  const [manifestBytes, inventory] = await Promise.all([
    readVerifiedRegularFile({
      filePath: manifestPath,
      expectedStats: manifestStats,
      label: "Pinned pi package.json",
    }),
    loadPinnedPiInventory(),
  ]);
  const expectedHex = inventory.files["package.json"];
  if (expectedHex === undefined) {
    throw new Error("Pinned pi inventory is missing package.json.");
  }
  const actualDigest = createHash("sha256").update(manifestBytes).digest();
  const expectedDigest = Buffer.from(expectedHex, "hex");
  if (!timingSafeEqual(actualDigest, expectedDigest)) {
    throw new Error("Pinned pi package.json digest mismatch.");
  }
  const parsed: unknown = JSON.parse(manifestBytes.toString("utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Pinned pi package.json must be a JSON object.");
  }
  await _assertPinnedViewTargets(realRoot);
  return parsed as Record<string, unknown>;
}

/** Verifies every linked target in `pi.root` exists with the expected non-symlink type. */
async function _assertPinnedViewTargets(realRoot: string): Promise<void> {
  await Promise.all(
    PACKAGE_VIEW_ENTRIES.map(async (entry) => {
      const targetPath = join(realRoot, entry.name);
      const stats = await lstat(targetPath);
      if (stats.isSymbolicLink()) {
        throw new Error(
          `Pinned pi view target must not be a symlink: ${entry.name}`,
        );
      }
      const isExpectedKind =
        entry.kind === "dir" ? stats.isDirectory() : stats.isFile();
      if (!isExpectedKind) {
        throw new Error(
          `Pinned pi view target has unexpected type: ${entry.name}`,
        );
      }
      if ((await realpath(targetPath)) !== targetPath) {
        throw new Error(`Pinned pi view target drifted: ${entry.name}`);
      }
    }),
  );
}

/** Builds the copied `package.json` with only `piConfig.configDir` replaced. */
function _buildViewManifest(
  originalManifest: Readonly<Record<string, unknown>>,
  configDir: string,
): Record<string, unknown> {
  const existingPiConfig = originalManifest["piConfig"];
  const piConfigRecord =
    typeof existingPiConfig === "object" &&
    existingPiConfig !== null &&
    !Array.isArray(existingPiConfig)
      ? (existingPiConfig as Record<string, unknown>)
      : {};
  return {
    ...originalManifest,
    piConfig: {
      ...piConfigRecord,
      configDir,
    },
  };
}

/** Opens a regular UTF-8 file with `O_NOFOLLOW`, rejecting symlinks and non-files. */
async function _readRegularManifestUtf8(filePath: string): Promise<string> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, SAFE_OPEN_FLAGS);
  } catch (error: unknown) {
    if (_errorCode(error) === "ELOOP") {
      throw new Error(
        `Private package.json must not be a symlink: ${filePath}`,
        { cause: error },
      );
    }
    throw error;
  }
  try {
    const fdStats = await handle.stat();
    if (!fdStats.isFile()) {
      throw new Error(
        `Private package.json is not a regular file: ${filePath}`,
      );
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Reads and validates the generated `piConfig.configDir` from a private view.
 *
 * @param packageDir The private `PI_PACKAGE_DIR` path.
 * @returns The validated single-component `configDir` name.
 */
export async function readPrivateConfigDir(
  packageDir: string,
): Promise<string> {
  const safePackageDir = await resolveSafeDirectory({
    path: packageDir,
    label: "packageDir",
    createMissing: false,
  });
  const manifestPath = join(safePackageDir, "package.json");
  const raw = await _readRegularManifestUtf8(manifestPath);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (error: unknown) {
    throw new Error("Private package.json is not valid JSON.", {
      cause: error,
    });
  }
  const parsed = PACKAGE_VIEW_MANIFEST_SCHEMA.safeParse(parsedJson);
  if (!parsed.success) {
    throw new Error("Private package.json metadata failed validation.");
  }
  return parsed.data.piConfig.configDir;
}

/**
 * Rechecks the private launch tree, links, and `configDir` absence before spawn.
 *
 * @param options The created private launch, target cwd, and verified pi.
 * @returns The validated `configDir` component.
 */
export async function verifyPrivateLaunchBeforeSpawn(
  options: Readonly<{
    launch: Readonly<PrivateLaunch>;
    cwd: string;
    pi: Readonly<PinnedPi>;
  }>,
): Promise<string> {
  const { launch, cwd, pi } = options;
  await _assertOwnedRealDir(launch.root, dirname(launch.root), "launch root");
  await _assertOwnedRealDir(launch.agentDir, launch.root, "launch agentDir");
  await _assertOwnedRealDir(
    launch.packageDir,
    launch.root,
    "launch packageDir",
  );
  const configDir = await readPrivateConfigDir(launch.packageDir);
  await _assertPinnedViewTargets(pi.root);
  await Promise.all(
    PACKAGE_VIEW_ENTRIES.map(async (entry) => {
      const linkPath = join(launch.packageDir, entry.name);
      const stats = await lstat(linkPath);
      if (!stats.isSymbolicLink()) {
        throw new Error(
          `Private package link is missing or replaced: ${entry.name}`,
        );
      }
      const expectedTarget = join(pi.root, entry.name);
      if ((await readlink(linkPath)) !== expectedTarget) {
        throw new Error(`Private package link target drifted: ${entry.name}`);
      }
    }),
  );
  await assertConfigDirAbsentInTree({ cwd, configDir });
  return configDir;
}

/** Ensures `dirPath` is a non-symlink real directory directly under `expectedParent`. */
async function _assertOwnedRealDir(
  dirPath: string,
  expectedParent: string,
  label: string,
): Promise<void> {
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} is not a real directory: ${dirPath}`);
  }
  if (
    (await realpath(dirPath)) !== dirPath ||
    dirname(dirPath) !== expectedParent
  ) {
    throw new Error(`${label} escaped its expected parent: ${dirPath}`);
  }
}

/** Removes only the owned `launchRoot` directory without following symlinks. */
async function _disposeLaunchRoot(
  realHome: string,
  launchRoot: string,
): Promise<void> {
  if (dirname(launchRoot) !== realHome || launchRoot === realHome) {
    return;
  }
  try {
    const stats = await lstat(launchRoot);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      return;
    }
    if ((await realpath(launchRoot)) !== launchRoot) {
      return;
    }
    await rm(launchRoot, { recursive: true, force: true });
  } catch (error: unknown) {
    if (_errorCode(error) !== "ENOENT") {
      throw error;
    }
  }
}

type PopulateLaunchOptions = {
  pi: Readonly<PinnedPi>;
  originalManifest: Readonly<Record<string, unknown>>;
  configDir: string;
  agentDir: string;
  packageDir: string;
};

/** Creates `agent/` and `package/`, writes the view manifest, and links pinned assets. */
async function _populateLaunchTree(
  options: Readonly<PopulateLaunchOptions>,
): Promise<void> {
  const { pi, originalManifest, configDir, agentDir, packageDir } = options;
  await mkdir(agentDir, { mode: 0o700 });
  await mkdir(packageDir, { mode: 0o700 });
  const viewManifest = _buildViewManifest(originalManifest, configDir);
  await writeFile(
    join(packageDir, "package.json"),
    `${JSON.stringify(viewManifest, undefined, 2)}\n`,
    { flag: "wx", mode: 0o400 },
  );
  await Promise.all(
    PACKAGE_VIEW_ENTRIES.map((entry) => {
      return symlink(
        join(pi.root, entry.name),
        join(packageDir, entry.name),
        entry.kind,
      );
    }),
  );
}

/** Builds a shared, retryable, idempotent disposal callback for `root`. */
function _createDisposeHandler(
  realHome: string,
  root: string,
): () => Promise<void> {
  let disposePromise: Promise<void> | undefined;
  return () => {
    if (disposePromise === undefined) {
      disposePromise = _disposeLaunchRoot(realHome, root).catch(
        (error: unknown) => {
          disposePromise = undefined;
          throw error;
        },
      );
    }
    return disposePromise;
  };
}

/**
 * Creates a fresh `0700` launch directory and `PI_PACKAGE_DIR` view under a
 * validated `home` so pi reads an absent random `piConfig.configDir` instead
 * of migrating or loading the project's `.pi` directory.
 *
 * @param options Safe home directory, project working directory, and verified pi.
 * @returns Absolute paths for the launch root, agent dir, package dir, and disposal.
 */
export async function createPrivateLaunch(
  options: Readonly<PrivateLaunchOptions>,
): Promise<PrivateLaunch> {
  const [originalManifest, configDir] = await Promise.all([
    _readVerifiedPiManifest(options.pi),
    chooseAbsentConfigDir(options.cwd),
  ]);
  const realHome = await resolveSafeDirectory({
    path: options.home,
    label: "home",
    createMissing: true,
  });
  const root = await _allocateLaunchRoot(realHome);
  const agentDir = join(root, "agent");
  const packageDir = join(root, "package");
  try {
    await _populateLaunchTree({
      pi: options.pi,
      originalManifest,
      configDir,
      agentDir,
      packageDir,
    });
  } catch (error: unknown) {
    try {
      await _disposeLaunchRoot(realHome, root);
    } catch {
      // Preserve the primary setup error if cleanup also fails.
    }
    throw error;
  }
  return {
    root,
    agentDir,
    packageDir,
    dispose: _createDisposeHandler(realHome, root),
  };
}

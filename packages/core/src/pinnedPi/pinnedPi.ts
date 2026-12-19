import { createHash, timingSafeEqual } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import {
  PI_PACKAGE_NAME,
  resolvePiPackage,
  resolvePiPackageRoot,
} from "../launch/launch.ts";

/** Exact pinned pi coding agent version required by isolated launches. */
export const PINNED_PI_VERSION = "1.8.0" as const;

/** Exact relative `bin.pi` entry point inside the pinned pi package. */
export const PINNED_PI_BIN_PATH = "dist/bundle/cli.js" as const;

/** Maximum concurrent file reads while hashing the package inventory. */
const HASH_BATCH_SIZE = 64;

/** Verified canonical location of the pinned pi distribution. */
export type PinnedPi = {
  root: string;
  cliPath: string;
  version: "1.8.0";
};

/** Validated file-level integrity inventory for the pinned pi tarball. */
export type PinnedPiInventory = {
  packageName: typeof PI_PACKAGE_NAME;
  version: typeof PINNED_PI_VERSION;
  binPath: typeof PINNED_PI_BIN_PATH;
  tarballIntegrity: string;
  files: Record<string, string>;
};

const INVENTORY_SCHEMA = z.strictObject({
  packageName: z.literal(PI_PACKAGE_NAME),
  version: z.literal(PINNED_PI_VERSION),
  binPath: z.literal(PINNED_PI_BIN_PATH),
  tarballIntegrity: z.string().regex(/^sha512-[A-Za-z0-9+/]+={0,2}$/),
  files: z.record(z.string().min(1), z.string().regex(/^[0-9a-f]{64}$/)),
});

const MANIFEST_SCHEMA = z.looseObject({
  name: z.unknown(),
  version: z.unknown(),
  bin: z.unknown(),
});

const INVENTORY_URL = new URL("./integrity.json", import.meta.url);

/** Compares two strings by UTF-16 code units for deterministic ordering. */
function _compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

/** Returns true when `candidate` is strictly inside `root` without traversal. */
function _isStrictlyWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

/** Validates that a relative inventory key stays cleanly within the package. */
function _isSafeRelativePath(relativePath: string): boolean {
  if (
    relativePath.startsWith("/") ||
    relativePath.endsWith("/") ||
    relativePath.includes("\\") ||
    relativePath.includes("\0")
  ) {
    return false;
  }
  const segments = relativePath.split("/");
  if (segments[0] === "node_modules") {
    return false;
  }
  return segments.every((segment) => {
    return segment !== "" && segment !== "." && segment !== "..";
  });
}

/**
 * Loads and validates the committed SHA-256 inventory of the pinned pi package.
 *
 * @returns The validated inventory anchored to the lockfile's SHA-512 SRI.
 */
export async function loadPinnedPiInventory(): Promise<PinnedPiInventory> {
  const raw = await readFile(INVENTORY_URL, "utf8");
  const parsedJson: unknown = JSON.parse(raw);
  const parsed = INVENTORY_SCHEMA.safeParse(parsedJson);
  if (!parsed.success) {
    throw new Error("Pinned pi integrity inventory is invalid.");
  }
  const inventory = parsed.data;
  const keys = Object.keys(inventory.files);
  const unsafeKey = keys.find((key) => {
    return !_isSafeRelativePath(key);
  });
  if (unsafeKey !== undefined) {
    throw new Error(
      `Pinned pi inventory contains an unsafe path: ${unsafeKey}`,
    );
  }
  if (
    inventory.files["package.json"] === undefined ||
    inventory.files[PINNED_PI_BIN_PATH] === undefined
  ) {
    throw new Error(
      "Pinned pi inventory is missing package.json or bin entry.",
    );
  }
  return inventory;
}

/**
 * Resolves core's pi dependency via `resolvePiPackage()` and authenticates its
 * manifest, entry path, real paths, and every extracted file before spawn.
 *
 * @returns Verified canonical root, CLI path, and pinned version.
 */
export async function resolvePinnedPi(): Promise<PinnedPi> {
  const resolved = resolvePiPackage();
  const packageRoot = resolvePiPackageRoot();
  if (resolved.version !== PINNED_PI_VERSION) {
    throw new Error(
      `Expected ${PI_PACKAGE_NAME} version ${PINNED_PI_VERSION}, got ${resolved.version}.`,
    );
  }
  const expectedResolvedCli = resolve(
    packageRoot,
    ...PINNED_PI_BIN_PATH.split("/"),
  );
  if (resolve(resolved.cliPath) !== expectedResolvedCli) {
    throw new Error(
      `Expected ${PI_PACKAGE_NAME} bin.pi at ${PINNED_PI_BIN_PATH}, got ${resolved.cliPath}.`,
    );
  }
  const inventory = await loadPinnedPiInventory();
  const verified = await verifyPinnedPiDirectory({
    root: packageRoot,
    inventory,
  });
  const realResolvedCli = await realpath(resolved.cliPath);
  if (realResolvedCli !== verified.cliPath) {
    throw new Error(
      "Resolved pi CLI real path does not match the verified package.",
    );
  }
  return verified;
}

/**
 * Verifies a candidate pi package directory against the pinned inventory.
 *
 * @internal For tests only. Production callers must use `resolvePinnedPi()`.
 * @param options Candidate root directory and expected inventory.
 * @returns Verified canonical root, CLI path, and pinned version.
 */
export async function verifyPinnedPiDirectory(
  options: Readonly<{ root: string; inventory: Readonly<PinnedPiInventory> }>,
): Promise<PinnedPi> {
  const { root, inventory } = options;
  const realRoot = await realpath(root);
  const rootStats = await lstat(realRoot);
  if (
    !isAbsolute(realRoot) ||
    !rootStats.isDirectory() ||
    rootStats.isSymbolicLink()
  ) {
    throw new Error("Pinned pi package root is not a real directory.");
  }
  await _verifyManifest(realRoot, inventory);
  const cliPath = await _verifyBinEntry(realRoot, inventory.binPath);
  const actualFiles = await _collectPackageFiles(realRoot, realRoot);
  actualFiles.sort(_compareCodeUnits);
  const expectedFiles = Object.keys(inventory.files).sort(_compareCodeUnits);
  _assertMatchingFileSet(expectedFiles, actualFiles);
  await _verifyAllDigests(realRoot, expectedFiles, inventory.files);
  return { root: realRoot, cliPath, version: PINNED_PI_VERSION };
}

/** Validates `package.json` is a regular file with exact name, version, and bin. */
async function _verifyManifest(
  realRoot: string,
  inventory: Readonly<PinnedPiInventory>,
): Promise<void> {
  const manifestPath = join(realRoot, "package.json");
  await _assertRealRegularFile(realRoot, manifestPath, "package.json");
  const raw = await readFile(manifestPath, "utf8");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (error: unknown) {
    throw new Error("Pinned pi package.json is not valid JSON.", {
      cause: error,
    });
  }
  const parsed = MANIFEST_SCHEMA.safeParse(parsedJson);
  if (!parsed.success) {
    throw new Error("Pinned pi package.json must be a JSON object.");
  }
  const { name, version, bin } = parsed.data;
  if (name !== inventory.packageName) {
    throw new Error(
      `Unexpected pi package name: expected ${inventory.packageName}, got ${String(name)}.`,
    );
  }
  if (version !== inventory.version) {
    throw new Error(
      `Unexpected pi package version: expected ${inventory.version}, got ${String(version)}.`,
    );
  }
  const binRecord =
    typeof bin === "object" && bin !== null && !Array.isArray(bin)
      ? (bin as Record<string, unknown>)
      : undefined;
  if (binRecord?.["pi"] !== inventory.binPath) {
    throw new Error(
      `Unexpected pi bin.pi entry: expected ${inventory.binPath}, got ${String(binRecord?.["pi"])}.`,
    );
  }
}

/** Validates the pinned CLI entry resolves to a real regular file within root. */
async function _verifyBinEntry(
  realRoot: string,
  binPath: string,
): Promise<string> {
  const candidate = resolve(realRoot, ...binPath.split("/"));
  if (!_isStrictlyWithin(realRoot, candidate)) {
    throw new Error(`Pinned pi bin.pi escapes package root: ${binPath}`);
  }
  await _assertRealRegularFile(realRoot, candidate, binPath);
  return candidate;
}

/** Ensures `filePath` is a non-symlink regular file whose real path matches itself. */
async function _assertRealRegularFile(
  realRoot: string,
  filePath: string,
  label: string,
): Promise<void> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink()) {
    throw new Error(`Pinned pi refuses symlinked entry: ${label}`);
  }
  if (!stats.isFile()) {
    throw new Error(`Pinned pi expected regular file: ${label}`);
  }
  const canonical = await realpath(filePath);
  if (canonical !== filePath || !_isStrictlyWithin(realRoot, canonical)) {
    throw new Error(`Pinned pi entry real path drifted outside root: ${label}`);
  }
}

/** Recursively collects regular file paths relative to `realRoot`, skipping `node_modules`. */
async function _collectPackageFiles(
  realRoot: string,
  currentDir: string,
): Promise<string[]> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry): Promise<string[]> => {
      const fullPath = join(currentDir, entry.name);
      const relativePath = relative(realRoot, fullPath).split(sep).join("/");
      if (relativePath === "node_modules") {
        return [];
      }
      if (entry.isSymbolicLink()) {
        throw new Error(`Pinned pi refuses symlinked entry: ${relativePath}`);
      }
      if (entry.isDirectory()) {
        return _collectPackageFiles(realRoot, fullPath);
      }
      if (entry.isFile()) {
        return [relativePath];
      }
      throw new Error(`Pinned pi refuses non-regular file: ${relativePath}`);
    }),
  );
  return nested.flat();
}

/** Rejects missing or extra runtime files compared to the pinned inventory. */
function _assertMatchingFileSet(
  expectedFiles: readonly string[],
  actualFiles: readonly string[],
): void {
  const expectedSet = new Set(expectedFiles);
  const actualSet = new Set(actualFiles);
  const missing = expectedFiles.filter((file) => {
    return !actualSet.has(file);
  });
  if (missing.length > 0) {
    throw new Error(
      `Pinned pi is missing ${missing.length} file(s), starting with ${missing[0]}.`,
    );
  }
  const unexpected = actualFiles.filter((file) => {
    return !expectedSet.has(file);
  });
  if (unexpected.length > 0) {
    throw new Error(
      `Pinned pi contains ${unexpected.length} unexpected file(s), starting with ${unexpected[0]}.`,
    );
  }
}

/** Verifies SHA-256 digests and real paths for every file in bounded batches. */
async function _verifyAllDigests(
  realRoot: string,
  files: readonly string[],
  expectedDigests: Readonly<Record<string, string>>,
): Promise<void> {
  const batches: string[][] = [];
  files.forEach((file, index) => {
    const batchIndex = Math.floor(index / HASH_BATCH_SIZE);
    const batch = batches[batchIndex];
    if (batch === undefined) {
      batches.push([file]);
    } else {
      batch.push(file);
    }
  });
  await batches.reduce(async (previous, batch) => {
    await previous;
    await Promise.all(
      batch.map((relativePath) => {
        const expected = expectedDigests[relativePath];
        if (expected === undefined) {
          throw new Error(`Missing digest entry for ${relativePath}.`);
        }
        return _verifyFileDigest(realRoot, relativePath, expected);
      }),
    );
  }, Promise.resolve());
}

/** Checks a single file's real path and SHA-256 digest against the inventory. */
async function _verifyFileDigest(
  realRoot: string,
  relativePath: string,
  expectedHex: string,
): Promise<void> {
  const filePath = join(realRoot, ...relativePath.split("/"));
  await _assertRealRegularFile(realRoot, filePath, relativePath);
  const bytes = await readFile(filePath);
  const actualDigest = createHash("sha256").update(bytes).digest();
  const expectedDigest = Buffer.from(expectedHex, "hex");
  if (
    actualDigest.length !== expectedDigest.length ||
    !timingSafeEqual(actualDigest, expectedDigest)
  ) {
    throw new Error(`Pinned pi digest mismatch for ${relativePath}.`);
  }
}

import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";
import { readRegularNoFollow, toPosixRelative } from "../shared/fsNoFollow.ts";
import { compareCodeUnits } from "../shared/primitives.ts";

const SHA256_RE = /^[0-9a-f]{64}$/;

/** Ordered allowlist of inner M2 repair fixture IDs. */
export const INNER_FIXTURE_IDS = [
  "inclusive-date-filter",
  "stable-dedupe",
  "csv-quoted-fields",
  "cli-exit-status",
] as const;

/** Union of the four pinned inner fixture identifiers. */
export type InnerFixtureId = (typeof INNER_FIXTURE_IDS)[number];

/** Allowed single editable relative path for each inner fixture. */
export const INNER_ALLOWED_PATHS: Readonly<Record<InnerFixtureId, string>> = {
  "inclusive-date-filter": "src/filter.js",
  "stable-dedupe": "src/dedupe.js",
  "csv-quoted-fields": "src/csv.js",
  "cli-exit-status": "src/cli.js",
};

/** Exact `eval.yaml` suite name for the inner smevals suite. */
export const INNER_EVAL_NAME = "magpie-m2-inner" as const;

/** Strict schema for allowlisted inner fixture IDs. */
export const INNER_ID_SCHEMA = z.enum(INNER_FIXTURE_IDS);

const SHA256_SCHEMA = z.string().regex(SHA256_RE);

/** Strict schema for `evals/magpie/inner/eval.yaml`. */
export const EVAL_YAML_SCHEMA = z.strictObject({
  name: z.literal(INNER_EVAL_NAME),
  description: z.string().min(1),
});

/** Strict schema for one `evals/magpie/inner/tasks/<id>.yaml` file. */
export const TASK_YAML_SCHEMA = z.strictObject({
  name: INNER_ID_SCHEMA,
  fixture: INNER_ID_SCHEMA,
  prompt: z.string().min(1),
});

/** Strict schema for one filesystem entry digest in a fixture tree. */
export const TREE_ENTRY_SCHEMA = z.discriminatedUnion("type", [
  z.strictObject({
    path: z.string().min(1),
    type: z.literal("dir"),
    mode: z.number().int().min(0).max(0o777),
  }),
  z.strictObject({
    path: z.string().min(1),
    type: z.literal("file"),
    mode: z.number().int().min(0).max(0o777),
    sha256: SHA256_SCHEMA,
    bytes: z.number().int().nonnegative(),
  }),
]);

/** Strict schema for one pinned fixture record in `fixtures.v1.json`. */
export const FIXTURE_RECORD_SCHEMA = z.strictObject({
  id: INNER_ID_SCHEMA,
  allowedPath: z.string().min(1),
  promptHash: SHA256_SCHEMA,
  promptBytes: z.number().int().positive(),
  taskYamlHash: SHA256_SCHEMA,
  publicTreeHash: SHA256_SCHEMA,
  publicTree: z.array(TREE_ENTRY_SCHEMA).min(1),
  publicTestHash: SHA256_SCHEMA,
  hiddenHash: SHA256_SCHEMA,
  verifierHash: SHA256_SCHEMA,
  referenceHash: SHA256_SCHEMA,
  taskDigest: SHA256_SCHEMA,
});

/** Strict schema for `evals/magpie/inner/fixtures.v1.json`. */
export const FIXTURES_MANIFEST_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  evalName: z.literal(INNER_EVAL_NAME),
  evalYamlHash: SHA256_SCHEMA,
  orderedIds: z.tuple([
    z.literal("inclusive-date-filter"),
    z.literal("stable-dedupe"),
    z.literal("csv-quoted-fields"),
    z.literal("cli-exit-status"),
  ]),
  fixtures: z.record(INNER_ID_SCHEMA, FIXTURE_RECORD_SCHEMA),
});

/** Single sorted filesystem entry digest inside a fixture tree. */
export type TreeEntryDigest = z.infer<typeof TREE_ENTRY_SCHEMA>;

/** Pinned manifest record for one inner fixture. */
export type FixtureManifestRecord = z.infer<typeof FIXTURE_RECORD_SCHEMA>;

/** Complete pinned `evals/magpie/inner/fixtures.v1.json` manifest. */
export type FixturesManifest = z.infer<typeof FIXTURES_MANIFEST_SCHEMA>;

/** Validated, verified inner fixture returned by `loadFixture`. */
export type Fixture = {
  id: InnerFixtureId;
  prompt: string;
  promptHash: string;
  allowedPath: string;
  publicTreeHash: string;
  publicTree: TreeEntryDigest[];
  verifierHash: string;
  hiddenHash: string;
  referenceHash: string;
  taskYamlHash: string;
  taskDigest: string;
  publicDir: string;
  hiddenPath: string;
  referencePath: string;
  taskYamlPath: string;
};

/** Options for staging a verified public fixture into a target dir. */
export type StagePublicFixtureOptions = {
  fixture: Readonly<Fixture>;
  destination: string;
};

/**
 * Stats and reads a verified regular non-symlink file with canonical ancestors,
 * returning its bytes, permission mode, and SHA-256 hex digest.
 *
 * @param filePath Canonical path to the file.
 * @param label Human-readable label for error messages.
 * @returns Bytes, 9-bit POSIX mode, and SHA-256 hex digest.
 */
export async function statAndReadFixtureFile(
  filePath: string,
  label: string,
): Promise<{ bytes: Buffer; mode: number; sha256: string }> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  const canonical = await realpath(filePath);
  if (canonical !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  const bytes = await readRegularNoFollow(filePath, label);
  return { bytes, mode: stats.mode & 0o777, sha256: sha256Hex(bytes) };
}

/** Recursively walks `currentDir`, refusing symlinks and special files. */
async function _walkTreeEntries(
  rootDir: string,
  currentDir: string,
): Promise<TreeEntryDigest[]> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const sorted = [...entries].sort((left, right) => {
    return compareCodeUnits(left.name, right.name);
  });
  const nested = await Promise.all(
    sorted.map(async (entry): Promise<TreeEntryDigest[]> => {
      const fullPath = join(currentDir, entry.name);
      const relPosix = toPosixRelative(rootDir, fullPath);
      const stats = await lstat(fullPath);
      if (stats.isSymbolicLink()) {
        throw new Error(`Fixture tree refuses symlink: ${relPosix}`);
      }
      const mode = stats.mode & 0o777;
      if (stats.isDirectory()) {
        const children = await _walkTreeEntries(rootDir, fullPath);
        return [{ path: relPosix, type: "dir", mode }, ...children];
      }
      if (stats.isFile()) {
        const bytes = await readRegularNoFollow(
          fullPath,
          `Fixture entry ${relPosix}`,
        );
        return [
          {
            path: relPosix,
            type: "file",
            mode,
            sha256: sha256Hex(bytes),
            bytes: bytes.byteLength,
          },
        ];
      }
      throw new Error(`Fixture tree refuses non-regular file: ${relPosix}`);
    }),
  );
  return nested.flat();
}

/**
 * Computes a deterministic tree inventory (sorted relative paths, types, modes,
 * and SHA-256 content hashes) and combined SHA-256 digest for `dir`.
 *
 * @param dir Target directory to inspect without following symlinks.
 * @returns Sorted entry digests and canonical combined SHA-256 hash.
 */
export async function hashDirectoryTree(
  dir: string,
): Promise<{ entries: TreeEntryDigest[]; treeHash: string }> {
  const rootStats = await lstat(dir);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new Error("Fixture tree root must be a regular directory.");
  }
  const realDir = await realpath(dir);
  const entries = (await _walkTreeEntries(realDir, realDir)).sort(
    (left, right) => {
      return compareCodeUnits(left.path, right.path);
    },
  );
  return { entries, treeHash: sha256Hex(canonicalizeJson(entries)) };
}

import { constants } from "node:fs";
import type { Stats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const SHA256_RE = /^[0-9a-f]{64}$/;

const SAFE_OPEN_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

/** Ordered allowlist of inner M2 repair fixture IDs. */
export const INNER_FIXTURE_IDS = [
  "inclusive-date-filter",
  "stable-dedupe",
  "csv-quoted-fields",
  "cli-exit-status",
] as const;

/** Allowed single editable relative path for each inner fixture. */
export const INNER_ALLOWED_PATHS: Readonly<Record<InnerFixtureId, string>> = {
  "inclusive-date-filter": "src/filter.js",
  "stable-dedupe": "src/dedupe.js",
  "csv-quoted-fields": "src/csv.js",
  "cli-exit-status": "src/cli.js",
};

/** Exact `eval.yaml` suite name for the inner smevals suite. */
export const INNER_EVAL_NAME = "magpie-m2-inner" as const;

const INNER_ID_SCHEMA = z.enum(INNER_FIXTURE_IDS);
const SHA256_SCHEMA = z.string().regex(SHA256_RE);

const EVAL_YAML_SCHEMA = z.strictObject({
  name: z.literal(INNER_EVAL_NAME),
  description: z.string().min(1),
});

const TASK_YAML_SCHEMA = z.strictObject({
  name: INNER_ID_SCHEMA,
  fixture: INNER_ID_SCHEMA,
  prompt: z.string().min(1),
});

const TREE_ENTRY_SCHEMA = z.discriminatedUnion("type", [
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

const FIXTURE_RECORD_SCHEMA = z.strictObject({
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

const FIXTURES_MANIFEST_SCHEMA = z.strictObject({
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

/** Union of the four pinned inner fixture identifiers. */
export type InnerFixtureId = (typeof INNER_FIXTURE_IDS)[number];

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

/** Options for staging a verified public fixture copy into a destination dir. */
export type StagePublicFixtureOptions = {
  fixture: Readonly<Fixture>;
  destination: string;
};

/** Compares two strings by UTF-16 code units for deterministic ordering. */
function _compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

/** Converts a relative path strictly inside `rootDir` to POSIX separators. */
function _toPosixRelative(rootDir: string, target: string): string {
  const rel = relative(rootDir, target);
  if (
    rel === "" ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new Error(`Fixture path escapes root: ${rel}`);
  }
  return rel.split(sep).join("/");
}

/** Reads a non-symlink regular file without reopening its path. */
async function _readRegularFile(
  filePath: string,
  expectedStats: Stats,
  label: string,
): Promise<Buffer> {
  const handle = await open(filePath, SAFE_OPEN_FLAGS);
  try {
    const fdStats = await handle.stat();
    if (
      !fdStats.isFile() ||
      fdStats.dev !== expectedStats.dev ||
      fdStats.ino !== expectedStats.ino
    ) {
      throw new Error(`${label} changed or is not a regular file.`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** Asserts `dirPath` is a non-symlink regular directory with no symlinked ancestors. */
async function _assertCanonicalDirectory(
  dirPath: string,
  label: string,
): Promise<void> {
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} must be a regular non-symlink directory.`);
  }
  const canonical = await realpath(dirPath);
  if (canonical !== dirPath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
}

/** Stats and reads a verified regular non-symlink file, returning bytes and mode. */
async function _statAndReadFile(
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
  const bytes = await _readRegularFile(filePath, stats, label);
  return { bytes, mode: stats.mode & 0o777, sha256: sha256Hex(bytes) };
}

/** Recursively walks `currentDir`, refusing symlinks and special files. */
async function _walkTreeEntries(
  rootDir: string,
  currentDir: string,
): Promise<TreeEntryDigest[]> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const sorted = [...entries].sort((left, right) => {
    return _compareCodeUnits(left.name, right.name);
  });
  const nested = await Promise.all(
    sorted.map(async (entry): Promise<TreeEntryDigest[]> => {
      const fullPath = join(currentDir, entry.name);
      const relPosix = _toPosixRelative(rootDir, fullPath);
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
        const bytes = await _readRegularFile(
          fullPath,
          stats,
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
      return _compareCodeUnits(left.path, right.path);
    },
  );
  return { entries, treeHash: sha256Hex(canonicalizeJson(entries)) };
}

/** Reads and validates `evals/magpie/inner/eval.yaml`. */
async function _loadEvalYaml(
  innerRoot: string,
): Promise<{ evalYamlHash: string }> {
  const file = await _statAndReadFile(
    join(innerRoot, "eval.yaml"),
    "inner eval.yaml",
  );
  const parsed = EVAL_YAML_SCHEMA.safeParse(
    parseYaml(file.bytes.toString("utf8")),
  );
  if (!parsed.success) {
    throw new Error("evals/magpie/inner/eval.yaml failed schema validation.");
  }
  return { evalYamlHash: file.sha256 };
}

/** Reads and validates a single `tasks/<id>.yaml` file. */
async function _loadTaskYaml(
  innerRoot: string,
  id: InnerFixtureId,
): Promise<{ prompt: string; taskYamlHash: string; taskYamlPath: string }> {
  const taskYamlPath = join(innerRoot, "tasks", `${id}.yaml`);
  const file = await _statAndReadFile(taskYamlPath, `task YAML ${id}`);
  const parsed = TASK_YAML_SCHEMA.safeParse(
    parseYaml(file.bytes.toString("utf8")),
  );
  if (
    !parsed.success ||
    parsed.data.name !== id ||
    parsed.data.fixture !== id
  ) {
    throw new Error(
      `Task YAML for ${id} failed schema or identity validation.`,
    );
  }
  return {
    prompt: parsed.data.prompt,
    taskYamlHash: file.sha256,
    taskYamlPath,
  };
}

type AssembleFixtureRecordOptions = {
  id: InnerFixtureId;
  allowedPath: string;
  prompt: string;
  taskYamlHash: string;
  publicTree: Readonly<{ entries: TreeEntryDigest[]; treeHash: string }>;
  hiddenFile: Readonly<{ mode: number; sha256: string }>;
  referenceHash: string;
};

/** Extracts required `test/public.test.js` entry and verifies `allowedPath` exists. */
function _findRequiredPublicTest(
  id: InnerFixtureId,
  allowedPath: string,
  entries: readonly TreeEntryDigest[],
): { mode: number; sha256: string } {
  const publicTest = entries.find((entry) => {
    return entry.path === "test/public.test.js" && entry.type === "file";
  });
  if (publicTest === undefined || publicTest.type !== "file") {
    throw new Error(`Fixture ${id} is missing test/public.test.js.`);
  }
  const hasAllowed = entries.some((entry) => {
    return entry.path === allowedPath && entry.type === "file";
  });
  if (!hasAllowed) {
    throw new Error(`Fixture ${id} is missing allowed file ${allowedPath}.`);
  }
  return { mode: publicTest.mode, sha256: publicTest.sha256 };
}

/** Validates required public entries and computes deterministic fixture hashes. */
function _assembleFixtureRecord(
  options: Readonly<AssembleFixtureRecordOptions>,
): FixtureManifestRecord {
  const { id, allowedPath, prompt, taskYamlHash, publicTree, hiddenFile } =
    options;
  const publicTest = _findRequiredPublicTest(
    id,
    allowedPath,
    publicTree.entries,
  );
  const promptHash = sha256Hex(prompt);
  const verifierHash = sha256Hex(
    canonicalizeJson({
      hidden: { mode: hiddenFile.mode, sha256: hiddenFile.sha256 },
      publicTest,
    }),
  );
  const taskDigest = sha256Hex(
    canonicalizeJson({
      id,
      allowedPath,
      promptHash,
      taskYamlHash,
      publicTreeHash: publicTree.treeHash,
      verifierHash,
      referenceHash: options.referenceHash,
    }),
  );
  return FIXTURE_RECORD_SCHEMA.parse({
    id,
    allowedPath,
    promptHash,
    promptBytes: Buffer.byteLength(prompt, "utf8"),
    taskYamlHash,
    publicTreeHash: publicTree.treeHash,
    publicTree: publicTree.entries,
    publicTestHash: publicTest.sha256,
    hiddenHash: hiddenFile.sha256,
    verifierHash,
    referenceHash: options.referenceHash,
    taskDigest,
  });
}

/** Computes the unverified record and paths for one inner fixture. */
async function _computeFixtureRecord(
  innerRoot: string,
  id: InnerFixtureId,
): Promise<{
  record: FixtureManifestRecord;
  prompt: string;
  publicDir: string;
  hiddenPath: string;
  referencePath: string;
  taskYamlPath: string;
}> {
  const allowedPath = INNER_ALLOWED_PATHS[id];
  const fileName = allowedPath.split("/").pop() ?? "";
  const publicDir = join(innerRoot, "fixtures", id);
  const hiddenPath = join(innerRoot, "hidden", `${id}.test.mjs`);
  const referencePath = join(innerRoot, "reference", id, fileName);
  await _assertCanonicalDirectory(publicDir, `public fixture directory ${id}`);
  const [taskYaml, publicTree, hiddenFile, referenceFile] = await Promise.all([
    _loadTaskYaml(innerRoot, id),
    hashDirectoryTree(publicDir),
    _statAndReadFile(hiddenPath, `hidden test ${id}`),
    _statAndReadFile(referencePath, `reference ${id}`),
  ]);
  const record = _assembleFixtureRecord({
    id,
    allowedPath,
    prompt: taskYaml.prompt,
    taskYamlHash: taskYaml.taskYamlHash,
    publicTree,
    hiddenFile,
    referenceHash: referenceFile.sha256,
  });
  return {
    record,
    prompt: taskYaml.prompt,
    publicDir,
    hiddenPath,
    referencePath,
    taskYamlPath: taskYaml.taskYamlPath,
  };
}

/**
 * Computes the complete `evals/magpie/inner/fixtures.v1.json` manifest from
 * formatted fixture files under `root` without writing to disk.
 *
 * @param root Repository root directory.
 * @returns Validated manifest object.
 */
export async function buildFixturesManifest(
  root = DEFAULT_REPO_ROOT,
): Promise<FixturesManifest> {
  const realRoot = await realpath(root);
  const innerRoot = join(realRoot, "evals", "magpie", "inner");
  const [{ evalYamlHash }, computed] = await Promise.all([
    _loadEvalYaml(innerRoot),
    Promise.all(
      INNER_FIXTURE_IDS.map((id) => {
        return _computeFixtureRecord(innerRoot, id);
      }),
    ),
  ]);
  const fixtures = Object.fromEntries(
    computed.map((item) => {
      return [item.record.id, item.record] as const;
    }),
  ) as Record<InnerFixtureId, FixtureManifestRecord>;
  return FIXTURES_MANIFEST_SCHEMA.parse({
    schemaVersion: 1,
    evalName: INNER_EVAL_NAME,
    evalYamlHash,
    orderedIds: [...INNER_FIXTURE_IDS],
    fixtures,
  });
}

/** Reads and validates `evals/magpie/inner/fixtures.v1.json`. */
async function _readFixturesManifest(
  innerRoot: string,
): Promise<FixturesManifest> {
  const file = await _statAndReadFile(
    join(innerRoot, "fixtures.v1.json"),
    "fixtures.v1.json",
  );
  const parsed = FIXTURES_MANIFEST_SCHEMA.safeParse(
    JSON.parse(file.bytes.toString("utf8")),
  );
  if (!parsed.success) {
    throw new Error("evals/magpie/inner/fixtures.v1.json failed validation.");
  }
  return parsed.data;
}

/**
 * Loads and cryptographically verifies one pinned inner fixture against
 * `evals/magpie/inner/fixtures.v1.json`, `eval.yaml`, and `tasks/<id>.yaml`.
 *
 * @param id Allowlisted inner fixture identifier.
 * @param root Optional repository root (defaults to current workspace).
 * @returns Verified fixture metadata, prompt, hashes, and canonical paths.
 */
export async function loadFixture(
  id: string,
  root = DEFAULT_REPO_ROOT,
): Promise<Fixture> {
  const parsedId = INNER_ID_SCHEMA.safeParse(id);
  if (!parsedId.success) {
    throw new Error(`Unknown inner fixture ID: ${id}`);
  }
  const realRoot = await realpath(root);
  const innerRoot = join(realRoot, "evals", "magpie", "inner");
  const [manifest, evalMeta, computed] = await Promise.all([
    _readFixturesManifest(innerRoot),
    _loadEvalYaml(innerRoot),
    _computeFixtureRecord(innerRoot, parsedId.data),
  ]);
  if (manifest.evalYamlHash !== evalMeta.evalYamlHash) {
    throw new Error("Inner eval.yaml hash does not match fixtures.v1.json.");
  }
  const expected = manifest.fixtures[parsedId.data];
  if (canonicalizeJson(computed.record) !== canonicalizeJson(expected)) {
    throw new Error(
      `Inner fixture ${parsedId.data} drifted from fixtures.v1.json.`,
    );
  }
  return {
    id: computed.record.id,
    prompt: computed.prompt,
    promptHash: computed.record.promptHash,
    allowedPath: computed.record.allowedPath,
    publicTreeHash: computed.record.publicTreeHash,
    publicTree: computed.record.publicTree,
    verifierHash: computed.record.verifierHash,
    hiddenHash: computed.record.hiddenHash,
    referenceHash: computed.record.referenceHash,
    taskYamlHash: computed.record.taskYamlHash,
    taskDigest: computed.record.taskDigest,
    publicDir: computed.publicDir,
    hiddenPath: computed.hiddenPath,
    referencePath: computed.referencePath,
    taskYamlPath: computed.taskYamlPath,
  };
}

/**
 * Loads and verifies all four inner fixtures in fixed schedule order.
 *
 * @param root Optional repository root.
 * @returns Ordered array of verified `Fixture` objects.
 */
export async function loadAllFixtures(
  root = DEFAULT_REPO_ROOT,
): Promise<Fixture[]> {
  return Promise.all(
    INNER_FIXTURE_IDS.map((id) => {
      return loadFixture(id, root);
    }),
  );
}

/** Copies one verified regular public fixture file and enforces its exact mode. */
async function _stagePublicFile(
  publicDir: string,
  destination: string,
  entry: Readonly<Extract<TreeEntryDigest, { type: "file" }>>,
): Promise<void> {
  const src = join(publicDir, ...entry.path.split("/"));
  const dst = join(destination, ...entry.path.split("/"));
  const data = await _statAndReadFile(src, `public fixture ${entry.path}`);
  if (data.sha256 !== entry.sha256) {
    throw new Error(
      `Public fixture file changed during staging: ${entry.path}`,
    );
  }
  await writeFile(dst, data.bytes, { flag: "wx", mode: entry.mode });
  await chmod(dst, entry.mode);
}

/** Copies only validated public files/dirs into `destination` and verifies hash. */
export async function stagePublicFixture(
  options: Readonly<StagePublicFixtureOptions>,
): Promise<void> {
  const { fixture, destination } = options;
  await mkdir(destination, { recursive: false, mode: 0o755 });
  await chmod(destination, 0o755);
  const dirs = fixture.publicTree.filter((entry) => {
    return entry.type === "dir";
  });
  await dirs.reduce(async (previous, entry) => {
    await previous;
    const dirPath = join(destination, ...entry.path.split("/"));
    await mkdir(dirPath, { recursive: false, mode: entry.mode });
    await chmod(dirPath, entry.mode);
  }, Promise.resolve());
  const files = fixture.publicTree.filter((entry) => {
    return entry.type === "file";
  });
  await Promise.all(
    files.map((entry) => {
      return _stagePublicFile(fixture.publicDir, destination, entry);
    }),
  );
  const staged = await hashDirectoryTree(destination);
  if (staged.treeHash !== fixture.publicTreeHash) {
    throw new Error(`Staged public fixture hash mismatch for ${fixture.id}.`);
  }
}

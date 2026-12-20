import { chmod, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";
import { assertCanonicalDirectory } from "../shared/fsNoFollow.ts";
import {
  EVAL_YAML_SCHEMA,
  FIXTURE_RECORD_SCHEMA,
  FIXTURES_MANIFEST_SCHEMA,
  hashDirectoryTree,
  INNER_ALLOWED_PATHS,
  INNER_EVAL_NAME,
  INNER_FIXTURE_IDS,
  INNER_ID_SCHEMA,
  statAndReadFixtureFile,
  TASK_YAML_SCHEMA,
} from "./fixtureTree.ts";
import type {
  Fixture,
  FixtureManifestRecord,
  FixturesManifest,
  InnerFixtureId,
  StagePublicFixtureOptions,
  TreeEntryDigest,
} from "./fixtureTree.ts";

export {
  hashDirectoryTree,
  INNER_ALLOWED_PATHS,
  INNER_EVAL_NAME,
  INNER_FIXTURE_IDS,
} from "./fixtureTree.ts";
export type {
  Fixture,
  FixtureManifestRecord,
  FixturesManifest,
  InnerFixtureId,
  StagePublicFixtureOptions,
  TreeEntryDigest,
} from "./fixtureTree.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");

type AssembleFixtureRecordOptions = {
  id: InnerFixtureId;
  allowedPath: string;
  prompt: string;
  taskYamlHash: string;
  publicTree: Readonly<{ entries: TreeEntryDigest[]; treeHash: string }>;
  hiddenFile: Readonly<{ mode: number; sha256: string }>;
  referenceHash: string;
};

/** Reads and validates `evals/magpie/inner/eval.yaml`. */
async function _loadEvalYaml(
  innerRoot: string,
): Promise<{ evalYamlHash: string }> {
  const file = await statAndReadFixtureFile(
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
  const file = await statAndReadFixtureFile(taskYamlPath, `task YAML ${id}`);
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

/** Extracts `test/public.test.js` entry and verifies `allowedPath` exists. */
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

/** Validates required public entries and computes deterministic hashes. */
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
async function _buildFixtureRecord(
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
  await assertCanonicalDirectory(publicDir, `public fixture directory ${id}`);
  const [taskYaml, publicTree, hiddenFile, referenceFile] = await Promise.all([
    _loadTaskYaml(innerRoot, id),
    hashDirectoryTree(publicDir),
    statAndReadFixtureFile(hiddenPath, `hidden test ${id}`),
    statAndReadFixtureFile(referencePath, `reference ${id}`),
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
  const [
    { evalYamlHash },
    inclusiveDateFilter,
    stableDedupe,
    csvQuotedFields,
    cliExitStatus,
  ] = await Promise.all([
    _loadEvalYaml(innerRoot),
    _buildFixtureRecord(innerRoot, "inclusive-date-filter"),
    _buildFixtureRecord(innerRoot, "stable-dedupe"),
    _buildFixtureRecord(innerRoot, "csv-quoted-fields"),
    _buildFixtureRecord(innerRoot, "cli-exit-status"),
  ]);
  const fixtures: Record<InnerFixtureId, FixtureManifestRecord> = {
    "inclusive-date-filter": inclusiveDateFilter.record,
    "stable-dedupe": stableDedupe.record,
    "csv-quoted-fields": csvQuotedFields.record,
    "cli-exit-status": cliExitStatus.record,
  };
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
  const file = await statAndReadFixtureFile(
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
    _buildFixtureRecord(innerRoot, parsedId.data),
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

/** Copies one verified regular public fixture file and enforces its mode. */
async function _stagePublicFile(
  publicDir: string,
  destination: string,
  entry: Readonly<Extract<TreeEntryDigest, { type: "file" }>>,
): Promise<void> {
  const src = join(publicDir, ...entry.path.split("/"));
  const dst = join(destination, ...entry.path.split("/"));
  const data = await statAndReadFixtureFile(
    src,
    `public fixture ${entry.path}`,
  );
  if (data.sha256 !== entry.sha256) {
    throw new Error(
      `Public fixture file changed during staging: ${entry.path}`,
    );
  }
  await writeFile(dst, data.bytes, { flag: "wx", mode: entry.mode });
  await chmod(dst, entry.mode);
}

/** Copies validated public files/dirs into `destination` and checks hash. */
export async function stagePublicFixture(
  options: Readonly<StagePublicFixtureOptions>,
): Promise<void> {
  const { fixture, destination } = options;
  await mkdir(destination, { recursive: false, mode: 0o755 });
  await chmod(destination, 0o755);
  const dirs = fixture.publicTree.filter((entry) => {
    return entry.type === "dir";
  });
  for (const entry of dirs) {
    const dirPath = join(destination, ...entry.path.split("/"));
    await mkdir(dirPath, { recursive: false, mode: entry.mode });
    await chmod(dirPath, entry.mode);
  }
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

import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { EVAL_NODE_PATH } from "../barePi/barePi.ts";
import { sha256Hex } from "../baseline/baseline.ts";
import {
  assertCanonicalDirectory,
  getErrorCode,
  readRegularNoFollow,
  writeAtomicPrivateFile,
} from "../shared/fsNoFollow.ts";
import { buildDockerControlArgv } from "../supervisor/docker.ts";
import type { SupervisorDockerDriver } from "../supervisor/docker.ts";
import { stopSlot } from "../supervisor/supervisor.ts";
import {
  DOCKER_INSPECT_OUTPUT_SCHEMA,
  MAX_INSPECT_BUFFER_BYTES,
  MAX_SUBMISSION_BYTES,
} from "./innerGradeTypes.ts";
import type {
  ContainerTreeEntry,
  ContainerTreeInspection,
  SnapshotDriver,
} from "./innerGradeTypes.ts";

const execFileAsync = promisify(execFile);

/** Asserts `dirPath` is an absolute, traversal-free canonical directory. */
export async function assertAbsoluteCanonicalDir(
  dirPath: string,
  label: string,
): Promise<string> {
  if (dirPath === "" || dirPath.includes("\0") || !isAbsolute(dirPath)) {
    throw new Error(`${label} must be a non-empty absolute path.`);
  }
  if (dirPath.split(/[/\\]/).includes("..")) {
    throw new Error(`${label} must not contain parent traversal segments.`);
  }
  return assertCanonicalDirectory(dirPath, label);
}

/** Atomically writes `bytes` to `dir/fileName` without overwriting symlinks. */
export async function writeSafePrivateFile(
  dir: string,
  fileName: string,
  bytes: Uint8Array,
): Promise<void> {
  const targetPath = join(dir, fileName);
  const existing = await lstat(targetPath).catch((error: unknown) => {
    if (getErrorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  });
  if (
    existing !== undefined &&
    (existing.isSymbolicLink() || !existing.isFile())
  ) {
    throw new Error(`Refusing to overwrite non-regular file ${fileName}.`);
  }
  await writeAtomicPrivateFile(targetPath, bytes);
}

/** Classifies a `Stats` object into a strict `ContainerTreeEntry["type"]`. */
function _classifyStatsType(stats: Stats): ContainerTreeEntry["type"] {
  if (stats.isSymbolicLink()) {
    return "symlink";
  }
  if (stats.isFile()) {
    return "file";
  }
  if (stats.isDirectory()) {
    return "dir";
  }
  if (stats.isFIFO()) {
    return "fifo";
  }
  if (stats.isSocket()) {
    return "socket";
  }
  if (stats.isBlockDevice()) {
    return "block";
  }
  if (stats.isCharacterDevice()) {
    return "char";
  }
  return "other";
}

type InspectLocalEntryOptions = {
  rootDir: string;
  fullPath: string;
  allowedPath: string;
  captureAllowed: (bytes: Buffer) => void;
};

/** Reads and hashes a non-aliased regular file, capturing allowed bytes. */
async function _readHashedLocalFile(
  options: Readonly<InspectLocalEntryOptions>,
  baseEntry: Readonly<ContainerTreeEntry>,
): Promise<ContainerTreeEntry> {
  const bytes = await readRegularNoFollow(
    options.fullPath,
    `container entry ${baseEntry.path}`,
  );
  if (baseEntry.path === options.allowedPath) {
    options.captureAllowed(bytes);
  }
  return { ...baseEntry, bytes: bytes.byteLength, sha256: sha256Hex(bytes) };
}

/** Reads a local regular file, returning unhashed entry on EACCES/EPERM. */
async function _tryReadHashedLocalFile(
  options: Readonly<InspectLocalEntryOptions>,
  baseEntry: Readonly<ContainerTreeEntry>,
): Promise<ContainerTreeEntry[]> {
  try {
    return [await _readHashedLocalFile(options, baseEntry)];
  } catch (error: unknown) {
    const code = getErrorCode(error);
    if (code === "EACCES" || code === "EPERM") {
      return [baseEntry];
    }
    throw error;
  }
}

/** Inspects a single non-symlink entry without following links. */
async function _inspectLocalEntry(
  options: Readonly<InspectLocalEntryOptions>,
): Promise<ContainerTreeEntry[]> {
  const relativePosix = relative(options.rootDir, options.fullPath)
    .split(sep)
    .join("/");
  let stats: Stats;
  try {
    stats = await lstat(options.fullPath);
  } catch (error: unknown) {
    const code = getErrorCode(error);
    if (code === "EACCES" || code === "EPERM") {
      return [{ path: relativePosix, type: "other", mode: 0, nlink: 0 }];
    }
    throw error;
  }
  const type = _classifyStatsType(stats);
  const baseEntry: ContainerTreeEntry = {
    path: relativePosix,
    type,
    mode: stats.mode & 0o777,
    nlink: stats.nlink,
    dev: stats.dev,
    ino: stats.ino,
  };
  if (type === "dir") {
    const children = await _walkLocalTree(
      options.rootDir,
      options.fullPath,
      options.allowedPath,
      options.captureAllowed,
    );
    return [baseEntry, ...children];
  }
  if (
    type !== "file" ||
    stats.nlink !== 1 ||
    stats.size > MAX_SUBMISSION_BYTES
  ) {
    return [baseEntry];
  }
  return _tryReadHashedLocalFile(options, baseEntry);
}

/** Recursively walks `currentDir` without following symlinks. */
async function _walkLocalTree(
  rootDir: string,
  currentDir: string,
  allowedPath: string,
  captureAllowed: (bytes: Buffer) => void,
): Promise<ContainerTreeEntry[]> {
  let dirents;
  try {
    dirents = await readdir(currentDir, { withFileTypes: true });
  } catch (error: unknown) {
    const code = getErrorCode(error);
    if (code === "EACCES" || code === "EPERM") {
      return [];
    }
    throw error;
  }
  const sorted = [...dirents].sort((left, right) => {
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
  });
  const nested = await Promise.all(
    sorted.map((entry) => {
      return _inspectLocalEntry({
        rootDir,
        fullPath: join(currentDir, entry.name),
        allowedPath,
        captureAllowed,
      });
    }),
  );
  return nested.flat();
}

/**
 * Inspects a local directory tree without following symlinks or hard links,
 * capturing regular bytes only for `allowedPath`.
 *
 * @param rootDir Canonical root directory representing `/app`.
 * @param allowedPath Sole editable relative POSIX path.
 * @returns Full tree inventory and optional validated bytes for `allowedPath`.
 */
export async function inspectLocalDirectoryTree(
  rootDir: string,
  allowedPath: string,
): Promise<ContainerTreeInspection> {
  const canonicalRoot = await assertAbsoluteCanonicalDir(
    rootDir,
    "container root",
  );
  let allowedFileBytes: Buffer | undefined;
  const entries = await _walkLocalTree(
    canonicalRoot,
    canonicalRoot,
    allowedPath,
    (bytes) => {
      allowedFileBytes = bytes;
    },
  );
  return { entries, allowedFileBytes };
}

/** Container-side read-only Node inspector script (never runs `/app` code). */
export const CONTAINER_TREE_INSPECT_SCRIPT = [
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  'const crypto = require("node:crypto");',
  "const root = process.argv[1];",
  "const allowed = process.argv[2];",
  `const maxBytes = ${MAX_SUBMISSION_BYTES};`,
  "const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);",
  "const entries = [];",
  "let allowedFileBase64 = null;",
  "const isPermErr = (error) => Boolean(error && (error.code === 'EACCES' || error.code === 'EPERM'));",
  "const classify = (stats) => stats.isSymbolicLink() ? 'symlink' : stats.isFile() ? 'file' : stats.isDirectory() ? 'dir' : stats.isFIFO() ? 'fifo' : stats.isSocket() ? 'socket' : stats.isBlockDevice() ? 'block' : stats.isCharacterDevice() ? 'char' : 'other';",
  "const walk = (currentDir) => {",
  "  let names;",
  "  try { names = fs.readdirSync(currentDir).sort(); } catch (error) { if (isPermErr(error)) return; throw error; }",
  "  for (const name of names) {",
  "    const fullPath = path.join(currentDir, name);",
  "    const relPath = path.relative(root, fullPath).split(path.sep).join('/');",
  "    let entryStats;",
  "    try { entryStats = fs.lstatSync(fullPath); } catch (error) { if (isPermErr(error)) { entries.push({ path: relPath, type: 'other', mode: 0, nlink: 0 }); continue; } throw error; }",
  "    const type = classify(entryStats);",
  "    const entryRecord = { path: relPath, type, mode: entryStats.mode & 0o777, nlink: entryStats.nlink, dev: entryStats.dev, ino: entryStats.ino };",
  "    if (type === 'dir') { entries.push(entryRecord); walk(fullPath); continue; }",
  "    if (type === 'file' && entryStats.nlink === 1 && entryStats.size <= maxBytes) {",
  "      let fileDescriptor;",
  "      try { fileDescriptor = fs.openSync(fullPath, flags); } catch (error) { if (isPermErr(error)) { entries.push(entryRecord); continue; } throw error; }",
  "      try {",
  "        const fdStats = fs.fstatSync(fileDescriptor);",
  "        if (fdStats.isFile() && fdStats.dev === entryStats.dev && fdStats.ino === entryStats.ino && fdStats.nlink === 1) {",
  "          const outputBuffer = fs.readFileSync(fileDescriptor);",
  "          entryRecord.bytes = outputBuffer.byteLength;",
  "          entryRecord.sha256 = crypto.createHash('sha256').update(outputBuffer).digest('hex');",
  "          if (relPath === allowed) { allowedFileBase64 = outputBuffer.toString('base64'); }",
  "        }",
  "      } finally { fs.closeSync(fileDescriptor); }",
  "    }",
  "    entries.push(entryRecord);",
  "  }",
  "};",
  "walk(root);",
  "process.stdout.write(JSON.stringify({ entries, allowedFileBase64 }));",
].join("\n");

/** Builds the default Docker `SnapshotDriver` via `stopSlot`/`docker exec`. */
export function createDefaultSnapshotDriver(
  supervisorDriver?: Readonly<SupervisorDockerDriver>,
): SnapshotDriver {
  return {
    confirmStopped: async (containerId) => {
      await stopSlot(containerId, { driver: supervisorDriver });
    },
    inspectContainerTree: async (containerId, allowedPath) => {
      const argv = buildDockerControlArgv(containerId, [
        EVAL_NODE_PATH,
        "-e",
        CONTAINER_TREE_INSPECT_SCRIPT,
        "/app",
        allowedPath,
      ]);
      const { stdout } = await execFileAsync("docker", argv, {
        maxBuffer: MAX_INSPECT_BUFFER_BYTES,
      });
      const parsed = DOCKER_INSPECT_OUTPUT_SCHEMA.parse(JSON.parse(stdout));
      return {
        entries: parsed.entries,
        allowedFileBytes:
          parsed.allowedFileBase64 === null
            ? undefined
            : Buffer.from(parsed.allowedFileBase64, "base64"),
      };
    },
  };
}

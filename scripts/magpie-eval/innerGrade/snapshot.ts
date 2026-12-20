import { chmod, mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "../baseline/baseline.ts";
import { loadFixture } from "../fixtures/fixtures.ts";
import type { Fixture, TreeEntryDigest } from "../fixtures/fixtures.ts";
import { getErrorCode, readRegularNoFollow } from "../shared/fsNoFollow.ts";
import {
  CONTAINER_ID_RE,
  MAX_SUBMISSION_BYTES,
  SNAPSHOT_BYTES_FILE,
  SNAPSHOT_DIR_NAME,
  SNAPSHOT_META_FILE,
  SNAPSHOT_RECORD_SCHEMA,
} from "./innerGradeTypes.ts";
import type {
  ContainerTreeEntry,
  ContainerTreeInspection,
  ScopeViolationCode,
  SnapshotFixtureOptions,
  SnapshotRecord,
} from "./innerGradeTypes.ts";
import {
  assertAbsoluteCanonicalDir,
  createDefaultSnapshotDriver,
  writeSafePrivateFile,
} from "./treeInspect.ts";

/** Returns true iff `relPath` is a safe clean relative POSIX path in `/app`. */
function _isSafeRelativePosixPath(relPath: string): boolean {
  if (
    relPath === "" ||
    relPath.startsWith("/") ||
    relPath.endsWith("/") ||
    relPath.includes("\\") ||
    relPath.includes("\0")
  ) {
    return false;
  }
  return relPath.split("/").every((segment) => {
    return segment !== "" && segment !== "." && segment !== "..";
  });
}

/** Checks entry-level safety (escapes, symlinks, special files, hard links). */
function _collectEntrySafetyViolations(
  entries: readonly ContainerTreeEntry[],
  violations: Set<ScopeViolationCode>,
): Map<string, ContainerTreeEntry> {
  const byPath = new Map<string, ContainerTreeEntry>();
  const seenInodes = new Set<string>();
  entries.forEach((entry) => {
    if (!_isSafeRelativePosixPath(entry.path)) {
      violations.add("path_escape");
      return;
    }
    if (byPath.has(entry.path)) {
      violations.add("added_path");
    }
    byPath.set(entry.path, entry);
    if (entry.type === "symlink") {
      violations.add("symlink_forbidden");
    } else if (entry.type !== "file" && entry.type !== "dir") {
      violations.add("special_file");
    }
    if (entry.type === "file" && entry.nlink > 1) {
      violations.add("hard_link_alias");
    }
    if (entry.dev !== undefined && entry.ino !== undefined) {
      const inodeKey = `${entry.dev}:${entry.ino}`;
      if (seenInodes.has(inodeKey)) {
        violations.add("hard_link_alias");
      }
      seenInodes.add(inodeKey);
    }
  });
  return byPath;
}

/** Compares one inspected entry against the pinned `fixture.publicTree`. */
function _compareEntryAgainstExpected(
  expected: Readonly<TreeEntryDigest>,
  actual: Readonly<ContainerTreeEntry> | undefined,
  allowedPath: string,
  violations: Set<ScopeViolationCode>,
): void {
  if (actual === undefined) {
    violations.add("removed_path");
    return;
  }
  if (actual.type !== expected.type) {
    violations.add("type_mismatch");
    return;
  }
  if (actual.mode !== expected.mode) {
    violations.add("mode_changed");
  }
  if (expected.type === "file" && expected.path !== allowedPath) {
    if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) {
      violations.add("uneditable_file_modified");
    }
  }
}

/** Validates complete stopped container tree against the pinned inventory. */
function _validateContainerTree(
  fixture: Readonly<Fixture>,
  inspection: Readonly<ContainerTreeInspection>,
): {
  violations: ScopeViolationCode[];
  allowedEntry?: ContainerTreeEntry;
} {
  const violations = new Set<ScopeViolationCode>();
  const byPath = _collectEntrySafetyViolations(inspection.entries, violations);
  const expectedPaths = new Set(
    fixture.publicTree.map((item) => {
      return item.path;
    }),
  );
  byPath.forEach((_entry, relPath) => {
    if (!expectedPaths.has(relPath)) {
      violations.add("added_path");
    }
  });
  fixture.publicTree.forEach((expected) => {
    _compareEntryAgainstExpected(
      expected,
      byPath.get(expected.path),
      fixture.allowedPath,
      violations,
    );
  });
  const allowedEntry = byPath.get(fixture.allowedPath);
  const bytes = inspection.allowedFileBytes;
  if (
    allowedEntry === undefined ||
    allowedEntry.type !== "file" ||
    bytes === undefined ||
    bytes.byteLength > MAX_SUBMISSION_BYTES ||
    allowedEntry.sha256 !== sha256Hex(bytes)
  ) {
    violations.add("submission_invalid");
  }
  return { violations: [...violations].sort(), allowedEntry };
}

/** Ensures private `0700` `.magpie-snapshot` directory exists in `runDir`. */
async function _ensureSnapshotDir(runDir: string): Promise<string> {
  const snapshotDir = join(runDir, SNAPSHOT_DIR_NAME);
  await mkdir(snapshotDir, { recursive: false, mode: 0o700 }).catch(
    (error: unknown) => {
      if (getErrorCode(error) !== "EEXIST") {
        throw error;
      }
    },
  );
  await chmod(snapshotDir, 0o700);
  return assertAbsoluteCanonicalDir(snapshotDir, "snapshot scratch directory");
}

/** Writes a scope-failure snapshot record with no submission bytes. */
async function _writeScopeFailureSnapshot(
  snapshotDir: string,
  fixture: Readonly<Fixture>,
  violations: readonly ScopeViolationCode[],
): Promise<void> {
  await unlink(join(snapshotDir, SNAPSHOT_BYTES_FILE)).catch(() => {});
  const record: SnapshotRecord = SNAPSHOT_RECORD_SCHEMA.parse({
    schemaVersion: 1,
    id: fixture.id,
    allowedPath: fixture.allowedPath,
    publicTreeHash: fixture.publicTreeHash,
    verifierHash: fixture.verifierHash,
    taskDigest: fixture.taskDigest,
    scopeValid: false,
    violations: [...violations],
  });
  await writeSafePrivateFile(
    snapshotDir,
    SNAPSHOT_META_FILE,
    Buffer.from(`${JSON.stringify(record, undefined, 2)}\n`, "utf8"),
  );
}

/** Writes validated regular submission bytes (0600) and metadata snapshot. */
async function _writeValidSnapshot(options: {
  snapshotDir: string;
  fixture: Readonly<Fixture>;
  submissionBytes: Uint8Array;
  submissionMode: number;
}): Promise<void> {
  const bytes = Buffer.from(options.submissionBytes);
  await writeSafePrivateFile(options.snapshotDir, SNAPSHOT_BYTES_FILE, bytes);
  const record: SnapshotRecord = SNAPSHOT_RECORD_SCHEMA.parse({
    schemaVersion: 1,
    id: options.fixture.id,
    allowedPath: options.fixture.allowedPath,
    publicTreeHash: options.fixture.publicTreeHash,
    verifierHash: options.fixture.verifierHash,
    taskDigest: options.fixture.taskDigest,
    scopeValid: true,
    violations: [],
    submissionSha256: sha256Hex(bytes),
    submissionBytes: bytes.byteLength,
    submissionMode: options.submissionMode,
  });
  await writeSafePrivateFile(
    options.snapshotDir,
    SNAPSHOT_META_FILE,
    Buffer.from(`${JSON.stringify(record, undefined, 2)}\n`, "utf8"),
  );
}

/**
 * Inspects a confirmed-stopped inner task container tree against the fixture's
 * pinned inventory without following links, rejecting escapes, symlinks,
 * hard links, special files, mode changes, and out-of-scope edits, then
 * persists validated regular bytes or an explicit scope failure to scratch.
 *
 * @param options Fixture ID, stopped container ID, runDir, and driver.
 */
export async function snapshotFixture(
  options: Readonly<SnapshotFixtureOptions>,
): Promise<void> {
  if (!CONTAINER_ID_RE.test(options.containerId)) {
    throw new Error(`Invalid container ID: ${options.containerId}`);
  }
  const fixture = await loadFixture(options.id, options.repoRoot);
  const canonicalRunDir = await assertAbsoluteCanonicalDir(
    options.runDir,
    "smevals run directory",
  );
  const driver =
    options.driver ?? createDefaultSnapshotDriver(options.supervisorDriver);
  await driver.confirmStopped(options.containerId);
  const inspection = await driver.inspectContainerTree(
    options.containerId,
    fixture.allowedPath,
  );
  const validated = _validateContainerTree(fixture, inspection);
  const snapshotDir = await _ensureSnapshotDir(canonicalRunDir);
  if (validated.violations.length > 0 || !inspection.allowedFileBytes) {
    await _writeScopeFailureSnapshot(
      snapshotDir,
      fixture,
      validated.violations,
    );
    return;
  }
  await _writeValidSnapshot({
    snapshotDir,
    fixture,
    submissionBytes: inspection.allowedFileBytes,
    submissionMode: validated.allowedEntry?.mode ?? 0o644,
  });
}

/** Checks that parsed `SnapshotRecord` matches `fixture` pins. */
function _snapshotMatchesFixture(
  record: Readonly<SnapshotRecord>,
  fixture: Readonly<Fixture>,
): boolean {
  return (
    record.id === fixture.id &&
    record.allowedPath === fixture.allowedPath &&
    record.publicTreeHash === fixture.publicTreeHash &&
    record.verifierHash === fixture.verifierHash &&
    record.taskDigest === fixture.taskDigest
  );
}

/** Reads and verifies `snapshot.json` and optional `submission.bin`. */
export async function readVerifiedSnapshot(
  runDir: string,
  fixture: Readonly<Fixture>,
): Promise<
  { ok: false } | { ok: true; record: SnapshotRecord; submissionBytes?: Buffer }
> {
  try {
    const canonicalRunDir = await assertAbsoluteCanonicalDir(runDir, "runDir");
    const snapshotDir = await assertAbsoluteCanonicalDir(
      join(canonicalRunDir, SNAPSHOT_DIR_NAME),
      "snapshotDir",
    );
    const metaBytes = await readRegularNoFollow(
      join(snapshotDir, SNAPSHOT_META_FILE),
      "snapshot.json",
    );
    const parsed = SNAPSHOT_RECORD_SCHEMA.safeParse(
      JSON.parse(metaBytes.toString("utf8")),
    );
    if (!parsed.success || !_snapshotMatchesFixture(parsed.data, fixture)) {
      return { ok: false };
    }
    if (!parsed.data.scopeValid) {
      return { ok: true, record: parsed.data };
    }
    const submissionBytes = await readRegularNoFollow(
      join(snapshotDir, SNAPSHOT_BYTES_FILE),
      "submission.bin",
    );
    if (
      submissionBytes.byteLength !== parsed.data.submissionBytes ||
      sha256Hex(submissionBytes) !== parsed.data.submissionSha256
    ) {
      return { ok: false };
    }
    return { ok: true, record: parsed.data, submissionBytes };
  } catch {
    return { ok: false };
  }
}

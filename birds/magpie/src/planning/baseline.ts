import { basename, dirname, join } from "node:path";
import { z } from "zod";
import {
  CHECKPOINT_MANIFEST_SCHEMA,
  MAX_CHECKPOINT_FILES,
  type CheckpointManifest,
} from "../guards/checkpoint/checkpoint.types.ts";
import {
  createPathCollisionTracker,
  validateRelativePathSegments,
} from "../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import {
  assertPrivateRealDirectory,
  assertPrivateRegularFileStats,
  assertValidStorageId,
} from "../guards/checkpoint/storageHelpers/storageHelpers.ts";
import {
  MAX_DECLARED_CHECKS,
  makeDeclarationDigestFromChecks,
  parseChecks,
  type Selection,
} from "../guards/evidence/declarations/declarationsHelpers.ts";
import {
  MAX_LEDGER_BYTES,
  extractRetainedSpills,
  makeEffectiveLedgerIo,
  readBoundedPrivateFile,
  verifyRetainedSpills,
  type EffectiveLedgerIo,
  type LedgerIo,
} from "../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import {
  LEDGER_FILENAME,
  LEDGER_RECORD_VERSION,
  MANIFEST_RELATIVE_PATH,
  RUN_RECORD_SCHEMA,
  decodeLedgerLines,
  isValidIsoTimestamp,
  type DeclaredSelection,
  type LedgerRecord,
  type ResultRecord,
  type RunRecord,
} from "../guards/evidence/recordsHelpers/recordsHelpers.ts";
import {
  assertCompleteStablePass,
  validateLedgerRecordSequence,
} from "../guards/evidence/recordValidationHelpers.ts";
import { getSafeRealDirectoryFromPath } from "../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import { areIdentitiesEqual } from "../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../guards/safety/safety.types.ts";
import { scanPlanTree, type DecimalFileIdentity } from "./workspace.ts";

const _MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const _RUN_ID_PATTERN = /^[0-9a-f]{16,64}$/;
const _CHECK_ID_PATTERN = /^[A-Za-z0-9_-]{1,48}$/;
const _SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const _SIGNED_DECIMAL_PATTERN = /^(?:0|-?[1-9][0-9]*)$/;
const _UNSIGNED_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]*)$/;

const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

const _NONNEGATIVE_SAFE_INT = z
  .number()
  .int()
  .nonnegative()
  .safe()
  .refine((value) => {
    return !Object.is(value, -0);
  });

/** Strict Zod schema for decimal string `(dev, ino)` filesystem identities. */
export const DECIMAL_FILE_IDENTITY_SCHEMA: z.ZodType<DecimalFileIdentity> =
  z.strictObject({
    dev: z.string().regex(_SIGNED_DECIMAL_PATTERN),
    ino: z.string().regex(_UNSIGNED_DECIMAL_PATTERN),
  });

/** Strict Zod schema for one pinned private M5 artifact file. */
export const PINNED_BASELINE_FILE_SCHEMA: z.ZodType<PinnedBaselineFile> =
  z.strictObject({
    identity: DECIMAL_FILE_IDENTITY_SCHEMA,
    sha256: z.string().regex(_SHA256_HEX_PATTERN),
  });

/** Strict Zod schema for one historical attempt-zero check result row. */
export const BASELINE_ROW_SCHEMA: z.ZodType<BaselineRow> = z.strictObject({
  id: z.string().regex(_CHECK_ID_PATTERN),
  exitCode: _NONNEGATIVE_SAFE_INT,
  recordedAt: z.string().refine(isValidIsoTimestamp),
});

/** Strict Zod schema for pinned private M5 baseline artifacts. */
export const BASELINE_ARTIFACTS_SCHEMA: z.ZodType<BaselineArtifacts> =
  z.strictObject({
    guardsDirectoryIdentity: DECIMAL_FILE_IDENTITY_SCHEMA,
    runDirectoryIdentity: DECIMAL_FILE_IDENTITY_SCHEMA,
    manifest: PINNED_BASELINE_FILE_SCHEMA,
    ledger: PINNED_BASELINE_FILE_SCHEMA,
  });

/** Strict Zod schema for validated historical M5 baseline data. */
export const BASELINE_SCHEMA: z.ZodType<Baseline> = z.strictObject({
  sourceId: z.string().regex(_RUN_ID_PATTERN),
  treeDigest: z.string().regex(_SHA256_HEX_PATTERN),
  startedAt: z.string().refine(isValidIsoTimestamp),
  endedAt: z.string().refine(isValidIsoTimestamp),
  artifacts: BASELINE_ARTIFACTS_SCHEMA,
  rows: z.array(BASELINE_ROW_SCHEMA).min(1).max(MAX_DECLARED_CHECKS),
});

const _BASELINE_PIN_SCHEMA = z.strictObject({
  sourceId: z.string().regex(_RUN_ID_PATTERN),
  treeDigest: z.string().regex(_SHA256_HEX_PATTERN).optional(),
  startedAt: z.string().refine(isValidIsoTimestamp).optional(),
  endedAt: z.string().refine(isValidIsoTimestamp).optional(),
  artifacts: z.strictObject({
    guardsDirectoryIdentity: DECIMAL_FILE_IDENTITY_SCHEMA.optional(),
    runDirectoryIdentity: DECIMAL_FILE_IDENTITY_SCHEMA.optional(),
    manifest: PINNED_BASELINE_FILE_SCHEMA,
    ledger: PINNED_BASELINE_FILE_SCHEMA,
  }),
  rows: z.array(BASELINE_ROW_SCHEMA).min(1).max(MAX_DECLARED_CHECKS).optional(),
});

/** One validated historical attempt-zero check result without output bytes. */
export type BaselineRow = {
  id: string;
  exitCode: number;
  recordedAt: string;
};

/** Pinned filesystem identity and SHA-256 hash for one M5 private file. */
export type PinnedBaselineFile = {
  identity: DecimalFileIdentity;
  sha256: string;
};

/** Pinned private M5 artifact identities and hashes checked on revalidation. */
export type BaselineArtifacts = {
  guardsDirectoryIdentity: DecimalFileIdentity;
  runDirectoryIdentity: DecimalFileIdentity;
  manifest: PinnedBaselineFile;
  ledger: PinnedBaselineFile;
};

/**
 * Validated historical M5 attempt-zero baseline returning only source
 * identity, artifact pins, tree digest, timestamps, check IDs, and exits.
 */
export type Baseline = {
  sourceId: string;
  treeDigest: string;
  startedAt: string;
  endedAt: string;
  artifacts: BaselineArtifacts;
  rows: BaselineRow[];
};

/** Saved baseline pin rechecked when revalidating a historical M5 source. */
export type BaselinePin = {
  sourceId: string;
  treeDigest?: string;
  startedAt?: string;
  endedAt?: string;
  artifacts: {
    guardsDirectoryIdentity?: DecimalFileIdentity;
    runDirectoryIdentity?: DecimalFileIdentity;
    manifest: PinnedBaselineFile;
    ledger: PinnedBaselineFile;
  };
  rows?: BaselineRow[];
};

/** Options for loading and optionally revalidating an M5 baseline run. */
export type LoadBaselineOptions = {
  scope: WorkspaceScope;
  selection: Selection;
  sourceId?: string;
  expected?: Readonly<BaselinePin>;
  io?: Readonly<LedgerIo>;
  gitEnv?: Record<string, string>;
};

type PinnedFileExpectation = {
  identity: FileIdentity;
  sha256: string;
};

type ParsedExpectedPin = {
  sourceId: string;
  treeDigest: string | undefined;
  startedAt: string | undefined;
  endedAt: string | undefined;
  guardsDirectoryIdentity: FileIdentity | undefined;
  runDirectoryIdentity: FileIdentity | undefined;
  manifest: PinnedFileExpectation;
  ledger: PinnedFileExpectation;
  rows: BaselineRow[] | undefined;
};

type PreparedBaselineInputs = {
  scope: WorkspaceScope;
  selection: DeclaredSelection;
  sourceId: string;
  sourceMode: "git" | "plain";
  expectedPin: ParsedExpectedPin | undefined;
  io: EffectiveLedgerIo;
  gitEnv: Record<string, string> | undefined;
};

type VerifiedBaselineDirectories = {
  guardsDirectoryIdentity: FileIdentity;
  runDirectory: string;
  runDirectoryIdentity: FileIdentity;
};

type LoadedManifestData = {
  manifest: CheckpointManifest;
  manifestPaths: Set<string>;
  manifestPath: string;
  identity: FileIdentity;
  sha256: string;
  byteLength: bigint;
};

type LoadedLedgerData = {
  records: LedgerRecord[];
  ledgerPath: string;
  identity: FileIdentity;
  sha256: string;
  byteLength: bigint;
};

type ValidatedBaselineSummary = {
  baselineDigest: string;
  startedAt: string;
  endedAt: string;
  rows: BaselineRow[];
  results: ResultRecord[];
};

type VerifiedBaselineFiles = {
  directories: VerifiedBaselineDirectories;
  manifestData: LoadedManifestData;
  ledgerData: LoadedLedgerData;
};

type ReadValidatedManifestOptions = {
  runDirectory: string;
  scope: WorkspaceScope;
  sourceMode: "git" | "plain";
  expectedManifest: PinnedFileExpectation | undefined;
  io: EffectiveLedgerIo;
};

/** Encodes a `FileIdentity` into JSON-safe decimal string fields. */
function _toDecimalFileIdentity(
  identity: Readonly<FileIdentity>,
): DecimalFileIdentity {
  return {
    dev: identity.dev.toString(10),
    ino: identity.ino.toString(10),
  };
}

/** Decodes a validated `DecimalFileIdentity` back into `bigint` fields. */
function _toFileIdentity(
  identity: Readonly<DecimalFileIdentity>,
): FileIdentity {
  return {
    dev: BigInt(identity.dev),
    ino: BigInt(identity.ino),
  };
}

/** Validates that `selection` is declared and matches its own digest. */
function _assertDeclaredSelection(
  selection: Readonly<Selection>,
): DeclaredSelection {
  if (selection.kind !== "declared") {
    throw new Error("Historical baseline requires declared --magpie-checks.");
  }
  const reparsed = parseChecks(JSON.stringify(selection.checks));
  if (
    reparsed.kind !== "declared" ||
    reparsed.declarationDigest !== selection.declarationDigest ||
    makeDeclarationDigestFromChecks(selection.checks) !==
      selection.declarationDigest
  ) {
    throw new Error("Declared check selection failed integrity validation.");
  }
  return selection;
}

/** Validates and normalizes an optional saved `BaselinePin` for revalidation. */
function _parseExpectedPin(
  options: Readonly<{ expected: Readonly<BaselinePin>; sourceId: string }>,
): ParsedExpectedPin {
  const parsed = _BASELINE_PIN_SCHEMA.parse(options.expected);
  if (parsed.sourceId !== options.sourceId) {
    throw new Error("Pinned baseline sourceId does not match requested ID.");
  }
  return {
    sourceId: parsed.sourceId,
    treeDigest: parsed.treeDigest,
    startedAt: parsed.startedAt,
    endedAt: parsed.endedAt,
    guardsDirectoryIdentity:
      parsed.artifacts.guardsDirectoryIdentity === undefined
        ? undefined
        : _toFileIdentity(parsed.artifacts.guardsDirectoryIdentity),
    runDirectoryIdentity:
      parsed.artifacts.runDirectoryIdentity === undefined
        ? undefined
        : _toFileIdentity(parsed.artifacts.runDirectoryIdentity),
    manifest: {
      identity: _toFileIdentity(parsed.artifacts.manifest.identity),
      sha256: parsed.artifacts.manifest.sha256,
    },
    ledger: {
      identity: _toFileIdentity(parsed.artifacts.ledger.identity),
      sha256: parsed.artifacts.ledger.sha256,
    },
    rows: parsed.rows,
  };
}

/** Validates `sourceId`, `selection`, `scope`, and optional `expected` pin. */
function _prepareBaselineInputs(
  options: Readonly<LoadBaselineOptions>,
): PreparedBaselineInputs {
  if (options.sourceId === undefined) {
    throw new Error("Expected explicit baseline sourceId.");
  }
  const selection = _assertDeclaredSelection(options.selection);
  const sourceId = assertValidStorageId({
    identifier: options.sourceId,
    label: "baseline run",
  });
  if (options.scope.git.status === "error") {
    throw new Error(options.scope.git.reason);
  }
  const sourceMode = options.scope.git.status === "repo" ? "git" : "plain";
  const expectedPin =
    options.expected === undefined
      ? undefined
      : _parseExpectedPin({ expected: options.expected, sourceId });
  return {
    scope: options.scope,
    selection,
    sourceId,
    sourceMode,
    expectedPin,
    io: makeEffectiveLedgerIo(options.io),
    gitEnv: options.gitEnv,
  };
}

/** Verifies canonical owned `birdHome` matches captured `birdHomeIdentity`. */
async function _assertOwnedBirdHome(
  options: Readonly<{ scope: WorkspaceScope; io: EffectiveLedgerIo }>,
): Promise<string> {
  const { scope, io } = options;
  if (scope.birdHomeIdentity === undefined) {
    throw new Error(
      "Historical baseline requires an existing validated birdHome.",
    );
  }
  const canonicalHome = await getSafeRealDirectoryFromPath({
    path: scope.birdHome,
    label: "birdHome",
  });
  const liveRealHome = await io.realpath(scope.birdHome);
  if (canonicalHome !== scope.birdHome || liveRealHome !== scope.birdHome) {
    throw new Error("Unsafe birdHome: canonical path drifted.");
  }
  const stats = await io.lstat(canonicalHome, { bigint: true });
  const modeBits = Number(stats.mode & 0o7777n);
  if (
    stats.isSymbolicLink() ||
    !stats.isDirectory() ||
    (typeof process.getuid === "function" &&
      stats.uid !== BigInt(process.getuid())) ||
    ((modeBits & 0o002) !== 0 && (modeBits & 0o1000) === 0) ||
    !areIdentitiesEqual({
      left: { dev: stats.dev, ino: stats.ino },
      right: scope.birdHomeIdentity,
    })
  ) {
    throw new Error(
      "Unsafe birdHome: owner, permissions, or identity drifted.",
    );
  }
  return canonicalHome;
}

/** Validates `<birdHome>/guards/run-<sourceId>` using private real dirs. */
async function _assertPrivateBaselineDirectoryChain(
  options: Readonly<{
    scope: WorkspaceScope;
    sourceId: string;
    expectedGuardsIdentity?: Readonly<FileIdentity>;
    expectedRunDirectoryIdentity?: Readonly<FileIdentity>;
    io: EffectiveLedgerIo;
  }>,
): Promise<VerifiedBaselineDirectories> {
  const birdHome = await _assertOwnedBirdHome({
    scope: options.scope,
    io: options.io,
  });
  const guardsDirectory = join(birdHome, "guards");
  const guardsDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: guardsDirectory,
    label: "guards directory",
    expectedIdentity: options.expectedGuardsIdentity,
    io: options.io,
  });
  const expectedRunName = `run-${options.sourceId}`;
  const runDirectory = join(guardsDirectory, expectedRunName);
  if (
    dirname(runDirectory) !== guardsDirectory ||
    basename(runDirectory) !== expectedRunName
  ) {
    throw new Error(
      "Unsafe baseline run directory: must reside directly under bird guards.",
    );
  }
  const runDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: runDirectory,
    label: "run directory",
    expectedIdentity: options.expectedRunDirectoryIdentity,
    io: options.io,
  });
  return { guardsDirectoryIdentity, runDirectory, runDirectoryIdentity };
}

/** Validates every path in `manifest.entries` and rejects duplicates. */
function _extractValidatedManifestPaths(
  options: Readonly<{
    manifest: Readonly<CheckpointManifest>;
    isCaseInsensitive: boolean;
  }>,
): Set<string> {
  if (options.manifest.entries.length > MAX_CHECKPOINT_FILES) {
    throw new Error("Checkpoint manifest exceeds maximum file limit.");
  }
  const manifestPaths = new Set<string>();
  const collisionTracker = createPathCollisionTracker(
    options.isCaseInsensitive,
  );
  options.manifest.entries.forEach((entry) => {
    validateRelativePathSegments(entry.path);
    if (collisionTracker.isDuplicateOrRecord(entry.path)) {
      throw new Error(
        "Checkpoint manifest contains duplicate or colliding file paths.",
      );
    }
    manifestPaths.add(entry.path);
  });
  return manifestPaths;
}

/** Strictly decodes and Zod-validates raw UTF-8 manifest JSON bytes. */
function _decodeManifestJson(
  rawBytes: Readonly<Uint8Array>,
): CheckpointManifest {
  try {
    const parsed: unknown = JSON.parse(_STRICT_UTF8_DECODER.decode(rawBytes));
    return CHECKPOINT_MANIFEST_SCHEMA.parse(parsed);
  } catch (error: unknown) {
    throw new Error("Checkpoint manifest is malformed or invalid.", {
      cause: error,
    });
  }
}

/** Reads and strictly validates `manifest.json` against `scope` and pins. */
async function _readValidatedManifest(
  options: Readonly<ReadValidatedManifestOptions>,
): Promise<LoadedManifestData> {
  const manifestPath = join(options.runDirectory, MANIFEST_RELATIVE_PATH);
  const { rawBytes, sha256, identity } = await readBoundedPrivateFile({
    filePath: manifestPath,
    label: "checkpoint manifest",
    maxBytes: _MAX_MANIFEST_BYTES,
    expectedIdentity: options.expectedManifest?.identity,
    io: options.io,
  });
  if (
    options.expectedManifest !== undefined &&
    sha256 !== options.expectedManifest.sha256
  ) {
    throw new Error(
      "Checkpoint manifest SHA-256 does not match pinned baseline.",
    );
  }
  const manifest = _decodeManifestJson(rawBytes);
  if (
    manifest.cwd !== options.scope.cwd ||
    manifest.sourceMode !== options.sourceMode
  ) {
    throw new Error(
      "Checkpoint manifest does not match expected workspace scope.",
    );
  }
  const manifestPaths = _extractValidatedManifestPaths({
    manifest,
    isCaseInsensitive: options.scope.isCaseInsensitive,
  });
  return {
    manifest,
    manifestPaths,
    manifestPath,
    identity,
    sha256,
    byteLength: BigInt(rawBytes.byteLength),
  };
}

/** Reads and decodes `ledger.jsonl`, verifying pinned identity and SHA-256. */
async function _readValidatedLedgerFile(
  options: Readonly<{
    runDirectory: string;
    expectedLedger: PinnedFileExpectation | undefined;
    io: EffectiveLedgerIo;
  }>,
): Promise<LoadedLedgerData> {
  const ledgerPath = join(options.runDirectory, LEDGER_FILENAME);
  const { rawBytes, sha256, identity } = await readBoundedPrivateFile({
    filePath: ledgerPath,
    label: "evidence ledger",
    maxBytes: MAX_LEDGER_BYTES,
    expectedIdentity: options.expectedLedger?.identity,
    io: options.io,
  });
  if (
    options.expectedLedger !== undefined &&
    sha256 !== options.expectedLedger.sha256
  ) {
    throw new Error("Evidence ledger SHA-256 does not match pinned baseline.");
  }
  const records = decodeLedgerLines(rawBytes);
  return {
    records,
    ledgerPath,
    identity,
    sha256,
    byteLength: BigInt(rawBytes.byteLength),
  };
}

/** Independently constructs the expected Run row from scope, manifest, checks. */
function _buildExpectedRunRecord(
  options: Readonly<{
    prepared: PreparedBaselineInputs;
    manifestData: LoadedManifestData;
    startedAt: string;
  }>,
): RunRecord {
  const { prepared, manifestData, startedAt } = options;
  return RUN_RECORD_SCHEMA.parse({
    version: LEDGER_RECORD_VERSION,
    type: "run",
    runId: prepared.sourceId,
    cwd: prepared.scope.cwd,
    cwdIdentity: _toDecimalFileIdentity(prepared.scope.cwdIdentity),
    sourceMode: prepared.sourceMode,
    omissions: { ...manifestData.manifest.omissions },
    manifest: MANIFEST_RELATIVE_PATH,
    manifestIdentity: _toDecimalFileIdentity(manifestData.identity),
    manifestSha256: manifestData.sha256,
    checks: prepared.selection.checks.map((check) => {
      return { id: check.id, command: check.command };
    }),
    declarationDigest: prepared.selection.declarationDigest,
    startedAt,
  });
}

/** Projects attempt-zero records down to check IDs, exits, and timestamps. */
function _extractBaselineRows(
  baselineRecords: readonly ResultRecord[],
): BaselineRow[] {
  return baselineRecords.map((record) => {
    if (record.exitCode === undefined) {
      throw new Error("Historical baseline row lacks an ordinary exit code.");
    }
    return {
      id: record.id,
      exitCode: record.exitCode,
      recordedAt: record.recordedAt,
    };
  });
}

/** Checks exact ordered equality between two baseline row lists. */
function _areBaselineRowsEqual(
  options: Readonly<{
    actual: readonly BaselineRow[];
    expected: readonly BaselineRow[];
  }>,
): boolean {
  return (
    options.expected.length === options.actual.length &&
    options.expected.every((expectedRow, index) => {
      const actualRow = options.actual[index];
      return (
        actualRow !== undefined &&
        actualRow.id === expectedRow.id &&
        actualRow.exitCode === expectedRow.exitCode &&
        actualRow.recordedAt === expectedRow.recordedAt
      );
    })
  );
}

/** Confirms freshly validated baseline fields match any pinned expectations. */
function _assertExpectedFieldsMatch(
  options: Readonly<{
    expectedPin: ParsedExpectedPin | undefined;
    baselineDigest: string;
    startedAt: string;
    endedAt: string;
    rows: readonly BaselineRow[];
  }>,
): void {
  const { expectedPin, baselineDigest, startedAt, endedAt, rows } = options;
  if (expectedPin === undefined) {
    return;
  }
  if (
    expectedPin.treeDigest !== undefined &&
    expectedPin.treeDigest !== baselineDigest
  ) {
    throw new Error("Historical baseline tree digest does not match pin.");
  }
  if (
    expectedPin.startedAt !== undefined &&
    expectedPin.startedAt !== startedAt
  ) {
    throw new Error("Historical baseline startedAt does not match pin.");
  }
  if (expectedPin.endedAt !== undefined && expectedPin.endedAt !== endedAt) {
    throw new Error("Historical baseline endedAt does not match pin.");
  }
  if (
    expectedPin.rows !== undefined &&
    !_areBaselineRowsEqual({ actual: rows, expected: expectedPin.rows })
  ) {
    throw new Error("Historical baseline rows do not match pinned rows.");
  }
}

/** Rechecks private directory chain and pinned manifest/ledger path stats. */
async function _assertPrivateArtifactsStillIntact(
  options: Readonly<{
    scope: WorkspaceScope;
    sourceId: string;
    directories: VerifiedBaselineDirectories;
    manifestData: LoadedManifestData;
    ledgerData: LoadedLedgerData;
    io: EffectiveLedgerIo;
  }>,
): Promise<void> {
  await _assertPrivateBaselineDirectoryChain({
    scope: options.scope,
    sourceId: options.sourceId,
    expectedGuardsIdentity: options.directories.guardsDirectoryIdentity,
    expectedRunDirectoryIdentity: options.directories.runDirectoryIdentity,
    io: options.io,
  });
  const [manifestStats, ledgerStats] = await Promise.all([
    options.io.lstat(options.manifestData.manifestPath, { bigint: true }),
    options.io.lstat(options.ledgerData.ledgerPath, { bigint: true }),
  ]);
  assertPrivateRegularFileStats({
    stats: manifestStats,
    label: "checkpoint manifest",
    expectedIdentity: options.manifestData.identity,
    expectedSize: options.manifestData.byteLength,
  });
  assertPrivateRegularFileStats({
    stats: ledgerStats,
    label: "evidence ledger",
    expectedIdentity: options.ledgerData.identity,
    expectedSize: options.ledgerData.byteLength,
  });
}

/** Validates decoded ledger records, attempt-zero stability, and pins. */
function _validateBaselineRecords(
  options: Readonly<{
    prepared: PreparedBaselineInputs;
    files: VerifiedBaselineFiles;
  }>,
): ValidatedBaselineSummary {
  const { prepared, files } = options;
  const firstRecord = files.ledgerData.records[0];
  if (firstRecord === undefined || firstRecord.type !== "run") {
    throw new Error("Ledger must begin with a Run record.");
  }
  const expectedRun = _buildExpectedRunRecord({
    prepared,
    manifestData: files.manifestData,
    startedAt: prepared.expectedPin?.startedAt ?? firstRecord.startedAt,
  });
  const validated = validateLedgerRecordSequence({
    records: files.ledgerData.records,
    expectedRun,
  });
  const baselineDigest = assertCompleteStablePass({
    passRows: validated.baseline,
    expectedRun,
    label: "baseline",
  });
  const rows = _extractBaselineRows(validated.baseline);
  _assertExpectedFieldsMatch({
    expectedPin: prepared.expectedPin,
    baselineDigest,
    startedAt: validated.run.startedAt,
    endedAt: validated.end.endedAt,
    rows,
  });
  const { startedAt } = validated.run;
  const { endedAt } = validated.end;
  return {
    baselineDigest,
    startedAt,
    endedAt,
    rows,
    results: validated.results,
  };
}

/** Verifies retained spills on disk and rechecks the private run dir chain. */
async function _verifyBaselineSpills(
  options: Readonly<{
    prepared: PreparedBaselineInputs;
    directories: VerifiedBaselineDirectories;
    results: readonly ResultRecord[];
  }>,
): Promise<void> {
  const spills = extractRetainedSpills(options.results);
  if (spills.length === 0) {
    return;
  }
  await verifyRetainedSpills({
    runDirectory: options.directories.runDirectory,
    spills,
    io: options.prepared.io,
  });
  await _assertPrivateBaselineDirectoryChain({
    scope: options.prepared.scope,
    sourceId: options.prepared.sourceId,
    expectedGuardsIdentity: options.directories.guardsDirectoryIdentity,
    expectedRunDirectoryIdentity: options.directories.runDirectoryIdentity,
    io: options.prepared.io,
  });
}

/** Assembles the safe public `Baseline` record from verified components. */
function _buildBaselineResult(
  options: Readonly<{
    sourceId: string;
    files: VerifiedBaselineFiles;
    summary: ValidatedBaselineSummary;
  }>,
): Baseline {
  const { directories, manifestData, ledgerData } = options.files;
  return {
    sourceId: options.sourceId,
    treeDigest: options.summary.baselineDigest,
    startedAt: options.summary.startedAt,
    endedAt: options.summary.endedAt,
    artifacts: {
      guardsDirectoryIdentity: _toDecimalFileIdentity(
        directories.guardsDirectoryIdentity,
      ),
      runDirectoryIdentity: _toDecimalFileIdentity(
        directories.runDirectoryIdentity,
      ),
      manifest: {
        identity: _toDecimalFileIdentity(manifestData.identity),
        sha256: manifestData.sha256,
      },
      ledger: {
        identity: _toDecimalFileIdentity(ledgerData.identity),
        sha256: ledgerData.sha256,
      },
    },
    rows: options.summary.rows,
  };
}

/** Validates private run directories, reads manifest and ledger, rechecks dirs. */
async function _readVerifiedBaselineFiles(
  prepared: Readonly<PreparedBaselineInputs>,
): Promise<VerifiedBaselineFiles> {
  const directories = await _assertPrivateBaselineDirectoryChain({
    scope: prepared.scope,
    sourceId: prepared.sourceId,
    expectedGuardsIdentity: prepared.expectedPin?.guardsDirectoryIdentity,
    expectedRunDirectoryIdentity: prepared.expectedPin?.runDirectoryIdentity,
    io: prepared.io,
  });
  const manifestData = await _readValidatedManifest({
    runDirectory: directories.runDirectory,
    scope: prepared.scope,
    sourceMode: prepared.sourceMode,
    expectedManifest: prepared.expectedPin?.manifest,
    io: prepared.io,
  });
  const ledgerData = await _readValidatedLedgerFile({
    runDirectory: directories.runDirectory,
    expectedLedger: prepared.expectedPin?.ledger,
    io: prepared.io,
  });
  await _assertPrivateBaselineDirectoryChain({
    scope: prepared.scope,
    sourceId: prepared.sourceId,
    expectedGuardsIdentity: directories.guardsDirectoryIdentity,
    expectedRunDirectoryIdentity: directories.runDirectoryIdentity,
    io: prepared.io,
  });
  return { directories, manifestData, ledgerData };
}

/**
 * Reads and validates an explicit historical M5 baseline (`guards/run-<id>`)
 * against the live workspace without executing checks, calling `isFresh`,
 * reconstructing a writer, or searching for a latest run.
 *
 * Returns `undefined` when `sourceId` is omitted, or returns only source
 * identity, artifact pins, attempt-zero tree digest, timestamps, check IDs,
 * and ordinary exit codes.
 */
export async function loadBaseline(
  options: Readonly<LoadBaselineOptions>,
): Promise<Baseline | undefined> {
  if (options.sourceId === undefined) {
    if (options.expected !== undefined) {
      throw new Error("Pinned baseline requires an explicit sourceId.");
    }
    return undefined;
  }
  const prepared = _prepareBaselineInputs(options);
  const files = await _readVerifiedBaselineFiles(prepared);
  const summary = _validateBaselineRecords({ prepared, files });
  await _verifyBaselineSpills({
    prepared,
    directories: files.directories,
    results: summary.results,
  });
  const currentTree = await scanPlanTree({
    scope: prepared.scope,
    runId: prepared.sourceId,
    declarationDigest: prepared.selection.declarationDigest,
    retainedPaths: files.manifestData.manifestPaths,
    gitEnv: prepared.gitEnv,
  });
  if (currentTree.digest !== summary.baselineDigest) {
    throw new Error(
      "Current workspace tree does not match historical baseline attempt 0.",
    );
  }
  await _assertPrivateArtifactsStillIntact({
    scope: prepared.scope,
    sourceId: prepared.sourceId,
    directories: files.directories,
    manifestData: files.manifestData,
    ledgerData: files.ledgerData,
    io: prepared.io,
  });
  return _buildBaselineResult({ sourceId: prepared.sourceId, files, summary });
}

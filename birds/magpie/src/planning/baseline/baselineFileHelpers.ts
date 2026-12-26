import { basename, dirname, join } from "node:path";
import {
  CHECKPOINT_MANIFEST_SCHEMA,
  MAX_CHECKPOINT_FILES,
  type CheckpointManifest,
} from "../../guards/checkpoint/checkpoint.types.ts";
import {
  createPathCollisionTracker,
  validateRelativePathSegments,
} from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import {
  assertPrivateRealDirectory,
  assertPrivateRegularFileStats,
} from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import {
  MAX_LEDGER_BYTES,
  extractRetainedSpills,
  readBoundedPrivateFile,
  verifyRetainedSpills,
  type EffectiveLedgerIo,
} from "../../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import {
  LEDGER_FILENAME,
  MANIFEST_RELATIVE_PATH,
  decodeLedgerLines,
  type ResultRecord,
} from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import { assertOwnedBirdHome } from "../sharedHelpers/birdHomeHelpers.ts";
import type {
  LoadedLedgerData,
  LoadedManifestData,
  PinnedFileExpectation,
  PreparedBaselineInputs,
  ReadValidatedManifestOptions,
  VerifiedBaselineDirectories,
  VerifiedBaselineFiles,
} from "./baseline.types.ts";

const _MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/** Validates `<birdHome>/guards/run-<sourceId>` using private real dirs. */
export async function assertPrivateBaselineDirectoryChain(
  options: Readonly<{
    scope: WorkspaceScope;
    sourceId: string;
    expectedGuardsIdentity?: Readonly<FileIdentity>;
    expectedRunDirectoryIdentity?: Readonly<FileIdentity>;
    io: EffectiveLedgerIo;
  }>,
): Promise<VerifiedBaselineDirectories> {
  const birdHome = await assertOwnedBirdHome({
    scope: options.scope,
    io: options.io,
    missingIdentityMessage:
      "Historical baseline requires an existing validated birdHome.",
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
    maxChecks: number;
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
  const records = decodeLedgerLines({ rawBytes, maxChecks: options.maxChecks });
  return {
    records,
    ledgerPath,
    identity,
    sha256,
    byteLength: BigInt(rawBytes.byteLength),
  };
}

/** Validates private dirs, reads manifest and ledger, and rechecks dirs. */
export async function readVerifiedBaselineFiles(
  prepared: Readonly<PreparedBaselineInputs>,
): Promise<VerifiedBaselineFiles> {
  const directories = await assertPrivateBaselineDirectoryChain({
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
    maxChecks: prepared.maxChecks,
    io: prepared.io,
  });
  await assertPrivateBaselineDirectoryChain({
    scope: prepared.scope,
    sourceId: prepared.sourceId,
    expectedGuardsIdentity: directories.guardsDirectoryIdentity,
    expectedRunDirectoryIdentity: directories.runDirectoryIdentity,
    io: prepared.io,
  });
  return { directories, manifestData, ledgerData };
}

/** Verifies retained spills on disk and rechecks the private run dir chain. */
export async function verifyBaselineSpills(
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
  await assertPrivateBaselineDirectoryChain({
    scope: options.prepared.scope,
    sourceId: options.prepared.sourceId,
    expectedGuardsIdentity: options.directories.guardsDirectoryIdentity,
    expectedRunDirectoryIdentity: options.directories.runDirectoryIdentity,
    io: options.prepared.io,
  });
}

/** Rechecks private directory chain and pinned manifest/ledger path stats. */
export async function assertPrivateArtifactsStillIntact(
  options: Readonly<{
    scope: WorkspaceScope;
    sourceId: string;
    directories: VerifiedBaselineDirectories;
    manifestData: LoadedManifestData;
    ledgerData: LoadedLedgerData;
    io: EffectiveLedgerIo;
  }>,
): Promise<void> {
  await assertPrivateBaselineDirectoryChain({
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

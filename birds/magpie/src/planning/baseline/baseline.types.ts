import type { CheckpointManifest } from "../../guards/checkpoint/checkpoint.types.ts";
import type { Selection } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type {
  EffectiveLedgerIo,
  LedgerIo,
} from "../../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import type {
  DeclaredSelection,
  LedgerRecord,
  ResultRecord,
} from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import type { DecimalFileIdentity } from "../sharedHelpers/fileIdentityHelpers.ts";

/** One validated historical attempt-zero check result without output bytes. */
export type BaselineRow = {
  id: string;
  exitCode: number;
  recordedAt: string;
};

/** Pinned filesystem identity and SHA-256 hash for one private ledger file. */
export type PinnedBaselineFile = {
  identity: DecimalFileIdentity;
  sha256: string;
};

/** Pinned private evidence-ledger artifact identities checked on revalidate. */
export type BaselineArtifacts = {
  guardsDirectoryIdentity: DecimalFileIdentity;
  runDirectoryIdentity: DecimalFileIdentity;
  manifest: PinnedBaselineFile;
  ledger: PinnedBaselineFile;
};

/**
 * Validated historical attempt-zero evidence baseline returning only source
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

/** Saved baseline pin rechecked when revalidating a historical run source. */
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

/**
 * Options for loading and optionally revalidating a historical baseline.
 *
 * `maxChecks` defaults to the 8 checks a caller may declare. Only a reader of
 * build ledgers raises it.
 */
export type LoadBaselineOptions = {
  scope: WorkspaceScope;
  selection: Selection;
  sourceId?: string;
  expected?: Readonly<BaselinePin>;
  maxChecks?: number;
  io?: Readonly<LedgerIo>;
  gitEnv?: Record<string, string>;
};

/** Decoded filesystem identity and SHA-256 hash expectation for one file. */
export type PinnedFileExpectation = {
  identity: FileIdentity;
  sha256: string;
};

/** Validated and decoded `BaselinePin` expectations used during reload. */
export type ParsedExpectedPin = {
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

/** Validated inputs prepared before inspecting historical baseline files. */
export type PreparedBaselineInputs = {
  scope: WorkspaceScope;
  selection: DeclaredSelection;
  sourceId: string;
  sourceMode: "git" | "plain";
  expectedPin: ParsedExpectedPin | undefined;
  maxChecks: number;
  io: EffectiveLedgerIo;
  gitEnv: Record<string, string> | undefined;
};

/** Verified private `guards` and `run-<id>` directory chain identities. */
export type VerifiedBaselineDirectories = {
  guardsDirectoryIdentity: FileIdentity;
  runDirectory: string;
  runDirectoryIdentity: FileIdentity;
};

/** Verified `manifest.json` bytes, parsed manifest, paths, and identity. */
export type LoadedManifestData = {
  manifest: CheckpointManifest;
  manifestPaths: Set<string>;
  manifestPath: string;
  identity: FileIdentity;
  sha256: string;
  byteLength: bigint;
};

/** Verified `ledger.jsonl` records, path, identity, hash, and byte length. */
export type LoadedLedgerData = {
  records: LedgerRecord[];
  ledgerPath: string;
  identity: FileIdentity;
  sha256: string;
  byteLength: bigint;
};

/** Validated baseline digest, timestamps, attempt-zero rows, and results. */
export type ValidatedBaselineSummary = {
  baselineDigest: string;
  startedAt: string;
  endedAt: string;
  rows: BaselineRow[];
  results: ResultRecord[];
};

/** Bundle of verified private directories, manifest data, and ledger data. */
export type VerifiedBaselineFiles = {
  directories: VerifiedBaselineDirectories;
  manifestData: LoadedManifestData;
  ledgerData: LoadedLedgerData;
};

/** Options for reading and validating one historical checkpoint manifest. */
export type ReadValidatedManifestOptions = {
  runDirectory: string;
  scope: WorkspaceScope;
  sourceMode: "git" | "plain";
  expectedManifest: PinnedFileExpectation | undefined;
  io: EffectiveLedgerIo;
};

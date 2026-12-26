import type { FileHandle, lstat, open } from "node:fs/promises";
import { z } from "zod";
import type {
  FileIdentity,
  Workspace,
  WorkspaceScope,
} from "../safety/safety.types.ts";

/** Maximum number of files permitted in a single capture or rescan. */
export const MAX_CHECKPOINT_FILES = 10_000;

/** Maximum cumulative bytes (100 MiB) permitted in a capture or rescan. */
export const MAX_CHECKPOINT_BYTES = 104_857_600;

/** Categories recorded when workspace entries are excluded from snapshots. */
export type OmissionKind =
  | "protected"
  | "node_modules"
  | "symlink"
  | "hardlink"
  | "special"
  | "nested-repo";

/** Public workspace enumeration output listing paths and omission counts. */
export type EnumerationResult = {
  paths: string[];
  omissions: Record<string, number>;
};

/** Detailed enumeration output separating Git cached and absent paths. */
export type WorkspaceEnumerationDetail = {
  sourceMode: "git" | "plain";
  paths: string[];
  cachedPaths: Set<string>;
  absentPaths: Set<string>;
  omissions: Record<string, number>;
};

/** Snapshot metadata tracked in memory for each present regular file. */
export type SnapshotFileRecord = {
  mode: string;
  size: number;
  sha256: string;
};

/** Point-in-time working-tree snapshot used for progress comparisons. */
export type WorkspaceSnapshot = {
  presentFiles: Map<string, SnapshotFileRecord>;
  absentPaths: Set<string>;
  incomparablePaths: Set<string>;
  totalBytes: number;
};

/** Working-tree rescan snapshot carrying enumeration omission counts. */
export type WorkspaceRescanSnapshot = WorkspaceSnapshot & {
  omissions: Record<string, number>;
  /**
   * Present files that live enumeration no longer lists, only a retained path.
   */
  retainedOnlyPaths: Set<string>;
};

/** Manifest record for a captured regular file stored under `files/<id>`. */
export type ManifestPresentEntry = {
  path: string;
  status: "present";
  id: string;
  mode: string;
  size: number;
  sha256: string;
};

/** Manifest record for a tracked path that was already absent at capture. */
export type ManifestAbsentEntry = {
  path: string;
  status: "absent";
};

/** Union of present and absent manifest entries. */
export type ManifestEntry = ManifestPresentEntry | ManifestAbsentEntry;

/** Complete private checkpoint manifest written after all blobs succeed. */
export type CheckpointManifest = {
  version: 1;
  createdAt: string;
  cwd: string;
  sourceMode: "git" | "plain";
  omissions: Record<string, number>;
  entries: ManifestEntry[];
};

const _MANIFEST_PRESENT_SCHEMA = z.object({
  path: z.string().min(1),
  status: z.literal("present"),
  id: z.string().regex(/^[0-9a-f]{16,64}$/),
  mode: z.string().regex(/^[0-7]{4}$/),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const _MANIFEST_ABSENT_SCHEMA = z.object({
  path: z.string().min(1),
  status: z.literal("absent"),
});

/** Zod schema validating private checkpoint manifests at trust boundaries. */
export const CHECKPOINT_MANIFEST_SCHEMA: z.ZodType<CheckpointManifest> =
  z.object({
    version: z.literal(1),
    createdAt: z.string().min(1),
    cwd: z.string().min(1),
    sourceMode: z.enum(["git", "plain"]),
    omissions: z.record(z.string(), z.number().int().nonnegative()),
    entries: z.array(
      z.discriminatedUnion("status", [
        _MANIFEST_PRESENT_SCHEMA,
        _MANIFEST_ABSENT_SCHEMA,
      ]),
    ),
  });

/** Result of comparing the live workspace against the previous observation. */
export type CheckpointObservation = "changed" | "unchanged" | "unknown";

/** Counts comparing the live workspace against the original baseline. */
export type CheckpointDelta = {
  added: number;
  changed: number;
  deleted: number;
};

/** Verified identity and SHA-256 of a published private checkpoint manifest. */
export type PublishedManifest = {
  identity: FileIdentity;
  sha256: string;
};

/** Read-only workspace tree identity scanner bound to one captured run. */
export type TreeIdentity = Readonly<{
  runId: string;
  runDirectoryIdentity: Readonly<FileIdentity>;
  manifestIdentity: Readonly<FileIdentity>;
  manifestSha256: string;
  sourceMode: "git" | "plain";
  omissions: Readonly<Record<string, number>>;
  scan: (declarationDigest: string) => Promise<string>;
  /** Lists every path that a digest may cover, even if it is gone by now. */
  getSeenPaths: () => string[];
}>;

/** Captured private workspace checkpoint and progress measurement handle. */
export type Checkpoint = {
  directory: string;
  tree: TreeIdentity;
  observe: () => Promise<CheckpointObservation>;
  delta: () => Promise<CheckpointDelta | "unknown">;
};

/** Validated private storage roots created for one checkpoint run. */
export type PrivateRunStorage = {
  guardsDirectory: string;
  runDirectory: string;
  runDirectoryIdentity: FileIdentity;
  filesDirectory: string;
};

/** Options for creating private run storage under `<birdHome>/guards/`. */
export type CreateStorageOptions = {
  workspace: Workspace;
  generateId?: () => string;
  maxAttempts?: number;
};

/** Options for opening an exclusive private blob file under `files/`. */
export type OpenBlobOptions = {
  filesDirectory: string;
  generateId?: () => string;
  maxAttempts?: number;
};

/** Options for atomically publishing a validated checkpoint manifest. */
export type PublishManifestOptions = {
  runDirectory: string;
  manifest: CheckpointManifest;
  generateId?: () => string;
  openFn?: typeof open;
};

/** Injectable filesystem primitives for deterministic race verification. */
export type FileCaptureIo = {
  lstat: typeof lstat;
  open: typeof open;
};

/** Options accepted by raw-byte `opendir` calls during plain-folder walks. */
export type PlainOpenDirOptions = {
  encoding?: BufferEncoding | "buffer";
  bufferSize?: number;
  recursive?: boolean;
};

/** Directory handle returning raw-byte or string `Dirent` entries. */
export type PlainDirectoryHandle = {
  path: string;
  read: () => Promise<{ name: Buffer | string } | undefined>;
  close: () => Promise<void>;
};

/** Injectable directory-walk primitives for deterministic race tests. */
export type PlainWalkIo = {
  lstat: typeof lstat;
  opendir: (
    directoryPath: string,
    options?: Readonly<PlainOpenDirOptions>,
  ) => Promise<PlainDirectoryHandle>;
};

/** Options for safely inspecting, hashing, and optionally copying one file. */
export type InspectRegularFileOptions = {
  workspace: WorkspaceScope;
  relativePath: string;
  remainingBytes: number;
  destinationHandle?: FileHandle;
  io?: Partial<FileCaptureIo>;
};

/** Verified metadata produced after streaming one regular workspace file. */
export type CapturedRegularFileResult = {
  mode: string;
  size: number;
  sha256: string;
};

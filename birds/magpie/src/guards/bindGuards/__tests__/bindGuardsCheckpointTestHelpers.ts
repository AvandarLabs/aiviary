import { vi } from "vitest";
import type {
  Checkpoint,
  CheckpointDelta,
  CheckpointObservation,
} from "../../checkpoint/checkpoint.types.ts";
import type { FileIdentity } from "../../safety/safety.types.ts";

/** Options for building a controllable `Checkpoint` stub in unit tests. */
export type CreateStubCheckpointOptions = {
  directory?: string;
  observeImpl?: () => Promise<CheckpointObservation>;
  deltaImpl?: () => Promise<CheckpointDelta | "unknown">;
  scanImpl?: (declarationDigest: string) => Promise<string>;
  runId?: string;
  runDirectoryIdentity?: FileIdentity;
  manifestIdentity?: FileIdentity;
  manifestSha256?: string;
  sourceMode?: "git" | "plain";
  omissions?: Record<string, number>;
};

/** Derives a run ID from a `run-<hex>` stub directory when omitted. */
function _deriveStubRunId(directory: string): string {
  const match = /\/run-([0-9a-f]{16,64})$/.exec(directory);
  return match?.[1] ?? "0123456789abcdef";
}

/** Builds a frozen `TreeIdentity` stub paired with its Vitest `scan` spy. */
function _createStubTree(
  options: Readonly<{
    directory: string;
    stubOptions: CreateStubCheckpointOptions;
  }>,
): {
  tree: Checkpoint["tree"];
  scan: ReturnType<
    typeof vi.fn<(declarationDigest: string) => Promise<string>>
  >;
} {
  const { directory, stubOptions } = options;
  const scan = vi.fn<(declarationDigest: string) => Promise<string>>(
    stubOptions.scanImpl ??
      (async () => {
        return "0".repeat(64);
      }),
  );
  const runDirectoryIdentity = Object.freeze({
    ...(stubOptions.runDirectoryIdentity ?? { dev: 1n, ino: 30n }),
  });
  const manifestIdentity = Object.freeze({
    ...(stubOptions.manifestIdentity ?? { dev: 1n, ino: 31n }),
  });
  return {
    tree: Object.freeze({
      runId: stubOptions.runId ?? _deriveStubRunId(directory),
      runDirectoryIdentity,
      manifestIdentity,
      manifestSha256: stubOptions.manifestSha256 ?? "0".repeat(64),
      sourceMode: stubOptions.sourceMode ?? "plain",
      omissions: Object.freeze({ ...(stubOptions.omissions ?? {}) }),
      scan,
      getSeenPaths: () => {
        return [];
      },
    }),
    scan,
  };
}

/** Builds a controllable `Checkpoint` stub for checkpoint and tree tests. */
export function createStubCheckpoint(
  options: Readonly<CreateStubCheckpointOptions> = {},
): {
  checkpoint: Checkpoint;
  observe: ReturnType<typeof vi.fn<() => Promise<CheckpointObservation>>>;
  delta: ReturnType<typeof vi.fn<() => Promise<CheckpointDelta | "unknown">>>;
  scan: ReturnType<
    typeof vi.fn<(declarationDigest: string) => Promise<string>>
  >;
} {
  const directory =
    options.directory ?? "/tmp/magpie-home/guards/run-0123456789abcdef";
  const observe = vi.fn<() => Promise<CheckpointObservation>>(
    options.observeImpl ??
      (async () => {
        return "unchanged";
      }),
  );
  const delta = vi.fn<() => Promise<CheckpointDelta | "unknown">>(
    options.deltaImpl ??
      (async () => {
        return { added: 0, changed: 0, deleted: 0 };
      }),
  );
  const { tree, scan } = _createStubTree({ directory, stubOptions: options });
  return {
    checkpoint: { directory, tree, observe, delta },
    observe,
    delta,
    scan,
  };
}

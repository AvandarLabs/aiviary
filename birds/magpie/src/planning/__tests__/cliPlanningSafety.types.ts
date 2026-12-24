import type {
  CliFixture,
  CliHttpRequest,
  RunCliResult,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";

/** File metadata and contents recorded by a fixture snapshot. */
export type TreeEntrySnapshot = {
  kind: "file" | "dir" | "symlink" | "other";
  mode: number;
  ino: string;
  mtimeNs: string;
  ctimeNs: string;
  sha256?: string;
};

/** Snapshot used to check a fixture tree for side effects. */
export type FixtureTreeSnapshot = {
  entries: Record<string, TreeEntrySnapshot>;
  gitHead?: string;
  gitStatus?: string;
};

/** Filesystem watch event captured during a fixture run. */
export type WatchEventRecord = {
  target: string;
  eventType: string;
  filename: string | undefined;
};

/** Event capture and cleanup for a fixture filesystem watcher. */
export type FixtureWatcher = {
  getEvents: () => WatchEventRecord[];
  close: () => void;
};

/** Fixture paths inspected for unexpected planning side effects. */
export type SafetySentinelPaths = {
  outsideSecretPath: string;
  fsmonitorSentinelPath: string;
  checkSentinelPath: string;
  bashSentinelPath: string;
};

/** Model request measurements captured during one planning stage. */
export type StageWireMetrics = {
  userMessageBytes: number;
  addedUserBytesVsOrdinary: number;
  estimatedTokens: number;
  estimatedDeltaVsOrdinary: number;
  observedInputTokens: number;
  turns: number;
  reads: number;
  elapsedMs: number;
};

/** Request inputs for computing planning wire measurements. */
export type ComputeStageWireMetricsOptions = {
  requests: readonly CliHttpRequest[];
  ordinaryBody: unknown;
  ordinaryUserBytes: number;
  elapsedMs: number;
};

/** Model request fields compared with ordinary coding requests. */
export type WireSchemaShape = {
  systemMessages: Array<Record<string, unknown>>;
  tools: unknown;
};

/** Watch events and fixture paths used to isolate planning activity. */
export type FindNonHarnessEventsOptions = {
  events: readonly WatchEventRecord[];
  allowedFilePath: string;
  allowedDirPath: string;
  allowedFileName: string;
};

/** Existing build evidence used as history in planning tests. */
export type SeededM5Baseline = {
  sourceId: string;
  guardDirs: string[];
  hitsAfterM5: number;
  ledgerPath: string;
  ledgerBytes: Buffer;
};

/** Fixture inputs for capturing the draft-stage model request. */
export type MeasureStageTwoWireOptions = {
  fixture: Readonly<CliFixture>;
  runId: string;
  ordinaryBody: unknown;
  ordinaryUserBytes: number;
  ordinaryShape: Readonly<WireSchemaShape>;
};

/** Inputs for checking baseline review data and source bytes. */
export type AssertHistoricalBaselineOptions = {
  fixture: Readonly<CliFixture>;
  stage1: Readonly<RunCliResult>;
  seeded: Readonly<SeededM5Baseline>;
  hitLog: string;
};

/** Inputs for checking watcher events and fixture snapshots. */
export type AssertSideEffectsOptions = {
  fixture: Readonly<CliFixture>;
  result: Readonly<RunCliResult>;
  sentinels: Readonly<SafetySentinelPaths>;
  isGit: boolean;
};

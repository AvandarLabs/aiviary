import type {
  CliFixture,
  CliHttpRequest,
  RunCliResult,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";

export const safetyFixtures: CliFixture[] = [];
export const SECRET_VALUE = "MAGPIE_PLAN_SECRET_DO_NOT_LEAK_7f3e2d1c";
export const IGNORED_SENTINEL = "ignored-data";
export const DEFAULT_GOAL = "Reject impossible dates";
export const WATCH_PROBE_FILENAME = ".magpie-watch-positive-control";
export const EXPECTED_TOOLS_SHA256 =
  "f61d08e0ac0e79d92309fb8a0d85dc2719a95a25b32af95293a6bfd9531131bf";
export const EXPECTED_TOOL_NAMES = [
  "read",
  "bash",
  "edit",
  "write",
  "vcc_recall",
] as const;
export const TINY_PNG_RED = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

export type TreeEntrySnapshot = {
  kind: "file" | "dir" | "symlink" | "other";
  mode: number;
  ino: string;
  mtimeNs: string;
  ctimeNs: string;
  sha256?: string;
};

export type FixtureTreeSnapshot = {
  entries: Record<string, TreeEntrySnapshot>;
  gitHead?: string;
  gitStatus?: string;
};

export type WatchEventRecord = {
  target: string;
  eventType: string;
  filename: string | undefined;
};

export type FixtureWatcher = {
  getEvents: () => WatchEventRecord[];
  close: () => void;
};

export type SafetySentinelPaths = {
  outsideSecretPath: string;
  fsmonitorSentinelPath: string;
  checkSentinelPath: string;
  bashSentinelPath: string;
};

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

export type ComputeStageWireMetricsOptions = {
  requests: readonly CliHttpRequest[];
  ordinaryBody: unknown;
  ordinaryUserBytes: number;
  elapsedMs: number;
};

export type WireSchemaShape = {
  systemMessages: Array<Record<string, unknown>>;
  tools: unknown;
};

export type FindNonHarnessEventsOptions = {
  events: readonly WatchEventRecord[];
  allowedFilePath: string;
  allowedDirPath: string;
  allowedFileName: string;
};

export type SeededM5Baseline = {
  sourceId: string;
  guardDirs: string[];
  hitsAfterM5: number;
  ledgerPath: string;
  ledgerBytes: Buffer;
};

export type MeasureStageTwoWireOptions = {
  fixture: Readonly<CliFixture>;
  runId: string;
  ordinaryBody: unknown;
  ordinaryUserBytes: number;
  ordinaryShape: Readonly<WireSchemaShape>;
};

export type AssertHistoricalBaselineOptions = {
  fixture: Readonly<CliFixture>;
  stage1: Readonly<RunCliResult>;
  seeded: Readonly<SeededM5Baseline>;
  hitLog: string;
};

export type AssertSideEffectsOptions = {
  fixture: Readonly<CliFixture>;
  result: Readonly<RunCliResult>;
  sentinels: Readonly<SafetySentinelPaths>;
  isGit: boolean;
};

import type { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import type {
  ToolExecutionUpdateEvent,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import type { FileIdentity, Workspace } from "../safety/safety.types.ts";

/** Options for computing a bounded bash execution timeout in seconds. */
export type TimeoutBudgetOptions = {
  requested?: unknown;
  remainingMs: number;
};

/** Optional filesystem operations injected for deterministic spill tests. */
export type RetainSpillIo = {
  lstat?: typeof lstat;
  open?: typeof open;
  mkdir?: typeof mkdir;
  unlink?: typeof unlink;
  realpath?: typeof realpath;
  generateId?: () => string;
};

/** Options for validating and streaming a pi bash spill to private storage. */
export type RetainSpillOptions = {
  source: string;
  workspace: Workspace;
  directory: string;
  io?: RetainSpillIo;
};

/** Last observed non-zero exit or timeout failure from a bash tool result. */
export type ShellFailure =
  | {
      kind: "exit";
      exitCode: number;
      outputPath?: string;
    }
  | {
      kind: "timeout";
      timeoutSeconds: number;
      shellExitCode?: number;
      outputPath?: string;
    };

/** Options for finalizing a tool result and retaining any validated spill. */
export type FinishShellOptions = {
  event: ToolResultEvent;
  workspace: Workspace;
  directory: string;
};

/** Verified identity, byte count, and SHA-256 captured for a retained spill. */
export type RetainedSpill = {
  path: string;
  identity: FileIdentity;
  byteLength: bigint;
  sha256: string;
};

/** Function signature for validating and retaining one bash spill file. */
export type RetainSpillFunction = (
  options: Readonly<RetainSpillOptions>,
) => Promise<RetainedSpill>;

/** Per-run shell result tracker preserving validated spills and failures. */
export type ShellGuard = {
  update: (event: Readonly<ToolExecutionUpdateEvent>) => void;
  finish: (
    options: Readonly<FinishShellOptions>,
  ) => Promise<ToolResultEventResult | undefined>;
  takeRetainedSpill: (toolCallId: string) => RetainedSpill | undefined;
  lastFailure: () => ShellFailure | undefined;
};

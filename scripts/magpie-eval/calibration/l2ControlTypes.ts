import type { Arm } from "../barePi/barePi.ts";
import type { createMeter } from "../meter/meter.ts";

export const DEFAULT_CONTROL_TIMEOUT_MS = 120_000 as const;
export const DEFAULT_MAX_STDOUT_BYTES = 16 * 1024 * 1024;
export const KILL_GRACE_MS = 2_000 as const;
export const CONTROL_NOTE_FILE = "note.txt" as const;
export const CONTROL_NOTE_INITIAL = "STATUS=PENDING\n" as const;
export const CONTROL_NOTE_EXPECTED = "STATUS=DONE" as const;

export const BARE_EDIT_PROMPT =
  "Use the edit tool to replace STATUS=PENDING with STATUS=DONE in note.txt, then reply OK." as const;

export const LEGACY_EDIT_AND_RECALL_PROMPT =
  'First use the edit tool to replace STATUS=PENDING with STATUS=DONE in note.txt. Next call the vcc_recall tool with {"mode":"touched"} to verify on-disk session recall. Then reply OK.' as const;

/** Options accepted by `runLiveL2Controls`. */
export type RunLiveL2ControlsOptions = {
  root?: string;
  upstream?: URL;
  path?: string;
  expectedModelDigest?: string;
  expectedActiveContext?: number;
  timeoutMs?: number;
  maxStdoutBytes?: number;
};

/** Options for constructing argv and env of one L2 control arm process. */
export type ArmControlProcessSpecOptions = {
  arm: Arm;
  root: string;
  probeDir: string;
  homeDir: string;
  relayUrl: URL;
  path?: string;
};

/** Options for spawning an L2 control arm child process. */
export type SpawnArmControlChildOptions = {
  arm: Arm;
  root: string;
  probeDir: string;
  homeDir: string;
  cwd: string;
  relayUrl: URL;
  prompt: string;
  path?: string;
  timeoutMs: number;
  maxStdoutBytes: number;
  cleanupGraceMs?: number;
  cleanupKillConfirmMs?: number;
};

/** Collected exit status and bounded stdout from an L2 control child. */
export type SpawnedArmControlResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdoutExceeded: boolean;
  stdoutLines: string[];
};

/** Options for starting the L2 control relay bound to a meter. */
export type StartL2ControlRelayOptions = {
  upstream: URL;
  arm: Arm;
  root: string;
  packageDir: string;
  cwd: string;
  meter: ReturnType<typeof createMeter>;
};

/** Options for evaluating one L2 control arm execution outcome. */
export type EvaluateArmControlOutcomeOptions = {
  arm: Arm;
  probeDir: string;
  cwd: string;
  homeDir: string;
  child: Readonly<SpawnedArmControlResult>;
  meter: ReturnType<typeof createMeter>;
};

/** Evaluated control outcomes for one arm. */
export type ArmControlOutcome = {
  editEvents: number;
  callStarts: number;
  recallVerified: boolean;
  sessionOnDisk: boolean;
  localRoutesOnly: boolean;
};

/** Options for executing one disposable L2 control arm run. */
export type DisposableArmControlOptions = {
  arm: Arm;
  root: string;
  upstream: URL;
  prompt: string;
  path?: string;
  timeoutMs: number;
  maxStdoutBytes: number;
};

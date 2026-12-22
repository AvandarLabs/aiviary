import type {
  ExtensionContext,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import type {
  GuardToolContext,
  PlanningGuardBinding,
  PlanningGuardRuntime,
  Run,
} from "../../guards/bindGuards/bindGuards.types.ts";
import type { Workspace } from "../../guards/safety/safety.types.ts";

/** Schema version for serialized `magpie-plan` RPC status payloads. */
export const PLANNING_STATUS_VERSION = 1 as const;

/** Lifecycle phase carried by a `magpie-plan` RPC status payload. */
export type PlanningStatusPhase = "ready" | "settled";

/** Authenticated status payload serialized into `magpie-plan` status text. */
export type PlanningStatusPayload = {
  version: typeof PLANNING_STATUS_VERSION;
  phase: PlanningStatusPhase;
  runId: string;
  correlation: string;
  cwd: string;
  promptOrdinal: number;
};

/** Parsed `<runId>.<nonce>` correlation token for a planning RPC child. */
export type PlanningRpcToken = {
  runId: string;
  correlation: string;
  token: string;
};

/** Result of inspecting child `process.argv` at lock-extension startup. */
export type PlanningArgvParseResult =
  | { kind: "ordinary" }
  | ({ kind: "planning" } & PlanningRpcToken)
  | { kind: "invalid"; reason: string };

/** Dependencies for building a mutable per-session `PlanningGuardRuntime`. */
export type CreatePlanningGuardRuntimeOptions = {
  binding: Readonly<PlanningGuardBinding>;
  resolveRealCwdFn: (cwd: string) => Promise<string>;
};

/** Options for checking live planning session and run health. */
export type CheckPlanningLivenessOptions = {
  toolContext: GuardToolContext;
  run: Run;
  ctx: ExtensionContext;
  planning: PlanningGuardRuntime;
  expectedWorkspace: Workspace;
};

/** Internal scanned CLI flag token produced by argv inspection. */
export type ScannedFlagToken = {
  kind: "flag";
  flag: string;
  rawArg: string;
  value: string | undefined;
  hasEquals: boolean;
};

/** Internal scanned CLI token before the `--` delimiter. */
export type ScannedArgvToken =
  | ScannedFlagToken
  | { kind: "other"; rawArg: string };

/** Internal summary of child argv scanned before `--`. */
export type ArgvScanSummary = {
  tokens: ScannedArgvToken[];
  sawDelimiter: boolean;
};

/** Internal bundled context for async planning read verification. */
export type RunPlanningAdmissionOptions = {
  toolContext: GuardToolContext;
  run: Run;
  ctx: ExtensionContext;
  planning: PlanningGuardRuntime;
  workspace: Workspace;
  toolCallId: string;
  rawPath: string;
  offset: number | undefined;
  limit: number | undefined;
  checkLiveness: () => ToolCallEventResult | undefined;
};

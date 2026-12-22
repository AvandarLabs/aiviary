import type { BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type {
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import type {
  AdmittedPlanningRead,
  EvaluateToolCallOptions,
  GuardToolCallOutcome,
  GuardToolContext,
  PlanningGuardBinding,
  PlanningGuardRuntime,
  Run,
} from "../guards/bindGuards/bindGuards.types.ts";
import {
  readContextCwd,
  readContextMode,
} from "../guards/bindGuards/createRun/runTimerHelpers.ts";
import { revalidateAfterWait } from "../guards/bindGuards/toolCallHelpers/toolGateHelpers.ts";
import {
  assertWorkspaceCwdIntact,
  createNestedRepoChecker,
  isProtectedWorkspacePathOrIdentity,
  validateRelativePathSegments,
  type NestedRepoChecker,
} from "../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { enumerateDetailed } from "../guards/checkpoint/enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import { assertCapturedScopeIntact } from "../guards/checkpoint/treeIdentity/createTreeIdentity.ts";
import { getSafeRealDirectoryFromPath } from "../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import {
  areIdentitiesEqual,
  arePathsEqual,
  isPathWithin,
} from "../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity, Workspace } from "../guards/safety/safety.types.ts";
import { makeWorkspacePathFromInput } from "../guards/safety/workspacePathHelpers/workspacePathHelpers.ts";
import { isSafePlanningRelativePath } from "./records.ts";
import { PLAN_RUN_ID_PATTERN } from "./store.ts";

/** Internal pi extension string flag carrying `<runId>.<nonce>`. */
export const MAGPIE_PLAN_RPC_FLAG = "magpie-plan-rpc" as const;

/** Dedicated RPC `ctx.ui.setStatus` key emitted by Magpie planning mode. */
export const MAGPIE_PLAN_STATUS_KEY = "magpie-plan" as const;

/** Schema version for serialized `magpie-plan` RPC status payloads. */
export const PLANNING_STATUS_VERSION = 1 as const;

/** Strict lowercase hexadecimal pattern for per-launch correlation nonces. */
export const PLAN_CORRELATION_PATTERN = /^[0-9a-f]{16,64}$/;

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

type ScannedFlagToken = {
  kind: "flag";
  flag: string;
  rawArg: string;
  value: string | undefined;
  hasEquals: boolean;
};

type ScannedArgvToken = ScannedFlagToken | { kind: "other"; rawArg: string };

type ArgvScanSummary = {
  tokens: ScannedArgvToken[];
  sawDelimiter: boolean;
};

const _PLAN_TOKEN_PATTERN = /^([0-9a-f]{32})\.([0-9a-f]{16,64})$/;
const _MAGPIE_CHECKS_CLI_FLAG = "--magpie-checks";
const _MAGPIE_PLAN_RPC_CLI_FLAG = `--${MAGPIE_PLAN_RPC_FLAG}`;
const _ALLOWED_READ_KEYS = new Set(["path", "offset", "limit"]);

const _UNCONDITIONAL_VALUE_FLAGS = new Set([
  "--provider",
  "--model",
  "--models",
  "--api-key",
  "--agent-dir",
  "--session-dir",
  "--system-prompt",
  "--append-system-prompt",
  "--name",
  "-n",
  "--session",
  "--session-id",
  "--fork",
  "--export",
  "--tools",
  "-t",
  "--exclude-tools",
  "-xt",
  "--thinking",
  "--extension",
  "-e",
  "--skill",
  "--prompt-template",
  "--theme",
]);

const _CONDITIONAL_VALUE_FLAGS = new Set([
  "--mode",
  "--use-theme",
  "--tui-mode",
]);

const _KNOWN_BOOLEAN_FLAGS = new Set([
  "-h",
  "--help",
  "--pi-help",
  "-v",
  "--version",
  "-c",
  "--continue",
  "-r",
  "--resume",
  "--no-session",
  "-nt",
  "--no-tools",
  "-nbt",
  "--no-builtin-tools",
  "-ne",
  "--no-extensions",
  "--no-mcp",
  "-ns",
  "--no-skills",
  "-np",
  "--no-prompt-templates",
  "--no-themes",
  "-nc",
  "--no-context-files",
  "--verbose",
  "-a",
  "--approve",
  "-na",
  "--no-approve",
  "--offline",
]);

const _ALLOWED_PLAN_PREFIX_VALUE_FLAGS = new Set([
  "--extension",
  "--append-system-prompt",
  "--theme",
  "--use-theme",
  "--model",
  "--models",
]);

const _ALLOWED_PLAN_PREFIX_BOOLEAN_FLAGS = new Set([
  "--offline",
  "--no-approve",
  "--no-skills",
  "--no-extensions",
  "--no-mcp",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
]);

const _PLANNING_STATUS_SCHEMA = z
  .strictObject({
    version: z.literal(PLANNING_STATUS_VERSION),
    phase: z.enum(["ready", "settled"]),
    runId: z.string().regex(PLAN_RUN_ID_PATTERN),
    correlation: z.string().regex(PLAN_CORRELATION_PATTERN),
    cwd: z
      .string()
      .min(1)
      .refine((value) => {
        return !value.includes("\0") && isAbsolute(value);
      }),
    promptOrdinal: z.number().int().nonnegative().safe(),
  })
  .superRefine((payload, ctx) => {
    if (payload.phase === "ready" && payload.promptOrdinal !== 0) {
      ctx.addIssue({
        code: "custom",
        message: "Ready status must carry promptOrdinal 0.",
      });
    }
    if (payload.phase === "settled" && payload.promptOrdinal < 1) {
      ctx.addIssue({
        code: "custom",
        message: "Settled status must carry promptOrdinal >= 1.",
      });
    }
  });

/**
 * Formats and validates `<runId>.<nonce>` for `--magpie-plan-rpc`.
 */
export function buildPlanningRpcFlagValue(
  options: Readonly<{ runId: string; correlation: string }>,
): string {
  if (!PLAN_RUN_ID_PATTERN.test(options.runId)) {
    throw new Error("Planning runId must be 32 lowercase hex characters.");
  }
  if (!PLAN_CORRELATION_PATTERN.test(options.correlation)) {
    throw new Error(
      "Planning correlation nonce must be 16 to 64 lowercase hex characters.",
    );
  }
  return `${options.runId}.${options.correlation}`;
}

/**
 * Builds the fixed child argv suffix required to launch a planning RPC child.
 */
export function buildPlanningChildArgvSuffix(
  options: Readonly<{ runId: string; correlation: string }>,
): string[] {
  return [
    "--mode",
    "rpc",
    "--no-session",
    _MAGPIE_PLAN_RPC_CLI_FLAG,
    buildPlanningRpcFlagValue(options),
  ];
}

/**
 * Parses and strictly validates one `<runId>.<nonce>` planning RPC flag value.
 */
export function parsePlanningRpcFlagValue(
  rawValue: unknown,
): PlanningRpcToken | undefined {
  if (typeof rawValue !== "string") {
    return undefined;
  }
  const match = _PLAN_TOKEN_PATTERN.exec(rawValue);
  if (match === null) {
    return undefined;
  }
  const runId = match[1];
  const correlation = match[2];
  if (runId === undefined || correlation === undefined) {
    return undefined;
  }
  return { runId, correlation, token: rawValue };
}

type CreateFlagTokenOptions = {
  flag: string;
  rawArg: string;
  value: string | undefined;
  hasEquals: boolean;
  consumed: number;
};

/** Creates one scanned CLI flag token with its consumed argument count. */
function _createFlagToken(options: Readonly<CreateFlagTokenOptions>): {
  token: ScannedArgvToken;
  consumed: number;
} {
  return {
    token: {
      kind: "flag",
      flag: options.flag,
      rawArg: options.rawArg,
      value: options.value,
      hasEquals: options.hasEquals,
    },
    consumed: options.consumed,
  };
}

/** Parses one flag option at `index` using pi 1.8.0's option-value grammar. */
function _consumePiFlag(
  argv: readonly string[],
  index: number,
  arg: string,
): { token: ScannedArgvToken; consumed: number } {
  const next = argv[index + 1];
  const equalsIndex = arg.startsWith("--") ? arg.indexOf("=") : -1;
  if (equalsIndex !== -1) {
    return _createFlagToken({
      flag: arg.slice(0, equalsIndex),
      rawArg: arg,
      value: arg.slice(equalsIndex + 1),
      hasEquals: true,
      consumed: 1,
    });
  }
  if (_KNOWN_BOOLEAN_FLAGS.has(arg)) {
    return _createFlagToken({
      flag: arg,
      rawArg: arg,
      value: undefined,
      hasEquals: false,
      consumed: 1,
    });
  }
  if (_UNCONDITIONAL_VALUE_FLAGS.has(arg)) {
    return _createFlagToken({
      flag: arg,
      rawArg: arg,
      value: next,
      hasEquals: false,
      consumed: next === undefined ? 1 : 2,
    });
  }
  return _consumeConditionalPiFlag({ arg, next });
}

/** Handles conditional pi 1.8.0 value flags (`--mode`, `-p`, unknown `--*`). */
function _consumeConditionalPiFlag(
  options: Readonly<{ arg: string; next: string | undefined }>,
): { token: ScannedArgvToken; consumed: number } {
  const { arg, next } = options;
  let takesValue = false;
  if (_CONDITIONAL_VALUE_FLAGS.has(arg)) {
    takesValue = next !== undefined && !next.startsWith("-");
  } else if (arg === "--print" || arg === "-p") {
    takesValue =
      next !== undefined &&
      !next.startsWith("@") &&
      (!next.startsWith("-") || next.startsWith("---"));
  } else if (arg.startsWith("--")) {
    takesValue =
      next !== undefined && !next.startsWith("-") && !next.startsWith("@");
  }
  return {
    token: {
      kind: "flag",
      flag: arg,
      rawArg: arg,
      value: takesValue ? next : undefined,
      hasEquals: false,
    },
    consumed: takesValue ? 2 : 1,
  };
}

/** Scans child `argv` up to the first real `--` delimiter. */
function _scanArgvBeforeDelimiter(argv: readonly string[]): ArgvScanSummary {
  const tokens: ScannedArgvToken[] = [];
  let skipUntil = 0;
  let sawDelimiter = false;
  argv.forEach((arg, index) => {
    if (sawDelimiter || index < skipUntil) {
      return;
    }
    if (arg === "--") {
      sawDelimiter = true;
      return;
    }
    if (arg.startsWith("-") && arg !== "-") {
      const { token, consumed } = _consumePiFlag(argv, index, arg);
      tokens.push(token);
      skipUntil = index + consumed;
      return;
    }
    tokens.push({ kind: "other", rawArg: arg });
  });
  return { tokens, sawDelimiter };
}

/** Checks prefix tokens match the isolated launcher's exact allowlist. */
function _hasInvalidPlanningPrefix(
  prefixTokens: readonly ScannedArgvToken[],
): boolean {
  return prefixTokens.some((token) => {
    if (token.kind !== "flag" || token.hasEquals) {
      return true;
    }
    if (_ALLOWED_PLAN_PREFIX_BOOLEAN_FLAGS.has(token.flag)) {
      return token.value !== undefined;
    }
    if (_ALLOWED_PLAN_PREFIX_VALUE_FLAGS.has(token.flag)) {
      return token.value === undefined;
    }
    return true;
  });
}

/** Extracts the raw token when the last three tokens match the suffix. */
function _extractSuffixToken(
  tokens: readonly ScannedArgvToken[],
): string | undefined {
  const modeToken = tokens[tokens.length - 3];
  const noSessionToken = tokens[tokens.length - 2];
  const planToken = tokens[tokens.length - 1];
  const isFixedSuffix =
    modeToken?.kind === "flag" &&
    modeToken.flag === "--mode" &&
    !modeToken.hasEquals &&
    modeToken.value === "rpc" &&
    noSessionToken?.kind === "flag" &&
    noSessionToken.flag === "--no-session" &&
    !noSessionToken.hasEquals &&
    planToken?.kind === "flag" &&
    planToken.flag === _MAGPIE_PLAN_RPC_CLI_FLAG &&
    !planToken.hasEquals;
  return isFixedSuffix ? planToken.value : undefined;
}

/** Validates the exact `--mode rpc --no-session --magpie-plan-rpc` end. */
function _validatePlanningSuffix(
  options: Readonly<{
    argv: readonly string[];
    tokens: readonly ScannedArgvToken[];
  }>,
): PlanningArgvParseResult {
  const { argv, tokens } = options;
  const rawToken = _extractSuffixToken(tokens);
  if (rawToken === undefined || argv.length < 5) {
    return {
      kind: "invalid",
      reason:
        "Planning RPC launch requires the fixed suffix --mode rpc --no-session --magpie-plan-rpc <runId>.<nonce>.",
    };
  }
  const expectedSuffix = [
    "--mode",
    "rpc",
    "--no-session",
    _MAGPIE_PLAN_RPC_CLI_FLAG,
    rawToken,
  ];
  const rawSuffix = argv.slice(-5);
  const matchesRaw = expectedSuffix.every((expected, index) => {
    return rawSuffix[index] === expected;
  });
  if (!matchesRaw || _hasInvalidPlanningPrefix(tokens.slice(0, -3))) {
    return {
      kind: "invalid",
      reason:
        "Planning RPC launch allows only isolated launcher flags before the fixed planning suffix.",
    };
  }
  const parsedToken = parsePlanningRpcFlagValue(rawToken);
  return parsedToken === undefined
    ? {
        kind: "invalid",
        reason: "Malformed --magpie-plan-rpc correlation token.",
      }
    : { kind: "planning", ...parsedToken };
}

/**
 * Inspects child `process.argv.slice(2)` to distinguish ordinary launches from
 * fixed-suffix planning RPC launches, ignoring literal data after a real `--`
 * and failing closed without coding fallback on malformed planning arguments.
 */
export function parsePlanningLaunchFromArgv(
  argv: readonly string[],
): PlanningArgvParseResult {
  const { tokens, sawDelimiter } = _scanArgvBeforeDelimiter(argv);
  const planFlags = tokens.filter((token) => {
    return token.kind === "flag" && token.flag === _MAGPIE_PLAN_RPC_CLI_FLAG;
  });
  if (planFlags.length === 0) {
    return { kind: "ordinary" };
  }
  if (sawDelimiter) {
    return {
      kind: "invalid",
      reason:
        "Planning RPC launch cannot include trailing delimiter arguments.",
    };
  }
  if (planFlags.length > 1) {
    return {
      kind: "invalid",
      reason: "Duplicate --magpie-plan-rpc flags are not permitted.",
    };
  }
  const hasChecksFlag = tokens.some((token) => {
    return token.kind === "flag" && token.flag === _MAGPIE_CHECKS_CLI_FLAG;
  });
  if (hasChecksFlag) {
    return {
      kind: "invalid",
      reason: "Planning RPC mode cannot be combined with --magpie-checks.",
    };
  }
  return _validatePlanningSuffix({ argv, tokens });
}

/**
 * Validates and serializes one `magpie-plan` RPC status payload to JSON text.
 */
export function formatPlanningStatusText(
  payload: Readonly<PlanningStatusPayload>,
): string {
  const validated = _PLANNING_STATUS_SCHEMA.parse(payload);
  return JSON.stringify(validated);
}

/**
 * Parses and strictly validates one serialized `magpie-plan` status string.
 */
export function parsePlanningStatusText(
  rawText: unknown,
): PlanningStatusPayload | undefined {
  if (typeof rawText !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    const result = _PLANNING_STATUS_SCHEMA.safeParse(parsed);
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

/** Checks whether `birdHome` overlaps any protected root path or identity. */
function _hasHomeBoundaryOverlap(
  options: Readonly<{
    workspace: Workspace;
    protectedRoots: readonly string[];
  }>,
): boolean {
  const { workspace, protectedRoots } = options;
  const isCaseInsensitive = workspace.isCaseInsensitive;
  const overlapsPath = protectedRoots.some((rootPath) => {
    return (
      isPathWithin({
        parent: rootPath,
        child: workspace.birdHome,
        isCaseInsensitive,
      }) ||
      isPathWithin({
        parent: workspace.birdHome,
        child: rootPath,
        isCaseInsensitive,
      })
    );
  });
  const collidesIdentity =
    areIdentitiesEqual({
      left: workspace.birdHomeIdentity,
      right: workspace.cwdIdentity,
    }) ||
    workspace.gitIdentities.some((gitIdentity) => {
      return areIdentitiesEqual({
        left: workspace.birdHomeIdentity,
        right: gitIdentity,
      });
    });
  return overlapsPath || collidesIdentity;
}

/**
 * Validates that a `createWorkspace()` snapshot is safe for read-only planning
 * (valid Git discovery, cwd outside Git admin dirs, and non-overlapping home).
 */
export function validatePlanningWorkspaceBoundary(
  workspace: Readonly<Workspace>,
): string | undefined {
  if (workspace.git.status === "error") {
    return workspace.git.reason;
  }
  const isCaseInsensitive = workspace.isCaseInsensitive;
  const protectedRoots = [workspace.cwd, workspace.lexicalCwd];
  if (workspace.git.status === "repo") {
    const { topLevel, gitDir, gitCommonDir } = workspace.git;
    if (
      isPathWithin({
        parent: gitDir,
        child: workspace.cwd,
        isCaseInsensitive,
      }) ||
      isPathWithin({
        parent: gitCommonDir,
        child: workspace.cwd,
        isCaseInsensitive,
      })
    ) {
      return "Planning workspace cwd must not reside inside a Git admin directory.";
    }
    if (
      !isPathWithin({
        parent: topLevel,
        child: workspace.cwd,
        isCaseInsensitive,
      })
    ) {
      return "Planning workspace cwd lies outside its Git top-level.";
    }
    protectedRoots.push(topLevel, gitDir, gitCommonDir);
  }
  return _hasHomeBoundaryOverlap({ workspace, protectedRoots })
    ? "Bird home must not overlap workspace cwd, repository, or Git admin roots."
    : undefined;
}

type PlanningRuntimeState = {
  sessionStartAttempted: boolean;
  activeWorkspace: Workspace | undefined;
  failureReason: string | undefined;
  nextPromptOrdinal: number;
  readonly runOrdinals: WeakMap<Run, number>;
  readonly emittedRuns: WeakSet<Run>;
  readonly admittedReads: WeakMap<Run, Map<string, AdmittedPlanningRead>>;
  readonly seenReadCallIds: WeakMap<Run, Set<string>>;
};

/** Builds readiness and workspace-activation methods for planning runtime. */
function _createPlanningStateMethods(
  state: PlanningRuntimeState,
): Pick<
  PlanningGuardRuntime,
  | "isReady"
  | "getWorkspace"
  | "markSessionStartAttempted"
  | "activateReady"
  | "markFailed"
  | "getFailureReason"
> {
  return {
    isReady: () => {
      return (
        state.failureReason === undefined && state.activeWorkspace !== undefined
      );
    },
    getWorkspace: () => {
      return state.activeWorkspace;
    },
    markSessionStartAttempted: () => {
      if (state.sessionStartAttempted) {
        return false;
      }
      state.sessionStartAttempted = true;
      return true;
    },
    activateReady: (workspace) => {
      if (state.failureReason === undefined) {
        state.activeWorkspace = workspace;
      }
    },
    markFailed: (reason) => {
      state.failureReason ??= reason;
      state.activeWorkspace = undefined;
    },
    getFailureReason: () => {
      return state.failureReason;
    },
  };
}

/** Builds per-prompt ordinal registration and single-emission methods. */
function _createPlanningOrdinalMethods(
  state: PlanningRuntimeState,
): Pick<
  PlanningGuardRuntime,
  "registerRunPrompt" | "getRunPromptOrdinal" | "claimSettlementEmission"
> {
  return {
    registerRunPrompt: (run) => {
      if (
        state.failureReason !== undefined ||
        state.activeWorkspace === undefined
      ) {
        return undefined;
      }
      state.nextPromptOrdinal += 1;
      state.runOrdinals.set(run, state.nextPromptOrdinal);
      return state.nextPromptOrdinal;
    },
    getRunPromptOrdinal: (run) => {
      return state.runOrdinals.get(run);
    },
    claimSettlementEmission: (run) => {
      const ordinal = state.runOrdinals.get(run);
      state.admittedReads.delete(run);
      if (ordinal === undefined || state.emittedRuns.has(run)) {
        return undefined;
      }
      state.emittedRuns.add(run);
      return ordinal;
    },
  };
}

/** Records one unique per-run read admission ticket in `state`. */
function _recordRunAdmittedRead(
  options: Readonly<{
    state: PlanningRuntimeState;
    run: Run;
    toolCallId: string;
    admission: Readonly<AdmittedPlanningRead>;
  }>,
): boolean {
  const { state, run, toolCallId, admission } = options;
  if (
    state.failureReason !== undefined ||
    state.activeWorkspace === undefined ||
    state.activeWorkspace !== admission.workspace ||
    state.runOrdinals.get(run) === undefined ||
    toolCallId.trim() === ""
  ) {
    return false;
  }
  const seen = state.seenReadCallIds.get(run) ?? new Set<string>();
  state.seenReadCallIds.set(run, seen);
  const pending =
    state.admittedReads.get(run) ?? new Map<string, AdmittedPlanningRead>();
  if (seen.has(toolCallId)) {
    pending.delete(toolCallId);
    return false;
  }
  seen.add(toolCallId);
  state.admittedReads.set(run, pending);
  pending.set(toolCallId, { ...admission, segments: [...admission.segments] });
  return true;
}

/** Builds per-run one-shot read admission ticket storage methods. */
function _createPlanningAdmissionMethods(
  state: PlanningRuntimeState,
): Pick<PlanningGuardRuntime, "recordAdmittedRead" | "consumeAdmittedRead"> {
  return {
    recordAdmittedRead: ({ run, toolCallId, admission }) => {
      return _recordRunAdmittedRead({ state, run, toolCallId, admission });
    },
    consumeAdmittedRead: ({ run, toolCallId }) => {
      if (
        state.failureReason !== undefined ||
        state.activeWorkspace === undefined ||
        state.runOrdinals.get(run) === undefined
      ) {
        return undefined;
      }
      const pending = state.admittedReads.get(run);
      const entry = pending?.get(toolCallId);
      pending?.delete(toolCallId);
      return entry !== undefined && entry.workspace === state.activeWorkspace
        ? entry
        : undefined;
    },
  };
}

/**
 * Creates the per-session mutable `PlanningGuardRuntime` owned by `bindGuards`.
 */
export function createPlanningGuardRuntime(
  options: Readonly<CreatePlanningGuardRuntimeOptions>,
): PlanningGuardRuntime {
  const { binding, resolveRealCwdFn } = options;
  if (!PLAN_RUN_ID_PATTERN.test(binding.runId)) {
    throw new Error("Planning guard binding requires a 32-hex runId.");
  }
  if (!PLAN_CORRELATION_PATTERN.test(binding.correlation)) {
    throw new Error("Planning guard binding requires a valid correlation.");
  }
  const state: PlanningRuntimeState = {
    sessionStartAttempted: false,
    activeWorkspace: undefined,
    failureReason: undefined,
    nextPromptOrdinal: 0,
    runOrdinals: new WeakMap(),
    emittedRuns: new WeakSet(),
    admittedReads: new WeakMap(),
    seenReadCallIds: new WeakMap(),
  };
  return {
    runId: binding.runId,
    correlation: binding.correlation,
    launchCwd: binding.launchCwd,
    verifyLaunchFlags: binding.verifyLaunchFlags,
    gitEnv: binding.gitEnv,
    enumerateDetailedFn: binding.enumerateDetailedFn ?? enumerateDetailed,
    makeWorkspacePathFromInputFn:
      binding.makeWorkspacePathFromInputFn ?? makeWorkspacePathFromInput,
    openReadFileFn: binding.openReadFileFn ?? open,
    resolveRealCwdFn,
    ..._createPlanningStateMethods(state),
    ..._createPlanningOrdinalMethods(state),
    ..._createPlanningAdmissionMethods(state),
  };
}

/** Checks that an optional read paging argument is a positive safe integer. */
function _isValidReadPagingValue(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 1)
  );
}

/** Extracts a validated plain input object with only allowed `read` keys. */
function _asAllowedReadRecord(
  input: unknown,
):
  | { ok: true; record: Record<string, unknown> }
  | { ok: false; reason: string } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {
      ok: false,
      reason: "Blocked planning read: input must be an object.",
    };
  }
  const record = input as Record<string, unknown>;
  const hasUnknownKey = Object.keys(record).some((key) => {
    return !_ALLOWED_READ_KEYS.has(key);
  });
  return hasUnknownKey
    ? { ok: false, reason: "Blocked planning read: unsupported input key." }
    : { ok: true, record };
}

type ValidatedStockReadInput = {
  rawPath: string;
  offset: number | undefined;
  limit: number | undefined;
};

/** Validates stock `read` input shape, paging integers, and lexical path. */
function _validateStockReadInput(
  event: Readonly<ToolCallEvent>,
): ({ ok: true } & ValidatedStockReadInput) | { ok: false; reason: string } {
  if (event.toolName !== "read") {
    return {
      ok: false,
      reason:
        "Magpie planning mode allows only stock read of eligible workspace files.",
    };
  }
  if (typeof event.toolCallId !== "string" || event.toolCallId.trim() === "") {
    return {
      ok: false,
      reason: "Blocked planning read: toolCallId is missing.",
    };
  }
  const inputRecord = _asAllowedReadRecord(event.input);
  if (!inputRecord.ok) {
    return inputRecord;
  }
  const rawPath = inputRecord.record["path"];
  if (typeof rawPath !== "string" || !isSafePlanningRelativePath(rawPath)) {
    return {
      ok: false,
      reason:
        "Blocked planning read: path must be a safe workspace-relative file path.",
    };
  }
  const rawOffset = inputRecord.record["offset"];
  const rawLimit = inputRecord.record["limit"];
  const validPaging =
    _isValidReadPagingValue(rawOffset) && _isValidReadPagingValue(rawLimit);
  return validPaging
    ? {
        ok: true,
        rawPath,
        offset: rawOffset as number | undefined,
        limit: rawLimit as number | undefined,
      }
    : {
        ok: false,
        reason:
          "Blocked planning read: offset and limit must be positive integers.",
      };
}

/** Options for checking live planning session and run health. */
export type CheckPlanningLivenessOptions = {
  toolContext: GuardToolContext;
  run: Run;
  ctx: ExtensionContext;
  planning: PlanningGuardRuntime;
  expectedWorkspace: Workspace;
};

/**
 * Checks ownership, runtime, settling, cancel, budget, and planning policy
 * state, returning a block outcome when execution must not proceed.
 */
export function checkPlanningLiveness(
  options: Readonly<CheckPlanningLivenessOptions>,
): ToolCallEventResult | undefined {
  const { toolContext, run, ctx, planning, expectedWorkspace } = options;
  const afterWait = revalidateAfterWait({ toolContext, run, ctx });
  if (afterWait !== undefined) {
    return afterWait;
  }
  if (run.isSettling()) {
    return {
      block: true,
      reason: "Magpie blocked tool execution while the run is settling.",
    };
  }
  if (run.getEvidenceSignal().aborted) {
    return { block: true, reason: "Blocked: run was cancelled." };
  }
  if (readContextMode(ctx) !== "rpc") {
    return {
      block: true,
      reason: "Blocked: planning mode requires RPC execution.",
    };
  }
  if (
    !planning.isReady() ||
    planning.getWorkspace() !== expectedWorkspace ||
    planning.getRunPromptOrdinal(run) === undefined
  ) {
    return {
      block: true,
      reason: "Blocked: planning read-only policy is inactive.",
    };
  }
  return undefined;
}

/** Verifies `workspace.birdHome` canonical path and inode identity. */
export async function assertBirdHomeIntact(
  workspace: Readonly<Workspace>,
): Promise<void> {
  const canonicalHome = await getSafeRealDirectoryFromPath({
    path: workspace.birdHome,
    label: "birdHome",
  });
  if (canonicalHome !== workspace.birdHome) {
    throw new Error("Bird home canonical path drifted.");
  }
  const homeStats = await lstat(canonicalHome, { bigint: true });
  if (
    homeStats.isSymbolicLink() ||
    !homeStats.isDirectory() ||
    !areIdentitiesEqual({
      left: { dev: homeStats.dev, ino: homeStats.ino },
      right: workspace.birdHomeIdentity,
    })
  ) {
    throw new Error("Bird home identity drifted.");
  }
}

/** Verifies live `ctx.cwd`, Git/plain scope, and bird-home identity. */
async function _assertPlanningScopeLive(
  options: Readonly<{
    workspace: Workspace;
    ctx: ExtensionContext;
    planning: PlanningGuardRuntime;
  }>,
): Promise<void> {
  const { workspace, ctx, planning } = options;
  const rawCwd = readContextCwd(ctx);
  if (rawCwd.trim() === "" || rawCwd.includes("\0")) {
    throw new Error("Working directory is unavailable for planning read.");
  }
  const canonicalCwd = await planning.resolveRealCwdFn(rawCwd);
  if (canonicalCwd !== workspace.cwd || readContextCwd(ctx) !== rawCwd) {
    throw new Error("Working directory drifted from pinned planning root.");
  }
  const sourceMode = workspace.git.status === "repo" ? "git" : "plain";
  await assertCapturedScopeIntact({
    workspace,
    sourceMode,
    gitEnv: planning.gitEnv,
  });
  await assertBirdHomeIntact(workspace);
}

/** Verifies one existing parent directory during safe component walking. */
export async function assertSafeReadParent(
  options: Readonly<{
    workspace: Workspace;
    parentPath: string;
    nestedRepoChecker: NestedRepoChecker;
  }>,
): Promise<void> {
  const { workspace, parentPath, nestedRepoChecker } = options;
  const stats = await lstat(parentPath, { bigint: true });
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error("Planning read parent must be a real directory.");
  }
  const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
  if (
    isProtectedWorkspacePathOrIdentity({
      workspace,
      absolutePath: parentPath,
      identity,
    })
  ) {
    throw new Error("Planning read parent resides in a protected location.");
  }
  if (await nestedRepoChecker.isNestedRepo(parentPath)) {
    throw new Error("Planning read parent resides in a nested repository.");
  }
  if ((await realpath(parentPath)) !== parentPath) {
    throw new Error("Planning read parent canonical path drifted.");
  }
}

type WalkPlanningParentsOptions = {
  workspace: Workspace;
  parentSegments: readonly string[];
  nestedRepoChecker: NestedRepoChecker;
  checkLiveness: () => ToolCallEventResult | undefined;
};

/** Walks parent segments sequentially, rechecking liveness after every step. */
async function _walkPlanningParents(
  options: Readonly<WalkPlanningParentsOptions>,
): Promise<ToolCallEventResult | undefined> {
  const { workspace, parentSegments, nestedRepoChecker, checkLiveness } =
    options;
  const stepParent = async (
    index: number,
    currentPath: string,
  ): Promise<ToolCallEventResult | undefined> => {
    const segment = parentSegments[index];
    if (segment === undefined) {
      return undefined;
    }
    const nextPath = join(currentPath, segment);
    await assertSafeReadParent({
      workspace,
      parentPath: nextPath,
      nestedRepoChecker,
    });
    const livenessBlock = checkLiveness();
    if (livenessBlock !== undefined) {
      return livenessBlock;
    }
    return stepParent(index + 1, nextPath);
  };
  return stepParent(0, workspace.cwd);
}

/** Checks whether a canonical leaf lies strictly inside `workspace.cwd`. */
export function isStrictLeafInsideWorkspace(
  options: Readonly<{
    workspace: Workspace;
    leafPath: string;
    canonicalPath: string;
  }>,
): boolean {
  const { workspace, leafPath, canonicalPath } = options;
  const isCaseInsensitive = workspace.isCaseInsensitive;
  return (
    canonicalPath === leafPath &&
    isPathWithin({
      parent: workspace.cwd,
      child: canonicalPath,
      isCaseInsensitive,
    }) &&
    !arePathsEqual({
      left: workspace.cwd,
      right: canonicalPath,
      isCaseInsensitive,
    })
  );
}

/** Validates leaf `lstat`, `realpath`, protection, and containment. */
async function _inspectSafeReadLeaf(
  options: Readonly<{ workspace: Workspace; leafPath: string }>,
): Promise<
  | { ok: true; canonicalPath: string; identity: FileIdentity }
  | { ok: false; reason: string }
> {
  const { workspace, leafPath } = options;
  const leafStats: BigIntStats = await lstat(leafPath, { bigint: true });
  if (
    leafStats.isSymbolicLink() ||
    !leafStats.isFile() ||
    leafStats.nlink !== 1n
  ) {
    return {
      ok: false,
      reason:
        "Blocked planning read: target must be a single-link regular file.",
    };
  }
  const identity: FileIdentity = { dev: leafStats.dev, ino: leafStats.ino };
  if (
    isProtectedWorkspacePathOrIdentity({
      workspace,
      absolutePath: leafPath,
      identity,
    })
  ) {
    return {
      ok: false,
      reason: "Blocked planning read: target resides in a protected location.",
    };
  }
  const canonicalPath = await realpath(leafPath);
  return isStrictLeafInsideWorkspace({ workspace, leafPath, canonicalPath })
    ? { ok: true, canonicalPath, identity }
    : {
        ok: false,
        reason:
          "Blocked planning read: target canonical path disagrees with workspace location.",
      };
}

type VerifyPiReadAgreementOptions = {
  workspace: Workspace;
  rawPath: string;
  expectedPath: string;
  expectedIdentity: FileIdentity;
  planning: PlanningGuardRuntime;
};

/** Verifies `makeWorkspacePathFromInput` in `pi-read` mode agrees fully. */
async function _verifyPiReadAgreement(
  options: Readonly<VerifyPiReadAgreementOptions>,
): Promise<string | undefined> {
  const { workspace, rawPath, expectedPath, expectedIdentity, planning } =
    options;
  const resolved = await planning.makeWorkspacePathFromInputFn({
    workspace,
    rawPath,
    mode: "pi-read",
    baseDir: workspace.cwd,
  });
  if (!resolved.ok) {
    return `Blocked planning read: ${resolved.reason}`;
  }
  if (resolved.protectedReason !== undefined) {
    return `Blocked planning read: ${resolved.protectedReason}`;
  }
  const { target } = resolved;
  const agrees =
    target.exists &&
    target.isFile &&
    !target.isDirectory &&
    !target.isSymlink &&
    target.isWithinWorkspace &&
    target.isLexicallyWithinWorkspace &&
    target.canonicalPath === expectedPath &&
    areIdentitiesEqual({ left: target.identity, right: expectedIdentity });
  return agrees
    ? undefined
    : "Blocked planning read: pi-read resolution disagreed on file identity or containment.";
}

type VerifyPostWaitFileIdentityOptions = {
  workspace: Workspace;
  ctx: ExtensionContext;
  planning: PlanningGuardRuntime;
  expectedPath: string;
  expectedIdentity: FileIdentity;
};

/** Rechecks live `ctx.cwd`, bird home, and leaf identity after all waits. */
async function _verifyPostWaitFileIdentity(
  options: Readonly<VerifyPostWaitFileIdentityOptions>,
): Promise<string | undefined> {
  const { workspace, ctx, planning, expectedPath, expectedIdentity } = options;
  const rawCwd = readContextCwd(ctx);
  if (rawCwd.trim() === "" || rawCwd.includes("\0")) {
    return "Blocked planning read: working directory became unavailable.";
  }
  const canonicalCwd = await planning.resolveRealCwdFn(rawCwd);
  if (canonicalCwd !== workspace.cwd) {
    return "Blocked planning read: working directory drifted during admission.";
  }
  await assertWorkspaceCwdIntact(workspace);
  await assertBirdHomeIntact(workspace);
  const liveStats = await lstat(expectedPath, { bigint: true });
  const liveCanonical = await realpath(expectedPath);
  const unchanged =
    readContextCwd(ctx) === rawCwd &&
    !liveStats.isSymbolicLink() &&
    liveStats.isFile() &&
    liveStats.nlink === 1n &&
    liveCanonical === expectedPath &&
    areIdentitiesEqual({
      left: { dev: liveStats.dev, ino: liveStats.ino },
      right: expectedIdentity,
    });
  return unchanged
    ? undefined
    : "Blocked planning read: target changed while awaiting admission.";
}

type RunPlanningAdmissionOptions = {
  toolContext: GuardToolContext;
  run: Run;
  ctx: ExtensionContext;
  planning: PlanningGuardRuntime;
  workspace: Workspace;
  toolCallId: string;
  rawPath: string;
  offset: number | undefined;
  limit: number | undefined;
};

/** Blocks with `safetyBlocks` increment when the run is still live. */
function _recordPolicyBlock(
  options: Readonly<{ run: Run; reason: string }>,
): ToolCallEventResult {
  if (
    !options.run.isSettled() &&
    !options.run.isDisposed() &&
    options.run.getStopReason() === undefined
  ) {
    options.run.incrementSafetyBlocks();
  }
  return { block: true, reason: options.reason };
}

/** Verifies scope and exact membership in freshly enumerated present files. */
async function _verifyEnumeratedPresentPath(
  options: Readonly<RunPlanningAdmissionOptions> & {
    checkLiveness: () => ToolCallEventResult | undefined;
  },
): Promise<ToolCallEventResult | undefined> {
  const { workspace, ctx, planning, rawPath, run, checkLiveness } = options;
  await _assertPlanningScopeLive({ workspace, ctx, planning });
  const afterScope = checkLiveness();
  if (afterScope !== undefined) {
    return afterScope;
  }
  const enumeration = await planning.enumerateDetailedFn({
    workspace,
    gitEnv: planning.gitEnv,
  });
  const afterEnum = checkLiveness();
  if (afterEnum !== undefined) {
    return afterEnum;
  }
  const isPresentEligible =
    enumeration.paths.includes(rawPath) &&
    !enumeration.absentPaths.has(rawPath);
  return isPresentEligible
    ? undefined
    : _recordPolicyBlock({
        run,
        reason:
          "Blocked planning read: file is not an eligible present workspace file.",
      });
}

type VerifyLeafRecheckOptions = {
  workspace: Workspace;
  ctx: ExtensionContext;
  toolCallId: string;
  rawPath: string;
  offset: number | undefined;
  limit: number | undefined;
  segments: string[];
  expectedPath: string;
  expectedIdentity: FileIdentity;
  planning: PlanningGuardRuntime;
  run: Run;
  checkLiveness: () => ToolCallEventResult | undefined;
};

/** Runs `pi-read` agreement, post-wait recheck, and pins admission ticket. */
async function _verifyLeafResolutionAndRecheck(
  options: Readonly<VerifyLeafRecheckOptions>,
): Promise<GuardToolCallOutcome> {
  const { run, checkLiveness } = options;
  const piReadError = await _verifyPiReadAgreement(options);
  const afterPiRead = checkLiveness();
  if (afterPiRead !== undefined) {
    return afterPiRead;
  }
  if (piReadError !== undefined) {
    return _recordPolicyBlock({ run, reason: piReadError });
  }
  const postWaitError = await _verifyPostWaitFileIdentity(options);
  const afterFinal = checkLiveness();
  if (afterFinal !== undefined) {
    return afterFinal;
  }
  if (postWaitError !== undefined) {
    return _recordPolicyBlock({ run, reason: postWaitError });
  }
  const recorded = options.planning.recordAdmittedRead({
    run,
    toolCallId: options.toolCallId,
    admission: {
      rawPath: options.rawPath,
      offset: options.offset,
      limit: options.limit,
      segments: options.segments,
      canonicalPath: options.expectedPath,
      identity: options.expectedIdentity,
      workspace: options.workspace,
    },
  });
  return recorded
    ? undefined
    : _recordPolicyBlock({
        run,
        reason: "Blocked planning read: duplicate or inactive read admission.",
      });
}

/** Runs component walk, `pi-read` agreement, and final post-wait check. */
async function _verifyWalkAndIdentity(
  options: Readonly<RunPlanningAdmissionOptions> & {
    checkLiveness: () => ToolCallEventResult | undefined;
  },
): Promise<GuardToolCallOutcome> {
  const { workspace, ctx, planning, rawPath, run, checkLiveness } = options;
  const segments = validateRelativePathSegments(rawPath);
  const parentBlock = await _walkPlanningParents({
    workspace,
    parentSegments: segments.slice(0, -1),
    nestedRepoChecker: createNestedRepoChecker(planning.gitEnv),
    checkLiveness,
  });
  if (parentBlock !== undefined) {
    return parentBlock;
  }
  const leafPath = join(workspace.cwd, ...segments);
  const leaf = await _inspectSafeReadLeaf({ workspace, leafPath });
  const afterLeaf = checkLiveness();
  if (afterLeaf !== undefined) {
    return afterLeaf;
  }
  if (!leaf.ok) {
    return _recordPolicyBlock({ run, reason: leaf.reason });
  }
  return _verifyLeafResolutionAndRecheck({
    workspace,
    ctx,
    toolCallId: options.toolCallId,
    rawPath,
    offset: options.offset,
    limit: options.limit,
    segments,
    expectedPath: leaf.canonicalPath,
    expectedIdentity: leaf.identity,
    planning,
    run,
    checkLiveness,
  });
}

/** Executes tracked async planning read checks with fail-closed catch. */
async function _runTrackedPlanningReadChecks(
  options: Readonly<RunPlanningAdmissionOptions> & {
    checkLiveness: () => ToolCallEventResult | undefined;
  },
): Promise<GuardToolCallOutcome> {
  try {
    return await options.run.trackInFlight(
      (async (): Promise<GuardToolCallOutcome> => {
        const enumBlock = await _verifyEnumeratedPresentPath(options);
        if (enumBlock !== undefined) {
          return enumBlock;
        }
        return _verifyWalkAndIdentity(options);
      })(),
    );
  } catch {
    return _recordPolicyBlock({
      run: options.run,
      reason:
        "Magpie blocked planning read because workspace eligibility could not be verified.",
    });
  }
}

type ReadyPlanningContextResult =
  | {
      ok: true;
      planning: PlanningGuardRuntime;
      run: Run;
      workspace: Workspace;
      checkLiveness: () => ToolCallEventResult | undefined;
    }
  | { ok: false; block: ToolCallEventResult };

/** Extracts ready planning context or returns an immediate block outcome. */
function _resolveReadyPlanningContext(
  options: Readonly<EvaluateToolCallOptions>,
): ReadyPlanningContextResult {
  const { toolContext, ctx } = options;
  const planning = toolContext.planning;
  const run = toolContext.getActiveRun();
  if (planning === undefined || run === undefined) {
    return {
      ok: false,
      block: {
        block: true,
        reason: "Magpie blocked tool execution outside an active planning run.",
      },
    };
  }
  const workspace = planning.getWorkspace();
  if (!planning.isReady() || workspace === undefined) {
    return {
      ok: false,
      block: _recordPolicyBlock({
        run,
        reason:
          "Magpie blocked tool execution because planning read-only policy is not ready.",
      }),
    };
  }
  const checkLiveness = (): ToolCallEventResult | undefined => {
    return checkPlanningLiveness({
      toolContext,
      run,
      ctx,
      planning,
      expectedWorkspace: workspace,
    });
  };
  const preBlock = checkLiveness();
  return preBlock !== undefined
    ? { ok: false, block: preBlock }
    : { ok: true, planning, run, workspace, checkLiveness };
}

/**
 * Evaluates a `tool_call` in planning mode under deny-by-default rules.
 *
 * Admits only stock `read` calls with valid positive integer paging (when
 * present) targeting an exact enumerated present eligible regular file whose
 * safe component walk, `makeWorkspacePathFromInput` (`pi-read`) resolution,
 * and post-wait filesystem identity all agree. Converts every error into an
 * explicit `{ block: true, reason }` without mutating `event.input`.
 */
export async function admitPlanningRead(
  options: Readonly<EvaluateToolCallOptions>,
): Promise<GuardToolCallOutcome> {
  const ready = _resolveReadyPlanningContext(options);
  if (!ready.ok) {
    return ready.block;
  }
  const parsedInput = _validateStockReadInput(options.event);
  if (!parsedInput.ok) {
    return _recordPolicyBlock({ run: ready.run, reason: parsedInput.reason });
  }
  return _runTrackedPlanningReadChecks({
    toolContext: options.toolContext,
    run: ready.run,
    ctx: options.ctx,
    planning: ready.planning,
    workspace: ready.workspace,
    toolCallId: options.event.toolCallId,
    rawPath: parsedInput.rawPath,
    offset: parsedInput.offset,
    limit: parsedInput.limit,
    checkLiveness: ready.checkLiveness,
  });
}

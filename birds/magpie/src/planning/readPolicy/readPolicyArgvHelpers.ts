import { PLAN_RUN_ID_PATTERN } from "../records/recordsPathHelpers.ts";
import type {
  ArgvScanSummary,
  PlanningArgvParseResult,
  PlanningRpcToken,
  ScannedArgvToken,
} from "./readPolicy.types.ts";

/** Internal pi extension string flag carrying `<runId>.<nonce>`. */
export const MAGPIE_PLAN_RPC_FLAG = "magpie-plan-rpc" as const;

/** Strict lowercase hexadecimal pattern for per-launch correlation nonces. */
export const PLAN_CORRELATION_PATTERN = /^[0-9a-f]{16,64}$/;

const _PLAN_TOKEN_PATTERN = /^([0-9a-f]{32})\.([0-9a-f]{16,64})$/;
const _MAGPIE_CHECKS_CLI_FLAG = "--magpie-checks";
const _MAGPIE_PLAN_RPC_CLI_FLAG = `--${MAGPIE_PLAN_RPC_FLAG}`;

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

/** Formats and validates `<runId>.<nonce>` for `--magpie-plan-rpc`. */
export function buildPlanningRpcFlagFromIdentity(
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

/** Builds the fixed child argv suffix to launch a planning RPC child. */
export function buildPlanningChildArgvSuffixFromIdentity(
  options: Readonly<{ runId: string; correlation: string }>,
): string[] {
  return [
    "--mode",
    "rpc",
    "--no-session",
    _MAGPIE_PLAN_RPC_CLI_FLAG,
    buildPlanningRpcFlagFromIdentity(options),
  ];
}

/** Parses and validates one `<runId>.<nonce>` planning RPC flag value. */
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

/** Handles conditional pi 1.8.0 value flags (`--mode`, `-p`, unknown `--*`). */
function _consumeConditionalPiFlag(
  options: Readonly<{ flagArgument: string; nextArgument: string | undefined }>,
): { token: ScannedArgvToken; consumed: number } {
  const { flagArgument, nextArgument } = options;
  let takesValue = false;
  if (_CONDITIONAL_VALUE_FLAGS.has(flagArgument)) {
    takesValue = nextArgument !== undefined && !nextArgument.startsWith("-");
  } else if (flagArgument === "--print" || flagArgument === "-p") {
    takesValue =
      nextArgument !== undefined &&
      !nextArgument.startsWith("@") &&
      (!nextArgument.startsWith("-") || nextArgument.startsWith("---"));
  } else if (flagArgument.startsWith("--")) {
    takesValue =
      nextArgument !== undefined &&
      !nextArgument.startsWith("-") &&
      !nextArgument.startsWith("@");
  }
  return {
    token: {
      kind: "flag",
      flag: flagArgument,
      rawArg: flagArgument,
      value: takesValue ? nextArgument : undefined,
      hasEquals: false,
    },
    consumed: takesValue ? 2 : 1,
  };
}

/** Parses one flag option at `index` using pi 1.8.0's option-value grammar. */
function _consumePiFlag(
  argv: readonly string[],
  index: number,
  flagArgument: string,
): { token: ScannedArgvToken; consumed: number } {
  const nextArgument = argv[index + 1];
  const equalsIndex = flagArgument.startsWith("--")
    ? flagArgument.indexOf("=")
    : -1;
  if (equalsIndex !== -1) {
    return _createFlagToken({
      flag: flagArgument.slice(0, equalsIndex),
      rawArg: flagArgument,
      value: flagArgument.slice(equalsIndex + 1),
      hasEquals: true,
      consumed: 1,
    });
  }
  if (_KNOWN_BOOLEAN_FLAGS.has(flagArgument)) {
    return _createFlagToken({
      flag: flagArgument,
      rawArg: flagArgument,
      value: undefined,
      hasEquals: false,
      consumed: 1,
    });
  }
  if (_UNCONDITIONAL_VALUE_FLAGS.has(flagArgument)) {
    return _createFlagToken({
      flag: flagArgument,
      rawArg: flagArgument,
      value: nextArgument,
      hasEquals: false,
      consumed: nextArgument === undefined ? 1 : 2,
    });
  }
  return _consumeConditionalPiFlag({ flagArgument, nextArgument });
}

/** Scans child `argv` up to the first real `--` delimiter. */
function _scanArgvBeforeDelimiter(argv: readonly string[]): ArgvScanSummary {
  const tokens: ScannedArgvToken[] = [];
  let skipUntil = 0;
  let sawDelimiter = false;
  argv.forEach((argument, index) => {
    if (sawDelimiter || index < skipUntil) {
      return;
    }
    if (argument === "--") {
      sawDelimiter = true;
      return;
    }
    if (argument.startsWith("-") && argument !== "-") {
      const { token, consumed } = _consumePiFlag(argv, index, argument);
      tokens.push(token);
      skipUntil = index + consumed;
      return;
    }
    tokens.push({ kind: "other", rawArg: argument });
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

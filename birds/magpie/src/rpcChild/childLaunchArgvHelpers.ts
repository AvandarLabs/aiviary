import { RPC_CHILD_WORDING } from "./rpcChild.constants.ts";
import type { RpcChildHooks } from "./rpcChild.types.ts";

const _MAGPIE_CHECKS_CLI_FLAG = "--magpie-checks";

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

const _ALLOWED_PREFIX_VALUE_FLAGS = new Set([
  "--extension",
  "--append-system-prompt",
  "--theme",
  "--use-theme",
  "--model",
  "--models",
]);

const _ALLOWED_PREFIX_BOOLEAN_FLAGS = new Set([
  "--offline",
  "--no-approve",
  "--no-skills",
  "--no-extensions",
  "--no-mcp",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
]);

/** The fixed launch of one kind of guarded child. */
export type ChildLaunchKind = {
  label: RpcChildHooks["label"];
  /** Internal pi flag that carries the launch token, without its dashes. */
  flag: string;
  /** How the token is written in diagnostics, such as `<runId>.<nonce>`. */
  tokenFormat: string;
};

/** What a child's arguments say about one kind of guarded launch. */
export type ChildLaunchArgvResult =
  | { kind: "ordinary" }
  | { kind: "launch"; token: string }
  | { kind: "invalid"; reason: string };

type ScannedFlagToken = {
  kind: "flag";
  flag: string;
  rawArg: string;
  value: string | undefined;
  hasEquals: boolean;
};

type ScannedArgvToken = ScannedFlagToken | { kind: "other"; rawArg: string };

type ArgvScanSummary = { tokens: ScannedArgvToken[]; sawDelimiter: boolean };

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
  options: Readonly<{
    argv: readonly string[];
    index: number;
    flagArgument: string;
  }>,
): { token: ScannedArgvToken; consumed: number } {
  const { argv, index, flagArgument } = options;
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
      const { token, consumed } = _consumePiFlag({
        argv,
        index,
        flagArgument: argument,
      });
      tokens.push(token);
      skipUntil = index + consumed;
      return;
    }
    tokens.push({ kind: "other", rawArg: argument });
  });
  return { tokens, sawDelimiter };
}

/** Checks prefix tokens match the isolated launcher's exact allowlist. */
function _hasInvalidPrefix(prefixTokens: readonly ScannedArgvToken[]): boolean {
  return prefixTokens.some((token) => {
    if (token.kind !== "flag" || token.hasEquals) {
      return true;
    }
    if (_ALLOWED_PREFIX_BOOLEAN_FLAGS.has(token.flag)) {
      return token.value !== undefined;
    }
    if (_ALLOWED_PREFIX_VALUE_FLAGS.has(token.flag)) {
      return token.value === undefined;
    }
    return true;
  });
}

/** Builds the fixed arguments that start one kind of guarded child. */
export function buildChildLaunchArgvSuffix(
  options: Readonly<{ flag: string; token: string }>,
): string[] {
  return ["--mode", "rpc", "--no-session", `--${options.flag}`, options.token];
}

/** Checks one scanned token is `flag`, written without `=`. */
function _isPlainFlag(
  token: Readonly<ScannedArgvToken> | undefined,
  flag: string,
): token is ScannedFlagToken {
  return token?.kind === "flag" && token.flag === flag && !token.hasEquals;
}

/**
 * Returns the launch token when the arguments end with the fixed suffix.
 *
 * Compares scanned tokens, because an earlier flag such as `--model` could
 * otherwise take `--mode` as its value.
 */
function _findSuffixToken(
  options: Readonly<{ tokens: readonly ScannedArgvToken[]; flag: string }>,
): string | undefined {
  const [modeToken, noSessionToken, launchToken] = options.tokens.slice(-3);
  return _isPlainFlag(modeToken, "--mode") &&
    modeToken.value === "rpc" &&
    _isPlainFlag(noSessionToken, "--no-session") &&
    _isPlainFlag(launchToken, `--${options.flag}`)
    ? launchToken.value
    : undefined;
}

/** Finds why a guarded launch is refused before its suffix is examined. */
function _findLaunchRefusal(
  options: Readonly<{
    scan: ArgvScanSummary;
    launch: ChildLaunchKind;
    flagCount: number;
  }>,
): string | undefined {
  const { scan, launch, flagCount } = options;
  const { title } = RPC_CHILD_WORDING[launch.label];
  if (scan.sawDelimiter) {
    return `${title} RPC launch cannot include trailing delimiter arguments.`;
  }
  if (flagCount > 1) {
    return `Duplicate --${launch.flag} flags are not permitted.`;
  }
  const hasChecksFlag = scan.tokens.some((token) => {
    return token.kind === "flag" && token.flag === _MAGPIE_CHECKS_CLI_FLAG;
  });
  return hasChecksFlag
    ? `${title} RPC mode cannot be combined with --magpie-checks.`
    : undefined;
}

/**
 * Inspects a child's `process.argv.slice(2)` for one kind of guarded launch.
 *
 * Ignores literal data after a real `--`. A launch that uses the flag in any
 * other way than the fixed suffix is invalid, so it never falls back to an
 * ordinary coding session.
 */
export function parseChildLaunchFromArgv(
  options: Readonly<{ argv: readonly string[]; launch: ChildLaunchKind }>,
): ChildLaunchArgvResult {
  const { argv, launch } = options;
  const { title } = RPC_CHILD_WORDING[launch.label];
  const scan = _scanArgvBeforeDelimiter(argv);
  const flagCount = scan.tokens.filter((token) => {
    return token.kind === "flag" && token.flag === `--${launch.flag}`;
  }).length;
  if (flagCount === 0) {
    return { kind: "ordinary" };
  }
  const refusal = _findLaunchRefusal({ scan, launch, flagCount });
  if (refusal !== undefined) {
    return { kind: "invalid", reason: refusal };
  }
  const token = _findSuffixToken({ tokens: scan.tokens, flag: launch.flag });
  if (token === undefined) {
    return {
      kind: "invalid",
      reason: `${title} RPC launch requires the fixed suffix --mode rpc --no-session --${launch.flag} ${launch.tokenFormat}.`,
    };
  }
  return _hasInvalidPrefix(scan.tokens.slice(0, -3))
    ? {
        kind: "invalid",
        reason: `${title} RPC launch allows only isolated launcher flags before the fixed ${launch.label} suffix.`,
      }
    : { kind: "launch", token };
}

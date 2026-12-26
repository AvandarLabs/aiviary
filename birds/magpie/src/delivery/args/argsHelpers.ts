import { parseArgs } from "node:util";
import {
  PLAN_RUN_ID_PATTERN,
  SHA256_HEX_PATTERN,
  isValidExcerpt,
} from "../../planning/records/recordsPathHelpers.ts";
import { MAGPIE_BUILD_FLAG } from "../invocationHelpers.ts";
import type { DeliveryRequest } from "./args.types.ts";

const _PARSE_OPTIONS = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  base: { type: "string" },
  remote: { type: "string" },
  resume: { type: "string" },
  "accept-changes": { type: "boolean" },
  status: { type: "boolean" },
  "open-pr": { type: "string" },
  close: { type: "boolean" },
  "non-interactive": { type: "boolean" },
} as const;

const _RESUME_ACTION_NAMES = [
  "accept-changes",
  "status",
  "open-pr",
  "close",
] as const;

type ParseConfig = {
  args: string[];
  options: typeof _PARSE_OPTIONS;
  strict: true;
  allowPositionals: true;
  tokens: true;
};

type ResumeActionName = (typeof _RESUME_ACTION_NAMES)[number];

type ParsedOptions = Pick<
  ReturnType<typeof _parseTokens>,
  "values" | "positionals"
> & { names: ReadonlySet<string> };

/** Builds the single source of `--help` text for `magpie --magpie-build`. */
export function buildDeliveryHelp(): string {
  return `Magpie build: carry out an approved plan task by task, and check every step.

Usage:
  magpie --magpie-build <plan-id> [--base <branch>] [--remote <name>] [--non-interactive]
  magpie --magpie-build --resume <build-id> [--accept-changes] [--base <branch>] [--remote <name>] [--non-interactive]
  magpie --magpie-build --resume <build-id> --status
  magpie --magpie-build --resume <build-id> --open-pr <handoff-sha256> [--non-interactive]
  magpie --magpie-build --resume <build-id> --close

A build changes files in this folder. It never commits, pushes, or changes Git
until you confirm the exact pull request that it shows. Then --open-pr commits
the listed files on a new branch, pushes it, and opens the pull request with gh.
If that stops halfway, the same command goes on from there.
Magpie runs the plan's checks itself, before and after every task. One JSON
result goes to stdout. A build that stops prints why on stderr and exits 1.

New-build options:
  <plan-id>                    32-hex ID of an approved plan in this folder.

Resume options:
  --resume <build-id>          Existing 32-hex build ID in this folder.
  --accept-changes             Keep files that were changed since the build stopped.
  --status                     Show the saved build offline (zero model calls).
  --open-pr <handoff-sha256>   Publish the hand-off with exactly this 64-hex digest.
  --close                      End the build offline and keep its files.

Pull request options:
  --base <branch>              Branch that the pull request merges into.
  --remote <name>              Git remote that receives the new branch.

General options:
  --non-interactive            Ask nothing: refuse every command that needs consent,
                               and let neither Git nor gh ask while publishing.
  -h, --help                   Show this build help (standalone).
  -v, --version                Show Magpie version (standalone).

Examples:
  magpie --magpie-build <plan-id>
  magpie --magpie-build --resume <build-id> --status
  magpie --magpie-build --resume <build-id> --accept-changes
`;
}

/** Creates a grammar error with advice on where to find the rules. */
function _createUsageError(
  options: Readonly<{ message: string; cause?: unknown }>,
): Error & { fix: string } {
  const { message, cause } = options;
  return Object.assign(new Error(message, { cause }), {
    fix: "Run `magpie --magpie-build --help` to see every option.",
  });
}

/** Tokenizes the arguments with the strict rules of `node:util`. */
function _parseTokens(
  argv: readonly string[],
): ReturnType<typeof parseArgs<ParseConfig>> {
  return parseArgs<ParseConfig>({
    args: [...argv],
    options: _PARSE_OPTIONS,
    strict: true,
    allowPositionals: true,
    tokens: true,
  });
}

/** Parses the options and refuses duplicates and a `--` terminator. */
function _parseOptions(argv: readonly string[]): ParsedOptions {
  const { values, positionals, tokens } = (() => {
    try {
      return _parseTokens(argv);
    } catch (error: unknown) {
      throw _createUsageError({
        message: error instanceof Error ? error.message : String(error),
        cause: error,
      });
    }
  })();
  const names = tokens.flatMap((token) => {
    return token.kind === "option" ? [token.name] : [];
  });
  const duplicateName = names.find((name, index) => {
    return names.indexOf(name) !== index;
  });
  if (duplicateName !== undefined) {
    throw _createUsageError({
      message: `Duplicate option --${duplicateName} is not allowed.`,
    });
  }
  const hasTerminator = tokens.some((token) => {
    return token.kind === "option-terminator";
  });
  if (hasTerminator) {
    throw _createUsageError({
      message: "A build takes no free text after --.",
    });
  }
  return { values, positionals, names: new Set(names) };
}

/** Requires a 32-hex plan or build ID. */
function _assertRecordId(
  options: Readonly<{ id: string; label: string }>,
): void {
  const { id, label } = options;
  if (!PLAN_RUN_ID_PATTERN.test(id)) {
    throw _createUsageError({
      message: `Invalid ${label}: expected 32 lowercase hexadecimal characters.`,
    });
  }
}

/** Requires that a branch or remote name cannot be read as anything else. */
function _assertGitNames(values: ParsedOptions["values"]): void {
  (["base", "remote"] as const).forEach((name) => {
    const gitName = values[name];
    const isUsable =
      gitName === undefined ||
      (isValidExcerpt(gitName) &&
        !/\s/u.test(gitName) &&
        // An address can hold a password, which must not be saved.
        !gitName.includes("://") &&
        !gitName.startsWith("-"));
    if (!isUsable) {
      throw _createUsageError({
        message: `--${name} needs one name, not an address, without spaces and without "-" at the start.`,
      });
    }
  });
}

/** Returns the one action given with `--resume`, if any. */
function _findResumeAction(
  parsed: Readonly<ParsedOptions>,
): ResumeActionName | undefined {
  const actions = _RESUME_ACTION_NAMES.filter((name) => {
    return parsed.names.has(name);
  });
  if (actions.length > 1) {
    const flags = actions.map((name) => {
      return `--${name}`;
    });
    throw _createUsageError({
      message: `Pass at most one of ${flags.join(", ")}.`,
    });
  }
  return actions[0];
}

/** Refuses pull request options for an action that would ignore them. */
function _assertNoGitNames(
  options: Readonly<{
    parsed: Readonly<ParsedOptions>;
    action: ResumeActionName;
  }>,
): void {
  const { parsed, action } = options;
  const ignoredName = ["base", "remote"].find((name) => {
    return parsed.names.has(name);
  });
  if (ignoredName !== undefined) {
    throw _createUsageError({
      message: `--${ignoredName} cannot be combined with --${action}.`,
    });
  }
}

/** Creates the request for a command with `--resume`. */
function _createResumeRequest(
  parsed: Readonly<ParsedOptions>,
): DeliveryRequest {
  const { values, positionals, names } = parsed;
  const { resume: buildId = "", base, remote } = values;
  if (positionals.length > 0) {
    throw _createUsageError({
      message: "--resume cannot be combined with a plan ID.",
    });
  }
  _assertRecordId({ id: buildId, label: "--resume build ID" });
  const action = _findResumeAction(parsed);
  if (action === undefined || action === "accept-changes") {
    return {
      kind: "resume",
      buildId,
      base,
      remote,
      isAcceptingChanges: action !== undefined,
      isNonInteractive: names.has("non-interactive"),
    };
  }
  _assertNoGitNames({ parsed, action });
  if (action !== "open-pr") {
    return { kind: action, buildId };
  }
  const handoffSha256 = values["open-pr"] ?? "";
  if (!SHA256_HEX_PATTERN.test(handoffSha256)) {
    throw _createUsageError({
      message:
        "Invalid --open-pr digest: expected 64 lowercase hexadecimal characters.",
    });
  }
  return {
    kind: "open-pr",
    buildId,
    handoffSha256,
    isNonInteractive: names.has("non-interactive"),
  };
}

/** Creates the request for a new build. */
function _createNewRequest(parsed: Readonly<ParsedOptions>): DeliveryRequest {
  const { values, positionals, names } = parsed;
  const orphanAction = _RESUME_ACTION_NAMES.find((name) => {
    return names.has(name);
  });
  if (orphanAction !== undefined) {
    throw _createUsageError({
      message: `--${orphanAction} requires --resume <build-id>.`,
    });
  }
  const [planId, ...extraPositionals] = positionals;
  if (planId === undefined) {
    throw _createUsageError({
      message: "A build needs a plan ID: magpie --magpie-build <plan-id>.",
    });
  }
  if (extraPositionals.length > 0) {
    throw _createUsageError({ message: "A build takes exactly one plan ID." });
  }
  _assertRecordId({ id: planId, label: "plan ID" });
  return {
    kind: "new",
    planId,
    base: values.base,
    remote: values.remote,
    isNonInteractive: names.has("non-interactive"),
  };
}

/**
 * Parses the arguments after a leading `--magpie-build`.
 *
 * Throws an error with a `fix` for anything unknown, repeated, conflicting or
 * malformed, before any other work.
 */
export function parseDeliveryArgs(argv: readonly string[]): DeliveryRequest {
  if (argv[0]?.startsWith(`${MAGPIE_BUILD_FLAG}=`)) {
    throw _createUsageError({
      message: `${MAGPIE_BUILD_FLAG} does not accept an inline value.`,
    });
  }
  const parsed = _parseOptions(argv);
  const { names, positionals } = parsed;
  const standaloneName = (["help", "version"] as const).find((name) => {
    return names.has(name);
  });
  if (standaloneName !== undefined) {
    if (names.size + positionals.length > 1) {
      throw _createUsageError({
        message: `--${standaloneName} must be used alone.`,
      });
    }
    return { kind: standaloneName };
  }
  _assertGitNames(parsed.values);
  return names.has("resume")
    ? _createResumeRequest(parsed)
    : _createNewRequest(parsed);
}

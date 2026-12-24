import { parseArgs } from "node:util";
import { MAGPIE_PLAN_FLAG } from "../../invocationHelpers.ts";
import { PLAN_RUN_ID_PATTERN } from "../../records/recordsPathHelpers.ts";
import type {
  CollectedTokens,
  PlanningErrorResult,
  PlanningNewRequest,
  PlanningRequest,
  PlanningResumeRequest,
} from "../args.types.ts";
import {
  NEW_ONLY_OPTION_NAMES,
  RESUME_ACTION_NAMES,
  createErrorResult,
  getResumeAction,
  validateNewChecksAndBaseline,
  validateNewGoalAndDepth,
  validateStandaloneAndPositionals,
} from "../argsValidationHelpers.ts";

export type {
  PlanningNewRequest,
  PlanningRequest,
  PlanningResumeAction,
  PlanningResumeRequest,
} from "../args.types.ts";

const _PARSE_OPTIONS = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  goal: { type: "string" },
  depth: { type: "string" },
  "magpie-checks": { type: "string" },
  "baseline-run": { type: "string" },
  resume: { type: "string" },
  answers: { type: "string" },
  "assume-defaults": { type: "boolean" },
  status: { type: "boolean" },
  approve: { type: "string" },
  decline: { type: "boolean" },
  "non-interactive": { type: "boolean" },
} as const;

/** Builds the single source of `--help` text for `magpie --magpie-plan`. */
export function buildPlanningHelp(): string {
  return `Magpie planning: inspect working files read-only, settle choices, and approve one spec and plan together.

Usage:
  magpie --magpie-plan [new-run options] [-- <literal-goal>]
  magpie --magpie-plan --resume <id> [resume action] [--non-interactive]

Planning never edits working files, runs project checks, or starts a build.
Approval saves a digest-bound receipt under ~/.magpie/plans/<id>/ and exits.

New-run options:
  --goal <text>           Goal to plan (or pass one literal after \`--\`).
  --depth <standard|full> Planning depth (default: full).
                          full: compare 2-3 approaches, then up to 2 clarifications.
                          standard: 0-3 clarifications, skip approach comparison.
  --magpie-checks <json>  Declared check list as data (1-8 {id, command} items).
  --baseline-run <id>     Historical M5 guard run ID (requires --magpie-checks).

Resume options:
  --resume <id>           Existing 32-hex planning run ID in this workspace.
  --answers <json>        Flat JSON map of pending question IDs to A/B/C/dismiss.
  --assume-defaults       Assume recommended options for remaining questions.
  --status                Show validated state and review offline (zero model calls).
  --approve <sha256>      Approve pending draft matching exact 64-hex SHA-256 digest.
  --decline               Decline pending draft offline (zero model calls).

General options:
  --non-interactive       Disable terminal prompts and behave as a pipe.
  -h, --help              Show this planning help (standalone).
  -v, --version           Show Magpie version (standalone).

Examples:
  magpie --magpie-plan
  magpie --magpie-plan --goal 'Reject impossible dates' --depth full
  magpie --magpie-plan --resume <id> --answers '{"Q1":"B","Q2":"dismiss"}'
  magpie --magpie-plan --resume <id> --assume-defaults
  magpie --magpie-plan --resume <id> --status
  magpie --magpie-plan --resume <id> --approve <draft_sha256>
  magpie --magpie-plan --resume <id> --decline
`;
}

/** Collects `parseArgs` tokens while rejecting duplicate option names. */
function _collectParsedTokens(
  rawTokens: ReadonlyArray<
    NonNullable<ReturnType<typeof parseArgs>["tokens"]>[number]
  >,
): CollectedTokens | PlanningErrorResult {
  const collected: CollectedTokens = {
    tokenCount: rawTokens.length,
    seenOptions: new Set<string>(),
    stringValues: new Map<string, string>(),
    sawTerminator: false,
    prePositionals: [],
    postPositionals: [],
  };
  let duplicateError: PlanningErrorResult | undefined;
  rawTokens.forEach((token) => {
    if (duplicateError !== undefined) {
      return;
    }
    if (token.kind === "option-terminator") {
      collected.sawTerminator = true;
      return;
    }
    if (token.kind === "positional") {
      (collected.sawTerminator
        ? collected.postPositionals
        : collected.prePositionals
      ).push(token.value);
      return;
    }
    if (collected.seenOptions.has(token.name)) {
      duplicateError = createErrorResult({
        message: `Duplicate option --${token.name} is not allowed.`,
      });
      return;
    }
    collected.seenOptions.add(token.name);
    if (typeof token.value === "string") {
      collected.stringValues.set(token.name, token.value);
    }
  });
  return duplicateError ?? collected;
}

/** Tokenizes `argv` strictly with `node:util` `parseArgs` and rejects dupes. */
function _tokenizePlanningArgs(
  argv: readonly string[],
): CollectedTokens | PlanningErrorResult {
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: _PARSE_OPTIONS,
      strict: true,
      allowPositionals: true,
      tokens: true,
    });
    return _collectParsedTokens(parsed.tokens);
  } catch (error: unknown) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    return createErrorResult({ message: rawMessage });
  }
}

/** Validates and creates a `PlanningResumeRequest` from collected tokens. */
function _createResumeRequest(
  collected: Readonly<CollectedTokens>,
): PlanningResumeRequest | PlanningErrorResult {
  const conflictingNewOption = NEW_ONLY_OPTION_NAMES.find((name) => {
    return collected.seenOptions.has(name);
  });
  if (conflictingNewOption !== undefined || collected.sawTerminator) {
    return createErrorResult({
      message:
        "--resume cannot be combined with new-run goal, depth, check, or baseline options.",
    });
  }
  const runId = collected.stringValues.get("resume") ?? "";
  if (!PLAN_RUN_ID_PATTERN.test(runId)) {
    return createErrorResult({
      message:
        "Invalid --resume run ID: expected 32 lowercase hexadecimal characters.",
    });
  }
  const action = getResumeAction(collected);
  if ("kind" in action && action.kind === "error") {
    return action;
  }
  return {
    kind: "resume",
    runId,
    action,
    nonInteractive: collected.seenOptions.has("non-interactive"),
  };
}

/** Validates and creates a `PlanningNewRequest` from collected tokens. */
function _createNewRequest(
  collected: Readonly<CollectedTokens>,
): PlanningNewRequest | PlanningErrorResult {
  if (collected.seenOptions.has("approve")) {
    return createErrorResult({
      message: "Approval is not allowed during planning creation.",
      fix: "Review the pending draft first, then pass --resume <id> --approve <64-hex>.",
    });
  }
  const orphanResumeOption = RESUME_ACTION_NAMES.find((name) => {
    return collected.seenOptions.has(name);
  });
  if (orphanResumeOption !== undefined) {
    return createErrorResult({
      message: `--${orphanResumeOption} requires --resume <id>.`,
    });
  }
  const goalAndDepth = validateNewGoalAndDepth(collected);
  if ("kind" in goalAndDepth) {
    return goalAndDepth;
  }
  const checksAndBaseline = validateNewChecksAndBaseline(collected);
  if ("kind" in checksAndBaseline) {
    return checksAndBaseline;
  }
  return {
    kind: "new",
    goal: goalAndDepth.goal,
    depth: goalAndDepth.depth,
    selection: checksAndBaseline.selection,
    baselineRunId: checksAndBaseline.baselineRunId,
    nonInteractive: collected.seenOptions.has("non-interactive"),
  };
}

/**
 * Strictly parses Magpie planning CLI arguments (following leading
 * `--magpie-plan`) using `node:util` `parseArgs` tokens.
 *
 * Rejects duplicate, unknown, conflicting, and malformed options before work,
 * enforces standalone `--help`/`--version`, validates checks through unchanged
 * `parseChecks`, and accepts at most one literal goal after a real `--`.
 */
export function parsePlanningArgs(argv: readonly string[]): PlanningRequest {
  const first = argv[0];
  if (first !== undefined && first.startsWith(`${MAGPIE_PLAN_FLAG}=`)) {
    return createErrorResult({
      message: "--magpie-plan does not accept an inline value.",
    });
  }
  const collected = _tokenizePlanningArgs(argv);
  if ("kind" in collected) {
    return collected;
  }
  const early = validateStandaloneAndPositionals(collected);
  if (early !== undefined) {
    return early;
  }
  return collected.seenOptions.has("resume")
    ? _createResumeRequest(collected)
    : _createNewRequest(collected);
}

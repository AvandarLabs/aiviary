import { parseArgs } from "node:util";
import { assertValidStorageId } from "../guards/checkpoint/storageHelpers/storageHelpers.ts";
import {
  parseChecks,
  type Selection,
} from "../guards/evidence/declarations/declarationsHelpers.ts";
import {
  MAX_PROSE_BYTES,
  PLANNING_DEPTH_SCHEMA,
  isWellFormedUtf16,
  parseStrictJsonObject,
  type PlanningDepth,
} from "./records.ts";
import { PLAN_RUN_ID_PATTERN, SHA256_HEX_SCHEMA } from "./store.ts";

/** Leading CLI flag reserving the opt-in Magpie planning workflow. */
export const MAGPIE_PLAN_FLAG = "--magpie-plan" as const;

const _HELP_FIX = "Run `magpie --magpie-plan --help` for planning options.";
const _RESUME_ACTION_NAMES = [
  "answers",
  "assume-defaults",
  "status",
  "approve",
  "decline",
] as const;
const _NEW_ONLY_OPTION_NAMES = [
  "goal",
  "depth",
  "magpie-checks",
  "baseline-run",
] as const;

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

/** Parsed new-run planning CLI request. */
export type PlanningNewRequest = {
  kind: "new";
  goal: string | undefined;
  depth: PlanningDepth | undefined;
  selection: Selection;
  baselineRunId: string | undefined;
  nonInteractive: boolean;
};

/** Action requested when resuming an existing planning run. */
export type PlanningResumeAction =
  | { kind: "continue" }
  | { kind: "answers"; rawAnswers: string }
  | { kind: "assume-defaults" }
  | { kind: "status" }
  | { kind: "approve"; digest: string }
  | { kind: "decline" };

/** Parsed resume planning CLI request. */
export type PlanningResumeRequest = {
  kind: "resume";
  runId: string;
  action: PlanningResumeAction;
  nonInteractive: boolean;
};

/** Discriminated result of parsing Magpie planning CLI arguments. */
export type PlanningRequest =
  | { kind: "help" }
  | { kind: "version" }
  | PlanningNewRequest
  | PlanningResumeRequest
  | { kind: "error"; message: string; fix: string };

type PlanningErrorResult = { kind: "error"; message: string; fix: string };

type CollectedTokens = {
  tokenCount: number;
  seenOptions: Set<string>;
  stringValues: Map<string, string>;
  sawTerminator: boolean;
  prePositionals: string[];
  postPositionals: string[];
};

/** Creates a typed CLI argument error result. */
function _createErrorResult(
  message: string,
  fix = _HELP_FIX,
): PlanningErrorResult {
  return { kind: "error", message, fix };
}

/**
 * Returns `true` when raw CLI arguments reserve leading `--magpie-plan`
 * (including malformed `--magpie-plan=...` so it never falls back to coding).
 */
export function isPlanningInvocation(argv: readonly string[]): boolean {
  const first = argv[0];
  return (
    first === MAGPIE_PLAN_FLAG ||
    (first !== undefined && first.startsWith(`${MAGPIE_PLAN_FLAG}=`))
  );
}

/**
 * Builds the single source of `--help` text for `magpie --magpie-plan`.
 */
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

/** Validates goal text against M6 nonblank well-formed 2 KiB prose bounds. */
function _validateGoalText(goal: string): PlanningErrorResult | undefined {
  if (!isWellFormedUtf16(goal)) {
    return _createErrorResult(
      "Planning goal must be well-formed Unicode text.",
    );
  }
  if (goal.trim().length === 0) {
    return _createErrorResult("Planning goal must not be blank.");
  }
  if (Buffer.byteLength(goal, "utf8") > MAX_PROSE_BYTES) {
    return _createErrorResult(
      "Planning goal exceeds the 2,048 UTF-8 byte limit.",
    );
  }
  return undefined;
}

/** Validates raw `--answers` JSON object syntax, unique keys, and values. */
function _validateRawAnswersSyntax(
  rawAnswers: string,
): PlanningErrorResult | undefined {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseStrictJsonObject({ text: rawAnswers, label: "answers map" });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return _createErrorResult(
      message,
      'Pass a JSON object mapping pending IDs to choices, e.g. --answers \'{"Q1":"B"}\'.',
    );
  }
  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    return _createErrorResult(
      "Answers map must include at least one pending question.",
      'Pass a nonempty map such as --answers \'{"Q1":"B"}\' or use --assume-defaults.',
    );
  }
  const hasInvalidValue = entries.some(([, value]) => {
    return typeof value !== "string" || !isWellFormedUtf16(value);
  });
  if (hasInvalidValue) {
    return _createErrorResult(
      "Answers must be a flat JSON object of well-formed string choices.",
      'Pass string choices such as --answers \'{"Q1":"B","Q2":"dismiss"}\'.',
    );
  }
  return undefined;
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
      duplicateError = _createErrorResult(
        `Duplicate option --${token.name} is not allowed.`,
      );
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
    return _createErrorResult(rawMessage);
  }
}

/** Resolves the single optional action flag on a `--resume <id>` request. */
function _resolveResumeAction(
  collected: Readonly<CollectedTokens>,
): PlanningResumeAction | PlanningErrorResult {
  const activeActions = _RESUME_ACTION_NAMES.filter((name) => {
    return collected.seenOptions.has(name);
  });
  if (activeActions.length > 1) {
    return _createErrorResult(
      "Use at most one resume action: --answers, --assume-defaults, --status, --approve, or --decline.",
    );
  }
  const selected = activeActions[0];
  if (selected === undefined) {
    return { kind: "continue" };
  }
  if (selected === "assume-defaults") {
    return { kind: "assume-defaults" };
  }
  if (selected === "status") {
    return { kind: "status" };
  }
  if (selected === "decline") {
    return { kind: "decline" };
  }
  if (selected === "answers") {
    const rawAnswers = collected.stringValues.get("answers") ?? "";
    const syntaxError = _validateRawAnswersSyntax(rawAnswers);
    return syntaxError ?? { kind: "answers", rawAnswers };
  }
  const rawDigest = collected.stringValues.get("approve") ?? "";
  if (!SHA256_HEX_SCHEMA.safeParse(rawDigest).success) {
    return _createErrorResult(
      "Approval requires an exact 64-character lowercase SHA-256 draft digest.",
      "Inspect the pending draft SHA-256 and pass --resume <id> --approve <64-hex>.",
    );
  }
  return { kind: "approve", digest: rawDigest };
}

/** Validates and creates a `PlanningResumeRequest` from collected tokens. */
function _createResumeRequest(
  collected: Readonly<CollectedTokens>,
): PlanningResumeRequest | PlanningErrorResult {
  const conflictingNewOption = _NEW_ONLY_OPTION_NAMES.find((name) => {
    return collected.seenOptions.has(name);
  });
  if (conflictingNewOption !== undefined || collected.sawTerminator) {
    return _createErrorResult(
      "--resume cannot be combined with new-run goal, depth, check, or baseline options.",
    );
  }
  const runId = collected.stringValues.get("resume") ?? "";
  if (!PLAN_RUN_ID_PATTERN.test(runId)) {
    return _createErrorResult(
      "Invalid --resume run ID: expected 32 lowercase hexadecimal characters.",
    );
  }
  const action = _resolveResumeAction(collected);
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

/** Validates optional `--goal` / `-- <literal>` and `--depth` on new runs. */
function _validateNewGoalAndDepth(
  collected: Readonly<CollectedTokens>,
):
  | { goal: string | undefined; depth: PlanningDepth | undefined }
  | PlanningErrorResult {
  const flagGoal = collected.stringValues.get("goal");
  const literalGoal = collected.postPositionals[0];
  if (flagGoal !== undefined && literalGoal !== undefined) {
    return _createErrorResult(
      "Provide either --goal or one literal goal after --, not both.",
    );
  }
  const goal = flagGoal ?? literalGoal;
  if (goal !== undefined) {
    const goalError = _validateGoalText(goal);
    if (goalError !== undefined) {
      return goalError;
    }
  }
  const rawDepth = collected.stringValues.get("depth");
  if (rawDepth === undefined) {
    return { goal, depth: undefined };
  }
  const parsedDepth = PLANNING_DEPTH_SCHEMA.safeParse(rawDepth);
  if (!parsedDepth.success) {
    return _createErrorResult(
      "Invalid --depth value: expected standard or full.",
      "Pass --depth full or --depth standard.",
    );
  }
  return { goal, depth: parsedDepth.data };
}

/** Validates `--magpie-checks` (via M5 `parseChecks`) and `--baseline-run`. */
function _validateNewChecksAndBaseline(
  collected: Readonly<CollectedTokens>,
):
  | { selection: Selection; baselineRunId: string | undefined }
  | PlanningErrorResult {
  const selection = parseChecks(collected.stringValues.get("magpie-checks"));
  if (selection.kind === "invalid") {
    return _createErrorResult(selection.reason, selection.fix);
  }
  const rawBaselineRun = collected.stringValues.get("baseline-run");
  if (rawBaselineRun === undefined) {
    return { selection, baselineRunId: undefined };
  }
  if (selection.kind !== "declared") {
    return _createErrorResult(
      "--baseline-run requires matching --magpie-checks declarations.",
      'Pass --magpie-checks=\'[{"id":"dates","command":"pnpm test dates"}]\' alongside --baseline-run <id>.',
    );
  }
  try {
    const baselineRunId = assertValidStorageId({
      identifier: rawBaselineRun,
      label: "baseline run",
    });
    return { selection, baselineRunId };
  } catch {
    return _createErrorResult(
      "Invalid --baseline-run ID: expected 16 to 64 lowercase hexadecimal characters.",
    );
  }
}

/** Validates and creates a `PlanningNewRequest` from collected tokens. */
function _createNewRequest(
  collected: Readonly<CollectedTokens>,
): PlanningNewRequest | PlanningErrorResult {
  if (collected.seenOptions.has("approve")) {
    return _createErrorResult(
      "Approval is not allowed during planning creation.",
      "Review the pending draft first, then pass --resume <id> --approve <64-hex>.",
    );
  }
  const orphanResumeOption = _RESUME_ACTION_NAMES.find((name) => {
    return collected.seenOptions.has(name);
  });
  if (orphanResumeOption !== undefined) {
    return _createErrorResult(
      `--${orphanResumeOption} requires --resume <id>.`,
    );
  }
  const goalAndDepth = _validateNewGoalAndDepth(collected);
  if ("kind" in goalAndDepth) {
    return goalAndDepth;
  }
  const checksAndBaseline = _validateNewChecksAndBaseline(collected);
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

/** Validates standalone help/version and positional `--` terminator rules. */
function _validateStandaloneAndPositionals(
  collected: Readonly<CollectedTokens>,
): PlanningRequest | undefined {
  if (collected.seenOptions.has("help")) {
    return collected.tokenCount === 1
      ? { kind: "help" }
      : _createErrorResult("--help must be used alone after --magpie-plan.");
  }
  if (collected.seenOptions.has("version")) {
    return collected.tokenCount === 1
      ? { kind: "version" }
      : _createErrorResult("--version must be used alone after --magpie-plan.");
  }
  if (collected.prePositionals.length > 0) {
    return _createErrorResult(
      "Unexpected positional argument before --. Pass --goal <text> or -- <goal>.",
    );
  }
  if (collected.sawTerminator && collected.postPositionals.length === 0) {
    return _createErrorResult("Expected one literal goal after --.");
  }
  if (collected.postPositionals.length > 1) {
    return _createErrorResult("Expected at most one literal goal after --.");
  }
  return undefined;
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
    return _createErrorResult("--magpie-plan does not accept an inline value.");
  }
  const collected = _tokenizePlanningArgs(argv);
  if ("kind" in collected) {
    return collected;
  }
  const early = _validateStandaloneAndPositionals(collected);
  if (early !== undefined) {
    return early;
  }
  return collected.seenOptions.has("resume")
    ? _createResumeRequest(collected)
    : _createNewRequest(collected);
}

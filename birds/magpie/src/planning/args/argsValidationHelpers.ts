import { assertValidStorageId } from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import {
  parseChecks,
  type Selection,
} from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type { PlanningDepth } from "../records/records.types.ts";
import {
  MAX_PROSE_BYTES,
  SHA256_HEX_PATTERN,
} from "../records/recordsPathHelpers.ts";
import { PLANNING_DEPTH_SCHEMA } from "../records/recordsSchemaHelpers.ts";
import {
  isWellFormedUtf16,
  parseStrictJsonObject,
} from "../sharedHelpers/jsonObjectHelpers.ts";
import type {
  CollectedTokens,
  PlanningErrorResult,
  PlanningRequest,
  PlanningResumeAction,
} from "./args.types.ts";

const _HELP_FIX = "Run `magpie --magpie-plan --help` for planning options.";

/** Allowed resume action flag names (mutually exclusive). */
export const RESUME_ACTION_NAMES = [
  "answers",
  "assume-defaults",
  "status",
  "approve",
  "decline",
] as const;

/** Option names restricted strictly to new planning runs. */
export const NEW_ONLY_OPTION_NAMES = [
  "goal",
  "depth",
  "magpie-checks",
  "baseline-run",
] as const;

/** Creates a typed CLI argument error result. */
export function createErrorResult(
  options: Readonly<{ message: string; fix?: string }>,
): PlanningErrorResult {
  const { message, fix = _HELP_FIX } = options;
  return { kind: "error", message, fix };
}

/** Validates goal text against nonblank well-formed 2 KiB prose bounds. */
export function validateGoalText(
  goal: string,
): PlanningErrorResult | undefined {
  if (!isWellFormedUtf16(goal)) {
    return createErrorResult({
      message: "Planning goal must be well-formed Unicode text.",
    });
  }
  if (goal.trim().length === 0) {
    return createErrorResult({ message: "Planning goal must not be blank." });
  }
  if (Buffer.byteLength(goal, "utf8") > MAX_PROSE_BYTES) {
    return createErrorResult({
      message: "Planning goal exceeds the 2,048 UTF-8 byte limit.",
    });
  }
  return undefined;
}

/** Validates raw `--answers` JSON object syntax, unique keys, and values. */
export function validateRawAnswersSyntax(
  rawAnswers: string,
): PlanningErrorResult | undefined {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseStrictJsonObject({ text: rawAnswers, label: "answers map" });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return createErrorResult({
      message,
      fix: 'Pass a JSON object mapping pending IDs to choices, e.g. --answers \'{"Q1":"B"}\'.',
    });
  }
  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    return createErrorResult({
      message: "Answers map must include at least one pending question.",
      fix: 'Pass a nonempty map such as --answers \'{"Q1":"B"}\' or use --assume-defaults.',
    });
  }
  const hasInvalidValue = entries.some(([, value]) => {
    return typeof value !== "string" || !isWellFormedUtf16(value);
  });
  if (hasInvalidValue) {
    return createErrorResult({
      message:
        "Answers must be a flat JSON object of well-formed string choices.",
      fix: 'Pass string choices such as --answers \'{"Q1":"B","Q2":"dismiss"}\'.',
    });
  }
  return undefined;
}

/** Extracts the single optional action flag on a `--resume <id>` request. */
export function getResumeAction(
  collected: Readonly<CollectedTokens>,
): PlanningResumeAction | PlanningErrorResult {
  const activeActions = RESUME_ACTION_NAMES.filter((name) => {
    return collected.seenOptions.has(name);
  });
  if (activeActions.length > 1) {
    return createErrorResult({
      message:
        "Use at most one resume action: --answers, --assume-defaults, --status, --approve, or --decline.",
    });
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
    const syntaxError = validateRawAnswersSyntax(rawAnswers);
    return syntaxError ?? { kind: "answers", rawAnswers };
  }
  const rawDigest = collected.stringValues.get("approve") ?? "";
  if (!SHA256_HEX_PATTERN.test(rawDigest)) {
    return createErrorResult({
      message:
        "Approval requires an exact 64-character lowercase SHA-256 draft digest.",
      fix: "Inspect the pending draft SHA-256 and pass --resume <id> --approve <64-hex>.",
    });
  }
  return { kind: "approve", digest: rawDigest };
}

/** Validates optional `--goal` / `-- <literal>` and `--depth` on new runs. */
export function validateNewGoalAndDepth(
  collected: Readonly<CollectedTokens>,
):
  | { goal: string | undefined; depth: PlanningDepth | undefined }
  | PlanningErrorResult {
  const flagGoal = collected.stringValues.get("goal");
  const literalGoal = collected.postPositionals[0];
  if (flagGoal !== undefined && literalGoal !== undefined) {
    return createErrorResult({
      message: "Provide either --goal or one literal goal after --, not both.",
    });
  }
  const goal = flagGoal ?? literalGoal;
  if (goal !== undefined) {
    const goalError = validateGoalText(goal);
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
    return createErrorResult({
      message: "Invalid --depth value: expected standard or full.",
      fix: "Pass --depth full or --depth standard.",
    });
  }
  return { goal, depth: parsedDepth.data };
}

/** Validates `--magpie-checks` (via `parseChecks`) and `--baseline-run`. */
export function validateNewChecksAndBaseline(
  collected: Readonly<CollectedTokens>,
):
  | { selection: Selection; baselineRunId: string | undefined }
  | PlanningErrorResult {
  const selection = parseChecks(collected.stringValues.get("magpie-checks"));
  if (selection.kind === "invalid") {
    return createErrorResult({ message: selection.reason, fix: selection.fix });
  }
  const rawBaselineRun = collected.stringValues.get("baseline-run");
  if (rawBaselineRun === undefined) {
    return { selection, baselineRunId: undefined };
  }
  if (selection.kind !== "declared") {
    return createErrorResult({
      message: "--baseline-run requires matching --magpie-checks declarations.",
      fix: 'Pass --magpie-checks=\'[{"id":"dates","command":"pnpm test dates"}]\' alongside --baseline-run <id>.',
    });
  }
  try {
    const baselineRunId = assertValidStorageId({
      identifier: rawBaselineRun,
      label: "baseline run",
    });
    return { selection, baselineRunId };
  } catch {
    return createErrorResult({
      message:
        "Invalid --baseline-run ID: expected 16 to 64 lowercase hexadecimal characters.",
    });
  }
}

/** Validates standalone help/version and positional `--` terminator rules. */
export function validateStandaloneAndPositionals(
  collected: Readonly<CollectedTokens>,
): PlanningRequest | undefined {
  if (collected.seenOptions.has("help")) {
    return collected.tokenCount === 1
      ? { kind: "help" }
      : createErrorResult({
          message: "--help must be used alone after --magpie-plan.",
        });
  }
  if (collected.seenOptions.has("version")) {
    return collected.tokenCount === 1
      ? { kind: "version" }
      : createErrorResult({
          message: "--version must be used alone after --magpie-plan.",
        });
  }
  if (collected.prePositionals.length > 0) {
    return createErrorResult({
      message:
        "Unexpected positional argument before --. Pass --goal <text> or -- <goal>.",
    });
  }
  if (collected.sawTerminator && collected.postPositionals.length === 0) {
    return createErrorResult({
      message: "Expected one literal goal after --.",
    });
  }
  if (collected.postPositionals.length > 1) {
    return createErrorResult({
      message: "Expected at most one literal goal after --.",
    });
  }
  return undefined;
}

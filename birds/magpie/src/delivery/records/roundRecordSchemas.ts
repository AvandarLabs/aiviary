import { z } from "zod";
import { isValidExcerpt } from "../../planning/records/recordsPathHelpers.ts";
import {
  CRITERION_ID_SCHEMA,
  FINDING_SCHEMA,
} from "../../planning/records/recordsSchemaHelpers.ts";
import { RELATIVE_PATH_SCHEMA } from "../../planning/store/storeSchemaHelpers.ts";
import {
  LINE_SCHEMA,
  UNICODE_SCHEMA,
  PROSE_SCHEMA,
  FINDING_ID_SCHEMA,
  CHECK_ID_SCHEMA,
  CONTROLLER_TEXT_SCHEMA,
  haveDistinctIds,
} from "./deliverySchemaHelpers.ts";

/** Highest number of review rounds in one build. */
export const MAX_REVIEW_ROUNDS = 2;

/** Highest number of findings in one review round. */
export const MAX_ROUND_FINDINGS = 4;

/** Strict Zod schema for what is known about a review finding so far. */
export const FINDING_STATUS_SCHEMA = z.enum([
  "proposed",
  "unverified",
  "reproduced",
  "fixed",
  "open",
]);

/**
 * Strict Zod schema for a finding as the reviewer wrote it.
 *
 * It accepts any citation and command. `findFindingFormProblem` checks those,
 * so one bad finding never costs the others.
 */
export const RAW_FINDING_SCHEMA = z.strictObject({
  title: LINE_SCHEMA,
  criterionId: CRITERION_ID_SCHEMA.optional(),
  path: UNICODE_SCHEMA,
  line: z.number(),
  excerpt: UNICODE_SCHEMA,
  expected: PROSE_SCHEMA,
  observed: PROSE_SCHEMA,
  command: UNICODE_SCHEMA,
});

/** Says which part of a citation or command has a wrong form, if one does. */
export function findFindingFormProblem(
  finding: Readonly<
    Pick<
      z.infer<typeof RAW_FINDING_SCHEMA>,
      "path" | "line" | "excerpt" | "command"
    >
  >,
): string | undefined {
  const { path, line, excerpt, command } = finding;
  if (!RELATIVE_PATH_SCHEMA.safeParse(path).success) {
    return "Its path is not a relative path inside the project.";
  }
  if (!FINDING_SCHEMA.shape.line.safeParse(line).success) {
    return "Its line is not a whole number from 1.";
  }
  if (!isValidExcerpt(excerpt)) {
    return "Its excerpt is not one nonblank line within 2 KiB.";
  }
  return isValidExcerpt(command)
    ? undefined
    : "Its command is not one nonblank line within 2 KiB.";
}

/**
 * Strict Zod schema for one review finding.
 *
 * An `unverified` finding keeps whatever the reviewer cited, because a bad
 * citation or command can be the reason why it is unverified.
 */
export const FINDING_RECORD_SCHEMA = RAW_FINDING_SCHEMA.extend({
  id: FINDING_ID_SCHEMA,
  checkId: CHECK_ID_SCHEMA,
  status: FINDING_STATUS_SCHEMA,
  reason: CONTROLLER_TEXT_SCHEMA.optional(),
}).refine(
  (finding) => {
    return (
      finding.status === "unverified" ||
      findFindingFormProblem(finding) === undefined
    );
  },
  { message: "Only an unverified finding can hold a bad citation or command." },
);

/** Validates a round's finding IDs and what its status allows. */
function _refineRound(
  round: Readonly<{
    round: number;
    status: string;
    findings: ReadonlyArray<Readonly<{ id: string; status: string }>>;
    endReason?: string | undefined;
  }>,
  validationContext: z.RefinementCtx,
): void {
  const isOpen = round.status === "open";
  const areOwn = round.findings.every((finding) => {
    return finding.id.startsWith(`R${round.round}F`);
  });
  const hasUnsettled = round.findings.some((finding) => {
    return finding.status === "proposed" || finding.status === "reproduced";
  });
  if (!areOwn || !haveDistinctIds(round.findings)) {
    validationContext.addIssue({
      code: "custom",
      path: ["findings"],
      message: "Findings must have distinct IDs that name their own round.",
    });
  }
  if (!isOpen && hasUnsettled) {
    validationContext.addIssue({
      code: "custom",
      path: ["findings"],
      message: "Only an open round can hold unsettled findings.",
    });
  }
  if (isOpen && round.endReason !== undefined) {
    validationContext.addIssue({
      code: "custom",
      message: "An open round cannot have an end reason.",
    });
  }
}

/**
 * Strict Zod schema for one review round, saved once the reviewer has answered.
 *
 * Only an open round may hold unsettled findings, so ending one settles them
 * in the same save. `endReason` says why the whole review loop ended in this
 * round. A round that another one follows is therefore ended and has none.
 */
export const ROUND_RECORD_SCHEMA = z
  .strictObject({
    round: z.union([z.literal(1), z.literal(2)]),
    status: z.enum(["open", "incomplete", "ended"]),
    findings: z.array(FINDING_RECORD_SCHEMA).max(MAX_ROUND_FINDINGS),
    leftOutOfDiff: z.array(RELATIVE_PATH_SCHEMA),
    endReason: CONTROLLER_TEXT_SCHEMA.optional(),
  })
  .superRefine(_refineRound);

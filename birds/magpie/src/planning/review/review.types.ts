import type { Check } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type { ResolutionSource } from "../applyAnswers/applyAnswers.ts";
import type { BaselineRow } from "../baseline/baseline.types.ts";
import type {
  CoverageRow,
  Criterion,
  OptionId,
  PlanTask,
  PlanningDepth,
  Question,
  QuestionId,
} from "../records/records.types.ts";
import type { PLANNING_RECORD_VERSION } from "../records/recordsPathHelpers.ts";
import type {
  PlanAssumption,
  SelectedApproach,
} from "../sharedHelpers/progressDerivationHelpers.ts";
import type { ApprovalReceipt, PlanState } from "../store/store.types.ts";

/** One cited finding enriched with its structured display citation. */
export type ReviewFinding = {
  observation: string;
  path: string;
  line: number;
  excerpt: string;
  citation: string;
};

/** One resolved planning choice carrying its question text and provenance. */
export type ReviewAnswer = {
  questionId: QuestionId;
  kind: "approach" | "clarification";
  prompt: string;
  optionId: OptionId;
  label: string;
  consequences: string;
  source: ResolutionSource;
};

/** Historical evidence baseline record included in a review. */
export type HistoricalReviewBaseline = {
  status: "historical";
  sourceId: string;
  treeDigest: string;
  startedAt: string;
  endedAt: string;
  rows: BaselineRow[];
};

/** Historical evidence baseline summary or explicit absence notice. */
export type ReviewBaseline =
  | {
      status: "none";
      message: "No baseline supplied. Checks unverified.";
    }
  | HistoricalReviewBaseline;

/** Observed workspace bounds, omission counts, and scan limitations. */
export type ReviewScopeLimits = {
  sourceMode: "git" | "plain";
  cwd: string;
  treeDigest: string;
  eligiblePathCount: number;
  omittedListingCount: number;
  excludedListingCount: number;
  omissions: Record<string, number>;
  notes: string[];
};

/**
 * Unified read-back review structure rendered to both terminal stderr and
 * stdout JSON.
 */
export type Review = {
  goal: string;
  depth: PlanningDepth;
  assumptions: PlanAssumption[];
  findings: ReviewFinding[];
  answers: ReviewAnswer[];
  selectedApproach?: SelectedApproach;
  baseline: ReviewBaseline;
  criteria?: Criterion[];
  exclusions?: string[];
  tasks?: PlanTask[];
  targets?: string[];
  checks: Check[];
  coverage?: CoverageRow[];
  scopeLimits: ReviewScopeLimits;
  draftSha256?: string;
};

/** Single-JSON stdout payload emitted on successful planning runs. */
export type PlanningCliResult = {
  version: typeof PLANNING_RECORD_VERSION;
  runId: string;
  state: PlanState;
  questions?: Question[];
  nextCommand?: string;
  draftSha256?: string;
  receipt?: ApprovalReceipt;
  review: Review;
};

/** Options for rendering one read-back `Review` to terminal stderr. */
export type FormatReviewForTerminalOptions = {
  review: Readonly<Review>;
  runId: string;
  state: PlanState;
  nextCommand?: string;
};

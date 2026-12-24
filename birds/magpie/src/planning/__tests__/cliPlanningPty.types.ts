/** Decision receipt read from a PTY fixture run. */
export type PlanReceipt = {
  version: number;
  runId: string;
  decision: "approved" | "declined";
  draftSha256: string;
  source: "terminal" | "flag";
};

/** Assumption displayed in a planning review. */
export type PlanReviewAssumption = {
  questionId: string;
  optionId: string;
  source: string;
  reason: string;
  changeCondition: string;
};

/** Finding displayed in a planning review. */
export type PlanReviewFinding = {
  observation: string;
  path: string;
  line: number;
  excerpt: string;
  citation: string;
};

/** Resolved answer displayed in a planning review. */
export type PlanReviewAnswer = {
  questionId: string;
  optionId: string;
  source: string;
};

/** Approach comparison displayed in a planning review. */
export type PlanReviewApproach = {
  questionId: string;
  optionId: string;
  source: string;
};

/** Scope declarations displayed in a planning review. */
export type PlanReviewScopeLimits = {
  sourceMode: string;
  cwd: string;
  treeDigest: string;
  eligiblePathCount: number;
  omittedListingCount: number;
  excludedListingCount: number;
  omissions: Record<string, number>;
  notes: string[];
};

/** Review fields compared across PTY and piped runs. */
export type PlanReview = {
  goal: string;
  depth: string;
  assumptions: PlanReviewAssumption[];
  findings: PlanReviewFinding[];
  answers: PlanReviewAnswer[];
  selectedApproach?: PlanReviewApproach;
  baseline: Record<string, unknown>;
  criteria?: Array<{ id: string; statement: string }>;
  exclusions?: string[];
  tasks?: Array<{ id: string; action: string; files: string[] }>;
  targets?: string[];
  checks: Array<{ id: string; command: string }>;
  coverage?: Array<Record<string, unknown>>;
  scopeLimits: PlanReviewScopeLimits;
  draftSha256?: string;
};

/** Result shape read from the planning command in PTY tests. */
export type PlanCliPayload = {
  version: number;
  runId: string;
  state: string;
  questions?: Array<{ id: string }>;
  nextCommand?: string;
  draftSha256?: string;
  receipt?: PlanReceipt;
  review: PlanReview;
};

import type { FrozenDraftRecord } from "../../../planning/store/store.types.ts";
import {
  DELIVERY_TASKS,
  createBuildBeforeReview,
  createRound,
  createRows,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type { BuildRecord } from "../../records/delivery.types.ts";
import type { GitHubContext, HandoffFiles } from "../handoff.types.ts";

/** The part of a frozen draft that a hand-off reads. */
export type HandoffDraft = Pick<
  FrozenDraftRecord,
  "spec" | "plan" | "assumptions"
>;

/** Creates the shared example's draft, in which checks prove everything. */
export function createHandoffDraft(
  options: Readonly<{ goal?: string; hasManualStep?: boolean }> = {},
): HandoffDraft {
  const { goal = "Refuse impossible dates.", hasManualStep = false } = options;
  const tasks = DELIVERY_TASKS.map((task) => {
    return {
      ...task,
      links: task.links.map((link) => {
        return "manual" in link && !hasManualStep
          ? { criterionId: link.criterionId, checkId: "lint" }
          : link;
      }),
    };
  });
  return {
    spec: {
      goal,
      criteria: [
        { id: "C1", statement: "February 30 is refused." },
        { id: "C2", statement: "The message names the date." },
      ],
      exclusions: ["Do not add time zones."],
    },
    plan: { tasks },
    assumptions: [],
  };
}

/** Creates a build whose final run passed and whose review found nothing. */
export function createReviewedBuild(
  overrides: Readonly<Partial<BuildRecord>> = {},
): BuildRecord {
  return createBuildBeforeReview({
    rounds: [
      createRound({ status: "ended", endReason: "No problem was reported." }),
    ],
    finalRows: createRows({ dates: 0, types: 0, lint: 0, slow: 0 }),
    ...overrides,
  });
}

/** Creates the facts of a repository that can take a pull request. */
export function createGitHubContext(
  overrides: Readonly<Partial<GitHubContext>> = {},
): GitHubContext {
  return {
    hasRepository: true,
    branch: "main",
    head: "a".repeat(40),
    remote: "origin",
    repository: "acme/demo",
    base: "main",
    aheadSubjects: [],
    hasGh: true,
    ...overrides,
  };
}

/** Creates the lists of a build that changed one clean file. */
export function createHandoffFiles(
  overrides: Readonly<Partial<HandoffFiles>> = {},
): HandoffFiles {
  return {
    files: [{ path: "src/date.ts", change: "changed", sha256: "b".repeat(64) }],
    leftOutPaths: [],
    mixedPaths: [],
    ...overrides,
  };
}

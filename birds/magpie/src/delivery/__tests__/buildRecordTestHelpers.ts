import type { Check } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type { PlanTask } from "../../planning/records/records.types.ts";
import type {
  BuildRecord,
  CheckRow,
  FindingRecord,
  RoundRecord,
  StepRecord,
  TreeState,
} from "../records/delivery.types.ts";

const _FIXED_TIME = "2026-12-24T09:00:00.000Z";
const _SHA256 = "a".repeat(64);

/** Guard run ID that fixture steps point at. */
export const GUARD_RUN_ID = "c".repeat(32);

/**
 * The shared example's checks: `dates` is linked by both tasks, `types` by the
 * first. No task links `lint`, which passes at the start, or `slow`, which
 * fails.
 */
export const DELIVERY_CHECKS: Check[] = [
  { id: "dates", command: "node --test test/date.test.ts" },
  { id: "types", command: "tsc --noEmit" },
  { id: "lint", command: "oxlint src" },
  { id: "slow", command: "node --test test/slow.test.ts" },
];

/** The shared example's test-first plan. */
export const DELIVERY_TASKS: PlanTask[] = [
  {
    id: "T1",
    action: "Write the failing date test.",
    files: ["test/date.test.ts"],
    links: [
      { criterionId: "C1", checkId: "dates" },
      { criterionId: "C1", checkId: "types" },
    ],
  },
  {
    id: "T2",
    action: "Make the date test pass.",
    files: ["src/date.ts"],
    links: [
      { criterionId: "C1", checkId: "dates" },
      {
        criterionId: "C2",
        manual: { steps: "Read the message.", expected: "It names the date." },
      },
    ],
  },
];

/** Creates one row per check ID and exit code, in the given order. */
export function createRows(
  exitCodes: Readonly<Record<string, number>>,
): CheckRow[] {
  return Object.entries(exitCodes).map(([id, exitCode]) => {
    return { id, exitCode };
  });
}

/** Creates a tree state that holds one source file. */
export function createTreeState(): TreeState {
  return {
    files: [{ path: "src/date.ts", mode: "0644", size: 12, sha256: _SHA256 }],
    absent: [],
  };
}

/** Creates one finished step. */
export function createStep(
  overrides: Readonly<
    Pick<StepRecord, "stepNumber" | "label"> & Partial<StepRecord>
  >,
): StepRecord {
  return {
    kind: "measurement",
    outcome: "measured",
    guardRunId: GUARD_RUN_ID,
    startRows: [],
    rows: [],
    repairs: 0,
    changes: [],
    startedAt: _FIXED_TIME,
    endedAt: _FIXED_TIME,
    ...overrides,
  };
}

/** Creates one finding whose text and command follow from its ID. */
export function createFinding(
  overrides: Readonly<Pick<FindingRecord, "id"> & Partial<FindingRecord>>,
): FindingRecord {
  return {
    checkId: `fix-${overrides.id}`,
    title: `Problem ${overrides.id}`,
    criterionId: "C1",
    path: "src/date.ts",
    line: 1,
    excerpt: `return null; // ${overrides.id}`,
    expected: "An invalid date is refused.",
    observed: "It returns null.",
    command: `node --test test/${overrides.id}.test.ts`,
    status: "reproduced",
    ...overrides,
  };
}

/** Creates one open review round. */
export function createRound(
  overrides: Readonly<Partial<RoundRecord>> = {},
): RoundRecord {
  return {
    round: 1,
    status: "open",
    findings: [],
    leftOutOfDiff: [],
    ...overrides,
  };
}

/** Creates the record of a build that has not run its first step. */
export function createBuild(
  overrides: Readonly<Partial<BuildRecord>> = {},
): BuildRecord {
  const pin = { identity: { dev: "1", ino: "2" }, sha256: _SHA256 };
  return {
    version: 1,
    buildId: "b".repeat(32),
    planId: "d".repeat(32),
    state: "running",
    createdAt: _FIXED_TIME,
    updatedAt: _FIXED_TIME,
    workspace: { cwd: "/work/dates", cwdIdentity: { dev: "1", ino: "9" } },
    planPins: { draft: pin, decision: pin, draftSha256: _SHA256 },
    checks: DELIVERY_CHECKS,
    steps: [],
    tasks: DELIVERY_TASKS.map((task) => {
      return {
        taskId: task.id,
        status: "pending" as const,
        isVerified: false,
        measuredRows: [],
        changedPaths: [],
        outsidePlan: [],
      };
    }),
    rounds: [],
    handEdits: [],
    isTreeSaved: false,
    ...overrides,
  };
}

/** Creates the steps that the shared example runs up to its first review. */
function _createStepsBeforeReview(): StepRecord[] {
  const startRows = createRows({ dates: 1, types: 0, lint: 0, slow: 1 });
  return [
    createStep({ stepNumber: 1, label: "start", startRows, rows: startRows }),
    createStep({
      stepNumber: 2,
      label: "T1",
      kind: "model",
      outcome: "verified",
      startRows: createRows({ types: 0, lint: 0 }),
      rows: createRows({ types: 0, lint: 0 }),
      changes: [{ path: "test/date.test.ts", change: "added" }],
    }),
    createStep({
      stepNumber: 3,
      label: "measure T1",
      rows: createRows({ dates: 1 }),
    }),
    createStep({
      stepNumber: 4,
      label: "T2",
      kind: "model",
      outcome: "verified",
      startRows: createRows({ dates: 1, types: 0, lint: 0 }),
      rows: createRows({ dates: 0, types: 0, lint: 0 }),
      changes: [{ path: "src/date.ts", change: "changed" }],
    }),
    createStep({
      stepNumber: 5,
      label: "post-task run",
      rows: createRows({ dates: 0, types: 0, lint: 0, slow: 1 }),
    }),
  ];
}

/** Creates the record of a build whose tasks and post-task run are done. */
export function createBuildBeforeReview(
  overrides: Readonly<Partial<BuildRecord>> = {},
): BuildRecord {
  return createBuild({
    steps: _createStepsBeforeReview(),
    tasks: [
      {
        taskId: "T1",
        status: "done",
        isVerified: true,
        measuredRows: createRows({ dates: 1 }),
        changedPaths: ["test/date.test.ts"],
        outsidePlan: [],
      },
      {
        taskId: "T2",
        status: "done",
        isVerified: true,
        measuredRows: [],
        changedPaths: ["src/date.ts"],
        outsidePlan: [],
      },
    ],
    startRows: createRows({ dates: 1, types: 0, lint: 0, slow: 1 }),
    postTaskRows: createRows({ dates: 0, types: 0, lint: 0, slow: 1 }),
    startTree: createTreeState(),
    savedTree: createTreeState(),
    isTreeSaved: true,
    ...overrides,
  });
}

/** Creates the check that a finding's own command becomes. */
export function createFixCheck(id: string): { id: string; command: string } {
  return { id: `fix-${id}`, command: `node --test test/${id}.test.ts` };
}

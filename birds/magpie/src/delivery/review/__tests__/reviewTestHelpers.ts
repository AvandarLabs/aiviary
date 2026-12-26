import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createPlanHarness } from "../../../planning/store/__tests__/storeTestHelpers.ts";
import {
  createBuildBeforeReview,
  createStep,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type { BuildRecord } from "../../records/delivery.types.ts";
import { createDeliveryContext } from "../../runStep/__tests__/runStepTestHelpers.ts";
import type { DeliveryContext } from "../../runStep/runStep.types.ts";
import type { RawFinding } from "../reviewSchemas/reviewSchemas.ts";

/** Run of the starting run in builds from `createReviewContext`. */
export const START_GUARD_RUN_ID = "e".repeat(32);

/** A project whose build waits for its review, without any real child. */
export type ReviewHarness = {
  cwd: string;
  context: DeliveryContext;
  /** Everything that the build has printed. */
  lines: string[];
};

/** Creates what a record holds once every task is done. */
function _createFinishedTasks(): Partial<BuildRecord> {
  const { steps, tasks, startRows, postTaskRows, startTree, savedTree } =
    createBuildBeforeReview();
  const startingRun = createStep({
    stepNumber: 1,
    label: "starting run",
    guardRunId: START_GUARD_RUN_ID,
  });
  return {
    steps: [startingRun, ...steps.slice(1)],
    tasks,
    startRows,
    postTaskRows,
    startTree,
    savedTree,
    isTreeSaved: true,
  };
}

/** Creates a build whose tasks are done, and a context that records output. */
export async function createReviewContext(
  options: Readonly<{
    signal?: AbortSignal;
    overrides?: Partial<BuildRecord>;
  }> = {},
): Promise<ReviewHarness> {
  const { signal, overrides } = options;
  const { cwd, scope } = await createPlanHarness();
  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(join(cwd, "src/date.ts"), "return null\nreturn date\n");
  const context = await createDeliveryContext({
    scope,
    entry: "/not/started.ts",
    signal,
  });
  await context.save((record) => {
    return { ...record, ..._createFinishedTasks(), ...overrides };
  });
  const lines: string[] = [];
  return {
    cwd,
    lines,
    context: {
      ...context,
      report: (line) => {
        lines.push(line);
      },
    },
  };
}

/** Creates one finding as a reviewer would write it. */
export function createRawFinding(
  overrides: Readonly<Partial<RawFinding>> = {},
): RawFinding {
  return {
    title: "February 30 is accepted",
    criterionId: "C1",
    path: "src/date.ts",
    line: 1,
    excerpt: "return null",
    expected: "An invalid date is refused.",
    observed: "It returns null.",
    command: "node test/february.mjs",
    ...overrides,
  };
}

/** Builds the text of a reviewer's answer. */
export function buildReviewResponse(findings: readonly RawFinding[]): string {
  return JSON.stringify({ version: 1, findings });
}

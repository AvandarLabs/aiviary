import { describe, expect, it } from "vitest";
import type { Draft } from "../../../../planning/records/records.types.ts";
import {
  DELIVERY_TASKS,
  createRows,
} from "../../../__tests__/buildRecordTestHelpers.ts";
import type { CheckRow } from "../../../records/delivery.types.ts";
import { deriveCriterionStatuses } from "../scheduleHelpers.ts";

const manual = { steps: "Read the message.", expected: "It names the date." };

/** Creates the shared draft plus a criterion with one check and one manual. */
function _createDraft(): Draft {
  return {
    version: 1,
    spec: {
      goal: "Reject impossible dates.",
      criteria: [
        { id: "C1", statement: "February 30 is refused." },
        { id: "C2", statement: "The message names the date." },
        { id: "C3", statement: "The message is typed." },
      ],
      exclusions: ["No time zones."],
    },
    plan: {
      tasks: DELIVERY_TASKS.map((task) => {
        return task.id === "T2"
          ? {
              ...task,
              links: [
                ...task.links,
                { criterionId: "C3", checkId: "types" },
                { criterionId: "C3", manual },
              ],
            }
          : task;
      }),
    },
  };
}

/** Reads which criteria count as verified for the given final rows. */
function _findVerifiedIds(finalRows: readonly CheckRow[]): string[] {
  return deriveCriterionStatuses({ draft: _createDraft(), finalRows })
    .filter((status) => {
      return status.isVerified;
    })
    .map((status) => {
      return status.criterionId;
    });
}

describe("deriveCriterionStatuses", () => {
  it("lists each link with its result in task order", () => {
    const statuses = deriveCriterionStatuses({
      draft: _createDraft(),
      finalRows: createRows({ dates: 0, types: 0 }),
    });
    expect(statuses).toEqual([
      {
        criterionId: "C1",
        statement: "February 30 is refused.",
        isVerified: true,
        links: [
          { taskId: "T1", checkId: "dates", exitCode: 0 },
          { taskId: "T1", checkId: "types", exitCode: 0 },
          { taskId: "T2", checkId: "dates", exitCode: 0 },
        ],
      },
      {
        criterionId: "C2",
        statement: "The message names the date.",
        isVerified: false,
        links: [{ taskId: "T2", manual }],
      },
      {
        criterionId: "C3",
        statement: "The message is typed.",
        isVerified: false,
        links: [
          { taskId: "T2", checkId: "types", exitCode: 0 },
          { taskId: "T2", manual },
        ],
      },
    ]);
  });

  it.each<[string, CheckRow[]]>([
    ["no rows", []],
    ["a missing row", createRows({ dates: 0 })],
    ["a failing row", createRows({ dates: 0, types: 1 })],
    [
      "a row without an exit code",
      [
        { id: "dates", exitCode: 0 },
        { id: "types", failureKind: "timeout" },
      ],
    ],
  ])("verifies nothing with %s", (_name, finalRows) => {
    expect(_findVerifiedIds(finalRows)).toEqual([]);
  });

  it("does not verify a criterion that nothing links", () => {
    const draft = _createDraft();
    const [status] = deriveCriterionStatuses({
      draft: { ...draft, plan: { tasks: [] } },
      finalRows: createRows({ dates: 0, types: 0 }),
    });
    expect(status).toMatchObject({ isVerified: false, links: [] });
  });
});

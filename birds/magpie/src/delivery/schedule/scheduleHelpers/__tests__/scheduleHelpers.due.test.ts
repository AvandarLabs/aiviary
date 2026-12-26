import { describe, expect, it } from "vitest";
import type { Check } from "../../../../guards/evidence/declarations/declarationsHelpers.ts";
import {
  DELIVERY_CHECKS,
  DELIVERY_TASKS,
  createRows,
} from "../../../__tests__/buildRecordTestHelpers.ts";
import { planChecksForTask } from "../scheduleHelpers.ts";

const checks = DELIVERY_CHECKS;
const tasks = DELIVERY_TASKS;
const startRows = createRows({ dates: 1, types: 0, lint: 0, slow: 1 });

/** Reads the IDs of planned checks in order. */
function _toIds(plannedChecks: readonly Check[]): string[] {
  return plannedChecks.map((check) => {
    return check.id;
  });
}

describe("planChecksForTask", () => {
  it("gates a check on the last task that links it and measures it before", () => {
    const first = planChecksForTask({ tasks, taskIndex: 0, checks, startRows });
    expect(_toIds(first.gating)).toEqual(["types", "lint"]);
    expect(_toIds(first.measured)).toEqual(["dates"]);

    const last = planChecksForTask({ tasks, taskIndex: 1, checks, startRows });
    expect(_toIds(last.gating)).toEqual(["dates", "types", "lint"]);
    expect(last.measured).toEqual([]);
  });

  it("does not run a check that only a later task links", () => {
    const lateChecks = [...checks, { id: "late", command: "node late.mjs" }];
    const lateTasks = tasks.map((task) => {
      return task.id === "T2"
        ? {
            ...task,
            links: [...task.links, { criterionId: "C2", checkId: "late" }],
          }
        : task;
    });
    const first = planChecksForTask({
      tasks: lateTasks,
      taskIndex: 0,
      checks: lateChecks,
      startRows,
    });
    expect(_toIds([...first.gating, ...first.measured])).not.toContain("late");
  });

  it("does not gate an unlinked check that timed out at the start", () => {
    const planned = planChecksForTask({
      tasks,
      taskIndex: 1,
      checks,
      startRows: [{ id: "lint", failureKind: "timeout" }],
    });
    expect(_toIds(planned.gating)).toEqual(["dates", "types"]);
    expect(planned.measured).toEqual([]);
  });
});

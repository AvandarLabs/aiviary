import { describe, expect, it } from "vitest";
import {
  createBuild,
  createBuildBeforeReview,
  createStep,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type { HandEdit } from "../../records/delivery.types.ts";
import { findEarlierWork } from "../earlierWorkHelpers.ts";

/** Creates changes that a person accepted, by path. */
function _createEdit(
  changes: Readonly<Record<string, "added" | "changed" | "deleted">>,
): HandEdit {
  return {
    acceptedAt: "2026-12-24T10:00:00.000Z",
    source: "hand",
    changes: Object.entries(changes).map(([path, change]) => {
      return { path, change };
    }),
  };
}

describe("findEarlierWork", () => {
  it("finds none in a new build", () => {
    const start = createStep({ stepNumber: 1, label: "starting run" });
    const record = createBuild({ steps: [start] });
    expect(findEarlierWork({ record, taskIndex: 0 })).toBeUndefined();
  });

  it("finds an earlier attempt at the first task", () => {
    const attempt = createStep({ stepNumber: 2, label: "T1" });
    const record = createBuild({ steps: [attempt] });
    expect(findEarlierWork({ record, taskIndex: 0 })).toEqual({
      finishedTasks: [],
      acceptedChanges: [],
    });
  });

  it("lists finished tasks and the last accepted change of each path", () => {
    const record = createBuildBeforeReview({
      handEdits: [
        _createEdit({ "src/b.ts": "added", "src/a.ts": "changed" }),
        _createEdit({ "src/b.ts": "deleted" }),
      ],
    });
    expect(findEarlierWork({ record, taskIndex: 1 })).toEqual({
      finishedTasks: ["T1"],
      acceptedChanges: [
        { path: "src/a.ts", change: "changed" },
        { path: "src/b.ts", change: "deleted" },
      ],
    });
  });
});

import { describe, expect, it } from "vitest";
import {
  DELIVERY_CHECKS,
  createBuild,
  createBuildBeforeReview,
  createFinding,
  createRound,
  createRows,
  createStep,
  createFixCheck,
} from "../../../__tests__/buildRecordTestHelpers.ts";
import type { BuildRecord } from "../../../records/delivery.types.ts";
import { planFinalChecks } from "../scheduleHelpers.ts";

describe("planFinalChecks", () => {
  it("runs every declared check and kept fix, and lets only `slow` fail", () => {
    const build = createBuildBeforeReview({
      rounds: [
        createRound({
          findings: [
            createFinding({ id: "R1F1", status: "fixed" }),
            createFinding({ id: "R1F2", status: "open" }),
          ],
        }),
      ],
    });
    expect(planFinalChecks(build)).toEqual({
      checks: [...DELIVERY_CHECKS, createFixCheck("R1F1")],
      mustPassIds: ["dates", "types", "lint", "fix-R1F1"],
    });
  });

  it("requires a linked check that failed at the start", () => {
    const build = createBuildBeforeReview({
      startRows: createRows({ dates: 1, types: 1, lint: 1, slow: 1 }),
    });
    build.steps.splice(
      1,
      1,
      createStep({
        stepNumber: 2,
        label: "T1",
        kind: "model",
        outcome: "verified",
        rows: createRows({ types: 0 }),
      }),
    );
    build.steps.splice(
      3,
      1,
      createStep({
        stepNumber: 4,
        label: "T2",
        kind: "model",
        outcome: "verified",
        rows: createRows({ dates: 0, types: 0 }),
      }),
    );
    expect(planFinalChecks(build).mustPassIds).toEqual(["dates", "types"]);
  });

  it("requires a pre-failing check once a kept fix repaired it", () => {
    const build = createBuildBeforeReview({
      rounds: [
        createRound({
          findings: [
            createFinding({
              id: "R1F1",
              checkId: "slow",
              command: DELIVERY_CHECKS[3]?.command,
              status: "fixed",
            }),
          ],
        }),
      ],
    });
    expect(planFinalChecks(build)).toEqual({
      checks: DELIVERY_CHECKS,
      mustPassIds: ["dates", "types", "lint", "slow"],
    });
  });

  it("requires every check while a task's own step is missing", () => {
    const build = createBuildBeforeReview();
    const withoutLastTask: BuildRecord = {
      ...build,
      steps: build.steps.filter((step) => {
        return step.label !== "T2";
      }),
    };
    expect(planFinalChecks(withoutLastTask).mustPassIds).toEqual([
      "dates",
      "types",
      "lint",
      "slow",
    ]);
  });

  it("plans nothing for a build without checks", () => {
    expect(planFinalChecks(createBuild({ checks: [] }))).toEqual({
      checks: [],
      mustPassIds: [],
    });
  });
});

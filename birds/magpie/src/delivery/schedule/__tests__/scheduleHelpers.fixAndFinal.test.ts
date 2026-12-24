import { describe, expect, it } from "vitest";
import {
  DELIVERY_CHECKS,
  createBuild,
  createBuildBeforeReview,
  createFinding,
  createRound,
  createRows,
  createStep,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type { BuildRecord } from "../../records/delivery.types.ts";
import { planChecksForFix, planFinalChecks } from "../scheduleHelpers.ts";

const [datesCheck, typesCheck, lintCheck, slowCheck] = DELIVERY_CHECKS;

/** Creates the check that a finding's own command becomes. */
function _createFixCheck(id: string): { id: string; command: string } {
  return { id: `fix-${id}`, command: `node --test test/${id}.test.ts` };
}

describe("planChecksForFix", () => {
  it("puts the finding first, then passing checks, then kept fixes", () => {
    const finding = createFinding({ id: "R1F3" });
    const build = createBuildBeforeReview({
      rounds: [
        createRound({
          findings: [
            createFinding({ id: "R1F1", status: "fixed" }),
            createFinding({ id: "R1F2", status: "open" }),
            finding,
            createFinding({ id: "R1F4", status: "unverified" }),
          ],
        }),
      ],
    });
    expect(planChecksForFix({ finding, build })).toEqual({
      checks: [
        _createFixCheck("R1F3"),
        datesCheck,
        typesCheck,
        lintCheck,
        _createFixCheck("R1F1"),
      ],
      requiresFailing: "fix-R1F3",
    });
  });

  it("reads what passes from the latest full run, not a partial one", () => {
    const finding = createFinding({ id: "R1F1" });
    const build = createBuildBeforeReview({
      rounds: [createRound({ findings: [finding] })],
    });
    build.steps.push(
      createStep({
        stepNumber: 6,
        label: "accepted changes",
        rows: createRows({ dates: 0, types: 0, lint: 1, slow: 0 }),
      }),
      createStep({
        stepNumber: 7,
        label: "reproduce R1F1",
        rows: createRows({ "fix-R1F1": 1 }),
      }),
      createStep({
        stepNumber: 8,
        label: "fix R1F1",
        kind: "model",
        outcome: "stopped",
        rows: createRows({ dates: 1, types: 1, lint: 1, slow: 1 }),
      }),
    );
    expect(planChecksForFix({ finding, build }).checks).toEqual([
      _createFixCheck("R1F1"),
      datesCheck,
      typesCheck,
      slowCheck,
    ]);
  });

  it("ignores a reproduction that measured only one declared check", () => {
    const finding = createFinding({ id: "R1F1" });
    const slowFinding = createFinding({
      id: "R1F2",
      checkId: "slow",
      command: slowCheck?.command,
    });
    const build = createBuildBeforeReview({
      rounds: [createRound({ findings: [finding, slowFinding] })],
    });
    build.steps.push(
      createStep({
        stepNumber: 6,
        label: "reproduce R1F2",
        rows: createRows({ slow: 1 }),
      }),
    );
    expect(planChecksForFix({ finding, build }).checks).toEqual([
      _createFixCheck("R1F1"),
      datesCheck,
      typesCheck,
      lintCheck,
    ]);
  });

  it("ignores a full run that was interrupted", () => {
    const finding = createFinding({ id: "R1F1" });
    const build = createBuildBeforeReview({
      rounds: [createRound({ findings: [finding] })],
    });
    build.steps.push(
      createStep({
        stepNumber: 6,
        label: "accepted changes",
        outcome: "stopped",
        rows: [
          ...createRows({ dates: 0, types: 0, slow: 1 }),
          { id: "lint", failureKind: "aborted" },
        ],
      }),
    );
    expect(planChecksForFix({ finding, build }).checks).toEqual([
      _createFixCheck("R1F1"),
      datesCheck,
      typesCheck,
      lintCheck,
    ]);
  });

  it("reuses a declared check that has the finding's command", () => {
    const finding = createFinding({
      id: "R1F1",
      checkId: "slow",
      command: slowCheck?.command,
    });
    const build = createBuildBeforeReview({
      rounds: [createRound({ findings: [finding] })],
    });
    expect(planChecksForFix({ finding, build })).toEqual({
      checks: [slowCheck, datesCheck, typesCheck, lintCheck],
      requiresFailing: "slow",
    });
  });

  it.each([
    [["fix-R1F2"], "fix-R1F2-x"],
    [["fix-R1F2", "fix-R1F2-x"], "fix-R1F2-x-x"],
  ])("avoids the declared IDs %j", (declaredIds, expectedId) => {
    const build = createBuild({
      checks: declaredIds.map((id) => {
        return { id, command: `node ${id}.mjs` };
      }),
    });
    const finding = createFinding({ id: "R1F2" });
    expect(planChecksForFix({ finding, build })).toEqual({
      checks: [{ id: expectedId, command: finding.command }],
      requiresFailing: expectedId,
    });
  });

  it("keeps the finding's own ID when a kept fix has the same command", () => {
    const keptFinding = createFinding({ id: "R1F1", status: "fixed" });
    const finding = createFinding({
      id: "R2F1",
      command: keptFinding.command,
    });
    const build = createBuild({
      checks: [],
      rounds: [
        createRound({ status: "ended", findings: [keptFinding] }),
        createRound({ round: 2, findings: [finding] }),
      ],
    });
    expect(planChecksForFix({ finding, build })).toEqual({
      checks: [{ id: "fix-R2F1", command: finding.command }],
      requiresFailing: "fix-R2F1",
    });
  });

  it("needs at most 16 checks", () => {
    const checks = Array.from({ length: 8 }, (_unused, index) => {
      return { id: `check-${index}`, command: `node check-${index}.mjs` };
    });
    const finding = createFinding({ id: "R2F4" });
    const createKeptFindings = (round: 1 | 2, count: number) => {
      return Array.from({ length: count }, (_unused, index) => {
        return createFinding({ id: `R${round}F${index + 1}`, status: "fixed" });
      });
    };
    const build = createBuild({
      checks,
      postTaskRows: checks.map((check) => {
        return { id: check.id, exitCode: 0 };
      }),
      rounds: [
        createRound({ status: "ended", findings: createKeptFindings(1, 4) }),
        createRound({
          round: 2,
          findings: [...createKeptFindings(2, 3), finding],
        }),
      ],
    });
    const planned = planChecksForFix({ finding, build }).checks;
    expect(planned).toHaveLength(16);
    expect(
      new Set(
        planned.map((check) => {
          return check.id;
        }),
      ).size,
    ).toBe(16);
  });
});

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
      checks: [...DELIVERY_CHECKS, _createFixCheck("R1F1")],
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
              command: slowCheck?.command,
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

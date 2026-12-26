import { describe, expect, it } from "vitest";
import {
  createBuild,
  createBuildBeforeReview,
  createFinding,
  createRound,
  createStep,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type {
  BuildRecord,
  FindingRecord,
  RoundRecord,
} from "../delivery.types.ts";
import { BUILD_RECORD_SCHEMA } from "../deliverySchemas.ts";
import {
  createFullBuild,
  findIssuePaths,
  readPart,
} from "./deliverySchemasTestHelpers.ts";

describe("BUILD_RECORD_SCHEMA structure", () => {
  it.each([
    ["new", createBuild()],
    ["reviewed", createBuildBeforeReview()],
    ["complete", createFullBuild()],
    ["no checks", createBuild({ checks: [], startRows: [] })],
  ])("reads back a %s record unchanged", (_name, build) => {
    const saved: unknown = JSON.parse(JSON.stringify(build));
    expect(BUILD_RECORD_SCHEMA.parse(saved)).toEqual(saved);
  });

  it.each([
    "",
    "workspace",
    "planPins",
    "checks.0",
    "startGit",
    "steps.0",
    "steps.1.rows.0",
    "steps.1.changes.0",
    "tasks.0",
    "rounds.0",
    "rounds.0.findings.0",
    "handEdits.0",
    "startTree",
    "startTree.files.0",
    "pendingUndo",
    "stop",
  ])("rejects an unknown key in %j", (path) => {
    const issuePaths = findIssuePaths((build) => {
      const keys = path.split(".").filter(Boolean);
      Object.assign(readPart({ build, keys }), { extra: true });
    });
    expect(issuePaths).toEqual([path]);
  });

  it.each<[string, string, (build: BuildRecord) => void]>([
    [
      "a row with both results",
      "finalRows.0",
      (build) => {
        build.finalRows = [{ id: "dates", exitCode: 1, failureKind: "denied" }];
      },
    ],
    [
      "a row with neither result",
      "finalRows.0",
      (build) => {
        build.finalRows = [{ id: "dates" }];
      },
    ],
    [
      "two rows for one check",
      "finalRows",
      (build) => {
        build.finalRows = [
          { id: "dates", exitCode: 0 },
          { id: "dates", exitCode: 1 },
        ];
      },
    ],
    [
      "a duplicate step number",
      "steps",
      (build) => {
        build.steps.push(createStep({ stepNumber: 5, label: "again" }));
      },
    ],
    [
      "a step number that goes back",
      "steps",
      (build) => {
        build.steps.reverse();
      },
    ],
    [
      "tasks out of order",
      "tasks",
      (build) => {
        build.tasks.reverse();
      },
    ],
    [
      "a record without tasks",
      "tasks",
      (build) => {
        build.tasks = [];
      },
    ],
    [
      "a second round without a first",
      "rounds",
      (build) => {
        build.rounds.shift();
      },
    ],
    [
      "a finding listed twice",
      "rounds.0.findings",
      (build) => {
        const [finding] = build.rounds[0]?.findings ?? [];
        build.rounds[0]?.findings.push(...(finding ? [finding] : []));
      },
    ],
    [
      "a finding from another round",
      "rounds.1.findings",
      (build) => {
        build.rounds[1]?.findings.push(
          createFinding({ id: "R1F1", status: "open" }),
        );
      },
    ],
    [
      "an open round with an end reason",
      "rounds.1",
      (build) => {
        Object.assign(build.rounds[1] ?? {}, { status: "open" });
      },
    ],
    [
      "a published build without its URL",
      "pullRequestUrl",
      (build) => {
        delete build.pullRequestUrl;
      },
    ],
    [
      "a pull request address that is not https",
      "pullRequestUrl",
      (build) => {
        build.pullRequestUrl = "javascript:alert(1)";
      },
    ],
    [
      "checks that break the declaration rules",
      "checks",
      (build) => {
        build.checks = [
          { id: "dates", command: "npm test" },
          { id: "types", command: "npm test" },
        ];
      },
    ],
  ])("rejects %s", (_name, path, change) => {
    expect(findIssuePaths(change)).toEqual([path]);
  });

  it.each<[RoundRecord["status"], FindingRecord["status"]]>([
    ["ended", "proposed"],
    ["ended", "reproduced"],
    ["incomplete", "proposed"],
    ["incomplete", "reproduced"],
  ])("rejects an %s round with a %s finding", (status, findingStatus) => {
    const findings = [createFinding({ id: "R1F1", status: findingStatus })];
    expect(
      findIssuePaths((build) => {
        build.rounds = [createRound({ status, findings })];
      }),
    ).toEqual(["rounds.0.findings"]);
    expect(
      findIssuePaths((build) => {
        build.rounds = [createRound({ status: "open", findings })];
      }),
    ).toEqual([]);
  });

  it.each<[string, Partial<RoundRecord>]>([
    ["open", { status: "open" }],
    ["incomplete", { status: "incomplete" }],
    ["ended with an end reason", { status: "ended", endReason: "Budget." }],
  ])("allows a round that is %s only as the last one", (_name, overrides) => {
    const round = createRound({
      ...overrides,
      findings: [createFinding({ id: "R1F1", status: "fixed" })],
    });
    const findPathsForRounds = (rounds: RoundRecord[]) => {
      return findIssuePaths((build) => {
        build.rounds = rounds;
      });
    };
    expect(findPathsForRounds([round])).toEqual([]);
    expect(findPathsForRounds([round, createRound({ round: 2 })])).toEqual([
      "rounds",
    ]);
  });
});

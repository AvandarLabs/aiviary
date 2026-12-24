import { describe, expect, it } from "vitest";
import {
  GUARD_RUN_ID,
  createBuild,
  createBuildBeforeReview,
  createFinding,
  createRound,
  createRows,
  createStep,
  createTreeState,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type { BuildRecord } from "../delivery.types.ts";
import { BUILD_RECORD_SCHEMA } from "../deliverySchemas.ts";

/** Creates a record that fills every optional field. */
function _createFullBuild(): BuildRecord {
  return createBuildBeforeReview({
    state: "published",
    startGit: {
      branch: "main",
      head: "e".repeat(40),
      indexSha256: "f".repeat(64),
      dirtyPaths: ["notes.md"],
    },
    base: "main",
    remote: "origin",
    rounds: [
      createRound({
        status: "ended",
        findings: [
          createFinding({ id: "R1F1", status: "fixed" }),
          createFinding({
            id: "R1F2",
            status: "unverified",
            criterionId: undefined,
            reason: "The command passed.",
          }),
        ],
        leftOutOfDiff: ["assets/logo.png"],
      }),
      createRound({
        round: 2,
        status: "ended",
        endReason: "No finding could be reproduced.",
      }),
    ],
    handEdits: [
      {
        acceptedAt: "2026-12-24T09:00:00.000Z",
        source: "hand",
        changes: [{ path: "src/old.ts", change: "deleted" }],
      },
    ],
    finalRows: [
      ...createRows({ dates: 0, types: 0, lint: 0 }),
      { id: "slow", failureKind: "timeout" },
      { id: "fix-R1F1", exitCode: 0 },
    ],
    pendingUndo: {
      findingId: "R1F2",
      guardRunId: GUARD_RUN_ID,
      before: createTreeState(),
      after: { files: [], absent: ["src/date.ts"] },
    },
    stop: {
      stage: "T2",
      reason: "The check dates failed.",
      fix: "Fix src/date.ts.\nThen resume the build.",
      failingIds: ["dates"],
    },
    handoffSha256: "a".repeat(64),
    pullRequestUrl: "https://github.com/acme/demo/pull/1",
  });
}

/** Lists each place the schema refuses after `change` edits a full record. */
function _findIssuePaths(change: (build: BuildRecord) => void): string[] {
  const build = structuredClone(_createFullBuild());
  change(build);
  const result = BUILD_RECORD_SCHEMA.safeParse(build);
  const issuePaths = (result.error?.issues ?? []).map((issue) => {
    return issue.path.join(".");
  });
  return Array.from(new Set(issuePaths));
}

describe("BUILD_RECORD_SCHEMA", () => {
  it.each([
    ["new", createBuild()],
    ["reviewed", createBuildBeforeReview()],
    ["complete", _createFullBuild()],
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
    const issuePaths = _findIssuePaths((build) => {
      const keys = path.split(".").filter(Boolean);
      const part = keys.reduce<object>((parent, key) => {
        return Reflect.get(parent, key);
      }, build);
      Object.assign(part, { extra: true });
    });
    expect(issuePaths).toEqual([path]);
  });

  it.each<[string, (build: BuildRecord, path: string) => void]>([
    [
      "tree files",
      (build, path) => {
        build.savedTree = {
          files: [{ path, mode: "0644", size: 0, sha256: "a".repeat(64) }],
          absent: [],
        };
      },
    ],
    [
      "absent files",
      (build, path) => {
        build.savedTree = { files: [], absent: [path] };
      },
    ],
    [
      "changes",
      (build, path) => {
        build.steps[0]?.changes.push({ path, change: "added" });
      },
    ],
    [
      "task files",
      (build, path) => {
        build.tasks[0]?.changedPaths.push(path);
        build.tasks[0]?.outsidePlan.push(path);
      },
    ],
    [
      "findings and left-out files",
      (build, path) => {
        build.rounds[0]?.leftOutOfDiff.push(path);
        build.rounds[0]?.findings.splice(
          0,
          2,
          createFinding({ id: "R1F1", path }),
        );
      },
    ],
    [
      "uncommitted files",
      (build, path) => {
        build.startGit?.dirtyPaths.push(path);
      },
    ],
  ])("accepts only canonical relative paths in %s", (_name, writePath) => {
    const unsafePaths = [
      "",
      "/etc/hosts",
      "./a.ts",
      "../a.ts",
      "src//a.ts",
      "src/../a.ts",
      "src/",
      "src\\a.ts",
      "a\0.ts",
      "\ud800.ts",
    ];
    const oddPaths = [
      "__proto__",
      "-a b*.ts",
      "line\nbreak.ts",
      "é.ts",
      ".env",
    ];
    const isRejected = (path: string): boolean => {
      return (
        _findIssuePaths((build) => {
          writePath(build, path);
        }).length > 0
      );
    };
    expect(unsafePaths.filter(isRejected)).toEqual(unsafePaths);
    expect(oddPaths.filter(isRejected)).toEqual([]);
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
        build.rounds[1]?.findings.push(createFinding({ id: "R1F1" }));
      },
    ],
    [
      "five findings in one round",
      "rounds.0.findings",
      (build) => {
        build.rounds[0]?.findings.push(
          ...["R1F3", "R1F4", "R1F1"].map((id) => {
            return createFinding({ id });
          }),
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
    expect(_findIssuePaths(change)).toEqual([path]);
  });

  it.each(["", "F1", "R3F1", "R0F1", "R1F0", "R1F5", "R1F10", "r1f1"])(
    "rejects the finding ID %j",
    (id) => {
      const paths = _findIssuePaths((build) => {
        build.rounds[0]?.findings.splice(0, 2, createFinding({ id }));
      });
      expect(paths).toContain("rounds.0.findings.0.id");
    },
  );

  it("limits a reviewer's text but not the controller's own", () => {
    const tooLong = "é".repeat(1_025);
    const paths = _findIssuePaths((build) => {
      Object.assign(build.rounds[0]?.findings[0] ?? {}, {
        title: "two\nlines",
        excerpt: " ",
        command: "npm test\nnpm run lint",
        expected: tooLong,
        observed: "",
      });
      Object.assign(build.stop ?? {}, { fix: tooLong.repeat(4) });
    });
    expect(paths).toEqual(
      ["title", "excerpt", "expected", "observed", "command"].map((field) => {
        return `rounds.0.findings.0.${field}`;
      }),
    );
  });
});

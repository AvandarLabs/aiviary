import { describe, expect, it } from "vitest";
import { createFinding } from "../../__tests__/buildRecordTestHelpers.ts";
import type { BuildRecord, FindingRecord } from "../delivery.types.ts";
import {
  findIssuePaths,
  findIssues,
  readPart,
} from "./deliverySchemasTestHelpers.ts";

describe("BUILD_RECORD_SCHEMA values", () => {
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
          createFinding({ id: "R1F1", path, status: "open" }),
        );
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
        findIssuePaths((build) => {
          writePath(build, path);
        }).length > 0
      );
    };
    expect(unsafePaths.filter(isRejected)).toEqual(unsafePaths);
    expect(oddPaths.filter(isRejected)).toEqual([]);
  });

  it("lets uncommitted files lie outside a workspace subfolder", () => {
    const isRejected = (path: string): boolean => {
      return (
        findIssuePaths((build) => {
          build.startGit?.dirtyPaths.push(path);
        }).length > 0
      );
    };
    const unsafePaths = [
      "",
      "./",
      "../",
      "/etc/hosts",
      "./a.ts",
      ".././a.ts",
      "..//a.ts",
      "src/../a.ts",
      "src/..",
      "../src/../a.ts",
      "src/",
      "a\0.ts",
      "\ud800.ts",
    ];
    const allowedPaths = [
      "a.ts",
      "../a.ts",
      "../../src/a.ts",
      "..a/b.ts",
      "src\\a.ts",
      "../odd\\name",
      "..\\a.ts",
      ".",
      "..",
      "../..",
    ];
    expect(unsafePaths.filter(isRejected)).toEqual(unsafePaths);
    expect(allowedPaths.filter(isRejected)).toEqual([]);
  });

  it.each(["", "F1", "R3F1", "R0F1", "R1F0", "R1F5", "R1F10", "r1f1"])(
    "rejects the finding ID %j",
    (id) => {
      const paths = findIssuePaths((build) => {
        build.rounds[0]?.findings.splice(
          0,
          2,
          createFinding({ id, status: "open" }),
        );
      });
      expect(paths).toContain("rounds.0.findings.0.id");
    },
  );

  it.each<[string, number, (build: BuildRecord, count: number) => void]>([
    [
      "finalRows",
      16,
      (build, count) => {
        build.finalRows = Array.from({ length: count }, (_unused, index) => {
          return { id: `check-${index}`, exitCode: 0 };
        });
      },
    ],
    [
      "steps.0.repairs",
      2,
      (build, count) => {
        Object.assign(build.steps[0] ?? {}, { repairs: count });
      },
    ],
    [
      "tasks",
      32,
      (build, count) => {
        build.tasks = Array.from({ length: count }, (_unused, index) => {
          return {
            taskId: `T${index + 1}`,
            status: "pending",
            isVerified: false,
            measuredRows: [],
            changedPaths: [],
            outsidePlan: [],
          };
        });
      },
    ],
    [
      "rounds.0.findings",
      4,
      (build, count) => {
        const findings = Array.from({ length: count }, (_unused, index) => {
          return createFinding({ id: `R1F${index + 1}`, status: "open" });
        });
        Object.assign(build.rounds[0] ?? {}, { findings });
      },
    ],
    [
      "savedTree.files",
      10_000,
      (build, count) => {
        const files = Array.from({ length: count }, (_unused, index) => {
          return {
            path: `src/${index}.ts`,
            mode: "0644",
            size: 0,
            sha256: "a".repeat(64),
          };
        });
        build.savedTree = { files, absent: [] };
      },
    ],
  ])("limits %s to %i", (path, limit, fill) => {
    const findIssuesForCount = (count: number) => {
      return findIssues((build) => {
        fill(build, count);
      });
    };
    expect(findIssuesForCount(limit)).toEqual([]);
    expect(findIssuesForCount(limit + 1)).toContainEqual({
      code: "too_big",
      path,
    });
  });

  it.each<[string, unknown]>([
    ["version", 2],
    ["buildId", "B".repeat(32)],
    ["planId", "d".repeat(31)],
    ["createdAt", "yesterday"],
    ["updatedAt", "2026-02-30T09:00:00.000Z"],
    ["workspace.cwd", "work/dates"],
    ["startGit.head", "HEAD"],
    ["startGit.indexSha256", "f".repeat(63)],
    ["steps.0.guardRunId", "run-1"],
    ["steps.0.startedAt", "09:00"],
    ["steps.0.endedAt", "09:00"],
    ["startTree.files.0.mode", "644"],
    ["startTree.files.0.size", -1],
    ["startTree.files.0.sha256", "A".repeat(64)],
    ["rounds.0.findings.0.line", "1"],
    ["rounds.0.findings.0.checkId", "fix R1F1"],
    ["handEdits.0.acceptedAt", "09:00"],
    ["pendingUndo.guardRunId", "run-1"],
    ["stop.failingIds.0", "npm test"],
    ["handoffSha256", "latest"],
  ])("rejects a malformed %s", (path, value) => {
    const keys = path.split(".");
    const issuePaths = findIssuePaths((build) => {
      Object.assign(readPart({ build, keys: keys.slice(0, -1) }), {
        [keys.at(-1) ?? ""]: value,
      });
    });
    expect(issuePaths).toEqual([path]);
  });

  it("limits a reviewer's text but not the controller's own", () => {
    const tooLong = "é".repeat(1_025);
    const paths = findIssuePaths((build) => {
      Object.assign(build.rounds[0]?.findings[0] ?? {}, {
        title: "two\nlines",
        expected: tooLong,
        observed: "",
      });
      Object.assign(build.stop ?? {}, { fix: tooLong.repeat(4) });
    });
    expect(paths).toEqual(
      ["title", "expected", "observed"].map((field) => {
        return `rounds.0.findings.0.${field}`;
      }),
    );
  });

  it.each<[string, Partial<FindingRecord>]>([
    ["path", { path: "../secret.ts" }],
    ["line", { line: 0 }],
    ["excerpt", { excerpt: "two\nlines" }],
    ["command", { command: "npm test\nnpm run lint" }],
  ])("keeps a bad %s only in an unverified finding", (_name, overrides) => {
    const listIssues = (status: FindingRecord["status"]): string[] => {
      return findIssuePaths((build) => {
        Object.assign(build.rounds[0]?.findings[0] ?? {}, {
          ...overrides,
          status,
        });
      });
    };
    expect(listIssues("unverified")).toEqual([]);
    expect(listIssues("fixed")).toEqual(["rounds.0.findings.0"]);
    expect(listIssues("open")).toEqual(["rounds.0.findings.0"]);
  });
});
